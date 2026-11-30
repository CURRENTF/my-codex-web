import { useCallback, useEffect, useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { RuntimeState, SessionTurn } from "@codex-web/shared-types";
import { api, endpoints } from "../lib/api";
import { parseSlashCommand } from "../features/composer/composer-commands";
import { refreshProjectAvailabilityAfterError } from "../lib/project-refresh";
import { advanceQueuedTurnBarrier, isQueuedTimelineSettled } from "../features/composer/queued-turn-barrier";
import { useAppStore, type QueuedMessageSettings, type QueuedSubmission } from "../state/store";

export type Feedback = { tone: "success" | "error" | "info"; text: string };
export type SlashCommandExecutionResult = { turnId?: string; queuedSettings?: QueuedMessageSettings };

export function useQueuedSubmissions({
  threadId, runtimeState, activeTurnId, latestTurnId, latestTurnStatus, running, blocked,
  queuedCommandPendingId, setQueuedCommandPendingId, executeSlashCommand, setFeedback, apiErrorCode,
}: {
  threadId: string;
  runtimeState: RuntimeState;
  activeTurnId?: string;
  latestTurnId: string | null;
  latestTurnStatus: SessionTurn["status"] | null;
  running: boolean;
  blocked: boolean;
  queuedCommandPendingId: string | null;
  setQueuedCommandPendingId(id: string | null): void;
  executeSlashCommand(raw: string, clientRequestId: string): Promise<SlashCommandExecutionResult>;
  setFeedback(feedback: Feedback | null): void;
  apiErrorCode(error: unknown): unknown;
}) {
  const queryClient = useQueryClient();
  const pendingSubmission = useAppStore((state) => state.pendingSubmissions[threadId]);
  const beginSubmission = useAppStore((state) => state.beginSubmission);
  const acceptSubmission = useAppStore((state) => state.acceptSubmission);
  const markSubmissionUncertain = useAppStore((state) => state.markSubmissionUncertain);
  const finishSubmission = useAppStore((state) => state.finishSubmission);
  const storedQueuedSubmissions = useAppStore((state) => state.queuedSubmissions[threadId]);
  const queuedTurnBarrier = useAppStore((state) => state.queuedTurnBarriers[threadId] ?? null);
  const queuedSubmissions = storedQueuedSubmissions ?? [];
  const queuedSubmission = queuedSubmissions[0];
  const queuedUserMessage = queuedSubmission?.kind === "message" ? queuedSubmission : undefined;
  const enqueueSubmission = useAppStore((state) => state.enqueueSubmission);
  const applyQueuedSettings = useAppStore((state) => state.applyQueuedSettings);
  const setStoredQueuedTurnBarrier = useAppStore((state) => state.setQueuedTurnBarrier);
  const removeQueuedSubmission = useAppStore((state) => state.removeQueuedSubmission);

  const sendQueuedMessage = useMutation({ mutationFn: async (message: Extract<QueuedSubmission, { kind: "message" }>) => {
    beginSubmission(threadId, message.text, message.clientUserMessageId, message.attachments ?? []);
    return api<{ turn: { id: string } }>(`/api/sessions/${threadId}/turns`, {
      method: "POST",
      body: JSON.stringify({
        text: message.text,
        skillNames: message.skillNames,
        attachmentIds: (message.attachments ?? []).map((attachment) => attachment.id),
        model: message.model,
        reasoning: message.reasoning,
        serviceTier: message.serviceTier,
        accessMode: message.accessMode,
        clientRequestId: message.clientRequestId,
        clientUserMessageId: message.clientUserMessageId,
      }),
    });
  }, onSuccess: (result: { turn: { id: string } }, message) => {
    setStoredQueuedTurnBarrier(threadId, { clientRequestId: message.clientRequestId, previousLatestTurnId: latestTurnId, turnId: result.turn.id });
    acceptSubmission(threadId); removeQueuedSubmission(threadId, message.clientRequestId, true); setFeedback(null);
    void queryClient.invalidateQueries({ queryKey: ["sessions"] });
  }, onError: (error, message) => {
    if (apiErrorCode(error) === "operation_uncertain") {
      markSubmissionUncertain(threadId);
      setFeedback({ tone: "info", text: "排队需求的发送结果尚未确认；请先核实，系统不会自动重复发送。" });
      return;
    }
    finishSubmission(threadId, false, true); enqueueSubmission(threadId, message);
    setFeedback({ tone: "error", text: `排队需求发送失败：${error.message}` });
    void refreshProjectAvailabilityAfterError(error, (queryKey) => queryClient.invalidateQueries({ queryKey }));
  } });

  const lastAttemptedQueuedId = useRef<string | null>(null);
  useEffect(() => {
    if (!queuedSubmission || !activeTurnId || queuedTurnBarrier) return;
    setStoredQueuedTurnBarrier(threadId, { clientRequestId: queuedSubmission.clientRequestId, previousLatestTurnId: latestTurnId, turnId: activeTurnId });
  }, [activeTurnId, latestTurnId, queuedSubmission, queuedTurnBarrier, setStoredQueuedTurnBarrier, threadId]);
  useEffect(() => {
    if (!queuedTurnBarrier) return;
    const next = advanceQueuedTurnBarrier(queuedTurnBarrier, { runtimeState, activeTurnId, latestTurnId, latestTurnStatus });
    if (next !== queuedTurnBarrier) setStoredQueuedTurnBarrier(threadId, next);
  }, [activeTurnId, latestTurnId, latestTurnStatus, queuedTurnBarrier, runtimeState, setStoredQueuedTurnBarrier, threadId]);
  const runQueuedSubmission = useCallback(async () => {
    if (!queuedSubmission || running || blocked || pendingSubmission || queuedTurnBarrier || sendQueuedMessage.isPending || queuedCommandPendingId || lastAttemptedQueuedId.current === queuedSubmission.clientRequestId) return;
    if (!isQueuedTimelineSettled(null, { latestTurnId, latestTurnStatus })) return;
    lastAttemptedQueuedId.current = queuedSubmission.clientRequestId;
    if (queuedSubmission.kind === "message") { sendQueuedMessage.mutate(queuedSubmission); return; }
    setQueuedCommandPendingId(queuedSubmission.clientRequestId);
    try {
      const parsed = parseSlashCommand(queuedSubmission.raw);
      const startsTurn = parsed?.name === "compact" || parsed?.name === "review";
      const result = await executeSlashCommand(queuedSubmission.raw, queuedSubmission.clientRequestId);
      if (result.queuedSettings) applyQueuedSettings(threadId, result.queuedSettings);
      if (startsTurn) {
        setStoredQueuedTurnBarrier(threadId, { clientRequestId: queuedSubmission.clientRequestId, previousLatestTurnId: latestTurnId, ...(result.turnId ? { turnId: result.turnId } : {}) });
        void queryClient.invalidateQueries({ queryKey: ["session", threadId] });
      }
      removeQueuedSubmission(threadId, queuedSubmission.clientRequestId);
    } catch (error) {
      setFeedback({ tone: "error", text: error instanceof Error ? error.message : "排队命令执行失败。" });
    } finally {
      setQueuedCommandPendingId(null);
    }
  }, [applyQueuedSettings, blocked, executeSlashCommand, latestTurnId, latestTurnStatus, pendingSubmission, queryClient, queuedCommandPendingId, queuedSubmission, queuedTurnBarrier, removeQueuedSubmission, running, sendQueuedMessage, setStoredQueuedTurnBarrier, threadId]);
  useEffect(() => { void runQueuedSubmission(); }, [runQueuedSubmission]);
  useEffect(() => { if (!queuedSubmission) lastAttemptedQueuedId.current = null; }, [queuedSubmission]);

  const waitForActiveTurn = (submission: QueuedSubmission) => {
    if (activeTurnId && !queuedTurnBarrier) {
      setStoredQueuedTurnBarrier(threadId, { clientRequestId: submission.clientRequestId, previousLatestTurnId: latestTurnId, turnId: activeTurnId });
    }
  };

  const cancelQueuedSubmission = (submission: QueuedSubmission) => {
    if (submission.clientRequestId === queuedSubmission?.clientRequestId) {
      lastAttemptedQueuedId.current = null;
      sendQueuedMessage.reset();
    }
    removeQueuedSubmission(threadId, submission.clientRequestId);
    if (submission.kind === "message") void Promise.all((submission.attachments ?? []).map((attachment) => endpoints.removeAttachment(attachment.id).catch(() => undefined)));
  };
  const queuedSubmissionSummary = (submission: QueuedSubmission) => submission.kind === "command"
    ? submission.raw
    : submission.text || (submission.attachments ?? []).map((attachment) => attachment.name).join("、");
  const queuedSubmissionStatus = (submission: QueuedSubmission, index: number) => {
    if (index > 0) return "等待前面的队列项";
    if (queuedTurnBarrier) return queuedTurnBarrier.turnId ? "等待当前 Turn 完成" : "正在同步 Turn 状态";
    if (submission.kind === "message" && sendQueuedMessage.isPending) return "正在发送下一 Turn";
    if (submission.kind === "command" && queuedCommandPendingId === submission.clientRequestId) return "正在执行";
    if (lastAttemptedQueuedId.current === submission.clientRequestId && !running) return submission.kind === "message" ? "发送失败，可重试" : "执行失败，可重试";
    return running ? submission.kind === "message" ? "将在当前 Turn 完成后自动发送" : "将在当前 Turn 完成后自动执行" : "正在等待执行";
  };

  const retryQueuedSubmission = () => {
    lastAttemptedQueuedId.current = null;
    sendQueuedMessage.reset();
    void runQueuedSubmission();
  };

  const queuedRows = queuedSubmissions.map((submission, index) => {
    const pending = index === 0 && (sendQueuedMessage.isPending || queuedCommandPendingId === submission.clientRequestId);
    return {
      submission,
      pending,
      canRetry: index === 0 && !running && !pending && !queuedTurnBarrier && lastAttemptedQueuedId.current === submission.clientRequestId,
      summary: queuedSubmissionSummary(submission),
      status: queuedSubmissionStatus(submission, index),
    };
  });

  return {
    queuedUserMessage, queuedRows, sendingQueuedMessage: sendQueuedMessage.isPending,
    enqueueSubmission, waitForActiveTurn, removeQueuedSubmission, cancelQueuedSubmission, retryQueuedSubmission,
  };
}
