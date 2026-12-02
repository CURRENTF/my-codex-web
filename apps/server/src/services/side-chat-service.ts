import { sessionBackend, type SideChatRuntime } from "@codex-web/shared-types";
import type { AgentBackend } from "../backends/agent-backend.js";
import type { Repositories } from "../persistence/database.js";
import type { KeyedOperationLock } from "../infra/keyed-operation-lock.js";
import type { ThreadRuntimeRegistry } from "./runtime-registry.js";
import { ActiveTurnIdentityError, isSteerTurnConflictError, isUnmaterializedSessionReadError, SideChatCloseTimeoutError } from "./session-errors.js";
import type { SessionRecovery } from "./session-recovery.js";
import { requireAvailableProject, requireMapping, type SessionSettingsStore } from "./session-settings.js";
import type { SessionSnapshotCache } from "./session-snapshot-cache.js";
import { assertValidForkBoundary, type SessionSnapshot } from "./session-snapshot.js";

export const SIDE_CHAT_ACTIVE_TURN_ID_WAIT_MS = 2_000;
export const SIDE_CHAT_TERMINAL_WAIT_MS = 30_000;

export function assertPersistentSession(runtimes: ThreadRuntimeRegistry, threadId: string, capability: string): void {
  if (runtimes.getSideChat(threadId)) throw new Error(`Side Chat does not support ${capability}`);
}

export class SideChatService {
  constructor(
    private readonly repositories: Repositories,
    private readonly adapter: AgentBackend,
    private readonly runtimes: ThreadRuntimeRegistry,
    private readonly sessionLocks: KeyedOperationLock,
    private readonly snapshots: SessionSnapshotCache,
    private readonly sessionSettings: SessionSettingsStore,
    private readonly recovery: SessionRecovery,
    private readonly readSessionUnlocked: (threadId: string) => Promise<{ thread: SessionSnapshot }>,
  ) {}

  async createSideChat(parentThreadId: string, anchorTurnId: string | null) {
    const backend = sessionBackend(parentThreadId);
    if (backend === "pi") throw Object.assign(new Error("pi 暂不支持 Side Chat"), { statusCode: 400 });
    assertPersistentSession(this.runtimes, parentThreadId, "nested Side Chat");
    return this.sessionLocks.withKeys([parentThreadId, `side-chat:${parentThreadId}`], () => this.recovery.runCritical(async () => {
      this.recovery.assertSessionReconciled(parentThreadId, "Side Chat");
      const existing = this.runtimes.listSideChats().find((sideChat) => sideChat.parentThreadId === parentThreadId);
      if (existing) return existing;
      let source = this.snapshots.sessionSnapshots.get(parentThreadId);
      if (anchorTurnId && !source) source = (await this.readSessionUnlocked(parentThreadId)).thread;
      if (anchorTurnId) assertValidForkBoundary(source?.turns ?? [], anchorTurnId);
      const current = await this.sessionSettings.ensureSessionSettings(parentThreadId);
      const settings = backend === "agy" ? { ...current, backend } : current;
      const mapping = requireMapping(this.repositories, this.runtimes, parentThreadId);
      const project = requireAvailableProject(this.repositories, mapping.project_id);
      const cwd = mapping.cwd_snapshot ?? project.canonicalPath;
      let response;
      try {
        response = await this.adapter.createSideChat(parentThreadId, anchorTurnId, settings, cwd);
      } catch (error) {
        if (!isUnmaterializedSessionReadError(error) || !source || source.turns.length > 0) throw error;
        response = await this.adapter.createEmptySideChat(cwd, settings);
      }
      this.sessionSettings.settings.set(response.thread.id, settings);
      this.snapshots.sessionSnapshots.set(response.thread.id, response.thread);
      const runtime: SideChatRuntime = {
        threadId: response.thread.id,
        parentThreadId,
        ...(anchorTurnId ? { anchorTurnId } : {}),
        state: "idle",
        activeFlags: [],
        pendingRequestIds: [],
        createdAt: Date.now(),
      };
      this.snapshots.restoreSession(response.thread.id);
      this.runtimes.registerSideChat(runtime);
      return runtime;
    }));
  }

  async closeSideChat(threadId: string): Promise<void> {
    return this.sessionLocks.withKey(threadId, () => this.closeSideChatUnlocked(threadId));
  }

  async closeSideChatUnlocked(threadId: string): Promise<void> {
    const sideChat = this.runtimes.getSideChat(threadId);
    if (!sideChat) return;
    let activeTurnId: string | undefined;
    try {
      activeTurnId = await this.snapshots.activeTurnIdForInterrupt(threadId);
    } catch (error) {
      if (!(error instanceof ActiveTurnIdentityError)) throw error;
      activeTurnId = await this.runtimes.waitForActiveTurnId(threadId, SIDE_CHAT_TERMINAL_WAIT_MS);
    }
    if (activeTurnId) {
      try {
        await this.adapter.interruptTurn(threadId, activeTurnId);
      } catch (error) {
        if (!isSteerTurnConflictError(error)) throw error;
        await this.adapter.unsubscribe(threadId);
        this.clearSideChatState(threadId);
        return;
      }
      const terminal = await this.runtimes.waitForTerminal(threadId, SIDE_CHAT_TERMINAL_WAIT_MS);
      if (!terminal) {
        this.recoverTimedOutSideChat(threadId);
        return;
      }
    } else {
      const runtime = this.runtimes.get(threadId);
      if (runtime.state === "running" || runtime.state === "waitingForInput") {
        this.recoverTimedOutSideChat(threadId);
        return;
      }
    }
    await this.adapter.unsubscribe(threadId);
    this.clearSideChatState(threadId);
  }

  clearSideChatState(threadId: string): void {
    this.sessionSettings.settings.delete(threadId);
    this.snapshots.sessionSnapshots.delete(threadId);
    this.snapshots.markSessionRemoved(threadId);
    this.runtimes.removeSideChat(threadId);
  }

  private recoverTimedOutSideChat(threadId: string): void {
    if (sessionBackend(threadId) !== "codex") throw new SideChatCloseTimeoutError();
    const anotherTurnIsActive = this.runtimes.list().some((runtime) =>
      runtime.threadId !== threadId && (runtime.state === "running" || runtime.state === "waitingForInput"));
    const anotherSideChatExists = this.runtimes.listSideChats().some((sideChat) => sideChat.threadId !== threadId);
    if (anotherTurnIsActive || anotherSideChatExists || this.recovery.hasCriticalOperations) throw new SideChatCloseTimeoutError();
    if (this.adapter.restartForRecovery() === false) throw new SideChatCloseTimeoutError();
    this.clearSideChatState(threadId);
  }
}
