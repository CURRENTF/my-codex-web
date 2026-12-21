import { mergeStreamingText, reconcileAgentMessageHistory, type SessionThread } from "@codex-web/shared-types";
import { ForkBoundaryError } from "./session-errors.js";

export type SessionSnapshot = SessionThread;
export type SnapshotTurn = SessionSnapshot["turns"][number];
export type SnapshotItem = SnapshotTurn["items"][number];

export function snapshotHasClientUserMessage(snapshot: SessionSnapshot, turnId: string, clientUserMessageId: string): boolean {
  return snapshot.turns.find((turn) => turn.id === turnId)?.items.some((item) => (
    item.type === "userMessage" && item.clientId === clientUserMessageId
  )) ?? false;
}

export function terminalizeSnapshotItem(item: SnapshotItem, turnStatus: SnapshotTurn["status"]): SnapshotItem {
  if (turnStatus === "inProgress" || !("status" in item) || item.status !== "inProgress") return item;
  return { ...item, status: turnStatus === "completed" ? "completed" : turnStatus };
}

export function terminalizeSnapshotTurn(turn: SnapshotTurn): SnapshotTurn {
  if (turn.status === "inProgress") return turn;
  return { ...turn, items: turn.items.map((item) => terminalizeSnapshotItem(item, turn.status)) };
}

export function terminalizeSessionSnapshot(snapshot: SessionSnapshot): SessionSnapshot {
  return { ...snapshot, turns: snapshot.turns.map(terminalizeSnapshotTurn) };
}

export function restoreSnapshotSkillReferences(snapshot: SessionSnapshot, references: ReadonlyMap<string, readonly string[]>): SessionSnapshot {
  return {
    ...snapshot,
    turns: snapshot.turns.map((turn) => ({
      ...turn,
      items: turn.items.map((item) => {
        if (item.type !== "userMessage" || !item.clientId) return item;
        const names = references.get(item.clientId);
        if (!names?.length) return item;
        const existingNames = item.content.flatMap((part) => part.type === "skill" && part.name ? [part.name] : []);
        const orderedNames = [...new Set([...names, ...existingNames])];
        return {
          ...item,
          content: [
            ...orderedNames.map((name) => ({ type: "skill", name })),
            ...item.content.filter((part) => part.type !== "skill"),
          ],
        };
      }),
    })),
  };
}

export function assertValidForkBoundary(turns: SnapshotTurn[], lastTurnId: string | null): void {
  if (lastTurnId === null) throw new ForkBoundaryError("A completed Turn boundary is required for a non-empty Fork");
  const turn = turns.find((candidate) => candidate.id === lastTurnId);
  if (!turn) throw new ForkBoundaryError("Fork boundary Turn was not found in this Session");
  if (turn.status !== "completed") throw new ForkBoundaryError("Only a completed Turn can be used as a Fork boundary");
}

function stableValue(value: unknown, key?: string): unknown {
  if (key && new Set(["id", "clientId", "processId", "status", "durationMs", "aggregatedOutput", "exitCode", "result", "error", "contentItems", "success", "memoryCitation", "agentsStates"]).has(key)) return undefined;
  if (Array.isArray(value)) return value.map((item) => stableValue(item)).filter((item) => item !== undefined);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).flatMap(([childKey, childValue]) => {
      const normalized = stableValue(childValue, childKey);
      return normalized === undefined ? [] : [[childKey, normalized]];
    }));
  }
  return value;
}

function snapshotItemKey(item: SnapshotItem): string {
  if (item.type === "userMessage") return `user:${JSON.stringify(item.content)}`;
  if (item.type === "agentMessage") return `agent:${item.phase ?? ""}:${item.text}`;
  if (item.type === "plan") return `plan:${item.text}`;
  if (item.type === "reasoning") return `reasoning:${JSON.stringify(item.summary)}`;
  if (item.type === "commandExecution") return `command:${item.cwd}:${item.command}`;
  if (item.type === "fileChange") return `files:${JSON.stringify(item.changes.map((change) => stableValue(change)))}`;
  if (item.type === "mcpToolCall") return `mcp:${item.server}:${item.tool}`;
  if (item.type === "genericToolCall") return `generic:${item.title}`;
  return JSON.stringify(stableValue(item));
}

function snapshotItemIdentity(item: SnapshotItem): string {
  if (item.type === "userMessage" && item.clientId) return `userClient\u0000${item.clientId}`;
  return `${item.type}\u0000${item.id}`;
}

function occurrenceKeys(items: SnapshotItem[], sharedIdentities: Set<string>): string[] {
  const counts = new Map<string, number>();
  return items.map((item) => {
    const identity = snapshotItemIdentity(item);
    if (sharedIdentities.has(identity)) return `id:${identity}`;
    const key = snapshotItemKey(item);
    const occurrence = (counts.get(key) ?? 0) + 1;
    counts.set(key, occurrence);
    return `${key}\u0000${occurrence}`;
  });
}

function commonItemPairs(primary: SnapshotItem[], supplemental: SnapshotItem[]): Array<[number, number]> {
  const supplementalIdentities = new Set(supplemental.map(snapshotItemIdentity));
  const sharedIdentities = new Set(primary.map(snapshotItemIdentity).filter((identity) => supplementalIdentities.has(identity)));
  const left = occurrenceKeys(primary, sharedIdentities); const right = occurrenceKeys(supplemental, sharedIdentities);
  // Each key occurs once on each side (duplicates have occurrence numbers).
  // An increasing subsequence of right-hand positions is therefore an LCS.
  // Prefer the smaller right position on ties, as in the original skip-left walk.
  const rightIndex = new Map(right.map((key, index) => [key, index]));
  const tails: number[] = [];
  const previous: number[] = [];
  const matches: Array<[number, number]> = [];
  for (const [i, key] of left.entries()) {
    const j = rightIndex.get(key);
    if (j === undefined) continue;
    let low = 0; let high = tails.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (matches[tails[mid]!]![1] < j) low = mid + 1;
      else high = mid;
    }
    previous.push(tails[low - 1] ?? -1);
    tails[low] = matches.length;
    matches.push([i, j]);
  }
  const pairs: Array<[number, number]> = [];
  for (let i = tails.at(-1) ?? -1; i >= 0; i = previous[i]!) pairs.push(matches[i]!);
  return pairs.reverse();
}

function itemRichness(item: SnapshotItem): number {
  if (item.type === "commandExecution") return (item.aggregatedOutput?.length ?? 0) + (item.exitCode !== null ? 1_000 : 0) + (item.durationMs !== null ? 100 : 0) + (item.status === "completed" ? 10 : 0);
  if (item.type === "fileChange") return item.changes.reduce((total, change) => total + (change.diff?.length ?? 0), 0) + (item.status === "completed" ? 10 : 0);
  if (item.type === "mcpToolCall") return (item.durationMs !== null ? 100 : 0) + (item.status === "completed" ? 10 : 0);
  if (item.type === "genericToolCall") return item.title.length + (item.status === "completed" ? 10 : 0);
  return JSON.stringify(item).length;
}

export function richerItem(primary: SnapshotItem, supplemental: SnapshotItem): SnapshotItem {
  if (primary.type === "commandExecution" && supplemental.type === "commandExecution") {
    return mergeCommandExecution(supplemental, primary);
  }
  return itemRichness(primary) >= itemRichness(supplemental) ? primary : supplemental;
}

export function mergeCommandExecution(
  previous: Extract<SnapshotItem, { type: "commandExecution" }>,
  incoming: Extract<SnapshotItem, { type: "commandExecution" }>,
): Extract<SnapshotItem, { type: "commandExecution" }> {
  return {
    ...previous,
    ...incoming,
    aggregatedOutput: mergeStreamingText(previous.aggregatedOutput, incoming.aggregatedOutput) || null,
  };
}

export function mergeSnapshotItems(primary: SnapshotItem[], supplemental: SnapshotItem[]): SnapshotItem[] {
  const uniqueItems = (items: SnapshotItem[]) => {
    const unique = new Map<string, SnapshotItem>();
    for (const item of items) {
      const key = snapshotItemIdentity(item);
      const previous = unique.get(key);
      unique.set(key, previous ? richerItem(item, previous) : item);
    }
    return [...unique.values()];
  };
  primary = uniqueItems(primary);
  supplemental = uniqueItems(supplemental);
  const primaryIdentities = new Set(primary.map(snapshotItemIdentity));
  const supplementalByIdentity = new Map(supplemental.map((item) => [snapshotItemIdentity(item), item]));
  // LCS anchors only describe order. A shared item can move across those anchors
  // (for example, a steer message arriving during tools) without becoming new.
  primary = primary.map((item) => {
    const live = supplementalByIdentity.get(snapshotItemIdentity(item));
    return live ? item.type === "plan" && live.type === "plan" ? live : richerItem(item, live) : item;
  });
  const supplementalOnly = (items: SnapshotItem[]) => items.filter((item) => !primaryIdentities.has(snapshotItemIdentity(item)));
  const merged: SnapshotItem[] = [];
  let primaryIndex = 0; let supplementalIndex = 0;
  for (const [primaryAnchor, supplementalAnchor] of commonItemPairs(primary, supplemental)) {
    merged.push(...supplementalOnly(supplemental.slice(supplementalIndex, supplementalAnchor)));
    merged.push(...primary.slice(primaryIndex, primaryAnchor));
    const primaryItem = primary[primaryAnchor]!;
    const supplementalItem = supplemental[supplementalAnchor]!;
    merged.push(primaryItem.type === "plan" && supplementalItem.type === "plan" ? supplementalItem : richerItem(primaryItem, supplementalItem));
    primaryIndex = primaryAnchor + 1; supplementalIndex = supplementalAnchor + 1;
  }
  merged.push(...supplementalOnly(supplemental.slice(supplementalIndex)));
  merged.push(...primary.slice(primaryIndex));
  return merged;
}

export function mergeSessionSnapshot(primary: SessionSnapshot, supplemental: SessionSnapshot): SessionSnapshot {
  if (primary.id !== supplemental.id) return terminalizeSessionSnapshot(primary);
  const supplementalTurns = new Map(supplemental.turns.map((turn) => [turn.id, turn]));
  // Persisted history owns Turn order. A live snapshot can contain a newer Turn
  // at the front after a resume; using that order hides it above the timeline.
  const turns = primary.turns.map((current) => {
    const live = supplementalTurns.get(current.id);
    return live ? { ...current, items: mergeSnapshotItems(current.items, reconcileAgentMessageHistory(current.items, live.items)) } : current;
  });
  const primaryIds = new Set(primary.turns.map((turn) => turn.id));
  for (const live of supplemental.turns) {
    if (primaryIds.has(live.id)) continue;
    const index = turns.findIndex((turn) => live.startedAt != null && turn.startedAt != null
      && (turn.startedAt > live.startedAt || (turn.startedAt === live.startedAt && turn.id > live.id)));
    turns.splice(index < 0 ? turns.length : index, 0, live);
  }
  return terminalizeSessionSnapshot({ ...primary, turns });
}
