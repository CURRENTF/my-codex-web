import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import type { BootstrapPayload, SessionSummary, SessionSummaryUiEventPayload, UiEvent } from "@codex-web/shared-types";
import { appUrl } from "../lib/app-base";
import { bootstrap, type SessionPayload } from "../lib/api";
import { applySessionEvent } from "../features/session/live-session";
import { connectLiveEvents } from "../features/session/snapshot-refresh";
import { applyCachedSessionSummaryEvent, removeCachedSessionSummary, upsertCachedSessionSummary } from "../features/session/session-summary-cache";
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
    if (webLoginRequired) {
      initialized.current = false;
      return;
    }
    if (!bootstrapData || initialized.current) return;
    initialized.current = true;
    applyLiveSnapshot(bootstrapData, bootstrapData.connection.state === "connected" ? "connecting" : bootstrapData.connection.state);
  }, [applyLiveSnapshot, bootstrapData, webLoginRequired]);
  useEffect(() => {
    if (!bootstrapReady) return;
    const applyEvent = (event: UiEvent, refreshSnapshot: () => void) => {
      if (event.seq <= useAppStore.getState().lastEventSeq) return;
      const liveDeltas = useAppStore.getState().deltas;
      const eventConnectionState = event.type === "connection.changed" ? event.payload.state : undefined;
      if (eventConnectionState !== "connected") consume(event);
      if (eventConnectionState === "connected") refreshSnapshot();
      if (event.type === "backend.connection.changed") void client.invalidateQueries({ queryKey: ["bootstrap"] });
      if (event.type === "account.rateLimits.updated" || event.type === "backend.connection.changed" || eventConnectionState === "connected") {
        void client.invalidateQueries({ queryKey: ["account-rate-limits"] });
      }
      if (event.type === "team.updated") {
        const { summary } = event.payload;
        for (const member of summary.members ?? []) {
          if (notificationContext.current.sessions.some(s => s.threadId === member.threadId)) removeCachedSessionSummary(client, member.threadId);
        }
        upsertCachedSessionSummary(client, summary);
        void client.invalidateQueries({ queryKey: ["team", summary.threadId] });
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
          const team = context.sessions.find(session => session.members?.some(m => m.threadId === event.threadId));
          const input = {
            threadId: team?.threadId ?? event.threadId,
            turnId: turn.id,
            status: turn.status,
            sessionTitle: team?.title ?? context.sessions.find((session) => session.threadId === event.threadId)?.title ?? "Codex Session",
            activeThreadId: context.activeThreadId,
            documentVisible: document.visibilityState === "visible",
          };
          if (shouldNotifyTurnCompletion(input, context.enabled, context.permission)) {
            if (showTurnCompletionNotification(input, (threadId) => notificationContext.current.navigate(`/sessions/${threadId}`))) playCompletionNotificationSound();
          }
        }
      }
      if (["turn.started", "turn.completed", "turn.error", "item.upserted", "item.delta", "goal.updated", "goal.cleared", "session.settings.updated"].includes(event.type) && event.threadId) {
        client.setQueryData<SessionPayload>(["session", event.threadId], (current) => {
          const next = applySessionEvent(current, event, liveDeltas);
          // Text deltas already reached the item subscriber. A no-op write here
          // would also reset the history's freshness and clear a sync error.
          return next === current ? undefined : next;
        });
      }
      if (event.type === "sessions.rescanned") void client.invalidateQueries({ queryKey: ["sessions"] });
    };
    return connectLiveEvents({
      openSocket: () => {
        const protocol = window.location.protocol === "https:" ? "wss" : "ws";
        return new WebSocket(`${protocol}://${window.location.host}${appUrl("/api/events")}`);
      },
      loadSnapshot: (signal) => bootstrap({ signal }),
      getLastEventSeq: () => useAppStore.getState().lastEventSeq,
      onEvent: applyEvent,
      applySnapshot: (fresh) => {
        client.setQueryData(["bootstrap"], fresh);
        client.setQueryData(["projects"], fresh.projects);
        applyLiveSnapshot(fresh, fresh.connection.state);
      },
      refreshQueries: async () => {
        await Promise.all([
          client.invalidateQueries({ queryKey: ["sessions"] }),
          client.invalidateQueries({ queryKey: ["session"] }),
          client.invalidateQueries({ queryKey: ["team"] }),
        ]);
      },
      markConnected: () => useAppStore.setState({ connectionState: "connected" }),
      markDisconnected,
      onLoginExpired: () => setWebLoginExpired(true),
    });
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
