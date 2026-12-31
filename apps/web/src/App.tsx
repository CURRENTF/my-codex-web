import { TeamDialog } from "./components/TeamDialog";
import { TeamPane } from "./components/TeamPane";
import { NewSessionDialog } from "./components/NewSessionDialog";
import { sessionBackend, teamMemberName, type BackendId, type BackendOption, type ModelOption } from "@codex-web/shared-types";
import { backendCatalogKey } from "./lib/backend-catalog";
import { useAttachmentDrafts } from "./features/composer/attachment-drafts";
import { removeSessionHistory } from "./features/session/session-history-cache";
import { MachineMonitor } from "./components/MachineMonitor";
import { modelDefaultsForBackend, sessionCreationDefaults, useComposerPreferences } from "./features/composer/composer-preferences";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createStore, useStore, type StoreApi } from "zustand";
import { List, SpinnerGap, TerminalWindow, Trash, WarningCircle, WifiSlash, X } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router";
import type { Preferences, Project, SessionSummary } from "@codex-web/shared-types";
import { api, bootstrap, endpoints, isPasswordRequiredError, newClientRequestId, type SessionPayload } from "./lib/api";
import { fetchMergedSession, sessionAccessMode, useMainSessionHistory } from "./features/session/session-query";
import { COMPOSER_FOCUS_RETRY_DELAYS, shouldRestoreComposerFocus } from "./features/composer/composer-focus";
import { shouldWarnAboutParallelFullAccess } from "./features/session/parallel-write-warning";
import { resizedSideChatWidth } from "./features/session/side-chat-layout";
import { bootstrapGate } from "./lib/bootstrap-gate";
import { shouldRunFocusRescan } from "./lib/focus-rescan";
import { refreshProjectAvailability, refreshProjectAvailabilityAfterError } from "./lib/project-refresh";
import { recentSessionToAutoOpen, sessionCreationProjectId } from "./features/session/session-selection";
import { patchCachedSessionSummary, removeCachedSessionSummary, upsertCachedSessionSummary } from "./features/session/session-summary-cache";
import { AuthGate, ConnectionGate, EmptyWorkspace, WebPasswordGate } from "./components/WorkspaceGates";
import { useRealtimeSync } from "./state/useRealtimeSync";
import { useAppStore } from "./state/store";
import { ProjectDirectoryDialog } from "./components/ProjectDirectoryDialog";
import { ConfirmationDialog } from "./components/ActionDialog";
import { Toast } from "./components/Toast";
import { SessionPane } from "./components/SessionPane";
import { ProjectSettingsDialog } from "./components/ProjectSettingsDialog";
import { Sidebar } from "./components/Sidebar";
import { SidebarResizer } from "./components/SidebarResizer";

function threadIdFromPath(pathname: string): string | null { return /^\/sessions\/([^/]+)$/.exec(pathname)?.[1] ?? null; }

type MobileLayout = { sidebarOpen: boolean; pane: "main" | "side" };

// Only the shell and pane controls subscribe. Moving the drawer or switching
// tabs can reuse the same sidebar rows, conversation trees and composers.
function AppShell({ layout, children }: { layout: StoreApi<MobileLayout>; children: ReactNode }) {
  const sidebarOpen = useStore(layout, state => state.sidebarOpen);
  return <div className={`app-shell ${sidebarOpen ? "sidebar-open" : ""}`}>
    <button className="mobile-sidebar-toggle" onClick={() => layout.setState({ sidebarOpen: !sidebarOpen })} aria-label={sidebarOpen ? "关闭侧边栏" : "打开侧边栏"}>
      {sidebarOpen ? <X size={18} /> : <List size={19} />}
    </button>
    <button className="sidebar-scrim" aria-label="关闭侧边栏" onClick={() => layout.setState({ sidebarOpen: false })} />
    {children}
  </div>;
}

function ChatPanes({ layout, main, side, divider, memberName }: {
  layout: StoreApi<MobileLayout>; main: ReactNode; side: ReactNode; divider: ReactNode; memberName?: string;
}) {
  const mobilePane = useStore(layout, state => state.pane);
  return <>
    {side && <div className="compact-workspace-header">
      <div className="mobile-pane-tabs" role="group" aria-label="选择聊天面板">
        <button type="button" aria-pressed={mobilePane === "main"} aria-controls="main-session-pane" onClick={() => layout.setState({ pane: "main" })}>{memberName ? "群聊" : "主会话"}</button>
        <button type="button" aria-pressed={mobilePane === "side"} aria-controls="side-chat-pane" onClick={() => layout.setState({ pane: "side" })}>{memberName ?? "侧聊"}</button>
      </div>
    </div>}
    <div id="main-session-pane" className={`main-pane ${mobilePane === "main" ? "mobile-active" : ""}`}>{main}</div>
    {divider}
    {side && <div id="side-chat-pane" className={`side-pane ${mobilePane === "side" ? "mobile-active" : ""}`}>{side}</div>}
  </>;
}

export function App() {
  const navigate = useNavigate(); const location = useLocation(); const client = useQueryClient();
  const selectedThreadId = threadIdFromPath(location.pathname); const [search, setSearch] = useState(""); const [autoOpenSuppressed, setAutoOpenSuppressed] = useState(false);
  const [layout] = useState(() => createStore<MobileLayout>(() => ({ sidebarOpen: false, pane: "main" })));
  const setMobilePane = (pane: MobileLayout["pane"]) => layout.setState({ pane });
  const currentPath = useRef(location.pathname);
  currentPath.current = location.pathname;
  const [settingsProject, setSettingsProject] = useState<Project | null>(null);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [removingProject, setRemovingProject] = useState<Project | null>(null);
  const [projectRemovePending, setProjectRemovePending] = useState(false);
  const [projectRemoveError, setProjectRemoveError] = useState<string | null>(null);
  const [sideCloseError, setSideCloseError] = useState<string | null>(null);
  const [newSessionProjectId, setNewSessionProjectId] = useState<string | null>(null);
  const [sessionCreateError, setSessionCreateError] = useState<string | null>(null);
  const [teamProjectId, setTeamProjectId] = useState<string>();
  const [detail, setDetail] = useState<{ teamId: string; threadId: string }>();
  const [webLoginExpired, setWebLoginExpired] = useState(false);
  const lastFocusScan = useRef(0); const autoOpenSuppressedRef = useRef(false); const workspaceRef = useRef<HTMLElement>(null); const mainComposerRef = useRef<HTMLTextAreaElement>(null);
  const sessionCreationInFlight = useRef(false);
  const restoreMainComposerFocus = useRef(false); const focusOrigin = useRef<Element | null>(null); const focusTimers = useRef<number[]>([]);
  const bindMainComposer = useCallback((element: HTMLTextAreaElement | null) => { mainComposerRef.current = element; }, []);
  const scheduleMainComposerFocus = useCallback(() => {
    for (const timer of focusTimers.current) window.clearTimeout(timer);
    focusTimers.current = COMPOSER_FOCUS_RETRY_DELAYS.map((delay, index) => window.setTimeout(() => {
      if (!restoreMainComposerFocus.current) return;
      const target = mainComposerRef.current; const active = document.activeElement;
      if (target?.isConnected && shouldRestoreComposerFocus({
        hasActiveElement: !!active,
        activeIsTarget: active === target,
        activeIsOrigin: active === focusOrigin.current,
        activeIsBody: active === document.body,
        activeIsDocumentElement: active === document.documentElement,
        activeIsConnected: active?.isConnected ?? false,
      })) target.focus({ preventScroll: true });
      if (index === COMPOSER_FOCUS_RETRY_DELAYS.length - 1) { restoreMainComposerFocus.current = false; focusOrigin.current = null; }
    }, delay));
  }, []);
  const bootstrapQuery = useQuery({
    queryKey: ["bootstrap"],
    queryFn: bootstrap,
    staleTime: Infinity,
    retry: (failureCount, error) => !isPasswordRequiredError(error) && failureCount < 2,
  });
  const bootstrapData = bootstrapQuery.data; const preferences = bootstrapData?.preferences;
  const webLoginRequired = webLoginExpired || isPasswordRequiredError(bootstrapQuery.error);
  const bootstrapReady = !!bootstrapData && !webLoginRequired;
  const projectsQuery = useQuery({ queryKey: ["projects"], queryFn: endpoints.projects, enabled: bootstrapReady });
  const allSessionsQuery = useQuery({ queryKey: ["sessions", "", preferences?.sortDirection], queryFn: ({ signal }) => endpoints.sessions("", preferences?.sortDirection ?? "desc", signal), enabled: bootstrapReady && !!bootstrapData?.authReady });
  const sideChats = useAppStore((state) => state.sideChats);
  const filteredSessionsQuery = useQuery({ queryKey: ["sessions", search, preferences?.sortDirection], queryFn: ({ signal }) => endpoints.sessions(search, preferences?.sortDirection ?? "desc", signal), enabled: bootstrapReady && !!bootstrapData?.authReady && !!search.trim() });
  const projects = projectsQuery.data ?? bootstrapData?.projects ?? []; const allSessions = allSessionsQuery.data ?? []; const sessions = search.trim() ? (filteredSessionsQuery.data ?? []) : allSessions;
  const connectionState = useAppStore((state) => state.connectionState);
  const codexConnectionState = useAppStore((state) => state.codexConnectionState);
  const codexAvailable = useAppStore((state) => state.codexAvailable);
  const connectionNotice = connectionState === "disconnected" ? "正在重连 Web 服务" :
    connectionState !== "connected" ? null :
    codexConnectionState !== "connected" ? "Codex 暂不可用" :
    !codexAvailable ? "Codex 账户暂不可用" : null;
  const selected = allSessions.find((session) => session.threadId === selectedThreadId); const selectedProject = projects.find((project) => project.id === selected?.projectId) ?? null;
  const sideChat = useMemo(() => Object.values(sideChats).find((item) => item.parentThreadId === selectedThreadId), [sideChats, selectedThreadId]);
  const teamMember = selected?.members?.find(m => detail?.teamId === selectedThreadId && m.threadId === detail.threadId);
  const sideThreadId = teamMember?.threadId ?? sideChat?.threadId ?? null;
  const { notificationState, toggleTurnNotifications } = useRealtimeSync({
    bootstrapData, webLoginRequired, setWebLoginExpired, selectedThreadId, allSessions,
  });
  useEffect(() => setSideCloseError(null), [sideThreadId]);
  const mainState = useAppStore((state) => sideChat && selectedThreadId ? state.runtimes[selectedThreadId]?.state : undefined);
  const sideState = useAppStore((state) => sideThreadId ? state.runtimes[sideThreadId]?.state : undefined);
  const mainAccessMode = useMainSessionHistory(client, selectedThreadId, !!sideChat);
  const { data: sideAccessMode } = useQuery({ queryKey: ["session", sideThreadId], queryFn: ({ signal }) => fetchMergedSession(client, sideThreadId!, signal), enabled: !!sideChat, retry: false, select: sessionAccessMode });
  const parallelWriteWarning = shouldWarnAboutParallelFullAccess(
    mainState && mainAccessMode ? { state: mainState, accessMode: mainAccessMode } : null,
    sideState && sideAccessMode ? { state: sideState, accessMode: sideAccessMode } : null,
  );

  const parallelWriteEventId = parallelWriteWarning && sideChat ? sideChat.threadId : null;

  useEffect(() => {
    if (!allSessionsQuery.isSuccess) return;
    const threadId = recentSessionToAutoOpen(selectedThreadId, allSessions, projects, preferences?.lastProjectId, autoOpenSuppressedRef.current || autoOpenSuppressed);
    if (threadId) navigate(`/sessions/${threadId}`, { replace: true });
  }, [allSessions, allSessionsQuery.isSuccess, autoOpenSuppressed, navigate, preferences?.lastProjectId, projects, selectedThreadId]);
  useEffect(() => {
    const onFocus = () => {
      const now = Date.now();
      if (!shouldRunFocusRescan({ now, lastScanAt: lastFocusScan.current })) return;
      lastFocusScan.current = now;
      void Promise.allSettled(projects.map((project) => api(`/api/projects/${project.id}/rescan`, {
        method: "POST",
        body: JSON.stringify({ clientRequestId: newClientRequestId() }),
      }))).then(() => Promise.all([
        client.invalidateQueries({ queryKey: ["projects"] }),
        client.invalidateQueries({ queryKey: ["sessions"] }),
      ]));
    };
    window.addEventListener("focus", onFocus); return () => window.removeEventListener("focus", onFocus);
  }, [client, projects]);
  useLayoutEffect(() => {
    if (!sideThreadId && restoreMainComposerFocus.current) scheduleMainComposerFocus();
  }, [scheduleMainComposerFocus, sideThreadId]);
  useEffect(() => () => { for (const timer of focusTimers.current) window.clearTimeout(timer); }, []);

  const updatePreferences = useMutation({ mutationFn: (changes: Partial<Preferences>) => endpoints.preferences(changes), onSuccess: (updated) => client.setQueryData(["bootstrap"], bootstrapData ? { ...bootstrapData, preferences: updated } : bootstrapData) });
  const fullAccessNoticeSeen = selectedProject
    ? preferences?.fullAccessNoticeSeenProjects.includes(selectedProject.id) ?? false
    : true;
  const acknowledgeFullAccess = () => {
    if (!selectedProject) return;
    updatePreferences.mutate({
      fullAccessNoticeSeenProjects: [...new Set([...(preferences?.fullAccessNoticeSeenProjects ?? []), selectedProject.id])],
    });
  };
  const suppressAutoOpen = (suppressed: boolean) => { autoOpenSuppressedRef.current = suppressed; setAutoOpenSuppressed(suppressed); };
  const addProject = () => {
    setSessionCreateError(null);
    setProjectPickerOpen(true);
  };
  const addProjectAtPath = async (root: string) => {
    const project = await api<Project>("/api/projects", { method: "POST", body: JSON.stringify({ path: root.trim(), clientRequestId: newClientRequestId() }) });
    const updatedPreferences = await endpoints.preferences({ lastProjectId: project.id });
    client.setQueryData(["bootstrap"], bootstrapData ? { ...bootstrapData, preferences: updatedPreferences } : bootstrapData);
    await client.invalidateQueries({ queryKey: ["projects"] }); await client.invalidateQueries({ queryKey: ["sessions"] });
    const discovered = await api<SessionSummary[]>(`/api/sessions?projectId=${encodeURIComponent(project.id)}&sortDirection=desc&search=`);
    if (discovered[0]) navigate(`/sessions/${discovered[0].threadId}`);
    else navigate("/", { replace: true });
  };
  const requestNewSession = (projectId?: string) => {
    const target = sessionCreationProjectId(projectId, selected?.projectId, preferences?.lastProjectId, projects);
    if (!target) { addProject(); return; }
    if (sessionCreationInFlight.current) return;
    const { defaultBackend, askBackendOnNewSession } = useComposerPreferences.getState();
    setSessionCreateError(null);
    if (askBackendOnNewSession) { setNewSessionProjectId(target); return; }
    void createSession(target, defaultBackend).catch((error) => {
      setSessionCreateError(error instanceof Error ? error.message : "创建失败，请重试。");
    });
  };
  const createSession = async (projectId: string, backend: BackendId, models?: ModelOption[], sourceThreadId?: string) => {
    if (sessionCreationInFlight.current) return;
    sessionCreationInFlight.current = true;
    const startingPath = currentPath.current;
    setSessionCreateError(null);
    try {
      const target = sessionCreationProjectId(projectId, selected?.projectId, preferences?.lastProjectId, projects); if (!target) { addProject(); return; }
      // The selected backend validates its own configuration. Probing every CLI
      // here made even Codex creation wait for unrelated backend processes.
      let catalogModels = models ?? client.getQueryData<BackendOption>(backendCatalogKey(backend))?.models
        ?? bootstrapData?.backends?.find((item) => item.id === backend)?.models
        ?? (backend === "codex" ? bootstrapData?.models : []) ?? [];
      const composerPreferences = useComposerPreferences.getState();
      const { defaultModel } = modelDefaultsForBackend(composerPreferences, backend);
      if (backend !== "codex" && !models && defaultModel && !catalogModels.some((item) => item.id === defaultModel || item.model === defaultModel)) {
        catalogModels = (await api<BackendOption>(`/api/backends/${backend}`)).models;
      }
      const defaults = {
        ...(backend !== "codex" ? { model: null, reasoning: null, accessMode: "fullAccess", serviceTier: null } : {}),
        ...sessionCreationDefaults(composerPreferences, catalogModels, backend),
      };
      const result = await api<SessionPayload & { summary: SessionSummary }>(sourceThreadId ? `/api/sessions/${sourceThreadId}/backend` : `/api/projects/${target}/sessions`, { method: sourceThreadId ? "PATCH" : "POST", body: JSON.stringify({ ...defaults, backend, clientRequestId: crypto.randomUUID() }) });
      // Render the newly created session directly from the mutation response.
      client.setQueryData<SessionPayload>(["session", result.thread.id], { thread: result.thread, settings: result.settings, runtime: result.runtime, goal: result.goal });
      if (sourceThreadId) {
        const store = useAppStore.getState();
        store.setDraft(result.thread.id, store.drafts[sourceThreadId] ?? "");
        store.setDraft(sourceThreadId, "");
        const attachments = useAttachmentDrafts.getState();
        attachments.setAttachments(result.thread.id, attachments.drafts[sourceThreadId]?.attachments ?? []);
        attachments.setAttachments(sourceThreadId, []);
        removeCachedSessionSummary(client, sourceThreadId);
        client.removeQueries({ queryKey: ["session", sourceThreadId], exact: true });
        void removeSessionHistory(sourceThreadId);
      }
      upsertCachedSessionSummary(client, result.summary);
      if (!sourceThreadId || currentPath.current === startingPath) navigate(`/sessions/${result.thread.id}`, { replace: !!sourceThreadId });
    } catch (error) {
      await refreshProjectAvailabilityAfterError(error, (queryKey) => client.invalidateQueries({ queryKey }));
      throw error;
    } finally {
      sessionCreationInFlight.current = false;
    }
  };
  const reorder = async (sourceId: string, targetId: string) => {
    const ordered = [...projects]; const from = ordered.findIndex((p) => p.id === sourceId); const to = ordered.findIndex((p) => p.id === targetId); if (from < 0 || to < 0) return;
    const [moved] = ordered.splice(from, 1); if (!moved) return; ordered.splice(to, 0, moved);
    await Promise.all(ordered.map((project, index) => api(`/api/projects/${project.id}`, { method: "PATCH", body: JSON.stringify({ orderIndex: index, clientRequestId: newClientRequestId() }) }))); void client.invalidateQueries({ queryKey: ["projects"] });
  };
  const requestRemoveProject = (project: Project) => {
    setProjectRemoveError(null);
    setRemovingProject(project);
  };
  const removeProject = async () => {
    const project = removingProject;
    if (!project || projectRemovePending) return;
    setProjectRemovePending(true);
    setProjectRemoveError(null);
    const removedSelectedProject = selected?.projectId === project.id;
    if (removedSelectedProject) {
      suppressAutoOpen(true);
      await Promise.all([
        selectedThreadId ? client.cancelQueries({ queryKey: ["session", selectedThreadId] }) : Promise.resolve(),
        client.cancelQueries({ queryKey: ["sessions"] }),
      ]);
      navigate("/", { replace: true });
    }
    try {
      await api(`/api/projects/${project.id}`, { method: "DELETE", body: JSON.stringify({ clientRequestId: newClientRequestId() }) });
      for (const session of allSessions.filter((candidate) => candidate.projectId === project.id)) {
        await client.cancelQueries({ queryKey: ["session", session.threadId] });
        client.removeQueries({ queryKey: ["session", session.threadId] });
        void removeSessionHistory(session.threadId);
      }
      setRemovingProject(null);
      if (settingsProject?.id === project.id) setSettingsProject(null);
      await Promise.all([
        client.invalidateQueries({ queryKey: ["bootstrap"] }),
        client.invalidateQueries({ queryKey: ["projects"] }),
        client.invalidateQueries({ queryKey: ["sessions"] }),
      ]);
      if (removedSelectedProject && selectedThreadId) client.removeQueries({ queryKey: ["session", selectedThreadId] });
    } catch (error) {
      setProjectRemoveError(error instanceof Error ? error.message : "移除 Project 失败");
    } finally {
      setProjectRemovePending(false);
      if (removedSelectedProject) suppressAutoOpen(false);
    }
  };
  const handleArchived = async (threadId: string) => {
    suppressAutoOpen(true);
    try {
      await Promise.all([
        client.cancelQueries({ queryKey: ["session", threadId] }),
        client.cancelQueries({ queryKey: ["sessions"] }),
      ]);
      removeCachedSessionSummary(client, threadId);
      navigate("/", { replace: true });
      client.removeQueries({ queryKey: ["session", threadId] });
    } finally {
      suppressAutoOpen(false);
    }
  };
  const pinSession = async (threadId: string, pinned: boolean) => {
    const result = await api<{ ok: true; pinned: boolean }>(`/api/sessions/${threadId}/pin`, { method: "PATCH", body: JSON.stringify({ pinned, clientRequestId: newClientRequestId() }) });
    patchCachedSessionSummary(client, threadId, { pinned: result.pinned });
  };
  const archiveFromSidebar = async (threadId: string) => {
    await api(`/api/sessions/${threadId}/archive`, { method: "POST", body: JSON.stringify({ clientRequestId: newClientRequestId() }) });
    if (threadId === selectedThreadId) await handleArchived(threadId);
    else removeCachedSessionSummary(client, threadId);
  };
  const closeSide = async () => {
    if (!sideThreadId) return;
    if (teamMember) { setDetail(undefined); setMobilePane("main"); return; }
    setSideCloseError(null);
    try {
      await api(`/api/side-chats/${sideThreadId}`, { method: "DELETE", body: JSON.stringify({ clientRequestId: newClientRequestId() }) });
      restoreMainComposerFocus.current = true; focusOrigin.current = document.activeElement;
      setMobilePane("main");
      scheduleMainComposerFocus();
    } catch (error) {
      setMobilePane("side");
      setSideCloseError(error instanceof Error ? error.message : "Side Chat 仍在运行，暂时无法安全关闭");
    }
  };

  if (bootstrapQuery.isLoading) return <main className="app-loading"><SpinnerGap size={26} className="spinning" /><span>正在连接 Codex App Server</span></main>;
  if (webLoginRequired) return <WebPasswordGate onAuthenticated={async () => {
    const result = await bootstrapQuery.refetch();
    if (result.error) throw result.error;
    setWebLoginExpired(false);
    void client.invalidateQueries({ queryKey: ["sessions"] });
    void client.invalidateQueries({ queryKey: ["session"] });
  }} />;
  if (!bootstrapData) return <main className="blocking-page"><div className="blocking-panel"><div className="blocking-icon"><TerminalWindow size={28} /></div><h1>服务初始化失败</h1><p>{bootstrapQuery.error?.message}</p><button className="button primary" onClick={() => bootstrapQuery.refetch()}>重试</button></div></main>;
  const gate = bootstrapGate(bootstrapData.connection.state, bootstrapData.authReady);
  if (gate === "disconnected") return <ConnectionGate />;
  if (gate === "authRequired") return <AuthGate />;
  if (!projects.length) return <><EmptyWorkspace onAdd={addProject} /><ProjectDirectoryDialog open={projectPickerOpen} onOpenChange={setProjectPickerOpen} onAdd={addProjectAtPath} /></>;
  return <AppShell layout={layout}>
    <Sidebar models={bootstrapData.models} projects={projects} sessions={sessions} activeThreadId={selectedThreadId} preferences={preferences!} notificationState={notificationState} search={search} onSearch={setSearch} onMode={(sidebarMode) => updatePreferences.mutate({ sidebarMode })} onSort={(sortDirection) => updatePreferences.mutate({ sortDirection })} onToggleNotifications={() => void toggleTurnNotifications()} onReorder={(source, target) => void reorder(source, target)} onOpen={(id) => { navigate(`/sessions/${id}`); layout.setState({ sidebarOpen: false }); }} onNew={requestNewSession} onNewTeam={(id) => setTeamProjectId(sessionCreationProjectId(id, selected?.projectId, preferences?.lastProjectId, projects))} onAddProject={() => void addProject()} onRescan={(id) => void api(`/api/projects/${id}/rescan`, { method: "POST", body: JSON.stringify({ clientRequestId: newClientRequestId() }) }).then(() => refreshProjectAvailability((queryKey) => client.invalidateQueries({ queryKey })))} onRenameProject={setSettingsProject} onRemoveProject={requestRemoveProject} onPin={pinSession} onArchive={archiveFromSidebar} />
    <SidebarResizer />
    <main ref={workspaceRef} className="workspace">
      {(sessionCreateError || sideCloseError) && <div className="workspace-error-stack">
        {sessionCreateError && <div className="workspace-error"><WarningCircle size={15} weight="fill" /><span>{sessionCreateError}</span><button onClick={() => setSessionCreateError(null)} aria-label="关闭新建 Session 错误"><X size={14} /></button></div>}
        {sideCloseError && <div className="workspace-error"><WarningCircle size={15} weight="fill" /><span>{sideCloseError}</span><button onClick={() => setSideCloseError(null)} aria-label="关闭 Side Chat 错误"><X size={14} /></button></div>}
      </div>}
      <div className={`workspace-layout ${sideThreadId ? "with-side-chat" : ""}`} style={sideThreadId ? { "--side-width": `${preferences?.sideChatWidth ?? 42}%` } as CSSProperties : undefined}>
        <ChatPanes layout={layout} memberName={teamMember && teamMemberName(teamMember)}
          main={selected?.members && selectedProject ? <TeamPane key={selected.threadId} team={selected} project={selectedProject} selectedId={teamMember?.threadId} onOpen={threadId => {
            setDetail({ teamId: selected.threadId, threadId });
            setMobilePane("side");
          }} /> : selectedThreadId && selectedProject ? <SessionPane key={selectedThreadId} sessions={allSessions} threadId={selectedThreadId} project={selectedProject} projects={projects}
            models={sessionBackend(selectedThreadId) !== "codex" ? bootstrapData.backends?.find((backend) => backend.id === sessionBackend(selectedThreadId))?.models ?? [] : bootstrapData.models}
            linkedSideChatActive={sideState === "running" || sideState === "waitingForInput"}
            fullAccessNoticeSeen={fullAccessNoticeSeen} onAcknowledgeFullAccess={acknowledgeFullAccess}
            onComposerReady={bindMainComposer}
            onOpenThread={(id) => navigate(`/sessions/${id}`)}
            onChangeBackend={(backend) => createSession(selectedProject.id, backend, undefined, selectedThreadId)}
            onOpenSideChat={() => setMobilePane("side")} onArchived={(id) => void handleArchived(id)} />
            : <div className="no-selection"><div className="no-selection-mark" aria-hidden="true"><TerminalWindow size={28} weight="duotone" /></div><div className="no-selection-copy"><h2>{allSessionsQuery.isLoading ? "正在加载 Session" : "开始新的 Session"}</h2><p>{allSessionsQuery.isLoading ? "正在读取最近的工作。" : "当前 Project 还没有可打开的 Session。"}</p></div>{!allSessionsQuery.isLoading && <button className="button primary" onClick={() => requestNewSession()}>新建 Session</button>}</div>}
          divider={sideThreadId && selectedProject && <div className="resizable-divider" role="separator" aria-orientation="vertical" aria-label={teamMember ? "调整工作详情宽度" : "调整 Side Chat 宽度"} onPointerDown={(event) => { event.preventDefault(); const handle = event.currentTarget; handle.setPointerCapture(event.pointerId); document.body.classList.add("side-chat-resizing"); const startX = event.clientX; const startWidth = preferences?.sideChatWidth ?? 42; const workspaceWidth = workspaceRef.current?.getBoundingClientRect().width ?? window.innerWidth; const move = (moveEvent: PointerEvent) => { const next = resizedSideChatWidth(startWidth, startX - moveEvent.clientX, workspaceWidth); workspaceRef.current?.style.setProperty("--live-side-width", `${next}%`); }; const finish = (finishEvent: PointerEvent) => { document.body.classList.remove("side-chat-resizing"); if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId); const next = resizedSideChatWidth(startWidth, startX - finishEvent.clientX, workspaceWidth); workspaceRef.current?.style.removeProperty("--live-side-width"); updatePreferences.mutate({ sideChatWidth: next }); window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", finish); window.removeEventListener("pointercancel", finish); }; window.addEventListener("pointermove", move); window.addEventListener("pointerup", finish); window.addEventListener("pointercancel", finish); }} />}
          side={sideThreadId && selectedProject && <SessionPane key={sideThreadId} threadId={sideThreadId} project={selectedProject} projects={projects}
            models={sessionBackend(sideThreadId) !== "codex" ? bootstrapData.backends?.find((backend) => backend.id === sessionBackend(sideThreadId))?.models ?? [] : bootstrapData.models}
            sideChat team={teamMember ? selected : undefined} memberName={teamMember && teamMemberName(teamMember)}
            fullAccessNoticeSeen={fullAccessNoticeSeen} onAcknowledgeFullAccess={acknowledgeFullAccess}
            onOpenThread={(id) => navigate(`/sessions/${id}`)}
            onOpenSideChat={() => undefined} onCloseSideChat={() => void closeSide()} />}
        />
      </div>
      {parallelWriteEventId && <Toast key={parallelWriteEventId} onceKey={`parallel-write:${parallelWriteEventId}`}>
        <WarningCircle size={16} weight="fill" aria-hidden="true" />
        <span>主 Session 和 Side Chat 可能同时修改同一工作区</span>
      </Toast>}
      <div className="workspace-connection-notice" role="status">{connectionNotice && <><WifiSlash size={14} aria-hidden="true" />{connectionNotice}</>}</div>
    </main>{teamProjectId && <TeamDialog projects={projects} sessions={allSessions} initialProject={teamProjectId} onClose={() => setTeamProjectId(undefined)} onCreated={summary => {
      upsertCachedSessionSummary(client, summary);
      setMobilePane("main");
      setTeamProjectId(undefined);
      layout.setState({ sidebarOpen: false });
      navigate(`/sessions/${summary.threadId}`);
    }} />}{newSessionProjectId && <NewSessionDialog projectName={projects.find((project) => project.id === newSessionProjectId)?.name ?? "Project"} onClose={() => setNewSessionProjectId(null)} onCreate={async (backend, models) => { await createSession(newSessionProjectId, backend, models); }} />}<MachineMonitor /><ProjectSettingsDialog project={settingsProject} models={bootstrapData.models} onClose={() => setSettingsProject(null)} /><ProjectDirectoryDialog open={projectPickerOpen} onOpenChange={setProjectPickerOpen} onAdd={addProjectAtPath} /><ConfirmationDialog open={!!removingProject} title="移除 Project" description={removingProject ? `从侧边栏移除“${removingProject.name}”？目录和 Codex Session 不会被删除。` : ""} icon={<Trash size={18} weight="fill" />} pending={projectRemovePending} error={projectRemoveError} confirmLabel="确认移除" onOpenChange={(open) => { if (!open) { setRemovingProject(null); setProjectRemoveError(null); } }} onConfirm={() => void removeProject()} />
  </AppShell>;
}
