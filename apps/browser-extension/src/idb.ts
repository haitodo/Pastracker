/**
 * Lightweight IndexedDB queue for MV3 Service Worker resilience.
 * Keeps pending_logs, active_states, sync_state, paused_intervals, and quarantine_logs
 * completely persistent across SW idle hibernation with Upsert-Supersede deduplication.
 */

export interface ActiveWebSession {
  tabId: number;
  windowId: number;
  url: string;
  domain: string;
  title: string | null;
  titlePending: boolean;
  startAt: number;
  lastPersistedAt: number;
  isContinued: number;
}

export interface PendingLogRow {
  record_id: string;
  kind: string;
  timestamp_ms: number;
  assigned_batch_id: string | null;
  payload: Record<string, unknown>;
}

export interface PausedInterval {
  start_at: number;
  end_at: number;
}

export interface HistoryVisitDigest {
  at: number;
  fingerprint: string;
}

export interface HistoryVisitTail {
  at: number;
  fingerprint: string;
  recent?: HistoryVisitDigest[];
}

interface HistoryState {
  cursorMs: number | null;
  tail: HistoryVisitTail | null;
  pausedIntervals: PausedInterval[];
}

const DB_NAME = "pastracker_browser_ext_v1";
const DB_VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("pending_logs")) {
        const s = db.createObjectStore("pending_logs", { keyPath: "record_id" });
        s.createIndex("by_batch", "assigned_batch_id", { unique: false });
      }
      if (!db.objectStoreNames.contains("quarantine_logs")) {
        db.createObjectStore("quarantine_logs", { keyPath: "record_id" });
      }
      if (!db.objectStoreNames.contains("kv")) {
        db.createObjectStore("kv", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("paused_intervals")) {
        db.createObjectStore("paused_intervals", { keyPath: "start_at" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function idbGetKv<T>(key: string): Promise<T | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("kv", "readonly");
    const req = tx.objectStore("kv").get(key);
    req.onsuccess = () => resolve(req.result ? (req.result.value as T) : null);
    req.onerror = () => reject(req.error);
  });
}

export async function idbSetKv<T>(key: string, value: T): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").put({ key, value });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Atomic IndexedDB Upsert-Supersede enqueue:
 * - If an unassigned `web_session` / `collection_gap` checkpoint already exists with the same `record_id`,
 *   merges `end_at = Math.max(...)`, `quality = Math.min(...)`, and keeps the latest non-null `title`
 *   in place instead of fragmenting sessions across 5-minute alarms.
 * - If a row is currently locked in an inflight `assigned_batch_id`, preserves the inflight row untouched;
 *   subsequent checkpoints or D1 `ON CONFLICT DO UPDATE` will supersede it cleanly after batch ACK.
 */
export async function idbPutPending(
  rows: PendingLogRow[],
  checkpoint?: Record<string, unknown>,
): Promise<void> {
  if (rows.length === 0 && !checkpoint) return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const stores = checkpoint ? ["pending_logs", "kv"] : ["pending_logs"];
    const tx = db.transaction(stores, "readwrite");
    const ps = tx.objectStore("pending_logs");
    for (const r of rows) {
      const getReq = ps.get(r.record_id);
      getReq.onsuccess = () => {
        const existing = getReq.result as PendingLogRow | undefined;
        if (!existing) {
          ps.put(r);
          return;
        }
        if (existing.assigned_batch_id !== null) {
          // Preserve inflight batch payload integrity during network retry
          return;
        }
        const prevEnd = Number(existing.payload.end_at ?? 0);
        const nextEnd = Number(r.payload.end_at ?? 0);
        const prevQual = Number(existing.payload.quality ?? 0);
        const nextQual = Number(r.payload.quality ?? 0);
        const mergedPayload: Record<string, unknown> = {
          ...existing.payload,
          ...r.payload,
        };
        if (prevEnd > 0 || nextEnd > 0) {
          mergedPayload.end_at = Math.max(prevEnd, nextEnd);
        }
        if (typeof existing.payload.quality === "number" && typeof r.payload.quality === "number") {
          mergedPayload.quality = Math.min(prevQual, nextQual);
        }
        if (!mergedPayload.title && existing.payload.title) {
          mergedPayload.title = existing.payload.title;
        }
        ps.put({
          ...r,
          assigned_batch_id: null,
          payload: mergedPayload,
        });
      };
    }
    if (checkpoint) {
      const kv = tx.objectStore("kv");
      for (const [key, value] of Object.entries(checkpoint)) {
        if (value === null) kv.delete(key);
        else kv.put({ key, value });
      }
    }
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

export async function idbListPending(limit = 500): Promise<PendingLogRow[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("pending_logs", "readonly");
    const req = tx.objectStore("pending_logs").getAll(undefined, limit);
    req.onsuccess = () => resolve((req.result as PendingLogRow[]) ?? []);
    req.onerror = () => reject(req.error);
  });
}

// Retry the entire original request even if the current page limit is smaller.
export async function idbAssignedBatch(): Promise<PendingLogRow[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("pending_logs", "readonly");
    const index = tx.objectStore("pending_logs").index("by_batch");
    const first = index.openKeyCursor();
    first.onsuccess = () => {
      if (!first.result) return resolve([]);
      const req = index.getAll(first.result.key);
      req.onsuccess = () => resolve(req.result);
    };
    tx.onabort = () => reject(tx.error);
  });
}

export async function idbAssignBatch(batchId: string | null, recordIds: string[]): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("pending_logs", "readwrite");
    const store = tx.objectStore("pending_logs");
    for (const id of recordIds) {
      const g = store.get(id);
      g.onsuccess = () => {
        const row = g.result as PendingLogRow | undefined;
        if (row) {
          row.assigned_batch_id = batchId;
          store.put(row);
        }
      };
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function idbFinalizeBatch(
  batch: string | PendingLogRow[],
  rejected: Array<{ record_id: string; code: string; message: string }>,
): Promise<void> {
  const db = await openDb();
  const rejMap = new Map(rejected.map((r) => [r.record_id, r]));
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["pending_logs", "quarantine_logs"], "readwrite");
    const pStore = tx.objectStore("pending_logs");
    const qStore = tx.objectStore("quarantine_logs");
    const finalize = (rows: PendingLogRow[]) => {
      for (const row of rows) {
        const rej = rejMap.get(row.record_id);
        if (rej) {
          qStore.put({ ...row, ...rej, quarantined_at: Date.now() });
        }
        pStore.delete(row.record_id);
      }
    };
    if (typeof batch === "string") {
      const req = pStore.index("by_batch").getAll(IDBKeyRange.only(batch));
      req.onsuccess = () => finalize(req.result);
    } else {
      // Native messages acknowledge exactly the sent rows. A disconnected
      // host must leave sessions editable for later checkpoints.
      finalize(batch);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function idbAddPausedInterval(interval: PausedInterval): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("paused_intervals", "readwrite");
    tx.objectStore("paused_intervals").put(interval);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function idbLoadHistoryState(): Promise<HistoryState> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["kv", "paused_intervals"], "readonly");
    const kv = tx.objectStore("kv");
    const cursor = kv.get("history_cursor_ms");
    const tail = kv.get("history_visit_tail");
    const intervals = tx.objectStore("paused_intervals").getAll();
    tx.oncomplete = () => resolve({
      cursorMs: cursor.result?.value ?? null,
      tail: tail.result?.value ?? null,
      pausedIntervals: intervals.result,
    });
    tx.onabort = () => reject(tx.error);
  });
}

export async function idbPendingCount(): Promise<number> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("pending_logs", "readonly");
    const req = tx.objectStore("pending_logs").count();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function idbQuarantineCount(): Promise<number> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("quarantine_logs", "readonly");
    const req = tx.objectStore("quarantine_logs").count();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
