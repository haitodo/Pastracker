use chrono::Duration;
use chrono_tz::Tz;

use super::{logical_date_for_utc, logical_day_bounds};

/// Search [from, to) including today. Allow one minute of clock skew between
/// devices, without including records from the next logical day.
pub fn history_bounds_ms(now_ms: i64, days: i64, tz: Tz, day_cutoff_hour: u8) -> (i64, i64) {
    let to = now_ms.saturating_add(60_000);
    if days <= 0 {
        return (0, to);
    }
    let today = logical_date_for_utc(now_ms, tz, day_cutoff_hour);
    let first = today - Duration::days(days.min(3_650) - 1);
    let from = logical_day_bounds(first, tz, day_cutoff_hour).0;
    let tomorrow = logical_day_bounds(today, tz, day_cutoff_hour).1;
    (from, to.min(tomorrow))
}

#[cfg(test)]
mod tests {
    use super::history_bounds_ms;
    use chrono::DateTime;
    use chrono_tz::{America::New_York, Asia::Tokyo};

    fn ms(iso: &str) -> i64 {
        DateTime::parse_from_rfc3339(iso)
            .unwrap()
            .timestamp_millis()
    }

    #[test]
    fn counts_today_in_each_period_across_months_and_leap_day() {
        let now = ms("2024-04-01T17:23:45+09:00");
        for (days, first) in [
            (1, "2024-04-01T04:00:00+09:00"),
            (7, "2024-03-26T04:00:00+09:00"),
            (30, "2024-03-03T04:00:00+09:00"),
            (90, "2024-01-03T04:00:00+09:00"),
        ] {
            assert_eq!(
                history_bounds_ms(now, days, Tokyo, 4),
                (ms(first), now + 60_000)
            );
        }
    }

    #[test]
    fn advances_at_the_exact_configured_cutoff() {
        let cutoff = ms("2026-01-01T04:00:00+09:00");
        let yesterday = ms("2025-12-31T04:00:00+09:00");
        assert_eq!(
            history_bounds_ms(cutoff - 1, 1, Tokyo, 4),
            (yesterday, cutoff)
        );
        assert_eq!(history_bounds_ms(cutoff, 1, Tokyo, 4).0, cutoff);
        assert_eq!(history_bounds_ms(cutoff + 1, 1, Tokyo, 4).0, cutoff);
        assert_eq!(
            history_bounds_ms(cutoff - 1, 7, Tokyo, 4),
            (ms("2025-12-25T04:00:00+09:00"), cutoff)
        );
    }

    #[test]
    fn preserves_all_time_and_maximum_day_count() {
        let now = ms("2026-04-01T12:00:00+09:00");
        assert_eq!(history_bounds_ms(now, 0, Tokyo, 4), (0, now + 60_000));
        assert_eq!(history_bounds_ms(now, -1, Tokyo, 4), (0, now + 60_000));
        assert_eq!(
            history_bounds_ms(now, i64::MAX, Tokyo, 4),
            history_bounds_ms(now, 3_650, Tokyo, 4)
        );
    }

    #[test]
    fn uses_local_calendar_dates_across_a_clock_change() {
        let now = ms("2024-03-15T04:30:00-04:00");
        assert_eq!(
            history_bounds_ms(now, 7, New_York, 0).0,
            ms("2024-03-09T00:00:00-05:00")
        );
    }
}
