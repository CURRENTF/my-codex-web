import { useMemo } from "react";
import { Brain, GitFork, UsersThree } from "@phosphor-icons/react";
import * as Popover from "@radix-ui/react-popover";
import type { SubagentRuntime } from "@codex-web/shared-types";
import { useAppStore } from "../state/store";
import { descendantSubagents, displaySubagentState, effectiveSubagentSettings, subagentContextLabel, subagentDisplayName, subagentStateLabel } from "../features/session/subagent-presentation";
import { StatusIcon } from "./StatusIcon";

const ACTIVE_STATES = new Set(["running", "waitingForInput"]);

export function SubagentAgentRow({ agent, nestingDepth }: {
  agent: SubagentRuntime;
  nestingDepth: number;
}) {
  const state = displaySubagentState(agent);
  const settings = effectiveSubagentSettings(agent);
  const secondary = [agent.agentRole !== subagentDisplayName(agent) ? agent.agentRole : null, agent.agentPath].filter(Boolean).join(" / ");
  const statusLabel = subagentStateLabel(agent, state);
  return <div className="subagent-row" role="listitem" style={{ paddingLeft: `${12 + Math.min(nestingDepth, 4) * 18}px` }} data-state={state} data-tooltip={agent.statusMessage ?? agent.prompt ?? undefined}>
    <StatusIcon state={state} size={16} label={statusLabel} />
    <div className="subagent-identity"><strong>{subagentDisplayName(agent)}</strong>{secondary && <small data-tooltip={secondary}>{secondary}</small>}</div>
    <div className="subagent-meta">
      <span className="subagent-context"><GitFork size={12} />{subagentContextLabel(agent)}</span>
      <code data-tooltip={`模型：${settings.model}${settings.requestedModel ? "（请求值，实际配置待确认）" : ""}`}><span>{settings.model}</span>{settings.requestedModel && <em>请求值</em>}</code>
      <span className="subagent-effort" data-tooltip={`Reasoning effort：${settings.reasoning}${settings.requestedReasoning ? "（请求值，实际配置待确认）" : ""}`}><Brain size={12} />{settings.reasoning}{settings.requestedReasoning && <em>请求值</em>}</span>
    </div>
    <span className="subagent-state">{statusLabel}</span>
  </div>;
}

export function SubagentStatusView({ parentThreadId, allAgents }: {
  parentThreadId: string;
  allAgents: SubagentRuntime[];
}) {
  const entries = useMemo(() => descendantSubagents(allAgents, parentThreadId), [allAgents, parentThreadId]);
  const activeCount = entries.filter(({ agent }) => ACTIVE_STATES.has(displaySubagentState(agent))).length;
  const failedCount = entries.filter(({ agent }) => displaySubagentState(agent) === "failed").length;
  const summary = activeCount > 0
    ? `${activeCount} 运行中，共 ${entries.length} 个`
    : failedCount > 0 ? `${failedCount} 失败，共 ${entries.length} 个` : `${entries.length} 个`;
  return <Popover.Root><Popover.Trigger asChild><button
    className={`header-button subagent-trigger ${activeCount ? "has-active" : ""} ${failedCount ? "has-failed" : ""}`}
    type="button"
    aria-label={`Subagents，${summary}`}
    data-tooltip={`Subagents，${summary}`}
  >
    <UsersThree size={16} />
    {entries.length > 0 && <strong>{activeCount || entries.length}</strong>}
  </button></Popover.Trigger><Popover.Portal><Popover.Content className="popover-content subagent-popover" sideOffset={8} align="end" collisionPadding={12}>
    <header className="subagent-popover-header"><span><UsersThree size={17} /><strong>Subagents</strong></span><small>{summary}</small></header>
    {entries.length
      ? <div className="subagent-list" role="list">{entries.map(({ agent, nestingDepth }) => <SubagentAgentRow key={agent.threadId} agent={agent} nestingDepth={nestingDepth} />)}</div>
      : <p className="subagent-empty">当前 Session 没有 Subagent</p>}
  </Popover.Content></Popover.Portal></Popover.Root>;
}

export function SubagentStatus({ parentThreadId }: {
  parentThreadId: string;
}) {
  const subagentMap = useAppStore((state) => state.subagents);
  const allAgents = useMemo(() => Object.values(subagentMap), [subagentMap]);
  return <SubagentStatusView parentThreadId={parentThreadId} allAgents={allAgents} />;
}
