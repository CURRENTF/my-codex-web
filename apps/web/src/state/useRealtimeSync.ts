import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import type { BootstrapPayload, SessionSummary, SessionSummaryUiEventPayload, UiEvent } from "@codex-web/shared-types";
import { appUrl } from "../lib/app-base";
import { bootstrap, isPasswordRequiredError, type SessionPayload } from "../lib/api";
import { applySessionEvent } from "../features/session/live-session";
import { synchronizeLiveSnapshot } from "../features/session/snapshot-refresh";
import { applyCachedSessionSummaryEvent } from "../features/session/session-summary-cache";
import { browserNotificationControlState, currentBrowserNotificationPermission, persistTurnCompletionNotificationsEnabled, readTurnCompletionNotificationsEnabled, requestBrowserNotificationPermission, shouldNotifyTurnCompletion, showTurnCompletionNotification, type BrowserNotificationPermission } from "../lib/browser-notifications";
import { playCompletionNotificationSound, preloadCompletionNotificationSound, unlockCompletionNotificationSound } from "../lib/notification-sound";
import { useAppStore } from "./store";

export function useRealtimeSync({
  bootstrapData, webLoginRequired, setWebLoginExpired, selectedThreadId, allSessions,
}: {
  bootstrapData: BootstrapPayload | undefined;
  webLoginRequired: boolean;
  setWebLoginExpired: (expired: boolean) => void;
  selectedThreadId: string | null;
  allSessions: SessionSummary[];
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const bootstrapReady = !!bootstrapData && !webLoginRequired;
  const initialized = useRef(false);
  const [turnNotificationsEnabled, setTurnNotificationsEnabled] = useState(readTurnCompletionNotificationsEnabled);
  const [notificationPermission, setNotificationPermission] = useState<BrowserNotificationPermission>(currentBrowserNotificationPermission);
  const consume = useAppStore((state) => state.consume);
  const initialize = useAppStore((state) => state.initialize);
  const markDisconnected = useAppStore((state) => state.markDisconnected);
  const applyLiveSnapshot = useCallback((snapshot: BootstrapPayload, transportState: BootstrapPayload["connection"]["state"]) => {
    const codex = snapshot.backends?.find((backend) => backend.id === "codex");
    useAppStore.setState({
      codexConnectionState: (codex?.connected ?? codex?.available ?? true) ? "connected" : "disconnected",
      codexAvailable: codex?.available ?? true,
    });
    initialize(snapshot.runtimeStates, snapshot.activeSideChats, snapshot.itemDeltas, snapshot.pendingRequests, transportState, snapshot.eventSeq, snapshot.sessionPrefills, snapshot.subagents);
  }, [initialize]);
  const notificationContext = useRef({ activeThreadId: selectedThreadId, sessions: allSessions, enabled: turnNotificationsEnabled, permission: notificationPermission, navigate });
  notificationContext.current = { activeThreadId: selectedThreadId, sessions: allSessions, enabled: turnNotificationsEnabled, permission: notificationPermission, navigate };

  useEffect(() => {
    if (!bootstrapData || initialized.current || webLoginRequired) return;
    initialized.current = true;
    applyLiveSnapshot(bootstrapData, bootstrapData.connection.state === "connected" ? "connecting" : bootstrapData.connection.state);
  }, [applyLiveSnapshot, bootstrapData, webLoginRequired]);
  useEffect(() => {
    if (!bootstrapReady) return;
    let socket: WebSocket | null = null; let retryTimer: number | undefined; let retryAttempt = 0; let disposed = false; let snapshotRefresh: Promise<boolean> | null = null;
    let buffering = false; let bufferedEvents: UiEvent[] = [];
    const applyEvent = (event: UiEvent) => {
      if (event.seq <= useAppStore.getState().lastEventSeq) return;
      const liveDeltas = useAppStore.getState().deltas;
      const eventConnectionState = event.type === "connection.changed" ? event.payload.state : undefined;
      if (eventConnectionState !== "connected") consume(event);
      if (eventConnectionState === "connected") void refreshSnapshot().catch(recoverSnapshot);
      if (event.type === "backend.connection.changed") void client.invalidateQueries({ queryKey: ["bootstrap"] });
      if (event.type === "account.rateLimits.updated" || event.type === "backend.connection.changed" || eventConnectionState === "connected") {
        void client.invalidateQueries({ queryKey: ["account-rate-limits"] });
      }
      if (event.type === "session.summary.updated" && event.threadId) {
        const summaryPayload: Partial<SessionSummaryUiEventPayload> = typeof event.payload === "object" && event.payload !== null
          ? event.payload
          : {};
        applyCachedSessionSummaryEvent(
          client,
          event.threadId,
          summaryPayload,
          useAppStore.getState().runtimes[event.threadId]?.state,
          event.emittedAt,
        );
        if (summaryPayload.reason === "session-created" || summaryPayload.reason === "fork-created") {
          void client.invalidateQueries({ queryKey: ["sessions"] });
        }
        if (summaryPayload.reason === "renamed" && summaryPayload.name !== undefined) {
          client.setQueryData<SessionPayload>(["session", event.threadId], (current) => current
            ? { ...current, thread: { ...current.thread, name: summaryPayload.name ?? null } }
            : current);
        }
        const prefill = summaryPayload.prefill;
        if (typeof prefill === "string" && prefill) useAppStore.getState().restorePrefill(event.threadId, prefill);
      }
      if (event.type === "turn.completed" && event.threadId) {
        const turn = event.payload.turn;
        const context = notificationContext.current;
        if (turn) {
          const input = {
            threadId: event.threadId,
            turnId: turn.id,
            status: turn.status,
            sessionTitle: context.sessions.find((session) => session.threadId === event.threadId)?.title ?? "Codex Session",
            activeThreadId: context.activeThreadId,
            documentVisible: document.visibilityState === "visible",
          };
          if (shouldNotifyTurnCompletion(input, context.enabled, context.permission)) {
            if (showTurnCompletionNotification(input, (threadId) => notificationContext.current.navigate(`/sessions/${threadId}`))) playCompletionNotificationSound();
          }
        }
      }
      if (["turn.started", "turn.completed", "turn.error", "item.upserted", "item.delta", "goal.updated", "goal.cleared", "session.settings.updated"].includes(event.type) && event.threadId) {
        client.setQueryData<SessionPayload>(["session", event.threadId], (current) => applySessionEvent(current, event, liveDeltas));
      }
      if (event.type === "sessions.rescanned") void client.invalidateQueries({ queryKey: ["sessions"] });
    };
    const refreshSnapshot = () => {
      if (snapshotRefresh) return snapshotRefresh;
      buffering = true;
      snapshotRefresh = synchronizeLiveSnapshot({
        loadSnapshot: bootstrap,
        applySnapshotAndResumeEvents: (fresh) => {
          if (disposed) return false;
          client.setQueryData(["bootstrap"], fresh);
          client.setQueryData(["projects"], fresh.projects);
          const transportState = socket?.readyState === WebSocket.OPEN ? fresh.connection.state : useAppStore.getState().connectionState;
          applyLiveSnapshot(fresh, transportState);
          const replay = bufferedEvents.filter((event) => event.seq > fresh.eventSeq).sort((left, right) => left.seq - right.seq);
          bufferedEvents = [];
          buffering = false;
          for (const event of replay) applyEvent(event);
          return true;
        },
        refreshQueries: async () => {
          await Promise.all([
            client.invalidateQueries({ queryKey: ["sessions"] }),
            client.invalidateQueries({ queryKey: ["session"] }),
          ]);
        },
      }).finally(() => {
        snapshotRefresh = null;
        if (buffering) {
          buffering = false;
          bufferedEvents = [];
        }
      });
      return snapshotRefresh;
    };
    const closeCurrentSocket = () => {
      const current = socket;
      socket = null;
      if (!current) return;
      current.onopen = null;
      current.onmessage = null;
      current.onclose = null;
      current.onerror = null;
      current.close();
    };
    const scheduleReconnect = () => {
      if (disposed || retryTimer !== undefined) return;
      const delay = Math.min(10_000, 500 * 2 ** retryAttempt++);
      retryTimer = window.setTimeout(() => {
        retryTimer = undefined;
        void refreshSnapshot().then((ready) => { if (ready) connect(); }).catch(recoverSnapshot);
      }, delay);
    };
    const recoverSnapshot = (error: unknown) => {
      if (disposed) return;
      closeCurrentSocket();
      markDisconnected();
      if (isPasswordRequiredError(error)) setWebLoginExpired(true);
      else scheduleReconnect();
    };
    const connect = () => {
      if (socket && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)) return;
      const protocol = window.location.protocol === "https:" ? "wss" : "ws";
      const nextSocket = new WebSocket(`${protocol}://${window.location.host}${appUrl("/api/events")}`);
      socket = nextSocket;
      nextSocket.onopen = () => {
        if (socket !== nextSocket) return;
        retryAttempt = 0;
        void refreshSnapshot().catch(recoverSnapshot);
      };
      nextSocket.onmessage = (message) => {
        if (socket !== nextSocket) return;
        const event = JSON.parse(message.data) as UiEvent;
        if (buffering) bufferedEvents.push(event);
        else applyEvent(event);
      };
      nextSocket.onclose = () => {
        if (socket !== nextSocket) return;
        socket = null;
        markDisconnected();
        scheduleReconnect();
      };
    };
    connect();
    return () => { disposed = true; if (retryTimer !== undefined) window.clearTimeout(retryTimer); closeCurrentSocket(); };
  }, [applyLiveSnapshot, bootstrapReady, client, consume, markDisconnected, setWebLoginExpired]);
  useEffect(() => {
    const refreshNotificationState = () => {
      setNotificationPermission(currentBrowserNotificationPermission());
      setTurnNotificationsEnabled(readTurnCompletionNotificationsEnabled());
    };
    window.addEventListener("focus", refreshNotificationState);
    window.addEventListener("storage", refreshNotificationState);
    return () => {
      window.removeEventListener("focus", refreshNotificationState);
      window.removeEventListener("storage", refreshNotificationState);
    };
  }, []);
  useEffect(() => {
    if (!turnNotificationsEnabled) return;
    preloadCompletionNotificationSound();
    const unlock = () => { unlockCompletionNotificationSound(); };
    window.addEventListener("pointerdown", unlock, { once: true });
    window.addEventListener("keydown", unlock, { once: true });
    return () => {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    };
  }, [turnNotificationsEnabled]);

  const notificationState = browserNotificationControlState(turnNotificationsEnabled, notificationPermission);
  const toggleTurnNotifications = async () => {
    if (notificationState === "unsupported" || notificationState === "blocked") return;
    if (notificationState === "enabled") {
      persistTurnCompletionNotificationsEnabled(false);
      setTurnNotificationsEnabled(false);
      return;
    }
    preloadCompletionNotificationSound();
    unlockCompletionNotificationSound();
    const permission = await requestBrowserNotificationPermission();
    setNotificationPermission(permission);
    if (permission !== "granted") return;
    persistTurnCompletionNotificationsEnabled(true);
    setTurnNotificationsEnabled(true);
    playCompletionNotificationSound();
  };

  return { notificationState, toggleTurnNotifications };
}
