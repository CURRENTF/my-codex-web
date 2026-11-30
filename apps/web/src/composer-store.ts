import type { StateCreator } from "zustand";
import type { AppStore, ComposerState, OptimisticUserMessage } from "./store-types";
import {
  initialQueuedEffectiveSettings, initialQueuedSubmissions, initialQueuedTurnBarriers,
  persistQueuedEffectiveSettings, persistQueuedSubmissions, persistQueuedTurnBarriers,
} from "./queued-submission-storage";

const initialQueuedOptimisticMessages = Object.fromEntries(Object.entries(initialQueuedSubmissions).flatMap(([threadId, queue]) => {
  const messages = queue.flatMap((submission): OptimisticUserMessage[] => submission.kind === "message" ? [{
    clientUserMessageId: submission.clientUserMessageId,
    text: submission.text,
    ...(submission.attachments?.length ? { attachments: submission.attachments } : {}),
    state: "queued",
  }] : []);
  return messages.length ? [[threadId, messages]] : [];
}));

function withoutOptimisticMessages(
  messagesByThread: Record<string, OptimisticUserMessage[]>,
  threadId: string,
  clientIds: readonly string[],
): Record<string, OptimisticUserMessage[]> {
  const messages = messagesByThread[threadId];
  if (!messages?.length || !clientIds.length) return messagesByThread;
  const confirmed = new Set(clientIds);
  const remaining = messages.filter((message) => !confirmed.has(message.clientUserMessageId));
  if (remaining.length === messages.length) return messagesByThread;
  const next = { ...messagesByThread };
  if (remaining.length) next[threadId] = remaining;
  else delete next[threadId];
  return next;
}

export const createComposerSlice: StateCreator<AppStore, [], [], ComposerState> = (set) => ({
  drafts: {},
  pendingSubmissions: {},
  optimisticUserMessages: initialQueuedOptimisticMessages,
  injectedPrefills: {},
  queuedSubmissions: initialQueuedSubmissions,
  queuedEffectiveSettings: initialQueuedEffectiveSettings,
  queuedTurnBarriers: initialQueuedTurnBarriers,
  setDraft: (threadId, text) => set((state) => {
    const injectedPrefills = { ...state.injectedPrefills };
    delete injectedPrefills[threadId];
    return { drafts: { ...state.drafts, [threadId]: text }, injectedPrefills };
  }),
  beginSubmission: (threadId, draft, clientUserMessageId, attachments = []) => set((state) => {
    const currentMessages = state.optimisticUserMessages[threadId] ?? [];
    const optimisticMessage: OptimisticUserMessage = { clientUserMessageId, text: draft.trim(), ...(attachments.length ? { attachments } : {}), state: "sending" };
    const existingIndex = currentMessages.findIndex((message) => message.clientUserMessageId === clientUserMessageId);
    const nextMessages = [...currentMessages];
    if (existingIndex < 0) nextMessages.push(optimisticMessage);
    else nextMessages[existingIndex] = optimisticMessage;
    return {
      pendingSubmissions: {
        ...state.pendingSubmissions,
        [threadId]: { draft, clientUserMessageId, state: "sending" },
      },
      optimisticUserMessages: { ...state.optimisticUserMessages, [threadId]: nextMessages },
    };
  }),
  acceptSubmission: (threadId) => set((state) => {
    const pending = state.pendingSubmissions[threadId];
    if (!pending) return state;
    const pendingSubmissions = { ...state.pendingSubmissions };
    const drafts = { ...state.drafts };
    delete pendingSubmissions[threadId];
    if (drafts[threadId] === pending.draft) delete drafts[threadId];
    const messages = state.optimisticUserMessages[threadId];
    const optimisticUserMessages = messages?.some((message) => message.clientUserMessageId === pending.clientUserMessageId)
      ? {
          ...state.optimisticUserMessages,
          [threadId]: messages.map((message) => message.clientUserMessageId === pending.clientUserMessageId
            ? { ...message, state: "queued" as const }
            : message),
        }
      : state.optimisticUserMessages;
    return { pendingSubmissions, drafts, optimisticUserMessages };
  }),
  markSubmissionUncertain: (threadId) => set((state) => {
    const pending = state.pendingSubmissions[threadId];
    return pending ? {
      pendingSubmissions: {
        ...state.pendingSubmissions,
        [threadId]: { ...pending, state: "uncertain" },
      },
      optimisticUserMessages: {
        ...state.optimisticUserMessages,
        [threadId]: (state.optimisticUserMessages[threadId] ?? []).map((message) => message.clientUserMessageId === pending.clientUserMessageId
          ? { ...message, state: "uncertain" as const }
          : message),
      },
    } : state;
  }),
  markSubmissionRetryReady: (threadId, clientUserMessageId) => set((state) => {
    const pending = state.pendingSubmissions[threadId];
    if (!pending) return state;
    return {
      pendingSubmissions: {
        ...state.pendingSubmissions,
        [threadId]: {
          ...pending,
          ...(clientUserMessageId ? { clientUserMessageId } : {}),
          state: "retryReady",
        },
      },
      optimisticUserMessages: withoutOptimisticMessages(
        state.optimisticUserMessages,
        threadId,
        [pending.clientUserMessageId, ...(clientUserMessageId ? [clientUserMessageId] : [])],
      ),
    };
  }),
  finishSubmission: (threadId, clearDraft, returnToQueue = false) => set((state) => {
    const pending = state.pendingSubmissions[threadId];
    if (!pending) return state;
    const pendingSubmissions = { ...state.pendingSubmissions };
    const drafts = { ...state.drafts };
    delete pendingSubmissions[threadId];
    if (clearDraft && drafts[threadId] === pending.draft) delete drafts[threadId];
    return {
      pendingSubmissions,
      drafts,
      optimisticUserMessages: returnToQueue
        ? {
            ...state.optimisticUserMessages,
            [threadId]: (state.optimisticUserMessages[threadId] ?? []).map((message) => message.clientUserMessageId === pending.clientUserMessageId
              ? { ...message, state: "queued" as const }
              : message),
          }
        : withoutOptimisticMessages(state.optimisticUserMessages, threadId, [pending.clientUserMessageId]),
    };
  }),
  reconcileOptimisticUserMessages: (threadId, confirmedClientIds) => set((state) => {
    const optimisticUserMessages = withoutOptimisticMessages(state.optimisticUserMessages, threadId, confirmedClientIds);
    return optimisticUserMessages === state.optimisticUserMessages ? state : { optimisticUserMessages };
  }),
  restorePrefill: (threadId, text) => set((state) => {
    if (!text || Object.hasOwn(state.drafts, threadId)) return state;
    return {
      drafts: { ...state.drafts, [threadId]: text },
      injectedPrefills: { ...state.injectedPrefills, [threadId]: text },
    };
  }),
  enqueueSubmission: (threadId, submission) => set((state) => {
    const currentQueue = state.queuedSubmissions[threadId] ?? [];
    const existingIndex = currentQueue.findIndex((candidate) => candidate.clientRequestId === submission.clientRequestId);
    const nextQueue = [...currentQueue];
    if (existingIndex < 0) nextQueue.push(submission);
    else nextQueue[existingIndex] = submission;
    const queuedSubmissions = { ...state.queuedSubmissions, [threadId]: nextQueue };
    persistQueuedSubmissions(queuedSubmissions);
    if (submission.kind === "command") return { queuedSubmissions };
    const currentMessages = state.optimisticUserMessages[threadId] ?? [];
    const queuedOptimisticMessage: OptimisticUserMessage = {
      clientUserMessageId: submission.clientUserMessageId,
      text: submission.text,
      ...((submission.attachments?.length ?? 0) ? { attachments: submission.attachments } : {}),
      state: "queued",
    };
    const existingMessageIndex = currentMessages.findIndex((candidate) => candidate.clientUserMessageId === submission.clientUserMessageId);
    const nextMessages = [...currentMessages];
    if (existingMessageIndex < 0) nextMessages.push(queuedOptimisticMessage);
    else nextMessages[existingMessageIndex] = queuedOptimisticMessage;
    return {
      queuedSubmissions,
      optimisticUserMessages: { ...state.optimisticUserMessages, [threadId]: nextMessages },
    };
  }),
  applyQueuedSettings: (threadId, settings) => set((state) => {
    const currentQueue = state.queuedSubmissions[threadId];
    if (!currentQueue?.length) return state;
    const queuedSubmissions = { ...state.queuedSubmissions, [threadId]: currentQueue.map((submission) => submission.kind === "message" ? { ...submission, ...settings } : submission) };
    const queuedEffectiveSettings = { ...state.queuedEffectiveSettings, [threadId]: settings };
    persistQueuedSubmissions(queuedSubmissions);
    persistQueuedEffectiveSettings(queuedEffectiveSettings);
    return { queuedSubmissions, queuedEffectiveSettings };
  }),
  setQueuedTurnBarrier: (threadId, barrier) => set((state) => {
    const queuedTurnBarriers = { ...state.queuedTurnBarriers };
    if (barrier) queuedTurnBarriers[threadId] = barrier;
    else delete queuedTurnBarriers[threadId];
    persistQueuedTurnBarriers(queuedTurnBarriers);
    return { queuedTurnBarriers };
  }),
  removeQueuedSubmission: (threadId, clientRequestId, preserveOptimistic = false) => set((state) => {
    const currentQueue = state.queuedSubmissions[threadId] ?? [];
    const current = currentQueue.find((submission) => submission.clientRequestId === clientRequestId);
    if (!current) return state;
    const remaining = currentQueue.filter((submission) => submission.clientRequestId !== clientRequestId);
    const queuedSubmissions = { ...state.queuedSubmissions };
    if (remaining.length) queuedSubmissions[threadId] = remaining;
    else delete queuedSubmissions[threadId];
    const queuedEffectiveSettings = { ...state.queuedEffectiveSettings };
    if (!remaining.length) delete queuedEffectiveSettings[threadId];
    const queuedTurnBarriers = { ...state.queuedTurnBarriers };
    if (!remaining.length) delete queuedTurnBarriers[threadId];
    persistQueuedSubmissions(queuedSubmissions);
    persistQueuedEffectiveSettings(queuedEffectiveSettings);
    persistQueuedTurnBarriers(queuedTurnBarriers);
    return {
      queuedSubmissions,
      queuedEffectiveSettings,
      queuedTurnBarriers,
      optimisticUserMessages: current.kind === "command" || preserveOptimistic
        ? state.optimisticUserMessages
        : withoutOptimisticMessages(state.optimisticUserMessages, threadId, [current.clientUserMessageId]),
    };
  }),
});
