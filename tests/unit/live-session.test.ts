import { describe, expect, it } from "vitest";
import type { UiEvent, UiEventPayloads } from "@codex-web/shared-types";
import type { SessionPayload } from "../../apps/web/src/lib/api";
import { applySessionEvent, mergeSessionSnapshot } from "../../apps/web/src/features/session/live-session";

function event<Type extends keyof UiEventPayloads>(type: Type, payload: UiEventPayloads[NoInfer<Type>]): UiEvent {
  return { seq: 1, type, threadId: "thread-1", emittedAt: Date.now(), payload } as UiEvent;
}

const session: SessionPayload = {
  thread: { id: "thread-1", preview: "test", name: null, cwd: "/tmp", createdAt: 1, updatedAt: 1, ephemeral: false, forkedFromId: null, turns: [] },
  goal: null,
  runtime: { threadId: "thread-1", state: "idle", activeFlags: [], pendingRequestIds: [] },
  settings: { model: null, reasoning: null, accessMode: "fullAccess" },
};

describe("applySessionEvent", () => {
  it("adds live App Server errors to the matching Turn without waiting for a refresh", () => {
    const started = applySessionEvent(session, event("turn.started", { turn: { id: "turn-1", status: "inProgress", errors: [], items: [], startedAt: 10, completedAt: null, durationMs: null } }))!;
    const failed = applySessionEvent(started, event("turn.error", {
      turnId: "turn-1",
      error: {
        message: "Connection reset while streaming",
        code: "responseStreamConnectionFailed",
        httpStatusCode: 503,
        additionalDetails: null,
        willRetry: true,
      },
    }))!;

    expect(failed.thread.turns[0]?.errors).toEqual([{
      afterItemId: null,
      occurredAt: expect.any(Number),
      message: "Connection reset while streaming",
      code: "responseStreamConnectionFailed",
      httpStatusCode: 503,
      additionalDetails: null,
      willRetry: true,
    }]);
  });

  it("keeps retry errors when the terminal Turn snapshot adds the final failure", () => {
    const started = applySessionEvent(session, event("turn.started", { turn: { id: "turn-1", status: "inProgress", items: [], startedAt: 10, completedAt: null, durationMs: null } }))!;
    const retrying = applySessionEvent(started, event("turn.error", {
      turnId: "turn-1",
      error: { message: "Stream disconnected", code: "responseStreamDisconnected", httpStatusCode: 502, additionalDetails: null, willRetry: true },
    }))!;
    const failed = applySessionEvent(retrying, event("turn.completed", { turn: {
      id: "turn-1",
      status: "failed",
      errors: [{ message: "Retry attempts exhausted", code: "responseTooManyFailedAttempts", httpStatusCode: 502, additionalDetails: null, willRetry: false }],
      items: [],
      startedAt: 10,
      completedAt: 12,
      durationMs: 2_000,
    } }))!;

    expect(failed.thread.turns[0]?.errors).toEqual([
      { afterItemId: null, occurredAt: expect.any(Number), message: "Stream disconnected", code: "responseStreamDisconnected", httpStatusCode: 502, additionalDetails: null, willRetry: true },
      { message: "Retry attempts exhausted", code: "responseTooManyFailedAttempts", httpStatusCode: 502, additionalDetails: null, willRetry: false },
    ]);
  });

  it("retains distinct repeat times, deduplicates replay, and preserves time across snapshots", () => {
    const error = { message: "Disconnected", code: null, httpStatusCode: null, additionalDetails: null, willRetry: true };
    const first = { ...event("turn.error", { turnId: "turn-1", error }), emittedAt: 1000 };
    const second = { ...first, seq: 2, emittedAt: 2000 };
    const live = applySessionEvent(applySessionEvent(session, first), second)!;
    const replayed = applySessionEvent(live, second)!;
    expect(replayed.thread.turns[0]?.errors?.map((item) => item.occurredAt)).toEqual([1000, 2000]);
    const refreshed = mergeSessionSnapshot(replayed, { ...session, thread: { ...session.thread, turns: [{ ...replayed.thread.turns[0]!, errors: [error] }] } });
    expect(refreshed.thread.turns[0]?.errors?.map((item) => item.occurredAt)).toEqual([1000, 2000]);
  });

  it("anchors errors at arrival and retains that position after later items, replay, and refresh", () => {
    const started = applySessionEvent(session, event("turn.started", { turn: { id: "turn-1", status: "inProgress", items: [{ type: "reasoning", id: "before", summary: ["first step"] }], startedAt: 10, completedAt: null, durationMs: null } }))!;
    const error = { message: "Reconnecting... 1/5", code: "responseStreamDisconnected", httpStatusCode: null, additionalDetails: null, willRetry: true };
    const failure = { ...event("turn.error", { turnId: "turn-1", error }), emittedAt: 11000 };
    const failed = applySessionEvent(started, failure)!;
    const continued = applySessionEvent(failed, event("item.upserted", { turnId: "turn-1", item: { type: "agentMessage", id: "after", text: "recovered" } }))!;
    const replayed = applySessionEvent(continued, failure)!;
    const refreshed = mergeSessionSnapshot(replayed, { ...replayed, thread: { ...replayed.thread, turns: [{ ...replayed.thread.turns[0]!, status: "completed", errors: [error] }] } });
    expect(refreshed.thread.turns[0]?.errors).toEqual([{ ...error, occurredAt: 11000, afterItemId: "before" }]);
    expect(refreshed.thread.turns[0]?.items.map((item) => item.id)).toEqual(["before", "after"]);
  });

  it("builds a live turn from item events and preserves its items when completion omits them", () => {
    const started = applySessionEvent(session, event("turn.started", { turn: { id: "turn-1", status: "inProgress", items: [], startedAt: 10, completedAt: null, durationMs: null } }))!;
    const withUser = applySessionEvent(started, event("item.upserted", { turnId: "turn-1", item: { type: "userMessage", id: "user-1", content: [{ type: "text", text: "hello" }] } }))!;
    const withAgent = applySessionEvent(withUser, event("item.upserted", { turnId: "turn-1", item: { type: "agentMessage", id: "agent-1", text: "world" }, completedAtMs: 12_000 }))!;
    const completed = applySessionEvent(withAgent, event("turn.completed", { turn: { id: "turn-1", status: "completed", items: [], startedAt: 10, completedAt: 12, durationMs: 2_000 } }))!;

    expect(completed.thread.turns[0]?.status).toBe("completed");
    expect(completed.thread.turns[0]?.items).toHaveLength(2);
    expect(completed.thread.turns[0]?.items[1]).toMatchObject({ type: "agentMessage", text: "world" });
  });

  it("hands streamed agent text to a sparse completion item before its live delta is cleared", () => {
    const started = applySessionEvent(session, event("turn.started", { turn: {
      id: "turn-1", status: "inProgress", items: [{ type: "agentMessage", id: "agent-1", text: "" }],
      startedAt: 10, completedAt: null, durationMs: null,
    } }))!;
    const completed = applySessionEvent(started, event("item.upserted", {
      turnId: "turn-1",
      completed: true,
      item: { type: "agentMessage", id: "agent-1", text: "" },
    }), { "agent-1": "streamed answer" })!;

    expect(completed.thread.turns[0]?.items[0]).toMatchObject({
      type: "agentMessage",
      text: "streamed answer",
    });
  });

  it("preserves the user-message client ID and restored attachment metadata across sparse live snapshots", () => {
    const withRestoredAttachment: SessionPayload = {
      ...session,
      thread: {
        ...session.thread,
        turns: [{
          id: "turn-1",
          status: "inProgress",
          startedAt: 10,
          completedAt: null,
          durationMs: null,
          items: [{
            type: "userMessage",
            id: "user-1",
            clientId: "message-1",
            content: [
              { type: "text", text: "inspect this" },
              { type: "mention", path: "/server/attachment.txt", name: "attachment.txt", downloadUrl: "/api/attachments/attachment-1/content?download=1" },
            ],
          }],
        }],
      },
    };

    const afterItemEvent = applySessionEvent(withRestoredAttachment, event("item.upserted", {
      turnId: "turn-1",
      item: { type: "userMessage", id: "user-live", clientId: "message-1", content: [{ type: "text", text: "inspect this" }] },
    }))!;
    expect(afterItemEvent.thread.turns[0]?.items[0]).toMatchObject({
      clientId: "message-1",
      content: [
        { type: "text", text: "inspect this" },
        { type: "mention", name: "attachment.txt", downloadUrl: "/api/attachments/attachment-1/content?download=1" },
      ],
    });

    const completed = applySessionEvent(afterItemEvent, event("turn.completed", {
      turn: {
        id: "turn-1",
        status: "completed",
        startedAt: 10,
        completedAt: 12,
        durationMs: 2_000,
        items: [{ type: "userMessage", id: "user-completed", clientId: "message-1", content: [{ type: "text", text: "inspect this" }] }],
      },
    }))!;
    expect(completed.thread.turns[0]?.items[0]).toMatchObject({
      clientId: "message-1",
      content: [
        { type: "text", text: "inspect this" },
        { type: "mention", name: "attachment.txt", downloadUrl: "/api/attachments/attachment-1/content?download=1" },
      ],
    });
  });

  it("updates Goal state without requiring a Session refetch", () => {
    const withGoal = applySessionEvent(session, event("goal.updated", { goal: { threadId: "thread-1", objective: "ship", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 } }))!;
    expect(withGoal.goal?.objective).toBe("ship");
    expect(applySessionEvent(withGoal, event("goal.cleared", { threadId: "thread-1" }))?.goal).toBeNull();
  });

  it("retains command output deltas that are absent from the completion item", () => {
    const started = applySessionEvent(session, event("turn.started", { turn: { id: "turn-1", status: "inProgress", items: [], startedAt: 10, completedAt: null, durationMs: null } }))!;
    const withCommand = applySessionEvent(started, event("item.upserted", { turnId: "turn-1", item: {
      type: "commandExecution", id: "command-1", command: "run", cwd: "/tmp", status: "inProgress",
      aggregatedOutput: null, exitCode: null, durationMs: null,
    } }))!;
    const withFirstDelta = applySessionEvent(withCommand, event("item.delta", { itemId: "command-1", kind: "commandOutput", delta: "LINE_1\n" }))!;
    const completed = applySessionEvent(withFirstDelta, event("item.upserted", { turnId: "turn-1", completedAtMs: 12_000, item: {
      type: "commandExecution", id: "command-1", command: "run", cwd: "/tmp", status: "completed",
      aggregatedOutput: "LINE_2\nLINE_3\n", exitCode: 0, durationMs: 2_000,
    } }))!;

    expect(completed.thread.turns[0]?.items[0]).toMatchObject({
      type: "commandExecution",
      aggregatedOutput: "LINE_1\nLINE_2\nLINE_3\n",
      exitCode: 0,
    });
  });

  it("hydrates a command completion when its first delta arrived before item start", () => {
    const started = applySessionEvent(session, event("turn.started", { turn: { id: "turn-1", status: "inProgress", items: [], startedAt: 10, completedAt: null, durationMs: null } }))!;
    const completed = applySessionEvent(started, event("item.upserted", { turnId: "turn-1", completedAtMs: 12_000, item: {
      type: "commandExecution", id: "command-1", command: "run", cwd: "/tmp", status: "completed",
      aggregatedOutput: "LINE_2\nLINE_3\n", exitCode: 0, durationMs: 2_000,
    } }), { "command-1": "LINE_1\nLINE_2\nLINE_3\n" })!;

    expect(completed.thread.turns[0]?.items[0]).toMatchObject({
      aggregatedOutput: "LINE_1\nLINE_2\nLINE_3\n",
      exitCode: 0,
    });
  });

  it("merges a partial completion snapshot without deleting streamed tool items", () => {
    const started = applySessionEvent(session, event("turn.started", { turn: { id: "turn-1", status: "inProgress", items: [], startedAt: 10, completedAt: null, durationMs: null } }))!;
    const withCommand = applySessionEvent(started, event("item.upserted", { turnId: "turn-1", item: { type: "commandExecution", id: "command-1", command: "run", cwd: "/tmp", status: "completed", aggregatedOutput: "ok", exitCode: 0, durationMs: 10 } }))!;
    const completed = applySessionEvent(withCommand, event("turn.completed", { turn: { id: "turn-1", status: "completed", items: [{ type: "agentMessage", id: "agent-1", text: "done" }], startedAt: 10, completedAt: 12, durationMs: 2_000 } }))!;
    expect(completed.thread.turns[0]?.items.map((item) => item.id)).toEqual(["command-1", "agent-1"]);
  });

  it("preserves streamed command output when the terminal Turn snapshot contains only the last chunk", () => {
    const started = applySessionEvent(session, event("turn.started", { turn: { id: "turn-1", status: "inProgress", items: [], startedAt: 10, completedAt: null, durationMs: null } }))!;
    const withCommand = applySessionEvent(started, event("item.upserted", { turnId: "turn-1", item: {
      type: "commandExecution", id: "command-1", command: "run", cwd: "/tmp", status: "inProgress",
      aggregatedOutput: null, exitCode: null, durationMs: null,
    } }))!;
    const withFirstDelta = applySessionEvent(withCommand, event("item.delta", { itemId: "command-1", kind: "commandOutput", delta: "LINE_1\n" }))!;
    const completed = applySessionEvent(withFirstDelta, event("turn.completed", { turn: {
      id: "turn-1", status: "completed", startedAt: 10, completedAt: 12, durationMs: 2_000,
      items: [{
        type: "commandExecution", id: "command-1", command: "run", cwd: "/tmp", status: "completed",
        aggregatedOutput: "LINE_2\n", exitCode: 0, durationMs: 2_000,
      }],
    } }))!;

    expect(completed.thread.turns[0]?.items[0]).toMatchObject({
      type: "commandExecution",
      aggregatedOutput: "LINE_1\nLINE_2\n",
      exitCode: 0,
    });
  });

  it("appends independent command delta chunks literally", () => {
    const started = applySessionEvent(session, event("turn.started", { turn: { id: "turn-1", status: "inProgress", items: [{ type: "commandExecution", id: "command-1", command: "run", cwd: "/tmp", status: "inProgress", aggregatedOutput: "a", exitCode: null, durationMs: null }], startedAt: 10, completedAt: null, durationMs: null } }))!;
    const updated = applySessionEvent(started, event("item.delta", { itemId: "command-1", kind: "commandOutput", delta: "apple" }))!;
    expect(updated.thread.turns[0]?.items[0]).toMatchObject({ aggregatedOutput: "aapple" });
  });

  it("does not leave tool cards in progress after their Turn reaches a terminal state", () => {
    const started = applySessionEvent(session, event("turn.started", { turn: {
      id: "turn-1",
      status: "inProgress",
      items: [{ type: "commandExecution", id: "command-1", command: "sleep 30", cwd: "/tmp", status: "inProgress", aggregatedOutput: null, exitCode: null, durationMs: null }],
      startedAt: 10,
      completedAt: null,
      durationMs: null,
    } }))!;
    const interrupted = applySessionEvent(started, event("turn.completed", { turn: {
      id: "turn-1",
      status: "interrupted",
      items: [{ type: "commandExecution", id: "command-1", command: "sleep 30", cwd: "/tmp", status: "inProgress", aggregatedOutput: null, exitCode: null, durationMs: null }],
      startedAt: 10,
      completedAt: 11,
      durationMs: 1_000,
    } }))!;

    expect(interrupted.thread.turns[0]?.items[0]).toMatchObject({ status: "interrupted" });

    const lateInProgress = applySessionEvent(interrupted, event("item.upserted", {
      turnId: "turn-1",
      item: { type: "commandExecution", id: "command-1", command: "sleep 30", cwd: "/tmp", status: "inProgress", aggregatedOutput: "", exitCode: null, durationMs: null },
    }))!;
    expect(lateInProgress.thread.turns[0]?.items[0]).toMatchObject({ status: "interrupted" });
  });

  it("preserves a late natural command result without changing the interrupted Turn", () => {
    const started = applySessionEvent(session, event("turn.started", { turn: {
      id: "turn-1",
      status: "inProgress",
      items: [{ type: "commandExecution", id: "command-1", command: "sleep 45", cwd: "/tmp", status: "inProgress", aggregatedOutput: null, exitCode: null, durationMs: null }],
      startedAt: 10,
      completedAt: null,
      durationMs: null,
    } }))!;
    const interrupted = applySessionEvent(started, event("turn.completed", { turn: {
      id: "turn-1",
      status: "interrupted",
      items: [],
      startedAt: 10,
      completedAt: 22,
      durationMs: 12_000,
    } }))!;
    const lateCompleted = applySessionEvent(interrupted, event("item.upserted", {
      turnId: "turn-1",
      completedAtMs: 55_000,
      item: { type: "commandExecution", id: "command-1", command: "sleep 45", cwd: "/tmp", status: "completed", aggregatedOutput: "", exitCode: 0, durationMs: 45_000 },
    }))!;

    expect(lateCompleted.thread.turns[0]).toMatchObject({
      status: "interrupted",
    });
    expect(lateCompleted.thread.turns[0]?.items[0]).toMatchObject({
      type: "commandExecution",
      status: "completed",
      exitCode: 0,
      durationMs: 45_000,
    });
  });

  it("terminalizes streamed tool items when an interrupted Turn completion omits items", () => {
    const started = applySessionEvent(session, event("turn.started", { turn: {
      id: "turn-1",
      status: "inProgress",
      items: [],
      startedAt: 10,
      completedAt: null,
      durationMs: null,
    } }))!;
    const withCommand = applySessionEvent(started, event("item.upserted", {
      turnId: "turn-1",
      item: {
        type: "commandExecution",
        id: "command-1",
        command: "sleep 30",
        cwd: "/tmp",
        status: "inProgress",
        aggregatedOutput: "started\n",
        exitCode: null,
        durationMs: null,
      },
    }))!;
    const interrupted = applySessionEvent(withCommand, event("turn.completed", { turn: {
      id: "turn-1",
      status: "interrupted",
      items: [],
      startedAt: 10,
      completedAt: 11,
      durationMs: 1_000,
    } }))!;

    expect(interrupted.thread.turns[0]?.items[0]).toMatchObject({
      type: "commandExecution",
      status: "interrupted",
      aggregatedOutput: "started\n",
    });
  });
});

describe("mergeSessionSnapshot", () => {
  it("repairs cached duplicate user messages by identity while retaining separate submissions", () => {
    const user = { type: "userMessage" as const, id: "user-1", clientId: "client-1", content: [{ type: "text", text: "继续" }] };
    const second = { ...user, id: "user-2", clientId: "client-2" };
    const current = applySessionEvent(session, event("turn.started", { turn: {
      id: "turn-1", status: "inProgress", startedAt: 10, completedAt: null, durationMs: null,
      items: [user, { ...user, id: "live-user-1" }, second],
    } }))!;
    const incoming: SessionPayload = { ...current, thread: { ...current.thread, turns: [{ ...current.thread.turns[0]!, items: [user, second] }] } };
    expect(mergeSessionSnapshot(current, incoming).thread.turns[0]?.items).toEqual([user, second]);
  });

  it("keeps the longer answer when an older snapshot arrives during an active turn", () => {
    const current = applySessionEvent(session, event("turn.started", { turn: {
      id: "turn-1", status: "inProgress", startedAt: 10, completedAt: null, durationMs: null,
      items: [{ type: "agentMessage", id: "agent-1", text: "正在检查代码。" }],
    } }))!;
    const stale: SessionPayload = {
      ...current,
      thread: { ...current.thread, turns: [{
        ...current.thread.turns[0]!,
        items: [{ type: "agentMessage", id: "agent-1", text: "正在检查" }],
      }] },
    };

    const merged = mergeSessionSnapshot(current, stale);
    expect(merged.thread.turns[0]?.status).toBe("inProgress");
    expect(merged.thread.turns[0]?.items).toEqual(current.thread.turns[0]?.items);
  });

  it("does not let a late in-progress snapshot erase a completed streamed answer", () => {
    const completed: SessionPayload = {
      ...session,
      thread: {
        ...session.thread,
        turns: [{
          id: "turn-1",
          status: "completed",
          startedAt: 10,
          completedAt: 12,
          durationMs: 2_000,
          items: [{ type: "agentMessage", id: "agent-1", text: "complete answer" }],
        }],
      },
    };
    const stale: SessionPayload = {
      ...session,
      thread: {
        ...session.thread,
        turns: [{
          id: "turn-1",
          status: "inProgress",
          startedAt: 10,
          completedAt: null,
          durationMs: null,
          items: [{ type: "agentMessage", id: "agent-1", text: "complete" }],
        }],
      },
      runtime: { threadId: "thread-1", state: "running", activeTurnId: "turn-1", activeFlags: [], pendingRequestIds: [] },
    };

    const merged = mergeSessionSnapshot(completed, stale);

    expect(merged.thread.turns[0]).toMatchObject({
      status: "completed",
      completedAt: 12,
      durationMs: 2_000,
      items: [{ type: "agentMessage", id: "agent-1", text: "complete answer" }],
    });
  });
});
