import { createReadStream } from "node:fs";
import type { Writable } from "node:stream";

export interface AgyImage {
  path: string;
  mimeType: string;
}

interface PendingRequest {
  id: number;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
}

interface ToolStep {
  index: number;
  name?: string;
  parameters?: unknown;
  output?: unknown;
}

const toolStates: Record<string, string> = { completed: "DONE", failed: "ERROR", cancelled: "CANCELLED" };

/** Keep one ACP session subscribed across explicit prompts and native wake-ups. */
export class AgyAcpSession {
  private nextRequest = 0;
  private pending?: PendingRequest;
  private sessionId?: string;
  private supportsImages = false;
  private model?: string;
  private closed = false;
  private stepIndex = 0;
  private responseIndex?: number;
  private tools = new Map<string, ToolStep>();

  constructor(private readonly input: Writable, private readonly cwd: string, private readonly publish: (record: unknown) => void) {}

  private async open(nativeId?: string): Promise<string> {
    const handshake = await this.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    this.supportsImages = handshake.agentCapabilities?.promptCapabilities?.image === true;

    const workspace = { cwd: this.cwd, mcpServers: [] };
    const session = nativeId
      ? await this.request("session/resume", { ...workspace, sessionId: nativeId })
      : await this.request("session/new", workspace);
    const sessionId = session.sessionId ?? nativeId;
    if (typeof sessionId !== "string" || !sessionId || (nativeId && sessionId !== nativeId)) {
      throw new Error("agy ACP 未返回预期的原生会话 ID。");
    }
    this.sessionId = sessionId;
    this.publish({ event: "init", conversation_id: sessionId });
    await this.request("session/set_config_option", { sessionId, configId: "mode", value: "accept-edits" });
    return sessionId;
  }

  async prompt(content: string, images: readonly AgyImage[], model?: string, nativeId?: string): Promise<void> {
    const sessionId = this.sessionId ?? await this.open(nativeId);
    if (images.length && !this.supportsImages) throw new Error("当前 agy CLI 的 ACP 接口不支持图片，请更新 agy。");
    if (model && model !== this.model) {
      await this.request("session/set_config_option", { sessionId, configId: "model", value: model });
      this.model = model;
    }
    const result = await this.request("session/prompt", { sessionId }, (id) => this.writePrompt(id, sessionId, content, images));
    const stopReason = result.stopReason;
    const success = stopReason === "end_turn" || stopReason === "stop_sequence";
    this.publish({ event: "result", result: { status: success ? "SUCCESS" : "ERROR",
      ...(!success ? { error: `agy 轮次提前结束（${stopReason ?? "unknown"}）。` } : {}),
    } });
  }

  receive(record: any): void {
    if (record.method) {
      if (record.id !== undefined) {
        // Full Access is configured on the CLI. Cancel any unexpected approval request.
        const answer = record.method === "session/request_permission"
          ? { result: { outcome: { outcome: "cancelled" } } }
          : { error: { code: -32601, message: "Method not supported" } };
        this.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: record.id, ...answer })}\n`);
      } else if (record.method === "session/update" && record.params?.sessionId === this.sessionId) {
        this.update(record.params.update);
      }
      return;
    }
    if (!this.pending || this.pending.id !== record.id) return;
    const pending = this.pending;
    this.pending = undefined;
    if (record.error) {
      const message = typeof record.error.message === "string" ? record.error.message.slice(0, 500) : "请求失败";
      pending.reject(new Error(`agy ACP：${message}`));
    } else pending.resolve(record.result ?? {});
  }

  resetResponse(): void { this.responseIndex = undefined; }

  shutdown(): void {
    this.close();
    if (!this.sessionId || !this.input.writable) return;
    this.input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } })}\n`);
  }

  close(): void {
    this.closed = true;
    this.pending?.reject(new Error("agy ACP 连接已关闭。"));
    this.pending = undefined;
  }

  private request(method: string, params: Record<string, unknown>, send?: (id: number) => Promise<void>): Promise<any> {
    if (this.closed) return Promise.reject(new Error("agy ACP 连接已关闭。"));
    const id = ++this.nextRequest;
    const reply = new Promise<any>((resolve, reject) => { this.pending = { id, resolve, reject }; });
    const write = send ? send(id) : this.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return Promise.all([reply, write]).then(([result]) => result);
  }

  private write(data: string): Promise<void> {
    return new Promise((resolve, reject) => this.input.write(data, (error) => error ? reject(error) : resolve()));
  }

  private async writePrompt(id: number, sessionId: string, content: string, images: readonly AgyImage[]): Promise<void> {
    if (!images.length) {
      await this.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: content }] },
      })}\n`);
      return;
    }
    // ACP expects one JSON line. Stream the image bytes to avoid holding all attachments in memory.
    await this.write(`{"jsonrpc":"2.0","id":${id},"method":"session/prompt","params":{"sessionId":${JSON.stringify(sessionId)},"prompt":[`);
    if (content) await this.write(`${JSON.stringify({ type: "text", text: content })},`);
    for (const [index, image] of images.entries()) {
      await this.write(`${index ? "," : ""}{"type":"image","mimeType":${JSON.stringify(image.mimeType)},"data":"`);
      for await (const chunk of createReadStream(image.path, { encoding: "base64" })) await this.write(chunk);
      await this.write('"}');
    }
    await this.write("]}}\n");
  }

  private update(update: any): void {
    if (update?.sessionUpdate === "usage_update") {
      this.publish({ event: "usage" });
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
    if (update?.sessionUpdate !== "tool_call" && update?.sessionUpdate !== "tool_call_update") return;
    if (typeof update.toolCallId !== "string") return;
    let tool = this.tools.get(update.toolCallId);
    if (!tool) {
      this.responseIndex = undefined;
      tool = { index: ++this.stepIndex };
      this.tools.set(update.toolCallId, tool);
    }
    tool.name = update.title ?? tool.name;
    tool.parameters = update.rawInput ?? tool.parameters;
    const output = Array.isArray(update.content) ? update.content.flatMap((part: any) =>
      part.type === "content" && part.content?.type === "text" ? [part.content.text] : []).join("\n") : "";
    tool.output = update.rawOutput ?? (output || tool.output);
    const state = Object.hasOwn(toolStates, update.status) ? toolStates[update.status] : "ACTIVE";
    this.publish({ event: "step_update", step_update: { step_type: "tool", step_index: tool.index, state,
      tool_info: { name: tool.name, parameters: tool.parameters, output: tool.output },
    } });
    if (state !== "ACTIVE") this.tools.delete(update.toolCallId);
  }
}
