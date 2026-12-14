import { type Env, formatYmUtc } from "./types";

export const DEFAULT_R2_FREE_HARD_CAP_BYTES = 9_000_000_000; // 9.0 GB (90% of 10 GB Free Tier)
export const DEFAULT_R2_FREE_MONTHLY_PUT_CAP = 900_000; // 90% of 1,000,000 Class A Free Tier
export const DEFAULT_D1_AUTO_SHRINK_BYTES = 425_000_000; // 85% of 500 MB Free Tier
export const CRITICAL_D1_AUTO_SHRINK_BYTES = 465_000_000; // 93% of 500 MB Free Tier

export interface R2GuardSnapshot {
  hard_cap_bytes: number;
  monthly_put_cap: number;
  active_stored_bytes: number;
  active_manifests: number;
  total_records: number;
  oldest_day: string | null;
  newest_day: string | null;
  monthly_puts: number;
  cap_reached: boolean;
  cap_reason: string | null;
}

export interface StorageLedgerRow {
  d1_size_bytes: number;
  hot_app_sessions: number;
  hot_web_sessions: number;
  hot_web_visits: number;
  hot_device_states: number;
  hot_collection_gaps: number;
  updated_at: number;
}

export function resolveR2HardCapBytes(env: Env): number {
  const parsed = Number(env.R2_FREE_HARD_CAP_BYTES ?? String(DEFAULT_R2_FREE_HARD_CAP_BYTES));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_R2_FREE_HARD_CAP_BYTES;
}

export function resolveR2MonthlyPutCap(env: Env): number {
  const parsed = Number(env.R2_FREE_MONTHLY_PUT_CAP ?? String(DEFAULT_R2_FREE_MONTHLY_PUT_CAP));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_R2_FREE_MONTHLY_PUT_CAP;
}

export function resolveD1AutoShrinkBytes(env: Env): number {
  const parsed = Number(env.D1_AUTO_SHRINK_BYTES ?? String(DEFAULT_D1_AUTO_SHRINK_BYTES));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_D1_AUTO_SHRINK_BYTES;
}

/**
 * Automatically shorten effective D1 hot retention days when `D1Result.meta.size_after`
 * approaches the 500 MB Workers Free single-DB limit so archival drains D1 before writes fail.
 */
export function computeEffectiveHotRetentionDays(
  env: Env,
  d1SizeBytes: number,
  overrideRetentionDays?: number,
): number {
  const base =
    overrideRetentionDays !== undefined
      ? overrideRetentionDays
      : (() => {
          const parsed = Number(env.HOT_RETENTION_DAYS ?? "90");
          return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 90;
        })();
  if (overrideRetentionDays !== undefined) {
    return Math.max(0, Math.floor(overrideRetentionDays));
  }
  const warnThreshold = resolveD1AutoShrinkBytes(env);
  if (d1SizeBytes >= CRITICAL_D1_AUTO_SHRINK_BYTES) {
    return Math.min(base, 30);
  }
  if (d1SizeBytes >= warnThreshold) {
    return Math.min(base, 60);
  }
  return base;
}

/**
 * Query lightweight R2 storage & monthly Put counts from `archive_manifests` (zero R2 Class A/B ops,
 * zero fact-table scans) to enforce the $0.00 R2 pay-as-you-go hard brake even while PC is off.
 */
export async function loadR2GuardSnapshot(
  env: Env,
  nowMs = Date.now(),
): Promise<R2GuardSnapshot> {
  const hardCapBytes = resolveR2HardCapBytes(env);
  const monthlyPutCap = resolveR2MonthlyPutCap(env);
  const currentYm = formatYmUtc(nowMs);
  const [yStr, mStr] = currentYm.split("-");
  const monthStartMs = Date.UTC(Number(yStr), Number(mStr) - 1, 1, 0, 0, 0, 0);

  const [activeRes, monthRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT COUNT(*) AS cnt,
              COALESCE(SUM(record_count), 0) AS total_records,
              COALESCE(SUM(compressed_size), 0) AS total_bytes,
              MIN(partition_day) AS oldest_day,
              MAX(partition_day) AS newest_day
       FROM archive_manifests
       WHERE status = 'active'`,
    ),
    env.DB.prepare(
      `SELECT COUNT(*) AS month_puts
       FROM archive_manifests
       WHERE created_at >= ?1`,
    ).bind(monthStartMs),
  ]);

  const active = (activeRes.results[0] as
    | {
        cnt: number;
        total_records: number;
        total_bytes: number;
        oldest_day: string | null;
        newest_day: string | null;
      }
    | undefined) ?? {
    cnt: 0,
    total_records: 0,
    total_bytes: 0,
    oldest_day: null,
    newest_day: null,
  };
  const monthRow = monthRes.results[0] as { month_puts?: number } | undefined;
  const activeBytes = Number(active.total_bytes ?? 0);
  const monthlyPuts = Number(monthRow?.month_puts ?? 0);

  let capReason: string | null = null;
  if (activeBytes >= hardCapBytes) {
    capReason = `R2 無料枠保護キャップ到達 (${activeBytes} / ${hardCapBytes} bytes)`;
  } else if (monthlyPuts >= monthlyPutCap) {
    capReason = `R2 月次書込キャップ到達 (${monthlyPuts} / ${monthlyPutCap} puts)`;
  }

  return {
    hard_cap_bytes: hardCapBytes,
    monthly_put_cap: monthlyPutCap,
    active_stored_bytes: activeBytes,
    active_manifests: Number(active.cnt ?? 0),
    total_records: Number(active.total_records ?? 0),
    oldest_day: active.oldest_day ?? null,
    newest_day: active.newest_day ?? null,
    monthly_puts: monthlyPuts,
    cap_reached: capReason !== null,
    cap_reason: capReason,
  };
}

export async function loadStorageLedger(db: D1Database): Promise<StorageLedgerRow> {
  const row = await db
    .prepare(
      `SELECT d1_size_bytes, hot_app_sessions, hot_web_sessions, hot_web_visits,
              hot_device_states, hot_collection_gaps, updated_at
       FROM cloud_storage_state WHERE id = 1`,
    )
    .first<StorageLedgerRow>();
  return (
    row ?? {
      d1_size_bytes: 0,
      hot_app_sessions: 0,
      hot_web_sessions: 0,
      hot_web_visits: 0,
      hot_device_states: 0,
      hot_collection_gaps: 0,
      updated_at: 0,
    }
  );
}
