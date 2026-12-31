import { useLayoutEffect, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import * as Tooltip from "@radix-ui/react-tooltip";
import { ArrowUp, CaretDown, CaretRight, ChatCircleText, ChatSlash, Stop, UserCircle, UsersThree } from "@phosphor-icons/react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BACKEND_LABELS, isTeamSilence, mergeStreamingText, teamMemberName, teamMention, type Project,
  type SessionSummary, type TeamMember, type TeamMessage,
} from "@codex-web/shared-types";
import { MemberModelSettings } from "./TeamModelFields";
import { memberTone, TeamMemberMark } from "./TeamMemberMark";
import { fetchMergedSession, teamHistoryQuery } from "../features/session/session-query";
import { api, newClientRequestId } from "../lib/api";
import { useAppStore } from "../state/store";
import { AgentMessage } from "./AgentMessage";
import { HistorySyncStatus } from "./HistorySyncStatus";
import { TOOLTIP_DELAY_MS } from "./FastTooltips";
import { StatusIcon, statusText } from "./StatusIcon";

function useMemberSession(threadId: string) {
  const client = useQueryClient();
  return useQuery({ queryKey: ["session", threadId], queryFn: ({ signal }) => fetchMergedSession(client, threadId, signal) });
}

function MemberSettings({ member }: { member: TeamMember }) {
  const query = useMemberSession(member.threadId);
  if (query.data) return <MemberModelSettings member={member} settings={query.data.settings} />;
  if (query.error) return <button className="button secondary" onClick={() => void query.refetch()}>加载失败，重试</button>;
  return <span role="status">加载中…</span>;
}

function TeamMemberList({ members }: { members: TeamMember[] }) {
  const [expanded, setExpanded] = useState<string>();
  return <>
    <div className="team-roster-self"><UserCircle size={18} />我</div>
    {members.map((member, index) => {
      const label = teamMemberName(member);
      const open = expanded === member.threadId;
      return <div key={member.threadId} className="team-roster-member" data-member-tone={memberTone(index)}>
        <button className="team-roster-toggle" aria-expanded={open} aria-label={`${label} 成员设置`}
          onClick={() => setExpanded(open ? undefined : member.threadId)}>
          <TeamMemberMark index={index} /><strong data-tooltip={label}>{label}</strong>
          {label !== BACKEND_LABELS[member.backend] && <small className="session-backend-label">{BACKEND_LABELS[member.backend]}</small>}
          <CaretRight size={14} />
        </button>
        {open && <div className="team-roster-settings"><MemberSettings member={member} /></div>}
      </div>;
    })}
  </>;
}

function MemberReplies({ label, replies }: { label: string; replies: TeamMessage[] }) {
  const jump = (reply: TeamMessage) => document.getElementById(`team-message-${reply.id}`)?.scrollIntoView({ block: "start" });
  const icon = <ChatCircleText size={17} weight="fill" />;
  if (replies.length === 1) {
    const reply = replies[0]!;
    return <button className="team-reply" aria-label={`查看 ${label} 的回复`} onClick={() => jump(reply)}
      data-tooltip={`${label} · 已回复\n${reply.text.slice(0, 140)}`}>{icon}</button>;
  }
  return <Popover.Root>
    <Popover.Trigger asChild><button className="team-reply" aria-label={`查看 ${label} 的 ${replies.length} 条回复`}
      data-tooltip={`${label} · ${replies.length} 条回复`}>{icon}{replies.length}</button></Popover.Trigger>
    <Popover.Portal><Popover.Content className="popover-content team-replies" side="top" sideOffset={5} collisionPadding={10} aria-label={`${label} 的回复`}>
      {replies.map((reply, i) => <Popover.Close asChild key={reply.id}>
        <button onClick={() => jump(reply)}><strong>回复 {i + 1}</strong><span>{reply.text.slice(0, 140)}</span></button>
      </Popover.Close>)}
    </Popover.Content></Popover.Portal>
  </Popover.Root>;
}

function MemberProgress({ member, index, selected, onOpen, replies }: {
  member: TeamMember; index: number; selected: boolean; onOpen(id: string): void; replies: TeamMessage[];
}) {
  const { threadId } = member;
  const query = useMemberSession(threadId);
  const live = useAppStore(s => s.runtimes[threadId]);
  const runtime = live ?? query.data?.runtime;
  const state = runtime?.state ?? "idle";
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
  const settled = !query.error && (state === "idle" || state === "justFinished");
  const replied = settled && replies.length > 0;
  const completed = settled && turn?.status === "completed";
  const silent = completed && !replied && last?.type === "agentMessage" && isTeamSilence(last.text);
  const status = query.error ? "加载失败" : replied ? "已回复" : silent ? "静默" : completed ? "已完成" : statusText(state);
  const preview = state === "running" || state === "waitingForInput" ? action : replied ? replies.at(-1)!.text : "";
  return <div className="team-member" data-member-tone={memberTone(index)}>
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <button className="team-progress" aria-label={`查看 ${label} 工作进度，${status}`} aria-pressed={selected} onClick={() => onOpen(threadId)}>
          <TeamMemberMark index={index} />
          {!replied && (silent ? <ChatSlash size={16} /> :
            <StatusIcon state={query.error ? "failed" : completed ? "justFinished" : state} label={status} size={16} />)}
        </button>
      </Tooltip.Trigger>
      <Tooltip.Portal><Tooltip.Content className="fast-tooltip team-progress-preview" side="top" sideOffset={6} collisionPadding={8}>
        <strong>{label} · {status}</strong>
        {!!runtime?.backgroundTaskCount && <span> · {runtime.backgroundTaskCount} 个后台任务</span>}
        {preview && <p>{preview.length > 240 ? `…${preview.slice(-240)}` : preview}</p>}
      </Tooltip.Content></Tooltip.Portal>
    </Tooltip.Root>
    {!!replies.length && <MemberReplies label={label} replies={replies} />}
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
  const history = useQuery({ ...teamHistoryQuery(id), refetchOnWindowFocus: true });
  const messages = (history.data ?? []).filter(m => m.sender === "user" || m.sender === "system" || m.progress || !isTeamSilence(m.text));
  const replies = messages.slice(messages.findLastIndex(m => m.sender === "user") + 1).filter(m => !m.progress && m.sender !== "system");
  const draft = useAppStore(s => s.drafts[id] ?? "");
  const setDraft = useAppStore(s => s.setDraft);
  const running = useAppStore(s => members.some(m => ["running", "waitingForInput"].includes(s.runtimes[m.threadId]?.state ?? "")));
  const connected = useAppStore(s => s.connectionState === "connected");
  const input = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const automaticTop = useRef<number | null>(null);
  const lastMessageId = messages.at(-1)?.id;
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || !follow.current) return;
    const latest = el.lastElementChild;
    // Keep the author and beginning of a long answer in view.
    if (latest?.classList.contains("team-message") && latest.clientHeight > el.clientHeight) latest.scrollIntoView({ block: "start" });
    else el.scrollTop = el.scrollHeight;
    // The scroll event for our own jump to a long answer isn't a reader opt-out.
    automaticTop.current = el.scrollTop;
  }, [lastMessageId]);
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
  const error = send.error ?? stop.error;
  return <section className="session-pane team-pane">
    <header className="session-header"><div className="breadcrumb">
      <UsersThree size={17} /><strong data-tooltip={team.title}>{team.title}</strong></div>
      <span className="header-spacer" />
      <Popover.Root>
        <Popover.Trigger asChild><button className="header-status team-members-trigger" data-tooltip="群成员设置">
          {members.length + 1} 位成员<CaretDown size={14} />
        </button></Popover.Trigger>
        <Popover.Portal><Popover.Content className="popover-content team-roster" aria-label="群成员设置"
          align="end" sideOffset={6} collisionPadding={10}>
          <TeamMemberList members={members} />
        </Popover.Content></Popover.Portal>
      </Popover.Root>
    </header>
    <div className="session-notices"><HistorySyncStatus query={history} /></div>
    <div className="team-history" ref={scroll} onScroll={e => {
      const el = e.currentTarget;
      if (el.scrollTop === automaticTop.current) return;
      automaticTop.current = null;
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
    }}>
      {history.data?.length === 0 && <div className="team-empty"><UsersThree size={28} /><strong>我、{members.map(teamMemberName).join("、")}</strong></div>}
      {messages.map(message => {
        if (message.sender === "user") return <div key={message.id} className="user-message"><div>{message.text}</div></div>;
        if (message.sender === "system") return <p className="team-notice" key={message.id}>{message.text}</p>;
        const member = byId(message.sender);
        if (!member) return null;
        const index = members.indexOf(member);
        const label = teamMemberName(member);
        const target = message.target && byId(message.target);
        return <div className="team-message" id={`team-message-${message.id}`} key={message.id} data-member-tone={memberTone(index)}>
          <button className="team-author" onClick={() => onOpen(member.threadId)}>
            <TeamMemberMark index={index} />
            <strong data-tooltip={label}>{label}</strong><CaretRight size={14} />
            {message.progress && <span className="team-update">关键进度{target && ` · @${teamMemberName(target)}`}</span>}
            <time>{new Date(message.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
          </button>
          <AgentMessage text={message.text} cwd={team.cwd} />
        </div>;
      })}
    </div>
    <div className="composer-wrap">
      <Tooltip.Provider delayDuration={TOOLTIP_DELAY_MS} disableHoverableContent>
        <div className="team-activity">{members.map((member, index) => <MemberProgress key={member.threadId} member={member} index={index}
          replies={replies.filter(m => byId(m.sender) === member)} selected={selectedId === member.threadId} onOpen={onOpen} />)}</div>
      </Tooltip.Provider>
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
          <div className="team-mentions">{members.map((m, index) => <button key={m.threadId} className="team-mention" data-member-tone={memberTone(index)} data-tooltip={teamMemberName(m)} onClick={() => {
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
