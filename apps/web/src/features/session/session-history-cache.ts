import type { SessionPayload } from "../../lib/api";
import { appStorageKey } from "../../lib/app-base";
import { compressHistory, decompressHistory, HISTORY_LIMIT_BYTES, type CompressedHistory } from "./session-history-gzip";

export interface SessionSync {
  version: 1;
  retainedCount: number;
  prefixCount: number;
  prefixHash: string;
  itemPrefix?: { count: number; hash: string };
  retainedItems?: number;
}
interface HistoryMetadata { id: string; touchedAt: number; bytes: number }
interface StoredSession extends HistoryMetadata { sync: SessionSync; compressed: CompressedHistory; rawBytes: number }
export interface CachedSession extends HistoryMetadata { payload: SessionPayload; sync: SessionSync; compressed?: CompressedHistory }
export type HistoryCacheNotice = "too-large" | "evicted" | "quota";
const MAX_ENTRIES = 20;
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const memory = new Map<string, CachedSession>();
let lastWrite = 0;
let database: Promise<IDBDatabase | null> | undefined;
function openDatabase(): Promise<IDBDatabase | null> {
  if (database) return database;
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  let request: IDBOpenDBRequest;
  try {
    request = indexedDB.open(appStorageKey("codex-web-session-history-v1"), 1);
  } catch {
    return Promise.resolve(null);
  }
  const opening = new Promise<IDBDatabase | null>((resolve) => {
    let failed = false;
    const clearDatabase = () => { if (database === opening) database = undefined; };
    const fail = () => {
      failed = true;
      clearTimeout(timeout);
      clearDatabase();
      resolve(null);
    };
    // Storage may be blocked by another tab; never hold network loading indefinitely.
    const timeout = setTimeout(fail, 1_500);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("sessions", { keyPath: "id" });
      request.result.createObjectStore("metadata", { keyPath: "id" });
    };
    request.onerror = request.onblocked = fail;
    request.onsuccess = () => {
      clearTimeout(timeout);
      const db = request.result;
      if (failed) { db.close(); return; }
      db.onclose = clearDatabase;
      db.onversionchange = () => { db.close(); clearDatabase(); };
      resolve(db);
    };
  });
  database = opening;
  return opening;
}
function remember(entry: CachedSession) {
  memory.delete(entry.id);
  // Limit decoded data separately. A large snapshot can fit on disk even
  // when we shouldn't pin the whole thing in RAM after leaving the pane.
  if (entry.bytes > HISTORY_LIMIT_BYTES) return;
  memory.set(entry.id, entry);
  let bytes = [...memory.values()].reduce((sum, value) => sum + value.bytes, 0);
  for (const [id, value] of memory) {
    if (memory.size <= MAX_ENTRIES && bytes <= HISTORY_LIMIT_BYTES) break;
    memory.delete(id); bytes -= value.bytes;
  }
}
export async function readSessionHistory(id: string): Promise<CachedSession | undefined> {
  const cached = memory.get(id);
  if (cached && Date.now() - cached.touchedAt < MAX_AGE) { remember(cached); return cached; }
  const db = await openDatabase();
  if (!db) return undefined;
  try {
    const stored = await new Promise<StoredSession | CachedSession | undefined>((resolve) => {
      const request = db.transaction("sessions").objectStore("sessions").get(id);
      request.onerror = () => resolve(undefined);
      request.onsuccess = () => resolve(request.result);
    });
    if (!stored || stored.sync?.version !== 1 || Date.now() - stored.touchedAt > MAX_AGE) return;
    // Existing v1 entries hold a plain payload. Migrate on the next successful sync.
    const entry = "payload" in stored ? stored : {
      ...stored, bytes: stored.rawBytes, payload: await decompressHistory(stored.compressed),
    };
    if (entry.payload?.thread?.id !== id || !Array.isArray(entry.payload.thread.turns) || entry.sync.prefixCount > entry.payload.thread.turns.length) return;
    remember(entry);
    return entry;
  } catch { return undefined; } // Unreadable storage never blocks a network fetch.
}
export async function writeSessionHistory(
  id: string, payload: SessionPayload, sync: SessionSync, previous?: CachedSession,
): Promise<HistoryCacheNotice | undefined> {
  lastWrite = Math.max(Date.now(), lastWrite + 1);
  const entry: CachedSession = { id, payload, sync, touchedAt: lastWrite, bytes: 0 };
  remember(entry);
  // A newer sync or archive can supersede this write while gzip is running.
  const isCurrent = () => memory.get(id) === entry;
  try {
    const db = await openDatabase();
    if (!isCurrent()) return;
    if (!db || typeof CompressionStream === "undefined" || typeof DecompressionStream === "undefined") {
      entry.bytes = new Blob([JSON.stringify(payload)]).size;
      remember(entry);
      return;
    }
    const retained = payload.thread.turns.slice(0, sync.retainedCount)
      .reduce((count, turn) => count + turn.items.length, sync.retainedItems ?? 0);
    const packed = await compressHistory(payload, previous?.compressed, retained, isCurrent);
    if (!isCurrent()) return;
    if (!packed) {
      memory.delete(id);
      return "too-large";
    }
    entry.bytes = packed.rawBytes;
    entry.compressed = packed.compressed;
    remember(entry);
    return persistHistory(db, { id, sync, touchedAt: entry.touchedAt, ...packed });
  } catch {
    if (isCurrent()) memory.delete(id);
    return;
  }
}

function persistHistory(db: IDBDatabase, entry: StoredSession): Promise<HistoryCacheNotice | undefined> {
  return new Promise((resolve) => {
    try {
      let notice: HistoryCacheNotice | undefined;
      const tx = db.transaction(["sessions", "metadata"], "readwrite");
      tx.oncomplete = () => resolve(notice);
      tx.onabort = () => resolve(tx.error?.name === "QuotaExceededError" ? "quota" : undefined);
      const store = tx.objectStore("sessions");
      store.put(entry);
      const metadata = tx.objectStore("metadata");
      metadata.put({ id: entry.id, touchedAt: entry.touchedAt, bytes: entry.bytes });
      // Eviction reads only small metadata records, never all cached histories.
      const request = metadata.getAll();
      request.onsuccess = () => {
        const entries = (request.result as HistoryMetadata[]).sort((a, b) => b.touchedAt - a.touchedAt);
        let total = 0;
        entries.forEach((value, index) => {
          total += value.bytes;
          if (total > HISTORY_LIMIT_BYTES) notice = "evicted";
          if (index >= MAX_ENTRIES || total > HISTORY_LIMIT_BYTES || Date.now() - value.touchedAt > MAX_AGE) {
            store.delete(value.id);
            metadata.delete(value.id);
          }
        });
      };
    } catch { resolve(undefined); }
  });
}
export async function removeSessionHistory(id: string): Promise<void> {
  memory.delete(id);
  const db = await openDatabase();
  if (!db) return;
  try { const tx = db.transaction(["sessions", "metadata"], "readwrite"); tx.objectStore("sessions").delete(id); tx.objectStore("metadata").delete(id); } catch { /* Cache is optional. */ }
}

export function reconstructSession(response: SessionPayload & { sync: SessionSync }, cached?: CachedSession): SessionPayload {
  const { sync, ...payload } = response;
  if (sync.retainedCount && (!cached || sync.retainedCount !== cached.sync.prefixCount || sync.retainedCount > cached.payload.thread.turns.length)) throw new Error("Session cache prefix is unavailable");
  const turns = [...payload.thread.turns];
  if (sync.retainedItems) {
    const saved = cached?.payload.thread.turns[sync.retainedCount];
    const first = turns[0];
    if (!saved || !first || saved.id !== first.id || cached?.sync.prefixCount !== sync.retainedCount
      || cached.sync.itemPrefix?.count !== sync.retainedItems || saved.items.length < sync.retainedItems) {
      throw new Error("Session cache item prefix is unavailable");
    }
    turns[0] = { ...first, items: [...saved.items.slice(0, sync.retainedItems), ...first.items] };
  }
  return { ...payload, thread: { ...payload.thread, turns: [...(cached?.payload.thread.turns.slice(0, sync.retainedCount) ?? []), ...turns] } };
}
