import { createHash } from "node:crypto";

interface SyncTurn { id: string; status: string; items: unknown[] }

function itemPrefixHash(turn: SyncTurn, count: number) {
  const hash = createHash("sha256").update(JSON.stringify(turn.id));
  for (let i = 0; i < count; i++) hash.update("\n").update(JSON.stringify(turn.items[i]));
  return hash.digest("hex");
}

// Hash the wire representation, including item contents, rather than IDs or timestamps.
export function sessionSyncResponse<T extends { thread: { turns: SyncTurn[] } }>(
  payload: T, prefixCount = 0, prefixHash = "", itemCount = 0, itemHash = "",
) {
  const turns = payload.thread.turns;
  const activeIndex = turns.findIndex((turn) => turn.status === "inProgress");
  const stableCount = activeIndex < 0 ? turns.length : activeIndex;
  const hash = createHash("sha256").update("session-prefix-v1");
  let matched = prefixCount === 0;
  for (let index = 0; index < stableCount; index++) {
    hash.update(JSON.stringify(turns[index])).update("\n");
    if (index + 1 === prefixCount) matched = hash.copy().digest("hex") === prefixHash;
  }
  const stableHash = hash.digest("hex");
  const retainedCount = matched && prefixCount <= stableCount ? prefixCount : 0;
  // A cached active turn may have completed since the previous request.
  // Check its ID and exact contents before reusing any items, even on completion.
  const remaining = turns.slice(retainedCount);
  const first = remaining[0];
  const candidate = first && retainedCount === prefixCount && itemCount > 0 && itemCount <= first.items.length
    ? itemPrefixHash(first, itemCount) : undefined;
  const retainedItems = candidate === itemHash ? itemCount : 0;
  if (first && retainedItems) remaining[0] = { ...first, items: first.items.slice(retainedItems) };

  // Always send the mutable tail. Issue the next token for the current active
  // turn, which may be different from the one offered by the browser.
  const active = turns[activeIndex];
  const count = active ? active.items.length - 1 : 0;
  const itemPrefix = active && count > 0 ? {
    count,
    hash: active === first && count === itemCount && candidate ? candidate : itemPrefixHash(active, count),
  } : undefined;
  return {
    ...payload,
    thread: { ...payload.thread, turns: remaining },
    sync: { version: 1 as const, retainedCount, prefixCount: stableCount, prefixHash: stableHash, retainedItems, itemPrefix },
  };
}
