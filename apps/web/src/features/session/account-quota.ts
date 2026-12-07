import { BACKEND_LABELS, type AccountRateLimits, type AccountRateLimitWindow, type BackendId } from "@codex-web/shared-types";

export function rateLimitWindowLabel(window: AccountRateLimitWindow): string {
  const minutes = window.windowDurationMins;
  if (minutes === 10_080) return "每周限额";
  if (minutes && minutes > 0) {
    if (minutes % 1_440 === 0) return `${minutes / 1_440} 天限额`;
    if (minutes % 60 === 0) return `${minutes / 60} 小时限额`;
    return `${minutes} 分钟限额`;
  }
  return "限额";
}

export function rateLimitRemainingPercent(window: AccountRateLimitWindow): number {
  return Number(Math.max(0, Math.min(100, 100 - window.usedPercent)).toFixed(1));
}

export function rateLimitWindows(limit: AccountRateLimits["limits"][number]): AccountRateLimitWindow[] {
  return [limit.primary, limit.secondary].flatMap((window) => window && Number.isFinite(window.usedPercent) ? [window] : []);
}

export function rateLimitCreditBalance(limit: AccountRateLimits["limits"][number]): string | null {
  if (limit.credits?.unlimited) return "不限额";
  return limit.credits?.balance?.trim() || null;
}

export function availableRateLimits(data?: AccountRateLimits) {
  if (data?.status !== "available") return [];
  return data.limits.filter((limit) => rateLimitWindows(limit).length || rateLimitCreditBalance(limit) !== null);
}

export function formatAccountRateLimitsSummary(backend: BackendId, data: AccountRateLimits): string {
  const label = BACKEND_LABELS[backend];
  const limits = availableRateLimits(data);
  if (!limits.length) return `${label} 当前暂无可用额度数据。`;
  const parts = limits.map((limit) => {
    const entries = rateLimitWindows(limit).map((window) => `${rateLimitWindowLabel(window)}剩余 ${rateLimitRemainingPercent(window)}%`);
    const credits = rateLimitCreditBalance(limit);
    if (credits !== null) entries.push(`额度 ${credits}`);
    const prefix = limits.length > 1 && limit.name ? `${limit.name}：` : "";
    return `${prefix}${entries.join("，")}`;
  });
  return `${label} 额度 · ${parts.join(" · ")}`;
}
