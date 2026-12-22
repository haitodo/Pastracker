type Interval = (i64, i64);

/// Union of half-open intervals [start, end), sorted and merged in place.
pub fn union_intervals(mut spans: Vec<Interval>) -> Vec<Interval> {
    spans.retain(|(s, e)| e > s);
    spans.sort_unstable();
    spans.dedup_by(|next, prev| {
        if next.0 > prev.1 {
            return false;
        }
        prev.1 = prev.1.max(next.1);
        true
    });
    spans
}

/// Only visit the intersecting part of a previously constructed union.
pub(super) fn overlaps(
    union: &[Interval],
    (start, end): Interval,
) -> impl Iterator<Item = Interval> + '_ {
    let first = union.partition_point(|&(_, e)| e <= start);
    union[first..]
        .iter()
        .take_while(move |&&(s, _)| s < end)
        .map(move |&(s, e)| (s.max(start), e.min(end)))
}

pub fn subtract_interval_set(base: &[Interval], cuts: &[Interval]) -> Vec<Interval> {
    if base.is_empty() || cuts.is_empty() {
        return base.to_vec();
    }
    subtract_union(base, &union_intervals(cuts.to_vec()))
}

/// Keep the order of base intervals. Only the cuts must be a sorted, disjoint union.
pub(crate) fn subtract_union(base: &[Interval], cuts: &[Interval]) -> Vec<Interval> {
    let mut out = Vec::new();
    for &(mut start, end) in base {
        if start >= end {
            continue;
        }
        for (s, e) in overlaps(cuts, (start, end)) {
            if start < s {
                out.push((start, s));
            }
            start = e;
        }
        if start < end {
            out.push((start, end));
        }
    }
    out
}

/// Keep coverage sorted even when a live tab is appended after later cached rows.
pub(super) fn insert_interval(union: &mut Vec<Interval>, (start, end): Interval) {
    if union.last().is_none_or(|&(_, e)| e < start) {
        union.push((start, end));
        return;
    }
    let first = union.partition_point(|&(_, e)| e < start);
    let past = union.partition_point(|&(s, _)| s <= end);
    if first == past {
        union.insert(first, (start, end));
    } else {
        union[first] = (start.min(union[first].0), end.max(union[past - 1].1));
        union.drain(first + 1..past);
    }
}

pub fn intersect_interval_sets(a: &[Interval], b: &[Interval]) -> Vec<Interval> {
    let a = union_intervals(a.to_vec());
    let b = union_intervals(b.to_vec());
    let mut out = Vec::new();
    let (mut i, mut j) = (0usize, 0usize);
    while i < a.len() && j < b.len() {
        let s = a[i].0.max(b[j].0);
        let e = a[i].1.min(b[j].1);
        if e > s {
            out.push((s, e));
        }
        if a[i].1 < b[j].1 {
            i += 1;
        } else {
            j += 1;
        }
    }
    out
}

pub fn total_duration_ms(spans: &[Interval]) -> i64 {
    spans.iter().map(|(s, e)| (e - s).max(0)).sum()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incremental_coverage_matches_union_and_clipping_for_unsorted_sessions() {
        let mut seen = Vec::new();
        let mut sessions = Vec::new();
        for span in [(8, 10), (3, 5), (6, 7), (4, 6), (10, 14), (8, 9), (1, 18)] {
            sessions.push(span);
            insert_interval(&mut seen, span);
            assert_eq!(seen, union_intervals(sessions.clone()));
            for start in 0..18 {
                for end in start + 1..=18 {
                    let base = [(start, end)];
                    let clipped: Vec<_> = overlaps(&seen, base[0]).collect();
                    assert_eq!(clipped, intersect_interval_sets(&base, &sessions));
                    let remaining = subtract_union(&base, &seen);
                    assert_eq!(
                        total_duration_ms(&remaining) + total_duration_ms(&clipped),
                        end - start
                    );
                    assert!(intersect_interval_sets(&remaining, &sessions).is_empty());
                }
            }
        }
    }
}
