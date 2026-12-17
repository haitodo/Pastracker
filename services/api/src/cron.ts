import { refreshAccountUsage } from "./account_usage";
import { loadStorageLedger, resolveD1AutoShrinkBytes } from "./quota_guard";
import { quotaState, writesToday } from "./write_budget";
import { archiveColdPartitions } from "./r2_archive";
import { type Env, blobToBytes, bytesToHex } from "./types";

const HOUR_MS = 3_600_000;
const ANDROID_STALE_MS = 36 * HOUR_MS;
const WINDOWS_STALE_MS = 72 * HOUR_MS;
const BROWSER_CROSS_STALE_MS = 24 * HOUR_MS;
const BROWSER_MIN_OS_ACTIVE_MS = 15 * 60 * 1000;
const BROWSER_SUPERSEDED_ARCHIVE_MS = 30 * 24 * HOUR_MS;
const ALERT_RENOTIFY_COOLDOWN_MS = 7 * 24 * HOUR_MS;

export interface DetectedHealthIssue {
  alert_key: string;
  source_no: number;
  source_id: string;
  severity: "warning" | "critical";
  message: string;
}

interface ActiveSourceRow {
  source_no: number;
  source_id: string;
  device_id: string;
  source_type: string;
  name: string;
  browser_tag: unknown;
  created_at: number;
  last_covered_at: number | null;
  snoozed_until: number | null;
  archived_at: number | null;
  os: string;
}

export function archiveSchedule(projectedBytes: number, firstThreshold: number) {
  if (projectedBytes >= 450_000_000) return { interval: 1, days: 2 };
  if (projectedBytes >= firstThreshold) return { interval: 3, days: 2 };
  return { interval: 6, days: 1 };
}

// Separate CPU budgets for analytics, health checks and archive work.
// Idle ticks use one indexed read. A backlog gets one verified segment per tick.
export async function runScheduledMaintenance(env: Env, now: number, scheduledAt = now) {
  const clock = new Date(scheduledAt);
  const hour = clock.getUTCHours(), minute = clock.getUTCMinutes();
  if (minute === 0) return refreshAccountUsage(env, now);
  const q = await quotaState(env.DB);
  const written = writesToday(q, now);
  if (written >= 99_000) return;
  if (minute === 5 && hour % 6 === 0 && written < 85_000) {
    await runHealthCheckCron(env, now, false);
    return;
  }
  const resume = (q.archive_cursor || q.pending_days) && !q.last_error;
  if (minute !== 10 && !resume) return;
  const ledger = await loadStorageLedger(env.DB);
  const projected = ledger.d1_size_bytes + q.growth_per_day * 2;
  const plan = archiveSchedule(projected, resolveD1AutoShrinkBytes(env));
  if (resume || hour % plan.interval === 0) {
    await archiveColdPartitions(env, now, undefined, 1);
  }
}

/**
 * Zero-Knowledge Scheduled Maintenance & Silent Collection Failure Detector:
 *   1. Rule A: Android 17 stale > 36h
 *   2. Rule B: Same-PC cross-source contradiction via 64-bit `browser_tag` matching,
 *      evaluated per `(device_id, browser_tag)` group so extension reinstalls or
 *      multi-profile setups never trigger false alarms when another source for the
 *      same browser on the same PC is actively syncing
 *   3. Rule C: Windows PC stale > 72h
 *   4. Auto-resolves previously fired alerts once the source (or browser group) recovers
 *   5. Auto-archives long-inactive superseded `browser_ext` sources (>30d behind an active sibling)
 *   6. Optional incremental UTC-daily archival for standalone callers.
 */
export async function runHealthCheckCron(
  env: Env,
  nowMs = Date.now(),
  archive = true,
): Promise<DetectedHealthIssue[]> {
  const sourcesRes = await env.DB.prepare(
    `SELECT s.source_no, s.source_id, s.device_id, s.source_type, s.name, s.browser_tag,
            s.created_at, s.last_covered_at, s.snoozed_until, s.archived_at, d.os
     FROM sources s
     JOIN devices d ON d.device_id = s.device_id
     WHERE s.archived_at IS NULL`,
  ).all<ActiveSourceRow>();

  const issues: DetectedHealthIssue[] = [];
  const activeAlertKeys = new Set<string>();
  const browserGroups = new Map<
    string,
    { deviceId: string; btagBlob: Uint8Array; sources: ActiveSourceRow[] }
  >();

  for (const s of sourcesRes.results) {
    const btagBlob = blobToBytes(s.browser_tag);
    if (s.source_type === "browser_ext" && btagBlob) {
      const groupKey = `${s.device_id}:${bytesToHex(btagBlob)}`;
      const existing = browserGroups.get(groupKey);
      if (existing) {
        existing.sources.push(s);
      } else {
        browserGroups.set(groupKey, {
          deviceId: s.device_id,
          btagBlob,
          sources: [s],
        });
      }
      continue;
    }

    if (s.snoozed_until && s.snoozed_until > nowMs) continue;
    const lastCov = s.last_covered_at ?? 0;
    const age = nowMs - lastCov;

    if (
      s.os === "android" &&
      s.source_type === "android_usage" &&
      lastCov > 0 &&
      age > ANDROID_STALE_MS
    ) {
      const key = `android_stale:${s.source_no}`;
      activeAlertKeys.add(key);
      issues.push({
        alert_key: key,
        source_no: s.source_no,
        source_id: s.source_id,
        severity: "critical",
        message: `Android 17（${s.name}）が ${Math.floor(age / HOUR_MS)}時間 同期されていません。OS の利用イベント保持期限が切れる前にアプリを起動してください。`,
      });
    } else if (
      s.os === "windows" &&
      s.source_type === "windows_os" &&
      lastCov > 0 &&
      age > WINDOWS_STALE_MS
    ) {
      const key = `windows_stale:${s.source_no}`;
      activeAlertKeys.add(key);
      issues.push({
        alert_key: key,
        source_no: s.source_no,
        source_id: s.source_id,
        severity: "warning",
        message: `Windows エージェント（${s.name}）が ${Math.floor(age / HOUR_MS)}時間 同期されていません。`,
      });
    }
  }

  // Rule B: Evaluate cross-source contradiction per `(device_id, browser_tag)`.
  // OS app_sessions cannot distinguish browser profiles or reinstalled extension IDs,
  // so only raise an alert if NO source for that browser on that PC covered within 24h.
  const supersededSourceNos: number[] = [];
  for (const group of browserGroups.values()) {
    const sorted = [...group.sources].sort((a, b) => {
      const covDiff = (b.last_covered_at ?? 0) - (a.last_covered_at ?? 0);
      if (covDiff !== 0) return covDiff;
      return b.source_no - a.source_no;
    });
    const rep = sorted[0]!;
    const maxLastCov = rep.last_covered_at ?? 0;
    const groupAge = nowMs - maxLastCov;

    if (groupAge <= BROWSER_CROSS_STALE_MS) {
      // Another source for the same (device_id, browser_tag) is actively syncing.
      // Auto-archive long-dead superseded siblings (>30d idle) to keep `sources` tidy;
      // if a profile ever resumes later, ingest clears `archived_at` automatically.
      for (const sibling of sorted.slice(1)) {
        const lastActivity = Math.max(sibling.last_covered_at ?? 0, sibling.created_at ?? 0);
        if (nowMs - lastActivity >= BROWSER_SUPERSEDED_ARCHIVE_MS) {
          supersededSourceNos.push(sibling.source_no);
        }
      }
      continue;
    }

    if (group.sources.some((s) => s.snoozed_until && s.snoozed_until > nowMs)) {
      continue;
    }

    const osBrowserRow = await env.DB.prepare(
      `SELECT SUM(a.end_at - a.start_at) AS total_ms
       FROM app_sessions a
       JOIN sources os_s ON os_s.source_no = a.source_no
       JOIN apps ap ON ap.app_id = a.app_id
       WHERE os_s.device_id = ?1
         AND os_s.source_type = 'windows_os'
         AND ap.browser_tag = ?2
         AND a.start_at >= ?3`,
    )
      .bind(group.deviceId, group.btagBlob, nowMs - BROWSER_CROSS_STALE_MS)
      .first<{ total_ms: number | null }>();

    const totalBrowserMs = osBrowserRow?.total_ms ?? 0;
    if (totalBrowserMs >= BROWSER_MIN_OS_ACTIVE_MS) {
      const key = `browser_cross_mismatch:${rep.source_no}`;
      activeAlertKeys.add(key);
      issues.push({
        alert_key: key,
        source_no: rep.source_no,
        source_id: rep.source_id,
        severity: "critical",
        message: `ブラウザ拡張機能（${rep.name}）が24時間以上未同期ですが、OS 側では対応ブラウザの利用が ${Math.round(totalBrowserMs / 60000)}分 記録されています。`,
      });
    }
  }

  if (supersededSourceNos.length > 0) {
    await env.DB.batch(
      supersededSourceNos.map((sourceNo) =>
        env.DB.prepare(
          `UPDATE sources SET archived_at = ?2 WHERE source_no = ?1 AND archived_at IS NULL`,
        ).bind(sourceNo, nowMs),
      ),
    );
  }

  const openAlerts = await env.DB.prepare(
    `SELECT alert_key FROM health_alerts WHERE resolved_at IS NULL`,
  ).all<{ alert_key: string }>();
  for (const row of openAlerts.results) {
    if (!activeAlertKeys.has(row.alert_key)) {
      await env.DB.prepare(`UPDATE health_alerts SET resolved_at = ?2 WHERE alert_key = ?1`)
        .bind(row.alert_key, nowMs)
        .run();
    }
  }

  for (const issue of issues) {
    const existing = await env.DB.prepare(
      `SELECT last_notified_at, notify_count, resolved_at FROM health_alerts WHERE alert_key = ?1`,
    )
      .bind(issue.alert_key)
      .first<{ last_notified_at: number; notify_count: number; resolved_at: number | null }>();

    const shouldNotify =
      !existing ||
      existing.resolved_at !== null ||
      (existing.notify_count < 2 &&
        nowMs - existing.last_notified_at >= ALERT_RENOTIFY_COOLDOWN_MS);

    if (shouldNotify) {
      await env.DB.prepare(
        `INSERT INTO health_alerts (alert_key, source_no, severity, first_fired_at, last_notified_at, notify_count, resolved_at)
         VALUES (?1, ?2, ?3, ?4, ?4, 1, NULL)
         ON CONFLICT(alert_key) DO UPDATE SET
           last_notified_at = excluded.last_notified_at,
           notify_count = CASE WHEN health_alerts.resolved_at IS NOT NULL THEN 1 ELSE health_alerts.notify_count + 1 END,
           resolved_at = NULL`,
      )
        .bind(issue.alert_key, issue.source_no, issue.severity, nowMs)
        .run();

      if (env.ALERT_WEBHOOK_URL && issue.severity === "critical") {
        await fetch(env.ALERT_WEBHOOK_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            content: `[Pastracker ${issue.severity.toUpperCase()}] ${issue.message}`,
          }),
        }).catch(() => {});
      }
    }
  }

  // Incremental micro-chunked archival (at most 2 UTC days per Cron invocation)
  if (archive) await archiveColdPartitions(env, nowMs, undefined, 2);

  return issues;
}
