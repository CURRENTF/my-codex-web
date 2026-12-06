import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SessionSettings } from "@codex-web/shared-types";
import { AgyAcpSession, type AgyImage } from "./agy-acp.js";

/** Read-only CLI commands. Diagnostics may contain credentials; never return raw stderr. */
export function agyQuery(command: string, cwd: string, args: string[]): Promise<any> {
  return new Promise((resolve, reject) => {
    execFile(command, ["--output-format", "json", ...args], { cwd, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) { reject(new Error("无法查询 agy。请确认服务用户已安装、登录 agy，并可运行 agy models。")); return; }
      try {
        const result = JSON.parse(stdout);
        if (result.status !== "SUCCESS") throw new Error("query failed");
        resolve(result.command?.data);
      } catch { reject(new Error("agy 返回的查询结果无效，请检查 CLI 版本。")); }
    });
  });
}

/** Own the CLI process for one active Web session, including its idle periods. */
export class AgyProcess extends EventEmitter {
  static async probeModels(command: string) {
    const cwd = await mkdtemp(path.join(tmpdir(), "codex-web-agy-models-"));
    const probe = new AgyProcess(command, cwd);
    let timeout: NodeJS.Timeout | undefined;
    try {
      probe.start();
      return await Promise.race([
        probe.acp!.describeModels(),
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("agy ACP 模型查询超时。")), 8_000); }),
      ]);
    } finally {
      clearTimeout(timeout);
      if (probe.child) await probe.stop();
      await rm(cwd, { recursive: true, force: true });
    }
  }

  private child?: ChildProcessWithoutNullStreams;
  private acp?: AgyAcpSession;
  private buffer = "";
  private closed = false;
  private stopping = false;
  private forceTimer?: NodeJS.Timeout;
  private killTimer?: NodeJS.Timeout;
  private failure?: string;
  readonly done: Promise<void>;
  private resolveDone!: () => void;

  constructor(private readonly command: string, private readonly cwd: string) {
    super();
    this.done = new Promise((resolve) => { this.resolveDone = resolve; });
  }

  start(): void {
    const child = spawn(this.command, ["acp", "--dangerously-skip-permissions"], {
      cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32",
    });
    this.child = child;
    this.acp = new AgyAcpSession(child.stdin, this.cwd, (record) => {
      if (this.stopping) return;
      try { this.emit("record", record); }
      catch { this.fail("无法保存 agy 会话输出。"); }
    });
    child.stdout.setEncoding("utf8");
    child.stderr.resume();
    child.stdout.on("data", (chunk: string) => {
      if (this.stopping) return;
      this.buffer += chunk;
      if (Buffer.byteLength(this.buffer) > 16 * 1024 * 1024) {
        this.fail("agy 流式记录超过大小限制。");
        return;
      }
      let end: number;
      while (!this.stopping && (end = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, end).trim();
        this.buffer = this.buffer.slice(end + 1);
        if (line) this.record(line);
      }
    });
    child.on("error", () => this.fail("无法启动 agy，请检查 CODEX_WEB_AGY_BIN 和服务用户的 CLI 安装。"));
    child.stdin.on("error", () => this.fail("agy 输入连接已关闭。"));
    child.on("close", () => {
      if (!this.stopping && this.buffer.trim()) this.record(this.buffer.trim());
      this.closed = true;
      clearTimeout(this.forceTimer);
      clearTimeout(this.killTimer);
      this.acp?.close();
      try { this.emit("finished", this.failure); }
      finally { this.resolveDone(); }
    });
  }

  prompt(content: string, images: readonly AgyImage[], settings: SessionSettings, nativeId?: string, context?: string): void {
    void this.acp?.prompt(content, images, settings, nativeId, context).catch((error: Error) => this.fail(error.message));
  }

  steer(content: string, images: readonly AgyImage[]): Promise<void> {
    if (!this.acp) throw new Error("agy ACP 连接已关闭。");
    return this.acp.steer(content, images);
  }

  resetResponse(): void { this.acp?.resetResponse(); }

  private record(line: string): void {
    try { this.acp?.receive(JSON.parse(line)); }
    catch { this.fail("无法解析或保存 agy 流式输出。"); }
  }

  private fail(message: string): void {
    if (this.closed || this.stopping) return;
    this.failure = message;
    void this.stop();
  }

  async stop(): Promise<void> {
    if (!this.closed && !this.stopping) {
      this.stopping = true;
      this.acp?.shutdown();
      this.child?.stdin.end();
      this.forceTimer = setTimeout(() => {
        this.failure ??= "agy 未确认停止，已终止其进程组；请检查外部工具是否仍在运行。";
        this.signal("SIGTERM");
        this.killTimer = setTimeout(() => this.signal("SIGKILL"), 1000);
        this.killTimer.unref();
      }, 5000);
      this.forceTimer.unref();
    }
    await this.done;
  }

  private signal(signal: NodeJS.Signals): void {
    try {
      if (process.platform !== "win32" && this.child?.pid) process.kill(-this.child.pid, signal);
      else this.child?.kill(signal);
    } catch { /* The owned process has already exited. */ }
  }
}
