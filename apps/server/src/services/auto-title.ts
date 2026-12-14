import type { AgentBackend } from "../backends/agent-backend.js";
import type { Repositories } from "../persistence/database.js";
import type { KeyedOperationLock } from "../infra/keyed-operation-lock.js";
import type { ThreadRuntimeRegistry } from "./runtime-registry.js";
import type { SessionSnapshotCache } from "./session-snapshot-cache.js";
import type { SnapshotTurn } from "./session-snapshot.js";

const AUTO_TITLE_CONTEXT_MAX_LENGTH = 4_000;

function truncateTitleContext(value: string): string {
  const characters = Array.from(value.trim());
  return characters.length > AUTO_TITLE_CONTEXT_MAX_LENGTH
    ? characters.slice(0, AUTO_TITLE_CONTEXT_MAX_LENGTH).join("")
    : characters.join("");
}

function autoTitleContext(turn: SnapshotTurn, fallbackPreview: string): { userRequest: string; assistantOutcome: string } | null {
  const userMessage = turn.items.find((item) => item.type === "userMessage");
  const userRequest = userMessage?.type === "userMessage"
    ? userMessage.content.flatMap((part) => typeof part.text === "string" ? [part.text] : []).join("\n").trim()
    : "";
  if (userRequest.startsWith("[Team] 你是 ")) return null;
  const agentMessages = turn.items.flatMap((item) => item.type === "agentMessage" && item.text.trim() ? [item] : []);
  const assistantMessage = [...agentMessages].reverse().find((item) => item.phase === "final_answer") ?? agentMessages.at(-1);
  const normalizedUserRequest = truncateTitleContext(userRequest || fallbackPreview);
  const assistantOutcome = truncateTitleContext(assistantMessage?.text ?? "");
  return normalizedUserRequest && assistantOutcome ? { userRequest: normalizedUserRequest, assistantOutcome } : null;
}

export class SessionAutoTitle {
  private readonly autoTitleAttempts = new Set<string>();

  constructor(
    private readonly repositories: Repositories,
    private readonly adapter: AgentBackend,
    private readonly runtimes: ThreadRuntimeRegistry,
    private readonly snapshots: SessionSnapshotCache,
    private readonly sessionLocks: KeyedOperationLock,
    private readonly onError: (error: unknown) => void,
  ) {}

  clear(threadId: string): void {
    this.autoTitleAttempts.delete(threadId);
  }

  schedule(threadId: string, completedTurnId: string): void {
    if (this.autoTitleAttempts.has(threadId) || this.runtimes.getSideChat(threadId)) return;
    const mapping = this.repositories.getProjectSession(threadId);
    const snapshot = this.snapshots.sessionSnapshots.get(threadId);
    if (!mapping || !snapshot || snapshot.ephemeral || snapshot.name !== null) return;
    const boundaryIndex = mapping.fork_turn_id
      ? snapshot.turns.findIndex((turn) => turn.id === mapping.fork_turn_id)
      : -1;
    if (mapping.fork_turn_id && boundaryIndex < 0) return;
    const sessionTurns = snapshot.turns.slice(boundaryIndex + 1);
    const firstCompletedTurn = sessionTurns.find((turn) => turn.status === "completed");
    if (!firstCompletedTurn || firstCompletedTurn.id !== completedTurnId) return;
    const context = autoTitleContext(firstCompletedTurn, snapshot.preview);
    if (!context) return;
    this.autoTitleAttempts.add(threadId);
    void this.generateAndApplyAutoTitle(threadId, snapshot.cwd, context)
      .catch((error) => this.onError(error));
  }

  private async generateAndApplyAutoTitle(
    threadId: string,
    cwd: string,
    context: { userRequest: string; assistantOutcome: string },
  ): Promise<void> {
    const title = await this.adapter.generateSessionTitle(cwd, context.userRequest, context.assistantOutcome, threadId);
    if (!title) return;
    await this.sessionLocks.withKey(threadId, async () => {
      if (!this.repositories.getProjectSession(threadId)) return;
      const snapshot = this.snapshots.sessionSnapshots.get(threadId);
      if (!snapshot || snapshot.ephemeral || snapshot.name !== null) return;
      const persisted = await this.adapter.readSession(threadId);
      if (persisted.name !== null) {
        this.snapshots.setSnapshotName(threadId, persisted.name);
        return;
      }
      if (this.snapshots.sessionSnapshots.get(threadId)?.name !== null) return;
      await this.adapter.renameSession(threadId, title);
      this.snapshots.setSnapshotName(threadId, title);
    });
  }
}
