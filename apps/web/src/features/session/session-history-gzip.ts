import type { CodexItem, SessionPayload } from "../../lib/api";

// A single turn can contain tens of thousands of command outputs. Keep each
// JSON encode/decode small, even when the entire history is one active turn.
const ITEMS_PER_BLOCK = 128;
export const HISTORY_LIMIT_MIB = 200;
export const HISTORY_LIMIT_BYTES = HISTORY_LIMIT_MIB * 1024 * 1024;

interface Block { gzip: Blob; rawBytes: number }
export interface CompressedHistory { header: Block; blocks: Block[] }

function historyHeader(payload: SessionPayload) {
  const turns = payload.thread.turns.map(({ items, ...turn }) => ({ ...turn, items: items.length }));
  return { ...payload, thread: { ...payload.thread, turns } };
}

async function compress(value: unknown): Promise<Block> {
  const raw = new Blob([JSON.stringify(value)]);
  const gzip = await new Response(raw.stream().pipeThrough(new CompressionStream("gzip"))).blob();
  return { gzip, rawBytes: raw.size };
}

async function decompress<T>(block: Block): Promise<T> {
  return new Response(block.gzip.stream().pipeThrough(new DecompressionStream("gzip"))).json();
}

export async function compressHistory(
  payload: SessionPayload, previous: CompressedHistory | undefined, retainedItems: number, isCurrent: () => boolean,
) {
  const header = await compress(historyHeader(payload));
  const blocks: Block[] = [];
  let bytes = header.gzip.size;
  let rawBytes = header.rawBytes;
  const items = payload.thread.turns.flatMap((turn) => turn.items);
  for (let start = 0; start < items.length; start += ITEMS_PER_BLOCK) {
    if (!isCurrent()) return;
    if (bytes > HISTORY_LIMIT_BYTES) return;
    const end = Math.min(start + ITEMS_PER_BLOCK, items.length);
    // Only reuse whole blocks within the prefix verified by the server.
    const saved = start + ITEMS_PER_BLOCK <= retainedItems ? previous?.blocks[blocks.length] : undefined;
    const block = saved ?? await compress(items.slice(start, end));
    blocks.push(block);
    bytes += block.gzip.size;
    rawBytes += block.rawBytes;
  }
  if (bytes > HISTORY_LIMIT_BYTES) return;
  return { compressed: { header, blocks }, bytes, rawBytes };
}

export async function decompressHistory({ header, blocks }: CompressedHistory): Promise<SessionPayload> {
  const payload = await decompress<ReturnType<typeof historyHeader>>(header);
  const items: CodexItem[] = [];
  for (const block of blocks) items.push(...await decompress<CodexItem[]>(block));
  let start = 0;
  const turns = payload.thread.turns.map((turn) => {
    const end = start + turn.items;
    const restored = { ...turn, items: items.slice(start, end) };
    start = end;
    return restored;
  });
  if (start !== items.length) throw new Error("Incomplete session history");
  return { ...payload, thread: { ...payload.thread, turns } };
}
