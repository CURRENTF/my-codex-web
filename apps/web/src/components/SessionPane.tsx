import { sessionBackend, backendCapabilities, BACKEND_IDS, BACKEND_LABELS, type BackendId } from "@codex-web/shared-types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowClockwise, DotsThree, GitFork, PencilSimple, ShieldWarning, SidebarSimple, SpinnerGap, Target, TerminalWindow, WarningCircle, X } from "@phosphor-icons/react";
import * as Dialog from "@radix-ui/react-dialog";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AccessMode, ModelOption, Project, RuntimeState, SessionSummary } from "@codex-web/shared-types";
import { api, ApiError, endpoints, newClientRequestId, type SessionPayload } from "../lib/api";
import { codeViewUrl } from "../features/code-view/code-view-url";
import { questionForTurn } from "../features/session/fork-boundary";
import { shouldShowFullAccessNotice } from "../features/session/full-access-notice";
import { refreshProjectAvailabilityAfterError } from "../lib/project-refresh";
import { canBranchSession } from "../features/session/session-selection";
import { optimisticallyRenameSession, patchCachedSessionSummary, removeCachedSessionSummary, upsertCachedSessionSummary } from "../features/session/session-summary-cache";
import { fetchMergedSession, teamHistoryQuery } from "../features/session/session-query";
import { useAppStore, type OptimisticUserMessage } from "../state/store";
import { useAttachmentDrafts } from "../features/composer/attachment-drafts";
import { canReconcileOptimisticUserMessages, confirmedClientUserMessageIds, formatElapsedTime } from "../features/session/timeline-presentation";
import { Composer } from "./Composer";
import { AsyncQuestionDock } from "./AsyncQuestionDock";
import { TextInputDialog } from "./ActionDialog";
import { ContextUsageIndicator } from "./ContextUsageIndicator";
import { SessionCost } from "./SessionCost";
import { GoalBar } from "./GoalBar";
import { HistoryCacheToast, HistorySyncStatus } from "./HistorySyncStatus";
import { PendingBanner } from "./PendingBanner";
import { StatusIcon, statusText } from "./StatusIcon";
import { SubagentStatus } from "./SubagentStatus";
import { ForkTreeButton } from "./ForkTreeButton";
import { SideChatExport } from "./SideChatExport";
import { teamDetailTurns } from "../features/session/team-detail";
import { memberTone, TeamMemberMark } from "./TeamMemberMark";
import { Timeline } from "./Timeline";

type ForkRequest = {
  parentThreadId: string;
  turnId: string | null;
  position: "before" | "after";
  prefill?: string;
  inheritGoal: boolean;
  clientRequestId: string;
};

type PendingFork = Omit<ForkRequest, "inheritGoal"> & {
  settle(completed: boolean): void;
};

function TurnTimer({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  const elapsedMs = now - startedAt * 1_000;
  useEffect(() => {
    // Wake at the next visible unit boundary without re-rendering the conversation.
    const unit = elapsedMs < 3_600_000 ? 1_000 : 60_000;
    const timer = window.setTimeout(() => setNow(Date.now()), unit - elapsedMs % unit);
    return () => window.clearTimeout(timer);
  }, [elapsedMs]);
  return <span className="header-elapsed">{formatElapsedTime(elapsedMs)}</span>;
}

export function SessionPane({ threadId, project, projects, models, sessions = [], sideChat = false, team, memberName, linkedSideChatActive = false, fullAccessNoticeSeen = true, onAcknowledgeFullAccess, onComposerReady, onOpenThread, onChangeBackend, onOpenSideChat, onCloseSideChat, onArchived }: {
  threadId: string; project: Project; projects: Project[]; models: ModelOption[]; sessions?: SessionSummary[]; sideChat?: boolean; team?: SessionSummary; memberName?: string;
  linkedSideChatActive?: boolean; fullAccessNoticeSeen?: boolean; onAcknowledgeFullAccess?(): void;
  onComposerReady?(element: HTMLTextAreaElement | null): void;
  onChangeBackend?(backend: BackendId): Promise<void>;
  onOpenThread(threadId: string): void; onOpenSideChat(threadId: string): void; onCloseSideChat?(): void; onArchived?(threadId: string): void;
}) {
  const retryRef = useRef<((message: OptimisticUserMessage) => void) | null>(null);
  const pendingSubmission = useAppStore((state) => !!state.pendingSubmissions[threadId]);
  const composerTextarea = useRef<HTMLTextAreaElement | null>(null);
  const bindComposerTextarea = useCallback((element: HTMLTextAreaElement | null) => { composerTextarea.current = element; onComposerReady?.(element); }, [onComposerReady]);
  const queryClient = useQueryClient(); const restorePrefill = useAppStore((state) => state.restorePrefill);
  const reconcileOptimisticUserMessages = useAppStore((state) => state.reconcileOptimisticUserMessages);
  const removeQueuedSubmission = useAppStore((state) => state.removeQueuedSubmission);
  const query = useQuery({ queryKey: ["session", threadId], queryFn: ({ signal }) => fetchMergedSession(queryClient, threadId, signal), refetchOnWindowFocus: true, retry: sideChat ? false : 2 });
  const liveRuntime = useAppStore((state) => state.runtimes[threadId]); const connectionState = useAppStore((state) => state.connectionState); const payload = query.data;
  const backend = sessionBackend(threadId);
  const { codexFeatures, fork: supportsFork, sideChat: supportsSideChat } = backendCapabilities(backend);
  const codexConnectionState = useAppStore((state) => state.codexConnectionState);
  const codexAvailable = useAppStore((state) => state.codexAvailable);
  const connectionUnavailable = connectionState !== "connected" || (codexFeatures && codexConnectionState !== "connected");
  const runtime = liveRuntime ?? payload?.runtime;
  const state: RuntimeState = connectionUnavailable ? "disconnected" : runtime?.state ?? "idle";
  const composerState = codexFeatures && !codexAvailable ? "disconnected" : state;
  const teamDetail = !!team;
  const teamHistory = useQuery(teamHistoryQuery(team?.threadId));
  const members = team?.members;
  const memberIndex = members?.findIndex(m => m.threadId === threadId) ?? -1;
  const forkTurnId = members?.[memberIndex]?.forkTurnId;
  const sideTitle = teamDetail ? (memberName && memberName !== BACKEND_LABELS[backend] ? `${memberName} · 工作详情` : "工作详情") : "Side Chat";
  const title = sideChat ? sideTitle : payload?.thread.name || payload?.thread.preview || "Session";
  const closeLabel = teamDetail ? "收起工作详情" : "关闭 Side Chat";
  const [errorTarget, setErrorTarget] = useState<HTMLDivElement | null>(null);
  const [pendingFork, setPendingFork] = useState<PendingFork | null>(null);
  const [inheritGoal, setInheritGoal] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameName, setRenameName] = useState("");
  const [composerAccessMode, setComposerAccessMode] = useState<AccessMode | null>(null);
  const uploading = useAttachmentDrafts((state) => !!state.drafts[threadId]?.pending.length);
  const changeBackend = useMutation({ mutationFn: async (next: BackendId) => { await onChangeBackend?.(next); } });
  const pendingForkRef = useRef<PendingFork | null>(null);
  const mountedForThread = useRef(true);
  useEffect(() => { pendingForkRef.current = pendingFork; }, [pendingFork]);
  useEffect(() => {
    mountedForThread.current = true;
    return () => { mountedForThread.current = false; pendingForkRef.current?.settle(false); };
  }, [threadId]);
  useEffect(() => setComposerAccessMode(null), [threadId]);
  useEffect(() => {
    if (sideChat) return;
    void api(`/api/sessions/${threadId}/viewed`, { method: "POST", body: JSON.stringify({ clientRequestId: newClientRequestId() }) })
      .catch(() => undefined);
  }, [queryClient, sideChat, threadId]);
  const fork = useMutation({ mutationFn: async ({ parentThreadId, turnId, position, prefill, inheritGoal: shouldInheritGoal, clientRequestId }: ForkRequest) => {
    const empty = position === "before" && turnId === null;
    const created = await api<{ thread: { id: string }; summary: SessionSummary }>(`/api/sessions/${parentThreadId}/forks`, { method: "POST", body: JSON.stringify({ lastTurnId: turnId, empty, prefill, inheritGoal: shouldInheritGoal, clientRequestId }) });
    if (prefill) restorePrefill(created.thread.id, prefill);
    return created;
  }, onError: (error) => {
    void refreshProjectAvailabilityAfterError(error, (queryKey) => queryClient.invalidateQueries({ queryKey }));
  } });
  const finishFork = (result: { thread: { id: string }; summary: SessionSummary }, request: Pick<ForkRequest, "parentThreadId" | "clientRequestId">) => {
    removeQueuedSubmission(request.parentThreadId, request.clientRequestId);
    upsertCachedSessionSummary(queryClient, result.summary);
    if (!mountedForThread.current) return;
    setPendingFork(null); setInheritGoal(false); onOpenThread(result.thread.id);
  };
  const requestFork = (turnId: string | null, position: "before" | "after", sourceTurnId = turnId ?? "", clientRequestId = newClientRequestId()): Promise<boolean> => {
    const empty = position === "before" && turnId === null;
    const request = {
      parentThreadId: threadId,
      turnId,
      position,
      ...(empty ? { prefill: questionForTurn(payload?.thread.turns ?? [], sourceTurnId) } : {}),
      clientRequestId,
    };
    if (payload?.goal) {
      fork.reset();
      setInheritGoal(false);
      return new Promise((settle) => setPendingFork({ ...request, settle }));
    }
    return fork.mutateAsync({ ...request, inheritGoal: false }).then((result) => { finishFork(result, request); return true; }, () => false);
  };
  const side = useMutation({ mutationFn: ({ parentThreadId, anchorTurnId, clientRequestId }: { parentThreadId: string; anchorTurnId: string | null; clientRequestId: string }) => api<{ threadId: string }>(`/api/sessions/${parentThreadId}/side-chat`, { method: "POST", body: JSON.stringify({ anchorTurnId, clientRequestId }) }), onSuccess: (result) => onOpenSideChat(result.threadId), onError: (error) => {
    void refreshProjectAvailabilityAfterError(error, (queryKey) => queryClient.invalidateQueries({ queryKey }));
  } });
  const requestSideChat = (anchorTurnId: string | null, clientRequestId = newClientRequestId()): Promise<boolean> => side.mutateAsync({ parentThreadId: threadId, anchorTurnId, clientRequestId }).then(() => true, () => false);
  const rename = useMutation({ mutationFn: async (name: string) => api<{ name: string }>(`/api/sessions/${threadId}/name`, { method: "PATCH", body: JSON.stringify({ name, clientRequestId: newClientRequestId() }) }), onMutate: async (name) => {
    const rollback = await optimisticallyRenameSession(queryClient, threadId, name);
    setRenameOpen(false);
    return { rollback };
  }, onError: (_error, _name, context) => {
    context?.rollback();
    if (mountedForThread.current) setRenameOpen(true);
  }, onSuccess: (result) => {
    setRenameOpen(false);
    queryClient.setQueryData<SessionPayload>(["session", threadId], (current) => current ? { ...current, thread: { ...current.thread, name: result.name } } : current);
    patchCachedSessionSummary(queryClient, threadId, { title: result.name, updatedAt: Date.now() });
  } });
  const move = useMutation({ mutationFn: (projectId: string) => api(`/api/sessions/${threadId}/project`, { method: "PATCH", body: JSON.stringify({ projectId, clientRequestId: newClientRequestId() }) }), onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ["sessions"] }); } });
  const archive = useMutation({ mutationFn: () => api(`/api/sessions/${threadId}/archive`, { method: "POST", body: JSON.stringify({ clientRequestId: newClientRequestId() }) }), onSuccess: () => { if (onArchived) onArchived(threadId); else removeCachedSessionSummary(queryClient, threadId); } });
  const turns = useMemo(() => payload?.thread.turns ?? [], [payload?.thread.turns]);
  const displayTurns = useMemo(() => teamDetail ? teamDetailTurns(turns, threadId, teamHistory.data ?? [], forkTurnId, members) : turns,
    [turns, threadId, teamDetail, teamHistory.data, forkTurnId, members]);
  const canReconcileOptimistic = canReconcileOptimisticUserMessages(turns);
  useEffect(() => {
    if (!canReconcileOptimistic) return;
    reconcileOptimisticUserMessages(threadId, confirmedClientUserMessageIds(turns));
  }, [canReconcileOptimistic, reconcileOptimisticUserMessages, threadId, turns]);
  const latestCompletedTurnId = turns.findLast((turn) => turn.status === "completed")?.id ?? null;
  const latestTurn = turns.at(-1);
  const hasActiveTurn = state === "running" || state === "waitingForInput";
  const activeStartedAt = hasActiveTurn ? turns.findLast((turn) =>
    turn.status === "inProgress" && (!runtime?.activeTurnId || turn.id === runtime.activeTurnId))?.startedAt : null;
  const retryBlocked = pendingSubmission || runtime?.uncertainTurnStart || composerState === "disconnected" || !project.available || changeBackend.isPending;
  const sessionDisconnected = state === "disconnected";
  const branchActionsAvailable = canBranchSession(project.available, composerState);
  if (query.isPending) return <div className="pane-loading">
    <HistorySyncStatus query={query} />
    <div className="timeline-skeleton" aria-hidden="true"><i /><i /><i /></div>
    {sideChat && onCloseSideChat && <button className="button secondary" onClick={onCloseSideChat}>{closeLabel}</button>}
  </div>;
  const historyError = query.error ?? (query.fetchStatus === "idle" ? query.failureReason : null);
  if (!payload || (historyError instanceof ApiError && [401, 403, 404].includes(historyError.status))) return <div className="pane-error"><TerminalWindow size={28} /><h2>{teamDetail ? "无法加载工作详情" : sideChat ? "Side Chat 已不可用" : "无法打开 Session"}</h2><p>{historyError?.message ?? (teamDetail ? "工作详情暂不可用" : "Session 不可用")}</p><div className="pane-error-actions"><button className="button secondary" onClick={() => query.refetch()}>重试</button>{sideChat && onCloseSideChat && <button className="button danger-ghost" onClick={onCloseSideChat}>{closeLabel}</button>}</div></div>;
  return <section className={`session-pane ${sideChat ? "side-chat-pane" : ""}`}>
    <header className="session-header"><div className="breadcrumb" data-member-tone={memberIndex >= 0 ? memberTone(memberIndex) : undefined}>
      {memberIndex >= 0 && <TeamMemberMark index={memberIndex} />}
      <strong data-tooltip={title}>{title}</strong></div>
      <span className="header-spacer" />
      {!connectionUnavailable && <div key={state} className="header-status">
        <StatusIcon state={state} /><span>{statusText(state)}</span>
        {activeStartedAt != null && <TurnTimer key={activeStartedAt} startedAt={activeStartedAt} />}
      </div>}
      <div className="session-header-metrics"><SessionCost threadId={threadId} revision={`${state}:${runtime?.activeTurnId ?? ""}`} /><ContextUsageIndicator usage={runtime?.contextUsage} /></div>
      <div className="session-header-actions" role="group" aria-label="会话操作">
      {!sideChat && codexFeatures && <GoalBar threadId={threadId} goal={payload.goal} disabled={composerState === "disconnected"} />}
      {codexFeatures && <SubagentStatus parentThreadId={threadId} />}
      {!sideChat && supportsSideChat && <button className="header-button side-chat-trigger" aria-label="打开 Side Chat" data-tooltip="打开 Side Chat" onClick={() => void requestSideChat(null)} disabled={side.isPending || !branchActionsAvailable}><SidebarSimple size={16} /></button>}
      {!sideChat && <a className="header-button" aria-label="在 Code View 中打开" href={codeViewUrl(payload.thread.cwd)} target="_blank" rel="noreferrer" data-tooltip="在 Code View 中打开"><TerminalWindow size={16} /></a>}
      {!sideChat && <ForkTreeButton sessions={sessions} threadId={threadId} onOpen={onOpenThread} />}
      {sideChat && !teamDetail && <SideChatExport thread={payload.thread} project={project.name} />}
      {sideChat ? <button className="icon-button" onClick={onCloseSideChat} aria-label={closeLabel}><X size={17} /></button> : <DropdownMenu.Root><DropdownMenu.Trigger asChild><button className="icon-button" aria-label="更多" data-tooltip="更多"><DotsThree size={20} weight="bold" /></button></DropdownMenu.Trigger><DropdownMenu.Portal><DropdownMenu.Content className="menu-content" sideOffset={5} align="end">
        <DropdownMenu.Item className="menu-item" disabled={query.fetchStatus !== "idle"} onSelect={() => void query.refetch({ cancelRefetch: false })}><ArrowClockwise size={14} />刷新消息</DropdownMenu.Item>
        <DropdownMenu.Item className="menu-item" disabled={sessionDisconnected || rename.isPending} onSelect={() => { rename.reset(); setRenameName(title); setRenameOpen(true); }}>重命名</DropdownMenu.Item><DropdownMenu.Sub><DropdownMenu.SubTrigger className="menu-item" disabled={hasActiveTurn || sessionDisconnected}>移动到 Project</DropdownMenu.SubTrigger><DropdownMenu.Portal><DropdownMenu.SubContent className="menu-content" sideOffset={6}>{projects.map((candidate) => <DropdownMenu.Item key={candidate.id} className="menu-item" disabled={candidate.id === project.id || !candidate.available} onSelect={() => move.mutate(candidate.id)}>{candidate.name}</DropdownMenu.Item>)}</DropdownMenu.SubContent></DropdownMenu.Portal></DropdownMenu.Sub><DropdownMenu.Item className="menu-item" disabled={!supportsFork || !latestCompletedTurnId || !branchActionsAvailable} onSelect={() => void requestFork(latestCompletedTurnId, "after")}><GitFork size={14} />Fork 当前最新位置</DropdownMenu.Item><DropdownMenu.Separator className="menu-separator" /><DropdownMenu.Item className="menu-item danger-item" disabled={hasActiveTurn || linkedSideChatActive || sessionDisconnected} onSelect={() => archive.mutate()}>归档</DropdownMenu.Item></DropdownMenu.Content></DropdownMenu.Portal></DropdownMenu.Root>}
      </div>
    </header>
    <HistoryCacheToast threadId={threadId} />
    <PendingBanner threadId={threadId} />
    <div className="session-notices">
      <HistorySyncStatus query={query} />
      {/* Turn errors live in Timeline; reserve top notices for operation failures. */}
      {!project.available && <div className="session-action-error" role="alert"><WarningCircle size={15} weight="fill" /><span>Project 目录不可用。恢复目录后重新扫描即可继续。</span></div>}
      <div ref={setErrorTarget} className="session-operation-errors" />
      {!pendingFork && fork.isError && <div className="session-action-error" role="alert"><WarningCircle size={15} weight="fill" /><span>Fork 创建失败：{fork.error.message}</span><button onClick={() => fork.reset()} aria-label="关闭 Fork 创建错误"><X size={14} /></button></div>}
      {!sideChat && side.isError && <div className="session-action-error" role="alert"><WarningCircle size={15} weight="fill" /><span>Side Chat 创建失败：{side.error.message}</span><button onClick={() => side.reset()} aria-label="关闭 Side Chat 创建错误"><X size={14} /></button></div>}
      {backend !== "agy" && shouldShowFullAccessNotice(payload.settings.accessMode, composerAccessMode, fullAccessNoticeSeen) && <div className="full-access-notice"><ShieldWarning size={16} weight="fill" /><span><strong>此 Project 已启用 Full Access</strong>{BACKEND_LABELS[backend]} 可以修改工作区外的文件并执行不经逐次审批的命令。</span><button onClick={onAcknowledgeFullAccess}>知道了</button></div>}
    </div>
    <div className="timeline-area"><Timeline key={threadId} threadId={threadId} sideChat={sideChat && !teamDetail} onRetry={retryBlocked ? undefined : (message) => retryRef.current?.(message)} sessions={sideChat ? undefined : sessions} onOpenThread={onOpenThread} turns={displayTurns} canFork={!sideChat && supportsFork && branchActionsAvailable} emptyActions={!sideChat && !payload.goal && onChangeBackend && <div className="empty-session-backends">
      <div className="backend-segmented" role="group" aria-label="对话后端" aria-busy={changeBackend.isPending}>
        {BACKEND_IDS.map((id) => <button key={id} type="button" aria-pressed={backend === id} aria-label={`使用 ${BACKEND_LABELS[id]} 后端`} disabled={changeBackend.isPending || uploading || hasActiveTurn || !project.available || connectionState !== "connected"} onClick={() => { if (id === backend) changeBackend.reset(); else changeBackend.mutate(id); }}>
          {changeBackend.isPending && changeBackend.variables === id && <SpinnerGap size={13} className="spinning" aria-hidden="true" />}{BACKEND_LABELS[id]}
        </button>)}
      </div>
      <span className="visually-hidden" role="status">{changeBackend.isPending ? "正在切换后端" : ""}</span>
      {changeBackend.isError && <p className="backend-switch-error" role="alert">{changeBackend.error.message}</p>}
    </div>} cwd={payload.thread.cwd} onFork={(turnId, position, sourceTurnId) => void requestFork(turnId, position, sourceTurnId)} onSideChat={(turnId) => void requestSideChat(turnId)} /></div>
    <AsyncQuestionDock key={threadId} threadId={threadId} turns={displayTurns} onReplyAdded={() => composerTextarea.current?.focus()} />
    <Composer retryRef={retryRef} errorTarget={errorTarget} threadId={threadId} project={project} models={models} runtimeState={composerState} activeTurnId={runtime?.activeTurnId} backgroundTaskCount={connectionUnavailable ? undefined : runtime?.backgroundTaskCount} uncertainTurnStart={runtime?.uncertainTurnStart} initialSettings={payload.settings} goal={payload.goal} contextUsage={runtime?.contextUsage} latestCompletedTurnId={latestCompletedTurnId} latestTurnId={latestTurn?.id ?? null} latestTurnStatus={latestTurn?.status ?? null} compact={sideChat} teamDetail={teamDetail} disabled={!project.available || changeBackend.isPending} onTextareaReady={bindComposerTextarea} onAccessModeChange={setComposerAccessMode} onForkLatest={supportsFork && !sideChat && latestCompletedTurnId ? (clientRequestId) => requestFork(latestCompletedTurnId, "after", latestCompletedTurnId, clientRequestId) : undefined} onOpenSideChat={supportsSideChat && !sideChat ? (clientRequestId) => requestSideChat(latestCompletedTurnId, clientRequestId) : undefined} />
    {!sideChat && <TextInputDialog open={renameOpen} title="重命名 Session" description="设置一个便于在侧边栏识别的名称。" icon={<PencilSimple size={18} weight="fill" />} label="Session 名称" value={renameName} maxLength={200} pending={rename.isPending} error={rename.isError ? rename.error.message : null} submitLabel="保存名称" onValueChange={setRenameName} onOpenChange={(open) => { setRenameOpen(open); if (!open) rename.reset(); }} onSubmit={() => rename.mutate(renameName.trim())} />}
    <Dialog.Root open={!!pendingFork} onOpenChange={(open) => { if (!open && !fork.isPending) { pendingFork?.settle(false); setPendingFork(null); setInheritGoal(false); } }}><Dialog.Portal><Dialog.Overlay className="dialog-overlay" /><Dialog.Content className="dialog-content fork-dialog" aria-describedby="fork-dialog-description" onEscapeKeyDown={(event) => { if (fork.isPending) event.preventDefault(); }} onPointerDownOutside={(event) => { if (fork.isPending) event.preventDefault(); }}><div className="dialog-heading"><GitFork size={18} weight="fill" /><Dialog.Title>创建 Fork</Dialog.Title></div><Dialog.Description className="dialog-description" id="fork-dialog-description">新 Session 会复制到所选 Turn 边界，并继承当前模型、Reasoning、Fast 模式和权限；父 Session 的排队内容不会带入。</Dialog.Description><label className="goal-inherit-option"><input type="checkbox" checked={inheritGoal} disabled={fork.isPending} onChange={(event) => setInheritGoal(event.target.checked)} /><span><Target size={16} weight="fill" /><span><strong>继承父 Session 的 Goal</strong><small>默认关闭，避免分叉任务意外推进原目标。</small></span></span></label>{fork.isError && <p className="dialog-error">{fork.error.message}</p>}<div className="dialog-actions"><Dialog.Close asChild><button className="button secondary" disabled={fork.isPending}>取消</button></Dialog.Close><button className="button primary" disabled={fork.isPending || !pendingFork || !branchActionsAvailable} onClick={() => { const request = pendingFork; if (!request) return; void fork.mutateAsync({ ...request, inheritGoal }).then((result) => { request.settle(true); finishFork(result, request); }, () => undefined); }}><GitFork size={14} />创建 Fork</button></div></Dialog.Content></Dialog.Portal></Dialog.Root>
  </section>;
}
