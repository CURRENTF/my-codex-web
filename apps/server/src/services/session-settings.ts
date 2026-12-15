import { sessionBackend, type AccessMode, type AdapterEvent, type BackendId, type SessionSettings } from "@codex-web/shared-types";
import type { AgentBackend } from "../backends/agent-backend.js";
import type { ProjectSessionRow, Repositories } from "../persistence/database.js";
import type { ThreadRuntimeRegistry } from "./runtime-registry.js";
import { isUnmaterializedSessionReadError, ProjectUnavailableError } from "./session-errors.js";
import type { SessionSnapshotCache } from "./session-snapshot-cache.js";
import { mergeSessionSnapshot } from "./session-snapshot.js";

export interface TurnSettings { backend?: BackendId; model?: string | null; reasoning?: string | null; serviceTier?: string | null; accessMode?: AccessMode }
interface ProjectSettings { defaultModel: string | null; defaultReasoning: string | null; defaultAccessMode: AccessMode }

export function resolveSessionSettings(project: ProjectSettings, input: TurnSettings, current?: SessionSettings) {
  return {
    model: input.model ?? current?.model ?? project.defaultModel,
    reasoning: input.reasoning ?? current?.reasoning ?? project.defaultReasoning ?? "high",
    serviceTier: input.serviceTier !== undefined ? input.serviceTier : current?.serviceTier ?? null,
    accessMode: input.accessMode ?? current?.accessMode ?? project.defaultAccessMode,
  };
}

export function requireProject(repositories: Repositories, projectId: string) {
  const project = repositories.getProject(projectId);
  if (!project) throw new Error("Project not found");
  return project;
}

export function requireAvailableProject(repositories: Repositories, projectId: string) {
  const project = requireProject(repositories, projectId);
  if (project.available === false) throw new ProjectUnavailableError();
  return project;
}

export function requireMapping(repositories: Repositories, runtimes: ThreadRuntimeRegistry, threadId: string): ProjectSessionRow {
  const mapping = repositories.getProjectSession(threadId);
  if (!mapping) {
    const sideChat = runtimes.getSideChat(threadId);
    if (sideChat) return requireMapping(repositories, runtimes, sideChat.parentThreadId);
    throw new Error("Session is not mapped to a project");
  }
  return mapping;
}

export class SessionSettingsStore {
  readonly settings = new Map<string, SessionSettings>();
  // Keep the active turn's adapter settings intact for resume and token accounting.
  readonly nextModel = new Map<string, Pick<SessionSettings, "model" | "reasoning" | "serviceTier">>();

  constructor(
    private readonly repositories: Repositories,
    private readonly adapter: AgentBackend,
    private readonly runtimes: ThreadRuntimeRegistry,
    private readonly snapshots: SessionSnapshotCache,
    private readonly onPersistenceError: (error: unknown) => void,
  ) {}

  resolveSettings(projectId: string, input: TurnSettings, threadId?: string) {
    const project = requireProject(this.repositories, projectId);
    const current = threadId ? this.getSettings(threadId) : undefined;
    return resolveSessionSettings(project, input, current);
  }

  getSettings(threadId: string) {
    const current = this.settings.get(threadId) ?? this.projectDefaults(threadId);
    const next = this.nextModel.get(threadId);
    return next ? { ...current, ...next } : current;
  }

  async ensureSessionSettings(threadId: string): Promise<SessionSettings> {
    const current = this.settings.get(threadId);
    if (current) return current;
    return (await this.resumeWithPreferredSettings(threadId)).settings;
  }

  private projectDefaults(threadId: string): SessionSettings {
    const mapping = requireMapping(this.repositories, this.runtimes, threadId);
    return resolveSessionSettings(requireProject(this.repositories, mapping.project_id), {});
  }

  async resumeWithPreferredSettings(threadId: string) {
    const current = this.settings.get(threadId);
    const mapping = requireMapping(this.repositories, this.runtimes, threadId);
    const project = requireProject(this.repositories, mapping.project_id);
    const coldAccessMode = sessionBackend(threadId) !== "codex" ? "fullAccess" : mapping.access_mode_override ?? project.defaultAccessMode;
    const persistedTurnSettings = {
      ...(mapping.last_model ? { model: mapping.last_model } : {}),
      ...(mapping.last_reasoning ? { reasoning: mapping.last_reasoning } : {}),
      ...(mapping.has_last_service_tier === 1 ? { serviceTier: mapping.last_service_tier } : {}),
      accessMode: coldAccessMode,
    };
    let resumed;
    try {
      resumed = current
        ? await this.adapter.resumeSession(threadId, current)
        : await this.adapter.resumeSession(threadId, persistedTurnSettings);
    } catch (error) {
      const snapshot = this.snapshots.sessionSnapshots.get(threadId);
      if (!current || !snapshot || !isUnmaterializedSessionReadError(error)) throw error;
      return { thread: snapshot, settings: current };
    }
    const settings = sessionBackend(threadId) === "agy" ? resumed.settings : resolveSessionSettings(project, {}, current ?? {
      model: mapping.last_model ?? resumed.settings.model,
      reasoning: mapping.last_reasoning ?? resumed.settings.reasoning,
      serviceTier: mapping.has_last_service_tier === 1 ? mapping.last_service_tier : resumed.settings.serviceTier ?? null,
      accessMode: coldAccessMode,
    });
    if (!this.nextModel.has(threadId) && resumed.thread?.turns.length > 0 && (mapping.last_model == null || mapping.last_reasoning == null || mapping.has_last_service_tier !== 1)) {
      this.persistLastTurnSettings(threadId, settings);
    }
    const cachedSnapshot = this.snapshots.sessionSnapshots.get(threadId);
    const thread = cachedSnapshot ? mergeSessionSnapshot(resumed.thread, cachedSnapshot) : resumed.thread;
    this.settings.set(threadId, settings);
    this.snapshots.sessionSnapshots.set(threadId, thread);
    return { ...resumed, thread, settings };
  }

  persistLastTurnSettings(threadId: string, settings: SessionSettings): void {
    try {
      this.repositories.setSessionTurnSettings?.(threadId, { model: settings.model, reasoning: settings.reasoning, serviceTier: settings.serviceTier ?? null });
    } catch (error) {
      this.onPersistenceError(error);
    }
  }

  withPreferredAccessMode(event: AdapterEvent): AdapterEvent {
    if (event.type !== "settingsUpdated") return event;
    const current = this.settings.get(event.threadId);
    const mapping = this.repositories.getProjectSession(event.threadId);
    if (!mapping) {
      return current ? { ...event, settings: { ...event.settings, accessMode: current.accessMode } } : event;
    }
    const project = this.repositories.getProject(mapping.project_id);
    const accessMode = mapping.access_mode_override ?? project?.defaultAccessMode ?? current?.accessMode ?? event.settings.accessMode;
    return { ...event, settings: { ...event.settings, accessMode } };
  }
}
