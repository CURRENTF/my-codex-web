import { sessionBackend, type AdapterEvent, type SessionSettings } from "@codex-web/shared-types";
import { OperationUncertainError } from "@codex-web/codex-adapter";
import type { AgentBackend } from "../backends/agent-backend.js";
import type { AttachmentStore } from "../persistence/attachment-store.js";
import type { Repositories } from "../persistence/database.js";
import type { KeyedOperationLock } from "../infra/keyed-operation-lock.js";
import type { ProjectIndexer } from "./project-indexer.js";
import type { ThreadRuntimeRegistry } from "./runtime-registry.js";
import { isUnmaterializedSessionReadError, ReconciliationPendingError, SessionDisconnectedError, UncertainTurnAppliedError } from "./session-errors.js";
import type { SessionMessageReferences } from "./session-message-references.js";
import type { SessionSettingsStore } from "./session-settings.js";
import type { SessionSnapshotCache } from "./session-snapshot-cache.js";
import { mergeSessionSnapshot, snapshotHasClientUserMessage, terminalizeSessionSnapshot, type SessionSnapshot } from "./session-snapshot.js";

export function recoveryThreadSource(kind: "session" | "fork", scope: string, clientRequestId: string): string {
  return `codex-web-${kind}:${encodeURIComponent(scope)}:${clientRequestId}`;
}

export interface PendingForkRecovery {
  threadSource: string;
  parentThreadId: string;
  projectId: string;
  lastTurnId: string | null;
  expectedTurnIds: string[];
  empty: boolean;
  inheritGoal: boolean;
  settings: SessionSettings;
  prefill?: string;
  recoveryDeadlineAt?: number;
  background?: boolean;
  abandonAt?: number;
}

export interface PendingSessionRecovery {
  threadSource: string;
  projectId: string;
  settings: SessionSettings;
  recoveryDeadlineAt?: number;
  background?: boolean;
  abandonAt?: number;
}

interface PendingSteerRecovery {
  expectedTurnId: string;
  clientUserMessageId: string;
  draft: string;
  attachmentIds?: string[];
}

type ForkRecoveryOutcome = "finalized" | "discard" | "retry";
type SessionRecoveryOutcome = "finalized" | "discard" | "retry";
const UNCERTAIN_FORK_RECOVERY_ATTEMPTS = 3;
const UNCERTAIN_FORK_RECOVERY_DELAY_MS = 100;
const UNCERTAIN_CHILD_RECOVERY_TIMEOUT_MS = 30_000;
export const UNCERTAIN_CHILD_BACKGROUND_TTL_MS = 5 * 60_000;
export const DEFERRED_CHILD_RECOVERY_DELAY_MS = 1_000;
const UNCERTAIN_TURN_RECONCILIATION_ATTEMPTS = 3;
const UNCERTAIN_TURN_RECONCILIATION_DELAY_MS = 100;

interface RecoveryEffects {
  clearSession(threadId: string): void;
  clearSideChat(threadId: string): void;
  clearUserMessageResult(threadId: string, operation: "turn" | "steer", clientUserMessageId: string): void;
  onDeferredRecoveryError(error: unknown): void;
}

export class SessionRecovery {
  readonly uncertainSessions = new Map<string, PendingSessionRecovery>();
  readonly observedSessions = new Map<string, SessionSnapshot>();
  readonly uncertainForks = new Map<string, PendingForkRecovery>();
  readonly observedForks = new Map<string, SessionSnapshot>();
  private readonly uncertainArchives = new Set<string>();
  readonly uncertainTurnBaselines = new Map<string, string | undefined>();
  readonly uncertainTurnMessageIds = new Map<string, string>();
  readonly uncertainTurnDrafts = new Map<string, string>();
  private readonly uncertainTurnAttachmentIds = new Map<string, string[]>();
  private readonly uncertainSteers = new Map<string, PendingSteerRecovery>();
  private childRecovery: Promise<{ sessionRecoveryPending: boolean; forkRecoveryPending: boolean }> | null = null;
  private childRecoveryTimer: NodeJS.Timeout | null = null;
  private recoveryCriticalOperations = 0;

  constructor(
    private readonly repositories: Repositories,
    private readonly adapter: AgentBackend,
    private readonly indexer: ProjectIndexer,
    private readonly runtimes: ThreadRuntimeRegistry,
    private readonly projectLocks: KeyedOperationLock,
    private readonly sessionLocks: KeyedOperationLock,
    private readonly snapshots: SessionSnapshotCache,
    private readonly sessionSettings: SessionSettingsStore,
    private readonly messageReferences: SessionMessageReferences,
    private readonly effects: RecoveryEffects,
    private readonly attachments?: AttachmentStore,
  ) {}

  hasUncertainTurn(threadId: string): boolean {
    return this.uncertainTurnBaselines.has(threadId);
  }

  hasUncertainSteer(threadId: string): boolean {
    return this.uncertainSteers.has(threadId);
  }

  markTurnUncertain(threadId: string, baseline: string | undefined, clientUserMessageId: string, draft: string, attachmentIds: readonly string[]): void {
    this.uncertainTurnBaselines.set(threadId, baseline);
    this.uncertainTurnMessageIds.set(threadId, clientUserMessageId);
    this.uncertainTurnDrafts.set(threadId, draft);
    this.uncertainTurnAttachmentIds.set(threadId, [...attachmentIds]);
    this.runtimes.markOperationUncertain(threadId, baseline);
  }

  markSteerUncertain(threadId: string, recovery: PendingSteerRecovery): void {
    this.uncertainSteers.set(threadId, recovery);
    this.runtimes.markOperationUncertain(threadId, recovery.expectedTurnId);
  }

  clearUncertainTurn(threadId: string): void {
    this.uncertainTurnBaselines.delete(threadId);
    this.uncertainTurnMessageIds.delete(threadId);
    this.uncertainTurnDrafts.delete(threadId);
    this.uncertainTurnAttachmentIds.delete(threadId);
  }

  markArchiveUncertain(threadId: string): void {
    this.uncertainArchives.add(threadId);
  }

  clearSession(threadId: string): void {
    this.uncertainArchives.delete(threadId);
    this.clearUncertainTurn(threadId);
    this.uncertainSteers.delete(threadId);
  }

  get hasCriticalOperations(): boolean {
    return this.recoveryCriticalOperations > 0;
  }

  assertSessionReconciled(threadId: string, operation: string): void {
    if (this.runtimes.get(threadId).state === "disconnected") throw new SessionDisconnectedError(operation);
  }

  async runCritical<T>(operation: () => Promise<T>): Promise<T> {
    this.recoveryCriticalOperations += 1;
    try {
      return await operation();
    } finally {
      this.recoveryCriticalOperations -= 1;
    }
  }

  handleEvent(event: AdapterEvent): void {
    if (event.type === "threadStarted" && event.threadSource) {
      const sessionRecovery = this.uncertainSessions.get(event.threadSource);
      if (sessionRecovery) this.observedSessions.set(event.threadSource, event.thread);
      const recovery = this.uncertainForks.get(event.threadSource);
      if (recovery) this.observedForks.set(event.threadSource, event.thread);
    }
    if (event.type === "turnStarted") {
      this.clearUncertainTurn(event.threadId);
    }
  }

  async createSession(cwd: string, recovery: PendingSessionRecovery, resumeBackend: boolean) {
    this.uncertainSessions.set(recovery.threadSource, recovery);
    this.indexer.markThreadSourcePending?.(recovery.threadSource);
    try {
      const response = await this.adapter.startSession(cwd, recovery.settings, false, recovery.threadSource);
      if (resumeBackend) recovery.settings = (await this.adapter.resumeSession(response.thread.id)).settings;
      this.observedSessions.set(recovery.threadSource, response.thread);
      const result = await this.finalizeCreatedSession(response.thread, recovery, true);
      this.uncertainSessions.delete(recovery.threadSource);
      this.observedSessions.delete(recovery.threadSource);
      this.indexer.restoreThreadSourceDiscovery?.(recovery.threadSource);
      return result;
    } catch (error) {
      if (error instanceof OperationUncertainError) {
        recovery.recoveryDeadlineAt = Date.now() + UNCERTAIN_CHILD_RECOVERY_TIMEOUT_MS;
      } else {
        this.uncertainSessions.delete(recovery.threadSource);
        this.observedSessions.delete(recovery.threadSource);
        this.indexer.restoreThreadSourceDiscovery?.(recovery.threadSource);
      }
      throw error;
    }
  }

  async forkSession(cwd: string, recovery: PendingForkRecovery) {
    this.uncertainForks.set(recovery.threadSource, recovery);
    this.indexer.markThreadSourcePending?.(recovery.threadSource);
    try {
      const response = recovery.empty
        ? await this.adapter.startSession(cwd, recovery.settings, false, recovery.threadSource)
        : await this.adapter.forkSession(recovery.parentThreadId, recovery.lastTurnId, recovery.settings, false, cwd, recovery.threadSource);
      this.observedForks.set(recovery.threadSource, response.thread);
      const result = await this.finalizeFork(response.thread, recovery, true);
      this.uncertainForks.delete(recovery.threadSource);
      this.observedForks.delete(recovery.threadSource);
      this.indexer.restoreThreadSourceDiscovery?.(recovery.threadSource);
      return result;
    } catch (error) {
      if (error instanceof OperationUncertainError) {
        recovery.recoveryDeadlineAt = Date.now() + UNCERTAIN_CHILD_RECOVERY_TIMEOUT_MS;
      } else {
        this.uncertainForks.delete(recovery.threadSource);
        this.observedForks.delete(recovery.threadSource);
        this.indexer.restoreThreadSourceDiscovery?.(recovery.threadSource);
      }
      throw error;
    }
  }

  private async finalizeCreatedSession(thread: SessionSnapshot, recovery: PendingSessionRecovery, rollbackOnFailure: boolean) {
    this.sessionSettings.settings.set(thread.id, recovery.settings);
    this.snapshots.sessionSnapshots.set(thread.id, thread);
    try {
      const now = Date.now();
      this.repositories.upsertProjectSession({
        thread_id: thread.id, project_id: recovery.projectId, cwd_snapshot: thread.cwd,
        source_kind: sessionBackend(thread.id) === "codex" ? "appServer" : sessionBackend(thread.id), origin: "created", parent_thread_id: null, fork_turn_id: null,
        summary_title: thread.name || thread.preview || "Untitled session",
        summary_preview: thread.preview,
        summary_created_at: thread.createdAt * 1_000,
        summary_updated_at: thread.updatedAt * 1_000,
        added_at: now, last_seen_at: now,
      });
    } catch (error) {
      if (rollbackOnFailure && !(await this.rollbackCreatedThread(thread.id))) {
        this.retainUncertainChild(thread.id, recovery);
        throw new OperationUncertainError("thread/start finalization", error);
      }
      throw error;
    }
    this.snapshots.restoreSession(thread.id);
    const summary = this.snapshots.snapshotSummary(thread, { projectId: recovery.projectId, origin: "created", parentThreadId: null, forkTurnId: null });
    this.runtimes.notifySessionSummaryUpdated(thread.id, "session-created");
    return { thread, settings: recovery.settings, summary };
  }

  private async finalizeFork(thread: SessionSnapshot, recovery: PendingForkRecovery, rollbackOnFailure: boolean, applyGoalPolicy = true) {
    this.sessionSettings.settings.set(thread.id, recovery.settings);
    this.snapshots.sessionSnapshots.set(thread.id, thread);
    try {
      const backend = sessionBackend(thread.id);
      if (applyGoalPolicy && backend === "codex") {
        if (recovery.inheritGoal) {
          const goal = await this.adapter.getGoal(recovery.parentThreadId);
          if (goal) await this.adapter.setGoal({ threadId: thread.id, objective: goal.objective, status: goal.status, tokenBudget: goal.tokenBudget });
        } else {
          await this.adapter.clearGoal(thread.id);
        }
      }
      const now = Date.now();
      this.repositories.upsertProjectSession({
        thread_id: thread.id, project_id: recovery.projectId,
        cwd_snapshot: thread.cwd, source_kind: backend === "codex" ? "appServer" : backend, origin: "forked",
        parent_thread_id: recovery.parentThreadId, fork_turn_id: recovery.lastTurnId, added_at: now, last_seen_at: now,
        summary_title: thread.name || thread.preview || "Untitled session",
        summary_preview: thread.preview,
        summary_created_at: thread.createdAt * 1_000,
        summary_updated_at: thread.updatedAt * 1_000,
      });
    } catch (error) {
      if (rollbackOnFailure && !(await this.rollbackCreatedThread(thread.id))) {
        this.retainUncertainChild(thread.id, recovery);
        throw new OperationUncertainError("thread/fork finalization", error);
      }
      throw error;
    }
    this.snapshots.restoreSession(thread.id);
    if (recovery.prefill) this.snapshots.sessionPrefills.set(thread.id, recovery.prefill);
    const summary = this.snapshots.snapshotSummary(thread, {
      projectId: recovery.projectId,
      origin: "forked",
      parentThreadId: recovery.parentThreadId,
      forkTurnId: recovery.lastTurnId,
    });
    if (recovery.prefill) this.runtimes.notifySessionSummaryUpdated(thread.id, "fork-created", { prefill: recovery.prefill });
    else this.runtimes.notifySessionSummaryUpdated(thread.id, "fork-created");
    return { thread, settings: recovery.settings, summary };
  }

  private async recoverUncertainForks(): Promise<boolean> {
    if (!this.uncertainForks.size) return false;
    let pending = false;
    for (const [threadSource, recovery] of this.uncertainForks) {
      const project = this.repositories.getProject(recovery.projectId);
      const parentMapping = this.repositories.getProjectSession(recovery.parentThreadId);
      if (!project || parentMapping?.project_id !== recovery.projectId) {
        this.uncertainForks.delete(threadSource);
        this.observedForks.delete(threadSource);
        this.indexer.restoreThreadSourceDiscovery?.(threadSource);
        continue;
      }
      const knownObserved = this.observedForks.get(threadSource);
      if (recovery.background === true && recovery.abandonAt !== undefined && Date.now() >= recovery.abandonAt) {
        this.uncertainForks.delete(threadSource);
        this.observedForks.delete(threadSource);
        this.indexer.restoreThreadSourceDiscovery?.(threadSource);
        if (knownObserved) this.indexer.restoreSessionDiscovery?.(knownObserved.id);
        continue;
      }
      let observed = this.observedForks.get(threadSource);
      if (!observed) {
        observed = await this.findListedSessionByThreadSource(threadSource);
        if (observed) this.observedForks.set(threadSource, observed);
      }
      if (!observed) {
        recovery.recoveryDeadlineAt ??= Date.now() + UNCERTAIN_CHILD_RECOVERY_TIMEOUT_MS;
        if (Date.now() < recovery.recoveryDeadlineAt) {
          pending = true;
          continue;
        }
        if (recovery.empty) {
          this.uncertainForks.delete(threadSource);
          this.observedForks.delete(threadSource);
          this.indexer.restoreThreadSourceDiscovery?.(threadSource);
          continue;
        }
        recovery.background = true;
        recovery.abandonAt ??= Date.now() + UNCERTAIN_CHILD_BACKGROUND_TTL_MS;
        continue;
      }

      recovery.recoveryDeadlineAt ??= Date.now() + UNCERTAIN_CHILD_RECOVERY_TIMEOUT_MS;
      const finalAttempt = recovery.background === true || Date.now() >= recovery.recoveryDeadlineAt;
      let outcome: ForkRecoveryOutcome = "retry";
      const attemptCount = finalAttempt ? 1 : UNCERTAIN_FORK_RECOVERY_ATTEMPTS;
      for (let attempt = 0; attempt < attemptCount; attempt += 1) {
        outcome = await this.tryRecoverObservedFork(recovery, observed);
        if (outcome !== "retry") break;
        if (attempt + 1 < attemptCount) {
          await new Promise((resolve) => setTimeout(resolve, UNCERTAIN_FORK_RECOVERY_DELAY_MS * 2 ** attempt));
        }
      }
      if (outcome === "retry") {
        if (finalAttempt) {
          if (!recovery.background) {
            recovery.background = true;
            recovery.abandonAt = Date.now() + UNCERTAIN_CHILD_BACKGROUND_TTL_MS;
            this.indexer.markSessionArchived?.(observed.id);
          }
        } else {
          pending = true;
        }
        continue;
      }
      this.uncertainForks.delete(threadSource);
      this.observedForks.delete(threadSource);
      this.indexer.restoreThreadSourceDiscovery?.(threadSource);
      if (recovery.background) this.indexer.restoreSessionDiscovery?.(observed.id);
    }
    return pending;
  }

  private tryRecoverObservedFork(recovery: PendingForkRecovery, observed: SessionSnapshot): Promise<ForkRecoveryOutcome> {
    return this.projectLocks.withKey(recovery.projectId, () => this.sessionLocks.withKey(recovery.parentThreadId, async () => {
      const project = this.repositories.getProject(recovery.projectId);
      const parentMapping = this.repositories.getProjectSession(recovery.parentThreadId);
      if (!project || parentMapping?.project_id !== recovery.projectId) return "discard";
      let recovered = observed;
      if (recovery.empty) {
        if (!(await this.listedSessionExists(observed.id))) return "retry";
      } else {
        try {
          recovered = await this.adapter.readSession(observed.id);
        } catch (error) {
          if (isUnmaterializedSessionReadError(error)) return "retry";
          throw error;
        }
        const exactHistory = recovered.turns.map((turn) => turn.id).join("\u0000") === recovery.expectedTurnIds.join("\u0000");
        if (!exactHistory || recovered.forkedFromId !== recovery.parentThreadId) return "retry";
      }
      await this.finalizeFork(recovered, recovery, false, !recovery.empty || recovery.inheritGoal);
      return "finalized";
    }));
  }

  private async listedSessionExists(threadId: string): Promise<boolean> {
    let cursor: string | null = null;
    do {
      const page = await this.adapter.listSessions({ cursor, limit: 100 });
      if (page.data.some((thread) => thread.id === threadId)) return true;
      cursor = page.nextCursor;
    } while (cursor);
    return false;
  }

  private async findListedSessionByThreadSource(threadSource: string): Promise<SessionSnapshot | undefined> {
    const matches = [];
    let cursor: string | null = null;
    do {
      const page = await this.adapter.listSessions({ cursor, limit: 100 });
      matches.push(...page.data.filter((thread) => thread.threadSource === threadSource));
      if (matches.length > 1) return undefined;
      cursor = page.nextCursor;
    } while (cursor);
    const [thread] = matches;
    return thread ? { ...thread, ephemeral: false, turns: [] } : undefined;
  }

  private async recoverUncertainSessions(): Promise<boolean> {
    if (!this.uncertainSessions.size) return false;
    let pending = false;
    for (const [threadSource, recovery] of this.uncertainSessions) {
      if (!this.repositories.getProject(recovery.projectId)) {
        this.uncertainSessions.delete(threadSource);
        this.observedSessions.delete(threadSource);
        this.indexer.restoreThreadSourceDiscovery?.(threadSource);
        continue;
      }
      const knownObserved = this.observedSessions.get(threadSource);
      if (recovery.background === true && recovery.abandonAt !== undefined && Date.now() >= recovery.abandonAt) {
        this.uncertainSessions.delete(threadSource);
        this.observedSessions.delete(threadSource);
        this.indexer.restoreThreadSourceDiscovery?.(threadSource);
        if (knownObserved) this.indexer.restoreSessionDiscovery?.(knownObserved.id);
        continue;
      }
      let observed = this.observedSessions.get(threadSource);
      if (!observed) {
        observed = await this.findListedSessionByThreadSource(threadSource);
        if (observed) this.observedSessions.set(threadSource, observed);
      }
      if (!observed) {
        recovery.recoveryDeadlineAt ??= Date.now() + UNCERTAIN_CHILD_RECOVERY_TIMEOUT_MS;
        if (Date.now() < recovery.recoveryDeadlineAt) {
          pending = true;
          continue;
        }
        this.uncertainSessions.delete(threadSource);
        this.observedSessions.delete(threadSource);
        this.indexer.restoreThreadSourceDiscovery?.(threadSource);
        continue;
      }
      recovery.recoveryDeadlineAt ??= Date.now() + UNCERTAIN_CHILD_RECOVERY_TIMEOUT_MS;
      const finalAttempt = recovery.background === true || Date.now() >= recovery.recoveryDeadlineAt;
      let outcome: SessionRecoveryOutcome = "retry";
      const attemptCount = finalAttempt ? 1 : UNCERTAIN_FORK_RECOVERY_ATTEMPTS;
      for (let attempt = 0; attempt < attemptCount; attempt += 1) {
        outcome = await this.tryRecoverObservedSession(recovery, observed);
        if (outcome !== "retry") break;
        if (attempt + 1 < attemptCount) {
          await new Promise((resolve) => setTimeout(resolve, UNCERTAIN_FORK_RECOVERY_DELAY_MS * 2 ** attempt));
        }
      }
      if (outcome === "retry") {
        if (finalAttempt) {
          if (!recovery.background) {
            recovery.background = true;
            recovery.abandonAt = Date.now() + UNCERTAIN_CHILD_BACKGROUND_TTL_MS;
            this.indexer.markSessionArchived?.(observed.id);
          }
        } else {
          pending = true;
        }
        continue;
      }
      this.uncertainSessions.delete(threadSource);
      this.observedSessions.delete(threadSource);
      this.indexer.restoreThreadSourceDiscovery?.(threadSource);
      if (recovery.background) this.indexer.restoreSessionDiscovery?.(observed.id);
    }
    return pending;
  }

  private tryRecoverObservedSession(recovery: PendingSessionRecovery, observed: SessionSnapshot): Promise<SessionRecoveryOutcome> {
    return this.projectLocks.withKey(recovery.projectId, async () => {
      if (!this.repositories.getProject(recovery.projectId)) return "discard";
      if (!(await this.listedSessionExists(observed.id))) return "retry";
      await this.finalizeCreatedSession(observed, recovery, false);
      return "finalized";
    });
  }

  async recoverDeferredChildren(): Promise<void> {
    await this.recoverChildren();
  }

  async reconcileAfterReconnect(): Promise<void> {
    await this.recoverUncertainArchives();
    const { sessionRecoveryPending, forkRecoveryPending } = await this.recoverChildren();
    const sideChats = this.runtimes.listSideChats();
    const sideChatIds = new Set(sideChats.map((sideChat) => sideChat.threadId));
    await Promise.all(sideChats.map((sideChat) => this.sessionLocks.withKey(sideChat.threadId, async () => {
      this.effects.clearSideChat(sideChat.threadId);
    })));
    const disconnected = this.runtimes.list().filter((runtime) => runtime.state === "disconnected" && !sideChatIds.has(runtime.threadId));
    await Promise.all(disconnected.map((runtime) => this.sessionLocks.withKey(runtime.threadId, async () => {
      try {
        await this.sessionSettings.resumeWithPreferredSettings(runtime.threadId);
        const snapshot = await this.adapter.readSession(runtime.threadId);
        await this.reconcileRuntimeSnapshot(runtime.threadId, snapshot);
      } catch {
        // The previous Turn's outcome is unknown after an App Server crash.
        // Keep the explicit disconnected state until a later successful read.
      }
    })));
    if (sessionRecoveryPending || forkRecoveryPending) throw new ReconciliationPendingError();
  }

  async reconcileRuntimeSnapshot(threadId: string, initialSnapshot: SessionSnapshot): Promise<SessionSnapshot> {
    let snapshot = initialSnapshot;
    for (let attempt = 0; attempt < UNCERTAIN_TURN_RECONCILIATION_ATTEMPTS; attempt += 1) {
      this.snapshots.sessionSnapshots.set(threadId, snapshot);
      this.snapshots.clearPrefillAfterTurnStart(threadId, snapshot.turns);
      const uncertainSteer = this.uncertainSteers.get(threadId);
      if (uncertainSteer) {
        if (snapshotHasClientUserMessage(snapshot, uncertainSteer.expectedTurnId, uncertainSteer.clientUserMessageId)) {
          this.uncertainSteers.delete(threadId);
          this.runtimes.confirmUncertainTurnApplied(
            threadId,
            snapshot.turns,
            this.activeSteerTurnId(snapshot, uncertainSteer.expectedTurnId),
          );
          return snapshot;
        }
        if (attempt + 1 === UNCERTAIN_TURN_RECONCILIATION_ATTEMPTS) return snapshot;
        await new Promise((resolve) => setTimeout(resolve, UNCERTAIN_TURN_RECONCILIATION_DELAY_MS * 2 ** attempt));
        const persisted = await this.adapter.readSession(threadId);
        snapshot = mergeSessionSnapshot(persisted, snapshot);
        continue;
      }
      const outcome = this.runtimes.reconcileFromSnapshot(threadId, snapshot.turns);
      if (outcome !== "uncertainTurnUnchanged") {
        const baseline = this.uncertainTurnBaselines.get(threadId);
        const lastTurn = snapshot.turns.at(-1);
        if (this.uncertainTurnBaselines.has(threadId) && lastTurn && lastTurn.id !== baseline) {
          this.clearUncertainTurn(threadId);
          if (outcome === "unresolved") this.runtimes.confirmUncertainTurnApplied(threadId, snapshot.turns);
        }
        return snapshot;
      }
      if (attempt + 1 === UNCERTAIN_TURN_RECONCILIATION_ATTEMPTS) {
        return snapshot;
      }
      await new Promise((resolve) => setTimeout(resolve, UNCERTAIN_TURN_RECONCILIATION_DELAY_MS * 2 ** attempt));
      const persisted = await this.adapter.readSession(threadId);
      snapshot = mergeSessionSnapshot(persisted, snapshot);
    }
    return snapshot;
  }

  async resolveUncertainTurn(threadId: string): Promise<{ status: "notApplied" | "alreadyResolved"; clientUserMessageId?: string; draft?: string }> {
    const uncertainSteer = this.uncertainSteers.get(threadId);
    if (!uncertainSteer && !this.uncertainTurnBaselines.has(threadId)) return { status: "alreadyResolved" };
    const baseline = this.uncertainTurnBaselines.get(threadId);
    const persisted = await this.adapter.readSession(threadId);
    const cached = this.snapshots.sessionSnapshots.get(threadId);
    const snapshot = cached ? mergeSessionSnapshot(persisted, cached) : terminalizeSessionSnapshot(persisted);
    this.snapshots.sessionSnapshots.set(threadId, snapshot);
    this.snapshots.clearPrefillAfterTurnStart(threadId, snapshot.turns);
    if (uncertainSteer) {
      if (snapshotHasClientUserMessage(snapshot, uncertainSteer.expectedTurnId, uncertainSteer.clientUserMessageId)) {
        this.uncertainSteers.delete(threadId);
        this.runtimes.confirmUncertainTurnApplied(
          threadId,
          snapshot.turns,
          this.activeSteerTurnId(snapshot, uncertainSteer.expectedTurnId),
        );
        throw new UncertainTurnAppliedError();
      }
      await this.attachments?.releaseClaims(uncertainSteer.attachmentIds ?? []);
      this.messageReferences.removePersistedSkillReferences(threadId, uncertainSteer.clientUserMessageId);
      this.messageReferences.removePersistedAttachmentReferences(threadId, uncertainSteer.clientUserMessageId);
      this.uncertainSteers.delete(threadId);
      this.effects.clearUserMessageResult(threadId, "steer", uncertainSteer.clientUserMessageId);
      this.runtimes.confirmUncertainTurnNotApplied(
        threadId,
        snapshot.turns,
        this.activeSteerTurnId(snapshot, uncertainSteer.expectedTurnId),
      );
      return {
        status: "notApplied",
        clientUserMessageId: uncertainSteer.clientUserMessageId,
        draft: uncertainSteer.draft,
        ...(uncertainSteer.attachmentIds?.length ? { attachmentIds: uncertainSteer.attachmentIds } : {}),
      };
    }
    const lastTurn = snapshot.turns.at(-1);
    if (lastTurn && lastTurn.id !== baseline) {
      this.clearUncertainTurn(threadId);
      this.runtimes.confirmUncertainTurnApplied(threadId, snapshot.turns);
      throw new UncertainTurnAppliedError();
    }
    const clientUserMessageId = this.uncertainTurnMessageIds.get(threadId);
    const draft = this.uncertainTurnDrafts.get(threadId);
    const attachmentIds = this.uncertainTurnAttachmentIds.get(threadId);
    await this.attachments?.releaseClaims(attachmentIds ?? []);
    if (clientUserMessageId) {
      this.messageReferences.removePersistedSkillReferences(threadId, clientUserMessageId);
      this.messageReferences.removePersistedAttachmentReferences(threadId, clientUserMessageId);
    }
    this.clearUncertainTurn(threadId);
    if (clientUserMessageId) this.effects.clearUserMessageResult(threadId, "turn", clientUserMessageId);
    this.runtimes.confirmUncertainTurnNotApplied(threadId, snapshot.turns);
    return { status: "notApplied", ...(clientUserMessageId ? { clientUserMessageId } : {}), ...(draft ? { draft } : {}), ...(attachmentIds?.length ? { attachmentIds } : {}) };
  }

  private async recoverUncertainArchives(): Promise<void> {
    if (!this.uncertainArchives.size) return;
    const unarchived = new Set<string>();
    let cursor: string | null = null;
    do {
      const page = await this.adapter.listSessions({ cursor, limit: 100, archived: false });
      for (const thread of page.data) unarchived.add(thread.id);
      cursor = page.nextCursor;
    } while (cursor);
    for (const threadId of [...this.uncertainArchives]) {
      this.uncertainArchives.delete(threadId);
      if (unarchived.has(threadId)) {
        this.indexer.restoreSessionDiscovery?.(threadId);
        continue;
      }
      this.repositories.removeProjectSession(threadId);
      this.effects.clearSession(threadId);
      this.runtimes.notifySessionSummaryUpdated(threadId, "archived-after-reconnect");
    }
  }

  private recoverChildren(): Promise<{ sessionRecoveryPending: boolean; forkRecoveryPending: boolean }> {
    if (this.childRecovery) return this.childRecovery;
    let tracked!: Promise<{ sessionRecoveryPending: boolean; forkRecoveryPending: boolean }>;
    tracked = (async () => {
      const sessionRecoveryPending = await this.recoverUncertainSessions();
      const forkRecoveryPending = await this.recoverUncertainForks();
      return { sessionRecoveryPending, forkRecoveryPending };
    })().finally(() => {
      if (this.childRecovery === tracked) this.childRecovery = null;
      this.syncDeferredChildRecoveryTimer();
    });
    this.childRecovery = tracked;
    return tracked;
  }

  async rollbackCreatedThread(threadId: string): Promise<boolean> {
    try { this.repositories.removeProjectSession?.(threadId); } catch { /* best-effort rollback after a database failure */ }
    this.effects.clearSession(threadId);
    try {
      await this.adapter.archiveSession(threadId);
      return true;
    } catch {
      return false;
    }
  }

  private retainUncertainChild(threadId: string, recovery: PendingSessionRecovery | PendingForkRecovery): void {
    recovery.background = true;
    recovery.recoveryDeadlineAt = Date.now();
    recovery.abandonAt = Date.now() + UNCERTAIN_CHILD_BACKGROUND_TTL_MS;
    this.indexer.markSessionArchived?.(threadId);
    this.indexer.scanAllInBackground?.();
    this.syncDeferredChildRecoveryTimer();
  }

  private activeSteerTurnId(snapshot: SessionSnapshot, expectedTurnId: string): string | undefined {
    return snapshot.turns.find((turn) => turn.id === expectedTurnId && turn.status === "inProgress")?.id;
  }

  private hasBackgroundChildRecovery(): boolean {
    return [...this.uncertainSessions.values(), ...this.uncertainForks.values()]
      .some((recovery) => recovery.background === true);
  }

  private syncDeferredChildRecoveryTimer(): void {
    if (!this.hasBackgroundChildRecovery()) {
      if (this.childRecoveryTimer) clearTimeout(this.childRecoveryTimer);
      this.childRecoveryTimer = null;
      return;
    }
    if (this.childRecoveryTimer) return;
    this.childRecoveryTimer = setTimeout(() => {
      this.childRecoveryTimer = null;
      void this.recoverDeferredChildren()
        .catch((error: unknown) => this.effects.onDeferredRecoveryError(error))
        .finally(() => this.syncDeferredChildRecoveryTimer());
    }, DEFERRED_CHILD_RECOVERY_DELAY_MS);
    this.childRecoveryTimer.unref();
  }

  dispose(): void {
    if (this.childRecoveryTimer) clearTimeout(this.childRecoveryTimer);
    this.childRecoveryTimer = null;
  }

}
