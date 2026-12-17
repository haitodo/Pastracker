import { DAY_MS, type Env, epochDayUtc, jsonResponse } from "./types";

export interface QuotaState {
  write_day: number;
  writes: number;
  next_write_at: number;
  analytics_at: number;
  analytics_failed: number;
  cpu_high: number;
  cpu_json: string | null;
  batch_records: number;
  archive_cursor: string | null;
  account_bytes: number;
  account_puts: number;
  account_gets: number;
  reference_bytes: number;
  reference_puts: number;
  put_month: string;
  put_attempts: number;
  archive_revision: number;
  gc_revision: number;
  last_success: number | null;
  last_failure: number | null;
  last_failure_reason: string | null;
  last_error: string | null;
  last_check: number | null;
  pending_days: number | null;
  sample_at: number;
  sample_bytes: number;
  growth_per_day: number;
}

export async function quotaState(db: D1Database): Promise<QuotaState> {
  const row = await db.prepare("SELECT * FROM quota_state WHERE id = 1").first<QuotaState>();
  if (!row) throw new Error("Missing quota state");
  return row;
}

export function writesToday(state: QuotaState, now: number): number {
  return state.write_day === epochDayUtc(now) ? state.writes : 0;
}

export function deferWrites(now: number, retryAt = (epochDayUtc(now) + 1) * DAY_MS): Response {
  const response = jsonResponse({ error: "D1_WRITE_BUDGET", retry_at: retryAt }, 429);
  response.headers.set("Retry-After", String(Math.max(1, Math.ceil((retryAt - now) / 1000))));
  return response;
}

// Reserve before any dictionary updates. The conditional UPDATE serializes
// competing devices. A failed request retains its conservative reservation.
// Leave 1,000 rows for housekeeping, analytics lag and non-sync endpoints.
export async function reserveWrites(
  env: Env, now: number, estimate: number, kind: "logs" | "optional" | "archive" | "maintenance",
  lookups: D1PreparedStatement[] = [],
) {
  const day = epochDayUtc(now);
  const limit = kind === "optional" || kind === "maintenance" ? 85_000 : 99_000;
  const reserved = Math.max(2, Math.ceil(estimate) + 2);
  const reservation = env.DB.prepare(
    `UPDATE quota_state SET
       write_day = ?1,
       observed_writes = CASE WHEN write_day = ?1 THEN observed_writes ELSE 0 END,
       writes = (CASE WHEN write_day = ?1 THEN writes ELSE 0 END) + ?2
     WHERE id = 1 AND write_day <= ?1
       AND (CASE WHEN write_day = ?1 THEN writes ELSE 0 END) + ?2 <= ?3
       AND (?4 = 0 OR next_write_at <= ?5)
     RETURNING writes, gc_revision, batch_records, analytics_at`,
  ).bind(day, reserved, limit, kind === "logs" ? 1 : 0, now);
  // Ingest may read the dictionary in the same round trip and snapshot as
  // the GC revision. Callers may only pass SELECTs here.
  const initial = lookups.length ? await env.DB.batch([reservation, ...lookups]) : [];
  const row = lookups.length
    ? initial[0].results[0] as QuotaState | undefined
    : await reservation.first<QuotaState>();
  if (!row) {
    const state = await quotaState(env.DB);
    const reset = (day + 1) * DAY_MS;
    return deferWrites(now, kind === "logs" && state.next_write_at > now
      ? Math.min(reset, state.next_write_at) : reset);
  }

  const before = row.writes - reserved;
  let measured = 2; // reservation and settlement
  return {
    before,
    lookupResults: initial.slice(1),
    gcRevision: row.gc_revision,
    batchRecords: now - row.analytics_at <= DAY_MS / 3 ? row.batch_records : 20,
    count(results: D1Result<unknown>[]) {
      for (const r of results) measured += Number(r.meta.rows_written ?? r.meta.changes ?? 0);
    },
    async settle(extra = 0, storageUpdate?: D1PreparedStatement) {
      const delta = measured + extra + Number(!!storageUpdate) - reserved;
      const until = Math.min(now + 15 * 60_000, (day + 1) * DAY_MS);
      const settlement = env.DB.prepare(
        `UPDATE quota_state SET writes = MAX(observed_writes, writes + ?1),
           next_write_at = CASE WHEN ?2 AND writes + ?1 >= 95000
             THEN MAX(next_write_at, ?3) ELSE next_write_at END
         WHERE id = 1 AND write_day = ?4`,
      ).bind(delta, kind === "logs" ? 1 : 0, until, day);
      if (storageUpdate) await env.DB.batch([storageUpdate, settlement]);
      else await settlement.run();
    },
  };
}

export type WriteReservation = Exclude<Awaited<ReturnType<typeof reserveWrites>>, Response>;
