import { useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { CheckCircle, Circle, GitFork, Plus, UsersThree, X } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  BACKEND_IDS, BACKEND_LABELS, backendCapabilities, sessionBackend, teamMemberNameError,
  type BackendId, type BackendOption, type Project, type SessionSummary,
} from "@codex-web/shared-types";
import type { TeamModel } from "../features/composer/team-model";
import { api, newClientRequestId } from "../lib/api";
import { initialTeamModel, TeamModelFields } from "./TeamModelFields";

type DraftMember = { key: string; backend: BackendId; name: string; source?: SessionSummary; choice?: TeamModel };

function addMember(list: DraftMember[], backend: BackendId, source?: SessionSummary) {
  const base = source?.title.replace(/[\r\n」]+/g, " ").trim().replace(/^@+/, "").trim().slice(0, 200) || BACKEND_LABELS[backend];
  let name = base;
  for (let n = 2; list.some(m => m.name.trim().toLowerCase() === name.toLowerCase()); n++) {
    const suffix = ` ${n}`;
    name = base.slice(0, 200 - suffix.length) + suffix;
  }
  return [...list, { key: newClientRequestId(), backend, name, source }];
}

function SessionPicker({ sessions, onAdd, onBack }: {
  sessions: SessionSummary[]; onAdd(items: SessionSummary[]): void; onBack(): void;
}) {
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<SessionSummary[]>([]);
  const filtered = sessions.filter(s => `${s.title} ${s.preview} ${sessionBackend(s.threadId)}`.toLowerCase().includes(search.trim().toLowerCase()));
  return <>
    <div className="dialog-heading"><GitFork size={19} /><Dialog.Title>添加已有 Session</Dialog.Title></div>
    <Dialog.Description className="dialog-description">从最近已完成的一轮 Fork，群聊不会写回原对话。</Dialog.Description>
    <input className="team-input" autoFocus type="search" aria-label="搜索 Session" placeholder="搜索当前项目的 Session" value={search} onChange={e => setSearch(e.target.value)} />
    <div className="team-sources">
      {filtered.map(session => {
        const backend = sessionBackend(session.threadId);
        const active = picked.some(s => s.threadId === session.threadId);
        const reason = !backendCapabilities(backend).fork ? "不支持 Fork" : session.turnCount === 0 ? "暂无对话" : "";
        return <button key={session.threadId} type="button" disabled={!!reason} aria-pressed={active}
          data-tooltip={`${session.title} · ${new Date(session.updatedAt).toLocaleString()}`} onClick={() => setPicked(active ? picked.filter(s => s.threadId !== session.threadId) : [...picked, session])}>
          {active ? <CheckCircle size={16} weight="fill" /> : <Circle size={16} />}
          <span>{session.title}</span><small>{reason || new Date(session.updatedAt).toLocaleDateString()}</small>
          <span className="session-backend-label">{BACKEND_LABELS[backend]}</span>
        </button>;
      })}
      {!filtered.length && <p>没有可添加的 Session</p>}
    </div>
    <div className="dialog-actions">
      <button className="button secondary" onClick={onBack}>返回</button>
      <button className="button primary" disabled={!picked.length} onClick={() => onAdd(picked)}>添加所选（{picked.length}）</button>
    </div>
  </>;
}

export function TeamDialog({ projects, sessions, initialProject, onClose, onCreated }: {
  projects: Project[]; sessions: SessionSummary[]; initialProject: string; onClose(): void; onCreated(summary: SessionSummary): void;
}) {
  const [project, setProject] = useState(initialProject);
  const [title, setTitle] = useState("");
  const [picking, setPicking] = useState(false);
  const [drafts, setDrafts] = useState<DraftMember[]>(() => [
    { key: "codex", backend: "codex", name: BACKEND_LABELS.codex },
    { key: "agy", backend: "agy", name: BACKEND_LABELS.agy },
  ]);
  const catalog = useQuery({ queryKey: ["backends"], queryFn: () => api<BackendOption[]>("/api/backends"), staleTime: 0 });
  const currentProject = projects.find(p => p.id === project);
  const members = drafts.map(draft => {
    const option = catalog.data?.find(b => b.id === draft.backend);
    const models = option?.models ?? [];
    const choice = draft.source ? undefined : draft.choice ?? initialTeamModel(draft.backend, models, currentProject);
    const selected = models.find(m => m.model === choice?.model);
    const error = !option?.available ? option?.message || "未就绪"
      : choice?.model && !selected?.supportedReasoning.some(r => r.effort === choice.reasoning) ? "模型或推理强度不可用，请重新选择" : "";
    return { ...draft, choice, models, error };
  });
  const names = drafts.map(m => m.name.trim());
  const defaultTitle = names.join(" + ").slice(0, 200);
  const invalid = members.length < 2 ? "至少选择两位成员" : teamMemberNameError(names);
  const edit = (key: string, patch: Partial<Pick<DraftMember, "name" | "choice">>) => setDrafts(list => list.map(m => m.key === key ? { ...m, ...patch } : m));
  const create = useMutation({
    mutationFn: () => api<SessionSummary>(`/api/projects/${project}/teams`, { method: "POST", body: JSON.stringify({
      title: title.trim() || defaultTitle, clientRequestId: newClientRequestId(),
      members: members.map(({ backend, name, source, choice }) => ({
        backend, name: name.trim(), sourceThreadId: source?.threadId, ...(choice?.model ? choice : {}),
      })),
    }) }),
    onSuccess: onCreated,
  });
  return <Dialog.Root open onOpenChange={open => { if (!open && !create.isPending) picking ? setPicking(false) : onClose(); }}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay" />
      <Dialog.Content className="dialog-content team-dialog">
        {picking ? <SessionPicker sessions={sessions.filter(s => s.projectId === project && !s.members && !drafts.some(m => m.source?.threadId === s.threadId))}
          onBack={() => setPicking(false)} onAdd={items => {
            setDrafts(items.reduce((list, s) => addMember(list, sessionBackend(s.threadId), s), drafts));
            setPicking(false);
          }} /> : <>
          <div className="dialog-heading"><UsersThree size={20} /><Dialog.Title>新建群聊</Dialog.Title></div>
          <label className="field-label">项目<select value={project} disabled={create.isPending} onChange={e => {
            setProject(e.target.value); setDrafts(drafts.filter(m => !m.source)); create.reset();
          }}>{projects.map(p => <option key={p.id} value={p.id} disabled={!p.available}>{p.name}</option>)}</select></label>
          <label className="field-label">群聊名称<input autoFocus maxLength={200} disabled={create.isPending} value={title}
            onChange={e => setTitle(e.target.value)} placeholder={defaultTitle} /></label>
          <fieldset disabled={create.isPending}>
            <legend>成员（{members.length}）</legend>
            <div className="team-options">
              {members.map(({ key, backend, name, source, models, choice, error }) => <div key={key} className="team-draft">
                <div className="team-option">
                  <span className="team-backend">{source && <GitFork size={14} />}{BACKEND_LABELS[backend]}</span>
                  <input className="team-input" aria-label={`${BACKEND_LABELS[backend]} 群内名称`} placeholder="群内名称"
                    maxLength={200} value={name} onChange={e => edit(key, { name: e.target.value })} />
                  <button type="button" className="icon-button" aria-label={`移除 ${name}`} onClick={() => setDrafts(drafts.filter(m => m.key !== key))}><X size={15} /></button>
                </div>
                {source && name !== source.title && <div className="team-origin" data-tooltip={source.title}>Fork 自 {source.title}</div>}
                {choice && !!models.length && <TeamModelFields backend={backend} models={models} value={choice}
                  disabled={create.isPending} onChange={next => edit(key, { choice: next })} />}
                {!catalog.isFetching && error && <p className="dialog-error">{error}</p>}
              </div>)}
            </div>
            <div className="team-add">
              <button type="button" className="button secondary" onClick={() => setPicking(true)}><GitFork size={15} />添加已有 Session</button>
              <DropdownMenu.Root><DropdownMenu.Trigger asChild>
                <button type="button" className="button secondary"><Plus size={15} />添加新成员</button>
              </DropdownMenu.Trigger><DropdownMenu.Portal>
                <DropdownMenu.Content className="menu-content team-add-menu" collisionPadding={8} sideOffset={5}>
                  {BACKEND_IDS.map(id => <DropdownMenu.Item key={id} className="menu-item" onSelect={() => setDrafts(addMember(drafts, id))}>{BACKEND_LABELS[id]}</DropdownMenu.Item>)}
                </DropdownMenu.Content>
              </DropdownMenu.Portal></DropdownMenu.Root>
              {!!members.length && <button type="button" className="team-clear" onClick={() => setDrafts([])}>清空</button>}
            </div>
          </fieldset>
          <Dialog.Description className="dialog-description">成员共用项目目录。agy 和 pi 以 Full Access 运行，可直接修改文件和执行命令。</Dialog.Description>
          {catalog.isError && <p className="dialog-error">{catalog.error.message}</p>}
          {invalid && <p className="dialog-error">{invalid}</p>}
          {create.error && <p className="dialog-error" role="alert">{create.error.message}</p>}
          <div className="dialog-actions">
            <button className="button secondary" disabled={create.isPending} onClick={onClose}>取消</button>
            <button className="button primary" disabled={create.isPending || catalog.isFetching || !!invalid || members.some(m => m.error)}
              onClick={() => create.mutate()}>{create.isPending ? "正在创建" : "创建群聊"}</button>
          </div>
        </>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
