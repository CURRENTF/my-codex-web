import { z } from "zod";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "../persistence/attachment-store.js";

export const idSchema = z.string().min(1).max(200);
export const requestIdSchema = z.string().uuid().or(z.string().min(12).max(200));
export const settingsSchema = z.object({
  model: z.string().nullable().optional(),
  reasoning: z.string().nullable().optional(),
  serviceTier: z.string().nullable().optional(),
  accessMode: z.enum(["fullAccess", "workspaceWrite", "readOnly"]).optional(),
});
export const skillNamesSchema = z.array(z.string().trim().min(1).max(200)).max(20).default([]);
export const attachmentIdsSchema = z.array(z.string().uuid()).max(MAX_ATTACHMENTS_PER_MESSAGE).default([]);
export const reviewTargetSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("uncommittedChanges") }),
  z.object({ type: z.literal("baseBranch"), branch: z.string().trim().min(1).max(500) }),
  z.object({ type: z.literal("commit"), sha: z.string().trim().min(1).max(200), title: z.string().max(500).nullable().default(null) }),
  z.object({ type: z.literal("custom"), instructions: z.string().trim().min(1).max(10_000) }),
]);
