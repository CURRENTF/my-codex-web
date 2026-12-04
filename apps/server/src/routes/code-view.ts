import type { FastifyInstance } from "fastify";
import path from "node:path";
import { z } from "zod";
import { imageMimeFromName } from "../persistence/attachment-store.js";
import type { CodeViewFiles } from "../services/code-view.js";
import { htmlPreviewShell } from "../services/html-preview.js";

export function registerCodeViewRoutes(app: FastifyInstance, { codeFiles }: {
  codeFiles: CodeViewFiles;
}): void {
  const codePathSchema = z.object({ root: z.string().min(1).max(4096), path: z.string().max(4096).default(".") });
  app.get("/api/code/directory", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const input = codePathSchema.parse(request.query);
    return codeFiles.list(input.root, input.path);
  });
  app.get("/api/code/preview", async (_request, reply) => {
    reply.header("cache-control", "private, no-store");
    return reply.type("text/html; charset=utf-8").send(htmlPreviewShell);
  });
  app.get("/api/code/file", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const input = codePathSchema.parse(request.query);
    return codeFiles.read(input.root, input.path);
  });
  app.get("/api/code/download", async (request, reply) => {
    const input = codePathSchema.parse(request.query);
    const file = await codeFiles.download(input.root, input.path);
    reply.header("cache-control", "private, no-store");
    reply.header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file.path))}`);
    reply.header("content-length", String(file.size));
    return reply.type("application/octet-stream").send(file.stream);
  });
  app.get("/api/code/image", async (request, reply) => {
    const input = codePathSchema.parse(request.query);
    const file = await codeFiles.download(input.root, input.path);
    const mime = imageMimeFromName(file.path);
    if (!mime) {
      file.stream.destroy();
      return reply.code(415).send({ message: "此文件不是支持的图片格式。" });
    }
    reply.header("cache-control", "private, no-store");
    reply.header("content-length", String(file.size));
    return reply.type(mime).send(file.stream);
  });
  app.put("/api/code/file", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const input = codePathSchema.extend({ content: z.string().max(1024 * 1024), version: z.string().regex(/^[a-f0-9]{64}$/) }).parse(request.body);
    return codeFiles.save(input.root, input.path, input.content, input.version);
  });
}
