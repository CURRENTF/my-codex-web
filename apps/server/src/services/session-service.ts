import { EventEmitter } from "node:events";
import {
  sessionBackend, type AccessMode, type AdapterEvent, type AdapterPendingRequest, type GoalUpdate, type ModelOption,
  type ReviewTarget, type SessionSettings, type SessionSummary, type SkillReference,
} from "@codex-web/shared-types";
import { JsonRpcError, OperationUncertainError } from "@codex-web/codex-adapter";
import type { AgentBackend } from "../backends/agent-backend.js";
import type { AttachmentStore } from "../persistence/attachment-store.js";
import { SessionAutoTitle } from "./auto-title.js";
import type { ProjectSessionRow, Repositories } from "../persistence/database.js";
import { KeyedOperationLock } from "../infra/keyed-operation-lock.js";
import type { ProjectIndexer } from "./project-indexer.js";
import type { ThreadRuntimeRegistry } from "./runtime-registry.js";
import {
  ActiveTurnConflictError, ActiveTurnIdentityError, ForkBoundaryError, SessionDisconnectedError,
  SteerConflictError, isSteerTurnConflictError, isUnmaterializedSessionReadError,
} from "./session-errors.js";
import { removeSkillMentions, SessionMessageReferences } from "./session-message-references.js";
import { recoveryThreadSource, SessionRecovery, type PendingForkRecovery, type PendingSessionRecovery } from "./session-recovery.js";
import { requireAvailableProject, requireMapping, requireProject, resolveSessionSettings, SessionSettingsStore, type TurnSettings } from "./session-settings.js";
import { SessionSnapshotCache } from "./session-snapshot-cache.js";
import { assertValidForkBoundary, mergeSessionSnapshot, terminalizeSessionSnapshot } from "./session-snapshot.js";
import { assertPersistentSession, SideChatService, SIDE_CHAT_ACTIVE_TURN_ID_WAIT_MS } from "./side-chat-service.js";
import { chooseSessionCost, recordTokenUsage } from "./token-cost.js";

export {
  ActiveTurnConflictError, ActiveTurnIdentityError, ForkBoundaryError, ProjectUnavailableError, ReconciliationPendingError,
  SessionDisconnectedError, SideChatCloseTimeoutError, SteerConflictError, UncertainTurnAppliedError, UnknownSkillError,
  isSteerTurnConflictError, isUnmaterializedSessionReadError,
} from "./session-errors.js";
export { DEFERRED_CHILD_RECOVERY_DELAY_MS, recoveryThreadSource, UNCERTAIN_CHILD_BACKGROUND_TTL_MS } from "./session-recovery.js";
export { resolveSessionSettings } from "./session-settings.js";
export { assertValidForkBoundary, mergeSessionSnapshot, restoreSnapshotSkillReferences } from "./session-snapshot.js";
export { SIDE_CHAT_ACTIVE_TURN_ID_WAIT_MS, SIDE_CHAT_TERMINAL_WAIT_MS } from "./side-chat-service.js";

export class SessionService extends EventEmitter {
  private readonly sessionLocks = new KeyedOperationLock();
  private readonly idempotentResults = new Map<string, Promise<unknown>>();
  private readonly userMessageResults = new Map<string, Promise<unknown>>();
  private readonly snapshots: SessionSnapshotCache;
  private readonly sessionSettings: SessionSettingsStore;
  private readonly messageReferences: SessionMessageReferences;
  private readonly recovery: SessionRecovery;
  private readonly sideChats: SideChatService;
  private readonly autoTitle: SessionAutoTitle;

  constructor(
    private readonly repositories: Repositories,
    private readonly adapter: AgentBackend,
    private readonly indexer: ProjectIndexer,
    private readonly runtimes: ThreadRuntimeRegistry,
    private readonly projectLocks = new KeyedOperationLock(),
    private readonly attachments?: AttachmentStore,
  ) {
    super();
    this.snapshots = new SessionSnapshotCache(repositories, adapter, runtimes);
    this.sessionSettings = new SessionSettingsStore(repositories, adapter, runtimes, this.snapshots,
      (error) => this.emit("settingsPersistenceError", error));
    this.messageReferences = new SessionMessageReferences(repositories, adapter, runtimes, attachments);
    this.recovery = new SessionRecovery(
      repositories, adapter, indexer, runtimes, projectLocks, this.sessionLocks,
      this.snapshots, this.sessionSettings, this.messageReferences,
      {
        clearSession: (threadId) => this.clearSessionCaches(threadId),
        clearSideChat: (threadId) => this.sideChats.clearSideChatState(threadId),
        clearUserMessageResult: (threadId, operation, clientUserMessageId) =>
          this.clearUserMessageResult(threadId, operation, clientUserMessageId),
        onDeferredRecoveryError: (error) => this.emit("deferredRecoveryError", error),
      },
      attachments,
    );
    this.sideChats = new SideChatService(repositories, adapter, runtimes, this.sessionLocks, this.snapshots,
      this.sessionSettings, this.recovery, (threadId) => this.readSessionUnlocked(threadId));
    this.autoTitle = new SessionAutoTitle(repositories, adapter, runtimes, this.snapshots, this.sessionLocks,
      (error) => this.emit("autoTitleError", error));
  }

  async listSessions(options: { projectId?: string; search?: string; sortDirection?: "asc" | "desc" } = {}): Promise<SessionSummary[]> {
    return this.snapshots.listSessions(options);
  }

  cachedThread(threadId: string) { return this.sessionSnapshots.get(threadId); }

  readSession(threadId: string) {
    return this.sessionLocks.withKey(threadId, () => this.readSessionUnlocked(threadId));
  }

  async readSessionCost(threadId: string) {
    if (!this.runtimes.getSideChat(threadId)) this.requireMapping(threadId);
    const native = await this.adapter.readSessionCost(threadId).catch(() => null);
    return sessionBackend(threadId) !== "codex" && native ? native : chooseSessionCost(native, this.repositories.getCostLedger(threadId), threadId);
  }

  private async readSessionUnlocked(threadId: string) {
    const sideChat = this.runtimes.getSideChat(threadId);
    const sideChatSnapshot = sideChat ? this.sessionSnapshots.get(threadId) : undefined;
    if (sideChatSnapshot) {
      return { thread: this.attachments?.decorateThread(sideChatSnapshot) ?? sideChatSnapshot, goal: null, runtime: this.runtimes.get(threadId), settings: this.sessionSettings.getSettings(threadId) };
    }
    this.requireMapping(threadId);
    this.snapshots.restoreSession(threadId);
    await this.sessionSettings.resumeWithPreferredSettings(threadId);
    const [persistedThread, goal] = await Promise.all([
      this.adapter.readSession(threadId).catch((error) => {
        const snapshot = this.sessionSnapshots.get(threadId);
        if (snapshot && isUnmaterializedSessionReadError(error)) return snapshot;
        throw error;
      }),
      this.adapter.getGoal(threadId),
    ]);
    const snapshot = this.sessionSnapshots.get(threadId);
    let thread = snapshot ? mergeSessionSnapshot(persistedThread, snapshot) : terminalizeSessionSnapshot(persistedThread);
    thread = this.messageReferences.withPersistedSkillReferences(threadId, thread);
    thread = await this.messageReferences.withPersistedAttachmentReferences(threadId, thread);
    thread = this.attachments?.decorateThread(thread) ?? thread;
    this.sessionSnapshots.set(threadId, thread);
    this.snapshots.persistSessionSummary(threadId);
    this.snapshots.clearPrefillAfterTurnStart(threadId, thread.turns);
    this.goalPresence.set(threadId, goal !== null);
    if (this.runtimes.get(threadId).state === "disconnected") thread = await this.recovery.reconcileRuntimeSnapshot(threadId, thread);
    return { thread, goal, runtime: this.runtimes.get(threadId), settings: this.sessionSettings.getSettings(threadId) };
  }

  async markViewed(threadId: string): Promise<void> {
    return this.sessionLocks.withKey(threadId, async () => {
      this.requireMapping(threadId);
      this.runtimes.markViewed(threadId);
    });
  }

  async setNextTurnModel(threadId: string, option: ModelOption, reasoning: string) {
    return this.sessionLocks.withKey(threadId, async () => {
      this.requireMapping(threadId);
      await this.sessionSettings.ensureSessionSettings(threadId);
      const current = this.sessionSettings.getSettings(threadId);
      const serviceTier = option.serviceTiers.some(t => t.id === current.serviceTier) ? current.serviceTier ?? null : null;
      const next = { model: option.model, reasoning, serviceTier };
      this.repositories.setSessionTurnSettings(threadId, next);
      this.sessionSettings.nextModel.set(threadId, next);
      const settings = { ...current, ...next };
      this.runtimes.handleEvent({ type: "settingsUpdated", threadId, settings });
      return settings;
    });
  }

  async setAccessModeOverride(threadId: string, accessMode: AccessMode): Promise<SessionSettings> {
    if (sessionBackend(threadId) !== "codex" && accessMode !== "fullAccess") throw Object.assign(new Error(`${sessionBackend(threadId)} 使用原生权限，不支持 Codex 沙箱模式`), { statusCode: 400 });
    return this.sessionLocks.withKey(threadId, async () => {
      const sideChat = this.runtimes.getSideChat(threadId);
      if (sideChat) {
        const current = this.settings.get(threadId) ?? this.sessionSettings.getSettings(sideChat.parentThreadId);
        const settings = { ...current, accessMode };
        this.settings.set(threadId, settings);
        this.runtimes.handleEvent?.({ type: "settingsUpdated", threadId, settings });
        return settings;
      }
      const mapping = this.requireMapping(threadId);
      this.repositories.setSessionAccessModeOverride(threadId, accessMode);
      const current = this.settings.get(threadId) ?? resolveSessionSettings(this.requireProject(mapping.project_id), {});
      this.settings.set(threadId, { ...current, accessMode });
      const settings = this.sessionSettings.getSettings(threadId);
      this.runtimes.handleEvent?.({ type: "settingsUpdated", threadId, settings });
      return settings;
    });
  }

  async rename(threadId: string, name: string): Promise<void> {
    this.assertPersistentSession(threadId, "rename");
    return this.sessionLocks.withKey(threadId, async () => {
      this.requireMapping(threadId);
      await this.adapter.renameSession(threadId, name);
      this.snapshots.setSnapshotName(threadId, name);
    });
  }

  async archive(threadId: string): Promise<void> {
    this.assertPersistentSession(threadId, "archive");
    return this.sessionLocks.withKey(threadId, () => this.archiveUnlocked(threadId));
  }

  private async archiveUnlocked(threadId: string): Promise<void> {
    this.requireMapping(threadId);
    this.assertNoActiveTurn(threadId, "Archive");
    const sideChat = this.runtimes.listSideChats().find((candidate) => candidate.parentThreadId === threadId);
    if (sideChat) {
      await this.sessionLocks.withKey(sideChat.threadId, async () => {
        this.assertNoActiveTurn(sideChat.threadId, "Archive");
        await this.sideChats.closeSideChatUnlocked(sideChat.threadId);
      });
    }
    let reason: "archived" | "archived-unmaterialized" = "archived";
    this.indexer.markSessionArchived?.(threadId);
    try {
      await this.adapter.archiveSession(threadId);
    } catch (error) {
      if (error instanceof OperationUncertainError) {
        this.recovery.markArchiveUncertain(threadId);
        throw error;
      }
      if (!isUnmaterializedSessionReadError(error) && (!(error instanceof JsonRpcError) || !error.message.includes("no rollout found"))) {
        this.indexer.restoreSessionDiscovery?.(threadId);
        throw error;
      }
      reason = "archived-unmaterialized";
      await this.adapter.unsubscribe(threadId).catch(() => undefined);
    }
    this.repositories.removeProjectSession(threadId);
    this.clearSessionCaches(threadId);
    this.runtimes.notifySessionSummaryUpdated(threadId, reason);
  }

  setPinned(threadId: string, pinned: boolean): { ok: true; pinned: boolean } {
    this.assertPersistentSession(threadId, "pin");
    const mapping = this.repositories.setSessionPinned(threadId, pinned);
    const resolvedPinned = mapping.pinned === 1;
    this.runtimes.notifySessionSummaryUpdated(threadId, "pin-updated", { pinned: resolvedPinned });
    return { ok: true, pinned: resolvedPinned };
  }

  async moveToProject(threadId: string, projectId: string): Promise<ProjectSessionRow> {
    this.assertPersistentSession(threadId, "move between Projects");
    const sourceProjectId = this.requireMapping(threadId).project_id;
    return this.projectLocks.withKeys([sourceProjectId, projectId], () => this.sessionLocks.withKey(threadId, async () => {
      this.assertNoActiveTurn(threadId, "Move to Project");
      const current = this.requireMapping(threadId);
      if (current.project_id !== sourceProjectId) throw new Error("Session Project changed while moving; retry the operation");
      this.requireProject(projectId);
      return this.repositories.moveProjectSession(threadId, projectId);
    }));
  }

  async removeProject(projectId: string): Promise<void> {
    return this.projectLocks.withKey(projectId, async () => {
      const mappings = this.repositories.listProjectSessions(projectId);
      const mappedThreadIds = new Set(mappings.map((mapping) => mapping.thread_id));
      return this.sessionLocks.withKeys([...mappedThreadIds], async () => {
        const relatedSideChats = this.runtimes.listSideChats().filter((sideChat) => mappedThreadIds.has(sideChat.parentThreadId));
        return this.sessionLocks.withKeys(relatedSideChats.map((sideChat) => sideChat.threadId), async () => {
          for (const mapping of mappings) this.assertNoActiveTurn(mapping.thread_id, "Remove Project");
          for (const sideChat of relatedSideChats) this.assertNoActiveTurn(sideChat.threadId, "Remove Project");
          for (const sideChat of relatedSideChats) await this.sideChats.closeSideChatUnlocked(sideChat.threadId);
          await Promise.all(mappings.map((mapping) => this.adapter.unsubscribe?.(mapping.thread_id).catch(() => undefined)));

          const preferences = this.repositories.getPreferences();
          this.repositories.deleteProject(projectId);
          for (const mapping of mappings) this.clearSessionCaches(mapping.thread_id);
          const changes: Partial<typeof preferences> = {};
          if (preferences.lastProjectId === projectId) changes.lastProjectId = null;
          if (preferences.lastThreadId && mappedThreadIds.has(preferences.lastThreadId)) changes.lastThreadId = null;
          if (preferences.fullAccessNoticeSeenProjects.includes(projectId)) {
            changes.fullAccessNoticeSeenProjects = preferences.fullAccessNoticeSeenProjects.filter((id) => id !== projectId);
          }
          if (Object.keys(changes).length) this.repositories.setPreferences(changes);
        });
      });
    });
  }

  async createSession(projectId: string, input: TurnSettings, clientRequestId: string) {
    return this.idempotent(`project:${projectId}:create`, clientRequestId, () => this.projectLocks.withKey(projectId, () => this.recovery.runCritical(async () => {
      return this.createSessionUnlocked(projectId, input, clientRequestId);
    })));
  }

  async switchBackend(threadId: string, input: TurnSettings, clientRequestId: string) {
    this.assertPersistentSession(threadId, "Switch backend");
    const projectId = this.requireMapping(threadId).project_id;
    return this.idempotent(`thread:${threadId}:backend`, clientRequestId, () => this.projectLocks.withKey(projectId, () => this.sessionLocks.withKey(threadId, () => this.recovery.runCritical(async () => {
      const mapping = this.requireMapping(threadId);
      this.assertNoActiveTurn(threadId, "Switch backend");
      const current = await this.readSessionUnlocked(threadId);
      if (current.thread.turns.length || current.goal || this.runtimes.listSideChats().some((side) => side.parentThreadId === threadId)) {
        throw Object.assign(new Error("只有尚未开始的空白对话可以切换后端"), { statusCode: 409 });
      }
      if ((input.backend ?? "codex") === sessionBackend(threadId)) {
        return { ...current, summary: this.snapshots.sessionSummary(mapping) };
      }
      const created = await this.createSessionUnlocked(projectId, input, clientRequestId);
      try {
        if (current.thread.name) {
          await this.adapter.renameSession(created.thread.id, current.thread.name);
          this.snapshots.setSnapshotName(created.thread.id, current.thread.name);
          created.thread.name = current.thread.name;
        }
        if (mapping.pinned) this.repositories.setSessionPinned(created.thread.id, true);
        await this.archiveUnlocked(threadId);
      } catch (error) {
        if (!(await this.recovery.rollbackCreatedThread(created.thread.id))) throw new OperationUncertainError("switch backend cleanup", error);
        throw error;
      }
      return { ...created, summary: this.snapshots.sessionSummary(this.requireMapping(created.thread.id)) };
    }))));
  }

  private async createSessionUnlocked(projectId: string, input: TurnSettings, clientRequestId: string) {
    const project = this.requireAvailableProject(projectId);
    const settings: SessionSettings = input.backend && input.backend !== "codex"
      ? { backend: input.backend, model: input.model ?? null, reasoning: input.reasoning ?? null, serviceTier: input.serviceTier ?? null, accessMode: input.accessMode ?? "fullAccess" }
      : this.sessionSettings.resolveSettings(projectId, input);
    const recovery: PendingSessionRecovery = {
      threadSource: recoveryThreadSource("session", projectId, clientRequestId),
      projectId,
      settings,
    };
    return this.recovery.createSession(project.canonicalPath, recovery, !!input.backend && input.backend !== "codex");
  }

  async listProjectSkills(projectId: string) {
    const project = this.requireAvailableProject(projectId);
    return this.adapter.listSkills(project.canonicalPath);
  }

  async startTurn(threadId: string, text: string, input: TurnSettings & { clientUserMessageId: string; skillNames?: string[]; attachmentIds?: string[] }, clientRequestId: string, scheduled = false) {
    return this.idempotentUserMessage(threadId, "turn", input.clientUserMessageId, clientRequestId, () => this.sessionLocks.withKey(threadId, async () => {
      if (scheduled) {
        this.assertPersistentSession(threadId, "Scheduled prompts");
        if (this.requireMapping(threadId).hidden) throw new Error("Session is archived");
        // No browser may have loaded this session since the server restarted.
        const runtime = this.runtimes.get(threadId);
        if (runtime.activeTurnId || runtime.state === "running" || runtime.state === "waitingForInput") throw new ActiveTurnConflictError("Scheduled prompts");
        await this.sessionSettings.resumeWithPreferredSettings(threadId);
        const snapshot = await this.adapter.readSession(threadId);
        if (snapshot.turns.some((turn) => turn.status === "inProgress")) throw new ActiveTurnConflictError("Scheduled prompts");
        if (this.runtimes.get(threadId).state === "disconnected") await this.recovery.reconcileRuntimeSnapshot(threadId, snapshot);
      }
      this.assertNoActiveTurn(threadId, "Starting another Turn");
      const mapping = this.requireMapping(threadId);
      const project = this.requireAvailableProject(mapping.project_id);
      await this.sessionSettings.ensureSessionSettings(threadId);
      const settings = this.sessionSettings.resolveSettings(project.id, input, threadId);
      const resolvedSkills = await this.messageReferences.resolveSkills(mapping.cwd_snapshot ?? project.canonicalPath, input.skillNames ?? []);
      const resolvedAttachments = await this.messageReferences.resolveAttachments(input.attachmentIds ?? []);
      const previousLastTurnId = this.sessionSnapshots.get(threadId)?.turns.at(-1)?.id;
      let response;
      try {
        const promptText = removeSkillMentions(text, resolvedSkills.textNames);
        this.messageReferences.persistSkillReferences(threadId, input.clientUserMessageId, resolvedSkills.textNames);
        this.messageReferences.persistAttachmentReferences(threadId, input.clientUserMessageId, input.attachmentIds ?? []);
        response = resolvedAttachments.length
          ? await this.adapter.startTurn(threadId, mapping.cwd_snapshot ?? project.canonicalPath, promptText, settings, input.clientUserMessageId, resolvedSkills.skills, resolvedAttachments)
          : await this.adapter.startTurn(threadId, mapping.cwd_snapshot ?? project.canonicalPath, promptText, settings, input.clientUserMessageId, resolvedSkills.skills);
      } catch (error) {
        if (!(error instanceof OperationUncertainError)) {
          this.messageReferences.removePersistedSkillReferences(threadId, input.clientUserMessageId);
          this.messageReferences.removePersistedAttachmentReferences(threadId, input.clientUserMessageId);
          await this.attachments?.releaseClaims(input.attachmentIds ?? []);
        }
        if (error instanceof OperationUncertainError) {
          this.recovery.markTurnUncertain(threadId, previousLastTurnId, input.clientUserMessageId, text, input.attachmentIds ?? []);
        }
        throw error;
      }
      this.recovery.clearUncertainTurn(threadId);
      this.sessionSettings.nextModel.delete(threadId);
      this.sessionSettings.persistLastTurnSettings(threadId, settings);
      this.settings.set(threadId, settings);
      response = { ...response, turn: this.attachments?.decorateTurn(response.turn, threadId) ?? response.turn };
      this.snapshots.upsertSnapshotTurn(threadId, response.turn);
      if (response.turn.status === "inProgress") this.runtimes.setActiveTurn(threadId, response.turn.id);
      else this.runtimes.handleEvent({ type: "turnCompleted", threadId, turn: response.turn });
      this.sessionPrefills.delete(threadId);
      return response;
    }));
  }

  async steer(threadId: string, text: string, expectedTurnId: string, clientUserMessageId: string, clientRequestId: string, skillNames: string[] = [], attachmentIds: string[] = []) {
    return this.idempotentUserMessage(threadId, "steer", clientUserMessageId, clientRequestId, () => this.sessionLocks.withKey(threadId, async () => {
      if (this.recovery.hasUncertainSteer(threadId)) throw new SessionDisconnectedError("Steer");
      const runtime = this.runtimes.get(threadId);
      if (!runtime.activeTurnId || runtime.activeTurnId !== expectedTurnId) throw new SteerConflictError();
      let resolvedSkills: { skills: SkillReference[]; textNames: string[] } = { skills: [], textNames: [] };
      if (skillNames.length) {
        const mapping = this.requireMapping(threadId);
        const project = this.requireAvailableProject(mapping.project_id);
        resolvedSkills = await this.messageReferences.resolveSkills(mapping.cwd_snapshot ?? project.canonicalPath, skillNames);
      }
      const resolvedAttachments = await this.messageReferences.resolveAttachments(attachmentIds);
      try {
        const promptText = removeSkillMentions(text, resolvedSkills.textNames);
        this.messageReferences.persistSkillReferences(threadId, clientUserMessageId, resolvedSkills.textNames);
        this.messageReferences.persistAttachmentReferences(threadId, clientUserMessageId, attachmentIds);
        return resolvedAttachments.length
          ? await this.adapter.steerTurn(threadId, expectedTurnId, promptText, clientUserMessageId, resolvedSkills.skills, resolvedAttachments)
          : await this.adapter.steerTurn(threadId, expectedTurnId, promptText, clientUserMessageId, resolvedSkills.skills);
      } catch (error) {
        if (!(error instanceof OperationUncertainError)) {
          this.messageReferences.removePersistedSkillReferences(threadId, clientUserMessageId);
          this.messageReferences.removePersistedAttachmentReferences(threadId, clientUserMessageId);
          await this.attachments?.releaseClaims(attachmentIds);
        }
        if (error instanceof OperationUncertainError) {
          this.recovery.markSteerUncertain(threadId, {
            expectedTurnId, clientUserMessageId, draft: text, ...(attachmentIds.length ? { attachmentIds: [...attachmentIds] } : {}),
          });
        }
        if (isSteerTurnConflictError(error)) throw new SteerConflictError();
        throw error;
      }
    }));
  }

  async interrupt(threadId: string): Promise<void> {
    return this.sessionLocks.withKey(threadId, async () => {
      let activeTurnId: string | undefined;
      try {
        activeTurnId = await this.snapshots.activeTurnIdForInterrupt(threadId);
      } catch (error) {
        if (!(error instanceof ActiveTurnIdentityError)) throw error;
        activeTurnId = await this.runtimes.waitForActiveTurnId(threadId, SIDE_CHAT_ACTIVE_TURN_ID_WAIT_MS);
        if (!activeTurnId) {
          const runtime = this.runtimes.get(threadId);
          activeTurnId = runtime.activeTurnId;
          if (!activeTurnId && (runtime.state === "running" || runtime.state === "waitingForInput")) throw error;
        }
      }
      if (activeTurnId) await this.adapter.interruptTurn(threadId, activeTurnId);
    });
  }

  async compact(threadId: string): Promise<void> {
    this.assertPersistentSession(threadId, "Context compaction");
    return this.sessionLocks.withKey(threadId, async () => {
      this.recovery.assertSessionReconciled(threadId, "Context compaction");
      this.assertNoActiveTurn(threadId, "Context compaction");
      await this.adapter.compactThread(threadId);
    });
  }

  async startReview(threadId: string, target: ReviewTarget) {
    this.assertPersistentSession(threadId, "Review");
    return this.sessionLocks.withKey(threadId, async () => {
      this.recovery.assertSessionReconciled(threadId, "Review");
      this.assertNoActiveTurn(threadId, "Review");
      const response = await this.adapter.startReview(threadId, target);
      if (response.reviewThreadId !== threadId) throw new Error("Inline Review started in an unexpected Session");
      this.snapshots.upsertSnapshotTurn(threadId, response.turn);
      this.runtimes.setActiveTurn(threadId, response.turn.id);
      return response;
    });
  }

  async fork(threadId: string, boundary: string | null | { latestCompletedInProject: string }, inheritGoal: boolean, clientRequestId: string, empty = false, prefill?: string) {
    const backend = sessionBackend(threadId);
    if (backend === "pi") throw Object.assign(new Error("pi 暂不支持 Fork"), { statusCode: 400 });
    this.assertPersistentSession(threadId, "Fork");
    const sourceProjectId = this.requireMapping(threadId).project_id;
    return this.idempotent(`thread:${threadId}:fork`, clientRequestId, () => this.projectLocks.withKey(sourceProjectId, () => this.sessionLocks.withKey(threadId, () => this.recovery.runCritical(async () => {
      this.recovery.assertSessionReconciled(threadId, "Fork");
      const mapping = this.requireMapping(threadId);
      if (mapping.project_id !== sourceProjectId) throw new Error("Session Project changed while forking; retry the operation");
      const teamFork = boundary !== null && typeof boundary === "object";
      if (teamFork && (mapping.hidden || mapping.project_id !== boundary.latestCompletedInProject)) {
        throw new ForkBoundaryError("只能从当前项目中的可见 Session 创建群聊成员");
      }
      let lastTurnId = teamFork ? null : boundary;
      const current = await this.sessionSettings.ensureSessionSettings(threadId);
      const settings = backend === "agy" ? { ...current, backend } : current;
      const project = this.requireAvailableProject(mapping.project_id);
      const cwd = teamFork ? project.canonicalPath : mapping.cwd_snapshot ?? project.canonicalPath;
      if (empty && lastTurnId !== null) throw new ForkBoundaryError("An empty Fork cannot include a Turn boundary");
      let expectedTurnIds: string[] = [];
      if (!empty) {
        const source = await this.readSessionUnlocked(threadId);
        if (teamFork) {
          lastTurnId = source.thread.turns.findLast(turn => turn.status === "completed")?.id ?? null;
          if (!lastTurnId) throw new ForkBoundaryError(`「${source.thread.name || source.thread.preview || "Session"}」暂无已完成的对话轮次，无法 Fork`);
        }
        assertValidForkBoundary(source.thread.turns, lastTurnId);
        const boundaryIndex = source.thread.turns.findIndex((turn) => turn.id === lastTurnId);
        expectedTurnIds = source.thread.turns.slice(0, boundaryIndex + 1).map((turn) => turn.id);
      }
      const recovery: PendingForkRecovery = {
        threadSource: recoveryThreadSource("fork", threadId, clientRequestId),
        parentThreadId: threadId,
        projectId: mapping.project_id,
        lastTurnId,
        expectedTurnIds,
        empty,
        inheritGoal,
        settings,
        ...(empty && prefill ? { prefill } : {}),
      };
      return this.recovery.forkSession(cwd, recovery);
    }))));
  }

  handlePendingRequest(request: AdapterPendingRequest): void {
    this.runtimes.handlePendingRequest(request);
  }

  listPrefills(): Record<string, string> {
    return Object.fromEntries(this.sessionPrefills);
  }

  async recoverDeferredChildren(): Promise<void> {
    await this.recovery.recoverDeferredChildren();
  }

  handleEvent(event: AdapterEvent): AdapterEvent {
    const eventThreadId = "threadId" in event ? event.threadId : undefined;
    if (eventThreadId && this.snapshots.isRemoved(eventThreadId)) return event;
    if (event.type === "threadNotice") {
      const turnId = this.runtimes.get(event.threadId).activeTurnId ?? this.sessionSnapshots.get(event.threadId)?.turns.at(-1)?.id;
      if (turnId) event = { type: "itemUpserted", threadId: event.threadId, turnId, item: event.item, completed: true };
    }
    event = this.sessionSettings.withPreferredAccessMode(event);
    event = this.attachments?.decorateEvent(event) ?? event;
    this.recovery.handleEvent(event);
    if (event.type === "settingsUpdated") {
      this.settings.set(event.threadId, event.settings);
      event = { ...event, settings: this.sessionSettings.getSettings(event.threadId) };
    }
    this.snapshots.updateSessionSnapshot(event);
    if (event.type === "tokenUsageUpdated" && event.totalUsage) {
      const settings = this.settings.get(event.threadId);
      const mapping = this.repositories.getProjectSession(event.threadId);
      this.repositories.setCostLedger(event.threadId, recordTokenUsage(
        this.repositories.getCostLedger(event.threadId), event.totalUsage,
        settings?.model ?? mapping?.last_model ?? null,
        settings?.serviceTier ?? mapping?.last_service_tier ?? null,
      ));
    }
    if (event.type === "turnCompleted" && event.turn.status === "completed") this.autoTitle.schedule(event.threadId, event.turn.id);
    return event;
  }

  async reconcileAfterReconnect(): Promise<void> {
    await this.recovery.reconcileAfterReconnect();
  }

  async resolveUncertainTurn(threadId: string): Promise<{ status: "notApplied" | "alreadyResolved"; clientUserMessageId?: string; draft?: string }> {
    this.assertPersistentSession(threadId, "uncertain Turn resolution");
    return this.sessionLocks.withKey(threadId, async () => {
      this.requireMapping(threadId);
      return this.recovery.resolveUncertainTurn(threadId);
    });
  }

  async createSideChat(parentThreadId: string, anchorTurnId: string | null) {
    return this.sideChats.createSideChat(parentThreadId, anchorTurnId);
  }

  async closeSideChat(threadId: string): Promise<void> {
    return this.sideChats.closeSideChat(threadId);
  }

  getGoal(threadId: string) {
    this.assertPersistentSession(threadId, "Goal");
    return this.sessionLocks.withKey(threadId, async () => {
      this.requireMapping(threadId);
      return this.adapter.getGoal(threadId);
    });
  }

  async setGoal(params: GoalUpdate) {
    this.assertPersistentSession(params.threadId, "Goal");
    return this.sessionLocks.withKey(params.threadId, async () => {
      this.requireMapping(params.threadId);
      this.recovery.assertSessionReconciled(params.threadId, "Goal update");
      return this.adapter.setGoal(params);
    });
  }

  async clearGoal(threadId: string): Promise<void> {
    this.assertPersistentSession(threadId, "Goal");
    return this.sessionLocks.withKey(threadId, async () => {
      this.requireMapping(threadId);
      this.recovery.assertSessionReconciled(threadId, "Goal clear");
      await this.adapter.clearGoal(threadId);
    });
  }

  private assertNoActiveTurn(threadId: string, operation: string): void {
    if (this.recovery.hasUncertainTurn(threadId)) throw new SessionDisconnectedError(operation);
    const runtime = this.runtimes.get(threadId);
    if (runtime.state === "disconnected") throw new SessionDisconnectedError(operation);
    if (runtime.activeTurnId || runtime.state === "running" || runtime.state === "waitingForInput") throw new ActiveTurnConflictError(operation);
  }

  async respondPendingRequest(requestId: string, allow: boolean, answers: Record<string, string[]> = {}): Promise<void> {
    this.adapter.respondPendingRequest(requestId, allow, answers);
    this.runtimes.resolveServerRequest(requestId);
  }

  private requireProject(projectId: string) {
    return requireProject(this.repositories, projectId);
  }

  private requireAvailableProject(projectId: string) {
    return requireAvailableProject(this.repositories, projectId);
  }

  private requireMapping(threadId: string): ProjectSessionRow {
    return requireMapping(this.repositories, this.runtimes, threadId);
  }

  private assertPersistentSession(threadId: string, capability: string): void {
    assertPersistentSession(this.runtimes, threadId, capability);
  }

  private clearSessionCaches(threadId: string): void {
    this.settings.delete(threadId);
    this.sessionSettings.nextModel.delete(threadId);
    this.autoTitle.clear(threadId);
    this.recovery.clearSession(threadId);
    this.snapshots.clearSession(threadId);
    this.runtimes.removeThread?.(threadId);
  }

  dispose(): void {
    this.recovery.dispose();
    this.removeAllListeners();
  }

  private idempotent<T>(scope: string, clientRequestId: string, action: () => Promise<T>): Promise<T> {
    const key = `${scope}\u0000${clientRequestId}`;
    const existing = this.idempotentResults.get(key);
    if (existing) return existing as Promise<T>;
    const promise = action();
    this.idempotentResults.set(key, promise);
    setTimeout(() => this.idempotentResults.delete(key), 5 * 60_000).unref();
    return promise;
  }

  private idempotentUserMessage<T>(threadId: string, operation: "turn" | "steer", clientUserMessageId: string, clientRequestId: string, action: () => Promise<T>): Promise<T> {
    const messageKey = `${threadId}\u0000${operation}\u0000${clientUserMessageId}`;
    const existing = this.userMessageResults.get(messageKey);
    if (existing) return existing as Promise<T>;
    const promise = this.idempotent(messageKey, clientRequestId, action);
    this.userMessageResults.set(messageKey, promise);
    // Deduplicate lost responses and uncertain operations, but allow a fresh
    // request for the same message after a definite rejection.
    const forget = () => {
      if (this.userMessageResults.get(messageKey) === promise) this.userMessageResults.delete(messageKey);
    };
    setTimeout(forget, 5 * 60_000).unref();
    void promise.catch((error) => {
      if (!(error instanceof OperationUncertainError)) forget();
    });
    return promise;
  }

  private clearUserMessageResult(threadId: string, operation: "turn" | "steer", clientUserMessageId: string): void {
    this.userMessageResults.delete(`${threadId}\u0000${operation}\u0000${clientUserMessageId}`);
  }

  // Existing tests inspect these caches and invoke the two summary loaders directly.
  private get settings() { return this.sessionSettings.settings; }
  private get sessionSnapshots() { return this.snapshots.sessionSnapshots; }
  private get goalPresence() { return this.snapshots.goalPresence; }
  private get sessionPrefills() { return this.snapshots.sessionPrefills; }
  private get uncertainSessions() { return this.recovery.uncertainSessions; }
  private get observedSessions() { return this.recovery.observedSessions; }
  private get uncertainForks() { return this.recovery.uncertainForks; }
  private get observedForks() { return this.recovery.observedForks; }
  private get uncertainTurnBaselines() { return this.recovery.uncertainTurnBaselines; }
  private get uncertainTurnMessageIds() { return this.recovery.uncertainTurnMessageIds; }
  private get uncertainTurnDrafts() { return this.recovery.uncertainTurnDrafts; }

  private ensureGoalPresence(threadIds: string[]): Promise<void> {
    return this.snapshots.ensureGoalPresence(threadIds);
  }

  private ensureForkSnapshots(mappings: ProjectSessionRow[]): Promise<void> {
    return this.snapshots.ensureForkSnapshots(mappings);
  }
}
