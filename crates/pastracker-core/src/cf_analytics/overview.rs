use super::*;

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;

/// Shared presentation policy. Never compare the account's 5 GB against
/// the per-database limit, or carry yesterday's writes into the new day.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct QuotaOverview {
    pub level: String,
    pub compact: String,
    pub message: String,
    pub capacity_bytes: Option<u64>,
    pub writes: Option<u64>,
    pub measured_at: Option<i64>,
    pub expires_at: Option<i64>,
    pub details: Vec<(String, String)>,
}

fn stamp(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|t| {
            t.with_timezone(&chrono_tz::Asia::Tokyo)
                .format("%m/%d %H:%M")
                .to_string()
        })
        .unwrap_or_else(|| "—".into())
}

fn percent(p: f64) -> String {
    if p > 0. && p < 1. {
        "<1%".into()
    } else {
        format!("{}%", p.floor() as u64)
    }
}

impl QuotaOverview {
    fn note(&mut self, label: &str, value: impl Into<String>) {
        self.details.push((label.into(), value.into()));
    }

    fn warn(&mut self, level: &str, compact: String, message: String) {
        if status_severity_rank(level) > status_severity_rank(&self.level) {
            self.level = level.into();
            self.compact = compact;
            self.message = message;
        }
    }
}

impl CloudflareUsageReport {
    pub(super) fn apply_recent_pace(&mut self, prev: &Self, now: i64) {
        let Some((current, previous)) = self.overview.writes.zip(prev.overview.writes) else {
            return;
        };
        let elapsed = now - prev.fetched_at.unwrap_or(now);
        if self.next_daily_reset_at != prev.next_daily_reset_at
            || current < previous
            || !(HOUR / 4..=6 * HOUR).contains(&elapsed)
        {
            return;
        }
        self.recent_writes_per_hour =
            Some((current - previous) as f64 * HOUR as f64 / elapsed as f64);
        self.overview = self.make_overview(now);
    }

    // Blend elapsed-period pace with up to seven completed active days.
    // An initial sync immediately after reset isn't evidence of sustained load.
    fn forecast(&self, metric: &CloudflareQuotaMetric) -> Option<(f64, f64)> {
        let at = self.fetched_at?;
        let daily = metric.reset_cycle == "daily_utc";
        let remaining = if daily {
            self.next_daily_reset_at
        } else {
            self.next_monthly_reset_at
        } - at;
        let elapsed = if daily {
            DAY - remaining
        } else {
            at - compute_utc_reset_bounds(at).2
        };
        if elapsed < if daily { HOUR } else { DAY } || remaining <= 0 {
            return None;
        }
        let mut rate = metric.account_used as f64 / elapsed as f64;
        let past: Vec<u64> = self
            .daily_history_30d
            .iter()
            .rev()
            .skip(1)
            .take(7)
            .filter_map(|p| match metric.id.as_str() {
                "d1_rows_written" => Some(p.d1_rows_written),
                "d1_rows_read" => Some(p.d1_rows_read),
                _ => None,
            })
            .filter(|n| *n > 0)
            .collect();
        if past.len() >= 3 {
            let typical = past.iter().sum::<u64>() as f64 / past.len() as f64 / DAY as f64;
            let weight = (elapsed as f64 / (6 * HOUR) as f64).clamp(0.3, 0.85);
            rate = weight * rate + (1.0 - weight) * typical;
        }
        if metric.id == "d1_rows_written" {
            if let Some(recent) = self.recent_writes_per_hour {
                // Cap the effect of an isolated burst (e.g. a bulk backfill).
                rate = rate * 0.75 + (recent / HOUR as f64).min(rate * 2.) * 0.25;
            }
        }
        if rate <= 0. || metric.free_limit == 0 {
            return None;
        }
        Some((
            (metric.account_used as f64 + rate * remaining as f64) * 100.0
                / metric.free_limit as f64,
            metric.free_limit.saturating_sub(metric.account_used) as f64 / rate / HOUR as f64,
        ))
    }

    pub(super) fn with_overview(mut self, now: i64) -> Self {
        self.overview = self.make_overview(now);
        self
    }

    fn make_overview(&self, now: i64) -> QuotaOverview {
        let cs = self.cloud_storage.as_ref();
        let fresh = |at: &i64| *at > 0 && *at <= now + 60_000 && now - *at < 2 * HOUR;
        let cloud_at = cs.and_then(|s| s.measured_at);
        let ledger = cs.filter(|_| cloud_at.is_some_and(|at| fresh(&at)));
        let graph = self
            .fetched_at
            .filter(fresh)
            .filter(|_| now < self.next_daily_reset_at);
        let metric = |id: &str| self.metrics.iter().find(|m| m.id == id);
        let bytes = ledger
            .map(|s| s.d1_size_bytes)
            .filter(|n| *n > 0)
            .or_else(|| {
                graph
                    .and_then(|_| metric("d1_storage"))
                    .map(|m| m.pastracker_used)
                    .filter(|n| *n > 0)
            });
        let writes = graph
            .and_then(|_| metric("d1_rows_written"))
            .map(|m| m.account_used);
        let cap_pct = bytes.map(|v| v as f64 * 100. / D1_FREE_DB_STORAGE_BYTES as f64);
        let mut o = QuotaOverview {
            level: if bytes.is_some() && writes.is_some() {
                "ok"
            } else {
                "unknown"
            }
            .into(),
            compact: cap_pct
                .map(|p| format!("容量 {}", percent(p)))
                .unwrap_or_else(|| {
                    writes
                        .map(|w| format!("書込 {}", percent(w as f64 / 1000.)))
                        .unwrap_or_else(|| "無料枠 —".into())
                }),
            message: match (bytes, writes) {
                (Some(_), Some(_)) => "無料枠に余裕があります",
                (Some(_), None) if !self.configured => {
                    "書き込み行数の確認には Analytics の設定が必要です"
                }
                (Some(_), None) => "本日の書き込み行数は未取得です",
                (None, Some(_)) => "このDBの容量は未取得です",
                _ if self.fetched_at.is_some() || cloud_at.is_some() => "使用量の更新が必要です",
                _ => "同期または Analytics の設定後に表示されます",
            }
            .into(),
            capacity_bytes: bytes,
            writes,
            measured_at: self.fetched_at.max(cloud_at),
            expires_at: [
                graph.map(|t| t + 2 * HOUR),
                cloud_at.filter(fresh).map(|t| t + 2 * HOUR),
                Some(compute_utc_reset_bounds(now).1),
            ]
            .into_iter()
            .flatten()
            .min(),
            details: vec![],
        };
        if let Some(s) = ledger {
            if s.r2_cap_reached || s.archive_error.is_some() {
                o.warn(
                    "critical",
                    "退避停止".into(),
                    s.r2_cap_reason
                        .clone()
                        .or_else(|| s.archive_error.clone())
                        .unwrap_or_else(|| "R2の保護上限で退避を停止中".into()),
                );
            } else if !s.r2_enabled && cap_pct.is_some_and(|p| p >= 80.) {
                o.warn(
                    "warning",
                    "R2 未設定".into(),
                    "容量が増加しています。R2の退避先が未設定です".into(),
                );
            }
            if let Some(until) = s.write_retry_at.filter(|t| *t > now) {
                o.warn(
                    "critical",
                    "送信待ち".into(),
                    format!("{} まで送信を保留。端末で記録を継続します", stamp(until)),
                );
                o.expires_at = o.expires_at.map(|t| t.min(until));
            }
            if let Some(n) = s
                .write_budget_used
                .filter(|_| cloud_at.is_some_and(|t| t / DAY == now / DAY))
            {
                if n >= 85_000 {
                    o.warn(
                        if n >= 95_000 { "critical" } else { "warning" },
                        "書込制限".into(),
                        "D1の書き込み保護中。未送信分は端末に保持します".into(),
                    );
                }
                o.note("Workerの書込見積もり", format!("{n} 行"));
            }
            if let Some(limit) = s.d1_limit_at {
                o.note("容量上限の予測", stamp(limit));
                if limit - now <= 2 * DAY {
                    o.warn(
                        if limit - now <= 6 * HOUR {
                            "critical"
                        } else {
                            "warning"
                        },
                        "容量注意".into(),
                        format!("直近の増加ペースで {} に容量上限の見込み", stamp(limit)),
                    );
                }
            }
        }
        if let Some(p) = cap_pct {
            o.warn(
                quota_status_for_pct(p),
                format!("容量 {}", percent(p)),
                format!("このDBの容量を {} 使用中", percent(p)),
            );
        }
        if graph.is_some() {
            for m in &self.metrics {
                let short = match m.id.as_str() {
                    "d1_rows_written" => "書込",
                    "d1_rows_read" => "読取",
                    "d1_storage" if m.free_limit == D1_FREE_ACCOUNT_STORAGE_BYTES => "全DB",
                    "r2_class_a" => "R2 A",
                    "r2_class_b" => "R2 B",
                    "r2_storage" => "R2",
                    "workers_requests" => "リクエスト",
                    _ => continue,
                };
                let mut level = m.status.as_str();
                let mut reason = format!("{} を {} 使用中", m.label, percent(m.usage_pct));
                if m.unit != "bytes" && m.usage_pct < 100. {
                    if let Some((pct, hours)) = self.forecast(m) {
                        if m.id == "d1_rows_written" {
                            o.note("翌朝9時の書込予測", percent(pct));
                        }
                        if pct >= 100. {
                            if level != "critical" {
                                level = if hours <= 1. { "critical" } else { "warning" };
                            }
                            reason =
                                format!("{} が約{hours:.1}時間後に上限に達する見込み", m.label);
                        }
                    }
                }
                if level != "ok" {
                    o.note(short, reason.clone());
                    o.warn(level, format!("{short} {}", percent(m.usage_pct)), reason);
                }
            }
        }
        let cpu = self.workers_cpu.as_ref().filter(|_| graph.is_some());
        let profile = cpu.and_then(|c| c.profile.as_ref()).or_else(|| {
            ledger.filter(|s| s.analytics_at.is_some_and(|t| fresh(&t)))
                .and_then(|s| s.cpu_profile.as_ref())
        });
        if let Some(profile) = profile {
            for (kind, sample) in [("HTTP", &profile.http), ("定期実行", &profile.cron)] {
                if let Some(w) = sample {
                    o.note(&format!("{kind} CPU・24h"), format!(
                        "P50 {:.1} / P95 {:.1} / P99 {:.1} ms・超過エラー{}件",w.p50_ms,w.p95_ms,w.p99_ms,w.exceeded));
                    if w.exceeded > 0 {
                        o.warn("critical", "CPU 超過".into(), format!("{kind}でCPU制限エラーが{}件発生しました", w.exceeded));
                    } else if w.p95_ms >= 8.5 {
                        o.warn("warning", "CPU".into(), format!("{kind}のCPU時間 P95 が{:.1} msです", w.p95_ms));
                    }
                }
            }
        } else if let Some(cpu) = cpu.filter(|cpu| cpu.status != "ok") {
            o.warn(&cpu.status, "CPU".into(), format!("Workers CPU P99 {:.1} ms / 10 ms", cpu.cpu_p99_ms));
        }
        if let Some(n) = ledger.and_then(|s| s.batch_records) {
            o.note("履歴送信の目安", format!("1回あたり最大{n}件"));
        }
        if let Some(s) = cs {
            if let Some(day) = &s.archive_cursor {
                o.note("分割退避中", format!("{day} (UTC)"));
            }
            o.note(
                "R2 自動退避",
                if !s.r2_enabled {
                    "未設定".into()
                } else if s.r2_cap_reached || s.archive_error.is_some() {
                    "保留中".into()
                } else {
                    format!("D1に直近{}日分を保持", s.hot_retention_days)
                },
            );
            if let Some(days) = s.archive_pending_days {
                o.note(
                    "退避待ち",
                    if days == 0 {
                        "なし".into()
                    } else {
                        format!("{days}日分")
                    },
                );
            }
            if let Some(t) = s.archive_last_success {
                o.note("最終退避", stamp(t));
            }
            if let Some(t) = s.archive_last_failure {
                o.note("最終失敗", stamp(t));
                if let Some(reason) = s
                    .archive_last_failure_reason
                    .as_ref()
                    .filter(|r| Some(*r) != s.archive_error.as_ref())
                {
                    o.note("前回の失敗理由", reason.clone());
                }
            }
            if let Some(t) = s.archive_checked_at {
                o.note("退避の確認", stamp(t));
            }
            if s.r2_enabled && s.r2_hard_cap_bytes > 0 {
                o.note(
                    "R2 退避データ",
                    format!("{:.1} MB", s.r2_compressed_bytes as f64 / 1e6),
                );
                o.note(
                    "R2 保護上限の使用率",
                    percent(
                        s.r2_guarded_bytes.max(s.r2_compressed_bytes) as f64 * 100.
                            / s.r2_hard_cap_bytes as f64,
                    ),
                );
                if s.r2_put_cap > 0 {
                    o.note(
                        "R2 書込保護枠",
                        format!("{} / {} 回", s.r2_guarded_puts, s.r2_put_cap),
                    );
                }
                if s.analytics_at.is_some() {
                    o.note(
                        "他のR2利用分の推定",
                        format!(
                            "{:.1} MB",
                            s.r2_guarded_bytes.saturating_sub(s.r2_compressed_bytes) as f64 / 1e6
                        ),
                    );
                }
            }
            if let Some(error) = s.archive_error.as_ref().or(s.r2_cap_reason.as_ref()) {
                o.note("退避の保留理由", error.clone());
            }
            if let Some(at) = s.analytics_at {
                o.note("Worker Analytics 更新", stamp(at));
            } else if graph.is_some() && s.r2_enabled {
                if let Some(r2) = metric("r2_storage") {
                    let diff = r2.account_used.saturating_sub(s.r2_compressed_bytes);
                    if diff > 0 {
                        o.note(
                            "R2 アカウントとの差",
                            format!("{:.1} MB", diff as f64 / 1e6),
                        );
                    }
                }
            }
            if s.analytics_failed {
                o.note("Worker Analytics", "取得失敗");
            }
            if let Some(t) = cloud_at {
                o.note("同期時の情報", stamp(t));
            }
        }
        if let Some(t) = self.fetched_at {
            o.note("Analytics 更新", stamp(t));
        }
        if graph.is_some() && !self.warnings.is_empty() {
            o.note("Analytics", "一部のデータを取得できませんでした");
        }
        o
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(now: i64, writes: u64) -> CloudflareUsageReport {
        let query = serde_json::json!({"data":{"viewer":{"accounts":[{
            "d1Daily":[{"dimensions":{"date":"2026-12-14","databaseId":"a"},
                "sum":{"rowsWritten":writes,"rowsRead":1}}],
            "d1Storage":[{"dimensions":{"date":"2026-12-14","databaseId":"b"},
                "max":{"databaseSizeBytes":460_000_000}}],
        }]}}});
        let config = CloudflareMonitorConfig {
            d1_database_id: Some("a".into()),
            ..Default::default()
        };
        let storage = CloudStorageSummary {
            measured_at: Some(now),
            d1_size_bytes: 210_000_000,
            r2_enabled: true,
            ..Default::default()
        };
        parse_graphql_usage_response(&query.to_string(), &config, now, None, Some(storage)).unwrap()
    }

    #[test]
    fn same_usage_only_warns_before_an_expected_overrun() {
        let day = Utc
            .with_ymd_and_hms(2026, 12, 14, 0, 0, 0)
            .unwrap()
            .timestamp_millis();
        let early = sample(day + 10 * HOUR, 53_000);
        assert_eq!(early.overview.level, "warning");
        assert_eq!(early.overview.compact, "書込 53%");
        assert!(early.overview.message.contains("見込み"));
        let late = sample(day + 23 * HOUR, 53_000);
        assert_eq!(late.overview.level, "ok");
        assert_eq!(late.overview.compact, "容量 42%");
        assert_eq!(late.with_overview(day + DAY).overview.writes, None);
        assert_eq!(
            early.with_overview(day + 12 * HOUR).overview.level,
            "unknown"
        );
    }

    #[test]
    fn archive_failure_takes_priority_and_tokenless_reports_never_imply_zero_writes() {
        let now = 20000 * DAY;
        let s = CloudStorageSummary {
            d1_size_bytes: 490_000_000,
            measured_at: Some(now),
            r2_enabled: true,
            archive_error: Some("検証失敗".into()),
            ..Default::default()
        };
        let o = build_fallback_usage_report(&Default::default(), now, Some(s), None).overview;
        assert_eq!(o.compact, "退避停止");
        assert_eq!(o.message, "検証失敗");
        assert_eq!(o.writes, None);
        assert_eq!(o.capacity_bytes, Some(490_000_000));
    }

    #[test]
    fn recent_rate_is_bounded_and_does_not_cross_utc_reset() {
        let day = Utc
            .with_ymd_and_hms(2026, 12, 14, 0, 0, 0)
            .unwrap()
            .timestamp_millis();
        let mut r = sample(day + 12 * HOUR, 48_000);
        assert_eq!(r.overview.level, "ok");
        r.apply_recent_pace(&sample(day + 11 * HOUR, 20_000), day + 12 * HOUR);
        assert_eq!(r.overview.level, "warning");
        let mut new_day = sample(day + DAY, 0);
        new_day.apply_recent_pace(&r, day + DAY);
        assert_eq!(new_day.recent_writes_per_hour, None);
    }

    #[test]
    fn recent_active_days_dampen_an_initial_spike() {
        let day = Utc
            .with_ymd_and_hms(2026, 12, 14, 0, 0, 0)
            .unwrap()
            .timestamp_millis();
        let mut r = sample(day + HOUR, 8_000);
        for d in r.daily_history_30d.iter_mut().rev().skip(1).take(7) {
            d.d1_rows_written = 15_000;
        }
        assert_eq!(r.with_overview(day + HOUR).overview.level, "ok");
    }
}
