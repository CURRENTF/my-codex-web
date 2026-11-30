import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Repositories } from "../persistence/database.js";
import { listDirectories } from "../services/directory-browser.js";
import { pickDirectory, revealDirectory } from "../services/native-directory-picker.js";
import type { ProjectIndexer } from "../services/project-indexer.js";
import type { SessionService } from "../services/session-service.js";
import type { RunMutationOnce } from "./context.js";
import { idSchema, requestIdSchema } from "./schemas.js";

export function registerProjectRoutes(app: FastifyInstance, { repositories, sessions, indexer, once }: {
  repositories: Repositories;
  sessions: SessionService;
  indexer: ProjectIndexer;
  once: RunMutationOnce;
}): void {
  app.get("/api/projects", async () => repositories.listProjects());
  app.get("/api/projects/:projectId/skills", async (request) => sessions.listProjectSkills(idSchema.parse((request.params as { projectId: string }).projectId)));
  app.get("/api/preferences", async () => repositories.getPreferences());
  app.patch("/api/preferences", async (request) => {
    const { clientRequestId, ...changes } = z.object({
    sidebarMode: z.enum(["recent", "projects"]).optional(), sortDirection: z.enum(["asc", "desc"]).optional(),
    sideChatWidth: z.number().min(28).max(65).optional(), lastProjectId: z.string().nullable().optional(),
    lastThreadId: z.string().nullable().optional(), fullAccessNoticeSeenProjects: z.array(idSchema).max(2_000).optional(), clientRequestId: requestIdSchema,
    }).parse(request.body);
    return once(request, clientRequestId, () => repositories.setPreferences(changes));
  });

  app.post("/api/system/pick-directory", async (request) => {
    const { clientRequestId } = z.object({ clientRequestId: requestIdSchema }).parse(request.body);
    return once(request, clientRequestId, async () => ({ path: await pickDirectory() }));
  });
  app.get("/api/system/directories", async (request) => {
    const { path: directoryPath } = z.object({ path: z.string().trim().max(4_096).optional() }).parse(request.query);
    return listDirectories(directoryPath);
  });
  app.post("/api/projects", async (request) => {
    const body = z.object({ path: z.string().min(1), name: z.string().min(1).max(100).optional(), clientRequestId: requestIdSchema }).parse(request.body);
    return once(request, body.clientRequestId, () => indexer.addProject(body.path, body.name));
  });
  app.patch("/api/projects/:projectId", async (request) => {
    const projectId = idSchema.parse((request.params as { projectId: string }).projectId);
    const { clientRequestId, ...body } = z.object({
      name: z.string().min(1).max(100).optional(), orderIndex: z.number().int().min(0).optional(),
      defaultModel: z.string().nullable().optional(), defaultReasoning: z.string().nullable().optional(),
      defaultAccessMode: z.enum(["fullAccess", "workspaceWrite", "readOnly"]).optional(),
      clientRequestId: requestIdSchema,
    }).parse(request.body);
    return once(request, clientRequestId, () => repositories.updateProject(projectId, body));
  });
  app.delete("/api/projects/:projectId", async (request, reply) => {
    const { clientRequestId } = z.object({ clientRequestId: requestIdSchema }).parse(request.body);
    await once(request, clientRequestId, () => sessions.removeProject(idSchema.parse((request.params as { projectId: string }).projectId)));
    return reply.code(204).send();
  });
  app.post("/api/projects/:projectId/rescan", async (request) => {
    const { clientRequestId } = z.object({ clientRequestId: requestIdSchema }).parse(request.body);
    const project = repositories.getProject(idSchema.parse((request.params as { projectId: string }).projectId));
    if (!project) throw new Error("Project not found");
    await once(request, clientRequestId, async () => { await indexer.scanRoot(project); indexer.scanAllInBackground(); });
    return { ok: true };
  });
  app.post("/api/projects/:projectId/reveal", async (request) => {
    const { clientRequestId } = z.object({ clientRequestId: requestIdSchema }).parse(request.body);
    const project = repositories.getProject(idSchema.parse((request.params as { projectId: string }).projectId));
    if (!project) throw new Error("Project not found");
    if (!project.available) throw new Error("Project directory is unavailable");
    await once(request, clientRequestId, () => revealDirectory(project.canonicalPath));
    return { ok: true };
  });
}
