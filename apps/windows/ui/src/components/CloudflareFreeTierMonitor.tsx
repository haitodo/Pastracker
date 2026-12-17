import { useCallback, useEffect, useState } from "react";
import {
  exportNdjson,
  getCachedCloudflareUsageReport,
  getCloudArchiveStatus,
  getCloudflareMonitorConfig,
  getCloudflareUsageReport,
  isTauriRuntime,
  runCloudArchive,
  saveCloudflareMonitorConfig,
} from "../api";
import {
  type CfDailyUsagePoint,
  type CfQuotaStatusLevel,
  type CloudArchiveStatus,
  type CloudflareMonitorConfig,
  type CloudflareQuotaMetric,
  type CloudflareUsageReport,
  formatBytes,
  formatCloudflareBytes,
  formatQuotaValue,
  formatTimestampJa,
} from "../types";

function statusColor(level: CfQuotaStatusLevel | string): string {
  switch (level) {
    case "critical":
      return "var(--status-danger)";
    case "warning":
      return "#fb923c";
    case "notice":
      return "var(--status-warn)";
    default:
      return "var(--status-live)";
  }
}

function barFillColor(level: CfQuotaStatusLevel | string): string {
  switch (level) {
    case "critical":
      return "var(--status-danger)";
    case "warning":
      return "#fb923c";
    case "notice":
      return "var(--status-warn)";
    default:
      return "var(--stamp)";
  }
}

function statusBadgeLabel(level: CfQuotaStatusLevel | string): string {
  switch (level) {
    case "critical":
      return "緊急 (95%超)";
    case "warning":
      return "警告 (85%超)";
    case "notice":
      return "注意 (70%超)";
    default:
      return "正常 (無料枠内)";
  }
}

function formatResetCountdown(nextResetAtMs: number): string {
  const diffMs = Math.max(0, nextResetAtMs - Date.now());
  const totalMin = Math.floor(diffMs / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h >= 24) {
    const d = Math.floor(h / 24);
    const remH = h % 24;
    return `あと ${d}日${remH}時間`;
  }
  return `あと ${h}時間${m}分`;
}

function QuotaMetricRow({ metric }: { metric: CloudflareQuotaMetric }) {
  const clampedWidth = Math.min(100, Math.max(0, metric.usage_pct));
  const clampedPstWidth = Math.min(clampedWidth, Math.max(0, metric.pastracker_pct));
  const projPct = metric.projected_end_pct ?? null;
  const cycleText =
    metric.reset_cycle === "daily_utc"
      ? "日次 09:00 JST リセット"
      : metric.reset_cycle === "monthly_utc"
        ? "月次リセット"
        : "上限固定";
  const showAttribution =
    metric.account_used > 0 &&
    metric.pastracker_used < metric.account_used &&
    metric.pastracker_used >= 0;

  return (
    <div
      style={{
        padding: "8px 10px",
        border: "1px solid var(--border-subtle)",
        borderRadius: "var(--control-radius)",
        background: "var(--bg-elevated)",
        display: "flex",
        flexDirection: "column",
        gap: 5,
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span
            className="badge-tag mono"
            style={{
              fontSize: 10,
              padding: "1px 5px",
              borderColor: "var(--border-strong)",
            }}
          >
            {metric.service}
          </span>
          <span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--text-primary)" }}>
            {metric.label}
          </span>
          <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>({cycleText})</span>
        </div>

        <div
          className="tabular"
          style={{ display: "flex", alignItems: "baseline", gap: 8, fontSize: 12 }}
        >
          <span style={{ color: "var(--text-secondary)" }}>
            {formatQuotaValue(metric.account_used, metric.unit)}{" "}
            <span style={{ color: "var(--text-muted)" }}>
              / {formatQuotaValue(metric.free_limit, metric.unit)}
            </span>
          </span>
          <span
            style={{
              fontWeight: 600,
              color: statusColor(metric.status),
              minWidth: 48,
              textAlign: "right",
            }}
          >
            {metric.usage_pct.toFixed(1)}%
          </span>
        </div>
      </div>

      {/* Progress Track */}
      <div
        style={{
          position: "relative",
          height: 6,
          borderRadius: 3,
          background: "var(--bg-well)",
          overflow: "hidden",
        }}
        role="progressbar"
        aria-valuenow={Math.round(metric.usage_pct)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${metric.service} ${metric.label}`}
      >
        <div
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            bottom: 0,
            width: `${clampedWidth}%`,
            background: barFillColor(metric.status),
            opacity: showAttribution ? 0.38 : 0.92,
            transition: "width 180ms ease-out",
          }}
        />
        {showAttribution && clampedPstWidth > 0 && (
          <div
            title={`うち Pastracker: ${formatQuotaValue(metric.pastracker_used, metric.unit)} (${metric.pastracker_pct.toFixed(1)}%)`}
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              bottom: 0,
              width: `${clampedPstWidth}%`,
              background: barFillColor(metric.status),
              transition: "width 180ms ease-out",
            }}
          />
        )}
      </div>

      {/* Sub-details: Pastracker share, Pace prediction, Overage policy */}
      <div
        className="tabular"
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
          fontSize: 10.5,
          color: "var(--text-muted)",
        }}
      >
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          {showAttribution && (
            <span>
              うち Pastracker: {formatQuotaValue(metric.pastracker_used, metric.unit)} (
              {metric.pastracker_pct.toFixed(1)}%)
            </span>
          )}
          {projPct !== null && (
            <span
              style={{
                color: projPct >= 85 ? statusColor(projPct >= 95 ? "critical" : "warning") : undefined,
              }}
            >
              {metric.reset_cycle === "daily_utc" ? "本日終了時予測" : "期末予測"}:{" "}
              {projPct.toFixed(1)}%
              {metric.projected_end_used != null
                ? ` (${formatQuotaValue(metric.projected_end_used, metric.unit)})`
                : ""}
            </span>
          )}
          {metric.estimated_hours_to_limit != null && metric.estimated_hours_to_limit <= 72 && (
            <span style={{ color: "var(--status-warn)" }}>
              上限到達ペース: 約{metric.estimated_hours_to_limit.toFixed(1)}時間
            </span>
          )}
        </div>

        <span>
          {metric.overage_policy === "payg_guarded"
            ? metric.estimated_overage_usd > 0
              ? `超過予測 $${metric.estimated_overage_usd.toFixed(3)} (Worker 90%保護あり)`
              : "R2 90%課金防止ガード有効 ($0.00)"
            : "上限時クエリ停止 (自動課金なし)"}
        </span>
      </div>
    </div>
  );
}

function DailyHistoryChart({ points }: { points: CfDailyUsagePoint[] }) {
  if (points.length === 0) return null;
  const width = 560;
  const height = 74;
  const padTop = 8;
  const padBottom = 16;
  const plotH = height - padTop - padBottom;
  const colW = width / points.length;

  // Compute max % across 30 days (at least 100% scale so 100% Free Tier ceiling is clear)
  let maxPct = 25;
  for (const pt of points) {
    const readPct = (pt.d1_rows_read / 5_000_000) * 100;
    const writePct = (pt.d1_rows_written / 100_000) * 100;
    maxPct = Math.max(maxPct, readPct, writePct);
  }
  const scaleMax = Math.min(200, Math.max(100, Math.ceil(maxPct / 20) * 20));
  const y100 = padTop + plotH * (1 - 100 / scaleMax);

  const firstDate = points[0]?.date.slice(5) ?? "";
  const midDate = points[Math.floor(points.length / 2)]?.date.slice(5) ?? "";
  const lastDate = points[points.length - 1]?.date.slice(5) ?? "";

  return (
    <div
      style={{
        padding: "8px 10px",
        border: "1px solid var(--border-subtle)",
        borderRadius: "var(--control-radius)",
        background: "var(--bg-elevated)",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: 4,
          fontSize: 11,
        }}
      >
        <span className="kicker">過去 30 日間の D1 無料枠消費率推移（日次）</span>
        <div style={{ display: "flex", gap: 10, fontSize: 10.5, color: "var(--text-muted)" }}>
          <span>
            <span style={{ color: "var(--stamp)" }}>■</span> 読み取り (% / 500万)
          </span>
          <span>
            <span style={{ color: "#a78bfa" }}>■</span> 書き込み (% / 10万)
          </span>
        </div>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={{ width: "100%", height: 74, display: "block" }}
        aria-label="過去30日間のD1使用率推移"
      >
        {/* 100% Free Tier Limit Hairline */}
        <line
          x1={0}
          y1={y100}
          x2={width}
          y2={y100}
          stroke="var(--status-warn)"
          strokeOpacity={0.45}
          strokeDasharray="3 3"
          strokeWidth={1}
        />
        <text
          x={4}
          y={Math.max(9, y100 - 2)}
          fill="var(--text-muted)"
          fontSize="8.5"
          fontFamily="monospace"
        >
          100% 無料枠上限
        </text>

        {points.map((pt, idx) => {
          const readPct = Math.min(scaleMax, (pt.d1_rows_read / 5_000_000) * 100);
          const writePct = Math.min(scaleMax, (pt.d1_rows_written / 100_000) * 100);
          const rH = Math.max(readPct > 0 ? 1.5 : 0, (readPct / scaleMax) * plotH);
          const wH = Math.max(writePct > 0 ? 1.5 : 0, (writePct / scaleMax) * plotH);
          const x = idx * colW + 1.5;
          const barW = Math.max(2.5, (colW - 4) / 2);
          return (
            <g key={pt.date}>
              <title>
                {`${pt.date}\n読み取り: ${pt.d1_rows_read.toLocaleString()} (${((pt.d1_rows_read / 5_000_000) * 100).toFixed(1)}%)\n書き込み: ${pt.d1_rows_written.toLocaleString()} (${((pt.d1_rows_written / 100_000) * 100).toFixed(1)}%)`}
              </title>
              <rect
                x={x}
                y={padTop + plotH - rH}
                width={barW}
                height={rH}
                rx={1}
                fill="var(--stamp)"
              />
              <rect
                x={x + barW + 1}
                y={padTop + plotH - wH}
                width={barW}
                height={wH}
                rx={1}
                fill="#a78bfa"
              />
            </g>
          );
        })}

        <line
          x1={0}
          y1={padTop + plotH}
          x2={width}
          y2={padTop + plotH}
          stroke="var(--border-strong)"
          strokeWidth={1}
        />
        <text x={2} y={height - 3} fill="var(--text-muted)" fontSize="9" fontFamily="monospace">
          {firstDate}
        </text>
        <text
          x={width / 2 - 14}
          y={height - 3}
          fill="var(--text-muted)"
          fontSize="9"
          fontFamily="monospace"
        >
          {midDate}
        </text>
        <text
          x={width - 32}
          y={height - 3}
          fill="var(--text-muted)"
          fontSize="9"
          fontFamily="monospace"
        >
          {lastDate}
        </text>
      </svg>
    </div>
  );
}

export function CloudflareFreeTierMonitor({
  mode = "all",
}: {
  mode?: "all" | "quota" | "storage";
} = {}) {
  const [config, setConfig] = useState<CloudflareMonitorConfig | null>(null);
  const [report, setReport] = useState<CloudflareUsageReport | null>(null);
  const [archiveOverride, setArchiveOverride] = useState<CloudArchiveStatus | null>(null);

  // Config form inputs
  const [accountIdInput, setAccountIdInput] = useState("");
  const [apiTokenInput, setApiTokenInput] = useState("");
  const [d1DbIdInput, setD1DbIdInput] = useState("");
  const [r2BucketInput, setR2BucketInput] = useState("");
  const [workerScriptInput, setWorkerScriptInput] = useState("");
  const [billableEnabledInput, setBillableEnabledInput] = useState(false);

  const [refreshing, setRefreshing] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [exportMsg, setExportMsg] = useState<string | null>(null);

  const initMonitor = useCallback(async () => {
    if (!isTauriRuntime()) return;
    try {
      const [cfg, cached] = await Promise.all([
        getCloudflareMonitorConfig(),
        getCachedCloudflareUsageReport(),
      ]);
      setConfig(cfg);
      setAccountIdInput(cfg.account_id ?? "");
      setD1DbIdInput(cfg.d1_database_id ?? "");
      setR2BucketInput(cfg.r2_bucket_name ?? "");
      setWorkerScriptInput(cfg.worker_script_name ?? "");
      setBillableEnabledInput(Boolean(cfg.billable_enabled));
      setReport(cached);

      // Background refresh via GraphQL only if configured & local SQLite cache > 5 minutes old (0 D1/R2/Workers cost!)
      if (mode !== "storage" && cfg.account_id && cfg.has_api_token) {
        getCloudflareUsageReport(false)
          .then((fresh) => setReport(fresh))
          .catch(() => {});
      }
    } catch {
      // ignore outside Tauri
    }
  }, [mode]);

  useEffect(() => {
    void initMonitor();
  }, [initMonitor]);

  const handleRefreshGraphql = async (force: boolean) => {
    if (refreshing) return;
    setRefreshing(true);
    setMsg(null);
    try {
      const fresh = await getCloudflareUsageReport(force);
      setReport(fresh);
      if (force && fresh.source === "graphql") {
        setMsg("Cloudflare GraphQL Analytics API から最新の無料枠使用状況を取得しました（無料枠消費ゼロ）。");
      }
    } catch (e) {
      setMsg(`GraphQL 取得エラー: ${String(e)}`);
    } finally {
      setRefreshing(false);
    }
  };

  const handleSaveConfig = async () => {
    setRefreshing(true);
    setMsg(null);
    try {
      const saved = await saveCloudflareMonitorConfig({
        accountId: accountIdInput.trim(),
        apiToken: apiTokenInput.trim() || null,
        d1DatabaseId: d1DbIdInput.trim() || null,
        r2BucketName: r2BucketInput.trim() || null,
        workerScriptName: workerScriptInput.trim() || null,
        billableEnabled: billableEnabledInput,
      });
      setConfig(saved);
      setApiTokenInput("");
      if (saved.account_id && saved.has_api_token) {
        const fresh = await getCloudflareUsageReport(true);
        setReport(fresh);
        setMsg("Cloudflare Analytics 設定を DPAPI に保存し、無料枠モニターを更新しました。");
      } else {
        const fallback = await getCachedCloudflareUsageReport();
        setReport(fallback);
        setMsg("Cloudflare Analytics 設定を更新しました。");
      }
    } catch (e) {
      setMsg(`設定保存エラー: ${String(e)}`);
    } finally {
      setRefreshing(false);
    }
  };

  const handleClearToken = async () => {
    try {
      const saved = await saveCloudflareMonitorConfig({
        accountId: accountIdInput.trim(),
        apiToken: "__CLEAR__",
        d1DatabaseId: d1DbIdInput.trim() || null,
        r2BucketName: r2BucketInput.trim() || null,
        workerScriptName: workerScriptInput.trim() || null,
        billableEnabled: billableEnabledInput,
      });
      setConfig(saved);
      setMsg("保存済みの Analytics API トークンを削除しました。");
    } catch (e) {
      setMsg(`削除エラー: ${String(e)}`);
    }
  };

  const handleRefreshArchiveLedger = async () => {
    setArchiveBusy(true);
    try {
      const st = await getCloudArchiveStatus();
      setArchiveOverride(st);
      setMsg("Worker のゼロスキャン保管台帳を更新しました。");
    } catch (e) {
      setMsg(`保管台帳取得エラー: ${String(e)}`);
    } finally {
      setArchiveBusy(false);
    }
  };

  const handleRunArchive = async () => {
    setArchiveBusy(true);
    try {
      const res = await runCloudArchive();
      const st = await getCloudArchiveStatus();
      setArchiveOverride(st);
      const gcInfo =
        (res.gc_deleted_pages ?? 0) + (res.gc_deleted_titles ?? 0) > 0
          ? ` / 辞書GC ${(res.gc_deleted_pages ?? 0) + (res.gc_deleted_titles ?? 0)}件`
          : "";
      setMsg(
        res.deferred_reason ?? res.r2_cap_reason ?? (!res.r2_enabled ? "R2 未設定" :
          `R2 に ${res.archived_partitions}ファイル（${res.archived_records}件）を退避しました${gcInfo}`),
      );
    } catch (e) {
      setMsg(`アーカイブエラー: ${String(e)}`);
    } finally {
      setArchiveBusy(false);
    }
  };

  const handleExport = async (target: "local" | "cloud") => {
    setExportMsg("エクスポート生成中...");
    try {
      const res = await exportNdjson(target, target === "local" ? 30 : null);
      const blob = new Blob([res.ndjson], { type: "application/x-ndjson;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const stamp = new Date().toISOString().slice(0, 10);
      a.href = url;
      a.download = `pastracker-${res.source}-${stamp}.ndjson`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setExportMsg(`${res.record_count}件のレコードを NDJSON ファイルとして出力しました。`);
    } catch (e) {
      setExportMsg(`エクスポート失敗: ${String(e)}`);
    }
  };

  const storage = archiveOverride ?? report?.cloud_storage ?? null;
  const cpuProfile = report?.workers_cpu?.profile ?? storage?.cpu_profile;
  const isConfigured = Boolean(config?.account_id && config?.has_api_token);
  const showQuota = mode === "all" || mode === "quota";
  const showStorage = mode === "all" || mode === "storage";

  return (
    <div className="settings-stack">
      {showQuota && (
        <div className="settings-card">
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "flex-start",
              gap: 8,
              flexWrap: "wrap",
              marginBottom: 10,
            }}
          >
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <h3 className="settings-card-title" style={{ margin: 0 }}>
                  無料枠の使用状況と予測ペース
                </h3>
                {report && (
                  <span
                    className="badge-tag"
                    style={{
                      color: statusColor(report.overall_status),
                      border: `1px solid ${statusColor(report.overall_status)}`,
                    }}
                  >
                    {statusBadgeLabel(report.overall_status)}
                  </span>
                )}
              </div>
              <p className="settings-description" style={{ marginTop: 4, marginBottom: 0 }}>
                Cloudflare 公式 GraphQL Analytics API を PC から直接参照し、D1 / R2 / Workers
                の無料枠を一切消費せずにアカウント全体の使用率と予測ペースを監視します。
              </p>
            </div>

            {isConfigured && (
              <button
                type="button"
                className="pill-btn"
                disabled={refreshing}
                onClick={() => void handleRefreshGraphql(true)}
              >
                {refreshing ? "取得中..." : "今すぐ使用量を更新"}
              </button>
            )}
          </div>

          {/* Reset & Snapshot Metadata Strip */}
          {report && (
            <div
              className="tabular"
              style={{
                display: "flex",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 8,
                fontSize: 11,
                color: "var(--text-muted)",
                marginBottom: 8,
              }}
            >
              <span>
                日次リセット (09:00 JST): {formatResetCountdown(report.next_daily_reset_at)} · 月次リセット:{" "}
                {formatResetCountdown(report.next_monthly_reset_at)}
              </span>
              <span>
                {report.source === "graphql"
                  ? `GraphQL 取得: ${formatTimestampJa(report.fetched_at)}${report.account_id_masked ? ` (${report.account_id_masked})` : ""}`
                  : report.source === "worker_ledger_only"
                    ? "Worker 同期台帳キャッシュ（GraphQL トークン未設定）"
                    : "Analytics API 未設定"}
              </span>
            </div>
          )}

          {/* Threshold Alerts (70% / 85% / 95% / R2 90% Hard Brake) */}
          {report && report.alerts.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 10 }}>
              {report.alerts.map((al) => (
                <div
                  key={`${al.metric_id}:${al.level}`}
                  style={{
                    padding: "7px 10px",
                    borderRadius: "var(--control-radius)",
                    border: `1px solid ${statusColor(al.level)}`,
                    background: "var(--bg-elevated)",
                    fontSize: 11.5,
                  }}
                >
                  <div style={{ fontWeight: 600, color: statusColor(al.level) }}>{al.title}</div>
                  <div style={{ color: "var(--text-secondary)", marginTop: 2 }}>{al.message}</div>
                </div>
              ))}
            </div>
          )}

          {/* 7 Free Tier Quota Bars */}
          {report && report.metrics.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 10 }}>
              {report.metrics.map((m) => (
                <QuotaMetricRow key={m.id} metric={m} />
              ))}
            </div>
          )}

          {/* Workers CPU P50/P99 + Billable Usage ($0.00) KPI Strip */}
          {(cpuProfile || report?.workers_cpu || report?.billable) && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: (cpuProfile || report?.workers_cpu) && report?.billable ? "1fr 1fr" : "1fr",
                gap: 8,
                marginBottom: 10,
              }}
            >
              {cpuProfile ? (
                <div className="inspector-kpi-box settings-kpi-tile">
                  <div className="kicker">Workers CPU・直近24時間（上限10 ms/回）</div>
                  {(["http", "cron"] as const).map(kind => {
                    const sample = cpuProfile[kind];
                    return sample && (
                      <div key={kind} className="tabular" style={{fontSize: 12, marginTop: 5}}>
                        {kind === "http" ? "HTTP" : "定期実行"} {sample.requests}回・超過エラー {sample.exceeded}件
                        <div>P50 {sample.p50_ms.toFixed(1)} / P95 {sample.p95_ms.toFixed(1)} / P99 {sample.p99_ms.toFixed(1)} ms</div>
                      </div>
                    );
                  })}
                  {storage?.batch_records && <div className="kicker">履歴送信の目安　最大{storage.batch_records}件/回</div>}
                </div>
              ) : report?.workers_cpu && (
                <div className="inspector-kpi-box settings-kpi-tile">
                  <div className="kicker">
                    Workers CPU 時間 (上限 {report.workers_cpu.cpu_limit_ms.toFixed(1)} ms/req)
                  </div>
                  <div
                    className="tabular"
                    style={{
                      fontSize: 12.5,
                      marginTop: 3,
                      color: statusColor(report.workers_cpu.status),
                    }}
                  >
                    P50: {report.workers_cpu.cpu_p50_ms.toFixed(2)} ms · P99:{" "}
                    {report.workers_cpu.cpu_p99_ms.toFixed(2)} ms
                    <span style={{ color: "var(--text-muted)", marginLeft: 8, fontSize: 11 }}>
                      (エラー {report.workers_cpu.errors_today}件)
                    </span>
                  </div>
                </div>
              )}

              {report?.billable && (
                <div className="inspector-kpi-box settings-kpi-tile">
                  <div className="kicker">当月累積請求額 (Billable Usage API)</div>
                  <div
                    className="tabular emphasis"
                    style={{
                      fontSize: 13,
                      marginTop: 3,
                      color:
                        report.billable.current_period_usd > 0
                          ? "var(--status-warn)"
                          : "var(--status-live)",
                    }}
                  >
                    ${report.billable.current_period_usd.toFixed(3)} USD
                    <span style={{ color: "var(--text-muted)", marginLeft: 8, fontSize: 10.5 }}>
                      ({formatTimestampJa(report.billable.fetched_at)} 確認)
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 30-Day Daily Usage SVG Trend Chart */}
          {report && report.daily_history_30d.length > 0 && (
            <div style={{ marginBottom: 10 }}>
              <DailyHistoryChart points={report.daily_history_30d} />
            </div>
          )}

          {/* Non-fatal GraphQL / Billable warnings */}
          {report && report.warnings.length > 0 && (
            <div
              style={{
                fontSize: 11,
                color: "var(--text-muted)",
                marginBottom: 8,
              }}
            >
              ※ {report.warnings.join(" / ")}
            </div>
          )}

          {/* Collapsible GraphQL Analytics API Configuration */}
          <details
            className="settings-diag-details"
            open={!isConfigured}
            style={{
              border: "1px solid var(--border-subtle)",
              borderRadius: "var(--control-radius)",
              padding: "8px 11px",
              background: "var(--bg-elevated)",
            }}
          >
            <summary style={{ cursor: "pointer" }}>
              <span style={{ fontSize: 12, fontWeight: 500 }}>
                Cloudflare GraphQL Analytics API 接続設定
              </span>
              <span
                className="mono"
                style={{
                  fontSize: 10.5,
                  color: isConfigured ? "var(--status-live)" : "var(--text-muted)",
                }}
              >
                {isConfigured ? "DPAPI 設定済 ▾" : "Account ID と Read トークンを設定 ▾"}
              </span>
            </summary>

            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
              <p className="settings-description" style={{ margin: 0 }}>
                Cloudflare ダッシュボードで <code>Account Analytics: Read</code>{" "}
                権限のみの読み取り専用 API トークンを作成して登録してください（請求額も確認する場合は{" "}
                <code>Billing: Read</code> を追加）。トークンは Windows DPAPI に暗号化保管されます。
              </p>

              <div className="settings-form-grid-2">
                <div>
                  <div className="kicker" style={{ marginBottom: 3 }}>
                    Cloudflare Account ID (32桁 hex)
                  </div>
                  <input
                    className="search-input mono"
                    placeholder="0123456789abcdef0123456789abcdef"
                    value={accountIdInput}
                    onChange={(e) => setAccountIdInput(e.target.value)}
                  />
                </div>

                <div>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      marginBottom: 3,
                    }}
                  >
                    <span className="kicker">Analytics Read API Token</span>
                    <span
                      className="mono"
                      style={{
                        fontSize: 10,
                        color: config?.has_api_token ? "var(--status-live)" : "var(--text-muted)",
                      }}
                    >
                      {config?.has_api_token ? "DPAPI 保存済" : "未設定"}
                    </span>
                  </div>
                  <input
                    className="search-input mono"
                    type="password"
                    placeholder={
                      config?.has_api_token
                        ? "変更する場合のみ新しいトークンを入力"
                        : "Account Analytics: Read トークン"
                    }
                    value={apiTokenInput}
                    onChange={(e) => setApiTokenInput(e.target.value)}
                  />
                </div>
              </div>

              <div className="settings-form-grid-3">
                <div>
                  <div className="kicker" style={{ marginBottom: 3 }}>
                    D1 Database ID (任意・内訳用)
                  </div>
                  <input
                    className="search-input mono"
                    placeholder="自動判別"
                    value={d1DbIdInput}
                    onChange={(e) => setD1DbIdInput(e.target.value)}
                  />
                </div>
                <div>
                  <div className="kicker" style={{ marginBottom: 3 }}>
                    R2 Bucket 名 (任意)
                  </div>
                  <input
                    className="search-input mono"
                    placeholder="pastracker-archive"
                    value={r2BucketInput}
                    onChange={(e) => setR2BucketInput(e.target.value)}
                  />
                </div>
                <div>
                  <div className="kicker" style={{ marginBottom: 3 }}>
                    Worker 名 (任意)
                  </div>
                  <input
                    className="search-input mono"
                    placeholder="pastracker-api"
                    value={workerScriptInput}
                    onChange={(e) => setWorkerScriptInput(e.target.value)}
                  />
                </div>
              </div>

              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 11.5,
                  color: "var(--text-secondary)",
                  cursor: "pointer",
                }}
              >
                <input
                  type="checkbox"
                  checked={billableEnabledInput}
                  onChange={(e) => setBillableEnabledInput(e.target.checked)}
                />
                Billable Usage API も1日1回確認する（トークンに Billing: Read 権限がある場合）
              </label>

              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="pill-btn primary"
                  disabled={refreshing}
                  onClick={() => void handleSaveConfig()}
                >
                  {refreshing ? "確認中..." : "監視設定を保存して取得テスト"}
                </button>
                {config?.has_api_token && (
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() => void handleClearToken()}
                  >
                    トークンを削除
                  </button>
                )}
              </div>
            </div>
          </details>

          {msg && (
            <div role="status" className="settings-feedback" style={{ marginTop: 10 }}>
              {msg}
            </div>
          )}
        </div>
      )}

      {showStorage && (
        <>
          {/* D1 Hot Tier & R2 PSTA v1 Cold Tier Ledger */}
          <div className="settings-card">
            <div className="settings-card-head" style={{ marginBottom: 8 }}>
              <div>
                <h3 className="settings-card-title">D1 ホット層 / R2 PSTA v1 日次コールドアーカイブ</h3>
                <p className="settings-description" style={{ marginBottom: 0 }}>
                  D1 の保持期間は通常90日で、容量と増加ペースに応じて最短3日まで短縮します。
                  古い履歴は日ごとに R2 へ退避し、保存内容の検証後に D1 から削除します。
                </p>
              </div>
            </div>

            {storage && (
              <div className="settings-form-grid-2" style={{ marginBottom: 12 }}>
                <div className="inspector-kpi-box settings-kpi-tile">
                  <div className="kicker">
                    D1 ホット層（直近 {storage.hot_retention_days}日
                    {storage.d1_size_bytes ? ` · ${formatCloudflareBytes(storage.d1_size_bytes)}` : ""}）
                  </div>
                  <div className="tabular" style={{ fontSize: 12, marginTop: 4 }}>
                    App {storage.d1_hot_counts.app_session.toLocaleString("ja-JP")} · Web{" "}
                    {storage.d1_hot_counts.web_session.toLocaleString("ja-JP")} · Visit{" "}
                    {storage.d1_hot_counts.web_visit.toLocaleString("ja-JP")}
                  </div>
                </div>
                <div className="inspector-kpi-box settings-kpi-tile">
                  <div className="kicker">
                    R2 PSTA v1 コールド層
                    {storage.r2_oldest_day || storage.r2_oldest_ym
                      ? ` (${storage.r2_oldest_day ?? storage.r2_oldest_ym}〜${storage.r2_newest_day ?? storage.r2_newest_ym ?? ""})`
                      : ""}
                  </div>
                  <div className="tabular" style={{ fontSize: 12, marginTop: 4 }}>
                    {storage.r2_enabled
                      ? `${storage.r2_active_manifests}ファイル · ${storage.r2_total_records.toLocaleString("ja-JP")}件 (${formatBytes(storage.r2_compressed_bytes)})`
                      : "R2 バケット未バインド"}
                  </div>
                </div>
              </div>
            )}

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button
                type="button"
                className="pill-btn"
                disabled={archiveBusy}
                onClick={() => void handleRefreshArchiveLedger()}
              >
                保管台帳を確認
              </button>
              <button
                type="button"
                className="pill-btn primary"
                disabled={archiveBusy}
                onClick={() => void handleRunArchive()}
              >
                {archiveBusy ? "処理中..." : "R2 への退避を実行"}
              </button>
            </div>

            {!showQuota && msg && (
              <div role="status" className="settings-feedback" style={{ marginTop: 10 }}>
                {msg}
              </div>
            )}
          </div>

          {/* NDJSON Export */}
          <div className="settings-card">
            <h3 className="settings-card-title">NDJSON データエクスポート</h3>
            <p className="settings-description">
              記録された活動ログを標準的な NDJSON 形式で書き出します。バックアップや外部集計に利用できます。
            </p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="button" className="pill-btn" onClick={() => void handleExport("local")}>
                ローカル履歴を出力 (30日)
              </button>
              <button type="button" className="pill-btn" onClick={() => void handleExport("cloud")}>
                クラウド全期間を出力 (D1 + R2 PSTA)
              </button>
            </div>
            {exportMsg && (
              <div role="status" className="settings-feedback" style={{ marginTop: 8 }}>
                {exportMsg}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
