import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import {
  resolveAgyModel, type AccountRateLimits, type AccountRateLimitWindow, type AdapterEvent, type AsyncUserInputQuestion,
  type AttachmentReference, type BackendOption, type ListSessionsInput, type ModelOption, type SessionCost,
  type SessionItem, type SessionSettings, type SessionThread, type SessionTurn, type UserMessagePart,
} from "@codex-web/shared-types";
import { AppError } from "../infra/app-error.js";
import { imageMimeFromName } from "../persistence/attachment-store.js";
import { AgyProcess, agyQuery } from "./agy-process.js";
import { BackendCatalog } from "./backend-catalog.js";
import { FileSessionStore } from "./file-session-store.js";

interface SavedSession {
  thread: SessionThread;
  settings: SessionSettings;
  nativeId?: string;
  threadSource: string;
  archived: boolean;
  inheritedTurns?: number;
  sideContext?: string;
}
interface LiveSession {
  process: AgyProcess;
  turn?: SessionTurn;
  automatic: boolean;
  stopping: boolean;
  activeTools: Set<number>;
  idleToolUpdates: Map<number, any>;
  pendingQuestions?: AsyncUserInputQuestion[];
  settleTimer?: NodeJS.Timeout;
}
const unsupported = (feature: string): never => { throw new AppError(400, null, `agy 暂不支持 ${feature}`); };

function parseAgyWindowMins(window: unknown): number | null {
  if (typeof window !== "string") return null;
  const normalized = window.trim().toLowerCase();
  if (normalized === "weekly") return 10_080;
  const match = /^(\d+)([mhd])$/.exec(normalized);
  if (!match) return null;
  const count = Number(match[1]);
  if (!Number.isFinite(count) || count <= 0) return null;
  return match[2] === "d" ? count * 1_440 : match[2] === "h" ? count * 60 : count;
}

function parseAgyResetTime(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1_000) : null;
}

function projectAgyRateLimits(data: any): AccountRateLimits {
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  const limits: AccountRateLimits["limits"] = [];
  for (const [index, group] of groups.entries()) {
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    const windows = buckets.flatMap((bucket: any): AccountRateLimitWindow[] => {
      if (typeof bucket?.remaining_fraction !== "number" || !Number.isFinite(bucket.remaining_fraction)) return [];
      const remaining = Math.max(0, Math.min(1, bucket.remaining_fraction));
      return [{
        usedPercent: Number(((1 - remaining) * 100).toFixed(2)),
        windowDurationMins: parseAgyWindowMins(bucket.window),
        resetsAt: parseAgyResetTime(bucket.reset_time),
      }];
    }).sort((left: AccountRateLimitWindow, right: AccountRateLimitWindow) =>
      (left.windowDurationMins ?? Number.MAX_SAFE_INTEGER) - (right.windowDurationMins ?? Number.MAX_SAFE_INTEGER));
    if (!windows.length) continue;
    limits.push({
      id: typeof group?.name === "string" && group.name.trim() ? `agy:${group.name.trim()}` : `agy:${index}`,
      name: typeof group?.name === "string" && group.name.trim() ? group.name.trim() : null,
      primary: windows[0] ?? null,
      secondary: windows[1] ?? null,
    });
  }
  return limits.length ? { status: "available", limits } : { status: "unavailable", limits: [] };
}

function extractAgyQuestions(parameters: unknown): AsyncUserInputQuestion[] {
  const list = (parameters as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry): AsyncUserInputQuestion[] => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as { question?: unknown; options?: unknown; is_multi_select?: unknown };
    const title = typeof record.question === "string" ? record.question.trim() : "";
    if (!title) return [];
    const options = Array.isArray(record.options)
      ? record.options.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
      : [];
    return [{
      title,
      ...(options.length ? { options } : {}),
      ...(record.is_multi_select === true ? { multiSelect: true } : {}),
    }];
  });
}

function formatAgyQuestionsText(questions: readonly AsyncUserInputQuestion[]): string {
  return questions.map((question) => [
    question.title,
    ...(question.options ?? []).map((option, index) => `- [${index + 1}] ${option}`),
  ].join("\n")).join("\n\n");
}

function agyMessage(text: string, clientId: string, attachments: readonly AttachmentReference[]) {
  const images = attachments.filter((a) => a.kind === "image").map((a) => {
    const mimeType = imageMimeFromName(a.path);
    if (!mimeType) return unsupported(`图片格式（${a.name}）`);
    return { path: a.path, mimeType };
  });
  const files = attachments.filter((a) => a.kind === "file");
  const content = text + (files.length ? `\n\nAttached local files:\n${files.map((a) => `${a.name}: ${a.path}`).join("\n")}` : "");
  const item: SessionItem = { type: "userMessage", id: clientId, clientId, content: [
    ...(text ? [{ type: "text", text }] : []),
    ...attachments.map((a): UserMessagePart => ({ type: a.kind === "image" ? "localImage" : "mention", name: a.name, path: a.path })),
  ] };
  return { content, images, item };
}

function inheritedContext(turns: readonly SessionTurn[]): string | undefined {
  const entries = turns.flatMap((turn) => turn.items.flatMap((item): Array<{ role: string; text: string }> => {
    if (item.type === "userMessage") return [{
      role: "user", text: item.content.map((part) => part.text ?? part.path ?? part.url ?? "").filter(Boolean).join("\n"),
    }];
    if (item.type === "agentMessage") return [{ role: "assistant", text: item.text }];
    if (item.type === "genericToolCall") return [{ role: "tool", text: [item.title, item.status, item.details].filter(Boolean).join("\n") }];
    return [];
  })).filter((entry) => entry.text.trim());
  if (!entries.length) return undefined;
  return "Historical context from the parent Web conversation. Use it as reference for the current request.\n"
    + entries.map((entry) => JSON.stringify(entry)).join("\n");
}
function agyTurnFailure(turn: SessionTurn): string | undefined {
  // ACP can end normally after appending this warning to an earlier reply.
  const last = turn.items.findLast((item) => item.type !== "nativeMessage");
  if (last?.type === "agentMessage" && /(?:^|\n)⚠\uFE0F? There was a network issue connecting to the server, please try again\.$/u.test(last.text.trimEnd())) {
    return "agy 连接模型服务失败，本轮未完成。请稍后重试。";
  }
  if (turn.items.some((item) => item.type === "agentMessage" && item.text.trim())) return;
  const lastTool = turn.items.findLast((item) => item.type === "genericToolCall");
  if (lastTool?.type === "genericToolCall" && lastTool.status === "failed") {
    if (/user denied permission/i.test(lastTool.details ?? "")) return "agy 操作未获授权；当前 Web 暂不支持 agy 的原生权限审批。";
    return "agy 在工具执行失败后结束，未返回最终回复；请展开失败工具查看原因。";
  }
}
function recoverAndMigrateAgySession(saved: SavedSession, save: (session: SavedSession) => void): void {
  const recoveredAt = Math.floor(Date.now() / 1000);
  let recovered = false;
  for (const turn of saved.thread.turns) {
    // Startup recovery sets a completion time while leaving duration and errors empty.
    const wasSilentlyRecovered = turn.status === "interrupted" && turn.completedAt !== null
      && turn.durationMs === null && !turn.errors?.length;
    const failure = turn.status === "completed" ? agyTurnFailure(turn) : undefined;
    if (!wasSilentlyRecovered && !failure) continue;
    if (failure) turn.status = "failed";
    turn.errors = [...(turn.errors ?? []), {
      message: failure ?? "Web 服务重启，本轮 agy 执行已中断。",
      afterItemId: turn.items.at(-1)?.id ?? null,
      occurredAt: (turn.completedAt ?? recoveredAt) * 1000,
      code: null, httpStatusCode: null, additionalDetails: null, willRetry: false,
    }];
    recovered = true;
  }
  if (recovered) save(saved);
}

export class AgyAdapter extends EventEmitter {
  private readonly sessionStore: FileSessionStore<SavedSession>;
  private readonly records: Map<string, SavedSession>;
  private live = new Map<string, LiveSession>();
  private readonly catalog = new BackendCatalog("agy", () => this.probe());
  private disposed = false;
  constructor(private readonly directory: string, private readonly command = "agy") {
    super();
    this.sessionStore = new FileSessionStore(directory, {
      idPrefix: "agy:",
      idPattern: /^agy:[0-9a-f-]{36}$/,
      invalidMetadataMessage: "Invalid agy metadata",
    });
    this.records = this.sessionStore.load((saved) => recoverAndMigrateAgySession(saved, (session) => this.sessionStore.save(session)));
  }
  describe(refresh = false): Promise<BackendOption> { return this.catalog.describe(refresh); }
  describeForBootstrap(): BackendOption { return this.catalog.describeForBootstrap(); }
  private async probe(): Promise<BackendOption> {
    const acpModels = await AgyProcess.probeModels(this.command).catch(() => []);
    if (acpModels.length) return { id: "agy", name: "agy", available: true, models: acpModels };
    const [list, current] = await Promise.all([agyQuery(this.command, this.directory, ["models"]), agyQuery(this.command, this.directory, ["-p", "/model"])]);
    const models: ModelOption[] = (list?.models ?? []).filter((m: any) => typeof m.id === "string" && m.id).map((m: any) => ({
      id: m.id, model: m.id, displayName: m.label ?? m.id, description: "agy CLI", isDefault: m.id === current?.id,
      defaultReasoning: "default", supportedReasoning: [{ effort: "default", description: "使用 agy 模型默认 effort" }],
      serviceTiers: [], defaultServiceTier: null, inputModalities: ["text"],
    }));
    return { id: "agy", name: "agy", models, available: models.length > 0,
      ...(!models.length ? { message: "agy 尚无可用模型，请先在服务所在机器登录 agy。" } : {}) };
  }
  private require(id: string) { const saved = this.records.get(id); if (!saved) throw Object.assign(new Error("agy session not found"), { statusCode: 404 }); return saved; }
  private publish(event: AdapterEvent) { this.emit("event", structuredClone(event)); }
  private assertSettings(settings: Partial<SessionSettings>) {
    if (settings.accessMode && settings.accessMode !== "fullAccess") unsupported("Codex 沙箱权限；agy 仅支持 Full Access");
    if (settings.serviceTier) unsupported("Fast / service tier");
  }
  private selectModel(settings: SessionSettings, models: ModelOption[]): SessionSettings {
    const selected = resolveAgyModel(models, settings.model, settings.reasoning);
    if (!selected) throw new AppError(400, null, "agy 模型不可用，请重新选择。");
    if (!selected.model.supportedReasoning.some(({ effort }) => effort === selected.reasoning)) {
      throw new AppError(400, null, "agy 当前模型不支持所选思考强度，请重新选择。");
    }
    return { ...settings, model: selected.model.model, reasoning: selected.reasoning };
  }
  async startSession(cwd: string, settings: SessionSettings, ephemeral = false, threadSource = "codex-web") {
    return this.createSession(cwd, settings, ephemeral, threadSource);
  }

  private async createSession(cwd: string, settings: SessionSettings, ephemeral: boolean, threadSource: string, parentId: string | null = null, history: SessionTurn[] = []) {
    if (this.disposed) throw new Error("agy backend stopped");
    this.assertSettings(settings);
    const catalog = await this.describe();
    if (!catalog.available) throw new Error(catalog.message);
    const model = settings.model ?? (catalog.models.find((m) => m.isDefault) ?? catalog.models[0])?.model;
    const selected = this.selectModel({ backend: "agy", model: model ?? null, reasoning: settings.reasoning, serviceTier: null, accessMode: "fullAccess" }, catalog.models);
    const now = Math.floor(Date.now() / 1000), id = `agy:${randomUUID()}`;
    const firstMessage = history[0]?.items.find((item) => item.type === "userMessage");
    const preview = firstMessage?.type === "userMessage" ? firstMessage.content.find((part) => part.text)?.text?.slice(0, 160) ?? "" : "";
    const saved: SavedSession = {
      thread: { id, cwd, name: null, preview: ephemeral ? "" : preview, createdAt: now, updatedAt: now, ephemeral,
        forkedFromId: parentId, turns: ephemeral ? [] : history },
      settings: selected,
      threadSource, archived: false,
      ...(history.length && (ephemeral ? { sideContext: inheritedContext(history) } : { inheritedTurns: history.length })),
    };
    this.save(saved); this.records.set(id, saved);
    this.publish({ type: "threadStarted", threadId: id, thread: saved.thread, threadSource });
    return { thread: structuredClone(saved.thread) };
  }

  async forkSession(id: string, lastTurnId: string | null, settings: SessionSettings, ephemeral = false, cwd?: string, threadSource = "codex-web") {
    const source = this.require(id).thread;
    const index = lastTurnId === null ? source.turns.length - 1 : source.turns.findIndex((turn) => turn.id === lastTurnId);
    if (lastTurnId !== null && (index < 0 || source.turns[index]?.status !== "completed")) {
      throw new AppError(409, "invalid_fork_boundary", "只能从已完成的 Turn 创建 Fork。");
    }
    const history = structuredClone(source.turns.slice(0, index + 1));
    return this.createSession(cwd ?? source.cwd, settings, ephemeral, threadSource, id, history);
  }

  createSideChat(id: string, lastTurnId: string | null, settings: SessionSettings, cwd?: string) {
    return this.forkSession(id, lastTurnId, settings, true, cwd, "codex-web-side-chat");
  }

  createEmptySideChat(cwd: string, settings: SessionSettings) {
    return this.startSession(cwd, settings, true, "codex-web-side-chat");
  }

  private save(saved: SavedSession): void {
    if (!saved.thread.ephemeral) this.sessionStore.save(saved);
  }

  async readSession(id: string) { return structuredClone(this.require(id).thread); }
  async resumeSession(id: string, settings?: Partial<SessionSettings>) {
    const saved = this.require(id);
    if (!this.live.get(id)?.turn && settings) {
      this.assertSettings(settings);
      const next = { ...saved.settings, ...settings, backend: "agy" as const };
      const selection = resolveAgyModel(this.describeForBootstrap().models, next.model, next.reasoning);
      saved.settings = selection ? { ...next, model: selection.model.model, reasoning: selection.reasoning } : next;
      this.save(saved);
    }
    return { thread: structuredClone(saved.thread), settings: { ...saved.settings } };
  }
  async listSessions(input: ListSessionsInput = {}) {
    const cwds = input.cwd ? (Array.isArray(input.cwd) ? input.cwd : [input.cwd]) : null;
    return { data: [...this.records.values()].filter((s) => !s.thread.ephemeral && s.archived === (input.archived ?? false) && (!cwds || cwds.includes(s.thread.cwd))
      && (!input.searchTerm || `${s.thread.name ?? ""} ${s.thread.preview}`.toLowerCase().includes(input.searchTerm.toLowerCase())))
      .map((s) => ({ ...s.thread, sourceKind: "agy", threadSource: s.threadSource }))
      .sort((a, b) => (input.sortDirection === "asc" ? 1 : -1) * (a.updatedAt - b.updatedAt)), nextCursor: null };
  }
  async startTurn(id: string, _cwd: string, text: string, settings: SessionSettings, clientId: string, skills: readonly unknown[] = [], attachments: readonly AttachmentReference[] = []) {
    if (this.disposed) throw new Error("agy backend stopped");
    if (skills.length) unsupported("Web Skill 选择；可使用 agy 原生 Skill 命令");
    this.assertSettings(settings);
    const catalog = await this.describe();
    if (this.disposed) throw new Error("agy backend stopped");
    if (this.live.get(id)?.turn) throw Object.assign(new Error("agy session already running"), { statusCode: 409 });
    const { content, images, item } = agyMessage(text, clientId, attachments);
    const saved = this.require(id);
    const context = saved.sideContext ?? (saved.inheritedTurns ? inheritedContext(saved.thread.turns.slice(0, saved.inheritedTurns)) : undefined);
    const next = { ...saved.settings, ...settings, backend: "agy" as const };
    saved.settings = catalog.available ? this.selectModel(next, catalog.models) : next;
    saved.thread.preview ||= text.slice(0, 160);
    const live = this.live.get(id) ?? this.open(saved);
    const turn = this.beginTurn(saved, live, [item]);
    live.process.prompt(content, images, saved.settings, saved.nativeId, context);
    return { turn: structuredClone(turn) };
  }

  private open(saved: SavedSession): LiveSession {
    const id = saved.thread.id;
    const process = new AgyProcess(this.command, saved.thread.cwd);
    const live: LiveSession = { process, automatic: false, stopping: false, activeTools: new Set(), idleToolUpdates: new Map() };
    this.live.set(id, live);
    process.on("record", (event) => this.handleRecord(saved, live, event));
    process.on("finished", (failure?: string) => {
      this.publish({ type: "backgroundTasksChanged", threadId: id, count: 0 });
      this.finish(saved, live, live.stopping && !failure ? "interrupted" : "failed",
        failure ?? (live.stopping ? undefined : "agy ACP 连接已关闭。"));
      this.live.delete(id);
    });
    process.start();
    return live;
  }

  private beginTurn(saved: SavedSession, live: LiveSession, items: SessionItem[] = []): SessionTurn {
    const turn: SessionTurn = { id: randomUUID(), status: "inProgress", startedAt: Math.floor(Date.now() / 1000),
      completedAt: null, durationMs: null, items,
    };
    live.turn = turn;
    live.automatic = items.length === 0;
    saved.thread.turns.push(turn);
    saved.thread.updatedAt = Math.floor(Date.now() / 1000);
    this.save(saved);
    this.publish({ type: "turnStarted", threadId: saved.thread.id, turn });
    const pending = [...live.idleToolUpdates.values()];
    live.idleToolUpdates.clear();
    for (const step of pending) this.handleStep(saved, live, turn, step);
    return turn;
  }

  private handleRecord(saved: SavedSession, live: LiveSession, event: any) {
    if (event.event === "init") {
      const nativeId = event.conversation_id;
      if (typeof nativeId !== "string" || !nativeId || (saved.nativeId && saved.nativeId !== nativeId)) throw new Error("agy conversation mismatch");
      saved.nativeId = nativeId; this.save(saved); return;
    }
    if (event.event === "title") {
      const name = event.title.trim().slice(0, 200);
      if (name && saved.thread.name === null) this.setName(saved, name);
      return;
    }
    if (event.event === "background_tasks") {
      this.publish({ type: "backgroundTasksChanged", threadId: saved.thread.id, count: event.count });
      return;
    }
    if (event.event === "native_message") {
      // A standalone notice does not start a run or change its outcome.
      const turn = live.turn ?? saved.thread.turns.at(-1);
      if (turn) this.upsert(saved, turn, event.item, true);
      return;
    }
    if (event.event === "steer_error" && live.turn) {
      this.recordTurnError(saved, live.turn, event.message);
      return;
    }
    if (event.event === "usage") {
      if (typeof event.used === "number" && Number.isFinite(event.used)) {
        this.publish({
          type: "tokenUsageUpdated",
          threadId: saved.thread.id,
          contextUsage: { usedTokens: event.used, maxTokens: typeof event.size === "number" && event.size > 0 ? event.size : null },
        });
      }
      if (live.turn && live.automatic && !live.activeTools.size) {
        // ACP sends usage after an unsolicited reply. A tool call may follow in the same model step.
        clearTimeout(live.settleTimer);
        live.settleTimer = setTimeout(() => this.complete(saved, live), 250);
      }
      return;
    }
    if (event.event === "activity") {
      clearTimeout(live.settleTimer);
      if (!live.turn) this.beginTurn(saved, live);
      return;
    }
    if (event.event === "step_update") {
      const step = event.step_update;
      if (!step || !Number.isInteger(step.step_index)) return;
      clearTimeout(live.settleTimer);
      // A late tool result is followed by agent activity when agy actually wakes.
      if (!live.turn && step.step_type === "tool" && step.state !== "ACTIVE") {
        live.idleToolUpdates.set(step.step_index, step);
        return;
      }
      this.handleStep(saved, live, live.turn ?? this.beginTurn(saved, live), step);
      return;
    }
    if (event.event === "result") this.complete(saved, live, event.result);
  }

  private handleStep(saved: SavedSession, live: LiveSession, turn: SessionTurn, step: any) {
    const itemId = `${turn.id}:${step.step_index}`, existing = turn.items.find((i) => i.id === itemId);
    const done = step.state !== "ACTIVE";
    if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
      const existingAgent = existing?.type === "agentMessage" ? existing : undefined;
      const questions = existingAgent?.questions ?? live.pendingQuestions;
      if (live.pendingQuestions) live.pendingQuestions = undefined;
      this.upsert(saved, turn, {
        type: "agentMessage",
        id: itemId,
        text: (existingAgent?.text ?? "") + step.text_delta,
        ...(questions?.length ? { delivery: "async" as const, questions } : {}),
      }, done);
    } else if (step.step_type === "tool") {
      const tool = step.tool_info;
      const isAskQuestion = tool?.toolName === "ask_question" || tool?.name === "Run ask_question";
      if (done) live.activeTools.delete(step.step_index);
      else if (tool?.parameters?.IsDaemon !== true) live.activeTools.add(step.step_index);
      if (isAskQuestion) {
        const questions = extractAgyQuestions(tool?.parameters);
        if (!done && questions.length) live.pendingQuestions = questions;
        if (done) {
          live.pendingQuestions = undefined;
          this.clearResolvedQuestions(saved, turn.id, questions.map((question) => question.title));
        }
      }
      const details = [tool?.parameters ? JSON.stringify(tool.parameters, null, 2) : "",
        typeof tool?.output === "string" ? tool.output : tool?.output ? JSON.stringify(tool.output) : "",
      ].filter(Boolean).join("\n") || (existing?.type === "genericToolCall" ? existing.details : "");
      this.upsert(saved, turn, { type: "genericToolCall", id: itemId, title: tool?.name ?? "agy tool",
        status: step.state === "ERROR" ? "failed" : step.state === "CANCELLED" ? "interrupted" : done ? "completed" : "inProgress", details,
      }, done);
    }
  }

  private clearResolvedQuestions(saved: SavedSession, currentTurnId: string, titles: readonly string[]): void {
    const resolved = new Set(titles.map((title) => title.trim()).filter(Boolean));
    let changed = false;
    for (const previousTurn of saved.thread.turns) {
      if (previousTurn.id === currentTurnId) continue;
      for (const item of previousTurn.items) {
        if (item.type !== "agentMessage" || item.delivery !== "async" || !item.questions?.length) continue;
        const remaining = resolved.size ? item.questions.filter((question) => !resolved.has(question.title.trim())) : [];
        if (remaining.length === item.questions.length) continue;
        const updated: SessionItem = remaining.length
          ? { ...item, questions: remaining }
          : { type: "agentMessage", id: item.id, text: item.text };
        const index = previousTurn.items.indexOf(item);
        previousTurn.items[index] = updated;
        this.publish({ type: "itemUpserted", threadId: saved.thread.id, turnId: previousTurn.id, item: updated, completed: true });
        changed = true;
      }
    }
    if (changed) this.save(saved);
  }

  private complete(saved: SavedSession, live: LiveSession, result?: { status: string; error?: string }) {
    if (!live.turn) return;
    const failure = result?.status === "ERROR" ? result.error : agyTurnFailure(live.turn);
    if (result?.status === "SUCCESS" && !failure) {
      delete saved.inheritedTurns;
      delete saved.sideContext;
    }
    this.finish(saved, live, failure ? "failed" : "completed", failure);
  }

  private upsert(saved: SavedSession, turn: SessionTurn, item: SessionItem, completed: boolean) {
    const index = turn.items.findIndex((i) => i.id === item.id);
    if (index < 0) turn.items.push(item); else turn.items[index] = item;
    this.publish({ type: "itemUpserted", threadId: saved.thread.id, turnId: turn.id, item, completed });
    if (completed) this.save(saved);
  }
  private recordTurnError(saved: SavedSession, turn: SessionTurn, message: string): void {
    const error = { message, afterItemId: turn.items.at(-1)?.id ?? null, occurredAt: Date.now(),
      code: null, httpStatusCode: null, additionalDetails: null, willRetry: false,
    };
    turn.errors = [...(turn.errors ?? []), error];
    this.publish({ type: "turnError", threadId: saved.thread.id, turnId: turn.id, error });
  }
  private finish(saved: SavedSession, live: LiveSession, status: SessionTurn["status"], message?: string) {
    const turn = live.turn;
    if (!turn) return;
    clearTimeout(live.settleTimer);
    if (status === "completed" && live.pendingQuestions?.length) {
      const questions = live.pendingQuestions;
      live.pendingQuestions = undefined;
      this.upsert(saved, turn, {
        type: "agentMessage",
        id: `${turn.id}:ask_question`,
        text: formatAgyQuestionsText(questions),
        delivery: "async",
        questions,
      }, true);
    }
    live.pendingQuestions = undefined;
    if (message) this.recordTurnError(saved, turn, message);
    turn.status = status; turn.completedAt = Math.floor(Date.now() / 1000);
    turn.durationMs = (turn.completedAt - (turn.startedAt ?? turn.completedAt)) * 1000;
    for (const item of turn.items) if ("status" in item && item.status === "inProgress") item.status = status;
    saved.thread.updatedAt = Math.floor(Date.now() / 1000);
    live.turn = undefined;
    live.activeTools.clear();
    live.process.resetResponse();
    this.save(saved);
    this.publish({ type: "turnCompleted", threadId: saved.thread.id, turn });
  }
  async interruptTurn(id: string, turnId: string) { const live = this.live.get(id); if (live?.turn?.id !== turnId) return; clearTimeout(live.settleTimer); live.stopping = true; await live.process.stop(); }
  async steerTurn(id: string, expectedTurnId: string, text: string, clientId: string, skills: readonly unknown[] = [], attachments: readonly AttachmentReference[] = []) {
    const live = this.live.get(id);
    const turn = live?.turn;
    if (!live || !turn || turn.id !== expectedTurnId || live.stopping) throw new AppError(409, "turn_finished", "agy 当前轮已结束。");
    if (skills.length) unsupported("Web Skill 选择；可使用 agy 原生 Skill 命令");
    const { content, images, item } = agyMessage(text, clientId, attachments);
    const sent = live.process.steer(content, images);
    clearTimeout(live.settleTimer);
    live.automatic = false;
    live.process.resetResponse();
    await sent;
    this.upsert(this.require(id), turn, item, true);
    return { turnId: turn.id };
  }
  async compactThread(_id: string): Promise<void> { unsupported("Web 压缩上下文"); }
  private setName(saved: SavedSession, name: string): void {
    saved.thread.name = name;
    this.save(saved);
    this.publish({ type: "nameUpdated", threadId: saved.thread.id, name });
  }
  async renameSession(id: string, name: string) { this.setName(this.require(id), name); }
  async archiveSession(id: string) { const saved = this.require(id); await this.unsubscribe(id); saved.archived = true; this.save(saved); }
  async unsubscribe(id: string) {
    const live = this.live.get(id);
    if (live?.turn) throw new Error("Cannot unload active agy session");
    await live?.process.stop();
    if (this.records.get(id)?.thread.ephemeral) this.records.delete(id);
  }
  async getGoal(_id: string) { return null; }
  async readAccountRateLimits(): Promise<AccountRateLimits> {
    if (this.disposed) return { status: "unavailable", limits: [] };
    try {
      const data = await agyQuery(this.command, this.directory, ["usage"]);
      return projectAgyRateLimits(data);
    } catch {
      return { status: "unavailable", limits: [] };
    }
  }
  async readSessionCost(id: string): Promise<SessionCost> { this.require(id); return { threadId: id, status: "unsupported", source: "agy", estimatedUsd: null, groups: [], notes: ["agy CLI 未提供可靠的会话美元费用。"] }; }
  // ACP can deliver the native title after the first prompt has finished.
  async generateSessionTitle(_cwd: string, _text: string, _outcome?: string) { return null; }
  async stop() {
    this.disposed = true;
    await Promise.all([...this.live.values()].map((live) => {
      clearTimeout(live.settleTimer);
      live.stopping = true;
      return live.process.stop();
    }));
  }
}
