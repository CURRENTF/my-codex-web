import type { SessionSettings } from "./backend.js";
import type {
  BackendId, ConnectionState, Goal, ItemDeltaUiEventPayload, PendingRequestSummary, SessionItem, SessionSummary, SessionTurn, SessionTurnError,
  SideChatRuntime, SubagentRuntime, ThreadRuntime,
} from "./protocol.js";

export interface TurnUiEventPayload { turn: SessionTurn }
export interface TurnErrorUiEventPayload { turnId: string; error: SessionTurnError }
export interface ItemUiEventPayload { turnId: string; item: SessionItem; startedAtMs?: number; completedAtMs?: number; completed?: boolean }

export interface SessionSummaryUiEventPayload {
  reason: "archived" | "archived-after-reconnect" | "archived-unmaterialized" | "fork-created"
    | "goal-cleared" | "goal-loaded" | "goal-updated" | "pin-updated" | "renamed"
    | "schedule-updated" | "session-created" | "turn-completed" | "turn-started";
  name?: string | null;
  pinned?: boolean;
  scheduledPollingEnabled?: boolean;
  prefill?: string;
  summary?: SessionSummary;
}

export interface UiEventPayloads {
  "team.updated": { summary: SessionSummary };
  "account.rateLimits.updated": Record<string, never>;
  "backend.connection.changed": { state: ConnectionState; backend: BackendId; available?: boolean };
  "connection.changed": { state: ConnectionState };
  "connection.ready": { connected: true };
  "goal.cleared": { threadId: string };
  "goal.updated": { goal: Goal };
  "item.delta": ItemDeltaUiEventPayload;
  "item.upserted": ItemUiEventPayload;
  "pendingRequest.created": PendingRequestSummary;
  "pendingRequest.resolved": { id: string };
  "runtime.changed": ThreadRuntime;
  "session.settings.updated": { settings: SessionSettings };
  "session.summary.updated": SessionSummaryUiEventPayload;
  "sessions.rescanned": { completedAt: number };
  "sideChat.closed": { threadId: string };
  "sideChat.created": SideChatRuntime;
  "subagent.changed": SubagentRuntime;
  "turn.completed": TurnUiEventPayload;
  "turn.error": TurnErrorUiEventPayload;
  "turn.started": TurnUiEventPayload;
  "uncertainTurn.applied": { threadId: string };
}

export type UiEvent = {
  [Type in keyof UiEventPayloads]: {
    seq: number;
    type: Type;
    emittedAt: number;
    payload: UiEventPayloads[Type];
    threadId?: string;
    sideChatId?: string;
  };
}[keyof UiEventPayloads];
