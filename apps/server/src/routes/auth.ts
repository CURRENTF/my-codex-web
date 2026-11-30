import type { FastifyInstance } from "fastify";
import type { FastifyReply } from "fastify";
import { z } from "zod";
import type { BackendRouter } from "../backends/agent-backend.js";
import { config } from "../infra/config.js";
import type { AppServerConnectionState } from "../infra/connection-recovery.js";
import type { Repositories } from "../persistence/database.js";
import type { EventGateway } from "../infra/event-gateway.js";
import { verifyPassword, type LoginAttemptLimiter } from "../infra/password-auth.js";
import type { ThreadRuntimeRegistry } from "../services/runtime-registry.js";
import type { SessionService } from "../services/session-service.js";

export function registerAuthRoutes(app: FastifyInstance, { passwordRequired, loginLimiter, hasSession, setSessionCookie, getConnectionState, adapter, events, runtimes, repositories, sessions, csrfToken }: {
  passwordRequired: boolean;
  loginLimiter: LoginAttemptLimiter;
  hasSession: (token: string | undefined) => boolean;
  setSessionCookie: (reply: FastifyReply) => void;
  getConnectionState: () => AppServerConnectionState;
  adapter: BackendRouter;
  events: EventGateway;
  runtimes: ThreadRuntimeRegistry;
  repositories: Repositories;
  sessions: SessionService;
  csrfToken: string;
}): void {
  app.get("/api/health", async (request) => {
    if (passwordRequired && !hasSession(request.cookies[config.sessionCookieName])) return { ok: true };
    return { ok: true, connection: getConnectionState(), codexHome: config.codexHome };
  });
  app.get("/api/auth/status", async (request) => ({
    passwordRequired,
    authenticated: !passwordRequired || hasSession(request.cookies[config.sessionCookieName]),
  }));
  app.post("/api/auth/login", async (request, reply) => {
    const retryAfter = loginLimiter.retryAfterSeconds(request.ip);
    if (retryAfter > 0) {
      reply.header("retry-after", String(retryAfter));
      return reply.code(429).send({ error: "too_many_attempts", message: "尝试次数过多，请稍后再试。" });
    }
    const { password } = z.object({ password: z.string().min(1).max(256) }).parse(request.body);
    if (passwordRequired && !verifyPassword(password, config.passwordHash!)) {
      const blockedFor = loginLimiter.recordFailure(request.ip);
      if (blockedFor > 0) reply.header("retry-after", String(blockedFor));
      return reply.code(401).send({ error: "invalid_password", message: "密码不正确。" });
    }
    loginLimiter.recordSuccess(request.ip);
    setSessionCookie(reply);
    return { ok: true };
  });
  app.get("/api/bootstrap", async (_request, reply) => {
    reply.header("cache-control", "no-store, max-age=0");
    if (!passwordRequired) setSessionCookie(reply);
    // Read Codex readiness with the event sequence below, after the other backends finish probing.
    const backends = (await adapter.describe()).map((backend) =>
      backend.id === "codex" ? adapter.describeCodex(getConnectionState() === "connected") : backend);
    return {
      eventSeq: events.currentSeq,
      connection: { state: "connected", codexVersion: null },
      authReady: true,
      backends,
      csrfToken,
      projects: repositories.listProjects(),
      preferences: repositories.getPreferences(),
      models: adapter.models,
      runtimeStates: runtimes.list(),
      activeSideChats: runtimes.listSideChats(),
      subagents: runtimes.listSubagents(),
      itemDeltas: runtimes.listItemDeltas(),
      sessionPrefills: sessions.listPrefills(),
      pendingRequests: runtimes.listPendingRequests(),
    };
  });
}
