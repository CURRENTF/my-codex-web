import { ArrowSquareOut } from "@phosphor-icons/react";
import * as Popover from "@radix-ui/react-popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { sessionBackend, type AccountRateLimits, type BackendId, type BootstrapPayload } from "@codex-web/shared-types";
import { availableRateLimits, rateLimitCreditBalance, rateLimitRemainingPercent, rateLimitWindowLabel, rateLimitWindows } from "../features/session/account-quota";
import { api } from "../lib/api";
import { useAppStore } from "../state/store";

const PLAN_NAMES: Record<string, string> = {
  free: "Free", go: "Go", plus: "Plus", pro: "Pro", prolite: "Pro Lite",
  team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu",
};

interface QuotaSection {
  backend: BackendId;
  limits: AccountRateLimits["limits"];
  main: AccountRateLimits["limits"][number];
}

export function AccountQuota({ activeThreadId }: { activeThreadId?: string | null }) {
  const client = useQueryClient();
  const connection = useAppStore((state) => state.connectionState);
  const codexAvailable = useAppStore((state) => state.codexAvailable);
  const activeBackend = activeThreadId ? sessionBackend(activeThreadId) : "codex";
  const bootstrapBackends = client.getQueryData<BootstrapPayload>(["bootstrap"])?.backends;
  const agyConfigured = activeBackend === "agy" || (bootstrapBackends?.some((item) => item.id === "agy") ?? false);

  const codexEnabled = connection === "connected" && codexAvailable;
  const agyEnabled = connection === "connected" && agyConfigured;

  const codexQuery = useQuery({
    queryKey: ["account-rate-limits", "codex"],
    queryFn: ({ signal }) => api<AccountRateLimits>("/api/account/rate-limits?backend=codex", { signal, cache: "no-store" }),
    refetchInterval: 60_000, refetchIntervalInBackground: false, staleTime: 30_000, retry: false,
    enabled: codexEnabled,
  });
  const agyQuery = useQuery({
    queryKey: ["account-rate-limits", "agy"],
    queryFn: ({ signal }) => api<AccountRateLimits>("/api/account/rate-limits?backend=agy", { signal, cache: "no-store" }),
    refetchInterval: 120_000, refetchIntervalInBackground: false, staleTime: 30_000, retry: false,
    enabled: agyEnabled,
  });

  const sections: QuotaSection[] = [];
  const codexLimits = codexEnabled && !codexQuery.isError ? availableRateLimits(codexQuery.data) : [];
  const codexMain = codexLimits.find((limit) => limit.id === "codex") ?? codexLimits[0];
  if (codexMain) sections.push({ backend: "codex", limits: codexLimits, main: codexMain });

  const agyLimits = agyEnabled && !agyQuery.isError ? availableRateLimits(agyQuery.data) : [];
  const agyMain = agyLimits[0];
  if (agyMain) sections.push({ backend: "agy", limits: agyLimits, main: agyMain });

  if (!sections.length) return null;

  if (activeBackend === "agy" && sections.length > 1) sections.reverse();
  const primarySection = sections[0]!;
  const mainWindows = rateLimitWindows(primarySection.main);
  const displayed = mainWindows.find((window) => window.windowDurationMins === 10_080) ?? mainWindows[0];
  const percent = displayed ? rateLimitRemainingPercent(displayed) : null;
  const backendLabel = primarySection.backend === "agy" ? "agy" : "Codex";
  const label = displayed ? `${backendLabel} ${rateLimitWindowLabel(displayed)}，剩余 ${percent}%` : `查看 ${backendLabel} 额度`;

  return <Popover.Root onOpenChange={(open) => {
    if (!open) return;
    if (codexEnabled) void codexQuery.refetch();
    if (agyEnabled) void agyQuery.refetch();
  }}>
    <Popover.Trigger asChild><button className={`icon-button account-quota${percent !== null && percent <= 10 ? " low" : ""}`} aria-label={`查看 ${backendLabel} 额度`} data-tooltip={label}>
      <svg className="quota-ring" viewBox="0 0 32 32" aria-hidden="true">
        <circle className="quota-ring-track" cx="16" cy="16" r="12" />
        {percent !== null && <circle className="quota-ring-value" cx="16" cy="16" r="12" pathLength="100" strokeDasharray={`${percent} 100`} transform="rotate(-90 16 16)" />}
        <rect className="quota-ring-center" x="12" y="12" width="8" height="8" rx="1.5" transform="rotate(45 16 16)" />
      </svg>
    </button></Popover.Trigger>
    <Popover.Portal><Popover.Content className="quota-popover menu-content" side="bottom" align="start" sideOffset={8} collisionPadding={12} aria-label="账号额度详情">
      {sections.map((section) => {
        const plan = section.main.planType ? PLAN_NAMES[section.main.planType] : undefined;
        const source = section.backend === "agy"
          ? "agy 额度"
          : plan ? `额度来源：你的 ${plan} 套餐` : sections.length > 1 ? "Codex 额度" : null;
        return <div className="quota-section" key={section.backend}>
          {source && <div className="quota-source">{source}</div>}
          {section.limits.map((limit) => <div className="quota-group" key={limit.id}>
            {(section.limits.length > 1 || section.backend === "agy") && limit.name && <div className="quota-group-name">{limit.name}</div>}
            {rateLimitWindows(limit).map((window, index) => <div className={`quota-row${rateLimitRemainingPercent(window) <= 10 ? " low" : ""}`} key={index} data-tooltip={window.resetsAt == null ? undefined : `${new Date(window.resetsAt * 1_000).toLocaleString()} 重置`}>
              <span>{rateLimitWindowLabel(window)}</span><span>剩余 {rateLimitRemainingPercent(window)}%</span>
            </div>)}
            {rateLimitCreditBalance(limit) !== null && <div className="quota-row"><span>额度</span><span>{rateLimitCreditBalance(limit)}</span></div>}
          </div>)}
          {section.backend === "codex" && <a className="quota-manage" href="https://chatgpt.com/codex/settings/usage" target="_blank" rel="noreferrer"><span>管理用量</span><ArrowSquareOut size={14} aria-hidden="true" /></a>}
        </div>;
      })}
    </Popover.Content></Popover.Portal>
  </Popover.Root>;
}
