import type { AccessMode, ConnectionState, PendingRequestSummary, SideChatRuntime, SubagentRuntime, ThreadRuntime, UiEvent, UploadedAttachment } from "@codex-web/shared-types";
import type { QueuedTurnBarrier } from "../features/composer/queued-turn-barrier";

export interface RealtimeState {
  codexConnectionState: ConnectionState;
  codexAvailable: boolean;
  connectionState: ConnectionState;
  lastEventSeq: number;
  runtimes: Record<string, ThreadRuntime>;
  sideChats: Record<string, SideChatRuntime>;
  subagents: Record<string, SubagentRuntime>;
  deltas: Record<string, string>;
  pendingRequests: Record<string, PendingRequestSummary>;
  initialize(runtimes: ThreadRuntime[], sideChats: SideChatRuntime[], deltas?: Record<string, string>, pendingRequests?: PendingRequestSummary[], connectionState?: ConnectionState, eventSeq?: number, sessionPrefills?: Record<string, string>, subagents?: SubagentRuntime[]): void;
  markDisconnected(): void;
  consume(event: UiEvent): void;
}

export interface ComposerState {
  drafts: Record<string, string>;
  pendingSubmissions: Record<string, { draft: string; clientUserMessageId: string; state: "sending" | "uncertain" }>;
  optimisticUserMessages: Record<string, OptimisticUserMessage[]>;
  injectedPrefills: Record<string, string>;
  queuedSubmissions: Record<string, QueuedSubmission[]>;
  queuedEffectiveSettings: Record<string, QueuedMessageSettings>;
  queuedTurnBarriers: Record<string, QueuedTurnBarrier>;
  setDraft(threadId: string, text: string): void;
  beginSubmission(threadId: string, draft: string, clientUserMessageId: string, attachments?: UploadedAttachment[], source?: "composer" | "queue" | "retry", delivery?: MessageDelivery): void;
  acceptSubmission(threadId: string): void;
  markSubmissionUncertain(threadId: string): void;
  finishSubmission(threadId: string, outcome: "applied" | "failed", error?: string): void;
  reconcileOptimisticUserMessages(threadId: string, confirmedClientIds: readonly string[]): void;
  restorePrefill(threadId: string, text: string): void;
  enqueueSubmission(threadId: string, submission: QueuedSubmission): void;
  applyQueuedSettings(threadId: string, settings: QueuedMessageSettings): void;
  setQueuedTurnBarrier(threadId: string, barrier: QueuedTurnBarrier | null): void;
  removeQueuedSubmission(threadId: string, clientRequestId: string, preserveOptimistic?: boolean): void;
}

export interface OptimisticUserMessage {
  clientUserMessageId: string;
  delivery?: MessageDelivery;
  error?: string;
  text: string;
  attachments?: UploadedAttachment[];
  state: "sending" | "queued" | "uncertain" | "failed";
}

export interface QueuedSlashCommand {
  raw: string;
  clientRequestId: string;
  createdAt: number;
}

export interface QueuedUserMessage {
  text: string;
  attachments?: UploadedAttachment[];
  skillNames: string[];
  model: string;
  reasoning: string;
  serviceTier: string | null;
  accessMode: AccessMode;
  clientRequestId: string;
  clientUserMessageId: string;
  createdAt: number;
}

export type QueuedMessageSettings = Pick<QueuedUserMessage, "model" | "reasoning" | "serviceTier" | "accessMode">;
export type MessageDelivery = QueuedMessageSettings & { skillNames: string[]; expectedTurnId: string | null };
export type QueuedSubmission = ({ kind: "command" } & QueuedSlashCommand) | ({ kind: "message" } & QueuedUserMessage);

export type AppStore = RealtimeState & ComposerState;
