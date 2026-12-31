import { SpinnerGap, WarningCircle, WifiSlash } from "@phosphor-icons/react";
import type { UseQueryResult } from "@tanstack/react-query";
import { useEffect, useState } from "react";

type HistoryQuery = Pick<UseQueryResult, "data" | "fetchStatus" | "failureReason" | "refetch">;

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
