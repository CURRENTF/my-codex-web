import { SpinnerGap, WarningCircle, WifiSlash } from "@phosphor-icons/react";
import type { UseQueryResult } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { HISTORY_LIMIT_MIB } from "../features/session/session-history-gzip";
import { useHistoryCacheNotice } from "../features/session/session-query";
import { appStorageKey } from "../lib/app-base";
import { Toast } from "./Toast";

type HistoryQuery = Pick<UseQueryResult, "data" | "fetchStatus" | "failureReason" | "refetch">;

const cacheMessages = {
  "too-large": `此对话压缩后超过 ${HISTORY_LIMIT_MIB} MiB，未缓存最新内容。刷新后需要重新加载。`,
  evicted: `对话缓存超过 ${HISTORY_LIMIT_MIB} MiB，已清理较早的本地缓存。`,
  quota: "浏览器存储空间不足，未缓存最新内容。刷新后需要重新加载。",
};

export function HistoryCacheToast({ threadId }: { threadId: string }) {
  const notice = useHistoryCacheNotice(threadId);
  if (!notice) return null;
  const key = appStorageKey(notice === "too-large" ? `history-limit:${threadId}` : `history-cache:${notice}`);
  return <Toast key={key} onceKey={key} durationMs={6000}>
    <WarningCircle size={16} weight="fill" aria-hidden="true" />
    <span>{cacheMessages[notice]}</span>
  </Toast>;
}

function BackgroundSync() {
  // A quick background read should not move the conversation.
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 250);
    return () => window.clearTimeout(timer);
  }, []);
  return visible && <div className="history-sync" role="status">
    <SpinnerGap className="spinning" size={14} aria-hidden="true" />正在同步最新消息
  </div>;
}

export function HistorySyncStatus({ query }: { query: HistoryQuery }) {
  const hasHistory = query.data !== undefined;
  if (query.fetchStatus === "paused") return <div className="history-sync paused" role="status">
    <WifiSlash size={15} aria-hidden="true" />{hasHistory ? "同步已暂停，消息可能不是最新的" : "正在等待网络恢复"}
  </div>;
  if (query.fetchStatus === "fetching") {
    if (hasHistory && !query.failureReason) return <BackgroundSync />;
    return <div className="history-sync" role="status">
      <SpinnerGap className="spinning" size={14} aria-hidden="true" />
      {query.failureReason ? (hasHistory ? "同步失败，正在重试" : "加载失败，正在重试") : "正在加载对话"}
    </div>;
  }
  // Live events can update query.data and clear query.error even when the
  // history request failed. Only a successful read clears its failureReason.
  if (!query.failureReason) return null;
  return <div className="session-sync-warning" role="status">
    <WarningCircle size={15} weight="fill" aria-hidden="true" />
    <span data-tooltip={query.failureReason.message}>{hasHistory ? "同步失败，消息可能不是最新的" : "加载对话失败"}</span>
    <button className="button secondary" onClick={() => void query.refetch({ cancelRefetch: false })}>重试</button>
  </div>;
}
