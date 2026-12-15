import { useLayoutEffect, useRef } from "react";
import * as Popover from "@radix-ui/react-popover";
import { ArrowUp, CaretRight, Gear, Stop, UsersThree } from "@phosphor-icons/react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BACKEND_LABELS, isTeamSilence, mergeStreamingText, teamMemberName, teamMention, type Project,
  type SessionSummary, type TeamMember, type TeamMessage,
} from "@codex-web/shared-types";
import { MemberModelSettings } from "./TeamModelFields";
import { fetchMergedSession } from "../features/session/session-query";
import { api, newClientRequestId } from "../lib/api";
import { useAppStore } from "../state/store";
import { AgentMessage } from "./AgentMessage";
import { StatusIcon, statusText } from "./StatusIcon";

function MemberProgress({ member, selected, onOpen, replies }: {
  member: TeamMember; selected: boolean; onOpen(id: string): void; replies: TeamMessage[];
}) {
  const { threadId, backend } = member;
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["session", threadId], queryFn: ({ signal }) => fetchMergedSession(client, threadId, signal) });
  const live = useAppStore(s => s.runtimes[threadId]);
  const state = live?.state ?? query.data?.runtime.state ?? "idle";
  const latest = query.data?.thread.turns.at(-1);
  const turn = latest?.id === member.forkTurnId ? undefined : latest;
  const last = turn?.items.at(-1);
  const delta = useAppStore(s => last?.type === "agentMessage" ? s.deltas[last.id] : undefined);
  const action = last?.type === "agentMessage" ? mergeStreamingText(last.text, delta)
    : last?.type === "commandExecution" ? last.command
    : last?.type === "fileChange" ? last.changes.map(c => c.path).join("、")
    : last?.type === "genericToolCall" ? last.title
    : last?.type === "mcpToolCall" ? last.tool
    : last?.type === "reasoning" ? "思考中" : "";
  const label = teamMemberName(member);
  const silent = !replies.length && turn?.status === "completed" && last?.type === "agentMessage" && isTeamSilence(last.text);
  const status = query.error ? "加载失败" : state === "running" && action ? action
    : silent && (state === "idle" || state === "justFinished") ? "静默"
    : state === "idle" && turn?.status === "completed" ? "已完成" : statusText(state);
  const settingsLabel = `${label} 模型设置`;
  return <div className="team-member">
    <button className="team-progress" aria-label={`查看 ${label} 工作进度`} aria-pressed={selected} onClick={() => onOpen(threadId)}>
      <StatusIcon state={state} /><strong data-tooltip={label}>{label}</strong>
      {label !== BACKEND_LABELS[backend] && <small className="session-backend-label">{BACKEND_LABELS[backend]}</small>}
      <span>{status}</span>
      {!!live?.backgroundTaskCount && <small>{live.backgroundTaskCount} 个后台任务</small>}
      <CaretRight size={14} />
    </button>
    {!!replies.length && <div className="team-replies">{replies.map((reply, i) => (
      <button key={reply.id} aria-label={`查看 ${label} 的第 ${i + 1} 条回复`} data-tooltip={reply.text.slice(0, 100)}
        onClick={() => document.getElementById(`team-message-${reply.id}`)?.scrollIntoView({ block: "start" })}>
        回复{replies.length > 1 && ` ${i + 1}`}
      </button>
    ))}</div>}
    <Popover.Root>
      <Popover.Trigger asChild><button className="icon-button team-gear" aria-label={settingsLabel} data-tooltip={settingsLabel}
        disabled={!query.data}><Gear size={16} /></button></Popover.Trigger>
      <Popover.Portal><Popover.Content className="popover-content team-model-popover" side="top" align="start"
        sideOffset={6} collisionPadding={10} aria-label={settingsLabel}>
        {query.data && <MemberModelSettings member={member} settings={query.data.settings} />}
      </Popover.Content></Popover.Portal>
    </Popover.Root>
  </div>;
}

export function TeamPane({ team, project, selectedId, onOpen }: {
  team: SessionSummary; project: Project; selectedId?: string; onOpen(id: string): void;
}) {
  const id = team.threadId;
  const members = team.members!;
  // Before named members, each backend could appear only once.
  const byId = (value: string) => members.find(m => m.threadId === value) ?? members.find(m => m.backend === value);
  const client = useQueryClient();
  const history = useQuery({ queryKey: ["team", id], queryFn: ({ signal }) => api<TeamMessage[]>(`/api/teams/${id}/messages`, { signal, cache: "no-store" }) });
  const messages = (history.data ?? []).filter(m => m.sender === "user" || m.sender === "system" || m.progress || !isTeamSilence(m.text));
  const replies = messages.slice(messages.findLastIndex(m => m.sender === "user") + 1).filter(m => !m.progress && m.sender !== "system");
  const draft = useAppStore(s => s.drafts[id] ?? "");
  const setDraft = useAppStore(s => s.setDraft);
  const running = useAppStore(s => members.some(m => ["running", "waitingForInput"].includes(s.runtimes[m.threadId]?.state ?? "")));
  const connected = useAppStore(s => s.connectionState === "connected");
  const input = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || !follow.current) return;
    const latest = el.lastElementChild;
    // Keep the author and beginning of a long answer in view.
    if (latest?.classList.contains("team-message") && latest.clientHeight > el.clientHeight) latest.scrollIntoView({ block: "start" });
    else el.scrollTop = el.scrollHeight;
  }, [history.data]);
  const send = useMutation({
    mutationFn: (text: string) => api(`/api/teams/${id}/messages`, { method: "POST", body: JSON.stringify({ text, clientRequestId: newClientRequestId() }) }),
    onSuccess: (_, text) => {
      if (useAppStore.getState().drafts[id] === text) setDraft(id, "");
      follow.current = true;
      void client.invalidateQueries({ queryKey: ["team", id] });
    },
  });
  const stop = useMutation({ mutationFn: () => api(`/api/sessions/${id}/interrupt`, { method: "POST", body: JSON.stringify({ clientRequestId: newClientRequestId() }) }) });
  const savingModel = useIsMutating({ mutationKey: ["team-model"], predicate: mutation =>
    members.some(m => m.threadId === mutation.options.mutationKey?.[1]) });
  const canSend = !savingModel && connected && project.available && !!draft.trim() && !send.isPending && !stop.isPending;
  const error = history.error ?? send.error ?? stop.error;
  return <section className="session-pane team-pane">
    <header className="session-header"><div className="breadcrumb"><span className="breadcrumb-project">{project.name}</span>
      <span className="breadcrumb-separator">/</span><UsersThree size={17} /><strong>{team.title}</strong></div>
      <span className="header-spacer" /><span className="header-status">{members.length + 1} 位成员</span></header>
    <div className="team-history" ref={scroll} onScroll={e => {
      const el = e.currentTarget;
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
    }}>
      {!history.isLoading && !history.data?.length && <div className="team-empty"><UsersThree size={28} /><strong>我、{members.map(teamMemberName).join("、")}</strong></div>}
      {messages.map(message => {
        if (message.sender === "user") return <div key={message.id} className="user-message"><div>{message.text}</div></div>;
        if (message.sender === "system") return <p className="team-notice" key={message.id}>{message.text}</p>;
        const member = byId(message.sender);
        if (!member) return null;
        const target = message.target && byId(message.target);
        return <div className="team-message" id={`team-message-${message.id}`} key={message.id}>
          <button onClick={() => onOpen(member.threadId)}><strong data-tooltip={teamMemberName(member)}>{teamMemberName(member)}</strong>
            {message.progress && <span>关键进度{target && ` · @${teamMemberName(target)}`}</span>}
            <time>{new Date(message.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time><CaretRight size={12} />
          </button>
          <AgentMessage text={message.text} cwd={team.cwd} />
        </div>;
      })}
    </div>
    <div className="composer-wrap">
      <div className="team-activity">{members.map(member => <MemberProgress key={member.threadId} member={member}
        replies={replies.filter(m => byId(m.sender) === member)} selected={selectedId === member.threadId} onOpen={onOpen} />)}</div>
      <div className="composer">
        {error && <p className="dialog-error" role="alert">{error.message}</p>}
        <textarea ref={input} rows={3} value={draft} aria-label="群聊消息" placeholder="发给所有人，或 @ 指定成员" onChange={e => setDraft(id, e.currentTarget.value)}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (canSend) send.mutate(draft);
            }
          }} />
        <div className="composer-toolbar">
          <div className="team-mentions">{members.map(m => <button key={m.threadId} className="team-mention" data-tooltip={teamMemberName(m)} onClick={() => {
            const previous = teamMention(members, draft);
            const content = previous ? draft.slice(teamMemberName(previous).length + 1).replace(/^[\s，,：:]+/, "") : draft;
            setDraft(id, `@${teamMemberName(m)} ${content}`);
            input.current?.focus();
          }}>@{teamMemberName(m)}</button>)}</div>
          <span className="header-spacer" />
          {running && <button aria-label="停止全部" className="stop-button" disabled={stop.isPending} onClick={() => stop.mutate()}><Stop size={14} weight="fill" /></button>}
          <button className="send-button" aria-label="发送群聊消息" disabled={!canSend} onClick={() => send.mutate(draft)}><ArrowUp size={16} weight="bold" /></button>
        </div>
      </div>
    </div>
  </section>;
}
