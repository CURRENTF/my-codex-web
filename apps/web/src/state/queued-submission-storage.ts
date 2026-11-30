import { appStorageKey } from "../lib/app-base";
import type { UploadedAttachment } from "@codex-web/shared-types";
import type { QueuedTurnBarrier } from "../features/composer/queued-turn-barrier";
import type { QueuedMessageSettings, QueuedSlashCommand, QueuedSubmission, QueuedUserMessage } from "./store-types";

const QUEUED_SUBMISSIONS_STORAGE_KEY = appStorageKey("codex-web:queued-submissions:v2");
const QUEUED_EFFECTIVE_SETTINGS_STORAGE_KEY = appStorageKey("codex-web:queued-effective-settings:v1");
const QUEUED_TURN_BARRIERS_STORAGE_KEY = appStorageKey("codex-web:queued-turn-barriers:v1");
const LEGACY_QUEUED_SLASH_STORAGE_KEY = appStorageKey("codex-web:queued-slash-commands:v1");
const LEGACY_QUEUED_USER_MESSAGE_STORAGE_KEY = appStorageKey("codex-web:queued-user-messages:v1");

function parseQueuedSlashCommand(value: unknown): QueuedSlashCommand | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<QueuedSlashCommand>;
  return typeof candidate.raw === "string" && typeof candidate.clientRequestId === "string" && typeof candidate.createdAt === "number"
    ? candidate as QueuedSlashCommand
    : null;
}

function parseQueuedUserMessage(value: unknown): QueuedUserMessage | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<QueuedUserMessage>;
  const validAccessMode = candidate.accessMode === "fullAccess" || candidate.accessMode === "workspaceWrite" || candidate.accessMode === "readOnly";
  const validAttachments = candidate.attachments === undefined || (Array.isArray(candidate.attachments) && candidate.attachments.every((attachment) => attachment && typeof attachment === "object" && typeof attachment.id === "string" && typeof attachment.name === "string"));
  const validServiceTier = candidate.serviceTier === undefined || candidate.serviceTier === null || typeof candidate.serviceTier === "string";
  return typeof candidate.text === "string" && Array.isArray(candidate.skillNames) && candidate.skillNames.every((name) => typeof name === "string")
    && typeof candidate.model === "string" && typeof candidate.reasoning === "string" && validAccessMode && validAttachments
    && validServiceTier
    && typeof candidate.clientRequestId === "string" && typeof candidate.clientUserMessageId === "string" && typeof candidate.createdAt === "number"
    ? { ...candidate, serviceTier: candidate.serviceTier ?? null, attachments: candidate.attachments ?? [] } as QueuedUserMessage
    : null;
}

function parseQueuedMessageSettings(value: unknown): QueuedMessageSettings | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<QueuedMessageSettings>;
  const validAccessMode = candidate.accessMode === "fullAccess" || candidate.accessMode === "workspaceWrite" || candidate.accessMode === "readOnly";
  const validServiceTier = candidate.serviceTier === null || typeof candidate.serviceTier === "string";
  return typeof candidate.model === "string" && typeof candidate.reasoning === "string" && validServiceTier && validAccessMode
    ? candidate as QueuedMessageSettings
    : null;
}

function parseQueuedTurnBarrier(value: unknown): QueuedTurnBarrier | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<QueuedTurnBarrier>;
  const validTurnId = candidate.turnId === undefined || typeof candidate.turnId === "string";
  return typeof candidate.clientRequestId === "string" && (candidate.previousLatestTurnId === null || typeof candidate.previousLatestTurnId === "string") && validTurnId
    ? candidate as QueuedTurnBarrier
    : null;
}

function parseQueuedSubmission(value: unknown): QueuedSubmission | null {
  if (!value || typeof value !== "object") return null;
  const kind = (value as { kind?: unknown }).kind;
  if (kind === "command") {
    const command = parseQueuedSlashCommand(value);
    return command ? { ...command, kind } : null;
  }
  if (kind === "message") {
    const message = parseQueuedUserMessage(value);
    return message ? { ...message, kind } : null;
  }
  return null;
}

function parseQueuedSubmissionRecord(value: unknown): Record<string, QueuedSubmission[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).flatMap(([threadId, queue]) => {
    if (!Array.isArray(queue)) return [];
    const submissions = queue.flatMap((submission) => {
      const parsed = parseQueuedSubmission(submission);
      return parsed ? [parsed] : [];
    });
    return submissions.length ? [[threadId, submissions]] : [];
  }));
}

function parseLegacyRecord<T>(raw: string | null, parse: (value: unknown) => T | null): Record<string, T> {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).flatMap(([threadId, item]) => {
      const parsed = parse(item);
      return parsed ? [[threadId, parsed]] : [];
    }));
  } catch {
    return {};
  }
}

function readStorageValue(key: string): string | null {
  if (typeof window === "undefined") return null;
  try { return window.localStorage.getItem(key); }
  catch { return null; }
}

function readQueuedSubmissions(): Record<string, QueuedSubmission[]> {
  if (typeof window === "undefined") return {};
  const current = readStorageValue(QUEUED_SUBMISSIONS_STORAGE_KEY);
  if (current !== null) {
    try { return parseQueuedSubmissionRecord(JSON.parse(current)); }
    catch { return {}; }
  }
  const commands = parseLegacyRecord(readStorageValue(LEGACY_QUEUED_SLASH_STORAGE_KEY), parseQueuedSlashCommand);
  const messages = parseLegacyRecord(readStorageValue(LEGACY_QUEUED_USER_MESSAGE_STORAGE_KEY), parseQueuedUserMessage);
  const threadIds = new Set([...Object.keys(commands), ...Object.keys(messages)]);
  return Object.fromEntries([...threadIds].flatMap((threadId) => {
    const queue: QueuedSubmission[] = [
      ...(commands[threadId] ? [{ ...commands[threadId], kind: "command" as const }] : []),
      ...(messages[threadId] ? [{ ...messages[threadId], kind: "message" as const }] : []),
    ].sort((left, right) => left.createdAt - right.createdAt);
    return queue.length ? [[threadId, queue]] : [];
  }));
}

export function persistQueuedSubmissions(submissions: Record<string, QueuedSubmission[]>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(QUEUED_SUBMISSIONS_STORAGE_KEY, JSON.stringify(submissions));
    window.localStorage.removeItem(LEGACY_QUEUED_SLASH_STORAGE_KEY);
    window.localStorage.removeItem(LEGACY_QUEUED_USER_MESSAGE_STORAGE_KEY);
  } catch { /* storage can be unavailable in private contexts */ }
}

export const initialQueuedSubmissions = readQueuedSubmissions();
const storedQueuedEffectiveSettings = typeof window === "undefined"
  ? {}
  : parseLegacyRecord(readStorageValue(QUEUED_EFFECTIVE_SETTINGS_STORAGE_KEY), parseQueuedMessageSettings);
export const initialQueuedEffectiveSettings = Object.fromEntries(Object.entries(initialQueuedSubmissions).flatMap(([threadId, queue]) => {
  const firstMessage = queue.find((submission): submission is Extract<QueuedSubmission, { kind: "message" }> => submission.kind === "message");
  const settings = storedQueuedEffectiveSettings[threadId] ?? (firstMessage ? {
    model: firstMessage.model,
    reasoning: firstMessage.reasoning,
    serviceTier: firstMessage.serviceTier,
    accessMode: firstMessage.accessMode,
  } : undefined);
  return settings ? [[threadId, settings]] : [];
}));
export function persistQueuedEffectiveSettings(settings: Record<string, QueuedMessageSettings>): void {
  if (typeof window === "undefined") return;
  try { window.localStorage.setItem(QUEUED_EFFECTIVE_SETTINGS_STORAGE_KEY, JSON.stringify(settings)); }
  catch { /* storage can be unavailable in private contexts */ }
}
const storedQueuedTurnBarriers = typeof window === "undefined"
  ? {}
  : parseLegacyRecord(readStorageValue(QUEUED_TURN_BARRIERS_STORAGE_KEY), parseQueuedTurnBarrier);
export const initialQueuedTurnBarriers = Object.fromEntries(Object.entries(storedQueuedTurnBarriers).filter(([threadId]) => initialQueuedSubmissions[threadId]?.length));
export function persistQueuedTurnBarriers(barriers: Record<string, QueuedTurnBarrier>): void {
  if (typeof window === "undefined") return;
  try { window.localStorage.setItem(QUEUED_TURN_BARRIERS_STORAGE_KEY, JSON.stringify(barriers)); }
  catch { /* storage can be unavailable in private contexts */ }
}
