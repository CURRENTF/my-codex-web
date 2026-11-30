import type { BootstrapPayload, UiEvent } from "@codex-web/shared-types";
import { isPasswordRequiredError } from "../../lib/api";

export async function synchronizeLiveSnapshot<T>({
  loadSnapshot,
  applySnapshotAndResumeEvents,
  refreshQueries,
}: {
  loadSnapshot(): Promise<T>;
  applySnapshotAndResumeEvents(snapshot: T): boolean;
  refreshQueries(): Promise<void>;
}): Promise<boolean> {
  const snapshot = await loadSnapshot();
  if (!applySnapshotAndResumeEvents(snapshot)) return false;
  await refreshQueries();
  return true;
}

export function connectLiveEvents({
  openSocket, loadSnapshot, getLastEventSeq, onEvent, applySnapshot, refreshQueries, markConnected, markDisconnected, onLoginExpired,
}: {
  openSocket(): WebSocket;
  loadSnapshot(signal: AbortSignal): Promise<BootstrapPayload>;
  getLastEventSeq(): number;
  onEvent(event: UiEvent, refreshSnapshot: () => void): void;
  applySnapshot(snapshot: BootstrapPayload): void;
  refreshQueries(): Promise<void>;
  markConnected(): void;
  markDisconnected(): void;
  onLoginExpired(): void;
}): () => void {
  let closeSocket: (() => void) | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryAttempt = 0;

  const scheduleReconnect = () => {
    const delay = Math.min(10_000, 500 * 2 ** retryAttempt++);
    retryTimer = setTimeout(() => connect(true), delay);
  };
  const retryOrExpireLogin = (error: unknown) => {
    if (isPasswordRequiredError(error)) onLoginExpired();
    else scheduleReconnect();
  };
  const connect = (reconnecting: boolean) => {
    const socket = openSocket();
    const controller = new AbortController();
    const { signal } = controller;
    let opened = false;
    let bufferedEvents: UiEvent[] | undefined;
    const close = () => {
      controller.abort();
      socket.onopen = socket.onmessage = socket.onclose = null;
      socket.close();
    };
    closeSocket = close;

    const refreshSnapshot = () => {
      if (bufferedEvents) return;
      const events: UiEvent[] = [];
      bufferedEvents = events;
      void synchronizeLiveSnapshot({
        loadSnapshot: () => loadSnapshot(signal),
        applySnapshotAndResumeEvents: (snapshot) => {
          if (signal.aborted) return false;
          applySnapshot(snapshot);
          // WebSocket delivery is ordered. Keep the refresh in flight through replay.
          for (const event of events) {
            if (event.seq > snapshot.eventSeq) onEvent(event, refreshSnapshot);
          }
          bufferedEvents = undefined;
          return true;
        },
        refreshQueries,
      }).catch((error) => {
        if (signal.aborted) return;
        close();
        markDisconnected();
        retryOrExpireLogin(error);
      });
    };

    socket.onopen = () => {
      opened = true;
      if (reconnecting) refreshSnapshot();
      else markConnected();
      retryAttempt = 0;
    };
    socket.onmessage = (message) => {
      const event = JSON.parse(message.data) as UiEvent;
      // The first socket can reuse bootstrap only if the ready marker immediately follows it.
      if (!reconnecting && event.type === "connection.ready" && event.seq !== getLastEventSeq() + 1) refreshSnapshot();
      if (bufferedEvents) bufferedEvents.push(event);
      else onEvent(event, refreshSnapshot);
    };
    socket.onclose = () => {
      markDisconnected();
      if (opened) {
        close();
        scheduleReconnect();
        return;
      }
      // Browsers hide upgrade status codes. Bootstrap exposes password expiry
      // and renews the session cookie after a password-free server restart.
      void loadSnapshot(signal).then(
        () => { if (!signal.aborted) scheduleReconnect(); },
        (error) => { if (!signal.aborted) retryOrExpireLogin(error); },
      );
    };
  };

  connect(false);
  return () => {
    clearTimeout(retryTimer);
    closeSocket?.();
  };
}
