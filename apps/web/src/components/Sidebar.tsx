import { sessionBackend, BACKEND_LABELS } from "@codex-web/shared-types";
import { SessionCostSetting } from "./SessionCost";
import * as Popover from "@radix-ui/react-popover";
import { useComposerPreferences } from "../features/composer/composer-preferences";
import { useAppearancePreferences } from "../lib/appearance-preferences";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Alarm, Archive, ArrowClockwise, Bell, BellSlash, CaretRight, ClockCounterClockwise, DotsThree, DotsThreeCircle, Folder, FolderOpen, Gear, GitFork, MagnifyingGlass, PencilSimple, Plus, PushPin, Target, UsersThree, WarningCircle, X } from "@phosphor-icons/react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ModelOption, Preferences, Project, RuntimeState, SessionSummary } from "@codex-web/shared-types";
import { api, newClientRequestId, type SessionPayload } from "../lib/api";
import { useEventCallback } from "../lib/use-event-callback";
import { codeViewUrl } from "../features/code-view/code-view-url";
import { optimisticallyRenameSession, patchCachedSessionSummary } from "../features/session/session-summary-cache";
import { sortSidebarSessions } from "../features/session/sidebar-session-order";
import { useAppStore } from "../state/store";
import { StatusIcon, statusText } from "./StatusIcon";
import type { BrowserNotificationControlState } from "../lib/browser-notifications";
import { MachineMonitorSetting } from "./MachineMonitor";
import { SessionDefaultsSettings } from "./SessionDefaultsSettings";
import { SelfUpdateControl } from "./SelfUpdateControl";
import { AccountQuota } from "./AccountQuota";
import { ServiceRestartDialog } from "./ServiceRestartDialog";
import { TextInputDialog } from "./ActionDialog";
import type { TooltipDetailRow } from "./FastTooltips";

const PROJECT_SESSION_PAGE_SIZE = 12;

export function relativeTime(timestamp: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1_000));
  if (seconds < 60) return "刚刚";
  const minutes = Math.floor(seconds / 60); if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60); if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24); return days === 1 ? "昨天" : `${days} 天前`;
}

export const SESSION_SWIPE_ACTION_WIDTH = 132;

export function sessionSwipeIsRevealed(scrollLeft: number): boolean {
  return scrollLeft >= SESSION_SWIPE_ACTION_WIDTH / 2;
}

export function SessionStatusMenuIcon({ state, scheduledPollingEnabled = false }: { state?: RuntimeState; scheduledPollingEnabled?: boolean }) {
  return <span className="session-status-menu-icon" aria-hidden>
    {state && (scheduledPollingEnabled ? <Alarm className={`status-icon scheduled${state === "running" ? " scheduled-running" : ""}`} size={16} weight="regular" /> : <StatusIcon state={state} size={20} />)}
    <DotsThreeCircle className="session-status-more-icon" size={20} weight="regular" />
  </span>;
}

const SessionRow = memo(function SessionRow({ session, active, compact, projectName, detailProjectName, now, revealed, busy, onReveal, onOpen, onPin, onRename, onArchive }: {
  session: SessionSummary; active: boolean; compact: boolean; projectName?: string; detailProjectName?: string; now: number; revealed: boolean; busy: boolean;
  onReveal(threadId: string | null): void; onOpen(threadId: string): void; onPin(session: SessionSummary): void; onRename(session: SessionSummary): void; onArchive(session: SessionSummary): void;
}) {
  const liveState = useAppStore((state) => state.runtimes[session.threadId]?.state);
  const connectionState = useAppStore((state) => state.connectionState);
  const codexConnectionState = useAppStore((state) => state.codexConnectionState);
  const connectionUnavailable = connectionState !== "connected" || (sessionBackend(session.threadId) === "codex" && codexConnectionState !== "connected");
  const teamState = useAppStore(state => session.members && (["waitingForInput", "running", "failed", "justFinished"] as const)
    .find(status => session.members!.some(m => state.runtimes[m.threadId]?.state === status)));
  const runtimeState = teamState ?? liveState ?? session.runtimeState;
  const displayedState = connectionUnavailable ? undefined : runtimeState;
  const statusLabel = displayedState ? statusText(displayedState) : undefined;
  const statusDetails = [statusLabel, session.scheduledPollingEnabled && "定时轮询已启用", "更多操作"].filter(Boolean);
  const track = useRef<HTMLDivElement>(null);
  const programmaticTarget = useRef<number | null>(null);
  const suppressClick = useRef(false);
  const archiveDisabled = busy || connectionUnavailable || runtimeState === "running" || runtimeState === "waitingForInput" || runtimeState === "disconnected";
  useEffect(() => {
    const element = track.current;
    if (!element) return;
    const target = revealed ? SESSION_SWIPE_ACTION_WIDTH : 0;
    if (Math.abs(element.scrollLeft - target) > 1) {
      programmaticTarget.current = target;
      element.scrollTo({ left: target, behavior: "smooth" });
    }
  }, [revealed]);
  const settleScroll = () => {
    const scrollLeft = track.current?.scrollLeft ?? 0;
    suppressClick.current = false;
    if (programmaticTarget.current !== null && Math.abs(scrollLeft - programmaticTarget.current) <= 2) {
      programmaticTarget.current = null;
      return;
    }
    programmaticTarget.current = null;
    const isRevealed = sessionSwipeIsRevealed(scrollLeft);
    onReveal(isRevealed ? session.threadId : null);
  };
  const open = () => {
    if (suppressClick.current) return;
    if (revealed) { onReveal(null); return; }
    onOpen(session.threadId);
  };
  const forkDescription = session.parentThreadId ? `从「${session.forkSourceTitle ?? "父 Session"}」${session.forkTurnNumber ? `第 ${session.forkTurnNumber} 轮` : ""}分叉` : undefined;
  const forkLink = forkDescription && <button className="fork-source-link" aria-label={forkDescription} data-tooltip={compact ? forkDescription : undefined} onClick={() => { if (suppressClick.current) return; if (revealed) onReveal(null); else onOpen(session.parentThreadId!); }}><GitFork size={compact ? 13 : 11} />{!compact && <span>{forkDescription}</span>}</button>;
  const flags = [session.pinned && "已置顶", session.hasGoal && "Goal", session.scheduledPollingEnabled && "定时轮询"].filter(Boolean).join("、");
  const details: TooltipDetailRow[] = [
    ...(statusLabel ? [{ label: "状态", value: statusLabel }] : []),
    { label: "项目", value: detailProjectName ?? "Other" },
    { label: "后端", value: session.members?.map(m => BACKEND_LABELS[m.backend]).join("、") ?? BACKEND_LABELS[sessionBackend(session.threadId)] },
    { label: "更新", value: relativeTime(session.updatedAt, now), detail: new Date(session.updatedAt).toLocaleString() },
    ...(flags ? [{ label: "标记", value: flags }] : []),
    ...(forkDescription ? [{ label: "来源", value: forkDescription }] : []),
  ];
  return <div className={`session-row-shell ${compact ? "compact" : ""} ${active ? "active" : ""} ${revealed ? "actions-revealed" : ""}`} data-thread-id={session.threadId} data-updated-at={session.updatedAt} data-pinned={session.pinned}>
    <div ref={track} className="session-swipe-track" onScroll={() => { suppressClick.current = true; }} onScrollEnd={settleScroll} onTouchStart={() => { programmaticTarget.current = null; if (!revealed) onReveal(null); }}>
      <div className="session-row-content">
        <div className="session-row-line">
          <button className="session-row" aria-current={active ? "page" : undefined} data-tooltip={compact ? session.title : undefined} data-tooltip-details={compact ? JSON.stringify(details) : undefined} onClick={open}>
            {session.members && <UsersThree size={16} className="team-row-icon" />}<span className="session-copy"><span className="session-title">{session.title}</span>{!compact && <span className="session-meta">{sessionBackend(session.threadId) !== "codex" && <>{BACKEND_LABELS[sessionBackend(session.threadId)]}<span aria-hidden>·</span></>}{projectName && <>{projectName}<span aria-hidden>·</span></>}{relativeTime(session.updatedAt, now)}</span>}</span>
            <span className="session-signals">{session.pinned && <PushPin className="session-pinned-icon" size={13} weight="fill" aria-label="已置顶" />}{session.hasGoal && <Target size={13} weight="bold" />}{!compact && session.parentThreadId && <GitFork size={13} weight="bold" />}</span>
          </button>
          {compact && forkLink}
          <DropdownMenu.Root><DropdownMenu.Trigger asChild><button type="button" className={`session-status-menu ${displayedState ?? "no-status"}`} aria-label={`${session.title}：${statusDetails.join("，")}`} data-tooltip={statusDetails.join(" · ")}><SessionStatusMenuIcon state={displayedState} scheduledPollingEnabled={session.scheduledPollingEnabled} /></button></DropdownMenu.Trigger><DropdownMenu.Portal><DropdownMenu.Content className="menu-content" sideOffset={4} align="end">
            <DropdownMenu.Item className="menu-item" disabled={busy} onSelect={() => onPin(session)}><PushPin size={14} weight={session.pinned ? "fill" : "regular"} />{session.pinned ? "取消置顶" : "置顶"}</DropdownMenu.Item>
            <DropdownMenu.Item className="menu-item" disabled={busy || connectionUnavailable || runtimeState === "disconnected"} onSelect={() => onRename(session)}><PencilSimple size={14} />重命名</DropdownMenu.Item>
            <DropdownMenu.Separator className="menu-separator" />
            <DropdownMenu.Item className="menu-item danger-item" disabled={archiveDisabled} onSelect={() => onArchive(session)}><Archive size={14} />归档</DropdownMenu.Item>
          </DropdownMenu.Content></DropdownMenu.Portal></DropdownMenu.Root>
        </div>
        {!compact && forkLink}
      </div>
      <div className="session-swipe-actions" aria-hidden={!revealed}>
        <button type="button" className="session-swipe-action pin" tabIndex={revealed ? 0 : -1} disabled={busy} aria-label={session.pinned ? `取消置顶 ${session.title}` : `置顶 ${session.title}`} onClick={() => onPin(session)}><PushPin size={17} weight={session.pinned ? "fill" : "bold"} /><span>{session.pinned ? "取消置顶" : "置顶"}</span></button>
        <button type="button" className="session-swipe-action archive" tabIndex={revealed ? 0 : -1} disabled={archiveDisabled} aria-label={`归档 ${session.title}`} onClick={() => onArchive(session)}><Archive size={17} /><span>归档</span></button>
      </div>
    </div>
  </div>;
});

export interface SidebarProps {
  models?: ModelOption[];
  projects: Project[]; sessions: SessionSummary[]; activeThreadId: string | null; preferences: Preferences; notificationState: BrowserNotificationControlState;
  search: string; onSearch(value: string): void; onMode(mode: Preferences["sidebarMode"]): void;
  onSort(direction: Preferences["sortDirection"]): void; onToggleNotifications(): void; onReorder(projectId: string, targetProjectId: string): void;
  onOpen(threadId: string): void; onNew(projectId?: string): void; onNewTeam(projectId?: string): void; onAddProject(): void;
  onRescan(projectId: string): void; onRenameProject(project: Project): void; onRemoveProject(project: Project): void;
  onPin(threadId: string, pinned: boolean): Promise<void>; onArchive(threadId: string): Promise<void>;
}

export function Sidebar(props: SidebarProps) {
  const queryClient = useQueryClient();
  const runtimes = useAppStore((state) => state.runtimes);
  const sessions = useMemo(() => sortSidebarSessions(props.sessions, runtimes, props.preferences.sortDirection), [props.sessions, runtimes, props.preferences.sortDirection]);
  const [renameTarget, setRenameTarget] = useState<SessionSummary | null>(null);
  const [renameName, setRenameName] = useState("");
  const rename = useMutation({
    mutationFn: ({ threadId, name }: { threadId: string; name: string }) => api<{ name: string }>(`/api/sessions/${threadId}/name`, { method: "PATCH", body: JSON.stringify({ name, clientRequestId: newClientRequestId() }) }),
    onMutate: async ({ threadId, name }) => ({ rollback: await optimisticallyRenameSession(queryClient, threadId, name) }),
    onError: (_error, _variables, context) => { context?.rollback(); },
    onSuccess: (result, { threadId }) => {
      queryClient.setQueryData<SessionPayload>(["session", threadId], (current) => current ? { ...current, thread: { ...current.thread, name: result.name } } : current);
      patchCachedSessionSummary(queryClient, threadId, { title: result.name, updatedAt: Date.now() });
      setRenameTarget(null);
    },
  });
  const [restartOpen, setRestartOpen] = useState(false);
  const liquidGlass = useAppearancePreferences((state) => state.liquidGlass);
  const setLiquidGlass = useAppearancePreferences((state) => state.setLiquidGlass);
  const compactSessions = useAppearancePreferences((state) => state.compactSessions);
  const setCompactSessions = useAppearancePreferences((state) => state.setCompactSessions);
  const longTextConfirmation = useComposerPreferences((state) => state.longTextConfirmation);
  const setLongTextConfirmation = useComposerPreferences((state) => state.setLongTextConfirmation);
  const showUserMessageRail = useComposerPreferences((state) => state.showUserMessageRail);
  const setShowUserMessageRail = useComposerPreferences((state) => state.setShowUserMessageRail);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [dragOverProjectId, setDragOverProjectId] = useState<string | null>(null);
  const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({});
  const [revealedThreadId, setRevealedThreadId] = useState<string | null>(null);
  const [busyThreadId, setBusyThreadId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => { setRevealedThreadId(null); }, [props.preferences.sidebarMode, props.search]);
  const runSessionAction = async (session: SessionSummary, action: "pin" | "archive") => {
    if (busyThreadId) return;
    setBusyThreadId(session.threadId);
    setActionError("");
    try {
      if (action === "pin") await props.onPin(session.threadId, !session.pinned);
      else await props.onArchive(session.threadId);
      setRevealedThreadId(null);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : `${action === "pin" ? "置顶" : "归档"}失败，请重试。`);
    } finally {
      setBusyThreadId(null);
    }
  };
  const openSession = useEventCallback(props.onOpen);
  const pinSession = useEventCallback((session: SessionSummary) => void runSessionAction(session, "pin"));
  const archiveSession = useEventCallback((session: SessionSummary) => void runSessionAction(session, "archive"));
  const renameSession = useEventCallback((session: SessionSummary) => {
    rename.reset();
    setRevealedThreadId(null);
    setRenameName(session.title);
    setRenameTarget(session);
  });
  const sessionRow = (session: SessionSummary, projectName?: string) => <SessionRow key={session.threadId} session={session} active={session.threadId === props.activeThreadId} compact={compactSessions} projectName={projectName} detailProjectName={projectNames[session.projectId] ?? "Other"} now={now} revealed={revealedThreadId === session.threadId} busy={busyThreadId === session.threadId || (rename.isPending && rename.variables?.threadId === session.threadId)}
    onReveal={setRevealedThreadId} onOpen={openSession} onPin={pinSession} onRename={renameSession} onArchive={archiveSession} />;
  const projectNames = useMemo(() => Object.fromEntries(props.projects.map((p) => [p.id, p.name])), [props.projects]);
  const notificationLabel = props.notificationState === "enabled" ? "关闭 Session 完成通知"
    : props.notificationState === "blocked" ? "浏览器已禁止此站点发送通知，请在网站设置中允许"
      : props.notificationState === "unsupported" ? "当前浏览器不支持系统通知" : "开启 Session 完成通知";
  return <aside className="sidebar">
    <div className="sidebar-top">
      <button className="new-session-button" aria-label="新建 Session" onClick={() => props.onNew()}><Plus size={17} weight="bold" />新建</button>
      <button className="icon-button team-create" aria-label="新建群聊" data-tooltip="新建群聊" onClick={() => props.onNewTeam()}><UsersThree size={20} /></button>
      <AccountQuota activeThreadId={props.activeThreadId} />
      <Popover.Root><Popover.Trigger asChild><button className="icon-button" aria-label="设置" data-tooltip="设置"><Gear size={19} /></button></Popover.Trigger>
        <Popover.Portal><Popover.Content className="app-settings menu-content" sideOffset={8} align="start" collisionPadding={12} aria-label="设置">
          <h2 className="app-settings-title">设置</h2>
          <button className="app-settings-row" role="switch" aria-checked={liquidGlass} aria-label="液态玻璃" onClick={() => setLiquidGlass(!liquidGlass)}>
            <span><strong>液态玻璃</strong><small>通透的面板与柔和高光，随系统切换深浅色。</small></span>
            <span className={`settings-toggle ${liquidGlass ? "enabled" : ""}`} aria-hidden="true"><span /></span>
          </button>
          <button className="app-settings-row" role="switch" aria-checked={compactSessions} aria-label="Compact 模式" onClick={() => setCompactSessions(!compactSessions)}>
            <span><strong>Compact 模式</strong><small>单行紧凑显示侧边栏 Session，悬停查看详情。</small></span>
            <span className={`settings-toggle ${compactSessions ? "enabled" : ""}`} aria-hidden="true"><span /></span>
          </button>
          <div className="menu-separator" />
          <SelfUpdateControl settingsRow />
          <button className="app-settings-row" onClick={() => setRestartOpen(true)} aria-label="重启 my-codex-web">
            <ArrowClockwise size={17} /><span><strong>重启 my-codex-web</strong><small>重启 Web 服务</small></span>
          </button>
          <SessionDefaultsSettings models={props.models ?? []} />
          <MachineMonitorSetting />
          <SessionCostSetting />
          <button className="app-settings-row" role="switch" aria-checked={props.notificationState === "enabled"} aria-label="完成通知" data-tooltip={notificationLabel} disabled={props.notificationState === "blocked" || props.notificationState === "unsupported"} onClick={props.onToggleNotifications}>
            {props.notificationState === "blocked" || props.notificationState === "unsupported" ? <BellSlash size={18} /> : <Bell size={18} />}
            <span><strong>完成通知</strong><small>{props.notificationState === "blocked" || props.notificationState === "unsupported" ? notificationLabel : "Session 完成时发送系统通知"}</small></span>
            <span className={`settings-toggle ${props.notificationState === "enabled" ? "enabled" : ""}`} aria-hidden="true"><span /></span>
          </button>
          <div className="menu-separator" />
          <button className="app-settings-row" role="switch" aria-checked={showUserMessageRail} aria-label="显示消息进度栏" onClick={() => setShowUserMessageRail(!showUserMessageRail)}>
            <span><strong>显示消息进度栏</strong><small>在对话左侧快速定位我的消息。</small></span>
            <span className={`settings-toggle ${showUserMessageRail ? "enabled" : ""}`} aria-hidden="true"><span /></span>
          </button>
          <button className="app-settings-row" role="switch" aria-checked={longTextConfirmation} aria-label="长文本双回车发送" onClick={() => setLongTextConfirmation(!longTextConfirmation)}>
            <span><strong>长文本双回车发送</strong><small>超过 50 字 / 词时，按两次 Enter 或点击发送。中文按字，英文按词。</small></span>
            <span className={`settings-toggle ${longTextConfirmation ? "enabled" : ""}`} aria-hidden="true"><span /></span>
          </button>
        </Popover.Content></Popover.Portal>
      </Popover.Root>
      <button className="icon-button" aria-label="添加 Project" onClick={props.onAddProject}><FolderOpen size={18} /></button>
    </div>
    <label className="search-field"><MagnifyingGlass size={15} /><input value={props.search} onChange={(event) => props.onSearch(event.target.value)} placeholder="搜索 Session" aria-label="搜索 Session" />{props.search && <button onClick={() => props.onSearch("")} aria-label="清除搜索"><X size={13} /></button>}</label>
    <div className="sidebar-switch" role="tablist" data-mode={props.preferences.sidebarMode}>
      <button role="tab" aria-selected={props.preferences.sidebarMode === "recent"} className={props.preferences.sidebarMode === "recent" ? "active" : ""} onClick={() => props.onMode("recent")}><ClockCounterClockwise size={15} />最近</button>
      <button role="tab" aria-selected={props.preferences.sidebarMode === "projects"} className={props.preferences.sidebarMode === "projects" ? "active" : ""} onClick={() => props.onMode("projects")}><Folder size={15} />项目</button>
    </div>
    {actionError && <div className="sidebar-action-error" role="alert"><WarningCircle size={14} weight="fill" /><span>{actionError}</span><button type="button" onClick={() => setActionError("")} aria-label="关闭操作错误"><X size={13} /></button></div>}
    <div className="sidebar-list">
      {props.preferences.sidebarMode === "recent" ? <>
        <div className="list-caption"><span>最近</span><button className="sort-button" onClick={() => props.onSort(props.preferences.sortDirection === "desc" ? "asc" : "desc")}>更新时间 {props.preferences.sortDirection === "desc" ? "↓" : "↑"}</button></div>
        {sessions.map((session) => sessionRow(session, projectNames[session.projectId] ?? "Other"))}
      </> : <>
        <div className="list-caption"><span>项目</span><button className="caption-action" aria-label="添加 Project" onClick={props.onAddProject}><Plus size={14} /></button></div>
        {props.projects.map((project) => {
          const isExpanded = expanded[project.id] ?? true;
          const projectSessions = sessions.filter((session) => session.projectId === project.id);
          const visibleCount = visibleCounts[project.id] ?? PROJECT_SESSION_PAGE_SIZE;
          const visible = projectSessions.slice(0, visibleCount);
          const nextPageSize = Math.min(PROJECT_SESSION_PAGE_SIZE, projectSessions.length - visible.length);
          return <section className={`project-group ${dragOverProjectId === project.id ? "drag-over" : ""}`} key={project.id} draggable onDragStart={(event) => event.dataTransfer.setData("text/project-id", project.id)} onDragEnd={() => setDragOverProjectId(null)} onDragOver={(event) => { event.preventDefault(); if (dragOverProjectId !== project.id) setDragOverProjectId(project.id); }} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null) && dragOverProjectId === project.id) setDragOverProjectId(null); }} onDrop={(event) => { event.preventDefault(); setDragOverProjectId(null); const source = event.dataTransfer.getData("text/project-id"); if (source && source !== project.id) props.onReorder(source, project.id); }}>
            <div className="project-row">
              <button aria-expanded={isExpanded} className={`project-toggle ${project.available ? "" : "unavailable"}`} onClick={() => setExpanded((state) => ({ ...state, [project.id]: !isExpanded }))}><CaretRight size={14} /><span>{project.name}</span>{!project.available && <small>目录不可用</small>}</button>
              <button className="project-add" disabled={!project.available} onClick={() => props.onNew(project.id)} aria-label={`在 ${project.name} 新建 Session`}><Plus size={15} /></button>
              <DropdownMenu.Root><DropdownMenu.Trigger asChild><button className="project-more" aria-label={`${project.name} 更多操作`}><DotsThree size={16} weight="bold" /></button></DropdownMenu.Trigger><DropdownMenu.Portal><DropdownMenu.Content className="menu-content" sideOffset={5} align="end">
                <DropdownMenu.Item className="menu-item" disabled={!project.available} onSelect={() => props.onNew(project.id)}>新建 Session</DropdownMenu.Item>
                <DropdownMenu.Item className="menu-item" disabled={!project.available} onSelect={() => props.onNewTeam(project.id)}>新建群聊</DropdownMenu.Item>
                <DropdownMenu.Item className="menu-item" onSelect={() => props.onRescan(project.id)}>重新扫描</DropdownMenu.Item>
                <DropdownMenu.Item asChild disabled={!project.available}><a className="menu-item" href={codeViewUrl(project.canonicalPath)} target="_blank" rel="noreferrer" data-tooltip="在 Code View 中打开">code</a></DropdownMenu.Item>
                <DropdownMenu.Item className="menu-item" onSelect={() => props.onRenameProject(project)}>修改显示名称</DropdownMenu.Item>
                <DropdownMenu.Separator className="menu-separator" />
                <DropdownMenu.Item className="menu-item danger-item" onSelect={() => props.onRemoveProject(project)}>从侧边栏移除</DropdownMenu.Item>
              </DropdownMenu.Content></DropdownMenu.Portal></DropdownMenu.Root>
            </div>
            {isExpanded && <div className="project-sessions">{visible.map((session) => sessionRow(session))}
              {nextPageSize > 0 && <button className="show-more" onClick={() => setVisibleCounts((state) => ({ ...state, [project.id]: (state[project.id] ?? PROJECT_SESSION_PAGE_SIZE) + PROJECT_SESSION_PAGE_SIZE }))}>再展开 {nextPageSize} 个</button>}
            </div>}
          </section>;
        })}
      </>}
      {!props.sessions.length && <div className="sidebar-empty"><Folder size={24} /><p>{props.projects.length ? "没有找到 Session" : "添加一个本地文件夹开始"}</p></div>}
    </div>
    <ServiceRestartDialog open={restartOpen} onOpenChange={setRestartOpen} />
    <TextInputDialog open={renameTarget !== null} title="重命名 Session" description="设置一个便于在侧边栏识别的名称。" icon={<PencilSimple size={18} weight="fill" />} label="Session 名称" value={renameName} maxLength={200} pending={rename.isPending} error={rename.isError ? rename.error.message : null} submitLabel="保存名称" onValueChange={setRenameName} onOpenChange={(open) => { if (!open) { setRenameTarget(null); rename.reset(); } }} onSubmit={() => { if (renameTarget) rename.mutate({ threadId: renameTarget.threadId, name: renameName.trim() }); }} />
  </aside>;
}
