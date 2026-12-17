export type DeviceScope = "all" | "windows" | "android";
export type NavTab = "timeline" | "apps" | "history";
export type CategoryRole = "focus" | "communication" | "neutral" | "distraction";

export interface CategoryDef {
  id: string;
  name: string;
  subtitle: string;
  color_hex: string;
  role: CategoryRole;
  sort_order: number;
  is_system: boolean;
}

export interface PauseState {
  is_paused: boolean;
  pause_started_at: number | null;
  pause_until: number | null;
}

export interface CategoryDurationSlice {
  category_id: string;
  name: string;
  color_hex: string;
  role: CategoryRole;
  duration_sec: number;
  share_pct: number;
}

// ---------- Synthesized Timeline Blocks & Day Summary ----------

export type TimelineBlockKind = "activity" | "idle" | "gap";

export interface TimelineBlockEntityItem {
  entity_key: string;
  display_name: string;
  entity_type: string;
  browser_family?: string | null;
  category_id: string;
  category_name: string;
  category_color: string;
  brand_color: string;
  duration_sec: number;
  share_pct: number;
  session_count?: number;
  detail_title: string | null;
  url: string | null;
  devices: string[];
}

export interface TimelineBlockStep {
  id: string;
  start_at: number;
  end_at: number;
  start_label: string;
  end_label: string;
  duration_sec: number;
  entity_key: string;
  display_name: string;
  entity_type: string;
  browser_family?: string | null;
  brand_color: string;
  detail_title: string | null;
  url: string | null;
  device: string;
}

export interface TimelineBlock {
  id: string;
  block_key: string;
  logical_date: string;
  kind: TimelineBlockKind;
  start_at: number;
  end_at: number;
  duration_sec: number;
  start_label: string;
  end_label: string;
  category_id: string;
  category_name: string;
  category_color: string;
  title: string;
  primary_entity_key: string | null;
  primary_entity_name: string;
  primary_brand_color: string;
  secondary_entity_name: string | null;
  devices: string[];
  is_current: boolean;
  switch_count: number;
  items: TimelineBlockEntityItem[];
  visits: WebVisitItemView[];
  steps?: TimelineBlockStep[];
}

export interface TimelineDaySummary {
  total_tracked_sec: number;
  total_idle_sec: number;
  active_block_count: number;
  start_label: string | null;
  end_label: string | null;
  category_donut: CategoryDurationSlice[];
  top_entities: TimelineBlockEntityItem[];
}

export interface TimelineDayViewModel {
  logical_date: string;
  date_subtitle: string;
  time_zone: string;
  day_cutoff_hour: number;
  start_at: number;
  end_at: number;
  as_of_ms: number;
  is_today: boolean;
  active_sec: number;
  windows_sec: number;
  android_sec: number;
  pause_state: PauseState;
  categories: CategoryDef[];
  blocks: TimelineBlock[];
  summary: TimelineDaySummary;
}

export interface WeekTimelineDayColumn {
  logical_date: string;
  day_short: string;
  day_number: number;
  is_today: boolean;
  start_at: number;
  end_at: number;
  active_sec: number;
  blocks: TimelineBlock[];
}

export interface WeekTimelineViewModel {
  week_range_label: string;
  week_start_date: string;
  week_end_date: string;
  time_zone: string;
  day_cutoff_hour: number;
  as_of_ms: number;
  week_total_sec: number;
  categories: CategoryDef[];
  days: WeekTimelineDayColumn[];
}

// ---------- Ranked / Apps / Web History ----------

export interface RankedEntitySummary {
  rank: number;
  key: string;
  display_name: string;
  entity_type: string;
  is_browser?: boolean;
  browser_family?: string | null;
  grouped_site_count?: number;
  grouped_top_sites?: string[];
  category: string;
  category_id?: string;
  category_name?: string;
  category_color?: string;
  brand_color: string;
  duration_sec: number;
  share_pct: number;
  visits: number;
  devices: string[];
  sparkline_14d: number[];
}

export type DetailPeriod = "today" | "week" | "all";

export interface AppsSitesViewModel {
  period_label: string;
  total_items: number;
  total_sec: number;
  productivity_sec: number;
  social_sec: number;
  entertainment_sec: number;
  other_sec: number;
  category_totals?: CategoryDurationSlice[];
  items: RankedEntitySummary[];
  app_grouped_items?: RankedEntitySummary[];
  app_grouped_total_items?: number;
}

export interface SitePageUsage {
  title: string;
  url: string | null;
  duration_sec: number;
}

export interface SiteUsageGroup {
  /** ドメイン名。null は「未識別・ブラウザ内部」（常に末尾固定） */
  domain: string | null;
  display_name: string;
  brand_color: string;
  category_id: string;
  category_name: string;
  category_color: string;
  duration_sec: number;
  share_pct: number;
  pages: SitePageUsage[];
}

export interface WebVisitItemView {
  record_id: string;
  logical_date: string;
  visited_at: number;
  time_label: string;
  url: string;
  domain: string;
  title: string | null;
  origin_kind: number;
  active_sec: number;
  brand_color: string;
}

export interface EntityDetailViewModel {
  key: string;
  display_name: string;
  custom_name?: string | null;
  entity_type: string;
  is_browser?: boolean;
  browser_family?: string | null;
  category: string;
  category_id?: string;
  category_name?: string;
  category_color?: string;
  brand_color: string;
  today_sec: number;
  week_sec: number;
  all_time_sec: number;
  visits_total: number;
  last_30d_sec: number[];
  active_days_30d: number;
  avg_daily_30d_sec: number;
  breakdown_period?: DetailPeriod;
  breakdown_total_sec?: number;
  site_groups?: SiteUsageGroup[];
  page_usages?: SitePageUsage[];
  window_titles?: SitePageUsage[];
  recent_pages: WebVisitItemView[];
}

export interface SanitizedWebResult {
  dropped: boolean;
  url: string | null;
  domain: string | null;
  title: string | null;
  actions: string[];
}

export interface RemoteHealthAlert {
  alert_key: string;
  source_id: string;
  source_name?: string;
  severity: string;
  first_fired_at: number;
  last_notified_at: number;
}

export interface LocalBrowserSourceInfo {
  source_id: string;
  browser_family: string;
  name: string;
  first_linked_at: number;
  last_seen_at: number;
  last_through_at: number;
  total_ingested: number;
}

export interface NativeMessagingStatus {
  host_name: string;
  registered: boolean;
  host_exe_path: string;
  host_exe_exists: boolean;
  manifest_path: string;
  manifest_exists: boolean;
  extension_id: string;
  bundled_extension_id: string | null;
  extension_dir: string | null;
  registration_error: string | null;
  registered_browsers: string[];
  linked_sources: LocalBrowserSourceInfo[];
}

export interface StartupStatus {
  enabled: boolean;
  run_registry_registered: boolean;
  run_registry_matches_current_exe: boolean;
  registered_exe_path: string | null;
  disabled_by_windows: boolean;
  logon_task_registered: boolean;
  logon_task_highest_available: boolean;
  logon_task_matches_current_exe: boolean;
  current_exe_path: string;
}

export interface LocalSystemStatus {
  source_id: string;
  pending_count: number;
  quarantine_count: number;
  pending_meta_count: number;
  local_db_bytes: number;
  day_cutoff_hour: number;
  ingest_endpoint: string;
  has_ingest_token: boolean;
  has_app_sync_token: boolean;
  has_e2ee_key?: boolean;
  e2ee_key_id?: string | null;
  has_cf_monitor_config?: boolean;
  device_name?: string;
  last_push_at: number | null;
  last_pull_at: number | null;
  last_pull_batch_seq: number;
  health_alerts: RemoteHealthAlert[];
  native_messaging?: NativeMessagingStatus;
  startup?: StartupStatus;
}

interface CpuWindow {
  requests: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  exceeded: number;
}
type CpuProfile = { http: CpuWindow | null; cron: CpuWindow | null };

export interface CloudArchiveStatus {
  cpu_profile?: CpuProfile | null;
  batch_records?: number | null;
  r2_enabled: boolean;
  hot_retention_days: number;
  d1_size_bytes?: number;
  d1_hot_counts: {
    app_session: number;
    web_session: number;
    web_visit: number;
    device_state: number;
    collection_gap: number;
  };
  r2_active_manifests: number;
  r2_total_records: number;
  r2_compressed_bytes: number;
  r2_oldest_ym: string | null;
  r2_newest_ym: string | null;
  r2_oldest_day?: string | null;
  r2_newest_day?: string | null;
  r2_hard_cap_bytes?: number;
  r2_cap_reached?: boolean;
  r2_cap_reason?: string | null;
}

export interface CloudArchiveRunResult {
  deferred_reason?: string | null;
  r2_enabled: boolean;
  hot_retention_days: number;
  archived_partitions: number;
  archived_records: number;
  gc_deleted_pages?: number;
  gc_deleted_titles?: number;
  pruned_batches?: number;
  r2_cap_reached?: boolean;
  r2_cap_reason?: string | null;
}

export interface PairingInviteView {
  session_id: string;
  pairing_uri: string;
  qr_svg: string;
  expires_at: number;
}

export interface PendingInvitePeerRequest {
  device_id: string;
  device_name: string;
  os: "windows" | "android";
  os_version: string | null;
  device_type: "desktop" | "mobile";
  source_id: string;
  source_type: string;
  source_name: string | null;
  peer_public_key: string;
  confirmation_code: string;
}

export interface PairingSessionStatus {
  session_id: string;
  mode: string;
  status:
    | "waiting_scan"
    | "awaiting_approval"
    | "approved"
    | "claimed"
    | "rejected"
    | "expired";
  expires_at: number;
  claimed_at: number | null;
  claimed_device_name: string | null;
  claimed_source_no: number | null;
  pending_request: PendingInvitePeerRequest | null;
}

export interface PairingApplyResult {
  base_url: string;
  source_id: string;
  device_name: string;
  e2ee_key_id: string;
  applied_day_cutoff_hour: number | null;
  applied_cf_monitor: boolean;
  sync_message: string;
}

export interface ApprovalWaitView {
  session_id: string;
  confirmation_code: string;
  qr_svg: string;
  device_name: string;
  source_id: string;
}

export interface InviteJoinWaitView {
  session_id: string;
  confirmation_code: string;
  device_name: string;
  base_url: string;
  expires_at: number;
}

export interface ApprovalPollResult {
  status: "pending" | "awaiting_approval" | "approved" | "rejected" | "expired" | "already_claimed";
  applied: PairingApplyResult | null;
}

export interface ParsedInviteUri {
  kind: "invite";
  base_url: string;
  session_id: string;
  claim_secret: string;
}

export interface ParsedApprovalUri {
  kind: "approval";
  session_id: string;
  peer_public_key: string;
  poll_hash: string;
  source_id: string;
  os: "windows" | "android";
  device_name: string;
  confirmation_code: string;
}

export type ParsedPairingUri = ParsedInviteUri | ParsedApprovalUri;

export interface RemoteDeviceSource {
  source_no: number;
  source_id: string;
  source_type: string;
  name: string;
  last_covered_at: number | null;
  archived_at: number | null;
}

export interface RemoteDeviceInfo {
  device_id: string;
  name: string;
  os: "windows" | "android";
  os_version: string | null;
  device_type: "desktop" | "mobile";
  registered_at: number;
  last_seen_at: number;
  is_current_auth_device: boolean;
  active_ingest_tokens: number;
  active_app_sync_tokens: number;
  last_credential_used_at: number | null;
  archived: boolean;
  can_revoke: boolean;
  revoke_blocked_reason: string | null;
  sources: RemoteDeviceSource[];
}

export interface RemoteDevicesResponse {
  current_token_id: string;
  current_device_id: string | null;
  total_active_app_sync_tokens: number;
  devices: RemoteDeviceInfo[];
}

export interface RevokeDeviceResponse {
  ok: boolean;
  device_id: string;
  revoked_token_count: number;
  archived_source_count: number;
}

// ---------- Cloudflare Official GraphQL Free Tier Usage Monitor ----------

export type CfQuotaStatusLevel = "ok" | "notice" | "warning" | "critical";

export interface CloudflareMonitorConfig {
  account_id: string;
  has_api_token: boolean;
  d1_database_id?: string | null;
  r2_bucket_name?: string | null;
  worker_script_name?: string | null;
  billable_enabled: boolean;
}

export interface CloudflareQuotaMetric {
  id: string;
  service: "D1" | "R2" | "Workers" | string;
  label: string;
  unit: "rows" | "bytes" | "ops" | "requests" | string;
  reset_cycle: "daily_utc" | "monthly_utc" | "none" | string;
  account_used: number;
  pastracker_used: number;
  free_limit: number;
  usage_pct: number;
  pastracker_pct: number;
  projected_end_used?: number | null;
  projected_end_pct?: number | null;
  estimated_hours_to_limit?: number | null;
  overage_policy: "hard_stop" | "payg_guarded" | string;
  estimated_overage_usd: number;
  status: CfQuotaStatusLevel;
}

export interface CfWorkersCpuMetric {
  script_name: string | null;
  profile?: CpuProfile | null;
  cpu_p50_ms: number;
  cpu_p99_ms: number;
  cpu_limit_ms: number;
  errors_today: number;
  subrequests_today: number;
  status: CfQuotaStatusLevel;
}

export interface CfDailyUsagePoint {
  date: string;
  d1_rows_read: number;
  d1_rows_written: number;
  pastracker_rows_read: number;
  pastracker_rows_written: number;
  d1_storage_bytes: number;
  r2_storage_bytes: number;
}

export interface CfBillableSummary {
  fetched_at: number;
  current_period_usd: number;
  item_count: number;
  period_start?: string | null;
  period_end?: string | null;
}

export interface CfQuotaAlert {
  level: CfQuotaStatusLevel;
  metric_id: string;
  title: string;
  message: string;
}

export interface QuotaOverview {
  level: CfQuotaStatusLevel | "unknown";
  compact: string;
  message: string;
  capacity_bytes: number | null;
  writes: number | null;
  measured_at: number | null;
  expires_at: number | null;
  details: [string, string][];
}

export interface CloudflareUsageReport {
  overview: QuotaOverview;
  source: "graphql" | "worker_ledger_only" | "unconfigured" | string;
  configured: boolean;
  account_id_masked?: string | null;
  fetched_at?: number | null;
  is_cached: boolean;
  overall_status: CfQuotaStatusLevel;
  next_daily_reset_at: number;
  next_monthly_reset_at: number;
  metrics: CloudflareQuotaMetric[];
  workers_cpu?: CfWorkersCpuMetric | null;
  daily_history_30d: CfDailyUsagePoint[];
  billable?: CfBillableSummary | null;
  cloud_storage?: CloudArchiveStatus | null;
  alerts: CfQuotaAlert[];
  warnings: string[];
}

export type HistorySearchKind = "all" | "web" | "app";

export interface HistorySearchItemView {
  record_id: string;
  item_kind: "web" | "app";
  logical_date: string;
  sort_ts: number;
  start_at: number;
  end_at: number;
  time_label: string;
  title: string;
  subtitle: string;
  pages?: Array<{ record_id: string; visited_at: number; time_label: string; url: string }>;
  url?: string | null;
  domain?: string | null;
  app_key?: string | null;
  app_name?: string | null;
  origin_kind: number;
  active_sec: number;
  gap_sec?: number;
  brand_color: string;
}

export interface UnifiedHistorySearchResponse {
  items: HistorySearchItemView[];
  r2_partitions_scanned: number;
}

export interface ExportPayloadResponse {
  source: string;
  record_count: number;
  ndjson: string;
}

// ---------- Formatting Helpers ----------

export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0 && m > 0) return `${h}時間${m}分`;
  if (h > 0) return `${h}時間`;
  if (m > 0) return `${m}分`;
  return s > 0 ? `${s}秒` : "0分";
}

function preciseHistoryDuration(sec: number): string {
  const remainder = sec >= 60 && sec % 60 !== 0 ? `${sec % 60}秒` : "";
  return formatDuration(sec) + remainder;
}

export function historyUsage(item: HistorySearchItemView, precise = false): string {
  const label = item.item_kind === "web"
    ? (item.pages?.length ?? 0) > 1 ? "閲覧計" : "閲覧"
    : item.gap_sec ? "利用計" : "利用";
  const duration = precise ? preciseHistoryDuration(item.active_sec) : formatDuration(item.active_sec);
  return `${label} ${duration}`;
}

export function historyTimingNote(item: HistorySearchItemView): string | undefined {
  if (item.item_kind === "app" && item.gap_sec) {
    return `複数回の利用をまとめています。間の${preciseHistoryDuration(item.gap_sec)}は合計に含みません。`;
  }
  if (item.item_kind === "web" && (item.pages?.length ?? 0) > 1) {
    return "時刻は最初と最後の訪問を示します。閲覧時間は各ページの合計です。";
  }
}

export function formatDurationCompact(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  if (m > 0) return `${m}m`;
  return s > 0 ? `${s}s` : "0m";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Format bytes using Cloudflare's decimal billing units (1 MB = 10^6 B, 1 GB = 10^9 B). */
export function formatCloudflareBytes(bytes: number): string {
  if (bytes < 1_000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

export function formatQuotaValue(value: number, unit: string): string {
  if (unit === "bytes") return formatCloudflareBytes(value);
  return Math.round(value).toLocaleString("ja-JP");
}

export function formatTimestampJa(ts: number | null | undefined): string {
  if (!ts) return "未実行";
  const d = new Date(ts);
  const mo = d.getMonth() + 1;
  const da = d.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${mo}/${da} ${hh}:${mm}`;
}

export function formatHealthAlertJa(
  alertKey: string,
  alert?: Pick<RemoteHealthAlert, "source_name">,
): string {
  if (alertKey.startsWith("android_stale:")) {
    return "Android 17 端末からの定期同期が36時間以上途絶えています（バッテリー制限または通信状態を確認してください）。";
  }
  if (alertKey.startsWith("windows_stale:")) {
    return "Windows PC からの定期同期が72時間以上途絶えています。";
  }
  if (
    alertKey.startsWith("browser_ext_missing:") ||
    alertKey.startsWith("browser_cross_mismatch:")
  ) {
    const label = alert?.source_name?.trim();
    if (label && label !== "browser_ext") {
      return `PC ブラウザの利用に対してブラウザ拡張（${label}）からの Web セッション送信が確認されていません。`;
    }
    return "PC ブラウザの利用に対してブラウザ拡張からの Web セッション送信が確認されていません。";
  }
  return `収集ヘルス通知: ${alertKey}`;
}

export function formatCategoryLabel(category: string): string {
  switch (category) {
    case "productivity":
    case "work":
      return "仕事・開発";
    case "research":
      return "調査・学習";
    case "social":
    case "communication":
      return "コミュニケーション";
    case "entertainment":
    case "distraction":
      return "エンタメ・SNS";
    case "away":
      return "離席・休憩";
    default:
      return "その他";
  }
}

export function formatEntityTypeLabel(entityType: string): string {
  switch (entityType) {
    case "website":
      return "Webサイト";
    case "gap":
      return "記録中断";
    default:
      return "アプリ";
  }
}

export function formatIsoDateJa(iso: string): string {
  const parts = iso.split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) return iso;
  const [y, m, d] = parts;
  const dt = new Date(Date.UTC(y, m - 1, d));
  const weekdays = ["日", "月", "火", "水", "木", "金", "土"];
  const wd = weekdays[dt.getUTCDay()] ?? "";
  return `${y}年${m}月${d}日（${wd}）`;
}

export function initialsFor(name: string): string {
  const clean = name.replace(/^www\./, "").trim();
  if (!clean) return "?";
  if (/^[\u3000-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(clean)) {
    return clean.slice(0, 1);
  }
  const words = clean.split(/[\s.-]+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}
