import { AgyAdapter } from "./backends/agy-adapter.js";
import { sessionBackend } from "@codex-web/shared-types";
import { BackendRouter } from "./backends/agent-backend.js";
import { PiAdapter } from "./backends/pi-adapter.js";
import { ServiceRestartConflictError, ServiceRestartManager } from "./services/service-restart.js";
import { PromptScheduler } from "./services/prompt-scheduler.js";
import { MachineMetricsSampler } from "./services/machine-metrics.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import Fastify from "fastify";
import type { FastifyReply } from "fastify";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import { z } from "zod";
import { CodexAdapter, JsonRpcError, OperationUncertainError } from "@codex-web/codex-adapter";
import { AppError } from "./infra/app-error.js";
import { config } from "./infra/config.js";
import { Repositories } from "./persistence/database.js";
import { EventGateway } from "./infra/event-gateway.js";
import { ProjectIndexer } from "./services/project-indexer.js";
import { RequestDeduplicator } from "./infra/request-deduplicator.js";
import { ThreadRuntimeRegistry } from "./services/runtime-registry.js";
import { isAllowedSocketContext, localRequestError, localSecurityAllowLists, parseCookieHeader } from "./infra/local-security.js";
import { SessionService } from "./services/session-service.js";
import { KeyedOperationLock } from "./infra/keyed-operation-lock.js";
import { ConnectionRecovery, type AppServerConnectionState } from "./infra/connection-recovery.js";
import { safeErrorForLog } from "./infra/safe-error.js";
import { LoginAttemptLimiter } from "./infra/password-auth.js";
import { AttachmentStore, MAX_ATTACHMENT_BYTES } from "./persistence/attachment-store.js";
import { acceptsSpaDocument } from "./infra/spa-fallback.js";
import { htmlPreviewPolicy } from "./services/html-preview.js";
import { CodeViewFiles } from "./services/code-view.js";
import { restoreSubagentSnapshot } from "./services/subagent-restoration.js";
import { countUpdateBlockingExecutions, SelfUpdateManager } from "./services/self-update.js";

import { registerAuthRoutes } from "./routes/auth.js";
import { registerCodeViewRoutes } from "./routes/code-view.js";
import { registerSystemRoutes } from "./routes/system.js";
import { registerAttachmentRoutes } from "./routes/attachments.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { TeamService } from "./services/team-service.js";
import { registerSessionRoutes } from "./routes/sessions.js";
import { registerSideChatRoutes } from "./routes/side-chats.js";

const compress = promisify(gzip);

function secureEqual(left: string | undefined, right: string): boolean {
  if (!left) return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

export async function createServer() {
  mkdirSync(path.join(config.dataDir, "logs"), { recursive: true, mode: 0o700 });
  const sessionToken = randomBytes(32).toString("base64url");
  const csrfToken = randomBytes(24).toString("base64url");
  const passwordRequired = config.passwordHash !== null;
  const loginLimiter = new LoginAttemptLimiter();
  const { allowedHosts, allowedOrigins } = localSecurityAllowLists(config.host, config.port, config.allowViteOrigin, config.publicOrigins);
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? "info", redact: ["req.headers.cookie", "req.headers.x-csrf-token", "body.text", "body.password"] },
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: config.trustProxy,
  });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1, fields: 0, parts: 1 } });

  const hasSession = (token: string | undefined) => secureEqual(token, sessionToken);
  const setSessionCookie = (reply: FastifyReply) => {
    reply.setCookie(config.sessionCookieName, sessionToken, {
      httpOnly: true,
      sameSite: "strict",
      secure: config.cookieSecure,
      path: "/",
    });
  };

  const repositories = new Repositories(config.databasePath);
  const codeFiles = new CodeViewFiles();
  const machineMetrics = new MachineMetricsSampler();
  const attachments = new AttachmentStore(config.dataDir);
  await attachments.initialize();
  const adapter = new BackendRouter(new CodexAdapter({
    cwd: config.projectRoot,
    codexHome: config.codexHome,
    codexCommand: config.codexCommand,
    socketPath: config.codexSocketPath,
    version: config.version,
  }), new PiAdapter(path.join(config.dataDir, "pi"), config.piCommand), new AgyAdapter(path.join(config.dataDir, "agy"), config.agyCommand));
  const authenticateSocket = (request: IncomingMessage) => {
    return isAllowedSocketContext({ host: request.headers.host, origin: request.headers.origin }, allowedHosts, allowedOrigins)
      && hasSession(parseCookieHeader(request.headers.cookie)[config.sessionCookieName]);
  };
  const events = new EventGateway(authenticateSocket);
  const runtimes = new ThreadRuntimeRegistry(events, repositories);
  const activeUpdateBlockers = () => countUpdateBlockingExecutions(runtimes.list(), runtimes.listSubagents());
  const selfUpdater = new SelfUpdateManager({
    repository: config.updateRepository,
    dataDir: config.dataDir,
    remote: config.updateRemote,
    branch: config.updateBranch,
    restartCommand: config.updateRestartCommand,
    assertSafeToDeploy: () => {
      const activeExecutions = activeUpdateBlockers();
      if (activeExecutions > 0) throw new Error(`验证期间启动了 ${activeExecutions} 个执行，已取消部署。请等待完成后重试更新。`);
    },
  });
  await selfUpdater.initialize();
  const serviceRestart = new ServiceRestartManager({
    command: config.updateRestartCommand,
    cwd: config.projectRoot,
    assertSafe: () => {
      const updateState = selfUpdater.getStatus().state;
      if (updateState === "running" || updateState === "restarting") throw new ServiceRestartConflictError("正在更新，请等待完成后再重启。");
      const activeExecutions = activeUpdateBlockers();
      if (activeExecutions > 0) throw new ServiceRestartConflictError(`仍有 ${activeExecutions} 个执行在运行，请等待完成后再重启。`);
    },
  });
  const projectLocks = new KeyedOperationLock();
  const indexer = new ProjectIndexer(repositories, adapter, projectLocks);
  const sessions = new SessionService(repositories, adapter, indexer, runtimes, projectLocks, attachments);
  const restoreSubagentsSafely = async (context: "startup" | "reconnect") => {
    try {
      await restoreSubagentSnapshot(adapter, runtimes);
    } catch (error) {
      app.log.warn({ error: safeErrorForLog(error), context }, "Failed to restore Subagent status");
    }
  };
  const mutations = new RequestDeduplicator();
  const once = <T>(request: { method: string; url: string }, clientRequestId: string, action: () => Promise<T> | T) =>
    mutations.run(`${request.method}\u0000${request.url}\u0000${clientRequestId}`, action);

  let startupPhase = true;
  let connectionState: AppServerConnectionState = "disconnected";
  const promptScheduler = new PromptScheduler(repositories, sessions, (threadId) => ((threadId && sessionBackend(threadId) !== "codex") || connectionState === "connected") && serviceRestart.getStatus().state !== "restarting", (threadId, scheduledPollingEnabled) => {
    events.publish("session.summary.updated", { reason: "schedule-updated", scheduledPollingEnabled }, { threadId });
  });
  const recovery = new ConnectionRecovery({
    reconcile: () => sessions.reconcileAfterReconnect(),
    onState: (state) => {
      connectionState = state;
      runtimes.handleConnection(state, "codex", adapter.describeCodex(state === "connected").available);
    },
    onRecovered: () => {
      if (!startupPhase && !adapter.codex.requiresLogin) {
        void indexer.scanStartupRoots()
          .then(() => restoreSubagentsSafely("reconnect"))
          .then(() => indexer.scanAllInBackground())
          .catch((error) => app.log.warn({ error: safeErrorForLog(error) }, "Failed to scan Projects after App Server reconnect"));
      }
    },
    onError: (error) => app.log.warn({ error: safeErrorForLog(error) }, "Failed to reconcile Runtime after App Server reconnect; retrying"),
  });
  adapter.on("connection", (event: { state: AppServerConnectionState }) => {
    void recovery.handle(event.state);
  });
  adapter.on("event", (event) => {
    const normalized = sessions.handleEvent(event);
    runtimes.handleEvent(normalized);
    if (normalized.type === "turnCompleted") promptScheduler.handleTurnCompleted(normalized.threadId, normalized.turn);
  });
  adapter.on("pendingRequest", (request) => sessions.handlePendingRequest(request));
  adapter.codex.on("rateLimitsUpdated", () => events.publish("account.rateLimits.updated", {}));
  adapter.on("stderr", (line: string) => app.log.debug({ source: "codex-app-server", bytes: Buffer.byteLength(line) }, "Codex App Server wrote to stderr"));
  adapter.on("warning", (warning) => app.log.warn({ warning: safeErrorForLog(warning) }, "Codex Adapter warning"));
  adapter.on("error", (error) => app.log.error({ error: safeErrorForLog(error) }, "Codex Adapter error"));
  indexer.on("scanComplete", () => {
    events.publish("sessions.rescanned", { completedAt: Date.now() });
    void sessions.recoverDeferredChildren()
      .catch((error) => app.log.warn({ error: safeErrorForLog(error) }, "Deferred Codex child recovery failed; retrying after a later scan"));
  });
  indexer.on("scanError", (error) => app.log.warn({ error: safeErrorForLog(error) }, "Background Project scan failed"));
  sessions.on("deferredRecoveryError", (error) => app.log.warn(
    { error: safeErrorForLog(error) },
    "Deferred Codex child recovery failed; retrying on its bounded background schedule",
  ));
  sessions.on("settingsPersistenceError", (error) => app.log.warn(
    { error: safeErrorForLog(error) },
    "Failed to persist the latest Session model and reasoning settings",
  ));
  sessions.on("autoTitleError", (error) => app.log.warn(
    { error: safeErrorForLog(error) },
    "Failed to generate an automatic Session title",
  ));

  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/api/")) return;
    const securityError = localRequestError(request.method, { host: request.headers.host, origin: request.headers.origin, fetchSite: request.headers["sec-fetch-site"] }, allowedHosts, allowedOrigins);
    if (securityError) return reply.code(403).send({ error: securityError });
    const pathname = request.url.split("?", 1)[0];
    if (pathname === "/api/health" || pathname === "/api/auth/status" || pathname === "/api/auth/login") return;
    if (pathname === "/api/bootstrap" && !passwordRequired) return;
    if (!hasSession(request.cookies[config.sessionCookieName])) {
      return reply.code(401).send({ error: passwordRequired ? "password_required" : "Invalid session" });
    }
    if (request.method !== "GET" && request.method !== "HEAD" && !secureEqual(request.headers["x-csrf-token"] as string | undefined, csrfToken)) {
      return reply.code(403).send({ error: "Invalid CSRF token" });
    }
    const updateState = selfUpdater.getStatus().state;
    if (request.method !== "GET" && request.method !== "HEAD" && serviceRestart.getStatus().state === "restarting") {
      return reply.code(503).send({ error: "restart_in_progress", message: "my-codex-web 正在重启，请稍候。" });
    }
    if (request.method !== "GET" && request.method !== "HEAD" && pathname !== "/api/system/update" && (updateState === "running" || updateState === "restarting")) {
      return reply.code(503).send({ error: "update_in_progress", message: "Codex Web 正在更新，完成后页面会自动刷新。" });
    }
  });

  app.addHook("preHandler", async (request, reply) => {
    if (request.method === "GET" || request.method === "HEAD" || connectionState === "connected") return;
    const pathname = request.url.split("?", 1)[0] ?? "";
    const thread = /^\/api\/sessions\/([^/]+)/.exec(pathname)?.[1];
    const pending = /^\/api\/pending-requests\/([^/]+)/.exec(pathname)?.[1];
    const creating = /^\/api\/projects\/[^/]+\/sessions$/.test(pathname);
    const backend = (request.body as { backend?: string } | undefined)?.backend;
    if ((thread && sessionBackend(decodeURIComponent(thread)) === "codex")
      || (pending && !decodeURIComponent(pending).startsWith("pi-request:"))
      || (creating && (backend === undefined || backend === "codex"))) return reply.code(503).send({ error: "Codex App Server is still reconnecting" });
  });

  app.addHook("onSend", async (request, reply, payload) => {
    const htmlPreview = request.routeOptions.url === "/api/code/preview" && reply.statusCode === 200;
    const socketOrigins = [...allowedOrigins].map((origin) => origin.replace(/^http:/, "ws:").replace(/^https:/, "wss:"));
    reply.header("content-security-policy", htmlPreview ? htmlPreviewPolicy : [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https: http:",
      `connect-src 'self' ${socketOrigins.join(" ")}`,
      "font-src 'self' data:",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
      "form-action 'self'",
    ].join("; "));
    reply.header("x-frame-options", htmlPreview ? "SAMEORIGIN" : "DENY");
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    // Compress history before it crosses the remote SSH tunnel.
    if (request.routeOptions.url === "/api/sessions/:threadId" && reply.statusCode === 200
      && typeof payload === "string" && payload.length >= 1024 && !reply.hasHeader("content-encoding")) {
      reply.header("vary", "Accept-Encoding");
      const acceptsGzip = request.headers["accept-encoding"]?.split(",").some((entry) => {
        const [name, quality] = entry.trim().toLowerCase().split(/\s*;\s*q\s*=\s*/);
        return name === "gzip" && (quality === undefined || Number(quality) > 0);
      });
      if (acceptsGzip) {
        const body = await compress(payload, { level: 1 });
        reply.header("content-encoding", "gzip");
        return body;
      }
    }
    return payload;
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) {
      if (error.statusCode === 500) app.log.error({ error: safeErrorForLog(error) }, "Request failed");
      return reply.code(error.statusCode).send(error.toResponse());
    }
    if (_request.url.startsWith("/api/code/") && error instanceof Error && "code" in error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return reply.code(404).send({ message: "文件或目录已不存在，请刷新目录。" });
      if (code === "EACCES" || code === "EPERM" || code === "EROFS") return reply.code(403).send({ message: "当前服务用户没有读取或保存此文件的权限。" });
    }
    if ((error as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") return reply.code(413).send({ error: "attachment_too_large", message: `单个附件不能超过 ${Math.floor(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MiB。` });
    if (error instanceof z.ZodError) return reply.code(400).send({ error: "Invalid request", details: z.treeifyError(error) });
    if (error instanceof JsonRpcError && /already has an active writer/i.test(error.message)) return reply.code(409).send({
      error: "session_writer_conflict", message: "此对话正被另一个 Codex App Server 占用；请使用共享连接，或在另一端关闭该对话后重试。",
    });
    if (error instanceof OperationUncertainError) {
      return reply.code(503).send({
        error: "operation_uncertain",
        message: "Codex 未确认该操作结果；连接正在重启并重新同步。请先检查当前 Session，再决定是否重试。",
      });
    }
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode && statusCode >= 400 && statusCode < 500) return reply.code(statusCode).send({ error: error instanceof Error ? error.message : "Invalid request" });
    app.log.error({ error: safeErrorForLog(error) }, "Request failed");
    return reply.code(500).send({ error: error instanceof Error ? error.message : "Unknown server error" });
  });

  registerAuthRoutes(app, {
    passwordRequired, loginLimiter, hasSession, setSessionCookie, csrfToken,
    getConnectionState: () => connectionState, adapter, events, runtimes, repositories, sessions,
  });
  registerCodeViewRoutes(app, { codeFiles });
  registerSystemRoutes(app, { selfUpdater, serviceRestart, activeUpdateBlockers, machineMetrics, adapter, once });
  registerAttachmentRoutes(app, { attachments });
  registerProjectRoutes(app, { repositories, sessions, indexer, once });
  const teams = new TeamService(repositories, sessions, runtimes, events, adapter);
  registerSessionRoutes(app, { sessions, repositories, runtimes, promptScheduler, once, teams });
  registerSideChatRoutes(app, { sessions, once });

  const webDist = path.join(config.projectRoot, "apps/web/dist");
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist, wildcard: false,
      setHeaders: (reply, filePath) => {
        const relativePath = path.relative(webDist, filePath);
        if (relativePath === "index.html") {
          reply.header("cache-control", "no-cache");
        } else if (relativePath.startsWith(`assets${path.sep}`) && /-[\w-]{8}\.[^.]+$/.test(path.basename(filePath))) {
          reply.header("cache-control", "public, max-age=31536000, immutable");
        }
      },
    });
    app.setNotFoundHandler((request, reply) => {
      if (!request.url.startsWith("/api/") && acceptsSpaDocument(request.raw.method ?? "", request.headers.accept)) {
        return reply.sendFile("index.html");
      } else reply.code(404).send({ error: "Not found" });
    });
  }

  app.server.on("upgrade", (request, socket, head) => {
    if (request.url === "/api/events") events.handleUpgrade(request, socket, head);
    else socket.destroy();
  });

  adapter.describeForBootstrap(); // Warm the native catalogs without delaying startup.
  await adapter.start();
  await recovery.waitForCurrent();
  startupPhase = false;
  await indexer.scanStartupRoots();
  await restoreSubagentsSafely("startup");
  indexer.scanAllInBackground();

  promptScheduler.start();
  return {
    app, adapter, events, repositories, selfUpdater,
    async close() {
      serviceRestart.dispose();
      await promptScheduler.stop();
      recovery.stop();
      sessions.dispose();
      events.close();
      await adapter.stop();
      repositories.close();
      await app.close();
    },
  };
}
