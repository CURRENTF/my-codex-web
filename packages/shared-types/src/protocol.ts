export type AccessMode = "fullAccess" | "workspaceWrite" | "readOnly";

export const BACKEND_IDS = ["codex", "pi", "agy"] as const;
export type BackendId = typeof BACKEND_IDS[number];
export const BACKEND_LABELS: Record<BackendId, string> = { codex: "Codex", pi: "pi", agy: "agy" };
export function backendCapabilities(backend: BackendId) {
  return { codexFeatures: backend === "codex", steer: true, compact: backend !== "agy", fork: backend !== "pi", sideChat: backend !== "pi", usage: backend === "codex" || backend === "agy" };
}
export interface BackendOption {
  id: BackendId;
  name: string;
  available: boolean;
  connected?: boolean;
  message?: string;
  models: ModelOption[];
}
export function sessionBackend(threadId: string): BackendId { return threadId.startsWith("pi:") ? "pi" : threadId.startsWith("agy:") ? "agy" : "codex"; }

export type ConnectionState = "connected" | "connecting" | "disconnected";

export type RuntimeState =
  | "idle"
  | "running"
  | "waitingForInput"
  | "justFinished"
  | "interrupted"
  | "failed"
  | "disconnected";

export interface Project {
  id: string;
  name: string;
  rootPath: string;
  canonicalPath: string;
  orderIndex: number;
  defaultModel: string | null;
  defaultReasoning: string | null;
  defaultAccessMode: AccessMode;
  createdAt: number;
  lastOpenedAt: number | null;
  available: boolean;
}

export interface TeamMember {
  backend: BackendId;
  threadId: string;
  name?: string;
  sourceThreadId?: string;
  forkTurnId?: string;
}

export function teamMemberName(member: TeamMember): string {
  return member.name || BACKEND_LABELS[member.backend];
}

export function teamMention(members: TeamMember[], text: string) {
  if (!text.startsWith("@")) return undefined;
  const input = text.slice(1).toLowerCase();
  // Titles can contain spaces or share a prefix. Prefer the longest complete name.
  return members.filter(m => {
    const name = teamMemberName(m).toLowerCase();
    return input.startsWith(name) && (!input[name.length] || /[\s，,：:]/.test(input[name.length]!));
  }).sort((a, b) => teamMemberName(b).length - teamMemberName(a).length)[0];
}

export function teamMemberNameError(names: string[]) {
  const trimmed = names.map(name => name.trim().toLowerCase());
  if (trimmed.some(name => !name)) return "请填写群内名称";
  if (trimmed.some(name => name.startsWith("@") || /[\r\n」]/.test(name))) return "群内名称不能以 @ 开头，也不能包含换行或右引号 」";
  if (new Set(trimmed).size !== trimmed.length) return "群内成员名不能重复";
}

export interface TeamMessage {
  id: string;
  // Member thread IDs, or "user" / "system". Older messages used backend IDs.
  sender: string;
  senderName?: string;
  text: string;
  createdAt: number;
  target?: string;
  progress?: boolean;
  deliveries?: TeamDelivery[];
}

export interface TeamDelivery {
  threadId: string;
  clientId: string | null;
  status: "queued" | "sending" | "accepted" | "failed" | "unknown" | "cancelled";
}

export function isTeamSilence(text: string): boolean {
  return /^(?:静默|「静默」)$/.test(text.trim());
}

export const TEAM_MESSAGE_SEPARATOR = "\n[群聊消息]\n";
export const TEAM_BATCH_SEPARATOR = "\n[群聊消息 JSON]\n";
export const TEAM_DIRECT_SEPARATOR = "\n[用户追加消息]\n";

export interface SessionSummary {
  members?: TeamMember[];
  backend?: BackendId;
  threadId: string;
  projectId: string;
  title: string;
  preview: string;
  cwd: string;
  sourceKind: string;
  createdAt: number;
  updatedAt: number;
  origin: "discovered" | "created" | "forked" | "manual";
  parentThreadId: string | null;
  forkTurnId: string | null;
  forkSourceTitle: string | null;
  forkTurnNumber: number | null;
  turnCount?: number;
  runtimeState: RuntimeState;
  hasGoal: boolean;
  pinned: boolean;
  scheduledPollingEnabled?: boolean;
}

export interface ThreadRuntime {
  threadId: string;
  activeTurnId?: string;
  uncertainTurnStart?: boolean;
  state: RuntimeState;
  activeFlags: string[];
  pendingRequestIds: string[];
  backgroundTaskCount?: number;
  contextUsage?: ContextUsage;
  lastCompletedAt?: number;
  lastTerminalStatus?: "completed" | "interrupted" | "failed";
}

export type SubagentContextMode = "forked" | "isolated" | "unknown";
export type SubagentSourceKind = "threadSpawn" | "review" | "compact" | "memoryConsolidation" | "other" | "unknown";
export type SubagentAgentStatus = "pendingInit" | "running" | "interrupted" | "completed" | "errored" | "shutdown" | "notFound" | "notLoaded";

export interface SubagentDescriptor {
  threadId: string;
  parentThreadId: string;
  forkedFromId: string | null;
  contextMode: SubagentContextMode;
  sourceKind: SubagentSourceKind;
  depth: number | null;
  agentPath: string | null;
  agentNickname: string | null;
  agentRole: string | null;
  createdAt: number;
}

export interface SubagentRuntime extends ThreadRuntime, SubagentDescriptor {
  requestedModel: string | null;
  requestedReasoning: string | null;
  model: string | null;
  reasoning: string | null;
  prompt: string | null;
  agentStatus?: SubagentAgentStatus;
  statusMessage?: string | null;
}

export interface SessionCost {
  threadId: string;
  status: "available" | "unavailable" | "unsupported";
  source?: "codex" | "tokens" | "pi" | "agy";
  notes?: string[];
  pricingDate?: string;
  unavailableReason?: "noUsage" | "missingPricing" | "incompleteUsage";
  /** Some recorded usage groups could not be priced. */
  partial?: boolean;
  /** Decimal USD, before display rounding. */
  estimatedUsd: string | null;
  groups: Array<{
    model: string | null;
    reasoningEffort: string | null;
    speed: string | null;
    inputTokens: string | null;
    cachedInputTokens: string | null;
    outputTokens: string | null;
    cacheWriteInputTokens?: string | null;
  }>;
}

export interface ContextUsage {
  usedTokens: number;
  maxTokens: number | null;
}

export interface SideChatRuntime extends ThreadRuntime {
  parentThreadId: string;
  anchorTurnId?: string;
  createdAt: number;
}

export interface PendingRequestSummary {
  id: string;
  method: string;
  params: {
    type: "userInput";
    /** Missing on older Web servers; treat as blocking. */
    isBlocking?: boolean;
    questions: Array<{
      id: string;
      header: string;
      question: string;
      isOther: boolean;
      isSecret: boolean;
      options: Array<{ label: string; description: string }> | null;
    }>;
    autoResolutionMs: number | null;
  } | {
    type: "elicitation";
    mode: "form" | "openai/form" | "url";
    serverName: string;
    message: string;
    url: string | null;
    fields: Array<{
      id: string;
      title: string;
      description: string;
      valueType: "string" | "number" | "integer" | "boolean" | "singleSelect" | "multiSelect";
      required: boolean;
      options: Array<{ value: string; label: string }> | null;
      defaultValue: string | string[] | boolean | number | null;
    }>;
  } | null;
}

export interface Goal {
  threadId: string;
  objective: string;
  status: "active" | "paused" | "blocked" | "usageLimited" | "budgetLimited" | "complete";
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

export interface UploadedAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: "image" | "file";
  url: string;
}

export interface UserMessagePart {
  type: string;
  text?: string;
  path?: string;
  name?: string;
  url?: string;
  displayUrl?: string;
  downloadUrl?: string;
}

export interface AsyncUserInputQuestion {
  title: string;
  options?: string[];
  multiSelect?: boolean;
}

export interface NativeMessage {
  type: "nativeMessage";
  id: string;
  source: BackendId;
  nativeType: string;
  level: "info" | "warning" | "error" | "unknown";
  text?: string;
  details: string;
}

export type SessionItem =
  | NativeMessage
  | { type: "userMessage"; id: string; clientId?: string | null; content: UserMessagePart[]; teamSource?: { kind: "user" } | { kind: "member"; name: string; memberIndex?: number } }
  | { type: "agentMessage"; id: string; text: string; phase?: string; delivery?: "async"; questions?: AsyncUserInputQuestion[]; localImageUrls?: Record<string, string>; localPathUrls?: Record<string, string>; localPathKinds?: Record<string, "file" | "directory"> }
  | { type: "reasoning"; id: string; summary: string[] }
  | { type: "plan"; id: string; text: string }
  | { type: "commandExecution"; id: string; command: string; cwd: string; status: string; aggregatedOutput: string | null; exitCode: number | null; durationMs: number | null }
  | { type: "fileChange"; id: string; changes: Array<{ path: string; kind: string; diff?: string }>; status: string }
  | { type: "mcpToolCall"; id: string; server: string; tool: string; status: string; durationMs: number | null; details?: string }
  | { type: "imageView"; id: string; path: string; displayUrl?: string }
  | { type: "imageGeneration"; id: string; status: string; result: string; revisedPrompt: string | null; savedPath: string | null; displayUrl?: string }
  | { type: "genericToolCall"; id: string; title: string; status: string; details?: string };

export interface SessionTurnError {
  /** Last observed item when the error arrived; null means before the first item. Absent for legacy history. */
  afterItemId?: string | null;
  /** Error notification time in milliseconds; absent in untimed historical snapshots. */
  occurredAt?: number;
  message: string;
  code: string | null;
  httpStatusCode: number | null;
  additionalDetails: string | null;
  willRetry: boolean;
}

export interface SessionTurn {
  id: string;
  status: "completed" | "interrupted" | "failed" | "inProgress";
  errors?: SessionTurnError[];
  items: SessionItem[];
  startedAt: number | null;
  completedAt: number | null;
  durationMs: number | null;
}

export interface SessionThread {
  id: string;
  preview: string;
  name: string | null;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  ephemeral: boolean;
  forkedFromId: string | null;
  turns: SessionTurn[];
}

export interface ItemDeltaUiEventPayload { itemId: string; delta: string; kind: "agentMessage" | "plan" | "reasoningSummary" | "commandOutput" }

export interface ModelOption {
  id: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  defaultReasoning: string;
  supportedReasoning: Array<{ effort: string; description?: string }>;
  serviceTiers: Array<{ id: string; name: string; description: string }>;
  defaultServiceTier: string | null;
  inputModalities: string[];
}

export interface SkillOption {
  name: string;
  description: string;
  path: string;
  scope: "user" | "repo" | "system" | "admin";
}

export interface AccountRateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

export interface AccountRateLimits {
  status: "available" | "unsupported" | "unavailable";
  limits: Array<{
    id: string;
    name: string | null;
    planType?: string | null;
    credits?: { balance: string | null; unlimited: boolean } | null;
    primary: AccountRateLimitWindow | null;
    secondary: AccountRateLimitWindow | null;
  }>;
}

export interface MachineMetrics {
  sampledAt: string;
  hostname: string;
  cpu: { utilizationPercent: number | null; logicalCores: number; powerWatts: number | null };
  memory: { usedBytes: number; totalBytes: number };
  gpuStatus: "available" | "stale" | "unavailable";
  gpuSampledAt?: string;
  gpuUnavailableReason?: "not-found" | "query-failed" | "no-devices";
  gpus: Array<{ id: string; name: string; utilizationPercent: number | null; memoryUsedMiB: number | null; memoryTotalMiB: number | null; powerWatts: number | null; powerLimitWatts: number | null }>;
}

export interface Preferences {
  sidebarMode: "recent" | "projects";
  sortDirection: "asc" | "desc";
  sideChatWidth: number;
  lastProjectId: string | null;
  lastThreadId: string | null;
  fullAccessNoticeSeenProjects: string[];
}

export interface BootstrapPayload {
  backends?: BackendOption[];
  eventSeq: number;
  connection: { state: ConnectionState; codexVersion: string | null };
  authReady: boolean;
  csrfToken: string;
  projects: Project[];
  preferences: Preferences;
  models: ModelOption[];
  runtimeStates: ThreadRuntime[];
  activeSideChats: SideChatRuntime[];
  subagents: SubagentRuntime[];
  itemDeltas: Record<string, string>;
  sessionPrefills: Record<string, string>;
  pendingRequests: PendingRequestSummary[];
}

export interface ServiceRestartStatus {
  enabled: boolean;
  instanceId: string;
  state: "idle" | "restarting" | "failed";
  message: string;
}

export type SelfUpdateState = "unavailable" | "idle" | "running" | "upToDate" | "restarting" | "succeeded" | "failed";
export type SelfUpdateStep = "unavailable" | "idle" | "checking" | "installing" | "validating" | "deploying" | "restarting" | "complete";

export interface SelfUpdateStatus {
  enabled: boolean;
  state: SelfUpdateState;
  step: SelfUpdateStep;
  repository: string;
  remote: string;
  branch: string;
  runId: string | null;
  currentCommit: string | null;
  targetCommit: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  message: string;
}

export interface PromptSchedule {
  threadId: string;
  intervalMinutes: number;
  prompt: string;
  enabled: boolean;
  autoStop?: boolean;
  scheduleId?: string;
  pendingAutoStopTurnId?: string | null;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastResult: string | null;
}
