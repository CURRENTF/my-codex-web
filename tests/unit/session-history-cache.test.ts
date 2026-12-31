import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "../../apps/web/src/lib/api";
import { sessionSyncResponse } from "../../apps/server/src/services/session-sync.js";

const payload = (id: string, text = "cached"): SessionPayload => ({
  thread: { id, turns: [{ id: "turn-1", status: "completed", items: [{ id: "item-1", type: "agentMessage", text }] }] },
  goal: null,
} as SessionPayload);

beforeEach(() => vi.resetModules());
describe("persistent session history", () => {
  it.each(["timeout", "error"])("retries opening IndexedDB after an initial %s", async (failure) => {
    const data = payload(`recover-${failure}`);
    let cache = await import("../../apps/web/src/features/session/session-history-cache");
    await cache.writeSessionHistory(data.thread.id, data, sessionSyncResponse(data).sync);
    vi.resetModules();
    cache = await import("../../apps/web/src/features/session/session-history-cache");
    const failedRequest = {} as IDBOpenDBRequest;
    const open = vi.spyOn(indexedDB, "open").mockReturnValueOnce(failedRequest);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const first = cache.readSessionHistory(data.thread.id);
      if (failure === "timeout") await vi.advanceTimersByTimeAsync(1_500);
      else failedRequest.onerror?.(new Event("error"));
      expect(await first).toBeUndefined();
      expect((await cache.readSessionHistory(data.thread.id))?.payload).toEqual(data);
      expect(open).toHaveBeenCalledTimes(2);

      if (failure === "timeout") {
        const lateDatabase = { close: vi.fn() };
        Object.defineProperty(failedRequest, "result", { value: lateDatabase });
        failedRequest.onsuccess?.(new Event("success"));
        expect(lateDatabase.close).toHaveBeenCalledOnce();
      }
    } finally { vi.useRealTimers(); open.mockRestore(); }
  });
  it("restores from IndexedDB after memory is discarded and deletes archived history", async () => {
    let cache = await import("../../apps/web/src/features/session/session-history-cache");
    const data = payload("persist");
    const { sync } = sessionSyncResponse(data);
    await cache.writeSessionHistory("persist", data, sync);
    vi.resetModules();
    cache = await import("../../apps/web/src/features/session/session-history-cache");
    expect((await cache.readSessionHistory("persist"))?.payload).toEqual(data);
    await cache.removeSessionHistory("persist");
    expect(await cache.readSessionHistory("persist")).toBeUndefined();
  });
  it("reconstructs matching prefixes and replaces mismatched history", async () => {
    const cache = await import("../../apps/web/src/features/session/session-history-cache");
    const data = payload("merge");
    const first = sessionSyncResponse(data);
    await cache.writeSessionHistory("merge", data, first.sync);
    const cached = await cache.readSessionHistory("merge");
    const unchanged = sessionSyncResponse(data, first.sync.prefixCount, first.sync.prefixHash);
    expect(cache.reconstructSession(unchanged, cached)).toEqual(data);
    expect(() => cache.reconstructSession(unchanged)).toThrow("prefix");
    const changed = payload("merge", "rewritten");
    expect(cache.reconstructSession(sessionSyncResponse(changed, first.sync.prefixCount, first.sync.prefixHash), cached)).toEqual(changed);
  });
  it("rebuilds active and completed turns without losing late edits or reusing reordered items", async () => {
    const cache = await import("../../apps/web/src/features/session/session-history-cache");
    const data = payload("stream");
    const active = data.thread.turns[0]!;
    active.status = "inProgress";
    active.items.push({ type: "reasoning", id: "tool", summary: ["one"] }, { type: "agentMessage", id: "tail", text: "start" });
    data.thread.turns.unshift(payload("old").thread.turns[0]!);
    data.thread.turns[0]!.id = "old";
    const { sync } = sessionSyncResponse(data);
    await cache.writeSessionHistory("stream", data, sync);
    const cached = await cache.readSessionHistory("stream");
    const next = structuredClone(data);
    const turn = next.thread.turns[1]!;
    turn.items[2] = { type: "agentMessage", id: "tail", text: "start and finish" };
    const download = () => sessionSyncResponse(next, sync.prefixCount, sync.prefixHash, sync.itemPrefix!.count, sync.itemPrefix!.hash);
    expect(download().thread.turns[0]!.items).toEqual(turn.items.slice(2));
    expect(cache.reconstructSession(download(), cached)).toEqual(next);
    turn.status = "completed";
    expect(download().sync.retainedItems).toBe(2);
    expect(cache.reconstructSession(download(), cached)).toEqual(next);
    turn.items[1] = { type: "reasoning", id: "tool", summary: ["corrected"] };
    expect(download().sync.retainedItems).toBe(0);
    expect(cache.reconstructSession(download(), cached)).toEqual(next);
    turn.items.reverse();
    expect(cache.reconstructSession(download(), cached)).toEqual(next);
    expect(active.items[2]).toMatchObject({ text: "start" });
  });

  it("restores the updated tail and original turn boundaries after a compressed incremental sync", async () => {
    const cache = await import("../../apps/web/src/features/session/session-history-cache");
    const data = payload("long");
    const items = Array.from({ length: 300 }, (_, i) => ({ id: String(i), type: "agentMessage" as const, text: `记录 ${i}` }));
    data.thread.turns.push({ ...data.thread.turns[0]!, id: "active", status: "inProgress", items });
    const { sync } = sessionSyncResponse(data);
    await cache.writeSessionHistory("long", data, sync);
    const cached = await cache.readSessionHistory("long");
    const latest = structuredClone(data);
    const turn = latest.thread.turns[1]!;
    turn.status = "completed";
    turn.items.splice(-1, 1, { id: "299", type: "agentMessage", text: "最终回复" });
    const delta = sessionSyncResponse(latest, sync.prefixCount, sync.prefixHash, sync.itemPrefix!.count, sync.itemPrefix!.hash);
    await cache.writeSessionHistory("long", cache.reconstructSession(delta, cached), delta.sync, cached);
    vi.resetModules();
    const fresh = await import("../../apps/web/src/features/session/session-history-cache");
    expect((await fresh.readSessionHistory("long"))?.payload).toEqual(latest);
  });

  it("bounds disk entries and expires old history", async () => {
    const cache = await import("../../apps/web/src/features/session/session-history-cache");
    for (let index = 0; index < 22; index++) {
      const data = payload(`limit-${index}`);
      await cache.writeSessionHistory(data.thread.id, data, sessionSyncResponse(data).sync);
    }
    vi.resetModules();
    const fresh = await import("../../apps/web/src/features/session/session-history-cache");
    expect(await fresh.readSessionHistory("limit-0")).toBeUndefined();
    expect(await fresh.readSessionHistory("limit-21")).toBeDefined();
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 24 * 60 * 60 * 1000);
    expect(await fresh.readSessionHistory("limit-21")).toBeUndefined();
    now.mockRestore();
  });
});
