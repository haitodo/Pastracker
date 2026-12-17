//! Sans-I/O Cloudflare Free Tier Usage Monitor (Official GraphQL Analytics API + Billable Usage API).
//!
//! Queries `POST https://api.cloudflare.com/client/v4/graphql` directly from the client device
//! using a read-only `Account Analytics: Read` API Token stored in OS secure storage (Windows DPAPI /
//! Android Keystore), consuming **zero** D1 rows, **zero** R2 Class A/B ops, and **zero** Worker invocations.

mod overview;
pub use overview::QuotaOverview;

use std::collections::{BTreeMap, HashMap};

use chrono::{Datelike, Duration, NaiveDate, TimeZone, Utc};
use serde::{Deserialize, Serialize};

use crate::db::LocalStore;

pub const CF_GRAPHQL_ENDPOINT: &str = "https://api.cloudflare.com/client/v4/graphql";

// Official Cloudflare Free Tier Limits (decimal bytes matching Cloudflare billing)
pub const D1_FREE_DAILY_ROWS_READ: u64 = 5_000_000;
pub const D1_FREE_DAILY_ROWS_WRITTEN: u64 = 100_000;
pub const D1_FREE_DB_STORAGE_BYTES: u64 = 500_000_000; // 500 MB per DB
pub const D1_FREE_ACCOUNT_STORAGE_BYTES: u64 = 5_000_000_000; // 5 GB across account
pub const R2_FREE_STORAGE_BYTES: u64 = 10_000_000_000; // 10 GB-month
pub const R2_FREE_MONTHLY_CLASS_A: u64 = 1_000_000;
pub const R2_FREE_MONTHLY_CLASS_B: u64 = 10_000_000;
pub const WORKERS_FREE_DAILY_REQUESTS: u64 = 100_000;
pub const WORKERS_FREE_CPU_LIMIT_MS: f64 = 10.0;

// Refresh TTLs (never polled by resident daemon; only checked on Settings open or piggybacked on sync)
pub const CF_USAGE_UI_CACHE_TTL_MS: i64 = 5 * 60_000; // 5 minutes when opening Settings
pub const CF_USAGE_BG_SYNC_TTL_MS: i64 = 15 * 60_000; // 15 minutes when piggybacked onto cloud sync
pub const CF_BILLABLE_CACHE_TTL_MS: i64 = 24 * 3_600_000; // 24 hours for Billable Usage API

// Alert thresholds (%)
pub const QUOTA_NOTICE_PCT: f64 = 70.0;
pub const QUOTA_WARNING_PCT: f64 = 85.0;
pub const QUOTA_CRITICAL_PCT: f64 = 95.0;

// SQLite sync_state keys
pub const KV_CF_ACCOUNT_ID: &str = "cf_account_id";
pub const KV_CF_D1_DATABASE_ID: &str = "cf_d1_database_id";
pub const KV_CF_R2_BUCKET_NAME: &str = "cf_r2_bucket_name";
pub const KV_CF_WORKER_SCRIPT_NAME: &str = "cf_worker_script_name";
pub const KV_CF_BILLABLE_ENABLED: &str = "cf_billable_enabled";
pub const KV_CF_USAGE_SNAPSHOT_JSON: &str = "cf_usage_snapshot_json";
pub const KV_CF_USAGE_FETCHED_AT: &str = "cf_usage_fetched_at";
pub const KV_CF_BILLABLE_SNAPSHOT_JSON: &str = "cf_billable_snapshot_json";
pub const KV_CF_BILLABLE_FETCHED_AT: &str = "cf_billable_fetched_at";
pub const KV_CLOUD_STORAGE_SUMMARY_JSON: &str = "cloud_storage_summary_json";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CloudflareMonitorConfig {
    pub account_id: String,
    pub has_api_token: bool,
    #[serde(default)]
    pub d1_database_id: Option<String>,
    #[serde(default)]
    pub r2_bucket_name: Option<String>,
    #[serde(default)]
    pub worker_script_name: Option<String>,
    #[serde(default)]
    pub billable_enabled: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CloudStorageHotCounts {
    #[serde(default)]
    pub app_session: u64,
    #[serde(default)]
    pub web_session: u64,
    #[serde(default)]
    pub web_visit: u64,
    #[serde(default)]
    pub device_state: u64,
    #[serde(default)]
    pub collection_gap: u64,
}

/// Zero-scan storage ledger returned by Worker `GET /v1/sync/pull?include_storage=1`
/// or `GET /v1/admin/archive/status`. Serves as both supplement and zero-token fallback.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct CloudStorageSummary {
    pub measured_at: Option<i64>,
    pub d1_limit_at: Option<i64>,
    pub d1_daily_growth_bytes: u64,
    pub write_budget_used: Option<u64>,
    pub write_retry_at: Option<i64>,
    pub archive_last_success: Option<i64>,
    pub archive_last_failure: Option<i64>,
    pub archive_last_failure_reason: Option<String>,
    pub archive_error: Option<String>,
    pub archive_checked_at: Option<i64>,
    pub archive_pending_days: Option<u64>,
    pub analytics_at: Option<i64>,
    pub analytics_failed: bool,
    pub batch_records: Option<usize>,
    pub cpu_profile: Option<CpuProfile>,
    pub archive_cursor: Option<String>,
    pub r2_guarded_bytes: u64,
    pub r2_guarded_puts: u64,
    pub r2_put_cap: u64,
    #[serde(default)]
    pub r2_enabled: bool,
    #[serde(default)]
    pub hot_retention_days: u32,
    #[serde(default)]
    pub d1_size_bytes: u64,
    #[serde(default)]
    pub d1_hot_counts: CloudStorageHotCounts,
    #[serde(default)]
    pub r2_active_manifests: u64,
    #[serde(default)]
    pub r2_total_records: u64,
    #[serde(default)]
    pub r2_compressed_bytes: u64,
    #[serde(default)]
    pub r2_oldest_ym: Option<String>,
    #[serde(default)]
    pub r2_newest_ym: Option<String>,
    #[serde(default)]
    pub r2_oldest_day: Option<String>,
    #[serde(default)]
    pub r2_newest_day: Option<String>,
    #[serde(default)]
    pub r2_hard_cap_bytes: u64,
    #[serde(default)]
    pub r2_cap_reached: bool,
    #[serde(default)]
    pub r2_cap_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudflareQuotaMetric {
    pub id: String,
    pub service: String,
    pub label: String,
    pub unit: String,        // "rows" | "bytes" | "ops" | "requests"
    pub reset_cycle: String, // "daily_utc" | "monthly_utc" | "none"
    pub account_used: u64,
    pub pastracker_used: u64,
    pub free_limit: u64,
    pub usage_pct: f64,
    pub pastracker_pct: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projected_end_used: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projected_end_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_hours_to_limit: Option<f64>,
    pub overage_policy: String, // "hard_stop" | "payg_guarded"
    pub estimated_overage_usd: f64,
    pub status: String, // "ok" | "notice" | "warning" | "critical"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CpuWindow {
    pub requests: u64,
    pub p50_ms: f64,
    pub p95_ms: f64,
    pub p99_ms: f64,
    pub exceeded: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CpuProfile {
    pub http: Option<CpuWindow>,
    pub cron: Option<CpuWindow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CfWorkersCpuMetric {
    pub script_name: Option<String>,
    pub cpu_p50_ms: f64,
    pub cpu_p99_ms: f64,
    #[serde(default)]
    pub cpu_p95_ms: Option<f64>,
    #[serde(default)]
    pub profile: Option<CpuProfile>,
    pub cpu_limit_ms: f64,
    pub errors_today: u64,
    pub subrequests_today: u64,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CfDailyUsagePoint {
    pub date: String,
    pub d1_rows_read: u64,
    pub d1_rows_written: u64,
    pub pastracker_rows_read: u64,
    pub pastracker_rows_written: u64,
    pub d1_storage_bytes: u64,
    pub r2_storage_bytes: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CfBillableSummary {
    pub fetched_at: i64,
    pub current_period_usd: f64,
    pub item_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub period_start: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub period_end: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CfQuotaAlert {
    pub level: String, // "notice" | "warning" | "critical"
    pub metric_id: String,
    pub title: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudflareUsageReport {
    #[serde(default)]
    pub overview: QuotaOverview,
    #[serde(default)]
    recent_writes_per_hour: Option<f64>,
    pub source: String, // "graphql" | "worker_ledger_only" | "unconfigured"
    pub configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id_masked: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetched_at: Option<i64>,
    pub is_cached: bool,
    pub overall_status: String,
    pub next_daily_reset_at: i64,
    pub next_monthly_reset_at: i64,
    pub metrics: Vec<CloudflareQuotaMetric>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workers_cpu: Option<CfWorkersCpuMetric>,
    pub daily_history_30d: Vec<CfDailyUsagePoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub billable: Option<CfBillableSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud_storage: Option<CloudStorageSummary>,
    pub alerts: Vec<CfQuotaAlert>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum R2OperationClass {
    ClassA,
    ClassB,
    Free,
}

/// Official Cloudflare R2 operation class mapping (`r2OperationsAdaptiveGroups.dimensions.actionType`).
/// Note: `UsageSummary` is explicitly Class B per Cloudflare R2 pricing docs; `Delete*`/`Abort*` are free.
pub fn classify_r2_action_type(action_type: &str) -> R2OperationClass {
    let trimmed = action_type.trim();
    match trimmed {
        "DeleteObject" | "DeleteObjects" | "DeleteBucket" | "AbortMultipartUpload"
        | "DeleteBucketEncryption" | "DeleteBucketCors" | "DeleteBucketLifecycle" => {
            R2OperationClass::Free
        }
        "GetObject"
        | "HeadObject"
        | "HeadBucket"
        | "UsageSummary"
        | "GetBucketEncryption"
        | "GetBucketCors"
        | "GetBucketLocation"
        | "GetBucketLifecycleConfiguration" => R2OperationClass::ClassB,
        "PutObject"
        | "CopyObject"
        | "ListObjects"
        | "ListObjectsV2"
        | "ListBuckets"
        | "PutBucket"
        | "CreateMultipartUpload"
        | "UploadPart"
        | "UploadPartCopy"
        | "CompleteMultipartUpload"
        | "ListMultipartUploads"
        | "ListParts"
        | "LifecycleStorageTierTransition"
        | "PutBucketEncryption"
        | "PutBucketCors"
        | "PutBucketLifecycleConfiguration" => R2OperationClass::ClassA,
        other => {
            let lower = other.to_ascii_lowercase();
            if lower.starts_with("delete") || lower.starts_with("abort") {
                R2OperationClass::Free
            } else if lower.starts_with("get") || lower.starts_with("head") {
                R2OperationClass::ClassB
            } else {
                R2OperationClass::ClassA
            }
        }
    }
}

pub fn quota_status_for_pct(pct: f64) -> &'static str {
    if pct >= QUOTA_CRITICAL_PCT {
        "critical"
    } else if pct >= QUOTA_WARNING_PCT {
        "warning"
    } else if pct >= QUOTA_NOTICE_PCT {
        "notice"
    } else {
        "ok"
    }
}

fn status_severity_rank(status: &str) -> u8 {
    match status {
        "critical" => 3,
        "warning" => 2,
        "notice" => 1,
        _ => 0,
    }
}

pub fn mask_account_id(account_id: &str) -> Option<String> {
    let clean = account_id.trim();
    if clean.is_empty() {
        return None;
    }
    if clean.len() <= 8 {
        return Some(clean.to_string());
    }
    Some(format!("{}…{}", &clean[..4], &clean[clean.len() - 4..]))
}

pub fn validate_account_id(raw: &str) -> Result<String, String> {
    let clean = raw.trim().to_ascii_lowercase();
    if clean.len() != 32 || !clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(
            "Cloudflare Account ID は 32 文字の 16 進数文字列で指定してください。".to_string(),
        );
    }
    Ok(clean)
}

pub fn compute_utc_reset_bounds(now_ms: i64) -> (i64, i64, i64, i64, u32) {
    let dt = Utc
        .timestamp_millis_opt(now_ms)
        .single()
        .unwrap_or_else(Utc::now);
    let today = dt.date_naive();
    let day_start = Utc
        .from_utc_datetime(&today.and_hms_opt(0, 0, 0).unwrap())
        .timestamp_millis();
    let next_day_start = day_start + 86_400_000;

    let month_first = NaiveDate::from_ymd_opt(today.year(), today.month(), 1).unwrap();
    let next_month_first = if today.month() == 12 {
        NaiveDate::from_ymd_opt(today.year() + 1, 1, 1).unwrap()
    } else {
        NaiveDate::from_ymd_opt(today.year(), today.month() + 1, 1).unwrap()
    };
    let month_start = Utc
        .from_utc_datetime(&month_first.and_hms_opt(0, 0, 0).unwrap())
        .timestamp_millis();
    let next_month_start = Utc
        .from_utc_datetime(&next_month_first.and_hms_opt(0, 0, 0).unwrap())
        .timestamp_millis();
    let days_in_month = ((next_month_start - month_start) / 86_400_000).max(28) as u32;

    (
        day_start,
        next_day_start,
        month_start,
        next_month_start,
        days_in_month,
    )
}

const GRAPHQL_QUERY: &str = r#"query PastrackerFreeTierUsage(
  $accountTag: string!,
  $todayDate: Date!,
  $historyStartDate: Date!,
  $monthStartDate: Date!,
  $todayStartDt: Time!,
  $sinceDt: Time!,
  $monthStartDt: Time!,
  $nowDt: Time!
) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      d1Today: d1AnalyticsAdaptiveGroups(
        limit: 1000,
        filter: { date_geq: $todayDate, date_leq: $todayDate }
      ) {
        dimensions { date databaseId }
        sum { rowsRead rowsWritten }
      }
      d1Daily: d1AnalyticsAdaptiveGroups(
        limit: 1000,
        filter: { date_geq: $historyStartDate, date_leq: $todayDate }
      ) {
        dimensions { date databaseId }
        sum { rowsRead rowsWritten readQueries writeQueries }
      }
      d1Storage: d1StorageAdaptiveGroups(
        limit: 500,
        filter: { date_geq: $historyStartDate, date_leq: $todayDate }
      ) {
        dimensions { date databaseId }
        max { databaseSizeBytes }
      }
      r2OpsMonth: r2OperationsAdaptiveGroups(
        limit: 2000,
        filter: { datetime_geq: $monthStartDt, datetime_leq: $nowDt }
      ) {
        dimensions { actionType bucketName }
        sum { requests }
      }
      r2StorageMonth: r2StorageAdaptiveGroups(
        limit: 1000,
        filter: { date_geq: $monthStartDate, date_leq: $todayDate }
      ) {
        dimensions { date bucketName }
        max { payloadSize metadataSize objectCount }
      }
      cpuWindow: workersInvocationsAdaptive(limit: 500, filter: { datetime_geq: $sinceDt, datetime_leq: $nowDt }) {
        dimensions { scriptName eventType }
        sum { requests }
        quantiles { cpuTimeP50 cpuTimeP95 cpuTimeP99 }
      }
      cpuStatus: workersInvocationsAdaptive(limit: 500, filter: { datetime_geq: $sinceDt, datetime_leq: $nowDt }) {
        dimensions { scriptName eventType status }
        sum { requests }
      }
      workersToday: workersInvocationsAdaptive(
        limit: 200,
        filter: { datetime_geq: $todayStartDt, datetime_leq: $nowDt }
      ) {
        dimensions { scriptName }
        sum { requests errors subrequests }
      }
    }
  }
}"#;

/// Build JSON POST body for `POST https://api.cloudflare.com/client/v4/graphql`.
pub fn build_graphql_usage_request_body(account_id: &str, now_ms: i64) -> Result<String, String> {
    let clean_acct = validate_account_id(account_id)?;
    let dt = Utc
        .timestamp_millis_opt(now_ms)
        .single()
        .unwrap_or_else(Utc::now);
    let today = dt.date_naive();
    let history_start = today - Duration::days(29);
    let month_first = NaiveDate::from_ymd_opt(today.year(), today.month(), 1).unwrap();

    let today_str = today.format("%Y-%m-%d").to_string();
    let history_start_str = history_start.format("%Y-%m-%d").to_string();
    let month_start_str = month_first.format("%Y-%m-%d").to_string();
    let today_start_dt = format!("{today_str}T00:00:00Z");
    let month_start_dt = format!("{month_start_str}T00:00:00Z");
    let now_dt = dt.format("%Y-%m-%dT%H:%M:%SZ").to_string();

    serde_json::to_string(&serde_json::json!({
        "query": GRAPHQL_QUERY,
        "variables": {
            "accountTag": clean_acct,
            "todayDate": today_str,
            "historyStartDate": history_start_str,
            "monthStartDate": month_start_str,
            "todayStartDt": today_start_dt,
            "sinceDt": (dt - Duration::days(1)).format("%Y-%m-%dT%H:%M:%SZ").to_string(),
            "monthStartDt": month_start_dt,
            "nowDt": now_dt,
        }
    }))
    .map_err(|e| format!("serialize graphql query: {e}"))
}

pub fn build_billable_usage_url(account_id: &str) -> Result<String, String> {
    let clean_acct = validate_account_id(account_id)?;
    Ok(format!(
        "https://api.cloudflare.com/client/v4/accounts/{clean_acct}/billable-usage"
    ))
}

/// Tolerant parser for Cloudflare's Billable Usage API (`GET /accounts/{id}/billable-usage`, Alpha).
pub fn parse_billable_usage_response(resp_json: &str, now_ms: i64) -> Result<CfBillableSummary, String> {
    let val: serde_json::Value =
        serde_json::from_str(resp_json).map_err(|e| format!("Billable Usage JSON parse: {e}"))?;
    if val.get("success").and_then(|v| v.as_bool()) == Some(false) {
        let err_msg = val
            .get("errors")
            .and_then(|e| e.as_array())
            .and_then(|arr| arr.first())
            .and_then(|first| first.get("message"))
            .and_then(|m| m.as_str())
            .unwrap_or("Billing Read 権限がないか API が未有効です");
        return Err(err_msg.to_string());
    }

    let result = val.get("result").unwrap_or(&serde_json::Value::Null);
    let mut total_usd = 0.0f64;
    let mut item_count = 0usize;
    let mut period_start: Option<String> = None;
    let mut period_end: Option<String> = None;

    let mut accumulate_obj = |obj: &serde_json::Map<String, serde_json::Value>| {
        for key in ["amount", "cost", "billable_amount", "total_cost", "usd", "price"] {
            if let Some(n) = obj.get(key).and_then(|v| v.as_f64()) {
                total_usd += n;
                break;
            }
        }
        if period_start.is_none() {
            period_start = obj
                .get("period_start")
                .or_else(|| obj.get("start_date"))
                .or_else(|| obj.get("from"))
                .and_then(|v| v.as_str())
                .map(str::to_string);
        }
        if period_end.is_none() {
            period_end = obj
                .get("period_end")
                .or_else(|| obj.get("end_date"))
                .or_else(|| obj.get("to"))
                .and_then(|v| v.as_str())
                .map(str::to_string);
        }
    };

    if let Some(arr) = result.as_array() {
        item_count = arr.len();
        for item in arr {
            if let Some(obj) = item.as_object() {
                accumulate_obj(obj);
            }
        }
    } else if let Some(obj) = result.as_object() {
        if let Some(items) = obj
            .get("items")
            .or_else(|| obj.get("usage"))
            .and_then(|v| v.as_array())
        {
            item_count = items.len();
            for item in items {
                if let Some(io) = item.as_object() {
                    accumulate_obj(io);
                }
            }
        } else {
            item_count = 1;
        }
        accumulate_obj(obj);
    }

    Ok(CfBillableSummary {
        fetched_at: now_ms,
        current_period_usd: (total_usd * 1000.0).round() / 1000.0,
        item_count,
        period_start,
        period_end,
    })
}

fn null_as_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + serde::Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

fn opt_u64_lenient<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(match val {
        Some(serde_json::Value::Number(n)) => n
            .as_u64()
            .or_else(|| n.as_i64().map(|v| v.max(0) as u64))
            .or_else(|| n.as_f64().map(|v| v.max(0.0).round() as u64)),
        Some(serde_json::Value::String(s)) => s.trim().parse::<u64>().ok(),
        _ => None,
    })
}

#[derive(Deserialize, Default)]
struct GqlEnvelope {
    #[serde(default)]
    data: Option<GqlData>,
    #[serde(default, deserialize_with = "null_as_default")]
    errors: Vec<GqlError>,
}

#[derive(Deserialize, Default)]
struct GqlError {
    #[serde(default, deserialize_with = "null_as_default")]
    message: String,
}

#[derive(Deserialize, Default)]
struct GqlData {
    #[serde(default)]
    viewer: Option<GqlViewer>,
}

#[derive(Deserialize, Default)]
struct GqlViewer {
    #[serde(default, deserialize_with = "null_as_default")]
    accounts: Vec<GqlAccount>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GqlAccount {
    #[serde(default)]
    d1_today: Option<Vec<GqlD1DailyRow>>,
    #[serde(default)]
    d1_daily: Option<Vec<GqlD1DailyRow>>,
    #[serde(default, deserialize_with = "null_as_default")]
    d1_storage: Vec<GqlD1StorageRow>,
    #[serde(default, deserialize_with = "null_as_default")]
    r2_ops_month: Vec<GqlR2OpsRow>,
    #[serde(default, deserialize_with = "null_as_default")]
    r2_storage_month: Vec<GqlR2StorageRow>,
    #[serde(default, deserialize_with = "null_as_default")]
    workers_today: Vec<GqlWorkersRow>,
    #[serde(default, deserialize_with = "null_as_default")]
    cpu_window: Vec<GqlWorkersRow>,
    #[serde(default, deserialize_with = "null_as_default")]
    cpu_status: Vec<GqlWorkersRow>,
}

#[derive(Deserialize, Default)]
struct GqlD1DailyRow {
    #[serde(default, deserialize_with = "null_as_default")]
    dimensions: GqlD1Dims,
    #[serde(default, deserialize_with = "null_as_default")]
    sum: GqlD1Sum,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GqlD1Dims {
    #[serde(default, deserialize_with = "null_as_default")]
    date: String,
    #[serde(default, deserialize_with = "null_as_default")]
    database_id: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GqlD1Sum {
    #[serde(default, deserialize_with = "opt_u64_lenient")]
    rows_read: Option<u64>,
    #[serde(default, deserialize_with = "opt_u64_lenient")]
    rows_written: Option<u64>,
}

#[derive(Deserialize, Default)]
struct GqlD1StorageRow {
    #[serde(default, deserialize_with = "null_as_default")]
    dimensions: GqlD1Dims,
    #[serde(default, deserialize_with = "null_as_default")]
    max: GqlD1StorageMax,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GqlD1StorageMax {
    #[serde(default, deserialize_with = "opt_u64_lenient")]
    database_size_bytes: Option<u64>,
}

#[derive(Deserialize, Default)]
struct GqlR2OpsRow {
    #[serde(default, deserialize_with = "null_as_default")]
    dimensions: GqlR2OpsDims,
    #[serde(default, deserialize_with = "null_as_default")]
    sum: GqlR2OpsSum,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GqlR2OpsDims {
    #[serde(default, deserialize_with = "null_as_default")]
    action_type: String,
    #[serde(default, deserialize_with = "null_as_default")]
    bucket_name: String,
}

#[derive(Deserialize, Default)]
struct GqlR2OpsSum {
    #[serde(default, deserialize_with = "opt_u64_lenient")]
    requests: Option<u64>,
}

#[derive(Deserialize, Default)]
struct GqlR2StorageRow {
    #[serde(default, deserialize_with = "null_as_default")]
    dimensions: GqlR2StorageDims,
    #[serde(default, deserialize_with = "null_as_default")]
    max: GqlR2StorageMax,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GqlR2StorageDims {
    #[serde(default, deserialize_with = "null_as_default")]
    date: String,
    #[serde(default, deserialize_with = "null_as_default")]
    bucket_name: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GqlR2StorageMax {
    #[serde(default, deserialize_with = "opt_u64_lenient")]
    payload_size: Option<u64>,
    #[serde(default, deserialize_with = "opt_u64_lenient")]
    metadata_size: Option<u64>,
}

#[derive(Deserialize, Default)]
struct GqlWorkersRow {
    #[serde(default, deserialize_with = "null_as_default")]
    dimensions: GqlWorkersDims,
    #[serde(default, deserialize_with = "null_as_default")]
    sum: GqlWorkersSum,
    #[serde(default, deserialize_with = "null_as_default")]
    quantiles: GqlWorkersQuantiles,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GqlWorkersDims {
    #[serde(default)]
    event_type: String,
    #[serde(default)]
    status: String,
    #[serde(default, deserialize_with = "null_as_default")]
    script_name: String,
}

#[derive(Deserialize, Default)]
struct GqlWorkersSum {
    #[serde(default, deserialize_with = "opt_u64_lenient")]
    requests: Option<u64>,
    #[serde(default, deserialize_with = "opt_u64_lenient")]
    errors: Option<u64>,
    #[serde(default, deserialize_with = "opt_u64_lenient")]
    subrequests: Option<u64>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GqlWorkersQuantiles {
    /// Note: Cloudflare GraphQL returns `cpuTimeP50` / `cpuTimeP99` in **microseconds (µs)**!
    #[serde(default)]
    cpu_time_p50: Option<f64>,
    #[serde(default)]
    cpu_time_p95: Option<f64>,
    #[serde(default)]
    cpu_time_p99: Option<f64>,
}

fn project_pace(
    used: u64,
    limit: u64,
    elapsed_ms: i64,
    total_period_ms: i64,
    min_elapsed_clamp_ms: i64,
) -> (Option<u64>, Option<f64>, Option<f64>) {
    if total_period_ms <= 0 || limit == 0 {
        return (None, None, None);
    }
    let eff_elapsed = elapsed_ms.clamp(min_elapsed_clamp_ms, total_period_ms) as f64;
    let projected = ((used as f64) * (total_period_ms as f64 / eff_elapsed)).round() as u64;
    let projected_pct = (projected as f64 / limit as f64) * 100.0;
    let hours_to_limit = if used == 0 {
        None
    } else if used >= limit {
        Some(0.0)
    } else {
        let rate_per_hour = (used as f64) / (eff_elapsed / 3_600_000.0);
        if rate_per_hour > 0.0 {
            let h = (limit.saturating_sub(used) as f64) / rate_per_hour;
            if h <= 24.0 * 60.0 {
                Some((h * 10.0).round() / 10.0)
            } else {
                None
            }
        } else {
            None
        }
    };
    (
        Some(projected),
        Some((projected_pct * 10.0).round() / 10.0),
        hours_to_limit,
    )
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

/// Parse Cloudflare GraphQL Analytics JSON response into a full `CloudflareUsageReport`.
pub fn parse_graphql_usage_response(
    resp_json: &str,
    config: &CloudflareMonitorConfig,
    now_ms: i64,
    billable: Option<CfBillableSummary>,
    cloud_storage: Option<CloudStorageSummary>,
) -> Result<CloudflareUsageReport, String> {
    let env: GqlEnvelope =
        serde_json::from_str(resp_json).map_err(|e| format!("GraphQL JSON parse error: {e}"))?;

    let mut warnings: Vec<String> = env
        .errors
        .iter()
        .filter(|e| !e.message.trim().is_empty())
        .map(|e| e.message.trim().to_string())
        .collect();

    let Some(acct) = env
        .data
        .and_then(|d| d.viewer)
        .and_then(|mut v| if v.accounts.is_empty() { None } else { Some(v.accounts.swap_remove(0)) })
    else {
        let msg = if warnings.is_empty() {
            "Cloudflare GraphQL API からアカウント統計を取得できませんでした（Account ID と Account Analytics Read 権限を確認してください）".to_string()
        } else {
            format!("Cloudflare GraphQL API エラー: {}", warnings.join(" / "))
        };
        return Err(msg);
    };

    let (day_start_ms, next_day_reset_ms, month_start_ms, next_month_reset_ms, days_in_month) =
        compute_utc_reset_bounds(now_ms);
    let dt = Utc
        .timestamp_millis_opt(now_ms)
        .single()
        .unwrap_or_else(Utc::now);
    let today_str = dt.date_naive().format("%Y-%m-%d").to_string();

    let target_db_id = config
        .d1_database_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    let target_bucket = config
        .r2_bucket_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("pastracker-archive");
    let target_script = config
        .worker_script_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("pastracker-api");

    // 1. Aggregate 30-day D1 reads/writes & today's totals
    let mut daily_map: BTreeMap<String, CfDailyUsagePoint> = BTreeMap::new();
    for offset in (0..30).rev() {
        let d = (dt.date_naive() - Duration::days(offset))
            .format("%Y-%m-%d")
            .to_string();
        daily_map.insert(
            d.clone(),
            CfDailyUsagePoint {
                date: d,
                d1_rows_read: 0,
                d1_rows_written: 0,
                pastracker_rows_read: 0,
                pastracker_rows_written: 0,
                d1_storage_bytes: 0,
                r2_storage_bytes: 0,
            },
        );
    }

    let mut d1_today_acct_read = 0u64;
    let mut d1_today_acct_write = 0u64;
    let mut d1_today_pst_read = 0u64;
    let mut d1_today_pst_write = 0u64;

    // Adaptive sampling over 30 days can substantially undercount today's
    // writes. Replace today's history rows with the dedicated UTC-day sample.
    let today_rows = acct.d1_today.as_deref().filter(|rows| {
        !rows.is_empty() && rows.len() < 1000 && rows.iter().all(|r| {
            r.dimensions.date == today_str
                && r.sum.rows_read.is_some()
                && r.sum.rows_written.is_some()
        })
    });
    let history_rows = acct.d1_daily.iter().flatten().filter(|r| {
        today_rows.is_none() || r.dimensions.date != today_str
    });
    for r in history_rows.chain(today_rows.unwrap_or_default()) {
        let rr = r.sum.rows_read.unwrap_or(0);
        let rw = r.sum.rows_written.unwrap_or(0);
        let db_matches = match target_db_id.as_deref() {
            Some(tid) => r.dimensions.database_id.trim().eq_ignore_ascii_case(tid),
            None => true,
        };
        if let Some(pt) = daily_map.get_mut(&r.dimensions.date) {
            pt.d1_rows_read = pt.d1_rows_read.saturating_add(rr);
            pt.d1_rows_written = pt.d1_rows_written.saturating_add(rw);
            if db_matches {
                pt.pastracker_rows_read = pt.pastracker_rows_read.saturating_add(rr);
                pt.pastracker_rows_written = pt.pastracker_rows_written.saturating_add(rw);
            }
        }
        if r.dimensions.date == today_str {
            d1_today_acct_read = d1_today_acct_read.saturating_add(rr);
            d1_today_acct_write = d1_today_acct_write.saturating_add(rw);
            if db_matches {
                d1_today_pst_read = d1_today_pst_read.saturating_add(rr);
                d1_today_pst_write = d1_today_pst_write.saturating_add(rw);
            }
        }
    }

    // 2. D1 storage bytes (latest observed per databaseId)
    let mut latest_d1_by_db: HashMap<String, (String, u64)> = HashMap::new();
    let mut d1_daily_by_date_db: HashMap<(String, String), u64> = HashMap::new();
    for r in &acct.d1_storage {
        let sz = r.max.database_size_bytes.unwrap_or(0);
        let db_id = r.dimensions.database_id.trim().to_ascii_lowercase();
        let entry = d1_daily_by_date_db
            .entry((r.dimensions.date.clone(), db_id.clone()))
            .or_insert(0);
        *entry = (*entry).max(sz);

        let cur = latest_d1_by_db.get(&db_id);
        if cur.is_none() || r.dimensions.date >= cur.unwrap().0 {
            latest_d1_by_db.insert(db_id, (r.dimensions.date.clone(), sz));
        }
    }
    for ((date, _db), sz) in &d1_daily_by_date_db {
        if let Some(pt) = daily_map.get_mut(date) {
            pt.d1_storage_bytes = pt.d1_storage_bytes.saturating_add(*sz);
        }
    }

    let mut acct_d1_storage_bytes: u64 = latest_d1_by_db.values().map(|(_, sz)| *sz).sum();
    let mut pst_d1_storage_bytes: u64 = match target_db_id.as_deref() {
        Some(tid) => latest_d1_by_db.get(tid).map(|(_, sz)| *sz).unwrap_or(0),
        None if latest_d1_by_db.len() == 1 => latest_d1_by_db.values().next().unwrap().1,
        None => 0,
    };
    if let Some(ref cs) = cloud_storage {
        if pst_d1_storage_bytes == 0 && cs.d1_size_bytes > 0 {
            pst_d1_storage_bytes = cs.d1_size_bytes;
        }
        acct_d1_storage_bytes = acct_d1_storage_bytes.max(pst_d1_storage_bytes);
    }

    // 3. R2 Class A & Class B monthly operations
    let mut r2_acct_class_a = 0u64;
    let mut r2_acct_class_b = 0u64;
    let mut r2_pst_class_a = 0u64;
    let mut r2_pst_class_b = 0u64;
    for r in &acct.r2_ops_month {
        let reqs = r.sum.requests.unwrap_or(0);
        let is_pst = r
            .dimensions
            .bucket_name
            .trim()
            .eq_ignore_ascii_case(target_bucket);
        match classify_r2_action_type(&r.dimensions.action_type) {
            R2OperationClass::ClassA => {
                r2_acct_class_a = r2_acct_class_a.saturating_add(reqs);
                if is_pst {
                    r2_pst_class_a = r2_pst_class_a.saturating_add(reqs);
                }
            }
            R2OperationClass::ClassB => {
                r2_acct_class_b = r2_acct_class_b.saturating_add(reqs);
                if is_pst {
                    r2_pst_class_b = r2_pst_class_b.saturating_add(reqs);
                }
            }
            R2OperationClass::Free => {}
        }
    }

    // 4. R2 GB-month daily peak storage average
    let mut r2_by_date_bucket: BTreeMap<String, HashMap<String, u64>> = BTreeMap::new();
    for r in &acct.r2_storage_month {
        let bytes = r
            .max
            .payload_size
            .unwrap_or(0)
            .saturating_add(r.max.metadata_size.unwrap_or(0));
        let bmap = r2_by_date_bucket
            .entry(r.dimensions.date.clone())
            .or_default();
        let entry = bmap
            .entry(r.dimensions.bucket_name.trim().to_ascii_lowercase())
            .or_insert(0);
        *entry = (*entry).max(bytes);
    }

    let mut r2_acct_daily_totals: BTreeMap<String, u64> = BTreeMap::new();
    let mut r2_pst_daily_totals: BTreeMap<String, u64> = BTreeMap::new();
    let target_bucket_lower = target_bucket.to_ascii_lowercase();
    for (date, bmap) in &r2_by_date_bucket {
        let acct_day: u64 = bmap.values().copied().sum();
        let pst_day: u64 = bmap.get(&target_bucket_lower).copied().unwrap_or(0);
        r2_acct_daily_totals.insert(date.clone(), acct_day);
        r2_pst_daily_totals.insert(date.clone(), pst_day);
        if let Some(pt) = daily_map.get_mut(date) {
            pt.r2_storage_bytes = acct_day;
        }
    }

    let mut latest_r2_acct_bytes = r2_acct_daily_totals
        .values()
        .next_back()
        .copied()
        .unwrap_or(0);
    let mut latest_r2_pst_bytes = r2_pst_daily_totals
        .values()
        .next_back()
        .copied()
        .unwrap_or(0);
    if let Some(ref cs) = cloud_storage {
        if latest_r2_pst_bytes == 0 && cs.r2_compressed_bytes > 0 {
            latest_r2_pst_bytes = cs.r2_compressed_bytes;
        }
        latest_r2_acct_bytes = latest_r2_acct_bytes.max(latest_r2_pst_bytes);
    }

    // Cloudflare R2 bills on the monthly average of daily peak storage across `days_in_month`.
    let observed_days = r2_acct_daily_totals.len() as u32;
    let sum_observed_acct: u128 = r2_acct_daily_totals.values().map(|&v| v as u128).sum();
    let remaining_days = days_in_month.saturating_sub(observed_days);
    let projected_r2_gb_month_bytes = if observed_days == 0 {
        latest_r2_acct_bytes
    } else {
        ((sum_observed_acct + (latest_r2_acct_bytes as u128) * (remaining_days as u128))
            / (days_in_month as u128)) as u64
    };
    let accrued_r2_gb_month_bytes = if observed_days == 0 {
        latest_r2_acct_bytes
    } else {
        (sum_observed_acct / (days_in_month as u128)) as u64
    };

    // 5. Workers daily requests & CPU time (µs -> ms conversion!)
    let mut workers_acct_reqs = 0u64;
    let mut workers_pst_reqs = 0u64;
    let mut workers_errors = 0u64;
    let mut workers_subreqs = 0u64;
    let mut cpu_p50_us: f64 = 0.0;
    let mut cpu_p99_us: f64 = 0.0;
    let mut matched_script_name: Option<String> = None;

    for r in &acct.workers_today {
        let reqs = r.sum.requests.unwrap_or(0);
        workers_acct_reqs = workers_acct_reqs.saturating_add(reqs);
        let is_target = r
            .dimensions
            .script_name
            .trim()
            .eq_ignore_ascii_case(target_script)
            || (acct.workers_today.len() == 1 && config.worker_script_name.is_none());
        if is_target {
            workers_pst_reqs = workers_pst_reqs.saturating_add(reqs);
            workers_errors = workers_errors.saturating_add(r.sum.errors.unwrap_or(0));
            workers_subreqs = workers_subreqs.saturating_add(r.sum.subrequests.unwrap_or(0));
            cpu_p50_us = cpu_p50_us.max(r.quantiles.cpu_time_p50.unwrap_or(0.0));
            cpu_p99_us = cpu_p99_us.max(r.quantiles.cpu_time_p99.unwrap_or(0.0));
            matched_script_name = Some(r.dimensions.script_name.clone());
        }
    }
    if matched_script_name.is_none() && !acct.workers_today.is_empty() {
        for r in &acct.workers_today {
            workers_errors = workers_errors.saturating_add(r.sum.errors.unwrap_or(0));
            workers_subreqs = workers_subreqs.saturating_add(r.sum.subrequests.unwrap_or(0));
            cpu_p50_us = cpu_p50_us.max(r.quantiles.cpu_time_p50.unwrap_or(0.0));
            cpu_p99_us = cpu_p99_us.max(r.quantiles.cpu_time_p99.unwrap_or(0.0));
        }
    }

    let elapsed_day_ms = (now_ms - day_start_ms).max(1);
    let elapsed_month_ms = (now_ms - month_start_ms).max(1);
    let total_month_ms = (next_month_reset_ms - month_start_ms).max(86_400_000);

    // Build the 7 Free Tier quota metrics
    let mut metrics = Vec::with_capacity(7);

    // (1) D1 rows_read (daily 5,000,000)
    {
        let pct = round1((d1_today_acct_read as f64 / D1_FREE_DAILY_ROWS_READ as f64) * 100.0);
        let pst_pct = round1((d1_today_pst_read as f64 / D1_FREE_DAILY_ROWS_READ as f64) * 100.0);
        let (proj_u, proj_pct, hrs) = project_pace(
            d1_today_acct_read,
            D1_FREE_DAILY_ROWS_READ,
            elapsed_day_ms,
            86_400_000,
            15 * 60_000,
        );
        metrics.push(CloudflareQuotaMetric {
            id: "d1_rows_read".to_string(),
            service: "D1".to_string(),
            label: "読み取り行数 (本日)".to_string(),
            unit: "rows".to_string(),
            reset_cycle: "daily_utc".to_string(),
            account_used: d1_today_acct_read,
            pastracker_used: d1_today_pst_read,
            free_limit: D1_FREE_DAILY_ROWS_READ,
            usage_pct: pct,
            pastracker_pct: pst_pct,
            projected_end_used: proj_u,
            projected_end_pct: proj_pct,
            estimated_hours_to_limit: hrs,
            overage_policy: "hard_stop".to_string(),
            estimated_overage_usd: 0.0,
            status: quota_status_for_pct(pct).to_string(),
        });
    }

    // (2) D1 rows_written (daily 100,000)
    {
        let pct = round1((d1_today_acct_write as f64 / D1_FREE_DAILY_ROWS_WRITTEN as f64) * 100.0);
        let pst_pct =
            round1((d1_today_pst_write as f64 / D1_FREE_DAILY_ROWS_WRITTEN as f64) * 100.0);
        let (proj_u, proj_pct, hrs) = project_pace(
            d1_today_acct_write,
            D1_FREE_DAILY_ROWS_WRITTEN,
            elapsed_day_ms,
            86_400_000,
            15 * 60_000,
        );
        metrics.push(CloudflareQuotaMetric {
            id: "d1_rows_written".to_string(),
            service: "D1".to_string(),
            label: "書き込み行数 (本日)".to_string(),
            unit: "rows".to_string(),
            reset_cycle: "daily_utc".to_string(),
            account_used: d1_today_acct_write,
            pastracker_used: d1_today_pst_write,
            free_limit: D1_FREE_DAILY_ROWS_WRITTEN,
            usage_pct: pct,
            pastracker_pct: pst_pct,
            projected_end_used: proj_u,
            projected_end_pct: proj_pct,
            estimated_hours_to_limit: hrs,
            overage_policy: "hard_stop".to_string(),
            estimated_overage_usd: 0.0,
            status: quota_status_for_pct(pct).to_string(),
        });
    }

    // (3) D1 storage (strictest of 500 MB per-DB vs 5 GB account)
    {
        let per_db_pct = (pst_d1_storage_bytes as f64 / D1_FREE_DB_STORAGE_BYTES as f64) * 100.0;
        let acct_pct =
            (acct_d1_storage_bytes as f64 / D1_FREE_ACCOUNT_STORAGE_BYTES as f64) * 100.0;
        let (disp_used, disp_limit, eff_pct) = if per_db_pct >= acct_pct {
            (pst_d1_storage_bytes, D1_FREE_DB_STORAGE_BYTES, round1(per_db_pct))
        } else {
            (
                acct_d1_storage_bytes,
                D1_FREE_ACCOUNT_STORAGE_BYTES,
                round1(acct_pct),
            )
        };
        metrics.push(CloudflareQuotaMetric {
            id: "d1_storage".to_string(),
            service: "D1".to_string(),
            label: if disp_limit == D1_FREE_DB_STORAGE_BYTES {
                "D1 ストレージ (DB単体上限)".to_string()
            } else {
                "D1 ストレージ (アカウント合計)".to_string()
            },
            unit: "bytes".to_string(),
            reset_cycle: "none".to_string(),
            account_used: disp_used,
            pastracker_used: pst_d1_storage_bytes,
            free_limit: disp_limit,
            usage_pct: eff_pct,
            pastracker_pct: round1(per_db_pct),
            projected_end_used: None,
            projected_end_pct: None,
            estimated_hours_to_limit: None,
            overage_policy: "hard_stop".to_string(),
            estimated_overage_usd: 0.0,
            status: quota_status_for_pct(eff_pct).to_string(),
        });
    }

    // (4) R2 storage (10 GB-month)
    {
        // Use the larger of current peak vs projected monthly GB-month average so steady storage reads intuitively (e.g. 3.5 GB / 10 GB)
        let disp_bytes = latest_r2_acct_bytes.max(accrued_r2_gb_month_bytes);
        let pct = round1((disp_bytes as f64 / R2_FREE_STORAGE_BYTES as f64) * 100.0);
        let pst_pct = round1((latest_r2_pst_bytes as f64 / R2_FREE_STORAGE_BYTES as f64) * 100.0);
        let proj_pct = round1(
            (projected_r2_gb_month_bytes as f64 / R2_FREE_STORAGE_BYTES as f64) * 100.0,
        );
        let over_gb =
            (projected_r2_gb_month_bytes.saturating_sub(R2_FREE_STORAGE_BYTES) as f64) / 1e9;
        metrics.push(CloudflareQuotaMetric {
            id: "r2_storage".to_string(),
            service: "R2".to_string(),
            label: "R2 ストレージ (10GB-month)".to_string(),
            unit: "bytes".to_string(),
            reset_cycle: "monthly_utc".to_string(),
            account_used: disp_bytes,
            pastracker_used: latest_r2_pst_bytes,
            free_limit: R2_FREE_STORAGE_BYTES,
            usage_pct: pct,
            pastracker_pct: pst_pct,
            projected_end_used: Some(projected_r2_gb_month_bytes),
            projected_end_pct: Some(proj_pct),
            estimated_hours_to_limit: None,
            overage_policy: "payg_guarded".to_string(),
            estimated_overage_usd: round3(over_gb * 0.015),
            status: quota_status_for_pct(pct.max(proj_pct)).to_string(),
        });
    }

    // (5) R2 Class A (1,000,000 / month)
    {
        let pct = round1((r2_acct_class_a as f64 / R2_FREE_MONTHLY_CLASS_A as f64) * 100.0);
        let pst_pct = round1((r2_pst_class_a as f64 / R2_FREE_MONTHLY_CLASS_A as f64) * 100.0);
        let (proj_u, proj_pct, hrs) = project_pace(
            r2_acct_class_a,
            R2_FREE_MONTHLY_CLASS_A,
            elapsed_month_ms,
            total_month_ms,
            3_600_000,
        );
        let over_ops = proj_u.unwrap_or(r2_acct_class_a).saturating_sub(R2_FREE_MONTHLY_CLASS_A);
        metrics.push(CloudflareQuotaMetric {
            id: "r2_class_a".to_string(),
            service: "R2".to_string(),
            label: "R2 Class A (書き込み・一覧)".to_string(),
            unit: "ops".to_string(),
            reset_cycle: "monthly_utc".to_string(),
            account_used: r2_acct_class_a,
            pastracker_used: r2_pst_class_a,
            free_limit: R2_FREE_MONTHLY_CLASS_A,
            usage_pct: pct,
            pastracker_pct: pst_pct,
            projected_end_used: proj_u,
            projected_end_pct: proj_pct,
            estimated_hours_to_limit: hrs,
            overage_policy: "payg_guarded".to_string(),
            estimated_overage_usd: round3((over_ops as f64 / 1_000_000.0) * 4.50),
            status: quota_status_for_pct(pct).to_string(),
        });
    }

    // (6) R2 Class B (10,000,000 / month)
    {
        let pct = round1((r2_acct_class_b as f64 / R2_FREE_MONTHLY_CLASS_B as f64) * 100.0);
        let pst_pct = round1((r2_pst_class_b as f64 / R2_FREE_MONTHLY_CLASS_B as f64) * 100.0);
        let (proj_u, proj_pct, hrs) = project_pace(
            r2_acct_class_b,
            R2_FREE_MONTHLY_CLASS_B,
            elapsed_month_ms,
            total_month_ms,
            3_600_000,
        );
        let over_ops = proj_u.unwrap_or(r2_acct_class_b).saturating_sub(R2_FREE_MONTHLY_CLASS_B);
        metrics.push(CloudflareQuotaMetric {
            id: "r2_class_b".to_string(),
            service: "R2".to_string(),
            label: "R2 Class B (読み取り)".to_string(),
            unit: "ops".to_string(),
            reset_cycle: "monthly_utc".to_string(),
            account_used: r2_acct_class_b,
            pastracker_used: r2_pst_class_b,
            free_limit: R2_FREE_MONTHLY_CLASS_B,
            usage_pct: pct,
            pastracker_pct: pst_pct,
            projected_end_used: proj_u,
            projected_end_pct: proj_pct,
            estimated_hours_to_limit: hrs,
            overage_policy: "payg_guarded".to_string(),
            estimated_overage_usd: round3((over_ops as f64 / 1_000_000.0) * 0.36),
            status: quota_status_for_pct(pct).to_string(),
        });
    }

    // (7) Workers requests (100,000 / day)
    {
        let pct = round1((workers_acct_reqs as f64 / WORKERS_FREE_DAILY_REQUESTS as f64) * 100.0);
        let pst_pct =
            round1((workers_pst_reqs as f64 / WORKERS_FREE_DAILY_REQUESTS as f64) * 100.0);
        let (proj_u, proj_pct, hrs) = project_pace(
            workers_acct_reqs,
            WORKERS_FREE_DAILY_REQUESTS,
            elapsed_day_ms,
            86_400_000,
            15 * 60_000,
        );
        metrics.push(CloudflareQuotaMetric {
            id: "workers_requests".to_string(),
            service: "Workers".to_string(),
            label: "Workers リクエスト (本日)".to_string(),
            unit: "requests".to_string(),
            reset_cycle: "daily_utc".to_string(),
            account_used: workers_acct_reqs,
            pastracker_used: workers_pst_reqs,
            free_limit: WORKERS_FREE_DAILY_REQUESTS,
            usage_pct: pct,
            pastracker_pct: pst_pct,
            projected_end_used: proj_u,
            projected_end_pct: proj_pct,
            estimated_hours_to_limit: hrs,
            overage_policy: "hard_stop".to_string(),
            estimated_overage_usd: 0.0,
            status: quota_status_for_pct(pct).to_string(),
        });
    }

    // Missing analytics are not zero usage.
    if acct.d1_daily.is_none() && today_rows.is_none() {
        metrics.retain(|m| m.id != "d1_rows_written" && m.id != "d1_rows_read");
        warnings.push("D1 の日次使用量を取得できませんでした".into());
    }

    // Daily request counts reset at UTC midnight. CPU percentiles use the
    // same rolling 24 h as the Worker, split by invocation type.
    let window = |event: &str| -> Option<CpuWindow> {
        let matches = |r: &&GqlWorkersRow| r.dimensions.script_name == target_script
            && r.dimensions.event_type == event;
        let row = acct.cpu_window.iter().find(matches)?;
        let exceeded = acct.cpu_status.iter().filter(matches).filter(|r| {
            let status = r.dimensions.status.to_ascii_lowercase().replace('_', "");
            status.contains("exceededcpu") || status.contains("cpuexceeded")
        }).map(|r| r.sum.requests.unwrap_or(0)).sum();
        Some(CpuWindow {
            requests: row.sum.requests?,
            p50_ms: row.quantiles.cpu_time_p50? / 1000.0,
            p95_ms: row.quantiles.cpu_time_p95? / 1000.0,
            p99_ms: row.quantiles.cpu_time_p99? / 1000.0,
            exceeded,
        })
    };
    let http = window("fetch");
    let cron = window("cron");
    let sample = http.as_ref().or(cron.as_ref());
    let cpu_p95_ms = sample.map(|w| w.p95_ms);
    if let Some(w) = sample {
        cpu_p50_us = w.p50_ms * 1000.0;
        cpu_p99_us = w.p99_ms * 1000.0;
    }
    let profile = sample.is_some().then_some(CpuProfile { http, cron });
    let cpu_p50_ms = round3(cpu_p50_us / 1000.0);
    let cpu_p99_ms = round3(cpu_p99_us / 1000.0);
    let cpu_pct = (cpu_p99_ms / WORKERS_FREE_CPU_LIMIT_MS) * 100.0;
    let cpu_status = if let Some(p) = &profile {
        if [&p.http,&p.cron].into_iter().flatten().any(|w| w.exceeded > 0) {
            "critical"
        } else if cpu_p95_ms.is_some_and(|n| n >= 8.5) {
            "warning"
        } else if cpu_pct >= 85.0 {
            "notice"
        } else { "ok" }
    } else { quota_status_for_pct(cpu_pct) }.to_string();
    let workers_cpu = Some(CfWorkersCpuMetric {
        script_name: matched_script_name,
        cpu_p50_ms,
        cpu_p99_ms,
        cpu_p95_ms,
        profile,
        cpu_limit_ms: WORKERS_FREE_CPU_LIMIT_MS,
        errors_today: workers_errors,
        subrequests_today: workers_subreqs,
        status: cpu_status.clone(),
    });

    // Build threshold alerts (70% notice / 85% warning / 95% critical)
    let mut alerts = Vec::new();
    let mut overall_status = "ok".to_string();
    let mut bump_overall = |st: &str| {
        if status_severity_rank(st) > status_severity_rank(&overall_status) {
            overall_status = st.to_string();
        }
    };

    for m in &metrics {
        bump_overall(&m.status);
        if m.status != "ok" {
            let level_ja = match m.status.as_str() {
                "critical" => "緊急 (95%超)",
                "warning" => "警告 (85%超)",
                _ => "注意 (70%超)",
            };
            alerts.push(CfQuotaAlert {
                level: m.status.clone(),
                metric_id: m.id.clone(),
                title: format!("{} {}: {} ({:.1}%)", m.service, level_ja, m.label, m.usage_pct),
                message: if m.overage_policy == "payg_guarded" {
                    "R2 は無料枠超過で従量課金対象となります（Worker 側 90% ハードブレーキ保護あり）。".to_string()
                } else {
                    "無料プラン上限に達すると次回リセット（日本時間 09:00）まで一時停止します（自動課金なし）。".to_string()
                },
            });
        }
    }

    bump_overall(&cpu_status);
    if cpu_status != "ok" {
        alerts.push(CfQuotaAlert {
            level: cpu_status,
            metric_id: "workers_cpu_p99".to_string(),
            title: format!("Workers CPU 時間 P99 が高めです ({cpu_p99_ms:.2} ms / 10.0 ms)"),
            message: "Workers Free の 1 リクエストあたり CPU 上限は 10 ms です。".to_string(),
        });
    }

    if let Some(ref cs) = cloud_storage {
        if cs.r2_cap_reached {
            bump_overall("warning");
            alerts.push(CfQuotaAlert {
                level: "warning".to_string(),
                metric_id: "r2_hard_cap".to_string(),
                title: "R2 $0 課金防止ハードブレーキ作動中".to_string(),
                message: cs.r2_cap_reason.clone().unwrap_or_else(|| {
                    "R2 無料枠の 90% 安全上限に達したため新規 R2 アーカイブ書き込みを自動停止しています。".to_string()
                }),
            });
        }
    }

    if !warnings.is_empty() {
        warnings.dedup();
    }

    Ok(CloudflareUsageReport {
        overview: QuotaOverview::default(),
        recent_writes_per_hour: None,
        source: "graphql".to_string(),
        configured: true,
        account_id_masked: mask_account_id(&config.account_id),
        fetched_at: Some(now_ms),
        is_cached: false,
        overall_status,
        next_daily_reset_at: next_day_reset_ms,
        next_monthly_reset_at: next_month_reset_ms,
        metrics,
        workers_cpu,
        daily_history_30d: daily_map.into_values().collect(),
        billable,
        cloud_storage,
        alerts,
        warnings,
    }.with_overview(now_ms))
}

/// Fallback report when GraphQL Analytics API token is not yet configured, using the zero-scan
/// `CloudStorageSummary` piggybacked from `GET /v1/sync/pull?include_storage=1`.
pub fn build_fallback_usage_report(
    config: &CloudflareMonitorConfig,
    now_ms: i64,
    cloud_storage: Option<CloudStorageSummary>,
    warning: Option<String>,
) -> CloudflareUsageReport {
    let (_day_start, next_day_reset, _month_start, next_month_reset, _) =
        compute_utc_reset_bounds(now_ms);
    let configured = !config.account_id.trim().is_empty() && config.has_api_token;
    let mut metrics = Vec::new();
    let mut alerts = Vec::new();
    let mut overall_status = "ok".to_string();

    if let Some(ref cs) = cloud_storage {
        let d1_pct = round1((cs.d1_size_bytes as f64 / D1_FREE_DB_STORAGE_BYTES as f64) * 100.0);
        let d1_st = quota_status_for_pct(d1_pct).to_string();
        if status_severity_rank(&d1_st) > status_severity_rank(&overall_status) {
            overall_status = d1_st.clone();
        }
        metrics.push(CloudflareQuotaMetric {
            id: "d1_storage".to_string(),
            service: "D1".to_string(),
            label: "D1 ストレージ (Pastracker DB)".to_string(),
            unit: "bytes".to_string(),
            reset_cycle: "none".to_string(),
            account_used: cs.d1_size_bytes,
            pastracker_used: cs.d1_size_bytes,
            free_limit: D1_FREE_DB_STORAGE_BYTES,
            usage_pct: d1_pct,
            pastracker_pct: d1_pct,
            projected_end_used: None,
            projected_end_pct: None,
            estimated_hours_to_limit: None,
            overage_policy: "hard_stop".to_string(),
            estimated_overage_usd: 0.0,
            status: d1_st,
        });

        let r2_pct = round1((cs.r2_compressed_bytes as f64 / R2_FREE_STORAGE_BYTES as f64) * 100.0);
        let r2_st = quota_status_for_pct(r2_pct).to_string();
        if status_severity_rank(&r2_st) > status_severity_rank(&overall_status) {
            overall_status = r2_st.clone();
        }
        metrics.push(CloudflareQuotaMetric {
            id: "r2_storage".to_string(),
            service: "R2".to_string(),
            label: "R2 アーカイブ容量 (Pastracker)".to_string(),
            unit: "bytes".to_string(),
            reset_cycle: "monthly_utc".to_string(),
            account_used: cs.r2_compressed_bytes,
            pastracker_used: cs.r2_compressed_bytes,
            free_limit: R2_FREE_STORAGE_BYTES,
            usage_pct: r2_pct,
            pastracker_pct: r2_pct,
            projected_end_used: None,
            projected_end_pct: None,
            estimated_hours_to_limit: None,
            overage_policy: "payg_guarded".to_string(),
            estimated_overage_usd: 0.0,
            status: r2_st,
        });

        if cs.r2_cap_reached {
            overall_status = "warning".to_string();
            alerts.push(CfQuotaAlert {
                level: "warning".to_string(),
                metric_id: "r2_hard_cap".to_string(),
                title: "R2 $0 課金防止ハードブレーキ作動中".to_string(),
                message: cs.r2_cap_reason.clone().unwrap_or_default(),
            });
        }
    }

    CloudflareUsageReport {
        overview: QuotaOverview::default(),
        recent_writes_per_hour: None,
        source: if cloud_storage.is_some() {
            "worker_ledger_only"
        } else {
            "unconfigured"
        }
        .to_string(),
        configured,
        account_id_masked: mask_account_id(&config.account_id),
        fetched_at: None,
        is_cached: true,
        overall_status,
        next_daily_reset_at: next_day_reset,
        next_monthly_reset_at: next_month_reset,
        metrics,
        workers_cpu: None,
        daily_history_30d: Vec::new(),
        billable: None,
        cloud_storage,
        alerts,
        warnings: warning.into_iter().collect(),
    }.with_overview(now_ms)
}

// ---------- LocalStore Persistence Helpers ----------

pub fn load_monitor_config(store: &LocalStore, has_api_token: bool) -> CloudflareMonitorConfig {
    let account_id = store
        .get_kv(KV_CF_ACCOUNT_ID)
        .ok()
        .flatten()
        .unwrap_or_default();
    let d1_database_id = store
        .get_kv(KV_CF_D1_DATABASE_ID)
        .ok()
        .flatten()
        .filter(|s| !s.trim().is_empty());
    let r2_bucket_name = store
        .get_kv(KV_CF_R2_BUCKET_NAME)
        .ok()
        .flatten()
        .filter(|s| !s.trim().is_empty());
    let worker_script_name = store
        .get_kv(KV_CF_WORKER_SCRIPT_NAME)
        .ok()
        .flatten()
        .filter(|s| !s.trim().is_empty());
    let billable_enabled = store
        .get_kv(KV_CF_BILLABLE_ENABLED)
        .ok()
        .flatten()
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));

    CloudflareMonitorConfig {
        account_id,
        has_api_token,
        d1_database_id,
        r2_bucket_name,
        worker_script_name,
        billable_enabled,
    }
}

pub fn save_monitor_config(
    store: &LocalStore,
    account_id: &str,
    d1_database_id: Option<&str>,
    r2_bucket_name: Option<&str>,
    worker_script_name: Option<&str>,
    billable_enabled: bool,
) -> Result<(), String> {
    let clean_acct = if account_id.trim().is_empty() {
        String::new()
    } else {
        validate_account_id(account_id)?
    };
    // A changed account or resource selection must not reuse the old snapshot.
    for key in [KV_CF_USAGE_SNAPSHOT_JSON, KV_CF_USAGE_FETCHED_AT,
                KV_CF_BILLABLE_SNAPSHOT_JSON, KV_CF_BILLABLE_FETCHED_AT] {
        store.set_kv(key, "").map_err(|e| e.to_string())?;
    }
    store
        .set_kv(KV_CF_ACCOUNT_ID, &clean_acct)
        .map_err(|e| e.to_string())?;
    store
        .set_kv(
            KV_CF_D1_DATABASE_ID,
            d1_database_id.unwrap_or("").trim(),
        )
        .map_err(|e| e.to_string())?;
    store
        .set_kv(KV_CF_R2_BUCKET_NAME, r2_bucket_name.unwrap_or("").trim())
        .map_err(|e| e.to_string())?;
    store
        .set_kv(
            KV_CF_WORKER_SCRIPT_NAME,
            worker_script_name.unwrap_or("").trim(),
        )
        .map_err(|e| e.to_string())?;
    store
        .set_kv(
            KV_CF_BILLABLE_ENABLED,
            if billable_enabled { "1" } else { "0" },
        )
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn load_cached_cloud_storage(store: &LocalStore) -> Option<CloudStorageSummary> {
    store
        .get_kv(KV_CLOUD_STORAGE_SUMMARY_JSON)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str::<CloudStorageSummary>(&s).ok())
}

pub fn save_cached_cloud_storage(store: &LocalStore, summary: &CloudStorageSummary) {
    if let Ok(json) = serde_json::to_string(summary) {
        let _ = store.set_kv(KV_CLOUD_STORAGE_SUMMARY_JSON, &json);
    }
}

pub fn load_cached_billable(store: &LocalStore) -> Option<(CfBillableSummary, i64)> {
    let fetched_at = store
        .get_kv(KV_CF_BILLABLE_FETCHED_AT)
        .ok()
        .flatten()
        .and_then(|s| s.parse::<i64>().ok())?;
    let snap = store
        .get_kv(KV_CF_BILLABLE_SNAPSHOT_JSON)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str::<CfBillableSummary>(&s).ok())?;
    Some((snap, fetched_at))
}

pub fn save_cached_billable(store: &LocalStore, snap: &CfBillableSummary, now_ms: i64) {
    if let Ok(json) = serde_json::to_string(snap) {
        let _ = store.set_kv(KV_CF_BILLABLE_SNAPSHOT_JSON, &json);
        let _ = store.set_kv(KV_CF_BILLABLE_FETCHED_AT, &now_ms.to_string());
    }
}

pub fn load_cached_usage_report(
    store: &LocalStore,
    config: &CloudflareMonitorConfig,
    now_ms: i64,
) -> CloudflareUsageReport {
    let cloud_storage = load_cached_cloud_storage(store);
    if !config.has_api_token || config.account_id.is_empty() {
        return build_fallback_usage_report(config, now_ms, cloud_storage, None);
    }
    if let Some(json) = store.get_kv(KV_CF_USAGE_SNAPSHOT_JSON).ok().flatten() {
        if let Ok(mut rep) = serde_json::from_str::<CloudflareUsageReport>(&json) {
            rep.is_cached = true;
            rep.configured = !config.account_id.trim().is_empty() && config.has_api_token;
            rep.account_id_masked = mask_account_id(&config.account_id);
            if cloud_storage.is_some() {
                rep.cloud_storage = cloud_storage;
            }
            return rep.with_overview(now_ms);
        }
    }
    build_fallback_usage_report(config, now_ms, cloud_storage, None)
}

pub fn save_cached_usage_report(store: &LocalStore, report: &mut CloudflareUsageReport, now_ms: i64) {
    if let Some(prev) = store.get_kv(KV_CF_USAGE_SNAPSHOT_JSON).ok().flatten()
        .and_then(|json| serde_json::from_str::<CloudflareUsageReport>(&json).ok())
    {
        report.apply_recent_pace(&prev, now_ms);
    }
    if let Ok(json) = serde_json::to_string(report) {
        let _ = store.set_kv(KV_CF_USAGE_SNAPSHOT_JSON, &json);
        let _ = store.set_kv(KV_CF_USAGE_FETCHED_AT, &now_ms.to_string());
    }
}

pub fn should_refresh_usage_cache(store: &LocalStore, now_ms: i64, ttl_ms: i64) -> bool {
    let last = store
        .get_kv(KV_CF_USAGE_FETCHED_AT)
        .ok()
        .flatten()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    last.div_euclid(86_400_000) != now_ms.div_euclid(86_400_000) || now_ms.saturating_sub(last) >= ttl_ms
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_r2_operations_into_class_a_class_b_and_free() {
        assert_eq!(classify_r2_action_type("PutObject"), R2OperationClass::ClassA);
        assert_eq!(classify_r2_action_type("ListObjects"), R2OperationClass::ClassA);
        assert_eq!(classify_r2_action_type("GetObject"), R2OperationClass::ClassB);
        assert_eq!(classify_r2_action_type("HeadObject"), R2OperationClass::ClassB);
        assert_eq!(classify_r2_action_type("UsageSummary"), R2OperationClass::ClassB);
        assert_eq!(classify_r2_action_type("DeleteObject"), R2OperationClass::Free);
        assert_eq!(
            classify_r2_action_type("AbortMultipartUpload"),
            R2OperationClass::Free
        );
    }

    #[test]
    fn parses_graphql_analytics_converts_worker_cpu_us_to_ms_and_flags_thresholds() {
        // 2026-12-14T12:00:00Z (exact midpoint of UTC day -> 2.0x end-of-day pace projection)
        let now_ms = Utc
            .with_ymd_and_hms(2026, 12, 14, 12, 0, 0)
            .unwrap()
            .timestamp_millis();
        let cfg = CloudflareMonitorConfig {
            account_id: "0123456789abcdef0123456789abcdef".to_string(),
            has_api_token: true,
            d1_database_id: Some("db-pastracker".to_string()),
            r2_bucket_name: Some("pastracker-archive".to_string()),
            worker_script_name: Some("pastracker-api".to_string()),
            billable_enabled: false,
        };

        let mock_gql = serde_json::json!({
            "data": {
                "viewer": {
                    "accounts": [{
                        "d1Daily": [
                            {
                                "dimensions": { "date": "2026-12-14", "databaseId": "db-pastracker" },
                                "sum": { "rowsRead": 1_250_000, "rowsWritten": 72_000, "readQueries": 400, "writeQueries": 120 }
                            },
                            {
                                "dimensions": { "date": "2026-12-14", "databaseId": "db-other-app" },
                                "sum": { "rowsRead": 250_000, "rowsWritten": 3_000, "readQueries": 50, "writeQueries": 10 }
                            }
                        ],
                        "d1Storage": [
                            {
                                "dimensions": { "date": "2026-12-14", "databaseId": "db-pastracker" },
                                "max": { "databaseSizeBytes": 31_500_000 }
                            }
                        ],
                        "r2OpsMonth": [
                            { "dimensions": { "actionType": "PutObject", "bucketName": "pastracker-archive" }, "sum": { "requests": 30 } },
                            { "dimensions": { "actionType": "ListObjects", "bucketName": "other-bucket" }, "sum": { "requests": 860_000 } },
                            { "dimensions": { "actionType": "GetObject", "bucketName": "pastracker-archive" }, "sum": { "requests": 120_000 } },
                            { "dimensions": { "actionType": "UsageSummary", "bucketName": "pastracker-archive" }, "sum": { "requests": 5 } },
                            { "dimensions": { "actionType": "DeleteObject", "bucketName": "pastracker-archive" }, "sum": { "requests": 999_999 } }
                        ],
                        "r2StorageMonth": [
                            {
                                "dimensions": { "date": "2026-12-14", "bucketName": "pastracker-archive" },
                                "max": { "payloadSize": 62_000_000, "metadataSize": 500_000, "objectCount": 365 }
                            }
                        ],
                        "workersToday": [
                            {
                                "dimensions": { "scriptName": "pastracker-api" },
                                "sum": { "requests": 1_400, "errors": 0, "subrequests": 30 },
                                "quantiles": { "cpuTimeP50": 850.0, "cpuTimeP99": 2_400.0 }
                            }
                        ]
                    }]
                }
            },
            "errors": []
        });

        let report = parse_graphql_usage_response(
            &mock_gql.to_string(),
            &cfg,
            now_ms,
            None,
            None,
        )
        .unwrap();

        assert_eq!(report.source, "graphql");
        assert_eq!(report.account_id_masked.as_deref(), Some("0123…cdef"));
        assert_eq!(report.daily_history_30d.len(), 30);

        let d1_read = report.metrics.iter().find(|m| m.id == "d1_rows_read").unwrap();
        assert_eq!(d1_read.account_used, 1_500_000);
        assert_eq!(d1_read.pastracker_used, 1_250_000);
        assert_eq!(d1_read.usage_pct, 30.0);
        assert_eq!(d1_read.projected_end_used, Some(3_000_000));
        assert_eq!(d1_read.status, "ok");

        let d1_write = report
            .metrics
            .iter()
            .find(|m| m.id == "d1_rows_written")
            .unwrap();
        assert_eq!(d1_write.account_used, 75_000);
        assert_eq!(d1_write.usage_pct, 75.0);
        assert_eq!(d1_write.status, "notice");

        let r2_a = report.metrics.iter().find(|m| m.id == "r2_class_a").unwrap();
        assert_eq!(r2_a.account_used, 860_030); // DeleteObject excluded!
        assert_eq!(r2_a.pastracker_used, 30);
        assert_eq!(r2_a.status, "warning"); // 86.0% >= 85%

        let r2_b = report.metrics.iter().find(|m| m.id == "r2_class_b").unwrap();
        assert_eq!(r2_b.account_used, 120_005); // UsageSummary included in Class B!

        // CPU quantiles converted from µs (850 µs, 2400 µs) to ms (0.85 ms, 2.4 ms)
        let cpu = report.workers_cpu.unwrap();
        assert!((cpu.cpu_p50_ms - 0.85).abs() < 1e-6);
        assert!((cpu.cpu_p99_ms - 2.4).abs() < 1e-6);
        assert_eq!(cpu.status, "ok");
        assert_eq!(report.overall_status, "warning");
        assert!(report.alerts.len() >= 2);
    }

    #[test]
    fn prefers_current_d1_sample_without_counting_today_twice() {
        let now = Utc.with_ymd_and_hms(2026, 12, 17, 7, 0, 0).unwrap().timestamp_millis();
        let cfg = CloudflareMonitorConfig {
            d1_database_id: Some("p".into()),
            ..Default::default()
        };
        let row = |day: &str, db: &str, writes: u64| serde_json::json!({
            "dimensions": {"date": day, "databaseId": db},
            "sum": {"rowsRead": writes * 2, "rowsWritten": writes}
        });
        let response = serde_json::json!({"data":{"viewer":{"accounts":[{
            "d1Daily": [row("2026-12-16", "p", 900), row("2026-12-17", "p", 550)],
            "d1Today": [row("2026-12-17", "p", 1700), row("2026-12-17", "other", 87)]
        }]}}});
        let report = parse_graphql_usage_response(&response.to_string(), &cfg, now, None, None).unwrap();
        let metric = |id: &str| report.metrics.iter().find(|m| m.id == id).unwrap();
        assert_eq!(metric("d1_rows_written").account_used, 1787);
        assert_eq!(metric("d1_rows_written").pastracker_used, 1700);
        assert_eq!(metric("d1_rows_read").account_used, 3574);
        assert_eq!(report.daily_history_30d[28].d1_rows_written, 900);
        assert_eq!(report.daily_history_30d[29].d1_rows_written, 1787);
    }

    #[test]
    fn parses_real_cloudflare_graphql_null_errors_and_null_subfields() {
        let now_ms = Utc
            .with_ymd_and_hms(2026, 12, 14, 12, 0, 0)
            .unwrap()
            .timestamp_millis();
        let cfg = CloudflareMonitorConfig {
            account_id: "0123456789abcdef0123456789abcdef".to_string(),
            has_api_token: true,
            ..Default::default()
        };

        // Cloudflare's real GraphQL endpoint returns `"errors": null` on success, and may return `null` datasets/subfields
        let real_like = serde_json::json!({
            "data": {
                "viewer": {
                    "accounts": [{
                        "d1Daily": [{
                            "dimensions": { "date": "2026-12-14", "databaseId": null },
                            "sum": { "rowsRead": 4200, "rowsWritten": 120.0 }
                        }],
                        "d1Storage": null,
                        "r2OpsMonth": null,
                        "r2StorageMonth": [{
                            "dimensions": { "date": "2026-12-14", "bucketName": "pastracker-archive" },
                            "max": { "payloadSize": 1024, "metadataSize": null }
                        }],
                        "workersToday": [{
                            "dimensions": null,
                            "sum": null,
                            "quantiles": null
                        }]
                    }]
                }
            },
            "errors": null
        });

        let report =
            parse_graphql_usage_response(&real_like.to_string(), &cfg, now_ms, None, None).unwrap();
        assert_eq!(report.source, "graphql");
        assert!(report.warnings.is_empty());
        let d1_read = report.metrics.iter().find(|m| m.id == "d1_rows_read").unwrap();
        assert_eq!(d1_read.account_used, 4200);
        let d1_write = report.metrics.iter().find(|m| m.id == "d1_rows_written").unwrap();
        assert_eq!(d1_write.account_used, 120);
    }
}
