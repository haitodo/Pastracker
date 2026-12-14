import { archiveColdPartitions } from "./r2_archive";
import { type Env, blobToBytes } from "./types";

const HOUR_MS = 3_600_000;
const ANDROID_STALE_MS = 36 * HOUR_MS;
const WINDOWS_STALE_MS = 72 * HOUR_MS;
const BROWSER_CROSS_STALE_MS = 24 * HOUR_MS;
const BROWSER_MIN_OS_ACTIVE_MS = 15 * 60 * 1000;
const ALERT_RENOTIFY_COOLDOWN_MS = 7 * 24 * HOUR_MS;

export interface DetectedHealthIssue {
  alert_key: string;
  source_no: number;
  source_id: string;
  severity: "warning" | "critical";
  message: string;
}

/**
 * Zero-Knowledge Scheduled Maintenance & Silent Collection Failure Detector (every 6h via Workers Cron):
 *   1. Rule A: Android 17 stale > 36h
 *   2. Rule B: Same-PC cross-source contradiction via 64-bit `browser_tag` matching
 *              (OS browser >= 15m in 24h while browser ext stale > 24h — zero plaintext browser name needed!)
 *   3. Rule C: Windows PC stale > 72h
 *   4. Auto-resolves previously fired alerts once the source recovers
 *   5. Tiers cold monthly partitions (> HOT_RETENTION_DAYS) from D1 to R2 with 2KB partition Bloom filters
 */
export async function runHealthCheckCron(
  env: Env,
  nowMs = Date.now(),
): Promise<DetectedHealthIssue[]> {
  const sourcesRes = await env.DB.prepare(
    `SELECT s.source_no, s.source_id, s.device_id, s.source_type, s.name, s.browser_tag,
            s.last_covered_at, s.snoozed_until, s.archived_at, d.os
     FROM sources s
     JOIN devices d ON d.device_id = s.device_id
     WHERE s.archived_at IS NULL`,
  ).all<{
    source_no: number;
    source_id: string;
    device_id: string;
    source_type: string;
    name: string;
    browser_tag: unknown;
    last_covered_at: number | null;
    snoozed_until: number | null;
    archived_at: number | null;
    os: string;
  }>();

  const issues: DetectedHealthIssue[] = [];
  const activeAlertKeys = new Set<string>();

  for (const s of sourcesRes.results) {
    if (s.snoozed_until && s.snoozed_until > nowMs) continue;
    const lastCov = s.last_covered_at ?? 0;
    const age = nowMs - lastCov;
    const btagBlob = blobToBytes(s.browser_tag);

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
    } else if (
      s.source_type === "browser_ext" &&
      btagBlob &&
      age > BROWSER_CROSS_STALE_MS
    ) {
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
        .bind(s.device_id, btagBlob, nowMs - BROWSER_CROSS_STALE_MS)
        .first<{ total_ms: number | null }>();

      const totalBrowserMs = osBrowserRow?.total_ms ?? 0;
      if (totalBrowserMs >= BROWSER_MIN_OS_ACTIVE_MS) {
        const key = `browser_cross_mismatch:${s.source_no}`;
        activeAlertKeys.add(key);
        issues.push({
          alert_key: key,
          source_no: s.source_no,
          source_id: s.source_id,
          severity: "critical",
          message: `ブラウザ拡張機能（${s.name}）が24時間以上未同期ですが、OS 側では対応ブラウザの利用が ${Math.round(totalBrowserMs / 60000)}分 記録されています。`,
        });
      }
    }
  }

  // Auto-resolve any open alerts that are no longer firing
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

  // Record & apply 7-day notification cooldown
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

  // Run D1 -> R2 cold monthly archival
  await archiveColdPartitions(env, nowMs);

  return issues;
}
