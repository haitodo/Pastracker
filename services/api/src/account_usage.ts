import { cpuProfile, nextBatch, type CpuRow, type OutcomeRow } from "./cpu";
import { quotaState } from "./write_budget";
import { loadR2GuardSnapshot } from "./quota_guard";
import { DAY_MS, type Env, epochDayUtc, formatDayUtc } from "./types";

// Credentials never come from app requests. Aggregate across every DB and
// bucket, and keep the last good sample on partial/failed GraphQL responses.
const query = `query Guard($script: string!, $id: string!, $day: Date!, $start: Time!, $since: Time!, $now: Time!) {
  viewer { accounts(filter: {accountTag: $id}) {
    writes: d1AnalyticsAdaptiveGroups(limit: 1000, filter: {date_geq: $day, date_leq: $day}) {
      dimensions { date databaseId } sum { rowsRead rowsWritten }
    }
    cpu: workersInvocationsAdaptive(limit: 20, filter: {scriptName: $script, datetime_geq: $since, datetime_leq: $now}) {
      dimensions { eventType } sum { requests } quantiles { cpuTimeP50 cpuTimeP95 cpuTimeP99 }
    }
    outcomes: workersInvocationsAdaptive(limit: 100, filter: {scriptName: $script, datetime_geq: $since, datetime_leq: $now}) {
      dimensions { eventType status } sum { requests }
    }
    storage: r2StorageAdaptiveGroups(limit: 500, filter: {datetime_geq: $since, datetime_leq: $now}) {
      dimensions { bucketName } max { payloadSize metadataSize }
    }
    ops: r2OperationsAdaptiveGroups(limit: 200, filter: {datetime_geq: $start, datetime_leq: $now}) {
      dimensions { actionType } sum { requests }
    }
  }}
}`;

type Account = {
  cpu: CpuRow[];
  outcomes: OutcomeRow[];
  writes: {dimensions: {date: string}; sum: {rowsWritten: number}}[];
  storage: {max: {payloadSize: number; metadataSize: number}}[];
  ops: {dimensions: {actionType: string}; sum: {requests: number}}[];
};

function count(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid analytics count");
  return n;
}

export async function refreshAccountUsage(env: Env, now: number) {
  if (!env.CF_ANALYTICS_TOKEN && !env.CF_ACCOUNT_ID) return;
  try {
    if (!env.CF_ANALYTICS_TOKEN || !env.CF_ACCOUNT_ID) throw new Error("Incomplete configuration");
    const day = formatDayUtc(now);
    const iso = (ms: number) => new Date(ms).toISOString().slice(0,19) + "Z";
    const state = await quotaState(env.DB);
    const reference = await loadR2GuardSnapshot(env, now, state);
    const resp = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: {Authorization: "Bearer " + env.CF_ANALYTICS_TOKEN, "Content-Type": "application/json"},
      body: JSON.stringify({query, variables: {
        id: env.CF_ACCOUNT_ID, script: env.CF_WORKER_SCRIPT_NAME || "pastracker-api", day, start: day.slice(0,7) + "-01T00:00:00Z",
        since: iso(now - DAY_MS), now: iso(now),
      }}),
    });
    if (!resp.ok) throw new Error("Analytics unavailable");
    const result = await resp.json<{data?: {viewer: {accounts: Account[]}}; errors?: unknown[]}>();
    const account = result.data?.viewer.accounts[0];
    if (!account || result.errors?.length || account.storage.length >= 500 || account.ops.length >= 200
        || !Array.isArray(account.writes) || account.writes.length >= 1000) throw new Error("Incomplete analytics");
    // Use the same single-day, per-database groups as the clients. Cloudflare's
    // adaptive aggregates can differ when sampled over a longer time range.
    let writes = 0;
    for (const row of account.writes) {
      if (row.dimensions.date !== day) throw new Error("Unexpected usage date");
      writes += count(row.sum.rowsWritten);
    }
    const profile = cpuProfile(account.cpu, account.outcomes);
    const batch = nextBatch(profile.http, state.batch_records);
    const cpuHigh = profile.cron && (profile.cron.exceeded > 0 || profile.cron.p99_ms >= 8.5);
    const bytes = account.storage.reduce((n,r) => n + count(r.max.payloadSize) + count(r.max.metadataSize), 0);
    let a = 0, b = 0;
    for (const r of account.ops) {
      const action = r.dimensions.actionType;
      const n = count(r.sum.requests);
      if (/^(get|head|usageSummary)/i.test(action)) b += n;
      else if (!/^(delete|abort)/i.test(action)) a += n;
    }
    await env.DB.prepare(
      `UPDATE quota_state SET analytics_at = ?1, analytics_failed = 0, write_day = ?2,
        writes = MAX(CASE WHEN write_day = ?2 THEN writes ELSE 0 END, ?3) + 1,
        observed_writes = MAX(CASE WHEN write_day = ?2 THEN observed_writes ELSE 0 END, ?3),
        account_bytes = ?4, account_puts = ?5, account_gets = ?6,
        reference_bytes = ?7, reference_puts = ?8, cpu_high = ?9,
        cpu_json = ?10, batch_records = ?11
       WHERE id = 1 AND write_day <= ?2 AND analytics_at <= ?1`,
    ).bind(now, epochDayUtc(now), writes, bytes, a, b,
      reference.active_stored_bytes, reference.monthly_puts, cpuHigh ? 1 : 0, JSON.stringify(profile), batch).run();
  } catch {
    await env.DB.prepare("UPDATE quota_state SET analytics_failed = 1 WHERE id = 1 AND analytics_failed = 0").run();
  }
}
