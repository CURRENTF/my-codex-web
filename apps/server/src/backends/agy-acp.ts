import { createReadStream } from "node:fs";
import type { Writable } from "node:stream";
import { projectNativeMessage, type ModelOption } from "@codex-web/shared-types";
import { AppError } from "../infra/app-error.js";

export interface AgyImage {
  path: string;
  mimeType: string;
}

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
}

interface ConfigOption {
  id: string;
  currentValue?: string;
  options?: Array<{ value: string; name?: string; description?: string }>;
}

type PromptResult = { status: "SUCCESS" | "ERROR"; error?: string };

interface ToolStep {
  index: number;
  name?: string;
  toolName?: string;
  status: string;
  parameters?: { Blocking?: boolean; WaitMsBeforeAsync?: number; IsDaemon?: boolean };
  output?: unknown;
  backgroundTimer?: NodeJS.Timeout;
  backgroundRunning?: boolean;
}

const toolStates: Record<string, string> = { completed: "DONE", failed: "ERROR", cancelled: "CANCELLED" };

// Some ACP readers treat Unicode line separators as record delimiters.
function jsonForWire(value: unknown): string {
  return JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

/** Keep one ACP session subscribed across explicit prompts and native wake-ups. */
export class AgyAcpSession {
  private nextRequest = 0;
  private pending = new Map<number, PendingRequest>();
  private outstandingPrompts = new Set<number>();
  private promptResult?: { id: number; result: PromptResult };
  private writes = Promise.resolve();
  private writing = false;
  private sessionId?: string;
  private ready = false;
  private supportsImages = false;
  private config: ConfigOption[] = [];
  private closed = false;
  private stepIndex = 0;
  private responseIndex?: number;
  private tools = new Map<string, ToolStep>();

  constructor(private readonly input: Writable, private readonly cwd: string, private readonly publish: (record: unknown) => void) {}

  private async open(nativeId?: string): Promise<string> {
    const handshake = await this.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    this.supportsImages = handshake.agentCapabilities?.promptCapabilities?.image === true;

    const workspace = { cwd: this.cwd, mcpServers: [] };
    // A resumed session can publish metadata before the RPC reply arrives.
    this.sessionId = nativeId;
    const session = nativeId
      ? await this.request("session/resume", { ...workspace, sessionId: nativeId })
      : await this.request("session/new", workspace);
    const sessionId = session.sessionId ?? nativeId;
    if (typeof sessionId !== "string" || !sessionId || (nativeId && sessionId !== nativeId)) {
      throw new Error("agy ACP 未返回预期的原生会话 ID。");
    }
    this.sessionId = sessionId;
    if (Array.isArray(session.configOptions)) this.config = session.configOptions;
    this.publish({ event: "init", conversation_id: sessionId });
    return sessionId;
  }

  async describeModels(): Promise<ModelOption[]> {
    await this.open();
    const catalog = this.config.find((option) => option.id === "model");
    const models: ModelOption[] = [];
    for (const option of catalog?.options ?? []) {
      if (option.value !== this.config.find((entry) => entry.id === "model")?.currentValue) await this.setConfig("model", option.value);
      const thought = this.config.find((entry) => entry.id === "thought_level");
      const efforts = thought?.options?.map(({ value, description }) => ({ effort: value, description })) ?? [];
      models.push({
        id: option.value, model: option.value, displayName: option.name ?? option.value, description: option.description ?? "agy CLI",
        isDefault: option.value === catalog?.currentValue, defaultReasoning: efforts.find(({ effort }) => effort === thought?.currentValue)?.effort ?? efforts[0]?.effort ?? "default",
        supportedReasoning: efforts.length ? efforts : [{ effort: "default" }], serviceTiers: [], defaultServiceTier: null, inputModalities: ["text"],
      });
    }
    return models.some((model) => model.defaultReasoning !== "default") ? models : [];
  }

  private async setConfig(configId: string, value: string): Promise<void> {
    const response = await this.request("session/set_config_option", { sessionId: this.sessionId, configId, value });
    if (Array.isArray(response.configOptions)) this.config = response.configOptions;
    else this.config = [...this.config.filter((option) => option.id !== configId), { id: configId, currentValue: value }];
  }

  async prompt(content: string, images: readonly AgyImage[], settings: { model: string | null; reasoning: string | null }, nativeId?: string, context?: string): Promise<void> {
    this.ready = false;
    let sessionId = this.sessionId;
    if (!sessionId) {
      sessionId = await this.open(nativeId);
      await this.setConfig("mode", "accept-edits");
    }
    if (images.length && !this.supportsImages) throw new Error("当前 agy CLI 的 ACP 接口不支持图片，请更新 agy。");
    const { model, reasoning } = settings;
    if (model && model !== this.config.find((option) => option.id === "model")?.currentValue) await this.setConfig("model", model);
    if (reasoning && reasoning !== "default" && reasoning !== this.config.find((option) => option.id === "thought_level")?.currentValue) await this.setConfig("thought_level", reasoning);
    this.ready = true;
    await this.submitPrompt(sessionId, content, images, false, context);
  }

  steer(content: string, images: readonly AgyImage[]): Promise<void> {
    if (!this.ready || !this.sessionId || this.closed) {
      throw new AppError(409, "agy_prompt_not_ready", "agy 正在准备会话，请稍后追加消息。");
    }
    if (images.length && !this.supportsImages) throw new AppError(400, null, "当前 agy CLI 的 ACP 接口不支持图片，请更新 agy。");
    return this.submitPrompt(this.sessionId, content, images, true);
  }

  private submitPrompt(sessionId: string, content: string, images: readonly AgyImage[], steering: boolean, context?: string) {
    const { id, sent, reply } = this.dispatch((id) => this.writePrompt(id, sessionId, content, images, context));
    this.outstandingPrompts.add(id);
    void reply.then((response) => {
      const stopReason = response.stopReason;
      this.rememberPromptResult(id, stopReason === "end_turn" || stopReason === "stop_sequence"
        ? { status: "SUCCESS" }
        : { status: "ERROR", error: `agy 轮次提前结束（${stopReason ?? "unknown"}）。` });
    }, (error: Error) => {
      if (this.closed) return;
      if (steering && (this.outstandingPrompts.size > 1 || this.promptResult)) {
        this.publish({ event: "steer_error", message: error.message });
      } else this.rememberPromptResult(id, { status: "ERROR", error: error.message });
    }).finally(() => {
      this.outstandingPrompts.delete(id);
      // agy completes the displaced RPC when it accepts a steer. The newest RPC owns the remaining work.
      if (this.closed || this.outstandingPrompts.size || !this.promptResult) return;
      const { result } = this.promptResult;
      this.promptResult = undefined;
      this.publish({ event: "result", result });
    });
    return sent;
  }

  private rememberPromptResult(id: number, result: PromptResult): void {
    if (!this.promptResult || id > this.promptResult.id) this.promptResult = { id, result };
  }

  receive(record: any): void {
    if (record.method) {
      if (record.id !== undefined) {
        // Full Access is configured on the CLI. Cancel any unexpected approval request.
        const answer = record.method === "session/request_permission"
          ? { result: { outcome: { outcome: "cancelled" } } }
          : { error: { code: -32601, message: "Method not supported" } };
        void this.enqueueWrite(() => this.write(`${jsonForWire({ jsonrpc: "2.0", id: record.id, ...answer })}\n`)).catch(() => undefined);
      } else if (record.method === "session/update" && record.params?.sessionId === this.sessionId) {
        this.update(record.params.update);
      }
      return;
    }
    const pending = this.pending.get(record.id);
    if (!pending) return;
    this.pending.delete(record.id);
    if (record.error) {
      const message = typeof record.error.message === "string" ? record.error.message.slice(0, 500) : "请求失败";
      pending.reject(new Error(`agy ACP：${message}`));
    } else pending.resolve(record.result ?? {});
  }

  resetResponse(): void { this.responseIndex = undefined; }

  shutdown(): void {
    this.close();
    if (!this.sessionId || !this.input.writable || this.writing) return;
    this.input.write(`${jsonForWire({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } })}\n`);
  }

  close(): void {
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(new Error("agy ACP 连接已关闭。"));
    this.pending.clear();
    for (const tool of this.tools.values()) clearTimeout(tool.backgroundTimer);
    this.tools.clear();
  }

  private request(method: string, params: Record<string, unknown>): Promise<any> {
    return this.dispatch((id) => this.write(`${jsonForWire({ jsonrpc: "2.0", id, method, params })}\n`)).reply;
  }

  private dispatch(send: (id: number) => Promise<void>) {
    if (this.closed) throw new Error("agy ACP 连接已关闭。");
    const id = ++this.nextRequest;
    const response = new Promise<any>((resolve, reject) => { this.pending.set(id, { resolve, reject }); });
    const sent = this.enqueueWrite(() => send(id)).catch((error) => {
      this.pending.delete(id);
      throw error;
    });
    return { id, sent, reply: Promise.all([response, sent]).then(([result]) => result) };
  }

  private enqueueWrite(write: () => Promise<void>): Promise<void> {
    const sent = this.writes.then(async () => {
      if (this.closed) throw new Error("agy ACP 连接已关闭。");
      this.writing = true;
      try { await write(); }
      finally { this.writing = false; }
    });
    this.writes = sent.catch(() => undefined);
    return sent;
  }

  private write(data: string): Promise<void> {
    return new Promise((resolve, reject) => this.input.write(data, (error) => error ? reject(error) : resolve()));
  }

  private async writePrompt(id: number, sessionId: string, content: string, images: readonly AgyImage[], context?: string): Promise<void> {
    const prompt = [
      ...(content ? [{ type: "text", text: content }] : []),
      ...(context ? [{ type: "resource", resource: { uri: "urn:codex-web:conversation-history", mimeType: "text/plain", text: context } }] : []),
    ];
    if (!images.length) {
      await this.write(`${jsonForWire({ jsonrpc: "2.0", id, method: "session/prompt",
        params: { sessionId, prompt },
      })}\n`);
      return;
    }
    // ACP expects one JSON line. Stream the image bytes to avoid holding all attachments in memory.
    await this.write(`{"jsonrpc":"2.0","id":${id},"method":"session/prompt","params":{"sessionId":${jsonForWire(sessionId)},"prompt":[`);
    if (prompt.length) await this.write(`${prompt.map(jsonForWire).join(",")},`);
    for (const [index, image] of images.entries()) {
      await this.write(`${index ? "," : ""}{"type":"image","mimeType":${JSON.stringify(image.mimeType)},"data":"`);
      for await (const chunk of createReadStream(image.path, { encoding: "base64" })) await this.write(chunk);
      await this.write('"}');
    }
    await this.write("]}}\n");
  }

  private update(update: any): void {
    if (update?.sessionUpdate === "session_info_update" && typeof update.title === "string") {
      this.publish({ event: "title", title: update.title });
      return;
    }
    if (update?.sessionUpdate === "usage_update") {
      this.publish({
        event: "usage",
        ...(typeof update.used === "number" && Number.isFinite(update.used) ? { used: update.used } : {}),
        ...(typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0 ? { size: update.size } : {}),
      });
      return;
    }
    if (update?.sessionUpdate === "agent_thought_chunk") {
      this.publish({ event: "activity" });
      return;
    }
    if (update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") {
      this.responseIndex ??= ++this.stepIndex;
      this.publish({ event: "step_update", step_update: { step_type: "agent_response", step_index: this.responseIndex,
        state: "ACTIVE", text_delta: update.content.text,
      } });
      return;
    }
    if (update?.sessionUpdate !== "tool_call" && update?.sessionUpdate !== "tool_call_update") {
      const kind = update?.sessionUpdate;
      // These synchronize the client or echo the user's own prompt.
      if (typeof kind !== "string" || ["user_message_chunk", "session_info_update", "available_commands_update",
        "current_mode_update", "config_option_update", "config_options_update", "session_status_update", "status_update"].includes(kind)) return;
      const item = projectNativeMessage("agy", crypto.randomUUID(), kind, update);
      if (item) {
        this.resetResponse();
        this.publish({ event: "native_message", item });
      }
      return;
    }
    if (typeof update.toolCallId !== "string") return;
    let tool = this.tools.get(update.toolCallId);
    if (!tool) {
      this.responseIndex = undefined;
      tool = { index: ++this.stepIndex, status: "pending" };
      this.tools.set(update.toolCallId, tool);
    }
    tool.name = update.title ?? tool.name;
    tool.toolName = typeof update.name === "string" ? update.name : tool.toolName;
    // ACP tool updates can send the input and status in separate notifications.
    tool.status = update.status ?? tool.status;
    tool.parameters = update.rawInput ?? update.args ?? tool.parameters;
    const output = Array.isArray(update.content) ? update.content.flatMap((part: any) =>
      part.type === "content" && part.content?.type === "text" ? [part.content.text] : []).join("\n") : "";
    tool.output = update.rawOutput ?? (output || tool.output);
    const state = Object.hasOwn(toolStates, tool.status) ? toolStates[tool.status] : "ACTIVE";
    this.publish({ event: "step_update", step_update: { step_type: "tool", step_index: tool.index, state,
      tool_info: { id: update.toolCallId, name: tool.name, toolName: tool.toolName, rawStatus: update.status, parameters: tool.parameters, output: tool.output },
    } });
    if (state !== "ACTIVE") {
      clearTimeout(tool.backgroundTimer);
      this.tools.delete(update.toolCallId);
      if (tool.backgroundRunning) this.publishBackgroundTasks();
    } else if (tool.status === "in_progress" && !tool.backgroundRunning && !tool.backgroundTimer) {
      const input = tool.parameters;
      const waitMs = input?.WaitMsBeforeAsync ?? NaN;
      if (input?.Blocking === true || (!Number.isFinite(waitMs) && input?.IsDaemon !== true)) return;
      // The tool is foreground until its requested wait expires.
      tool.backgroundTimer = setTimeout(() => {
        tool.backgroundTimer = undefined;
        tool.backgroundRunning = true;
        this.publishBackgroundTasks();
      }, Number.isFinite(waitMs) ? Math.max(0, Math.min(waitMs, 10_000)) : 0);
      tool.backgroundTimer.unref();
    }
  }

  private publishBackgroundTasks(): void {
    const count = [...this.tools.values()].filter((tool) => tool.backgroundRunning).length;
    this.publish({ event: "background_tasks", count });
  }
}
