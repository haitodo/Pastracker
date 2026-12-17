import { DAY_MS, type Env, formatYmUtc } from "./types";
import { quotaState, type QuotaState } from "./write_budget";

export const DEFAULT_R2_FREE_HARD_CAP_BYTES = 9_000_000_000; // 9.0 GB (90% of 10 GB Free Tier)
export const DEFAULT_R2_FREE_MONTHLY_PUT_CAP = 900_000; // 90% of 1,000,000 Class A Free Tier
export const DEFAULT_D1_AUTO_SHRINK_BYTES = 400_000_000;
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
  guarded_bytes: number;
  guarded_puts: number;
  account_gets: number;
  analytics_stale: boolean;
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
  growthPerDay = 0,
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
  // Look ahead two days, but only act on a daily sample, not a single upload.
  const size = d1SizeBytes + Math.max(0, growthPerDay) * 2;
  if (size >= 480_000_000) return Math.min(base, 3);
  if (size >= CRITICAL_D1_AUTO_SHRINK_BYTES) return Math.min(base, 7);
  if (size >= 450_000_000) return Math.min(base, 14);
  if (size >= 425_000_000) return Math.min(base, 30);
  if (size >= resolveD1AutoShrinkBytes(env)) return Math.min(base, 60);
  return base;
}

/**
 * Query lightweight R2 storage & monthly Put counts from `archive_manifests` (zero R2 Class A/B ops,
 * zero fact-table scans) to enforce the $0.00 R2 pay-as-you-go hard brake even while PC is off.
 */
export async function loadR2GuardSnapshot(
  env: Env,
  nowMs = Date.now(),
  state?: QuotaState,
): Promise<R2GuardSnapshot> {
  const q = state ?? await quotaState(env.DB);
  const [active, month] = await env.DB.batch(r2UsageQueries(env, nowMs));
  return r2GuardFromResults(env, nowMs, q, active, month);
}

function startOfMonth(now: number) {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

export function r2UsageQueries(env: Env, nowMs: number) {
  return [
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
    ).bind(startOfMonth(nowMs)),
  ];
}

export function r2GuardFromResults(
  env: Env, nowMs: number, q: QuotaState, activeRes: D1Result, monthRes: D1Result,
): R2GuardSnapshot {
  const hardCapBytes = resolveR2HardCapBytes(env);
  const monthlyPutCap = resolveR2MonthlyPutCap(env);
  const currentYm = formatYmUtc(nowMs);
  const monthStartMs = startOfMonth(nowMs);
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
  const monthlyPuts = Math.max(Number(monthRow?.month_puts ?? 0),
    q.put_month === currentYm ? q.put_attempts : 0);

  const configured = Boolean(env.CF_ANALYTICS_TOKEN || env.CF_ACCOUNT_ID);
  const stale = configured && (!q.analytics_at || nowMs - q.analytics_at > DAY_MS / 3);
  const sameMonth = configured && q.analytics_at >= monthStartMs;
  // Keep other buckets' usage and include local writes made since the sample.
  const guardedBytes = activeBytes + (configured ? Math.max(0, q.account_bytes - q.reference_bytes) : 0);
  const guardedPuts = monthlyPuts + (sameMonth ? Math.max(0, q.account_puts - q.reference_puts) : 0);
  const accountGets = sameMonth ? q.account_gets : 0;
  let capReason: string | null = null;
  if (guardedBytes >= hardCapBytes) {
    capReason = `R2 容量の保護上限 (${guardedBytes} / ${hardCapBytes} bytes)`;
  } else if (guardedPuts >= monthlyPutCap) {
    capReason = `R2 書き込みの保護上限 (${guardedPuts} / ${monthlyPutCap} 回)`;
  } else if (accountGets >= 9_000_000) {
    capReason = "R2 読み取りの保護上限";
  } else if (stale) {
    capReason = "R2 のアカウント使用量を確認できないため退避を保留";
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
    guarded_bytes: guardedBytes,
    guarded_puts: guardedPuts,
    account_gets: accountGets,
    analytics_stale: stale,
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
