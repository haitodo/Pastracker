export type DeviceScope = "all" | "windows" | "android";
export type NavTab = "timeline" | "apps" | "history" | "settings";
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
  source_no: number | null;
  severity: string;
  first_fired_at: number;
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
  last_push_at: number | null;
  last_pull_at: number | null;
  last_pull_batch_seq: number;
  health_alerts: RemoteHealthAlert[];
  native_messaging?: NativeMessagingStatus;
}

export interface CloudArchiveStatus {
  r2_enabled: boolean;
  hot_retention_days: number;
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
}

export interface CloudArchiveRunResult {
  r2_enabled: boolean;
  hot_retention_days: number;
  archived_partitions: number;
  archived_records: number;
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
  url?: string | null;
  domain?: string | null;
  app_key?: string | null;
  app_name?: string | null;
  origin_kind: number;
  active_sec: number;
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
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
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

export function formatHealthAlertJa(alertKey: string): string {
  if (alertKey.startsWith("android_stale:")) {
    return "Android 17 端末からの定期同期が36時間以上途絶えています（バッテリー制限または通信状態を確認してください）。";
  }
  if (
    alertKey.startsWith("browser_ext_missing:") ||
    alertKey.startsWith("browser_cross_mismatch:")
  ) {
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
