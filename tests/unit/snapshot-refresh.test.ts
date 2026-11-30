import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapPayload, UiEvent } from "@codex-web/shared-types";
import { connectLiveEvents, synchronizeLiveSnapshot } from "../../apps/web/src/features/session/snapshot-refresh";
import { ApiError } from "../../apps/web/src/lib/api";

describe("synchronizeLiveSnapshot", () => {
  it("resumes buffered events before slow Session refetches finish", async () => {
    let finishRefresh!: () => void;
    const refreshBlocked = new Promise<void>((resolve) => { finishRefresh = resolve; });
    const applySnapshotAndResumeEvents = vi.fn(() => true);

    const synchronization = synchronizeLiveSnapshot({
      loadSnapshot: async () => ({ eventSeq: 41 }),
      applySnapshotAndResumeEvents,
      refreshQueries: () => refreshBlocked,
    });
    await vi.waitFor(() => expect(applySnapshotAndResumeEvents).toHaveBeenCalledWith({ eventSeq: 41 }));

    let settled = false;
    void synchronization.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    finishRefresh();
    await expect(synchronization).resolves.toBe(true);
  });
});

class TestSocket {
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  close() { this.onclose?.(); }
  send(event: UiEvent) { this.onmessage?.({ data: JSON.stringify(event) }); }
}

const ready = (seq: number): UiEvent => ({ type: "connection.ready", seq, emittedAt: 1, payload: { connected: true } });
const rescanned = (seq: number): UiEvent => ({ type: "sessions.rescanned", seq, emittedAt: 1, payload: { completedAt: 1 } });
const snapshot = (eventSeq: number) => ({ eventSeq }) as BootstrapPayload;

function setup(loadSnapshot: (signal: AbortSignal) => Promise<BootstrapPayload>) {
  const sockets: TestSocket[] = [];
  let lastSeq = 41;
  const onEvent = vi.fn((event: UiEvent) => { lastSeq = event.seq; });
  const applySnapshot = vi.fn((fresh: BootstrapPayload) => { lastSeq = fresh.eventSeq; });
  const markConnected = vi.fn();
  const refreshQueries = vi.fn(async () => {});
  const onLoginExpired = vi.fn();
  const dispose = connectLiveEvents({
    openSocket: () => {
      const socket = new TestSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    loadSnapshot,
    getLastEventSeq: () => lastSeq,
    onEvent,
    applySnapshot,
    refreshQueries,
    markConnected,
    markDisconnected: vi.fn(),
    onLoginExpired,
  });
  return { sockets, onEvent, applySnapshot, markConnected, refreshQueries, onLoginExpired, dispose };
}

describe("live event reconnection", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("reuses the initial snapshot and refreshes once after opening a replacement socket", async () => {
    let finishSnapshot!: (fresh: BootstrapPayload) => void;
    const loadSnapshot = vi.fn(() => new Promise<BootstrapPayload>((resolve) => { finishSnapshot = resolve; }));
    const connection = setup(loadSnapshot);
    try {
      const initial = connection.sockets[0]!;
      initial.onopen?.();
      initial.send(ready(42));
      expect(connection.markConnected).toHaveBeenCalledOnce();
      expect(loadSnapshot).not.toHaveBeenCalled();

      initial.close();
      await vi.advanceTimersByTimeAsync(500);
      const replacement = connection.sockets[1]!;
      expect(loadSnapshot).not.toHaveBeenCalled();
      replacement.onopen?.();
      replacement.send(ready(44));
      replacement.send(rescanned(45));
      replacement.send(rescanned(46));
      expect(connection.onEvent.mock.calls.map(([event]) => event.seq)).toEqual([42]);

      finishSnapshot(snapshot(45));
      await vi.advanceTimersByTimeAsync(0);
      expect(loadSnapshot).toHaveBeenCalledOnce();
      expect(connection.applySnapshot).toHaveBeenCalledWith(snapshot(45));
      expect(connection.onEvent.mock.calls.map(([event]) => event.seq)).toEqual([42, 46]);
      expect(connection.refreshQueries).toHaveBeenCalledOnce();
    } finally { connection.dispose(); }
  });

  it("repairs events missed between bootstrap and the first ready marker", async () => {
    const loadSnapshot = vi.fn(async () => snapshot(44));
    const connection = setup(loadSnapshot);
    try {
      const initial = connection.sockets[0]!;
      initial.onopen?.();
      initial.send(ready(43));
      initial.send(rescanned(45));
      await vi.advanceTimersByTimeAsync(0);
      expect(loadSnapshot).toHaveBeenCalledOnce();
      expect(connection.applySnapshot).toHaveBeenCalledWith(snapshot(44));
      expect(connection.onEvent.mock.calls.map(([event]) => event.seq)).toEqual([45]);
    } finally { connection.dispose(); }
  });

  it("refreshes the snapshot when the first ready marker resets after a server restart", async () => {
    const loadSnapshot = vi.fn(async () => snapshot(2));
    const connection = setup(loadSnapshot);
    try {
      const initial = connection.sockets[0]!;
      initial.onopen?.();
      initial.send(ready(1));
      initial.send(rescanned(3));
      await vi.advanceTimersByTimeAsync(0);
      expect(loadSnapshot).toHaveBeenCalledOnce();
      expect(connection.applySnapshot).toHaveBeenCalledWith(snapshot(2));
      expect(connection.onEvent.mock.calls.map(([event]) => event.seq)).toEqual([3]);
    } finally { connection.dispose(); }
  });

  it("detects password expiry when a replacement socket cannot open", async () => {
    const loadSnapshot = vi.fn(async () => { throw new ApiError("password required", 401, { error: "password_required" }); });
    const connection = setup(loadSnapshot);
    try {
      const initial = connection.sockets[0]!;
      initial.onopen?.();
      initial.close();
      await vi.advanceTimersByTimeAsync(500);
      connection.sockets[1]!.close();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(loadSnapshot).toHaveBeenCalledOnce();
      expect(connection.onLoginExpired).toHaveBeenCalledOnce();
      expect(connection.applySnapshot).not.toHaveBeenCalled();
      expect(connection.sockets).toHaveLength(2);
    } finally { connection.dispose(); }
  });
});
