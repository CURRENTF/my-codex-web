import type { AttachmentReference, SkillReference } from "@codex-web/shared-types";
import type { AgentBackend } from "../backends/agent-backend.js";
import type { AttachmentStore } from "../persistence/attachment-store.js";
import type { Repositories } from "../persistence/database.js";
import type { ThreadRuntimeRegistry } from "./runtime-registry.js";
import { UnknownSkillError } from "./session-errors.js";
import { restoreSnapshotSkillReferences, type SessionSnapshot } from "./session-snapshot.js";

export function removeSkillMentions(text: string, names: readonly string[]): string {
  let next = text;
  for (const name of [...names].sort((left, right) => right.length - left.length)) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    next = next.replace(new RegExp(`(?:^|\\s)\\$${escaped}(?=$|\\s|[.,;:!?，。；：！？])`, "g"), (match) => match.startsWith(" ") ? " " : "");
  }
  return next.replace(/[ \t]{2,}/g, " ").replace(/^[ \t]+/gm, "").trim();
}

export class SessionMessageReferences {
  constructor(
    private readonly repositories: Repositories,
    private readonly adapter: AgentBackend,
    private readonly runtimes: ThreadRuntimeRegistry,
    private readonly attachments?: AttachmentStore,
  ) {}

  async resolveSkills(cwd: string, skillNames: readonly string[]): Promise<{ skills: SkillReference[]; textNames: string[] }> {
    const textNames = [...new Set(skillNames.map((name) => name.trim()).filter(Boolean))];
    if (!textNames.length) return { skills: [], textNames: [] };
    const available = await this.adapter.listSkills(cwd);
    const byName = new Map(available.map((skill) => [skill.name, skill]));
    const unknown = textNames.filter((name) => !byName.has(name));
    if (unknown.length) throw new UnknownSkillError(unknown);
    return {
      textNames,
      skills: textNames.map((name) => {
        const skill = byName.get(name)!;
        return { name: skill.name, path: skill.path };
      }),
    };
  }

  async resolveAttachments(ids: readonly string[]): Promise<AttachmentReference[]> {
    if (!ids.length) return [];
    if (!this.attachments) throw new Error("附件服务尚未初始化");
    const resolved = await this.attachments.resolvePromptAttachments(ids);
    await this.attachments.claim(ids);
    return resolved;
  }

  withPersistedSkillReferences(threadId: string, snapshot: SessionSnapshot): SessionSnapshot {
    if (this.runtimes.getSideChat(threadId)) return snapshot;
    const references = new Map((this.repositories.listMessageSkillReferences?.(threadId) ?? [])
      .map((row) => [row.client_user_message_id, row.skill_names] as const));
    return references.size ? restoreSnapshotSkillReferences(snapshot, references) : snapshot;
  }

  async withPersistedAttachmentReferences(threadId: string, snapshot: SessionSnapshot): Promise<SessionSnapshot> {
    if (!this.attachments || this.runtimes.getSideChat(threadId)) return snapshot;
    const references = new Map((this.repositories.listMessageAttachmentReferences?.(threadId) ?? [])
      .map((row) => [row.client_user_message_id, row.attachment_ids] as const));
    return references.size ? this.attachments.restoreThreadAttachments(snapshot, references) : snapshot;
  }

  persistSkillReferences(threadId: string, clientUserMessageId: string, skillNames: readonly string[]): void {
    if (!skillNames.length || this.runtimes.getSideChat(threadId)) return;
    this.repositories.setMessageSkillReferences?.(threadId, clientUserMessageId, skillNames);
  }

  removePersistedSkillReferences(threadId: string, clientUserMessageId: string): void {
    if (this.runtimes.getSideChat(threadId)) return;
    this.repositories.removeMessageSkillReferences?.(threadId, clientUserMessageId);
  }

  persistAttachmentReferences(threadId: string, clientUserMessageId: string, attachmentIds: readonly string[]): void {
    if (!attachmentIds.length || this.runtimes.getSideChat(threadId)) return;
    this.repositories.setMessageAttachmentReferences?.(threadId, clientUserMessageId, attachmentIds);
  }

  removePersistedAttachmentReferences(threadId: string, clientUserMessageId: string): void {
    if (this.runtimes.getSideChat(threadId)) return;
    this.repositories.removeMessageAttachmentReferences?.(threadId, clientUserMessageId);
  }
}
