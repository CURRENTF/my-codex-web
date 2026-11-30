import type { FastifyInstance } from "fastify";
import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { streamLocalFile, type AttachmentStore } from "../persistence/attachment-store.js";

export function registerAttachmentRoutes(app: FastifyInstance, { attachments }: {
  attachments: AttachmentStore;
}): void {
  app.post("/api/attachments", async (request, reply) => {
    const part = await request.file();
    if (!part || part.fieldname !== "file") return reply.code(400).send({ error: "attachment_missing", message: "请选择一个文件。" });
    return reply.code(201).send(await attachments.save(part));
  });
  app.get("/api/attachments/:attachmentId/content", async (request, reply) => {
    const attachmentId = z.string().uuid().parse((request.params as { attachmentId: string }).attachmentId);
    const download = z.object({ download: z.enum(["0", "1"]).optional() }).parse(request.query).download === "1";
    try {
      const content = await attachments.content(attachmentId);
      const disposition = download || content.metadata.kind === "file" ? "attachment" : "inline";
      reply.header("cache-control", "private, max-age=31536000, immutable");
      reply.header("content-disposition", `${disposition}; filename*=UTF-8''${encodeURIComponent(content.metadata.name)}`);
      reply.header("content-length", String(content.metadata.size));
      return reply.type(content.metadata.mimeType).send(streamLocalFile(content.path));
    } catch {
      return reply.code(404).send({ error: "attachment_not_found", message: "附件不存在或已过期。" });
    }
  });
  app.delete("/api/attachments/:attachmentId", async (request, reply) => {
    const attachmentId = z.string().uuid().parse((request.params as { attachmentId: string }).attachmentId);
    try {
      const removed = await attachments.removeDraft(attachmentId);
      return removed ? reply.code(204).send() : reply.code(409).send({ error: "attachment_claimed", message: "已发送的附件不能删除。" });
    } catch {
      return reply.code(404).send({ error: "attachment_not_found", message: "附件不存在或已过期。" });
    }
  });
  app.get("/api/local-images/:token/content", async (request, reply) => {
    const token = z.string().uuid().parse((request.params as { token: string }).token);
    const content = attachments.openLocalImage(token);
    if (!content || !existsSync(content.path)) return reply.code(404).send({ error: "image_not_found", message: "图片不存在。" });
    reply.header("cache-control", "private, max-age=31536000, immutable");
    reply.header("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(path.basename(content.path))}`);
    return reply.type(content.mimeType).send(streamLocalFile(content.path));
  });
  app.get("/api/local-paths/:token/content", async (request, reply) => {
    const token = z.string().uuid().parse((request.params as { token: string }).token);
    const content = attachments.openLocalPath(token);
    if (!content || !existsSync(content.path)) return reply.code(404).send({ error: "image_not_found", message: "图片不存在。" });
    reply.header("cache-control", "private, no-store");
    reply.header("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(path.basename(content.path))}`);
    return reply.type(content.mimeType).send(streamLocalFile(content.path));
  });
}
