import type { FastifyInstance } from "fastify";
import { BACKEND_IDS, type ReviewTarget } from "@codex-web/shared-types";
import { z } from "zod";
import type { Repositories } from "../persistence/database.js";
import type { PromptScheduler } from "../services/prompt-scheduler.js";
import type { ThreadRuntimeRegistry } from "../services/runtime-registry.js";
import type { TeamService } from "../services/team-service.js";
import type { SessionService } from "../services/session-service.js";
import { sessionSyncResponse } from "../services/session-sync.js";
import type { RunMutationOnce } from "./context.js";
import { attachmentIdsSchema, idSchema, requestIdSchema, reviewTargetSchema, settingsSchema, skillNamesSchema } from "./schemas.js";

export function registerSessionRoutes(app: FastifyInstance, { sessions, repositories, runtimes, promptScheduler, once, teams }: {
  teams: TeamService;
  sessions: SessionService;
  repositories: Repositories;
  runtimes: ThreadRuntimeRegistry;
  promptScheduler: PromptScheduler;
  once: RunMutationOnce;
}): void {
  app.post("/api/projects/:projectId/teams", async (request) => {
    const projectId = idSchema.parse((request.params as { projectId: string }).projectId);
    const body = z.object({
      title: z.string().trim().min(1).max(200), clientRequestId: requestIdSchema,
      members: z.array(settingsSchema.extend({
        backend: z.enum(BACKEND_IDS), name: z.string().trim().min(1).max(200).optional(), sourceThreadId: idSchema.optional(),
      })).min(2),
    }).parse(request.body);
    return once(request, body.clientRequestId, () => teams.create(projectId, body.title, body.members));
  });
  app.patch("/api/teams/members/:threadId/name", async request => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const { name, clientRequestId } = z.object({ name: z.string().trim().min(1).max(200), clientRequestId: requestIdSchema }).parse(request.body);
    return once(request, clientRequestId, () => teams.renameMember(threadId, name));
  });
  app.patch("/api/teams/members/:threadId/model", async request => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const { model, reasoning, clientRequestId } = z.object({
      model: z.string().trim().min(1), reasoning: z.string().trim().min(1), clientRequestId: requestIdSchema,
    }).parse(request.body);
    return once(request, clientRequestId, () => teams.setMemberModel(threadId, model, reasoning));
  });
  app.get("/api/teams/:id/messages", async request => repositories.teamHistory(idSchema.parse((request.params as { id: string }).id)));
  app.post("/api/teams/:id/messages", async request => {
    const id = idSchema.parse((request.params as { id: string }).id);
    const body = z.object({ text: z.string().trim().min(1).max(100_000), clientRequestId: requestIdSchema }).parse(request.body);
    await once(request, body.clientRequestId, () => teams.send(id, body.text, body.clientRequestId));
    return { ok: true };
  });
  app.get("/api/sessions", async (request) => {
    const query = z.object({ projectId: z.string().optional(), search: z.string().optional(), sortDirection: z.enum(["asc", "desc"]).optional() }).parse(request.query);
    const summaries = await sessions.listSessions(query);
    const enabledSchedules = promptScheduler.enabledThreadIds();
    return summaries.map((summary) => ({ ...summary, scheduledPollingEnabled: enabledSchedules.has(summary.threadId) }));
  });
  app.get("/api/sessions/:threadId/schedule", async (request) => promptScheduler.get(idSchema.parse((request.params as { threadId: string }).threadId)));
  app.put("/api/sessions/:threadId/schedule", async (request) => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const body = z.object({ intervalMinutes: z.number().int().min(1).max(525600), prompt: z.string().trim().min(1).max(32000), enabled: z.boolean(), autoStop: z.boolean().default(false) }).parse(request.body);
    const mapping = repositories.getProjectSession(threadId);
    if (!mapping || mapping.hidden || runtimes.getSideChat(threadId)) throw Object.assign(new Error("任务不存在或不支持定时轮询"), { statusCode: 404 });
    return promptScheduler.set(threadId, body);
  });
  app.get("/api/sessions/:threadId/cost", async (request) => sessions.readSessionCost(idSchema.parse((request.params as { threadId: string }).threadId)));
  app.get("/api/sessions/:threadId", async (request, reply) => {
    const count = z.coerce.number().int().min(0).max(1_000_000).default(0);
    const hash = z.string().max(64).default("");
    const query = z.object({
      sync: z.literal("1").optional(), prefixCount: count, prefixHash: hash, itemCount: count, itemHash: hash,
    }).parse(request.query);
    const payload = await sessions.readSession(idSchema.parse((request.params as { threadId: string }).threadId));
    reply.header("Cache-Control", "no-store");
    return query.sync ? sessionSyncResponse(payload, query.prefixCount, query.prefixHash, query.itemCount, query.itemHash) : payload;
  });
  app.post("/api/sessions/:threadId/viewed", async (request) => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const { clientRequestId } = z.object({ clientRequestId: requestIdSchema }).parse(request.body);
    await once(request, clientRequestId, () => sessions.markViewed(threadId));
    return { ok: true };
  });
  app.patch("/api/sessions/:threadId/settings", async (request) => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const { accessMode, clientRequestId } = z.object({
      accessMode: z.enum(["fullAccess", "workspaceWrite", "readOnly"]),
      clientRequestId: requestIdSchema,
    }).parse(request.body);
    return once(request, clientRequestId, () => sessions.setAccessModeOverride(threadId, accessMode));
  });
  app.patch("/api/sessions/:threadId/name", async (request) => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const { name, clientRequestId } = z.object({ name: z.string().min(1).max(200), clientRequestId: requestIdSchema }).parse(request.body);
    await once(request, clientRequestId, () => threadId.startsWith("team:") ? teams.update(threadId, { title: name }) : sessions.rename(threadId, name));
    return { ok: true, name };
  });
  app.patch("/api/sessions/:threadId/project", async (request) => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const { projectId, clientRequestId } = z.object({ projectId: idSchema, clientRequestId: requestIdSchema }).parse(request.body);
    return once(request, clientRequestId, () => sessions.moveToProject(threadId, projectId));
  });
  app.patch("/api/sessions/:threadId/pin", async (request) => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const { pinned, clientRequestId } = z.object({ pinned: z.boolean(), clientRequestId: requestIdSchema }).parse(request.body);
    return once(request, clientRequestId, () => {
      if (!threadId.startsWith("team:")) return sessions.setPinned(threadId, pinned);
      teams.update(threadId, { pinned });
      return { ok: true, pinned };
    });
  });
  app.post("/api/sessions/:threadId/archive", async (request) => {
    const { clientRequestId } = z.object({ clientRequestId: requestIdSchema }).parse(request.body);
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    await once(request, clientRequestId, () => threadId.startsWith("team:") ? teams.archive(threadId) : sessions.archive(threadId));
    return { ok: true };
  });
  app.post("/api/projects/:projectId/sessions", async (request) => {
    const projectId = idSchema.parse((request.params as { projectId: string }).projectId);
    const body = settingsSchema.extend({ backend: z.enum(BACKEND_IDS).default("codex"), clientRequestId: requestIdSchema }).parse(request.body);
    return once(request, body.clientRequestId, async () => {
      const created = await sessions.createSession(projectId, body, body.clientRequestId);
      return { ...created, runtime: runtimes.get(created.thread.id), goal: null };
    });
  });
  app.patch("/api/sessions/:threadId/backend", async (request) => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const body = settingsSchema.extend({ backend: z.enum(BACKEND_IDS), clientRequestId: requestIdSchema }).parse(request.body);
    return once(request, body.clientRequestId, async () => {
      const switched = await sessions.switchBackend(threadId, body, body.clientRequestId);
      return { ...switched, runtime: runtimes.get(switched.thread.id), goal: null };
    });
  });
  app.post("/api/sessions/:threadId/turns", async (request) => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const body = settingsSchema.extend({ text: z.string().trim().max(100_000).default(""), skillNames: skillNamesSchema, attachmentIds: attachmentIdsSchema, clientRequestId: requestIdSchema, clientUserMessageId: requestIdSchema })
      .refine((value) => value.text.length > 0 || value.attachmentIds.length > 0, { message: "消息或附件至少需要一项" }).parse(request.body);
    return once(request, body.clientRequestId, () => sessions.startTurn(threadId, teams.memberInput(threadId, body.text), body, body.clientRequestId));
  });
  app.post("/api/sessions/:threadId/steer", async (request) => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const body = z.object({ text: z.string().trim().max(100_000).default(""), skillNames: skillNamesSchema, attachmentIds: attachmentIdsSchema, expectedTurnId: idSchema, clientRequestId: requestIdSchema, clientUserMessageId: requestIdSchema })
      .refine((value) => value.text.length > 0 || value.attachmentIds.length > 0, { message: "消息或附件至少需要一项" }).parse(request.body);
    return once(request, body.clientRequestId, () => sessions.steer(threadId, teams.memberInput(threadId, body.text), body.expectedTurnId, body.clientUserMessageId, body.clientRequestId, body.skillNames, body.attachmentIds));
  });
  app.post("/api/sessions/:threadId/compact", async (request) => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const { clientRequestId } = z.object({ clientRequestId: requestIdSchema }).parse(request.body);
    await once(request, clientRequestId, () => sessions.compact(threadId));
    return { ok: true };
  });
  app.post("/api/sessions/:threadId/review", async (request) => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const { target, clientRequestId } = z.object({ target: reviewTargetSchema, clientRequestId: requestIdSchema }).parse(request.body);
    return once(request, clientRequestId, () => sessions.startReview(threadId, target as ReviewTarget));
  });
  app.post("/api/sessions/:threadId/interrupt", async (request) => {
    const { clientRequestId } = z.object({ clientRequestId: requestIdSchema }).parse(request.body);
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    await once(request, clientRequestId, () => {
      if (threadId.startsWith("team:")) return teams.stop(threadId);
      teams.cancelPending(threadId);
      return sessions.interrupt(threadId);
    });
    return { ok: true };
  });
  app.post("/api/sessions/:threadId/resolve-uncertain-turn", async (request) => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const { clientRequestId } = z.object({ clientRequestId: requestIdSchema }).parse(request.body);
    return once(request, clientRequestId, () => sessions.resolveUncertainTurn(threadId));
  });
  app.post("/api/sessions/:threadId/forks", async (request) => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const body = z.object({ lastTurnId: z.string().nullable(), inheritGoal: z.boolean().default(false), empty: z.boolean().default(false), prefill: z.string().max(100_000).optional(), clientRequestId: requestIdSchema }).parse(request.body);
    return once(request, body.clientRequestId, () => sessions.fork(threadId, body.lastTurnId, body.inheritGoal, body.clientRequestId, body.empty, body.prefill));
  });
  app.get("/api/sessions/:threadId/goal", async (request) => sessions.getGoal(idSchema.parse((request.params as { threadId: string }).threadId)));
  app.put("/api/sessions/:threadId/goal", async (request) => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const { clientRequestId, ...body } = z.object({ objective: z.string().min(1).max(2_000).optional(), status: z.enum(["active", "paused", "blocked", "usageLimited", "budgetLimited", "complete"]).optional(), tokenBudget: z.number().int().positive().nullable().optional(), clientRequestId: requestIdSchema }).parse(request.body);
    return once(request, clientRequestId, () => sessions.setGoal({ threadId, ...body }));
  });
  app.delete("/api/sessions/:threadId/goal", async (request, reply) => {
    const { clientRequestId } = z.object({ clientRequestId: requestIdSchema }).parse(request.body);
    await once(request, clientRequestId, () => sessions.clearGoal(idSchema.parse((request.params as { threadId: string }).threadId)));
    return reply.code(204).send();
  });
  app.post("/api/pending-requests/:requestId/respond", async (request) => {
    const requestId = idSchema.parse((request.params as { requestId: string }).requestId);
    const { allow, answers, clientRequestId } = z.object({
      allow: z.boolean(),
      answers: z.record(z.string().min(1).max(200), z.array(z.string().max(4_000)).max(10)).optional().default({}),
      clientRequestId: requestIdSchema,
    }).parse(request.body);
    await once(request, clientRequestId, () => sessions.respondPendingRequest(requestId, allow, answers));
    return { ok: true };
  });
}
