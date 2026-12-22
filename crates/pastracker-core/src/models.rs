use serde::{Deserialize, Serialize};

pub const MAX_INTERVAL_MS: i64 = 86_400_000; // 24 hours invariant
pub const INGEST_SCHEMA_VERSION: u32 = 3;

/// Legacy 4-value integer category retained for internal role compatibility.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(u8)]
pub enum Category {
    Other = 0,
    Productivity = 1,
    Social = 2,
    Entertainment = 3,
}

impl Category {
    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => Category::Productivity,
            2 => Category::Social,
            3 => Category::Entertainment,
            _ => Category::Other,
        }
    }

    pub fn from_category_id(id: &str) -> Self {
        match id {
            "work" | "productivity" | "research" => Category::Productivity,
            "social" | "communication" => Category::Social,
            "entertainment" | "distraction" => Category::Entertainment,
            _ => Category::Other,
        }
    }

    pub fn default_category_id(self) -> &'static str {
        match self {
            Category::Productivity => "work",
            Category::Social => "social",
            Category::Entertainment => "entertainment",
            Category::Other => "other",
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Category::Other => "other",
            Category::Productivity => "productivity",
            Category::Social => "social",
            Category::Entertainment => "entertainment",
        }
    }

    pub fn display_label(self) -> &'static str {
        match self {
            Category::Other => "その他",
            Category::Productivity => "仕事・開発",
            Category::Social => "コミュニケーション",
            Category::Entertainment => "エンタメ・SNS",
        }
    }
}

/// Functional role of a category for Focus/Distraction scoring and heatmaps.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CategoryRole {
    Focus,
    Communication,
    Neutral,
    Distraction,
}

impl CategoryRole {
    pub fn as_str(self) -> &'static str {
        match self {
            CategoryRole::Focus => "focus",
            CategoryRole::Communication => "communication",
            CategoryRole::Neutral => "neutral",
            CategoryRole::Distraction => "distraction",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "focus" | "work" | "productivity" => CategoryRole::Focus,
            "communication" | "social" => CategoryRole::Communication,
            "distraction" | "entertainment" => CategoryRole::Distraction,
            _ => CategoryRole::Neutral,
        }
    }

    pub fn legacy_category(self) -> Category {
        match self {
            CategoryRole::Focus => Category::Productivity,
            CategoryRole::Communication => Category::Social,
            CategoryRole::Distraction => Category::Entertainment,
            CategoryRole::Neutral => Category::Other,
        }
    }
}

/// First-class customizable activity category (stored in local SQLite `categories` table).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CategoryDef {
    pub id: String,
    pub name: String,
    pub subtitle: String,
    pub color_hex: String,
    pub role: CategoryRole,
    pub sort_order: i32,
    pub is_system: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceScope {
    All,
    Windows,
    Android,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSessionRecord {
    pub record_id: String,
    pub source_id: String,
    pub os: String,
    pub app_key: String,
    pub app_name: Option<String>,
    pub browser_family: Option<String>,
    pub window_title: Option<String>,
    pub start_at: i64,
    pub end_at: i64,
    pub quality: u8,
    pub is_continued: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActiveWebSessionPayload {
    pub url: String,
    pub domain: String,
    #[serde(default)]
    pub title: Option<String>,
    pub start_at: i64,
    #[serde(default)]
    pub is_continued: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebSessionRecord {
    pub record_id: String,
    pub source_id: String,
    pub browser_family: Option<String>,
    pub url: String,
    pub domain: String,
    pub title: Option<String>,
    pub start_at: i64,
    pub end_at: i64,
    pub quality: u8,
    pub is_continued: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebVisitRecord {
    pub record_id: String,
    pub source_id: String,
    pub url: String,
    pub domain: String,
    pub title: Option<String>,
    pub visited_at: i64,
    pub origin_kind: u8, // 0=local, 1=synced_remote, 2=unknown
    pub origin_visit_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceStateRecord {
    pub record_id: String,
    pub source_id: String,
    pub state_kind: String, // power | display | lock | presence
    pub state: String,      // awake|sleep|off|on|dimmed|unlocked|locked|active|away
    pub start_at: i64,
    pub end_at: i64,
    pub quality: u8,
    pub is_continued: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CollectionGapRecord {
    pub record_id: String,
    pub source_id: String,
    pub stream_kind: String,
    pub reason: String,
    pub start_at: i64,
    pub end_at: i64,
    pub quality: u8,
    pub is_continued: u8,
}

/// Local plaintext record stored inside the device's local SQLite cache & pending queue.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum IngestRecord {
    AppSession {
        record_id: String,
        app_key: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        app_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        browser_family: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        window_title: Option<String>,
        start_at: i64,
        end_at: i64,
        quality: u8,
        #[serde(default)]
        is_continued: u8,
    },
    WebSession {
        record_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        browser_family: Option<String>,
        url: String,
        domain: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        start_at: i64,
        end_at: i64,
        quality: u8,
        #[serde(default)]
        is_continued: u8,
    },
    WebVisit {
        record_id: String,
        url: String,
        domain: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        visited_at: i64,
        #[serde(default)]
        origin_kind: u8,
        #[serde(skip_serializing_if = "Option::is_none")]
        origin_visit_id: Option<String>,
    },
    DeviceState {
        record_id: String,
        state_kind: String,
        state: String,
        start_at: i64,
        end_at: i64,
        quality: u8,
        #[serde(default)]
        is_continued: u8,
    },
    CollectionGap {
        record_id: String,
        stream_kind: String,
        reason: String,
        start_at: i64,
        end_at: i64,
        quality: u8,
        #[serde(default)]
        is_continued: u8,
    },
}

impl IngestRecord {
    pub fn record_id(&self) -> &str {
        match self {
            IngestRecord::AppSession { record_id, .. }
            | IngestRecord::WebSession { record_id, .. }
            | IngestRecord::WebVisit { record_id, .. }
            | IngestRecord::DeviceState { record_id, .. }
            | IngestRecord::CollectionGap { record_id, .. } => record_id,
        }
    }

    pub fn kind_str(&self) -> &'static str {
        match self {
            IngestRecord::AppSession { .. } => "app_session",
            IngestRecord::WebSession { .. } => "web_session",
            IngestRecord::WebVisit { .. } => "web_visit",
            IngestRecord::DeviceState { .. } => "device_state",
            IngestRecord::CollectionGap { .. } => "collection_gap",
        }
    }

    pub fn timestamp_ms(&self) -> i64 {
        match self {
            IngestRecord::AppSession { start_at, .. }
            | IngestRecord::WebSession { start_at, .. }
            | IngestRecord::DeviceState { start_at, .. }
            | IngestRecord::CollectionGap { start_at, .. } => *start_at,
            IngestRecord::WebVisit { visited_at, .. } => *visited_at,
        }
    }
}

/// Zero-knowledge encrypted record transmitted over the wire to/from Cloudflare D1 & R2.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum EncryptedIngestRecord {
    AppSession {
        record_id: String,
        app_tag: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        browser_tag: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        enc_app_meta: Option<String>,
        #[serde(default)]
        name_priority: i32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title_tag: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        enc_window_title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title_bf: Option<[u32; 8]>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title_pbits_b64: Option<String>,
        start_at: i64,
        end_at: i64,
        quality: u8,
        #[serde(default)]
        is_continued: u8,
    },
    WebSession {
        record_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        browser_tag: Option<String>,
        url_tag: String,
        domain_tag: String,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        enc_url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        enc_title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bf: Option<[u32; 8]>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pbits_b64: Option<String>,
        start_at: i64,
        end_at: i64,
        quality: u8,
        #[serde(default)]
        is_continued: u8,
    },
    WebVisit {
        record_id: String,
        url_tag: String,
        domain_tag: String,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        enc_url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        enc_title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bf: Option<[u32; 8]>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pbits_b64: Option<String>,
        visited_at: i64,
        #[serde(default)]
        origin_kind: u8,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        origin_visit_id: Option<String>,
    },
    DeviceState {
        record_id: String,
        state_kind: String,
        state: String,
        start_at: i64,
        end_at: i64,
        quality: u8,
        #[serde(default)]
        is_continued: u8,
    },
    CollectionGap {
        record_id: String,
        stream_kind: String,
        reason: String,
        start_at: i64,
        end_at: i64,
        quality: u8,
        #[serde(default)]
        is_continued: u8,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoverageUpdate {
    pub stream_kind: String,
    pub through_at: i64,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncryptedAppIconItem {
    pub app_tag: String,
    pub enc_icon_meta: String,
    pub icon_updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncryptedBatchRequest {
    pub schema_version: u32,
    pub sync_mode: String,
    pub batch_id: String,
    pub source_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_tag: Option<String>,
    pub records: Vec<EncryptedIngestRecord>,
    pub coverage: Vec<CoverageUpdate>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub app_icons: Vec<EncryptedAppIconItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MultiSourceBatchItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_mode: Option<String>,
    pub batch_id: String,
    pub source_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_tag: Option<String>,
    pub records: Vec<EncryptedIngestRecord>,
    #[serde(default)]
    pub coverage: Vec<CoverageUpdate>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub app_icons: Vec<EncryptedAppIconItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncryptedMultiBatchRequest {
    pub schema_version: u32,
    pub sync_mode: String,
    pub batches: Vec<MultiSourceBatchItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalBrowserSourceInfo {
    pub source_id: String,
    pub browser_family: String,
    pub name: String,
    pub first_linked_at: i64,
    pub last_seen_at: i64,
    pub last_through_at: i64,
    pub total_ingested: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RejectedRecordInfo {
    pub record_id: String,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestBatchResponse {
    pub batch_id: String,
    pub status: String,
    pub committed_at: i64,
    pub accepted_count: usize,
    #[serde(default)]
    pub icons_accepted_count: usize,
    pub rejected: Vec<RejectedRecordInfo>,
    #[serde(default)]
    pub batch_records: Option<usize>,
    #[serde(default)]
    pub next_sync_after_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MultiIngestBatchResponse {
    pub results: Vec<IngestBatchResponse>,
    #[serde(default)]
    pub next_sync_after_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ColdManifestDescriptor {
    pub manifest_id: String,
    #[serde(default)]
    pub partition_day: String,
    #[serde(default)]
    pub partition_ym: String,
    pub min_start_at: i64,
    pub max_end_at: i64,
    pub record_count: usize,
    pub compressed_size: usize,
    pub sha256_hex: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntityMeta {
    pub key: String,         // app_key or domain
    pub entity_type: String, // "app" | "website"
    pub display_name: String,
    pub os: Option<String>,
    pub category: u8,
    pub category_id: String,
    pub category_source: u8,
    pub brand_color: String, // "#RRGGBB"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PauseState {
    pub is_paused: bool,
    pub pause_started_at: Option<i64>,
    pub pause_until: Option<i64>, // None while paused = indefinite
}

// ---------- Encrypted Metadata Payloads (Decrypted Client-Side Only) ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppIngestMetaPlain {
    pub os: String,
    pub app_key: String,
    #[serde(default, deserialize_with = "nullable_name")]
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_family: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppUserMetaPlain {
    pub os: String,
    pub app_key: String,
    pub category: u8,
    pub category_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brand_color: Option<String>,
}

fn nullable_name<'de, D: serde::Deserializer<'de>>(de: D) -> Result<String, D::Error> {
    Ok(Option::<String>::deserialize(de)?.unwrap_or_default())
}

#[derive(Debug, Serialize, Deserialize)]
pub struct AppCustomNamePlain {
    pub app_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default)]
    pub reset: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DomainUserMetaPlain {
    pub domain: String,
    pub display_name: Option<String>,
    pub category: u8,
    pub category_id: String,
    pub brand_color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CategoryMetaPlain {
    pub name: String,
    #[serde(default)]
    pub subtitle: String,
    pub color_hex: String,
    pub role: String,
    #[serde(default)]
    pub sort_order: i32,
    #[serde(default)]
    pub is_system: i32,
}

// ---------- Shared Category & Activity View Models ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CategoryDurationSlice {
    pub category_id: String,
    pub name: String,
    pub color_hex: String,
    pub role: CategoryRole,
    pub duration_sec: u32,
    pub share_pct: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityTimelineEntryKind {
    App,
    Website,
    Visit,
    Idle,
    Gap,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActivityTimelineEntry {
    pub id: String,
    pub kind: ActivityTimelineEntryKind,
    pub start_at: i64,
    pub end_at: i64,
    pub device: Option<String>,
    pub entity_key: Option<String>,
    pub display_name: String,
    pub detail_title: Option<String>,
    pub url: Option<String>,
    pub brand_color: String,
    pub category_id: Option<String>,
    pub category_name: Option<String>,
    pub category_color: Option<String>,
    pub is_current: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActivityTimelineViewModel {
    pub logical_date: String,
    pub time_zone: String,
    pub start_at: i64,
    pub end_at: i64,
    pub as_of_ms: i64,
    pub active_sec: u32,
    pub windows_sec: u32,
    pub android_sec: u32,
    pub pause_state: PauseState,
    pub entries: Vec<ActivityTimelineEntry>,
}

/// In-memory records from the running collector at the time of a timeline read.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ActivityTimelineLive {
    pub foreground: Option<AppSessionRecord>,
    pub states: Vec<DeviceStateRecord>,
}

// ---------- Dayflow-Inspired Synthesized Timeline Block View Models ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimelineBlockKind {
    Activity,
    Idle,
    Gap,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TimelineBlockEntityItem {
    pub entity_key: String,
    pub display_name: String,
    pub entity_type: String, // "app" | "website"
    #[serde(default)]
    pub browser_family: Option<String>,
    pub category_id: String,
    pub category_name: String,
    pub category_color: String,
    pub brand_color: String,
    pub duration_sec: u32,
    pub share_pct: f32,
    #[serde(default)]
    pub session_count: u32,
    pub detail_title: Option<String>,
    pub url: Option<String>,
    pub devices: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TimelineBlockStep {
    pub id: String,
    pub start_at: i64,
    pub end_at: i64,
    pub start_label: String,
    pub end_label: String,
    pub duration_sec: u32,
    pub entity_key: String,
    pub display_name: String,
    pub entity_type: String, // "app" | "website"
    #[serde(default)]
    pub browser_family: Option<String>,
    pub brand_color: String,
    pub detail_title: Option<String>,
    pub url: Option<String>,
    pub device: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TimelineBlock {
    pub id: String,
    pub block_key: String,
    pub logical_date: String,
    pub kind: TimelineBlockKind,
    pub start_at: i64,
    pub end_at: i64,
    pub duration_sec: u32,
    pub start_label: String,
    pub end_label: String,
    pub category_id: String,
    pub category_name: String,
    pub category_color: String,
    pub title: String,
    pub primary_entity_key: Option<String>,
    pub primary_entity_name: String,
    pub primary_brand_color: String,
    pub secondary_entity_name: Option<String>,
    pub devices: Vec<String>,
    pub is_current: bool,
    pub switch_count: u32,
    pub items: Vec<TimelineBlockEntityItem>,
    pub visits: Vec<WebVisitItemView>,
    #[serde(default)]
    pub steps: Vec<TimelineBlockStep>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TimelineDaySummary {
    pub total_tracked_sec: u32,
    pub total_idle_sec: u32,
    pub active_block_count: u32,
    pub start_label: Option<String>,
    pub end_label: Option<String>,
    pub category_donut: Vec<CategoryDurationSlice>,
    pub top_entities: Vec<TimelineBlockEntityItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TimelineDayViewModel {
    pub logical_date: String,
    pub date_subtitle: String,
    pub time_zone: String,
    pub day_cutoff_hour: u8,
    pub start_at: i64,
    pub end_at: i64,
    pub as_of_ms: i64,
    pub is_today: bool,
    pub active_sec: u32,
    pub windows_sec: u32,
    pub android_sec: u32,
    pub pause_state: PauseState,
    pub categories: Vec<CategoryDef>,
    pub blocks: Vec<TimelineBlock>,
    pub summary: TimelineDaySummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WeekTimelineDayColumn {
    pub logical_date: String,
    pub day_short: String,
    pub day_number: u32,
    pub is_today: bool,
    pub start_at: i64,
    pub end_at: i64,
    pub active_sec: u32,
    pub blocks: Vec<TimelineBlock>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WeekTimelineViewModel {
    pub week_range_label: String,
    pub week_start_date: String,
    pub week_end_date: String,
    pub time_zone: String,
    pub day_cutoff_hour: u8,
    pub as_of_ms: i64,
    pub week_total_sec: u32,
    pub categories: Vec<CategoryDef>,
    pub days: Vec<WeekTimelineDayColumn>,
}

// ---------- Ranked / Apps / Web History ----------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RankedEntitySummary {
    pub rank: usize,
    pub key: String,
    pub display_name: String,
    pub entity_type: String,
    #[serde(default)]
    pub is_browser: bool,
    #[serde(default)]
    pub browser_family: Option<String>,
    #[serde(default)]
    pub grouped_site_count: u32,
    #[serde(default)]
    pub grouped_top_sites: Vec<String>,
    pub category: String,
    pub category_id: String,
    pub category_name: String,
    pub category_color: String,
    pub brand_color: String,
    pub duration_sec: u32,
    pub share_pct: f32,
    pub visits: u32,
    pub devices: Vec<String>,
    pub sparkline_14d: Vec<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppsSitesViewModel {
    pub period_label: String,
    pub total_items: usize,
    pub total_sec: u32,
    pub productivity_sec: u32,
    pub social_sec: u32,
    pub entertainment_sec: u32,
    pub other_sec: u32,
    pub category_totals: Vec<CategoryDurationSlice>,
    pub items: Vec<RankedEntitySummary>,
    #[serde(default)]
    pub app_grouped_items: Vec<RankedEntitySummary>,
    #[serde(default)]
    pub app_grouped_total_items: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SitePageUsage {
    pub title: String,
    pub url: Option<String>,
    pub duration_sec: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SiteUsageGroup {
    /// ドメイン名。None は「未識別・ブラウザ内部」（常にリスト末尾固定）
    pub domain: Option<String>,
    pub display_name: String,
    pub brand_color: String,
    pub category_id: String,
    pub category_name: String,
    pub category_color: String,
    pub duration_sec: u32,
    pub share_pct: f32,
    pub pages: Vec<SitePageUsage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebVisitItemView {
    pub record_id: String,
    pub logical_date: String,
    pub visited_at: i64,
    pub time_label: String,
    pub url: String,
    pub domain: String,
    pub title: Option<String>,
    pub origin_kind: u8,
    pub active_sec: u32,
    pub brand_color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryPage {
    pub record_id: String,
    pub visited_at: i64,
    pub time_label: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistorySearchItemView {
    pub record_id: String,
    pub item_kind: String, // "web" | "app"
    pub logical_date: String,
    pub sort_ts: i64,
    pub start_at: i64,
    pub end_at: i64,
    pub time_label: String,
    pub title: String,
    pub subtitle: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pages: Vec<HistoryPage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_name: Option<String>,
    pub origin_kind: u8,
    pub active_sec: u32,
    /// Time between uses in a grouped app row. Web timestamps mark visits, not usage bounds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gap_sec: Option<u32>,
    pub brand_color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnifiedHistorySearchResponse {
    pub items: Vec<HistorySearchItemView>,
    pub r2_partitions_scanned: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntityDetailViewModel {
    pub key: String,
    #[serde(default)]
    pub custom_name: Option<String>,
    pub display_name: String,
    pub entity_type: String,
    #[serde(default)]
    pub is_browser: bool,
    #[serde(default)]
    pub browser_family: Option<String>,
    pub category: String,
    pub category_id: String,
    pub category_name: String,
    pub category_color: String,
    pub brand_color: String,
    pub today_sec: u32,
    pub week_sec: u32,
    pub all_time_sec: u32,
    pub visits_total: u32,
    pub last_30d_sec: Vec<u32>,
    pub active_days_30d: u32,
    pub avg_daily_30d_sec: u32,
    #[serde(default)]
    pub breakdown_period: String,
    #[serde(default)]
    pub breakdown_total_sec: u32,
    #[serde(default)]
    pub site_groups: Vec<SiteUsageGroup>,
    #[serde(default)]
    pub page_usages: Vec<SitePageUsage>,
    #[serde(default)]
    pub window_titles: Vec<SitePageUsage>,
    pub recent_pages: Vec<WebVisitItemView>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SourceHealthSummary {
    pub source_id: String,
    pub device_name: String,
    pub os: String,
    pub source_type: String,
    pub status: String,
    pub last_covered_at: Option<i64>,
    pub pending_count: usize,
    pub quarantine_count: usize,
    pub local_db_bytes: u64,
    pub message: Option<String>,
}

/// Crash-safe active session checkpoint stored in SQLite `active_states` (1 row per active slot).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActiveSessionCheckpoint {
    pub state_slot: String,
    pub source_id: String,
    pub os: String,
    pub kind: String, // "app_session" | "device_state"
    pub key: String,  // app_key or "state_kind:state"
    pub display_name: Option<String>,
    pub browser_family: Option<String>,
    pub window_title: Option<String>,
    pub start_at: i64,
    pub last_checkpoint_at: i64,
    pub quality: u8,
    pub is_continued: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteCategoryDelta {
    pub category_id: String,
    pub enc_meta: String,
    #[serde(default)]
    pub is_deleted: i32,
    pub updated_at: i64,
    #[serde(default)]
    pub meta_seq: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RemoteAppMetaDelta {
    pub app_tag: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enc_name_meta: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_updated_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enc_icon_meta: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_updated_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enc_user_meta: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enc_ingest_meta: Option<String>,
    #[serde(default)]
    pub name_priority: i32,
    #[serde(default)]
    pub category_source: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_tag: Option<String>,
    pub updated_at: i64,
    #[serde(default)]
    pub meta_seq: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteDomainMetaDelta {
    pub domain_tag: String,
    pub enc_user_meta: String,
    #[serde(default)]
    pub category_source: u8,
    pub updated_at: i64,
    #[serde(default)]
    pub meta_seq: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteHealthAlert {
    pub alert_key: String,
    pub source_id: String,
    #[serde(default)]
    pub source_name: String,
    pub severity: String,
    pub first_fired_at: i64,
    pub last_notified_at: i64,
}
