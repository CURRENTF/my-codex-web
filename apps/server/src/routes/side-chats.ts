import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { SessionService } from "../services/session-service.js";
import type { RunMutationOnce } from "./context.js";
import { idSchema, requestIdSchema } from "./schemas.js";

export function registerSideChatRoutes(app: FastifyInstance, { sessions, once }: {
  sessions: SessionService;
  once: RunMutationOnce;
}): void {
  app.post("/api/sessions/:threadId/side-chat", async (request) => {
    const threadId = idSchema.parse((request.params as { threadId: string }).threadId);
    const { anchorTurnId, clientRequestId } = z.object({ anchorTurnId: z.string().nullable().default(null), clientRequestId: requestIdSchema }).parse(request.body ?? {});
    return once(request, clientRequestId, () => sessions.createSideChat(threadId, anchorTurnId));
  });
  app.delete("/api/side-chats/:sideThreadId", async (request, reply) => {
    const { clientRequestId } = z.object({ clientRequestId: requestIdSchema }).parse(request.body);
    await once(request, clientRequestId, () => sessions.closeSideChat(idSchema.parse((request.params as { sideThreadId: string }).sideThreadId)));
    return reply.code(204).send();
  });
}
