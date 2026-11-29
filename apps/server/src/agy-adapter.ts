import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AdapterEvent, AttachmentReference, ListSessionsInput, SessionSettings } from "@codex-web/codex-adapter";
import type { BackendOption, ModelOption, SessionCost, SessionItem, SessionThread, SessionTurn, UserMessagePart } from "@codex-web/shared-types";
import { imageMimeFromName } from "./attachment-store.js";
import { AgyProcess, agyQuery } from "./agy-process.js";

interface SavedSession { thread: SessionThread; settings: SessionSettings; nativeId?: string; threadSource: string; archived: boolean }
interface LiveSession {
  process: AgyProcess;
  turn?: SessionTurn;
  automatic: boolean;
  stopping: boolean;
  activeTools: Set<number>;
  idleToolUpdates: Map<number, any>;
  settleTimer?: NodeJS.Timeout;
}
const unsupported = (feature: string): never => { throw Object.assign(new Error(`agy 暂不支持 ${feature}`), { statusCode: 400 }); };
function unfinishedToolFailure(turn: SessionTurn): string | undefined {
  if (turn.items.some((item) => item.type === "agentMessage" && item.text.trim())) return;
  const lastTool = turn.items.findLast((item) => item.type === "genericToolCall");
  if (lastTool?.type === "genericToolCall" && lastTool.status === "failed") {
    if (/user denied permission/i.test(lastTool.details ?? "")) return "agy 操作未获授权；当前 Web 暂不支持 agy 的原生权限审批。";
    return "agy 在工具执行失败后结束，未返回最终回复；请展开失败工具查看原因。";
  }
}
export class AgyAdapter extends EventEmitter {
  private records = new Map<string, SavedSession>();
  private live = new Map<string, LiveSession>();
  private probePromise?: Promise<BackendOption>;
  private catalog?: { at: number; value: BackendOption };
  private disposed = false;
  constructor(private readonly directory: string, private readonly command = "agy") {
    super(); mkdirSync(directory, { recursive: true, mode: 0o700 });
    for (const file of readdirSync(directory).filter((name) => name.endsWith(".web.json"))) {
      const saved = JSON.parse(readFileSync(path.join(directory, file), "utf8")) as SavedSession;
      if (!/^agy:[0-9a-f-]{36}$/.test(saved.thread?.id)) throw new Error(`Invalid agy metadata: ${file}`);
      for (const turn of saved.thread.turns) if (turn.status === "inProgress") {
        turn.status = "interrupted"; turn.completedAt = Math.floor(Date.now() / 1000);
        for (const item of turn.items) if ("status" in item && item.status === "inProgress") item.status = "interrupted";
      }
      // Older Web versions treated native SUCCESS + empty response as success,
      // even when the final tool was rejected and the agent never replied.
      for (const turn of saved.thread.turns) if (turn.status === "completed") {
        const failure = unfinishedToolFailure(turn);
        if (failure) { turn.status = "failed"; turn.errors = [{ message: failure, code: null, httpStatusCode: null, additionalDetails: null, willRetry: false }]; }
      }
      this.records.set(saved.thread.id, saved);
    }
  }
  async describe(refresh = false): Promise<BackendOption> {
    if (!refresh && this.catalog && Date.now() - this.catalog.at < 30_000) return this.catalog.value;
    this.probePromise ??= this.probe().finally(() => { this.probePromise = undefined; });
    return this.probePromise;
  }
  private async probe(): Promise<BackendOption> {
    try {
      const [list, current] = await Promise.all([agyQuery(this.command, this.directory, ["models"]), agyQuery(this.command, this.directory, ["-p", "/model"])]);
      const models: ModelOption[] = (list?.models ?? []).filter((m: any) => typeof m.id === "string" && m.id).map((m: any) => ({
        id: m.id, model: m.id, displayName: m.label ?? m.id, description: "agy CLI", isDefault: m.id === current?.id,
        defaultReasoning: "default", supportedReasoning: [{ effort: "default", description: "使用 agy 模型默认 effort" }],
        serviceTiers: [], defaultServiceTier: null, inputModalities: ["text"],
      }));
      const value: BackendOption = { id: "agy", name: "agy", models, available: models.length > 0,
        ...(!models.length ? { message: "agy 尚无可用模型，请先在服务所在机器登录 agy。" } : {}) };
      this.catalog = { at: Date.now(), value }; return value;
    } catch (error) { this.catalog = undefined; return { id: "agy", name: "agy", models: [], available: false, message: error instanceof Error ? error.message : "agy 不可用" }; }
  }
  private require(id: string) { const saved = this.records.get(id); if (!saved) throw Object.assign(new Error("agy session not found"), { statusCode: 404 }); return saved; }
  private save(saved: SavedSession) {
    const file = path.join(this.directory, `${saved.thread.id.slice(4)}.web.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify(saved), { mode: 0o600 }); renameSync(`${file}.tmp`, file);
  }
  private publish(event: AdapterEvent) { this.emit("event", structuredClone(event)); }
  private assertSettings(settings: Partial<SessionSettings>) {
    if (settings.accessMode && settings.accessMode !== "fullAccess") unsupported("Codex 沙箱权限；agy 仅支持 Full Access");
    if (settings.serviceTier) unsupported("Fast / service tier");
    if (settings.reasoning && settings.reasoning !== "default") unsupported("自定义 effort；使用 agy 模型默认值");
  }
  async startSession(cwd: string, settings: SessionSettings, _ephemeral = false, threadSource = "codex-web") {
    if (this.disposed) throw new Error("agy backend stopped");
    this.assertSettings(settings);
    const catalog = await this.describe();
    if (!catalog.available) throw new Error(catalog.message);
    const model = settings.model ?? (catalog.models.find((m) => m.isDefault) ?? catalog.models[0])?.model;
    if (!catalog.models.some((m) => m.model === model)) throw new Error("agy 模型不可用，请重新选择。");
    const now = Math.floor(Date.now() / 1000), id = `agy:${randomUUID()}`;
    const saved: SavedSession = { thread: { id, cwd, name: null, preview: "", createdAt: now, updatedAt: now, ephemeral: false, forkedFromId: null, turns: [] },
      settings: { backend: "agy", model: model!, reasoning: "default", serviceTier: null, accessMode: "fullAccess" }, threadSource, archived: false };
    this.save(saved); this.records.set(id, saved);
    this.publish({ type: "threadStarted", threadId: id, thread: saved.thread, threadSource });
    return { thread: structuredClone(saved.thread) };
  }
  async readSession(id: string) { return structuredClone(this.require(id).thread); }
  async resumeSession(id: string, settings?: Partial<SessionSettings>) {
    const saved = this.require(id);
    if (!this.live.get(id)?.turn && settings) { this.assertSettings(settings); saved.settings = { ...saved.settings, ...settings, backend: "agy" }; this.save(saved); }
    return { thread: structuredClone(saved.thread), settings: { ...saved.settings } };
  }
  async listSessions(input: ListSessionsInput = {}) {
    const cwds = input.cwd ? (Array.isArray(input.cwd) ? input.cwd : [input.cwd]) : null;
    return { data: [...this.records.values()].filter((s) => s.archived === (input.archived ?? false) && (!cwds || cwds.includes(s.thread.cwd))
      && (!input.searchTerm || `${s.thread.name ?? ""} ${s.thread.preview}`.toLowerCase().includes(input.searchTerm.toLowerCase())))
      .map((s) => ({ ...s.thread, sourceKind: "agy", threadSource: s.threadSource }))
      .sort((a, b) => (input.sortDirection === "asc" ? 1 : -1) * (a.updatedAt - b.updatedAt)), nextCursor: null };
  }
  async startTurn(id: string, _cwd: string, text: string, settings: SessionSettings, clientId: string, skills: readonly unknown[] = [], attachments: readonly AttachmentReference[] = []) {
    if (this.disposed) throw new Error("agy backend stopped");
    if (skills.length) unsupported("Web Skill 选择；可使用 agy 原生 Skill 命令");
    if (this.live.get(id)?.turn) throw Object.assign(new Error("agy session already running"), { statusCode: 409 });
    this.assertSettings(settings);
    const images = attachments.filter((a) => a.kind === "image").map((a) => {
      const mimeType = imageMimeFromName(a.path);
      if (!mimeType) return unsupported(`图片格式（${a.name}）`);
      return { path: a.path, mimeType };
    });
    const files = attachments.filter((a) => a.kind === "file");
    const userContent: UserMessagePart[] = [
      ...(text ? [{ type: "text" as const, text }] : []),
      ...attachments.map((a): UserMessagePart => ({ type: a.kind === "image" ? "localImage" : "mention", name: a.name, path: a.path })),
    ];
    const saved = this.require(id);
    saved.settings = { ...saved.settings, ...settings, backend: "agy" };
    saved.thread.preview ||= text.slice(0, 160);
    const live = this.live.get(id) ?? this.open(saved);
    const turn = this.beginTurn(saved, live, [{ type: "userMessage", id: clientId, clientId, content: userContent }]);
    const content = text + (files.length ? `\n\nAttached local files:\n${files.map((a) => `${a.name}: ${a.path}`).join("\n")}` : "");
    live.process.prompt(content, images, saved.settings.model ?? undefined, saved.nativeId);
    return { turn: structuredClone(turn) };
  }

  private open(saved: SavedSession): LiveSession {
    const id = saved.thread.id;
    const process = new AgyProcess(this.command, saved.thread.cwd);
    const live: LiveSession = { process, automatic: false, stopping: false, activeTools: new Set(), idleToolUpdates: new Map() };
    this.live.set(id, live);
    process.on("record", (event) => this.handleRecord(saved, live, event));
    process.on("finished", (failure?: string) => {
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
    if (event.event === "usage") {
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
      this.upsert(saved, turn, { type: "agentMessage", id: itemId, text: (existing?.type === "agentMessage" ? existing.text : "") + step.text_delta }, done);
    } else if (step.step_type === "tool") {
      const tool = step.tool_info;
      if (done) live.activeTools.delete(step.step_index);
      else if (tool?.parameters?.IsDaemon !== true) live.activeTools.add(step.step_index);
      const details = [tool?.parameters ? JSON.stringify(tool.parameters, null, 2) : "",
        typeof tool?.output === "string" ? tool.output : tool?.output ? JSON.stringify(tool.output) : "",
      ].filter(Boolean).join("\n") || (existing?.type === "genericToolCall" ? existing.details : "");
      this.upsert(saved, turn, { type: "genericToolCall", id: itemId, title: tool?.name ?? "agy tool",
        status: step.state === "ERROR" ? "failed" : step.state === "CANCELLED" ? "interrupted" : done ? "completed" : "inProgress", details,
      }, done);
    }
  }

  private complete(saved: SavedSession, live: LiveSession, result?: { status: string; error?: string }) {
    if (!live.turn) return;
    const failure = result?.status === "ERROR" ? result.error : unfinishedToolFailure(live.turn);
    this.finish(saved, live, failure ? "failed" : "completed", failure);
  }

  private upsert(saved: SavedSession, turn: SessionTurn, item: SessionItem, completed: boolean) {
    const index = turn.items.findIndex((i) => i.id === item.id);
    if (index < 0) turn.items.push(item); else turn.items[index] = item;
    this.publish({ type: "itemUpserted", threadId: saved.thread.id, turnId: turn.id, item, completed });
    if (completed) this.save(saved);
  }
  private finish(saved: SavedSession, live: LiveSession, status: SessionTurn["status"], message?: string) {
    const turn = live.turn;
    if (!turn) return;
    clearTimeout(live.settleTimer);
    if (message) { const error = { message, code: null, httpStatusCode: null, additionalDetails: null, willRetry: false };
      turn.errors = [error]; this.publish({ type: "turnError", threadId: saved.thread.id, turnId: turn.id, error }); }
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
  async steerTurn(..._args: unknown[]): Promise<{ turnId: string }> { return unsupported("Steer，请将需求排到下一轮"); }
  async compactThread(_id: string): Promise<void> { unsupported("Web 压缩上下文"); }
  async renameSession(id: string, name: string) { const saved = this.require(id); saved.thread.name = name; this.save(saved); this.publish({ type: "nameUpdated", threadId: id, name }); }
  async archiveSession(id: string) { await this.unsubscribe(id); const saved = this.require(id); saved.archived = true; this.save(saved); }
  async unsubscribe(id: string) {
    const live = this.live.get(id);
    if (live?.turn) throw new Error("Cannot unload active agy session");
    await live?.process.stop();
  }
  async getGoal(_id: string) { return null; }
  async readSessionCost(id: string): Promise<SessionCost> { this.require(id); return { threadId: id, status: "unsupported", source: "agy", estimatedUsd: null, groups: [], notes: ["agy CLI 未提供可靠的会话美元费用。"] }; }
  async generateSessionTitle(_cwd: string, text: string, _outcome?: string) { return text.trim().slice(0, 48) || null; }
  async stop() {
    this.disposed = true;
    await Promise.all([...this.live.values()].map((live) => {
      clearTimeout(live.settleTimer);
      live.stopping = true;
      return live.process.stop();
    }));
  }
}
