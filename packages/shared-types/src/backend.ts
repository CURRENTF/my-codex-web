import type {
  AccessMode, BackendId, ContextUsage, Goal, ItemDeltaUiEventPayload, PendingRequestSummary, RuntimeState, SessionItem, SessionThread,
  SessionTurn, SessionTurnError, SubagentAgentStatus, SubagentDescriptor,
} from "./protocol.js";

export interface ListSessionsInput {
  cursor?: string | null;
  limit?: number;
  sortDirection?: "asc" | "desc";
  cwd?: string | string[];
  searchTerm?: string;
  archived?: boolean;
}

export interface SessionSettings {
  backend?: BackendId;
  model: string | null;
  reasoning: string | null;
  serviceTier?: string | null;
  accessMode: AccessMode;
}

export interface ResumedSession {
  thread: SessionThread;
  settings: SessionSettings;
}

export interface ListedSession {
  id: string; preview: string; name: string | null; cwd: string; sourceKind: string;
  createdAt: number; updatedAt: number; forkedFromId: string | null; threadSource?: string | null;
}

export interface ListedSubagent extends SubagentDescriptor {
  state: RuntimeState;
  activeFlags: string[];
  agentStatus: SubagentAgentStatus;
}

export interface GoalUpdate {
  threadId: string; objective?: string; status?: "active" | "paused" | "blocked" | "usageLimited" | "budgetLimited" | "complete"; tokenBudget?: number | null;
}

export interface SkillReference {
  name: string;
  path: string;
}

export interface AttachmentReference {
  kind: "image" | "file";
  name: string;
  path: string;
}

export interface AdapterPendingRequest {
  id: string;
  threadId?: string;
  summary: PendingRequestSummary;
}

export type ReviewTarget =
  | { type: "uncommittedChanges" }
  | { type: "baseBranch"; branch: string }
  | { type: "commit"; sha: string; title: string | null }
  | { type: "custom"; instructions: string };

export interface SubagentToolUpdate {
  parentThreadId: string;
  receiverThreadIds: string[];
  spawn: boolean;
  prompt: string | null;
  model: string | null;
  reasoning: string | null;
  agentsStates: Record<string, { status: SubagentAgentStatus; message: string | null }>;
}

export interface SubagentActivity {
  type: "subAgentActivity";
  id: string;
  kind: "started" | "interacted" | "interrupted" | "completed";
  agentThreadId: string;
  agentPath: string;
}

export type AdapterEvent =
  | { type: "threadNotice"; threadId: string; item: Extract<SessionItem, { type: "nativeMessage" }> }
  | { type: "threadStarted"; threadId: string; thread: SessionThread; threadSource?: string; parentThreadId?: string; subagent?: SubagentDescriptor }
  | { type: "threadStatusChanged"; threadId: string; status: "active" | "idle" | "notLoaded" | "systemError"; activeFlags: string[] }
  | { type: "turnStarted" | "turnCompleted"; threadId: string; turn: SessionTurn }
  | { type: "turnError"; threadId: string; turnId: string; error: SessionTurnError }
  | { type: "itemUpserted"; threadId: string; turnId: string; item: SessionItem; completed: boolean; startedAtMs?: number; completedAtMs?: number; subagentUpdate?: SubagentToolUpdate; subagentActivity?: SubagentActivity }
  | { type: "itemDelta"; threadId: string; turnId?: string; delta: ItemDeltaUiEventPayload }
  | { type: "goalUpdated"; threadId: string; goal: Goal }
  | { type: "goalCleared"; threadId: string }
  | { type: "tokenUsageUpdated"; threadId: string; contextUsage?: ContextUsage; totalUsage?: TokenTotals }
  | { type: "settingsUpdated"; threadId: string; settings: SessionSettings }
  | { type: "nameUpdated"; threadId: string; name?: string }
  | { type: "backgroundTasksChanged"; threadId: string; count: number }
  | { type: "serverRequestResolved"; requestId: string };

export interface TokenTotals { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number; outputTokens: number }
