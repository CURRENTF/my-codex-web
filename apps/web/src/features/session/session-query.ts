import { useState } from "react";
import { skipToken, useQueries, useQuery, type QueryClient } from "@tanstack/react-query";
import type { SessionSummary, TeamMessage } from "@codex-web/shared-types";
import { reconcileAgentMessageHistory } from "@codex-web/shared-types";
import { api, ApiError, type SessionPayload } from "../../lib/api";
import { mergeSessionSnapshot } from "./live-session";
import { patchCachedSessionSummary } from "./session-summary-cache";
import { readSessionHistory, reconstructSession, removeSessionHistory, writeSessionHistory, type HistoryCacheNotice, type SessionSync } from "./session-history-cache";

const cacheNoticeKey = (threadId: string) => ["history-cache-notice", threadId];

export function useHistoryCacheNotice(threadId: string) {
  return useQuery<HistoryCacheNotice>({ queryKey: cacheNoticeKey(threadId), queryFn: skipToken }).data;
}

export async function fetchMergedSession(
  client: QueryClient,
  threadId: string,
  signal?: AbortSignal,
): Promise<SessionPayload> {
  const key = ["session", threadId];
  // Persisted snapshots remain separate from live query updates so the token always
  // identifies exactly the prefix supplied during reconstruction.
  const cached = await readSessionHistory(threadId);
  signal?.throwIfAborted();
  if (!client.getQueryData(key) && cached) client.setQueryData(key, cached.payload, { updatedAt: cached.touchedAt });
  const baseline = client.getQueryData<SessionPayload>(key);
  const params = new URLSearchParams({ sync: "1" });
  if (cached) {
    params.set("prefixCount", String(cached.sync.prefixCount));
    params.set("prefixHash", cached.sync.prefixHash);
    const prefix = cached.sync.itemPrefix;
    if (prefix) {
      params.set("itemCount", String(prefix.count));
      params.set("itemHash", prefix.hash);
    }
  }
  try {
    const response = await api<SessionPayload & { sync?: SessionSync }>(`/api/sessions/${threadId}?${params}`, { signal, cache: "no-store" });
    signal?.throwIfAborted();
    const incoming = response.sync ? reconstructSession(response as SessionPayload & { sync: SessionSync }, cached) : response;
    // Reading history can recover a completion missed while disconnected. Keep
    // sidebar activity in sync without overwriting a newer live notification.
    const summaries = client.getQueriesData<SessionSummary[]>({ queryKey: ["sessions"] })
      .flatMap(([, rows]) => rows ?? []).filter((row) => row.threadId === threadId);
    const activityAt = incoming.thread.updatedAt * 1_000;
    if (summaries.length && summaries.every((row) => activityAt > row.updatedAt)) {
      patchCachedSessionSummary(client, threadId, { updatedAt: activityAt });
    }
    if (response.sync) void writeSessionHistory(threadId, incoming, response.sync, cached).then((notice) => {
      if (notice) client.setQueryData(cacheNoticeKey(threadId), notice);
    });
    const current = client.getQueryData<SessionPayload>(key);
    // Preserve concurrent events and live turns, including terminal notifications
    // ahead of a stale in-progress snapshot. Stable history remains authoritative.
    if (!current) return incoming;
    const previousTurns = new Map(baseline?.thread.turns.map((turn) => [turn.id, turn]));
    const incomingTurns = new Map(incoming.thread.turns.map((turn) => [turn.id, turn]));
    const changedTurns = current.thread.turns.filter((turn) => previousTurns.get(turn.id) !== turn
      || (incomingTurns.has(turn.id) && (turn.status === "inProgress" || incomingTurns.get(turn.id)?.status === "inProgress")));
    if (!changedTurns.length) return incoming;
    const reconciledTurns = changedTurns.map((turn) => {
      const history = incomingTurns.get(turn.id);
      return history ? { ...turn, items: reconcileAgentMessageHistory(history.items, turn.items) } : turn;
    });
    return mergeSessionSnapshot(incoming, { ...incoming, thread: { ...incoming.thread, turns: reconciledTurns } });
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 403)) void removeSessionHistory(threadId);
    throw error;
  }
}

export function sessionAccessMode(payload: SessionPayload) {
  return payload.settings.accessMode;
}

// Keep an observer for the previous main pane while its read is in flight.
// Losing the last observer aborts the request, so a quick return would restart it.
export function useMainSessionHistory(client: QueryClient, threadId: string | null, enabled: boolean) {
  const [recent, setRecent] = useState<string[]>(() => threadId ? [threadId] : []);
  if ((recent[0] ?? null) !== threadId) {
    const previous = recent[0];
    const next = threadId ? [threadId] : [];
    if (threadId && previous && client.getQueryState(["session", previous])?.fetchStatus === "fetching") {
      next.push(previous);
    }
    setRecent(next);
  }
  const [current] = useQueries({ queries: recent.map((id, index) => ({
    queryKey: ["session", id],
    queryFn: ({ signal }: { signal: AbortSignal }) => fetchMergedSession(client, id, signal),
    enabled: index === 0 && enabled,
    // The app shell only needs the permission for its parallel write warning.
    select: sessionAccessMode,
    notifyOnChangeProps: index === 0 && enabled ? ["data"] as const : [] as const,
  })) });
  return current?.data;
}

export function teamHistoryQuery(id?: string) {
  return {
    queryKey: ["team", id],
    queryFn: ({ signal }: { signal: AbortSignal }) => api<TeamMessage[]>(`/api/teams/${id}/messages`, { signal, cache: "no-store" }),
    enabled: !!id,
  };
}
