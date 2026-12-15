import { useLayoutEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Popover from "@radix-ui/react-popover";
import { ArrowUp, CaretRight, CheckCircle, Circle, Gear, Stop, UsersThree } from "@phosphor-icons/react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BACKEND_IDS, BACKEND_LABELS, mergeStreamingText, type BackendId, type BackendOption, type Project,
  type SessionSummary, type TeamMember, type TeamMessage,
} from "@codex-web/shared-types";
import type { TeamModel } from "../features/composer/team-model";
import { initialTeamModel, MemberModelSettings, TeamModelFields } from "./TeamModelFields";
import { fetchMergedSession } from "../features/session/session-query";
import { api, newClientRequestId } from "../lib/api";
import { useAppStore } from "../state/store";
import { AgentMessage } from "./AgentMessage";
import { StatusIcon, statusText } from "./StatusIcon";

export function TeamDialog({ projects, initialProject, onClose, onCreated }: {
  projects: Project[]; initialProject: string; onClose(): void; onCreated(summary: SessionSummary): void;
}) {
  const [project, setProject] = useState(initialProject);
  const [title, setTitle] = useState("");
  const [selected, setSelected] = useState<BackendId[]>(["codex", "agy"]);
  const [choices, setChoices] = useState<Partial<Record<BackendId, TeamModel>>>({});
  const catalog = useQuery({ queryKey: ["backends"], queryFn: () => api<BackendOption[]>("/api/backends"), staleTime: 0 });
  const option = (id: BackendId) => catalog.data?.find(b => b.id === id);
  const currentProject = projects.find(p => p.id === project);
  const members = selected.map(backend => {
    const models = option(backend)?.models ?? [];
    const choice = choices[backend] ?? initialTeamModel(backend, models, currentProject);
    return { backend, ...choice };
  });
  const invalid = members.filter(({ backend, model, reasoning }) => {
    const source = option(backend);
    const selectedModel = source?.models.find(m => m.model === model);
    return source?.available && model && !selectedModel?.supportedReasoning.some(r => r.effort === reasoning);
  });
  const create = useMutation({
    mutationFn: () => {
      const settings = members.map(({ backend, model, reasoning }) => model ? { backend, model, reasoning } : { backend });
      return api<SessionSummary>(`/api/projects/${project}/teams`, { method: "POST", body: JSON.stringify({
        title: title.trim() || selected.map(id => BACKEND_LABELS[id]).join(" + "), members: settings, clientRequestId: newClientRequestId(),
      }) });
    },
    onSuccess: onCreated,
  });
  return <Dialog.Root open onOpenChange={open => { if (!open && !create.isPending) onClose(); }}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay" />
      <Dialog.Content className="dialog-content team-dialog">
        <div className="dialog-heading"><UsersThree size={20} /><Dialog.Title>新建群聊</Dialog.Title></div>
        <label className="field-label">项目<select value={project} onChange={e => setProject(e.target.value)}>
          {projects.map(p => <option key={p.id} value={p.id} disabled={!p.available}>{p.name}</option>)}
        </select></label>
        <label className="field-label">群聊名称<input autoFocus maxLength={200} value={title} onChange={e => setTitle(e.target.value)}
          placeholder={selected.map(id => BACKEND_LABELS[id]).join(" + ")} /></label>
        <fieldset disabled={create.isPending}>
          <legend className="team-option"><span>成员</span><span className="team-model-fields"><span>模型</span><span>推理强度</span></span></legend>
          <div className="team-options">{BACKEND_IDS.map(id => {
            const active = members.find(m => m.backend === id);
            const source = option(id);
            return <div key={id} className="team-option">
              <button className="team-toggle" type="button" aria-pressed={!!active}
                onClick={() => setSelected(active ? selected.filter(s => s !== id) : [...selected, id])}>
                {active ? <CheckCircle size={16} weight="fill" /> : <Circle size={16} />}{BACKEND_LABELS[id]}
              </button>
              {active && source?.available && <TeamModelFields backend={id} models={source.models} value={active}
                disabled={create.isPending} onChange={choice => setChoices(prev => ({ ...prev, [id]: choice }))} />}
            </div>;
          })}</div>
        </fieldset>
        <Dialog.Description className="dialog-description">成员共用项目目录。agy 和 pi 以 Full Access 运行，可直接修改文件和执行命令。</Dialog.Description>
        {catalog.isError && <p className="dialog-error">{catalog.error.message}</p>}
        {selected.length < 2 && <p className="dialog-error">至少选择两位成员</p>}
        {!catalog.isFetching && selected.filter(id => !option(id)?.available).map(id => <p key={id} className="dialog-error">{BACKEND_LABELS[id]} {option(id)?.message || "未就绪"}</p>)}
        {invalid.map(m => <p key={m.backend} className="dialog-error">{BACKEND_LABELS[m.backend]} 模型或推理强度不可用，请重新选择</p>)}
        {create.error && <p className="dialog-error" role="alert">{create.error.message}</p>}
        <div className="dialog-actions">
          <button className="button secondary" disabled={create.isPending} onClick={onClose}>取消</button>
          <button className="button primary" disabled={create.isPending || catalog.isFetching || invalid.length > 0 || selected.length < 2 || selected.some(id => !option(id)?.available)}
            onClick={() => create.mutate()}>{create.isPending ? "正在创建" : "创建群聊"}</button>
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

function MemberProgress({ member: { threadId, backend }, selected, onOpen }: {
  member: TeamMember; selected: boolean; onOpen(id: string): void;
}) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["session", threadId], queryFn: ({ signal }) => fetchMergedSession(client, threadId, signal) });
  const live = useAppStore(s => s.runtimes[threadId]);
  const state = live?.state ?? query.data?.runtime.state ?? "idle";
  const turn = query.data?.thread.turns.at(-1);
  const last = turn?.items.at(-1);
  const delta = useAppStore(s => last?.type === "agentMessage" ? s.deltas[last.id] : undefined);
  const action = last?.type === "agentMessage" ? mergeStreamingText(last.text, delta)
    : last?.type === "commandExecution" ? last.command
    : last?.type === "fileChange" ? last.changes.map(c => c.path).join("、")
    : last?.type === "genericToolCall" ? last.title
    : last?.type === "mcpToolCall" ? last.tool
    : last?.type === "reasoning" ? "思考中" : "";
  const label = BACKEND_LABELS[backend];
  const status = query.error ? "加载失败" : state === "running" && action ? action
    : state === "idle" && turn?.status === "completed" ? "已完成" : statusText(state);
  const settingsLabel = `${label} 模型设置`;
  return <div className="team-member">
    <button className="team-progress" aria-label={`查看 ${label} 工作进度`} aria-pressed={selected} onClick={() => onOpen(threadId)}>
      <StatusIcon state={state} /><strong>{label}</strong>
      <span>{status}</span>
      {!!live?.backgroundTaskCount && <small>{live.backgroundTaskCount} 个后台任务</small>}
      <CaretRight size={14} />
    </button>
    <Popover.Root>
      <Popover.Trigger asChild><button className="icon-button team-gear" aria-label={settingsLabel} data-tooltip={settingsLabel}
        disabled={!query.data}><Gear size={16} /></button></Popover.Trigger>
      <Popover.Portal><Popover.Content className="popover-content team-model-popover" side="top" align="start"
        sideOffset={6} collisionPadding={10} aria-label={settingsLabel}>
        {query.data && <MemberModelSettings threadId={threadId} backend={backend} settings={query.data.settings} />}
      </Popover.Content></Popover.Portal>
    </Popover.Root>
  </div>;
}

export function TeamPane({ team, project, selectedId, onOpen }: {
  team: SessionSummary; project: Project; selectedId?: string; onOpen(id: string): void;
}) {
  const id = team.threadId;
  const members = team.members!;
  const client = useQueryClient();
  const history = useQuery({ queryKey: ["team", id], queryFn: ({ signal }) => api<TeamMessage[]>(`/api/teams/${id}/messages`, { signal, cache: "no-store" }) });
  const draft = useAppStore(s => s.drafts[id] ?? "");
  const setDraft = useAppStore(s => s.setDraft);
  const running = useAppStore(s => members.some(m => ["running", "waitingForInput"].includes(s.runtimes[m.threadId]?.state ?? "")));
  const connected = useAppStore(s => s.connectionState === "connected");
  const input = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    if (scroll.current && follow.current) scroll.current.scrollTop = scroll.current.scrollHeight;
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
      {!history.isLoading && !history.data?.length && <div className="team-empty"><UsersThree size={28} /><strong>我、{members.map(m => BACKEND_LABELS[m.backend]).join("、")}</strong></div>}
      {history.data?.map(message => {
        if (message.sender === "user") return <div key={message.id} className="user-message"><div>{message.text}</div></div>;
        if (message.sender === "system") return <p className="team-notice" key={message.id}>{message.text}</p>;
        const member = members.find(m => m.backend === message.sender)!;
        return <div className="team-message" key={message.id}>
          <button onClick={() => onOpen(member.threadId)}><strong>{BACKEND_LABELS[member.backend]}</strong>
            {message.progress && <span>关键进度{message.target && ` · @${BACKEND_LABELS[message.target]}`}</span>}
            <time>{new Date(message.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time><CaretRight size={12} />
          </button>
          <AgentMessage text={message.text} cwd={team.cwd} />
        </div>;
      })}
    </div>
    <div className="composer-wrap">
      <div className="team-activity">{members.map(member => <MemberProgress key={member.threadId} member={member} selected={selectedId === member.threadId} onOpen={onOpen} />)}</div>
      <div className="composer">
        {error && <p className="dialog-error" role="alert">{error.message}</p>}
        <textarea ref={input} rows={3} value={draft} aria-label="群聊消息" placeholder="发给所有人，或 @ 指定成员" onChange={e => setDraft(id, e.currentTarget.value)}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (canSend) send.mutate(draft);
            }
          }} />
        <div className="composer-toolbar">{members.map(m => <button key={m.backend} className="team-mention" onClick={() => {
          setDraft(id, `@${BACKEND_LABELS[m.backend]} ${draft.replace(/^@(codex|pi|agy)\s+/i, "")}`);
          input.current?.focus();
        }}>@{BACKEND_LABELS[m.backend]}</button>)}
          <span className="header-spacer" />
          {running && <button aria-label="停止全部" className="stop-button" disabled={stop.isPending} onClick={() => stop.mutate()}><Stop size={14} weight="fill" /></button>}
          <button className="send-button" aria-label="发送群聊消息" disabled={!canSend} onClick={() => send.mutate(draft)}><ArrowUp size={16} weight="bold" /></button>
        </div>
      </div>
    </div>
  </section>;
}
