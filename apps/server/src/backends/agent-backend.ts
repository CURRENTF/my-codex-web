import { EventEmitter } from "node:events";
import type { CodexAdapter } from "@codex-web/codex-adapter";
import {
  sessionBackend, type AccountRateLimits, type AttachmentReference, type BackendId, type BackendOption, type Goal, type GoalUpdate,
  type ListedSession, type ListSessionsInput, type ResumedSession, type ReviewTarget, type SessionCost,
  type SessionSettings, type SessionThread, type SessionTurn, type SkillOption, type SkillReference,
} from "@codex-web/shared-types";
import { AppError } from "../infra/app-error.js";
import { PiAdapter } from "./pi-adapter.js";
import { AgyAdapter } from "./agy-adapter.js";

/** The service consumes operations, never the Codex transport or process supervisor. */
export interface AgentBackend {
  readSession(threadId: string): Promise<SessionThread>;
  resumeSession(threadId: string, settings?: Partial<SessionSettings>): Promise<ResumedSession>;
  startSession(cwd: string, settings: SessionSettings, ephemeral?: boolean, threadSource?: string): Promise<{ thread: SessionThread }>;
  startTurn(threadId: string, cwd: string, text: string, settings: SessionSettings, clientUserMessageId: string,
    skills?: readonly SkillReference[], attachments?: readonly AttachmentReference[]): Promise<{ turn: SessionTurn }>;
  steerTurn(threadId: string, expectedTurnId: string, text: string, clientUserMessageId: string,
    skills?: readonly SkillReference[], attachments?: readonly AttachmentReference[]): Promise<{ turnId: string }>;
  interruptTurn(threadId: string, turnId: string): Promise<void>;
  listSessions(input?: ListSessionsInput): Promise<{ data: ListedSession[]; nextCursor: string | null }>;
  listSkills(cwd: string): Promise<SkillOption[]>;
  readSessionCost(threadId: string): Promise<SessionCost>;
  renameSession(threadId: string, name: string): Promise<void>;
  archiveSession(threadId: string): Promise<void>;
  unsubscribe(threadId: string): Promise<void>;
  forkSession(threadId: string, lastTurnId: string | null, settings: SessionSettings, ephemeral?: boolean,
    cwd?: string, threadSource?: string): Promise<{ thread: SessionThread }>;
  createSideChat(threadId: string, lastTurnId: string | null, settings: SessionSettings, cwd?: string): Promise<{ thread: SessionThread }>;
  createEmptySideChat(cwd: string, settings: SessionSettings): Promise<{ thread: SessionThread }>;
  getGoal(threadId: string): Promise<Goal | null>;
  setGoal(params: GoalUpdate): Promise<Goal>;
  clearGoal(threadId: string): Promise<void>;
  compactThread(threadId: string): Promise<void>;
  startReview(threadId: string, target: ReviewTarget): Promise<{ reviewThreadId: string; turn: SessionTurn }>;
  respondPendingRequest(requestId: string, allow: boolean, answers?: Record<string, string[]>): void;
  restartForRecovery(): boolean;
  generateSessionTitle(cwd: string, userRequest: string, assistantOutcome: string, threadId?: string): Promise<string | null>;
}

export class BackendRouter extends EventEmitter implements AgentBackend {
  constructor(readonly codex: CodexAdapter, readonly pi: PiAdapter, readonly agy?: AgyAdapter) {
    super();
    for (const source of [codex, pi, ...(agy ? [agy] : [])]) for (const event of ["event", "pendingRequest", "stderr", "warning", "error"]) {
      source.on(event, (...args) => this.emit(event, ...args));
    }
    codex.on("connection", (event) => this.emit("connection", event));
  }
  get models() { return this.codex.models; }
  describeCodex(connected = this.codex.connected): BackendOption {
    return { id: "codex", name: "Codex", connected, available: connected && !this.codex.requiresLogin,
      models: this.codex.models, ...(!connected ? { message: "Codex 正在重连。" } : this.codex.requiresLogin ? { message: "请在服务所在机器完成 codex login。" } : {}) };
  }
  async describeBackend(backend: BackendId, refresh = false): Promise<BackendOption> {
    if (backend === "pi") return this.pi.describe(refresh);
    if (backend === "agy") return this.agy ? this.agy.describe(refresh) : { id: "agy", name: "agy", available: false, models: [], message: "agy 未配置。" };
    if (refresh && this.codex.connected) await this.codex.refreshModels();
    return this.describeCodex();
  }
  async describe(refresh = false): Promise<BackendOption[]> {
    return Promise.all([
      this.describeBackend("codex", refresh),
      this.describeBackend("pi", refresh),
      ...(this.agy ? [this.describeBackend("agy", refresh)] : []),
    ]);
  }
  describeForBootstrap(codexConnected = this.codex.connected): BackendOption[] {
    return [this.describeCodex(codexConnected), this.pi.describeForBootstrap(), ...(this.agy ? [this.agy.describeForBootstrap()] : [])];
  }
  async start() { try { await this.codex.start(); } catch (error) { this.emit("warning", error); } }
  async stop() { this.pi.stop(); this.codex.stop(); await this.agy?.stop(); }
  private requireAgy() { if (!this.agy) throw new Error("agy backend is unavailable"); return this.agy; }
  private forBackend(backend: string) {
    if (backend === "agy") return this.requireAgy();
    return backend === "pi" ? this.pi : this.codex;
  }
  private forSession(id: string) { return this.forBackend(sessionBackend(id)); }
  private codexOnly(id: string, feature: string) { if (sessionBackend(id) !== "codex") throw new AppError(400, null, `${sessionBackend(id)} 暂不支持 ${feature}`); return this.codex; }
  private forBranching(id: string, feature: string) {
    return sessionBackend(id) === "agy" ? this.requireAgy() : this.codexOnly(id, feature);
  }
  startSession: AgentBackend["startSession"] = (cwd, settings, ephemeral, source) =>
    this.forBackend(settings.backend ?? "codex").startSession(cwd, settings, ephemeral, source);
  readSession: AgentBackend["readSession"] = (id) => this.forSession(id).readSession(id);
  resumeSession: AgentBackend["resumeSession"] = (id, settings) => this.forSession(id).resumeSession(id, settings);
  startTurn: AgentBackend["startTurn"] = (id, ...args) => this.forSession(id).startTurn(id, ...args);
  steerTurn: AgentBackend["steerTurn"] = (id, ...args) => this.forSession(id).steerTurn(id, ...args);
  interruptTurn: AgentBackend["interruptTurn"] = (id, turn) => this.forSession(id).interruptTurn(id, turn);
  readSessionCost: AgentBackend["readSessionCost"] = (id) => this.forSession(id).readSessionCost(id);
  renameSession: AgentBackend["renameSession"] = (id, name) => this.forSession(id).renameSession(id, name);
  archiveSession: AgentBackend["archiveSession"] = (id) => this.forSession(id).archiveSession(id);
  unsubscribe: AgentBackend["unsubscribe"] = (id) => this.forSession(id).unsubscribe(id);
  compactThread: AgentBackend["compactThread"] = (id) => this.forSession(id).compactThread(id);
  getGoal: AgentBackend["getGoal"] = (id) => this.forSession(id).getGoal(id);
  setGoal: AgentBackend["setGoal"] = (params) => this.codexOnly(params.threadId, "Goal").setGoal(params);
  clearGoal: AgentBackend["clearGoal"] = (id) => this.codexOnly(id, "Goal").clearGoal(id);
  startReview: AgentBackend["startReview"] = (id, target) => this.codexOnly(id, "Review").startReview(id, target);
  forkSession: AgentBackend["forkSession"] = (id, ...args) => this.forBranching(id, "Fork").forkSession(id, ...args);
  createSideChat: AgentBackend["createSideChat"] = (id, ...args) => this.forBranching(id, "Side Chat").createSideChat(id, ...args);
  createEmptySideChat: AgentBackend["createEmptySideChat"] = (cwd, settings) => settings.backend === "agy"
    ? this.requireAgy().createEmptySideChat(cwd, settings)
    : this.codex.createEmptySideChat(cwd, settings);
  listSkills: AgentBackend["listSkills"] = (cwd) => this.codex.connected ? this.codex.listSkills(cwd) : Promise.resolve([]);
  listSubagents: CodexAdapter["listSubagents"] = (...args) => this.codex.connected ? this.codex.listSubagents(...args) : Promise.resolve({ data: [], nextCursor: null });
  listSessions: AgentBackend["listSessions"] = async (input = {}) => {
    const page = this.codex.connected ? await this.codex.listSessions(input) : { data: [], nextCursor: null };
    if (page.nextCursor) return page;
    const extra = await Promise.all([this.pi.listSessions(input), ...(this.agy ? [this.agy.listSessions(input)] : [])]);
    return { data: [...page.data, ...extra.flatMap((result) => result.data)], nextCursor: null };
  };
  respondPendingRequest: AgentBackend["respondPendingRequest"] = (id, allow, answers) => {
    if (id.startsWith("pi-request:")) this.pi.respondPendingRequest(id, allow, answers);
    else this.codex.respondPendingRequest(id, allow, answers);
  };
  readAccountRateLimits(backend: BackendId = "codex"): Promise<AccountRateLimits> {
    if (backend === "codex") return this.codex.readAccountRateLimits();
    if (backend === "agy") return this.agy ? this.agy.readAccountRateLimits() : Promise.resolve({ status: "unavailable", limits: [] });
    return Promise.resolve({ status: "unsupported", limits: [] });
  }
  restartForRecovery() { return this.codex.restartForRecovery(); }
  generateSessionTitle(cwd: string, userRequest: string, outcome: string, id?: string) {
    return this.forBackend(id ? sessionBackend(id) : "codex").generateSessionTitle(cwd, userRequest, outcome);
  }
}
