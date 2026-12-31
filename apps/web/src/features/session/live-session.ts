import { mergeStreamingText, type SessionTurnError, type UiEvent } from "@codex-web/shared-types";
import type { CodexItem, CodexTurn, SessionPayload } from "../../lib/api";

function terminalizeItem(item: CodexItem, turnStatus: CodexTurn["status"]): CodexItem {
  if (turnStatus === "inProgress" || !("status" in item) || item.status !== "inProgress") return item;
  return { ...item, status: turnStatus === "completed" ? "completed" : turnStatus };
}

function terminalizeTurn(turn: CodexTurn): CodexTurn {
  if (turn.status === "inProgress") return turn;
  return { ...turn, items: turn.items.map((item) => terminalizeItem(item, turn.status)) };
}

function mergeItemSnapshot(existing: CodexItem, incoming: CodexItem, preserveExistingProgress = false): CodexItem {
  if (existing.type === "agentMessage" && incoming.type === "agentMessage") {
    return preserveExistingProgress
      ? { ...incoming, ...existing, text: mergeStreamingText(incoming.text, existing.text) }
      : { ...existing, ...incoming, text: mergeStreamingText(existing.text, incoming.text) };
  }
  if (existing.type === "commandExecution" && incoming.type === "commandExecution") {
    return preserveExistingProgress
      ? { ...incoming, ...existing, aggregatedOutput: mergeStreamingText(incoming.aggregatedOutput, existing.aggregatedOutput) || null }
      : { ...existing, ...incoming, aggregatedOutput: mergeStreamingText(existing.aggregatedOutput, incoming.aggregatedOutput) || null };
  }
  if (existing.type === "userMessage" && incoming.type === "userMessage") {
    const content = Array.from({ length: Math.max(existing.content.length, incoming.content.length) }, (_, index) => {
      const previous = existing.content[index];
      const next = incoming.content[index];
      if (!next) return previous!;
      if (!previous || previous.type !== next.type) return next;
      return { ...previous, ...next };
    });
    return { ...existing, ...incoming, clientId: incoming.clientId ?? existing.clientId, content };
  }
  return incoming;
}

function itemSnapshotIndex(items: CodexItem[], incoming: CodexItem): number {
  const byId = items.findIndex((candidate) => candidate.id === incoming.id);
  if (byId >= 0 || incoming.type !== "userMessage" || !incoming.clientId) return byId;
  return items.findIndex((candidate) => candidate.type === "userMessage" && candidate.clientId === incoming.clientId);
}

function upsertTurn(turns: CodexTurn[], incoming: CodexTurn): CodexTurn[] {
  incoming = terminalizeTurn(incoming);
  const index = turns.findIndex((turn) => turn.id === incoming.id);
  if (index < 0) return [...turns, incoming];
  const current = turns[index]!;
  const next = [...turns];
  // Repair duplicates already cached before a corrected server snapshot arrives.
  const items: CodexItem[] = [];
  const byId = new Map<string, number>();
  const byClient = new Map<string, number>();
  function add(item: CodexItem, preserveProgress: boolean) {
    const clientId = item.type === "userMessage" ? item.clientId : null;
    const index = byId.get(item.id) ?? (clientId ? byClient.get(clientId) : undefined) ?? items.length;
    const previous = items[index];
    const merged = previous ? mergeItemSnapshot(previous, item, preserveProgress) : item;
    if (previous && previous.id !== merged.id) byId.delete(previous.id);
    if (previous?.type === "userMessage" && previous.clientId) byClient.delete(previous.clientId);
    items[index] = merged;
    byId.set(merged.id, index);
    if (merged.type === "userMessage" && merged.clientId) byClient.set(merged.clientId, index);
  }
  for (const item of current.items) add(item, false);
  const incomingRegressesTerminalTurn = current.status !== "inProgress" && incoming.status === "inProgress";
  for (const item of incoming.items) add(item, incomingRegressesTerminalTurn);
  const errors = mergeTurnErrors(current.errors, incoming.errors);
  next[index] = terminalizeTurn({
    ...current,
    ...incoming,
    ...(incomingRegressesTerminalTurn ? {
      status: current.status,
      completedAt: current.completedAt,
      durationMs: current.durationMs,
    } : {}),
    ...(errors.length ? { errors } : {}),
    items,
  });
  return next;
}

function turnErrorKey(error: SessionTurnError): string {
  return JSON.stringify([error.message, error.code, error.httpStatusCode, error.additionalDetails, error.willRetry]);
}

function mergeTurnErrors(current: SessionTurnError[] = [], incoming: SessionTurnError[] = []): SessionTurnError[] {
  const merged: SessionTurnError[] = [];
  for (const error of [...current, ...incoming]) {
    const index = merged.findIndex((previous) => turnErrorKey(previous) === turnErrorKey(error)
      && (previous.occurredAt == null || error.occurredAt == null || previous.occurredAt === error.occurredAt));
    if (index < 0) merged.push(error);
    else {
      const previous = merged[index]!;
      merged[index] = { ...previous,
        ...(previous.occurredAt == null && error.occurredAt != null ? { occurredAt: error.occurredAt } : {}),
        ...(previous.afterItemId === undefined && error.afterItemId !== undefined ? { afterItemId: error.afterItemId } : {}),
      };
    }
  }
  return merged;
}

function appendTurnError(turns: CodexTurn[], turnId: string, error: SessionTurnError): CodexTurn[] {
  const index = turns.findIndex((turn) => turn.id === turnId);
  if (index < 0) return [...turns, { id: turnId, status: "inProgress", errors: [{ ...error, afterItemId: error.afterItemId ?? null }], items: [], startedAt: null, completedAt: null, durationMs: null }];
  const next = [...turns];
  const turn = next[index]!;
  const anchored = error.afterItemId === undefined ? { ...error, afterItemId: turn.items.at(-1)?.id ?? null } : error;
  next[index] = { ...turn, errors: mergeTurnErrors(turn.errors, [anchored]) };
  return next;
}

function upsertItem(turns: CodexTurn[], turnId: string, item: CodexItem, startedAtMs?: number): CodexTurn[] {
  const turnIndex = turns.findIndex((turn) => turn.id === turnId);
  if (turnIndex < 0) {
    return [...turns, {
      id: turnId,
      status: "inProgress",
      items: [item],
      startedAt: startedAtMs ? Math.floor(startedAtMs / 1_000) : null,
      completedAt: null,
      durationMs: null,
    }];
  }
  const turn = turns[turnIndex]!;
  item = terminalizeItem(item, turn.status);
  const items = [...turn.items];
  const itemIndex = itemSnapshotIndex(items, item);
  if (itemIndex < 0) items.push(item);
  else {
    items[itemIndex] = mergeItemSnapshot(items[itemIndex]!, item);
  }
  const next = [...turns];
  next[turnIndex] = { ...turn, items };
  return next;
}

function appendCommandDelta(turns: CodexTurn[], itemId: string, delta: string): CodexTurn[] {
  // Deltas identify one command, usually at the tail of the active turn.
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index]!;
    const itemIndex = turn.items.findLastIndex((item) => item.id === itemId && item.type === "commandExecution");
    if (itemIndex < 0) continue;
    const items = [...turn.items];
    const command = items[itemIndex] as Extract<CodexItem, { type: "commandExecution" }>;
    items[itemIndex] = { ...command, aggregatedOutput: `${command.aggregatedOutput ?? ""}${delta}` || null };
    const next = [...turns];
    next[index] = { ...turn, items };
    return next;
  }
  return turns;
}

export function applySessionEvent(
  current: SessionPayload | undefined,
  event: UiEvent,
  liveDeltas: Record<string, string> = {},
): SessionPayload | undefined {
  if (!current || !event.threadId || current.thread.id !== event.threadId) return current;
  if (event.type === "session.settings.updated") {
    const settings = event.payload.settings;
    return settings ? { ...current, settings } : current;
  }
  if (event.type === "goal.cleared") return { ...current, goal: null };
  if (event.type === "goal.updated") {
    const goal = event.payload.goal;
    return goal ? { ...current, goal } : current;
  }
  if (event.type === "turn.started" || event.type === "turn.completed") {
    const turn = event.payload.turn;
    return turn ? { ...current, thread: { ...current.thread, turns: upsertTurn(current.thread.turns, turn) } } : current;
  }
  if (event.type === "turn.error") {
    const { turnId, error } = event.payload;
    if (!turnId || !error) return current;
    return { ...current, thread: { ...current.thread, turns: appendTurnError(current.thread.turns, turnId, { ...error, occurredAt: error.occurredAt ?? event.emittedAt }) } };
  }
  if (event.type === "item.upserted") {
    const { turnId, item, startedAtMs } = event.payload;
    if (!turnId || !item) return current;
    const liveDelta = liveDeltas[item.id];
    const hydratedItem = liveDelta && item.type === "agentMessage"
      ? { ...item, text: mergeStreamingText(liveDelta, item.text) }
      : liveDelta && item.type === "commandExecution"
        ? { ...item, aggregatedOutput: mergeStreamingText(liveDelta, item.aggregatedOutput) || null }
        : item;
    return { ...current, thread: { ...current.thread, turns: upsertItem(current.thread.turns, turnId, hydratedItem, startedAtMs) } };
  }
  if (event.type === "item.delta") {
    const { itemId, delta, kind } = event.payload;
    if (kind !== "commandOutput" || !itemId || !delta) return current;
    const turns = appendCommandDelta(current.thread.turns, itemId, delta);
    return turns === current.thread.turns ? current : { ...current, thread: { ...current.thread, turns } };
  }
  return current;
}

export function mergeSessionSnapshot(
  current: SessionPayload | undefined,
  incoming: SessionPayload,
): SessionPayload {
  if (!current || current.thread.id !== incoming.thread.id) return incoming;
  let turns = current.thread.turns;
  for (const turn of incoming.thread.turns) turns = upsertTurn(turns, turn);
  return {
    ...current,
    ...incoming,
    thread: {
      ...current.thread,
      ...incoming.thread,
      turns,
    },
  };
}
