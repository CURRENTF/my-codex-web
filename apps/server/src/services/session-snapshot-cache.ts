import { mergeStreamingText, sessionBackend, type AdapterEvent, type SessionSummary } from "@codex-web/shared-types";
import type { AgentBackend } from "../backends/agent-backend.js";
import type { ProjectSessionRow, Repositories } from "../persistence/database.js";
import type { ThreadRuntimeRegistry } from "./runtime-registry.js";
import { ActiveTurnIdentityError, isUnmaterializedSessionReadError } from "./session-errors.js";
import {
  mergeSessionSnapshot, mergeSnapshotItems, richerItem, terminalizeSessionSnapshot, terminalizeSnapshotItem, terminalizeSnapshotTurn,
  type SessionSnapshot, type SnapshotItem, type SnapshotTurn,
} from "./session-snapshot.js";

function sessionSummaryMatchesSearch(summary: Pick<SessionSummary, "title" | "preview">, search: string | undefined): boolean {
  const term = search?.trim().toLocaleLowerCase();
  if (!term) return true;
  return `${summary.title}\n${summary.preview}`.toLocaleLowerCase().includes(term);
}

export class SessionSnapshotCache {
  readonly sessionSnapshots = new Map<string, SessionSnapshot>();
  readonly goalPresence = new Map<string, boolean>();
  readonly sessionPrefills = new Map<string, string>();
  private readonly commandOutputDeltas = new Map<string, string>();
  private readonly agentMessageDeltas = new Map<string, string>();
  private readonly goalPresenceLoading = new Set<string>();
  private readonly removedThreads = new Set<string>();
  private readonly sessionGenerations = new Map<string, number>();

  constructor(
    private readonly repositories: Repositories,
    private readonly adapter: AgentBackend,
    private readonly runtimes: ThreadRuntimeRegistry,
  ) {}

  isRemoved(threadId: string): boolean {
    return this.removedThreads.has(threadId);
  }

  clearSession(threadId: string): void {
    this.sessionSnapshots.delete(threadId);
    this.sessionPrefills.delete(threadId);
    this.goalPresence.delete(threadId);
    this.goalPresenceLoading.delete(threadId);
    this.clearStreamingDeltaBuffers(threadId);
    this.markSessionRemoved(threadId);
  }

  async listSessions(options: { projectId?: string; search?: string; sortDirection?: "asc" | "desc" } = {}): Promise<SessionSummary[]> {
    const mappings = this.repositories.listProjectSessions(options.projectId);
    const teams = (this.repositories.listTeams?.() ?? []).filter(team => !options.projectId || team.projectId === options.projectId);
    const members = new Set(teams.flatMap(team => team.members?.map(m => m.threadId) ?? []));
    for (const mapping of mappings) this.restoreSession(mapping.thread_id);
    void this.ensureGoalPresence(mappings.map((mapping) => mapping.thread_id));
    await this.ensureForkSnapshots(mappings);
    const mapped = new Map(mappings.map((item) => [item.thread_id, item]));
    const summaries = mappings.filter(m => !members.has(m.thread_id)).map((mapping) => this.sessionSummary(mapping, mapped));
    summaries.push(...teams);
    return summaries
      .filter((summary) => sessionSummaryMatchesSearch(summary, options.search))
      .sort((left, right) => Number(right.pinned) - Number(left.pinned)
        || (options.sortDirection === "asc" ? 1 : -1) * (left.updatedAt - right.updatedAt));
  }

  sessionSummary(mapping: ProjectSessionRow, mapped = new Map<string, ProjectSessionRow>()): SessionSummary {
    const snapshot = this.sessionSnapshots.get(mapping.thread_id);
    const parentMapping = mapping.parent_thread_id
      ? mapped.get(mapping.parent_thread_id) ?? this.repositories.getProjectSession?.(mapping.parent_thread_id)
      : null;
    const parentSnapshot = mapping.parent_thread_id ? this.sessionSnapshots.get(mapping.parent_thread_id) : undefined;
    const boundaryTurns = parentSnapshot?.turns ?? snapshot?.turns ?? [];
    const forkTurnIndex = mapping.fork_turn_id ? boundaryTurns.findIndex((turn) => turn.id === mapping.fork_turn_id) : -1;
    const preview = snapshot?.preview ?? mapping.summary_preview ?? "";
    return {
      threadId: mapping.thread_id,
      backend: sessionBackend(mapping.thread_id),
      projectId: mapping.project_id,
      title: snapshot?.name || snapshot?.preview || mapping.summary_title || preview || "Untitled session",
      preview,
      cwd: snapshot?.cwd ?? mapping.cwd_snapshot ?? "",
      sourceKind: mapping.source_kind ?? "unknown",
      createdAt: snapshot ? snapshot.createdAt * 1_000 : mapping.summary_created_at ?? mapping.added_at,
      updatedAt: snapshot ? snapshot.updatedAt * 1_000 : mapping.summary_updated_at ?? mapping.last_seen_at,
      origin: mapping.origin,
      parentThreadId: mapping.parent_thread_id,
      forkTurnId: mapping.fork_turn_id,
      forkSourceTitle: mapping.parent_thread_id
        ? parentSnapshot?.name || parentSnapshot?.preview || parentMapping?.summary_title || parentMapping?.summary_preview || null
        : null,
      forkTurnNumber: forkTurnIndex >= 0 ? forkTurnIndex + 1 : null,
      turnCount: snapshot?.turns.length,
      runtimeState: this.runtimes.get?.(mapping.thread_id)?.state ?? "idle",
      hasGoal: this.goalPresence.get(mapping.thread_id) ?? false,
      pinned: mapping.pinned === 1,
    };
  }

  snapshotSummary(
    snapshot: SessionSnapshot,
    metadata: Pick<SessionSummary, "projectId" | "origin" | "parentThreadId" | "forkTurnId">,
  ): SessionSummary {
    const parentSnapshot = metadata.parentThreadId ? this.sessionSnapshots.get(metadata.parentThreadId) : undefined;
    const parentMapping = metadata.parentThreadId ? this.repositories.getProjectSession?.(metadata.parentThreadId) : null;
    const boundaryTurns = parentSnapshot?.turns ?? snapshot.turns;
    const forkTurnIndex = metadata.forkTurnId ? boundaryTurns.findIndex((turn) => turn.id === metadata.forkTurnId) : -1;
    return {
      threadId: snapshot.id,
      backend: sessionBackend(snapshot.id),
      projectId: metadata.projectId,
      title: snapshot.name || snapshot.preview || "Untitled session",
      preview: snapshot.preview,
      cwd: snapshot.cwd,
      sourceKind: sessionBackend(snapshot.id) === "codex" ? "appServer" : sessionBackend(snapshot.id),
      createdAt: snapshot.createdAt * 1_000,
      updatedAt: snapshot.updatedAt * 1_000,
      origin: metadata.origin,
      parentThreadId: metadata.parentThreadId,
      forkTurnId: metadata.forkTurnId,
      forkSourceTitle: metadata.parentThreadId
        ? parentSnapshot?.name || parentSnapshot?.preview || parentMapping?.summary_title || parentMapping?.summary_preview || null
        : null,
      forkTurnNumber: forkTurnIndex >= 0 ? forkTurnIndex + 1 : null,
      turnCount: snapshot.turns.length,
      runtimeState: this.runtimes.get?.(snapshot.id)?.state ?? "idle",
      hasGoal: this.goalPresence.get(snapshot.id) ?? false,
      pinned: false,
    };
  }

  persistSessionSummary(threadId: string): void {
    const snapshot = this.sessionSnapshots.get(threadId);
    if (!snapshot) return;
    this.repositories.setSessionSummary?.(threadId, {
      title: snapshot.name || snapshot.preview || "Untitled session",
      preview: snapshot.preview,
      createdAt: snapshot.createdAt * 1_000,
      updatedAt: snapshot.updatedAt * 1_000,
    });
  }

  clearPrefillAfterTurnStart(threadId: string, turns: SnapshotTurn[]): void {
    if (turns.length) this.sessionPrefills.delete(threadId);
  }

  restoreSession(threadId: string): void {
    this.removedThreads.delete(threadId);
    this.runtimes.restoreThread?.(threadId);
  }

  markSessionRemoved(threadId: string): void {
    this.removedThreads.add(threadId);
    this.sessionGenerations.set(threadId, (this.sessionGenerations.get(threadId) ?? 0) + 1);
  }

  updateSessionSnapshot(event: AdapterEvent): void {
    const threadId = "threadId" in event ? event.threadId : undefined;
    if (threadId && this.removedThreads.has(threadId)) return;
    if (event.type === "turnStarted") this.sessionPrefills.delete(event.threadId);
    if (event.type === "goalUpdated") this.goalPresence.set(event.threadId, true);
    if (event.type === "goalCleared") this.goalPresence.set(event.threadId, false);
    if (!threadId || !this.sessionSnapshots.has(threadId)) return;
    if (event.type === "nameUpdated") {
      this.setSnapshotName(threadId, event.name ?? null);
      return;
    }
    if (event.type === "turnStarted" || event.type === "turnCompleted") {
      this.upsertSnapshotTurn(threadId, event.turn);
      this.persistSessionSummary(threadId);
      if (event.type === "turnCompleted") this.clearStreamingDeltaBuffers(threadId);
      return;
    }
    if (event.type === "itemUpserted") {
      const item = event.item.type === "commandExecution"
        ? this.withBufferedCommandOutput(threadId, event.item)
        : event.item.type === "agentMessage"
          ? this.withBufferedAgentMessage(threadId, event.item)
          : event.item;
      this.upsertSnapshotItem(threadId, event.turnId, item);
      if (event.completed && item.type === "commandExecution") {
        this.commandOutputDeltas.delete(this.streamingDeltaKey(threadId, item.id));
      }
      if (event.completed && item.type === "agentMessage") {
        this.agentMessageDeltas.delete(this.streamingDeltaKey(threadId, item.id));
      }
      return;
    }
    if (event.type === "itemDelta" && event.delta.kind === "commandOutput" && event.turnId) {
      this.appendSnapshotCommandDelta(threadId, event.turnId, event.delta.itemId, event.delta.delta);
      return;
    }
    if (event.type === "itemDelta" && event.delta.kind === "agentMessage" && event.turnId) {
      this.appendSnapshotAgentDelta(threadId, event.turnId, event.delta.itemId, event.delta.delta);
    }
  }

  setSnapshotName(threadId: string, name: string | null): void {
    const snapshot = this.sessionSnapshots.get(threadId);
    if (!snapshot) return;
    this.sessionSnapshots.set(threadId, { ...snapshot, name, updatedAt: Math.floor(Date.now() / 1_000) });
    this.persistSessionSummary(threadId);
  }

  upsertSnapshotTurn(threadId: string, turn: SnapshotTurn): void {
    const snapshot = this.sessionSnapshots.get(threadId);
    if (!snapshot) return;
    const turns = [...snapshot.turns];
    const index = turns.findIndex((candidate) => candidate.id === turn.id);
    if (index < 0) turns.push(terminalizeSnapshotTurn(turn));
    else turns[index] = terminalizeSnapshotTurn({ ...turn, items: mergeSnapshotItems(turn.items, turns[index]!.items) });
    this.sessionSnapshots.set(threadId, { ...snapshot, turns, updatedAt: Math.floor(Date.now() / 1_000) });
  }

  private upsertSnapshotItem(threadId: string, turnId: string, item: SnapshotItem): void {
    const snapshot = this.sessionSnapshots.get(threadId);
    if (!snapshot) return;
    const turnIndex = snapshot.turns.findIndex((candidate) => candidate.id === turnId);
    const turn = snapshot.turns[turnIndex];
    if (!turn) return;
    // This is already a copy of the live list. Only independent snapshots need
    // sequence alignment. Keep the same overlap and late-completion handling.
    const items = [...turn.items];
    let index = items.findIndex((candidate) => candidate.id === item.id);
    if (index < 0 && item.type === "userMessage" && item.clientId) {
      const clientId = item.clientId;
      index = items.findIndex((candidate) => candidate.type === "userMessage" && candidate.clientId === clientId);
    }
    const current = items[index];
    if (current?.type === "agentMessage" && item.type === "agentMessage") {
      item = { ...current, ...item, text: mergeStreamingText(current.text, item.text) };
    } else if (current && item.type !== "plan") {
      item = richerItem(item, current);
    }
    items[index < 0 ? items.length : index] = terminalizeSnapshotItem(item, turn.status);
    const turns = [...snapshot.turns];
    turns[turnIndex] = { ...turn, items };
    this.sessionSnapshots.set(threadId, { ...snapshot, turns, updatedAt: Math.floor(Date.now() / 1_000) });
  }

  private appendSnapshotCommandDelta(threadId: string, turnId: string, itemId: string, delta: string): void {
    const key = this.streamingDeltaKey(threadId, itemId);
    const buffered = (this.commandOutputDeltas.get(key) ?? "") + delta;
    this.commandOutputDeltas.set(key, buffered);
    const snapshot = this.sessionSnapshots.get(threadId);
    const turn = snapshot?.turns.find((candidate) => candidate.id === turnId);
    const command = turn?.items.find((item) => item.id === itemId && item.type === "commandExecution");
    if (!turn || !command || command.type !== "commandExecution") return;
    this.upsertSnapshotItem(threadId, turnId, {
      ...command,
      aggregatedOutput: `${command.aggregatedOutput ?? ""}${delta}` || null,
    });
  }

  private withBufferedCommandOutput(
    threadId: string,
    item: Extract<SnapshotItem, { type: "commandExecution" }>,
  ): Extract<SnapshotItem, { type: "commandExecution" }> {
    const buffered = this.commandOutputDeltas.get(this.streamingDeltaKey(threadId, item.id));
    return buffered ? { ...item, aggregatedOutput: mergeStreamingText(buffered, item.aggregatedOutput) || null } : item;
  }

  private appendSnapshotAgentDelta(threadId: string, turnId: string, itemId: string, delta: string): void {
    const key = this.streamingDeltaKey(threadId, itemId);
    const buffered = (this.agentMessageDeltas.get(key) ?? "") + delta;
    this.agentMessageDeltas.set(key, buffered);
    const snapshot = this.sessionSnapshots.get(threadId);
    const turn = snapshot?.turns.find((candidate) => candidate.id === turnId);
    const message = turn?.items.find((item) => item.id === itemId && item.type === "agentMessage");
    if (!turn || !message || message.type !== "agentMessage") return;
    this.upsertSnapshotItem(threadId, turnId, {
      ...message,
      text: mergeStreamingText(message.text, buffered),
    });
  }

  private withBufferedAgentMessage(
    threadId: string,
    item: Extract<SnapshotItem, { type: "agentMessage" }>,
  ): Extract<SnapshotItem, { type: "agentMessage" }> {
    const buffered = this.agentMessageDeltas.get(this.streamingDeltaKey(threadId, item.id));
    return buffered ? { ...item, text: mergeStreamingText(buffered, item.text) } : item;
  }

  private clearStreamingDeltaBuffers(threadId: string): void {
    const prefix = `${threadId}\u0000`;
    for (const key of this.commandOutputDeltas.keys()) {
      if (key.startsWith(prefix)) this.commandOutputDeltas.delete(key);
    }
    for (const key of this.agentMessageDeltas.keys()) {
      if (key.startsWith(prefix)) this.agentMessageDeltas.delete(key);
    }
  }

  private streamingDeltaKey(threadId: string, itemId: string): string {
    return `${threadId}\u0000${itemId}`;
  }

  async ensureGoalPresence(threadIds: string[]): Promise<void> {
    const unknown = [...new Set(threadIds)].filter((threadId) => !this.goalPresence.has(threadId) && !this.goalPresenceLoading.has(threadId));
    const generations = new Map(unknown.map((threadId) => [threadId, this.sessionGenerations.get(threadId) ?? 0]));
    for (const threadId of unknown) this.goalPresenceLoading.add(threadId);
    for (let index = 0; index < unknown.length; index += 8) {
      await Promise.all(unknown.slice(index, index + 8).map(async (threadId) => {
        const generation = generations.get(threadId)!;
        try {
          if (this.removedThreads.has(threadId)) return;
          const goal = await this.adapter.getGoal(threadId);
          if (this.removedThreads.has(threadId) || (this.sessionGenerations.get(threadId) ?? 0) !== generation) return;
          this.goalPresence.set(threadId, goal !== null);
          if (goal) this.runtimes.notifySessionSummaryUpdated(threadId, "goal-loaded");
        } catch {
          // A transient app-server failure must remain retryable on the next list request.
        } finally {
          this.goalPresenceLoading.delete(threadId);
        }
      }));
    }
  }

  async ensureForkSnapshots(mappings: ProjectSessionRow[]): Promise<void> {
    const threadIds = [...new Set(mappings
      .filter((mapping) => mapping.fork_turn_id && !this.sessionSnapshots.has(mapping.thread_id))
      .map((mapping) => mapping.thread_id))];
    const generations = new Map(threadIds.map((threadId) => [threadId, this.sessionGenerations.get(threadId) ?? 0]));
    for (let index = 0; index < threadIds.length; index += 8) {
      await Promise.all(threadIds.slice(index, index + 8).map(async (threadId) => {
        const generation = generations.get(threadId)!;
        try {
          if (this.removedThreads.has(threadId)) return;
          const snapshot = await this.adapter.readSession(threadId);
          if (this.removedThreads.has(threadId) || (this.sessionGenerations.get(threadId) ?? 0) !== generation) return;
          this.sessionSnapshots.set(threadId, snapshot);
          this.persistSessionSummary(threadId);
        } catch {
          // Fork provenance is supplemental metadata. A transient read failure
          // must not prevent the Session list itself from rendering.
        }
      }));
    }
  }
  async activeTurnIdForInterrupt(threadId: string): Promise<string | undefined> {
    const runtime = this.runtimes.get(threadId);
    if (runtime.activeTurnId) return runtime.activeTurnId;
    if (runtime.state !== "running" && runtime.state !== "waitingForInput") return undefined;

    const cached = this.sessionSnapshots.get(threadId);
    if (this.runtimes.getSideChat(threadId)) {
      const activeTurnId = [...(cached?.turns ?? [])].reverse().find((turn) => turn.status === "inProgress")?.id;
      if (!activeTurnId) throw new ActiveTurnIdentityError();
      this.runtimes.setActiveTurn(threadId, activeTurnId);
      return activeTurnId;
    }

    let persisted: SessionSnapshot;
    try {
      persisted = await this.adapter.readSession(threadId);
    } catch (error) {
      if (isUnmaterializedSessionReadError(error)) throw new ActiveTurnIdentityError();
      throw error;
    }
    const thread = cached ? mergeSessionSnapshot(persisted, cached) : terminalizeSessionSnapshot(persisted);
    this.sessionSnapshots.set(threadId, thread);
    const activeTurnId = [...thread.turns].reverse().find((turn) => turn.status === "inProgress")?.id;
    if (!activeTurnId) throw new ActiveTurnIdentityError();
    this.runtimes.setActiveTurn(threadId, activeTurnId);
    return activeTurnId;
  }

}
