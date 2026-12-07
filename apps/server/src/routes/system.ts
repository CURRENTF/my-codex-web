import type { FastifyInstance } from "fastify";
import { BACKEND_IDS } from "@codex-web/shared-types";
import { z } from "zod";
import type { BackendRouter } from "../backends/agent-backend.js";
import type { MachineMetricsSampler } from "../services/machine-metrics.js";
import { ServiceRestartConflictError, type ServiceRestartManager } from "../services/service-restart.js";
import type { SelfUpdateManager } from "../services/self-update.js";
import type { RunMutationOnce } from "./context.js";
import { requestIdSchema } from "./schemas.js";

export function registerSystemRoutes(app: FastifyInstance, { selfUpdater, serviceRestart, activeUpdateBlockers, machineMetrics, adapter, once }: {
  selfUpdater: SelfUpdateManager;
  serviceRestart: ServiceRestartManager;
  activeUpdateBlockers: () => number;
  machineMetrics: MachineMetricsSampler;
  adapter: BackendRouter;
  once: RunMutationOnce;
}): void {
  app.get("/api/system/update", async (_request, reply) => {
    reply.header("cache-control", "no-store, max-age=0");
    return selfUpdater.getStatus();
  });
  app.get("/api/system/restart", async (_request, reply) => {
    reply.header("cache-control", "no-store, max-age=0");
    return serviceRestart.getStatus();
  });
  app.post("/api/system/restart", async (request, reply) => {
    const { clientRequestId } = z.object({ clientRequestId: requestIdSchema }).parse(request.body);
    const status = await once(request, clientRequestId, async () => serviceRestart.start());
    return reply.code(202).send(status);
  });
  app.post("/api/system/update", async (request, reply) => {
    if (serviceRestart.getStatus().state === "restarting") throw new ServiceRestartConflictError("服务正在重启，请稍候。");
    const { clientRequestId } = z.object({ clientRequestId: requestIdSchema }).parse(request.body);
    const activeExecutions = activeUpdateBlockers();
    if (activeExecutions > 0) return reply.code(409).send({ error: "active_turns", message: `仍有 ${activeExecutions} 个执行在运行，请等待完成后再更新。` });
    const status = await once(request, clientRequestId, () => {
      if (serviceRestart.getStatus().state === "restarting") throw new ServiceRestartConflictError("服务正在重启，请稍候。");
      return selfUpdater.start();
    });
    return reply.code(202).send(status);
  });
  app.get("/api/models", async () => adapter.models);
  app.get("/api/account/rate-limits", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const { backend } = z.object({ backend: z.enum(BACKEND_IDS).default("codex") }).parse(request.query);
    return adapter.readAccountRateLimits(backend);
  });
  app.get("/api/backends", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const { refresh } = z.object({ refresh: z.enum(["0", "1"]).default("0") }).parse(request.query);
    return adapter.describe(refresh === "1");
  });
  app.get("/api/backends/:backendId", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const backend = z.enum(BACKEND_IDS).parse((request.params as { backendId: string }).backendId);
    const { refresh } = z.object({ refresh: z.enum(["0", "1"]).default("0") }).parse(request.query);
    return adapter.describeBackend(backend, refresh === "1");
  });
  app.get("/api/machine-metrics", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return machineMetrics.read();
  });
}
