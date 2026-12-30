import { sessionBackend, backendCapabilities, resolveAgyModel } from "@codex-web/shared-types";
import { useTeamModel } from "../features/composer/team-model";
import { useBackendCatalog } from "../lib/backend-catalog";
import { PromptSchedule } from "./PromptSchedule";
import { composerWordCount, preferredReasoningForModel, useComposerPreferences } from "../features/composer/composer-preferences";
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { ArrowUp, ClockCounterClockwise, Command, Cube, Lightning, Paperclip, SpinnerGap, Square, WarningCircle, X } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AccessMode, AccountRateLimits, ContextUsage, Goal, ModelOption, Project, RuntimeState, SessionSettings, SessionTurn, UploadedAttachment } from "@codex-web/shared-types";
import { ApiError, api, endpoints, newClientRequestId, type SessionPayload } from "../lib/api";
import { emptyAttachmentDraft, MAX_ATTACHMENTS, useAttachmentDrafts } from "../features/composer/attachment-drafts";
import { formatAccountRateLimitsSummary } from "../features/session/account-quota";
import { isSupportedSlashCommand, parseSlashCommand, referencedSkillNames, type SlashCommandName } from "../features/composer/composer-commands";
import { expectedSteerTurnId, isTurnFinishedConflict } from "../features/composer/composer-intent";
import { resizeComposerTextarea } from "../features/composer/composer-textarea";
import { refreshProjectAvailabilityAfterError } from "../lib/project-refresh";
import { fastServiceTierForModel, serviceTierForModel } from "../features/composer/service-tier";
import { useAppStore, type MessageDelivery, type OptimisticUserMessage, type QueuedMessageSettings, type QueuedSubmission } from "../state/store";
import { createPortal } from "react-dom";
import { ErrorNotice } from "./ErrorNotice";
import { SettingsSelect } from "./SettingsSelect";
import { AccessModeSelect } from "./AccessModeSelect";
import { ComposerAttachmentList } from "./ComposerAttachmentList";
import { useComposerMenu } from "./useComposerMenu";
import { useQueuedSubmissions, type Feedback, type SlashCommandExecutionResult } from "./useQueuedSubmissions";

function requestId(): string { return crypto.randomUUID(); }
function apiErrorCode(error: unknown): unknown {
  return error instanceof ApiError && error.body && typeof error.body === "object" && "error" in error.body
    ? (error.body as { error?: unknown }).error
    : undefined;
}

type DeliveryMode = "steer" | "queue";
function reasoningLabel(effort: string): string {
  return effort ? effort[0]!.toLocaleUpperCase() + effort.slice(1) : "Reasoning";
}

function accessModeLabel(mode: AccessMode): string {
  if (mode === "fullAccess") return "Full Access";
  if (mode === "workspaceWrite") return "Workspace Write";
  return "Read Only";
}

function normalizeAccessMode(value: string): AccessMode | null {
  const normalized = value.trim().toLocaleLowerCase().replace(/[ _-]/g, "");
  if (normalized === "full" || normalized === "fullaccess") return "fullAccess";
  if (normalized === "workspace" || normalized === "workspacewrite") return "workspaceWrite";
  if (normalized === "read" || normalized === "readonly") return "readOnly";
  return null;
}

export function Composer({ retryRef, errorTarget, threadId, project, models: suppliedModels, runtimeState, activeTurnId, backgroundTaskCount = 0, uncertainTurnStart = false, initialSettings, goal = null, contextUsage, latestCompletedTurnId = null, latestTurnId = null, latestTurnStatus = null, compact = false, teamDetail = false, disabled = false, onTextareaReady, onAccessModeChange, onForkLatest, onOpenSideChat }: {
  retryRef?: Ref<(message: OptimisticUserMessage) => void>;
  errorTarget?: HTMLElement | null;
  threadId: string; project: Project; models: ModelOption[]; runtimeState: RuntimeState; activeTurnId?: string; backgroundTaskCount?: number;
  uncertainTurnStart?: boolean;
  initialSettings: SessionSettings;
  goal?: Goal | null; contextUsage?: ContextUsage; latestCompletedTurnId?: string | null; latestTurnId?: string | null; latestTurnStatus?: SessionTurn["status"] | null;
  compact?: boolean; teamDetail?: boolean; disabled?: boolean; onTextareaReady?(element: HTMLTextAreaElement | null): void;
  onAccessModeChange?(accessMode: AccessMode): void; onForkLatest?(clientRequestId: string): Promise<boolean>; onOpenSideChat?(clientRequestId: string): Promise<boolean>;
}) {
  const backend = sessionBackend(threadId);
  const catalog = useBackendCatalog(backend);
  const models = catalog.data?.models ?? suppliedModels;
  const modelsRef = useRef(models);
  modelsRef.current = models;
  const capabilities = backendCapabilities(backend);
  const { codexFeatures, steer: supportsSteer } = capabilities;
  const supportsCommand = (name: string) => {
    if (name === "compact") return capabilities.compact;
    if (name === "fork") return capabilities.fork;
    if (name === "side") return capabilities.sideChat;
    if (name === "usage") return capabilities.usage;
    return codexFeatures || !["goal", "review", "permissions", "skills"].includes(name);
  };
  const queryClient = useQueryClient(); const textarea = useRef<HTMLTextAreaElement>(null); const fileInput = useRef<HTMLInputElement>(null);
  const bindTextarea = useCallback((element: HTMLTextAreaElement | null) => { textarea.current = element; onTextareaReady?.(element); }, [onTextareaReady]);
  const steerDraftTurnId = useRef<string | null>(null);
  const draft = useAppStore((state) => state.drafts[threadId] ?? ""); const setDraft = useAppStore((state) => state.setDraft);
  const pendingSubmission = useAppStore((state) => state.pendingSubmissions[threadId]);
  const beginSubmission = useAppStore((state) => state.beginSubmission);
  const acceptSubmission = useAppStore((state) => state.acceptSubmission);
  const markSubmissionUncertain = useAppStore((state) => state.markSubmissionUncertain);
  const finishSubmission = useAppStore((state) => state.finishSubmission);
  const queuedEffectiveSettings = useAppStore((state) => state.queuedEffectiveSettings[threadId]);
  const initialModel = queuedEffectiveSettings?.model ?? initialSettings.model ?? (codexFeatures ? project.defaultModel : null) ?? models.find((item) => item.isDefault)?.model ?? models[0]?.model ?? "";
  const [model, setModel] = useState(initialModel);
  const selectedModel = useMemo(() => models.find((item) => item.model === model || item.id === model), [models, model]);
  const [reasoning, setReasoning] = useState(queuedEffectiveSettings?.reasoning ?? initialSettings.reasoning ?? (codexFeatures ? project.defaultReasoning : null) ?? preferredReasoningForModel(selectedModel, backend));
  const [serviceTier, setServiceTier] = useState<string | null>(queuedEffectiveSettings ? queuedEffectiveSettings.serviceTier : serviceTierForModel(selectedModel, initialSettings.serviceTier));
  const [accessMode, setAccessMode] = useState<AccessMode>(queuedEffectiveSettings?.accessMode ?? initialSettings.accessMode ?? project.defaultAccessMode);
  const effectiveSettings = useRef<QueuedMessageSettings>({ model, reasoning, serviceTier, accessMode });
  effectiveSettings.current = { model, reasoning, serviceTier, accessMode };
  const [resolutionMessage, setResolutionMessage] = useState<string | null>(null);
  const longTextConfirmation = useComposerPreferences((state) => state.longTextConfirmation);
  const [confirmedDraft, setConfirmedDraft] = useState<string | null>(null);
  useEffect(() => { setConfirmedDraft(null); }, [draft, longTextConfirmation, threadId]);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [deliveryMode, setDeliveryMode] = useState<DeliveryMode>(supportsSteer ? "steer" : "queue");
  const attachmentDraft = useAttachmentDrafts((state) => state.drafts[threadId] ?? emptyAttachmentDraft);
  const { attachments, pending: pendingUploads, error: uploadError } = attachmentDraft;
  const uploadingCount = pendingUploads.length;
  const setAttachments = useCallback((update: UploadedAttachment[] | ((current: UploadedAttachment[]) => UploadedAttachment[])) => {
    useAttachmentDrafts.getState().setAttachments(threadId, update);
  }, [threadId]);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [queuedCommandPendingId, setQueuedCommandPendingId] = useState<string | null>(null);
  const running = runtimeState === "running" || runtimeState === "waitingForInput"; const disconnected = runtimeState === "disconnected"; const blocked = (disabled || disconnected) && !running;
  const skills = useQuery({ queryKey: ["skills", project.id, backend], queryFn: ({ signal }) => endpoints.skills(project.id, signal), enabled: codexFeatures && project.available && !disconnected, staleTime: 60_000 });

  useEffect(() => {
    const models = modelsRef.current;
    const nextModel = queuedEffectiveSettings?.model ?? initialSettings.model ?? (codexFeatures ? project.defaultModel : null) ?? models.find((item) => item.isDefault)?.model ?? models[0]?.model ?? "";
    const option = models.find((item) => item.model === nextModel || item.id === nextModel);
    const nextReasoning = queuedEffectiveSettings?.reasoning ?? initialSettings.reasoning ?? (codexFeatures ? project.defaultReasoning : null) ?? preferredReasoningForModel(option, backend);
    const nextServiceTier = queuedEffectiveSettings ? queuedEffectiveSettings.serviceTier : serviceTierForModel(option, initialSettings.serviceTier);
    const nextAccessMode = queuedEffectiveSettings?.accessMode ?? initialSettings.accessMode ?? project.defaultAccessMode;
    effectiveSettings.current = { model: nextModel, reasoning: nextReasoning, serviceTier: nextServiceTier, accessMode: nextAccessMode };
    setModel(nextModel);
    setReasoning(nextReasoning);
    setServiceTier(nextServiceTier);
    setAccessMode(nextAccessMode);
    steerDraftTurnId.current = null;
    setResolutionMessage(null); setFeedback(null); resetMenu(); setDeliveryMode(supportsSteer ? "steer" : "queue"); setDraggingFiles(false); setQueuedCommandPendingId(null);
  }, [threadId, initialSettings.model, initialSettings.reasoning, initialSettings.serviceTier, initialSettings.accessMode, project.defaultModel, project.defaultReasoning, project.defaultAccessMode, codexFeatures, backend]);
  useEffect(() => {
    if (model || !models.length) return;
    const option = models.find((item) => item.isDefault) ?? models[0]!;
    setModel(option.model);
    setReasoning(preferredReasoningForModel(option, backend));
  }, [model, models, backend]);
  useEffect(() => {
    if (backend !== "agy") return;
    const selection = resolveAgyModel(models, model, reasoning);
    if (!selection || (selection.model.model === model && selection.reasoning === reasoning)) return;
    effectiveSettings.current = { ...effectiveSettings.current, model: selection.model.model, reasoning: selection.reasoning };
    setModel(selection.model.model);
    setReasoning(selection.reasoning);
  }, [backend, model, models, reasoning]);
  useEffect(() => {
    if (!selectedModel || selectedModel.supportedReasoning.some((item) => item.effort === reasoning)) return;
    effectiveSettings.current = { ...effectiveSettings.current, reasoning: selectedModel.defaultReasoning };
    setReasoning(selectedModel.defaultReasoning);
  }, [selectedModel, reasoning]);
  useEffect(() => {
    setServiceTier((current) => {
      const next = serviceTierForModel(selectedModel, current);
      effectiveSettings.current = { ...effectiveSettings.current, serviceTier: next };
      return next;
    });
  }, [selectedModel]);
  const fastServiceTier = useMemo(() => fastServiceTierForModel(selectedModel), [selectedModel]);
  const fastMode = !!fastServiceTier && serviceTier === fastServiceTier.id;
  const modelSelectOptions = useMemo(() => models.map((item) => ({
    value: item.model,
    label: item.displayName,
    description: item.description,
    ...(item.isDefault ? { meta: "默认" } : {}),
  })), [models]);
  const reasoningSelectOptions = useMemo(() => (selectedModel?.supportedReasoning ?? []).map((item) => ({
    value: item.effort,
    label: item.effort === "default" ? "模型默认" : reasoningLabel(item.effort),
    description: item.description,
    ...(item.effort === selectedModel?.defaultReasoning ? { meta: "默认" } : {}),
  })), [selectedModel]);
  useLayoutEffect(() => {
    if (textarea.current) resizeComposerTextarea(textarea.current);
  }, [draft]);
  useEffect(() => {
    const resize = () => { if (textarea.current) resizeComposerTextarea(textarea.current); };
    window.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("resize", resize);
      window.visualViewport?.removeEventListener("resize", resize);
    };
  }, []);

  const {
    menu, menuIndex, trigger, suggestionList, setCursor, resetMenu, setDismissedMenuDraft, updateDraft, selectMenuOption, handleMenuKeyDown,
  } = useComposerMenu({ draft, threadId, setDraft, textarea, models, selectedModel, running, skills, supportsCommand });

  const uploadFiles = useCallback((files: readonly File[]) => {
    if (fileInput.current) fileInput.current.value = "";
    return useAttachmentDrafts.getState().upload(threadId, files);
  }, [threadId]);

  const removeAttachment = useCallback(async (attachment: UploadedAttachment) => {
    setAttachments((current) => current.filter((candidate) => candidate.id !== attachment.id));
    try { await endpoints.removeAttachment(attachment.id); }
    catch (error) { setFeedback({ tone: "error", text: `删除附件失败：${error instanceof Error ? error.message : "未知错误"}` }); }
  }, [setAttachments]);

  const hasPayload = draft.trim().length > 0 || attachments.length > 0;

  const memberModel = useTeamModel(threadId);
  const persistAccessMode = useMutation({
    mutationFn: async (next: AccessMode) => {
      const settings = await api<SessionSettings>(`/api/sessions/${threadId}/settings`, {
        method: "PATCH",
        body: JSON.stringify({ accessMode: next, clientRequestId: requestId() }),
      });
      queryClient.setQueryData<SessionPayload>(["session", threadId], (current) => (
        current ? { ...current, settings: { ...current.settings, ...settings } } : current
      ));
      return settings;
    },
  });

  const executeSlashCommand = useCallback(async (raw: string, clientRequestId = newClientRequestId()): Promise<SlashCommandExecutionResult> => {
    const parsed = parseSlashCommand(raw);
    if (!parsed || !isSupportedSlashCommand(parsed.name)) throw new Error(`不支持的 Slash 命令：/${parsed?.name ?? ""}`);
    const command = parsed.name as SlashCommandName; const args = parsed.args;
    if (!supportsCommand(command)) throw new Error(`${backend} 暂不支持 /${command}`);
    if (command === "goal") {
      if (!args) {
        setFeedback({ tone: "info", text: goal ? `Goal · ${goal.status} · ${goal.objective} · ${goal.tokensUsed}/${goal.tokenBudget ?? "∞"} tokens` : "当前 Session 尚未设置 Goal。用 /goal <目标> 创建。" });
        return {};
      }
      if (args === "clear") {
        await api(`/api/sessions/${threadId}/goal`, { method: "DELETE", body: JSON.stringify({ clientRequestId }) });
        setFeedback({ tone: "success", text: "Goal 已清除。" });
      } else if (args === "pause" || args === "resume") {
        if (!goal) throw new Error("当前没有 Goal；请先用 /goal <目标> 创建。");
        const status = args === "pause" ? "paused" : "active";
        await api(`/api/sessions/${threadId}/goal`, { method: "PUT", body: JSON.stringify({ status, clientRequestId }) });
        setFeedback({ tone: "success", text: `Goal 已${status === "paused" ? "暂停" : "恢复"}。` });
      } else {
        const objective = args.startsWith("edit ") ? args.slice(5).trim() : args;
        if (!objective) throw new Error("Goal 内容不能为空。");
        await api(`/api/sessions/${threadId}/goal`, { method: "PUT", body: JSON.stringify({ objective, status: "active", clientRequestId }) });
        setFeedback({ tone: "success", text: `Goal 已设置：${objective}` });
      }
      await queryClient.invalidateQueries({ queryKey: ["session", threadId] });
      await queryClient.invalidateQueries({ queryKey: ["sessions"] });
      return {};
    }
    if (command === "compact") {
      if (args) throw new Error("/compact 不接受参数。");
      await api(`/api/sessions/${threadId}/compact`, { method: "POST", body: JSON.stringify({ clientRequestId }) });
      setFeedback({ tone: "success", text: "上下文压缩已启动。" });
      return {};
    }
    if (command === "review") {
      const target = !args ? { type: "uncommittedChanges" as const }
        : args.startsWith("base ") ? { type: "baseBranch" as const, branch: args.slice(5).trim() }
          : args.startsWith("commit ") ? { type: "commit" as const, sha: args.slice(7).trim(), title: null }
            : { type: "custom" as const, instructions: args };
      if ((target.type === "baseBranch" && !target.branch) || (target.type === "commit" && !target.sha)) throw new Error("/review 参数不完整。");
      const result = await api<{ turn: { id: string } }>(`/api/sessions/${threadId}/review`, { method: "POST", body: JSON.stringify({ target, clientRequestId }) });
      setFeedback({ tone: "success", text: "Review 已启动。" });
      await queryClient.invalidateQueries({ queryKey: ["session", threadId] });
      return { turnId: result.turn.id };
    }
    if (command === "fork") {
      if (args) throw new Error("/fork 不接受参数。");
      if (!latestCompletedTurnId || !onForkLatest) throw new Error("当前没有可 Fork 的已完成 Turn。");
      if (!await onForkLatest(clientRequestId)) throw new Error("Fork 未完成；该命令仍保留在队列中。");
      setFeedback({ tone: "success", text: "已从最新完成位置创建 Fork。" }); return {};
    }
    if (command === "side") {
      if (args) throw new Error("/side 不接受参数。");
      if (!onOpenSideChat) throw new Error("当前视图不支持 Side Chat。");
      if (!await onOpenSideChat(clientRequestId)) throw new Error("Side Chat 创建失败；该命令仍保留在队列中。");
      setFeedback({ tone: "success", text: "Side Chat 已打开。" }); return {};
    }
    if (command === "model") {
      const option = models.find((item) => item.model === args || item.id === args);
      if (!option) throw new Error("请选择 /model 菜单中列出的模型。");
      const nextReasoning = preferredReasoningForModel(option, backend);
      if (teamDetail) await memberModel.mutateAsync({ model: option.model, reasoning: nextReasoning });
      const nextServiceTier = serviceTierForModel(option, effectiveSettings.current.serviceTier);
      const queuedSettings = { ...effectiveSettings.current, model: option.model, reasoning: nextReasoning, serviceTier: nextServiceTier };
      effectiveSettings.current = queuedSettings;
      setModel(option.model); setReasoning(nextReasoning); setServiceTier(nextServiceTier); setFeedback({ tone: "success", text: `模型已切换为 ${option.displayName}；将在下一 Turn 生效。` }); return { queuedSettings };
    }
    if (command === "reasoning") {
      const effectiveModel = models.find((item) => item.model === effectiveSettings.current.model || item.id === effectiveSettings.current.model);
      if (!effectiveModel?.supportedReasoning.some((item) => item.effort === args)) throw new Error("请选择当前模型支持的 Reasoning 强度。");
      if (teamDetail) await memberModel.mutateAsync({ model: effectiveModel.model, reasoning: args });
      const queuedSettings = { ...effectiveSettings.current, reasoning: args };
      effectiveSettings.current = queuedSettings;
      setReasoning(args); setFeedback({ tone: "success", text: `Reasoning 已切换为 ${args}；将在下一 Turn 生效。` }); return { queuedSettings };
    }
    if (command === "permissions") {
      const next = normalizeAccessMode(args);
      if (!next) throw new Error("权限仅支持 fullAccess、workspaceWrite、readOnly。");
      await persistAccessMode.mutateAsync(next); const queuedSettings = { ...effectiveSettings.current, accessMode: next }; effectiveSettings.current = queuedSettings; setAccessMode(next); onAccessModeChange?.(next);
      setFeedback({ tone: "success", text: `权限已切换为 ${accessModeLabel(next)}。` }); return { queuedSettings };
    }
    if (command === "status") {
      if (args) throw new Error("/status 不接受参数。");
      const context = contextUsage ? `${contextUsage.usedTokens.toLocaleString()} / ${contextUsage.maxTokens?.toLocaleString() ?? "?"} tokens` : "尚无数据";
      setFeedback({ tone: "info", text: `${runtimeState} · ${selectedModel?.displayName ?? model} · ${fastMode ? "Fast" : "Standard"} · reasoning ${reasoning || "default"} · ${accessModeLabel(accessMode)} · 上下文 ${context}` }); return {};
    }
    if (command === "usage") {
      if (args) throw new Error("/usage 不接受参数。");
      const limits = await api<AccountRateLimits>(`/api/account/rate-limits?backend=${backend}`, { cache: "no-store" });
      queryClient.setQueryData(["account-rate-limits", backend], limits);
      setFeedback({ tone: "info", text: formatAccountRateLimitsSummary(backend, limits) });
      return {};
    }
    updateDraft("$", 1); setFeedback(null); return {};
  }, [backend, accessMode, contextUsage, fastMode, goal, latestCompletedTurnId, model, models, onAccessModeChange, onForkLatest, onOpenSideChat, teamDetail, memberModel, persistAccessMode, queryClient, reasoning, runtimeState, selectedModel, threadId, updateDraft]);

  const send = useMutation({
    networkMode: "always",
    mutationFn: async ({ expectedTurnId, text, clientUserMessageId, attachmentIds, skillNames, model, reasoning, serviceTier, accessMode }: MessageDelivery & {
      text: string; clientUserMessageId: string; attachmentIds: string[];
    }) => {
      const clientRequestId = requestId();
      if (expectedTurnId) {
        try {
          return await api(`/api/sessions/${threadId}/steer`, { method: "POST", body: JSON.stringify({ text, skillNames, attachmentIds, expectedTurnId, clientRequestId, clientUserMessageId }) });
        } catch (error) {
          if (!isTurnFinishedConflict(error)) throw error;
        }
      }
      return api(`/api/sessions/${threadId}/turns`, { method: "POST", body: JSON.stringify({ text, skillNames, attachmentIds, model, reasoning, serviceTier, accessMode, clientRequestId: expectedTurnId ? requestId() : clientRequestId, clientUserMessageId }) });
    }, onSuccess: () => {
      acceptSubmission(threadId);
      setResolutionMessage(null); setFeedback(null);
      void queryClient.invalidateQueries({ queryKey: ["sessions"] });
    }, onError: (error) => {
      void queryClient.invalidateQueries({ queryKey: ["session", threadId] }); void queryClient.invalidateQueries({ queryKey: ["sessions"] });
      if (apiErrorCode(error) === "operation_uncertain") { markSubmissionUncertain(threadId); return; }
      finishSubmission(threadId, "failed", error.message);
      void refreshProjectAvailabilityAfterError(error, (queryKey) => queryClient.invalidateQueries({ queryKey }));
    },
  });

  const {
    queuedUserMessage, queuedRows, sendingQueuedMessage, enqueueSubmission, waitForActiveTurn,
    removeQueuedSubmission, cancelQueuedSubmission, retryQueuedSubmission,
  } = useQueuedSubmissions({
    threadId, runtimeState, activeTurnId, latestTurnId, latestTurnStatus, running, blocked,
    queuedCommandPendingId, setQueuedCommandPendingId, executeSlashCommand, setFeedback, apiErrorCode,
  });

  const uncertainQueuedMessage = queuedUserMessage && (!pendingSubmission || queuedUserMessage.clientUserMessageId === pendingSubmission.clientUserMessageId)
    ? queuedUserMessage : undefined;
  const resolveUncertainTurn = useMutation({
    mutationFn: () => api<{ status: "notApplied" | "alreadyResolved"; clientUserMessageId?: string; draft?: string; attachmentIds?: string[] }>(`/api/sessions/${threadId}/resolve-uncertain-turn`, { method: "POST", body: JSON.stringify({ clientRequestId: newClientRequestId() }) }),
    onSuccess: (result) => {
      send.reset();
      if (result.status === "notApplied") {
        if (!pendingSubmission && (result.draft || uncertainQueuedMessage)) {
          beginSubmission(threadId, result.draft ?? uncertainQueuedMessage?.text ?? "", result.clientUserMessageId ?? uncertainQueuedMessage?.clientUserMessageId ?? requestId(), uncertainQueuedMessage?.attachments, "retry");
        }
        finishSubmission(threadId, "failed", "已核实先前请求未执行");
      } else {
        finishSubmission(threadId, "applied");
        if (uncertainQueuedMessage) removeQueuedSubmission(threadId, uncertainQueuedMessage.clientRequestId, true);
      }
      setResolutionMessage(result.status === "notApplied" ? null : "Codex 已先一步更新该 Session；请查看 Timeline，草稿未重复发送。");
      void queryClient.invalidateQueries({ queryKey: ["session", threadId] }); void queryClient.invalidateQueries({ queryKey: ["sessions"] }); textarea.current?.focus();
    },
    onError: (error) => {
      send.reset(); const code = apiErrorCode(error); if (code === "uncertain_turn_applied") {
        finishSubmission(threadId, "applied");
        if (uncertainQueuedMessage) removeQueuedSubmission(threadId, uncertainQueuedMessage.clientRequestId, true);
      }
      setResolutionMessage(code === "uncertain_turn_applied" ? "先前请求已出现在 Session 中，未重复发送；请查看 Timeline。" : `无法确认先前请求状态：${error.message}`);
      void queryClient.invalidateQueries({ queryKey: ["session", threadId] }); void queryClient.invalidateQueries({ queryKey: ["sessions"] });
    },
  });
  const interrupt = useMutation({ mutationFn: () => api(`/api/sessions/${threadId}/interrupt`, { method: "POST", body: JSON.stringify({ clientRequestId: newClientRequestId() }) }) });

  const queueCommand = (raw: string) => {
    const command: QueuedSubmission = { kind: "command", raw: raw.trim(), clientRequestId: newClientRequestId(), createdAt: Date.now() };
    steerDraftTurnId.current = null;
    enqueueSubmission(threadId, command); updateDraft(""); setFeedback({ tone: "info", text: `${command.raw} 已加入队列第 ${queuedRows.length + 1} 项。` });
    waitForActiveTurn(command);
  };

  const queueMessage = (raw: string) => {
    const text = raw.trim();
    const message: QueuedSubmission = {
      kind: "message",
      text,
      attachments: [...attachments],
      skillNames: referencedSkillNames(text, skills.data ?? []),
      model,
      reasoning,
      serviceTier,
      accessMode,
      clientRequestId: newClientRequestId(),
      clientUserMessageId: requestId(),
      createdAt: Date.now(),
    };
    steerDraftTurnId.current = null;
    enqueueSubmission(threadId, message); updateDraft(""); setAttachments([]); setFeedback({ tone: "info", text: `需求已加入队列第 ${queuedRows.length + 1} 项。` });
    waitForActiveTurn(message);
  };

  const rememberSteerIntent = () => { if (deliveryMode === "steer" && running && activeTurnId) steerDraftTurnId.current ??= activeTurnId; };
  const sending = memberModel.isPending || send.isPending || sendingQueuedMessage || !!pendingSubmission || uncertainTurnStart;
  const deliver = (text: string, files: UploadedAttachment[], clientUserMessageId: string, source: "composer" | "retry", delivery: MessageDelivery) => {
    beginSubmission(threadId, text, clientUserMessageId, files, source, delivery);
    if (source === "composer") {
      steerDraftTurnId.current = null;
      if (files.length) setAttachments([]);
      resetMenu();
    }
    send.mutate({ ...delivery, text: text.trim(), clientUserMessageId, attachmentIds: files.map((file) => file.id) });
  };
  useImperativeHandle(retryRef, () => (message) => {
    if (blocked || sending || message.state !== "failed") return;
    if (queuedUserMessage?.clientUserMessageId === message.clientUserMessageId) {
      retryQueuedSubmission();
      return;
    }
    deliver(message.text, message.attachments ?? [], message.clientUserMessageId, "retry", message.delivery ?? {
      ...effectiveSettings.current, skillNames: referencedSkillNames(message.text, skills.data ?? []), expectedTurnId: null,
    });
  });
  const submit = () => {
    setConfirmedDraft(null);
    if (blocked || sending || uploadingCount > 0 || !hasPayload) return;
    const parsed = parseSlashCommand(draft);
    if (parsed && (codexFeatures || isSupportedSlashCommand(parsed.name))) {
      if (attachments.length) { setFeedback({ tone: "error", text: "Slash 命令不能附带附件；请先移除附件或改为普通消息。" }); return; }
      if (!isSupportedSlashCommand(parsed.name)) { setFeedback({ tone: "error", text: `不支持的 Slash 命令：/${parsed.name}` }); return; }
      if (running && parsed.name !== "goal") { queueCommand(draft); return; }
      const raw = draft.trim(); updateDraft("");
      void executeSlashCommand(raw).catch((error) => { updateDraft(raw); setFeedback({ tone: "error", text: error instanceof Error ? error.message : "命令执行失败。" }); });
      return;
    }
    if (running && deliveryMode === "queue") { queueMessage(draft); return; }
    const expectedTurnId = expectedSteerTurnId(steerDraftTurnId.current, running, activeTurnId);
    deliver(draft, attachments, requestId(), "composer", {
      model, reasoning, serviceTier, accessMode, expectedTurnId, skillNames: referencedSkillNames(draft.trim(), skills.data ?? []),
    });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) { setConfirmedDraft(null); return; }
    if (event.key !== "Enter" || event.shiftKey) setConfirmedDraft(null);
    const parsed = parseSlashCommand(draft);
    if (event.key === "Tab" && running && !menu && parsed && isSupportedSlashCommand(parsed.name)) { event.preventDefault(); queueCommand(draft); return; }
    if (handleMenuKeyDown(event)) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (event.repeat) return;
      if (longTextConfirmation && composerWordCount(draft) > 50 && confirmedDraft !== draft) {
        setConfirmedDraft(draft);
        return;
      }
      rememberSteerIntent(); submit();
    }
  };

  const stopPrimaryAction = running && !hasPayload;
  const primaryActionDisabled = stopPrimaryAction
    ? interrupt.isPending
    : blocked || !hasPayload || uploadingCount > 0 || sending || (running && deliveryMode === "steer" && !activeTurnId && !parseSlashCommand(draft));
  const runPrimaryAction = () => {
    if (stopPrimaryAction) interrupt.mutate();
    else submit();
  };

  return <div className={`composer-wrap ${compact ? "compact" : ""}`}>
    {backgroundTaskCount > 0 && <div className="composer-background-status" role="status"><SpinnerGap size={14} className="spinning" aria-hidden="true" /><span>{backgroundTaskCount === 1 ? "后台任务运行中" : `${backgroundTaskCount} 个后台任务运行中`}</span></div>}
    {uncertainTurnStart && <div className="uncertain-turn"><WarningCircle size={16} weight="fill" /><span>Codex 未确认上一条消息是否开始执行。为避免重复任务，请先显式核实；当前草稿不会丢失。</span><button disabled={resolveUncertainTurn.isPending} onClick={() => resolveUncertainTurn.mutate()}>{resolveUncertainTurn.isPending ? "正在核实…" : "核实发送结果"}</button></div>}
    {!!queuedRows.length && <div className="queued-submission-list" aria-label={`排队内容，共 ${queuedRows.length} 项`}>
      <div className="queued-submission-heading"><ClockCounterClockwise size={15} weight="fill" /><span>排队内容</span><small>{queuedRows.length} 项</small></div>
      {queuedRows.map(({ submission, pending, canRetry, summary, status }, index) =>
        <div className={`queued-command-banner ${submission.kind === "message" ? "queued-message-banner" : ""}`} key={submission.clientRequestId}>
          <b>{index + 1}</b><span><strong>{summary}</strong>{status}</span>
          {canRetry && <button onClick={retryQueuedSubmission}>重试</button>}
          <button className="icon-only" aria-label={`取消第 ${index + 1} 项排队${submission.kind === "message" ? "需求" : "命令"}`} disabled={pending} onClick={() => cancelQueuedSubmission(submission)}><X size={13} /></button>
        </div>
      )}
    </div>}
    <div className="composer-shell">
      {menu && <div className="composer-suggestion-menu" role="listbox" aria-label={menu.title}><header><span>{menu.kind === "skill" ? <Cube size={14} /> : <Command size={14} />}{menu.title}</span><small>{menu.options.length} 项</small></header><div ref={suggestionList} className="composer-suggestion-list">{menu.options.length ? menu.options.map((option, index) => <button key={option.key} role="option" aria-selected={index === menuIndex} className={index === menuIndex ? "selected" : ""} onMouseDown={(event) => { event.preventDefault(); selectMenuOption(option); }}><span><strong>{option.label}</strong>{option.description && <small>{option.description}</small>}</span>{option.meta && <code>{option.meta}</code>}</button>) : <div className="composer-suggestion-empty">没有匹配项</div>}</div><footer>{menu.hint}</footer></div>}
      <div className={`composer ${running ? `${deliveryMode}-mode` : ""} ${draggingFiles ? "dragging-files" : ""}`} onDragEnter={(event) => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDraggingFiles(true); } }} onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; } }} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDraggingFiles(false); }} onDrop={(event) => { event.preventDefault(); setDraggingFiles(false); void uploadFiles([...event.dataTransfer.files]); }}>
        <ComposerAttachmentList attachments={attachments} pendingUploads={pendingUploads} removeAttachment={removeAttachment} />
        {draggingFiles && <div className="attachment-drop-hint"><Paperclip size={18} />松开即可添加附件</div>}
        <textarea aria-label="消息" onBlur={() => setConfirmedDraft(null)} onCompositionStart={() => setConfirmedDraft(null)} ref={bindTextarea} value={draft} rows={2} disabled={blocked} onChange={(event) => { rememberSteerIntent(); setResolutionMessage(null); setFeedback(null); setDismissedMenuDraft(null); setDraft(threadId, event.target.value); setCursor(event.target.selectionStart); }} onPaste={(event) => { const files = [...event.clipboardData.files]; if (files.length) { event.preventDefault(); void uploadFiles(files); } }} onSelect={(event) => setCursor(event.currentTarget.selectionStart)} onClick={(event) => setCursor(event.currentTarget.selectionStart)} onKeyUp={(event) => setCursor(event.currentTarget.selectionStart)} onKeyDown={handleKeyDown} placeholder={uncertainTurnStart ? "请先核实上一条消息是否执行" : disconnected || blocked ? undefined : teamDetail ? "只发给当前成员，成员回复会公开到群聊" : running && deliveryMode === "queue" ? "输入排队需求；可连续加入多条" : running ? "追加到当前 Turn；Slash 命令会排队执行" : compact ? "发送到侧聊" : !codexFeatures ? "输入消息；可添加图片或文件，/ 执行命令" : "输入消息；可粘贴图片或添加文件，$ 调用 Skill，/ 执行命令"} />
        <div className="composer-toolbar">
          <AccessModeSelect className="access-control" backend={backend} value={accessMode} onValueChange={(next) => { effectiveSettings.current = { ...effectiveSettings.current, accessMode: next }; setAccessMode(next); onAccessModeChange?.(next); persistAccessMode.mutate(next); }} disabled={running || blocked} />
          <div className="composer-controls">
            <div className="composer-settings" role="group" aria-label="模型设置">
              <SettingsSelect className="model-select" variant="model" ariaLabel="模型" menuLabel="选择模型" value={model} options={modelSelectOptions} placeholder="模型"
                disabled={running || blocked || memberModel.isPending} onOpen={catalog.refreshIfStale} onRefresh={() => void catalog.refetch()} refreshing={catalog.isFetching} error={catalog.error?.message ?? catalog.data?.message}
                onValueChange={next => {
                  const option = models.find(item => item.model === next || item.id === next);
                  const nextReasoning = preferredReasoningForModel(option, backend);
                  if (teamDetail) {
                    if (next !== model) memberModel.mutate({ model: next, reasoning: nextReasoning });
                    return;
                  }
                  const nextServiceTier = serviceTierForModel(option, effectiveSettings.current.serviceTier);
                  effectiveSettings.current = { ...effectiveSettings.current, model: next, reasoning: nextReasoning, serviceTier: nextServiceTier };
                  setModel(next); setReasoning(nextReasoning); setServiceTier(nextServiceTier);
                }} />
              {reasoningSelectOptions.length > 1 && <SettingsSelect className="reasoning-select" variant="reasoning" ariaLabel="Reasoning effort" menuLabel="Reasoning effort" value={reasoning} options={reasoningSelectOptions} placeholder="Reasoning"
                disabled={running || blocked || memberModel.isPending} onValueChange={next => {
                  if (teamDetail) return memberModel.mutate({ model, reasoning: next });
                  effectiveSettings.current = { ...effectiveSettings.current, reasoning: next };
                  setReasoning(next);
                }} />}
              {fastServiceTier && <button type="button" className={`service-tier-toggle ${fastMode ? "active" : ""}`} role="switch" aria-checked={fastMode} aria-label={`Fast 模式${fastMode ? "已开启" : "已关闭"}`} data-tooltip={`${fastServiceTier.name}：${fastServiceTier.description}`} disabled={running || blocked} onClick={() => { const next = fastMode ? null : fastServiceTier.id; effectiveSettings.current = { ...effectiveSettings.current, serviceTier: next }; setServiceTier(next); }}><Lightning size={16} weight={fastMode ? "fill" : "regular"} /></button>}
            </div>
            <div className="composer-actions">
              {!compact && <PromptSchedule key={threadId} threadId={threadId} />}
              <input ref={fileInput} className="attachment-input" type="file" multiple tabIndex={-1} aria-hidden="true" onChange={(event) => void uploadFiles([...(event.target.files ?? [])])} />
              <button type="button" className="attachment-picker" aria-label="添加图片或文件" data-tooltip="添加图片或文件" disabled={blocked || uploadingCount > 0 || attachments.length >= MAX_ATTACHMENTS} onClick={() => fileInput.current?.click()}>{uploadingCount > 0 ? <SpinnerGap className="spinning" size={16} /> : <Paperclip size={16} />}</button>
              <div className={`composer-running-controls ${running ? "is-active" : "is-idle"}`}>
                {supportsSteer && <button type="button" className={`delivery-mode-toggle ${deliveryMode}`} role="switch" aria-checked={deliveryMode === "queue"} aria-label={running ? `需求发送方式：${deliveryMode === "queue" ? "排队" : "Steer"}` : "需求发送方式当前不可用，没有正在运行的 Turn"} data-tooltip={running ? deliveryMode === "queue" ? "排队：当前 Turn 完成后自动发送" : "Steer：立即追加到当前 Turn" : "当前没有正在运行的 Turn"} disabled={!running} onClick={() => { const next = deliveryMode === "steer" ? "queue" : "steer"; setDeliveryMode(next); if (next === "queue") steerDraftTurnId.current = null; }}><span className="delivery-mode-track" aria-hidden="true"><span /></span></button>}
              </div>
              <button className={stopPrimaryAction ? "stop-button" : "send-button"} onPointerDown={() => { if (!stopPrimaryAction) rememberSteerIntent(); }} onClick={runPrimaryAction} disabled={primaryActionDisabled} aria-label={stopPrimaryAction ? "停止当前 Turn" : running && deliveryMode === "queue" ? "排到下一 Turn" : running ? "Steer 当前 Turn 或排队 Slash 命令" : "发送或执行命令"} data-tooltip={stopPrimaryAction ? "停止当前 Turn" : undefined}>{stopPrimaryAction ? <Square size={16} weight="fill" /> : running && deliveryMode === "queue" ? <ClockCounterClockwise size={16} weight="bold" /> : <ArrowUp size={16} weight="bold" />}</button>
            </div>
          </div>
        </div>
      </div>
    </div>
    {resolutionMessage && !resolutionMessage.startsWith("无法") && <p className="composer-resolution">{resolutionMessage}</p>}
    {confirmedDraft !== null && <p className="composer-feedback info" role="status">再按一次 Enter 发送，或点击发送按钮。Shift+Enter 换行。</p>}
    {feedback && feedback.tone !== "error" && <p className={`composer-feedback ${feedback.tone}`}>{feedback.text}</p>}
    {errorTarget && createPortal(<>
      {uploadError && <ErrorNotice key={`upload-${uploadError}`} message={uploadError} />}
      {resolutionMessage?.startsWith("无法") && <ErrorNotice key={`resolution-${resolutionMessage}`} message={resolutionMessage} onDismiss={() => setResolutionMessage(null)} />}
      {feedback?.tone === "error" && <ErrorNotice key={`feedback-${feedback.text}`} message={feedback.text} onDismiss={() => setFeedback(null)} />}
      {skills.isError && trigger?.kind === "skill" && <ErrorNotice key={`skills-${skills.errorUpdatedAt}`} message={`Skills 加载失败：${skills.error.message}`} timestamp={skills.errorUpdatedAt} />}
      {memberModel.error && <ErrorNotice key={`model-${memberModel.submittedAt}`} message={`模型设置保存失败：${memberModel.error.message}`} onDismiss={() => memberModel.reset()} />}
      {persistAccessMode.error && <ErrorNotice key={`access-${persistAccessMode.submittedAt}`} message={`权限设置保存失败：${persistAccessMode.error.message}`} onDismiss={() => persistAccessMode.reset()} />}
      {interrupt.error && <ErrorNotice key={`interrupt-${interrupt.submittedAt}`} message={`停止失败：${interrupt.error.message}`} onDismiss={() => interrupt.reset()} />}
    </>, errorTarget)}
  </div>;
}
