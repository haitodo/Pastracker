import { categoryAccent } from "../../categoryAccent";
import { DEFAULT_DAY_CUTOFF_HOUR } from "../../dates";
import type {
  TimelineBlock,
  TimelineBlockEntityItem,
  TimelineBlockStep,
  WebVisitItemView,
} from "../../types";

export const DAY_DEFAULT_PX_PER_HOUR = 76;
export const DAY_MIN_PX_PER_HOUR = 20;
export const DAY_MAX_PX_PER_HOUR = 420;

export const WEEK_DEFAULT_PX_PER_HOUR = 64;
export const WEEK_MIN_PX_PER_HOUR = 20;
export const WEEK_MAX_PX_PER_HOUR = 240;

export interface CategorySegment {
  category_id: string;
  category_name: string;
  category_color: string;
  duration_sec: number;
  share_pct: number;
}

export interface ChronologicalRibbonSegment {
  start_at: number;
  end_at: number;
  color: string;
  category_id: string;
  label: string;
}

export interface DisplayTimelineBlock extends TimelineBlock {
  /** Underlying Rust TimelineBlocks combined into this rendered card (length >= 1) */
  sourceBlocks: TimelineBlock[];
  /** True when 2+ underlying blocks were visually consolidated at the current zoom scale */
  isConsolidated: boolean;
  /** Proportional category breakdown sorted by duration descending */
  categoryBreakdown: CategorySegment[];
  /** Chronological colored segments within [start_at, end_at] */
  chronologicalSegments: ChronologicalRibbonSegment[];
}

export interface PositionedTimelineBlock<T extends TimelineBlock = DisplayTimelineBlock> {
  block: T;
  /** Exact chronological top in px relative to visibleStartMs */
  trueTop: number;
  /** De-overlapped top in px (equals trueTop unless a dense >maxLanes burst cascades) */
  top: number;
  /** Rendered height in px */
  height: number;
  /** Horizontal lane index (0..totalCols-1) */
  lane: number;
  /** Number of horizontal lanes this block spans without colliding with siblings */
  colSpan: number;
  /** Total parallel lanes in this connected overlap cluster */
  totalCols: number;
  /** Whether the block is visually short (shows slim single-line / hover tooltip) */
  isShort: boolean;
  /** True if cascaded slightly down from trueTop due to extreme burst */
  isShifted: boolean;
}

export interface VisibleHourRange {
  startHourOffset: number; // 0..23 relative to day_cutoff_hour
  endHourOffset: number; // 1..24 relative to day_cutoff_hour
}

export interface TimeGridMark {
  key: string;
  offsetMin: number;
  offsetPx: number;
  label: string | null;
  isNextDay: boolean;
  level: "hour" | "half" | "quarter" | "five";
}

export interface ConsolidateOptions {
  mode: "day" | "week";
  mutedCategories: Set<string>;
  baseMaxGapMs?: number;
  softMaxSpanMs?: number;
}

export interface DayTopAppSummary {
  entity_key: string;
  display_name: string;
  entity_type: string;
  browser_family?: string | null;
  brand_color: string;
  category_color: string;
  duration_sec: number;
  share_pct: number;
}

export function clampPxPerHour(pxPerHour: number, mode: "day" | "week"): number {
  const min = mode === "day" ? DAY_MIN_PX_PER_HOUR : WEEK_MIN_PX_PER_HOUR;
  const max = mode === "day" ? DAY_MAX_PX_PER_HOUR : WEEK_MAX_PX_PER_HOUR;
  return Math.max(min, Math.min(max, Math.round(pxPerHour * 100) / 100));
}

/**
 * Fine-grained exponential zoom step for Ctrl+Wheel and trackpad pinch gestures.
 * A standard Windows mouse-wheel notch (deltaY ≈ 100px) zooms by ~8%,
 * while smooth trackpad pinch events adjust continuously without stalling.
 */
export function computeWheelZoomPxPerHour(
  currentPxPerHour: number,
  deltaY: number,
  deltaMode: number,
  mode: "day" | "week",
): number {
  const normalizedDelta =
    deltaMode === 1 ? deltaY * 33 : deltaMode === 2 ? deltaY * 300 : deltaY;
  const clampedDelta = Math.max(-180, Math.min(180, normalizedDelta));
  const factor = Math.exp(-clampedDelta * 0.0008);
  return clampPxPerHour(currentPxPerHour * factor, mode);
}

/**
 * Compute pxPerHour that fits the entire visible hour range cleanly inside the viewport height.
 */
export function computeFitPxPerHour(
  viewportHeight: number,
  visibleHours: number,
  verticalPadding: number,
  mode: "day" | "week",
): number {
  const fallback = mode === "day" ? 36 : 34;
  if (!Number.isFinite(viewportHeight) || viewportHeight <= verticalPadding + 40) {
    return fallback;
  }
  const usable = Math.max(120, viewportHeight - verticalPadding);
  const raw = usable / Math.max(1, visibleHours);
  return clampPxPerHour(raw, mode);
}

/**
 * Compute target zoom scale + scrollTop so `[rangeStartMs, rangeEndMs]` fills ~86% of viewport.
 */
export function computeRangeZoomTarget(params: {
  rangeStartMs: number;
  rangeEndMs: number;
  visibleStartMs: number;
  visibleEndMs: number;
  viewportHeight: number;
  topPadding: number;
  mode: "day" | "week";
}): { pxPerHour: number; scrollTop: number } {
  const {
    rangeStartMs,
    rangeEndMs,
    visibleStartMs,
    visibleEndMs,
    viewportHeight,
    topPadding,
    mode,
  } = params;
  const clampedStart = Math.max(visibleStartMs, Math.min(visibleEndMs, rangeStartMs));
  const clampedEnd = Math.max(clampedStart, Math.min(visibleEndMs, rangeEndMs));
  const minWindowMs = mode === "day" ? 12 * 60_000 : 25 * 60_000;
  const rawSpanMs = Math.max(minWindowMs, clampedEnd - clampedStart);
  const spanHours = rawSpanMs / 3_600_000;
  const usableHeight = Math.max(160, viewportHeight * 0.84);
  const pxPerHour = clampPxPerHour(usableHeight / spanHours, mode);

  const midMs = (clampedStart + clampedEnd) / 2;
  const midY = topPadding + ((midMs - visibleStartMs) / 3_600_000) * pxPerHour;
  const scrollTop = Math.max(0, Math.round(midY - viewportHeight / 2));
  return { pxPerHour, scrollTop };
}

/**
 * Build adaptive time-axis gridlines (hours, 30m, 15m, 5m) that dynamically reveal finer
 * subdivisions as the user zooms in and declutter labels when zoomed out to overview.
 */
export function computeTimeGridMarks(
  dayCutoffHour: number,
  startHourOffset: number,
  endHourOffset: number,
  pxPerHour: number,
): TimeGridMark[] {
  const marks: TimeGridMark[] = [];
  const pxPerMin = pxPerHour / 60;
  const showHalf = pxPerHour >= 44;
  const labelHalf = pxPerHour >= 120;
  const showQuarter = pxPerHour >= 120;
  const labelQuarter = pxPerHour >= 240;
  const showFive = pxPerHour >= 260;
  const sparseHourLabels = pxPerHour < 28;

  for (let h = startHourOffset; h <= endHourOffset; h++) {
    const relMin = (h - startHourOffset) * 60;
    const rawHour = dayCutoffHour + h;
    const clockHour = rawHour % 24;
    const isNextDay = rawHour >= 24;
    const shouldLabelHour =
      !sparseHourLabels || h === startHourOffset || h === endHourOffset || clockHour % 2 === 0;

    marks.push({
      key: `h:${h}`,
      offsetMin: relMin,
      offsetPx: relMin * pxPerMin,
      label: shouldLabelHour ? `${String(clockHour).padStart(2, "0")}:00` : null,
      isNextDay,
      level: "hour",
    });

    if (h === endHourOffset) continue;

    if (showFive) {
      for (let m = 5; m < 60; m += 5) {
        const isHalf = m === 30;
        const isQuarter = m === 15 || m === 45;
        const level = isHalf ? "half" : isQuarter ? "quarter" : "five";
        const label =
          isHalf || (isQuarter && labelQuarter)
            ? `${String(clockHour).padStart(2, "0")}:${String(m).padStart(2, "0")}`
            : null;
        marks.push({
          key: `m:${h}:${m}`,
          offsetMin: relMin + m,
          offsetPx: (relMin + m) * pxPerMin,
          label,
          isNextDay,
          level,
        });
      }
    } else if (showQuarter) {
      for (const m of [15, 30, 45]) {
        const isHalf = m === 30;
        const label =
          (isHalf && labelHalf) || (!isHalf && labelQuarter)
            ? `${String(clockHour).padStart(2, "0")}:${String(m).padStart(2, "0")}`
            : null;
        marks.push({
          key: `m:${h}:${m}`,
          offsetMin: relMin + m,
          offsetPx: (relMin + m) * pxPerMin,
          label,
          isNextDay,
          level: isHalf ? "half" : "quarter",
        });
      }
    } else if (showHalf) {
      marks.push({
        key: `m:${h}:30`,
        offsetMin: relMin + 30,
        offsetPx: (relMin + 30) * pxPerMin,
        label: labelHalf ? `${String(clockHour).padStart(2, "0")}:30` : null,
        isNextDay,
        level: "half",
      });
    }
  }

  return marks;
}

/**
 * Format an epoch timestamp in HH:mm in the view's timezone (or local fallback).
 */
export function formatTimeClock(ms: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("ja-JP", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(ms);
  } catch {
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
}

/**
 * Compute a tight visible hour window around actual blocks (plus "now" on today),
 * eliminating empty sleeping hours while keeping at least 8 hours of context.
 */
export function computeActiveHourRange(
  dayStartMs: number,
  blocksList: TimelineBlock[][],
  nowMs?: number | null,
  dayCutoffHour = DEFAULT_DAY_CUTOFF_HOUR,
): VisibleHourRange {
  let minMin = Number.POSITIVE_INFINITY;
  let maxMin = Number.NEGATIVE_INFINITY;

  for (const blocks of blocksList) {
    for (const b of blocks) {
      if (b.kind !== "activity") continue;
      const sm = (b.start_at - dayStartMs) / 60_000;
      const em = (b.end_at - dayStartMs) / 60_000;
      if (em > sm) {
        if (sm < minMin) minMin = sm;
        if (em > maxMin) maxMin = em;
      }
    }
  }

  if (nowMs !== undefined && nowMs !== null) {
    const nowRel = (nowMs - dayStartMs) / 60_000;
    if (nowRel >= 0 && nowRel <= 1440) {
      if (!Number.isFinite(minMin)) {
        minMin = Math.max(0, nowRel - 360);
        maxMin = Math.min(1440, nowRel + 120);
      } else {
        maxMin = Math.max(maxMin, nowRel + 30);
      }
    }
  }

  if (!Number.isFinite(minMin) || !Number.isFinite(maxMin)) {
    // Keep the empty timeline at 08:00–21:00 in local time.
    return { startHourOffset: Math.max(0, 8 - dayCutoffHour), endHourOffset: 21 - dayCutoffHour };
  }

  let startHour = Math.max(0, Math.floor(minMin / 60) - 1);
  let endHour = Math.min(24, Math.ceil(maxMin / 60) + 1);
  if (endHour - startHour < 8) {
    const deficit = 8 - (endHour - startHour);
    startHour = Math.max(0, startHour - Math.floor(deficit / 2));
    endHour = Math.min(24, startHour + 8);
    startHour = Math.max(0, endHour - 8);
  }
  return { startHourOffset: startHour, endHourOffset: endHour };
}

function consolidationThresholdPx(pxPerHour: number, mode: "day" | "week"): number {
  if (mode === "week") {
    if (pxPerHour >= 190) return 0;
    if (pxPerHour >= 120) return 18;
    if (pxPerHour >= 48) return 24;
    return 28;
  }
  if (pxPerHour >= 280) return 0;
  if (pxPerHour >= 180) return 14;
  if (pxPerHour >= 110) return 18;
  if (pxPerHour >= 52) return 22;
  return 26;
}

function buildCategoryBreakdownFromBlocks(sourceBlocks: TimelineBlock[]): CategorySegment[] {
  const map = new Map<string, { name: string; color: string; duration_sec: number }>();
  let total = 0;

  for (const blk of sourceBlocks) {
    if (blk.items && blk.items.length > 0) {
      for (const it of blk.items) {
        const dur = Math.max(1, it.duration_sec);
        total += dur;
        const catId = it.category_id || blk.category_id;
        const catName = it.category_name || blk.category_name;
        const catColor = it.category_color || blk.category_color;
        const cur = map.get(catId);
        if (cur) {
          cur.duration_sec += dur;
        } else {
          map.set(catId, { name: catName, color: catColor, duration_sec: dur });
        }
      }
    } else {
      const dur = Math.max(1, blk.duration_sec);
      total += dur;
      const cur = map.get(blk.category_id);
      if (cur) {
        cur.duration_sec += dur;
      } else {
        map.set(blk.category_id, {
          name: blk.category_name,
          color: blk.category_color,
          duration_sec: dur,
        });
      }
    }
  }

  const denom = Math.max(1, total);
  return Array.from(map.entries())
    .map(([category_id, val]) => ({
      category_id,
      category_name: val.name,
      category_color: val.color,
      duration_sec: val.duration_sec,
      share_pct: Math.max(1, Math.round((val.duration_sec / denom) * 100)),
    }))
    .sort((a, b) => b.duration_sec - a.duration_sec);
}

function wrapSingleBlock(block: TimelineBlock): DisplayTimelineBlock {
  const categoryBreakdown =
    block.kind === "activity"
      ? buildCategoryBreakdownFromBlocks([block])
      : [
          {
            category_id: block.category_id,
            category_name: block.category_name,
            category_color: block.category_color,
            duration_sec: block.duration_sec,
            share_pct: 100,
          },
        ];
  return {
    ...block,
    sourceBlocks: [block],
    isConsolidated: false,
    categoryBreakdown,
    chronologicalSegments: [
      {
        start_at: block.start_at,
        end_at: block.end_at,
        color: block.category_color,
        category_id: block.category_id,
        label: block.primary_entity_name || block.category_name,
      },
    ],
  };
}

function mergeSourceBlocks(sourceBlocks: TimelineBlock[]): DisplayTimelineBlock {
  if (sourceBlocks.length === 1) {
    return wrapSingleBlock(sourceBlocks[0]);
  }

  const ordered = [...sourceBlocks].sort((a, b) => a.start_at - b.start_at || a.end_at - b.end_at);
  const first = ordered[0];
  let endBlock = ordered[0];
  let maxEnd = first.end_at;
  let totalDurSec = 0;
  let switchCount = 0;
  let isCurrent = false;

  const deviceSet = new Set<string>();
  const itemMap = new Map<
    string,
    {
      item: TimelineBlockEntityItem;
      duration_sec: number;
      session_count: number;
      devices: Set<string>;
    }
  >();
  const allSteps: TimelineBlockStep[] = [];
  const visitMap = new Map<string, WebVisitItemView>();
  const chronoSegments: ChronologicalRibbonSegment[] = [];

  let prevLastEntity: string | null = null;

  for (const blk of ordered) {
    if (blk.end_at >= maxEnd) {
      maxEnd = blk.end_at;
      endBlock = blk;
    }
    totalDurSec += blk.duration_sec;
    switchCount += blk.switch_count ?? 0;
    isCurrent = isCurrent || Boolean(blk.is_current);

    for (const dev of blk.devices ?? []) {
      deviceSet.add(dev);
    }

    const blkSteps = blk.steps ?? [];
    if (blkSteps.length > 0) {
      if (prevLastEntity && prevLastEntity !== blkSteps[0].entity_key) {
        switchCount += 1;
      }
      prevLastEntity = blkSteps[blkSteps.length - 1].entity_key;
      for (const st of blkSteps) {
        allSteps.push(st);
      }
    } else if (blk.primary_entity_key) {
      if (prevLastEntity && prevLastEntity !== blk.primary_entity_key) {
        switchCount += 1;
      }
      prevLastEntity = blk.primary_entity_key;
    }

    for (const v of blk.visits ?? []) {
      if (!visitMap.has(v.record_id)) {
        visitMap.set(v.record_id, v);
      }
    }

    for (const it of blk.items ?? []) {
      const existing = itemMap.get(it.entity_key);
      if (existing) {
        existing.duration_sec += it.duration_sec;
        existing.session_count += Math.max(1, it.session_count ?? 1);
        for (const d of it.devices ?? []) existing.devices.add(d);
        if (!existing.item.detail_title && it.detail_title) {
          existing.item = { ...existing.item, detail_title: it.detail_title };
        }
        if (!existing.item.url && it.url) {
          existing.item = { ...existing.item, url: it.url };
        }
      } else {
        itemMap.set(it.entity_key, {
          item: { ...it },
          duration_sec: it.duration_sec,
          session_count: Math.max(1, it.session_count ?? 1),
          devices: new Set(it.devices ?? []),
        });
      }
    }

    chronoSegments.push({
      start_at: blk.start_at,
      end_at: blk.end_at,
      color: blk.category_color,
      category_id: blk.category_id,
      label: blk.primary_entity_name || blk.category_name,
    });
  }

  let totalItemSec = 0;
  for (const acc of itemMap.values()) totalItemSec += acc.duration_sec;
  const itemDenom = Math.max(1, totalItemSec);

  const mergedItems: TimelineBlockEntityItem[] = Array.from(itemMap.values())
    .map((acc) => ({
      ...acc.item,
      duration_sec: acc.duration_sec,
      share_pct: Math.round((acc.duration_sec / itemDenom) * 100),
      session_count: acc.session_count,
      devices: Array.from(acc.devices).sort(),
    }))
    .sort((a, b) => b.duration_sec - a.duration_sec);

  allSteps.sort((a, b) => a.start_at - b.start_at || a.end_at - b.end_at);
  const mergedVisits = Array.from(visitMap.values()).sort((a, b) => a.visited_at - b.visited_at);

  const categoryBreakdown = buildCategoryBreakdownFromBlocks(ordered);
  const dominantCat = categoryBreakdown[0] ?? {
    category_id: first.category_id,
    category_name: first.category_name,
    category_color: first.category_color,
    duration_sec: totalDurSec,
    share_pct: 100,
  };

  const primary = mergedItems[0];
  const secondary = mergedItems[1];
  const consolidatedKey = `consolidated:${first.block_key}..${endBlock.block_key}`;

  return {
    id: consolidatedKey,
    block_key: consolidatedKey,
    logical_date: first.logical_date,
    kind: "activity",
    start_at: first.start_at,
    end_at: maxEnd,
    duration_sec: Math.max(1, totalDurSec),
    start_label: first.start_label,
    end_label: endBlock.end_label,
    category_id: dominantCat.category_id,
    category_name: dominantCat.category_name,
    category_color: dominantCat.category_color,
    title: primary
      ? secondary
        ? `${primary.display_name}・${secondary.display_name}`
        : primary.display_name
      : dominantCat.category_name,
    primary_entity_key: primary?.entity_key ?? first.primary_entity_key,
    primary_entity_name: primary?.display_name ?? first.primary_entity_name,
    primary_brand_color: primary?.brand_color ?? dominantCat.category_color,
    secondary_entity_name: secondary?.display_name ?? null,
    devices: Array.from(deviceSet).sort(),
    is_current: isCurrent,
    switch_count: switchCount,
    items: mergedItems,
    visits: mergedVisits,
    steps: allSteps,
    sourceBlocks: ordered,
    isConsolidated: true,
    categoryBreakdown,
    chronologicalSegments: chronoSegments,
  };
}

function dominantCategoryOf(group: TimelineBlock[]): string {
  if (group.length === 1) return group[0].category_id;
  const totals = new Map<string, number>();
  let bestId = group[0].category_id;
  let bestSec = -1;
  for (const blk of group) {
    const next = (totals.get(blk.category_id) ?? 0) + blk.duration_sec;
    totals.set(blk.category_id, next);
    if (next > bestSec) {
      bestSec = next;
      bestId = blk.category_id;
    }
  }
  return bestId;
}

/**
 * Zoom-Linked Adaptive Visual Consolidation:
 * At overview / standard zoom scales, rapidly alternating short activity blocks across categories
 * are consolidated into clean full-width session cards (preserving multi-color category ratios,
 * app icons, and full step histories). As the user zooms in, they seamlessly unpack into
 * individual blocks.
 */
export function consolidateTimelineBlocks(
  blocks: TimelineBlock[],
  pxPerHour: number,
  options: ConsolidateOptions,
): DisplayTimelineBlock[] {
  if (blocks.length === 0) return [];

  const { mode, mutedCategories } = options;
  const thresholdPx = consolidationThresholdPx(pxPerHour, mode);
  if (thresholdPx <= 0) {
    return blocks.map(wrapSingleBlock);
  }

  const maxGapMs =
    options.baseMaxGapMs ??
    (pxPerHour < 45 ? 6 * 60_000 : pxPerHour >= 160 ? 90_000 : 3 * 60_000);
  const softMaxSpanMs =
    options.softMaxSpanMs ??
    (mode === "week"
      ? pxPerHour < 42
        ? 210 * 60_000
        : 180 * 60_000
      : pxPerHour < 42
        ? 210 * 60_000
        : 150 * 60_000);
  // Never absorb a genuinely long session (>= 20m day / 25m week) across a different category
  const crossCatAbsorbMaxMs = mode === "week" ? 25 * 60_000 : 20 * 60_000;

  const sorted = [...blocks].sort((a, b) => a.start_at - b.start_at || a.end_at - b.end_at);
  const result: DisplayTimelineBlock[] = [];
  let acc: TimelineBlock[] = [];
  let accStart = 0;
  let accEnd = 0;

  const flushAcc = () => {
    if (acc.length === 0) return;
    result.push(mergeSourceBlocks(acc));
    acc = [];
  };

  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];

    // Idle and gap blocks act as hard chronological boundaries
    if (cur.kind !== "activity") {
      flushAcc();
      result.push(wrapSingleBlock(cur));
      continue;
    }

    if (acc.length === 0) {
      acc = [cur];
      accStart = cur.start_at;
      accEnd = cur.end_at;
      continue;
    }

    const accMuted = mutedCategories.has(dominantCategoryOf(acc));
    const curMuted = mutedCategories.has(cur.category_id);
    const gap = cur.start_at - accEnd;
    const overlaps = cur.start_at < accEnd;
    const combinedSpan = Math.max(accEnd, cur.end_at) - accStart;
    const accDurMs = Math.max(0, accEnd - accStart);
    const curDurMs = Math.max(0, cur.end_at - cur.start_at);
    const accRawH = (accDurMs / 3_600_000) * pxPerHour;
    const curRawH = (curDurMs / 3_600_000) * pxPerHour;
    const sameDominantCat = dominantCategoryOf(acc) === cur.category_id;

    let shouldMerge = false;
    if (accMuted === curMuted && gap <= maxGapMs && combinedSpan <= softMaxSpanMs) {
      if (overlaps || sameDominantCat) {
        shouldMerge = true;
      } else if (accRawH < thresholdPx && accDurMs <= crossCatAbsorbMaxMs && curDurMs <= crossCatAbsorbMaxMs) {
        shouldMerge = true;
      } else if (accRawH < thresholdPx && accDurMs <= crossCatAbsorbMaxMs && curRawH >= thresholdPx) {
        // Tiny leading fragment can fold into the immediate next block if close
        shouldMerge = gap <= 60_000;
      } else if (curRawH < thresholdPx && curDurMs <= crossCatAbsorbMaxMs) {
        // Avoid stealing a short block from an immediate next same-category major block
        const next = sorted[i + 1];
        const belongsToNext =
          next &&
          next.kind === "activity" &&
          next.category_id === cur.category_id &&
          next.start_at - cur.end_at <= maxGapMs &&
          ((next.end_at - next.start_at) / 3_600_000) * pxPerHour >= thresholdPx;
        if (!belongsToNext) {
          shouldMerge = true;
        }
      }
    }

    if (shouldMerge) {
      acc.push(cur);
      accEnd = Math.max(accEnd, cur.end_at);
    } else {
      flushAcc();
      acc = [cur];
      accStart = cur.start_at;
      accEnd = cur.end_at;
    }
  }

  flushAcc();
  return result;
}

/**
 * Build a crisp vertical multi-color proportional gradient CSS value for a block's left accent bar.
 */
export function buildAccentStripeBackground(
  breakdown: CategorySegment[],
  fallbackColor: string,
): string {
  if (!breakdown || breakdown.length <= 1) {
    return categoryAccent(breakdown?.[0]?.category_color || fallbackColor);
  }
  const visible = breakdown.slice(0, 5);
  const total = visible.reduce((sum, seg) => sum + Math.max(1, seg.duration_sec), 0);
  const stops: string[] = [];
  let cursor = 0;
  for (let i = 0; i < visible.length; i++) {
    const seg = visible[i];
    const pct = i === visible.length - 1 ? 100 - cursor : Math.max(5, (seg.duration_sec / total) * 100);
    const nextCursor = Math.min(100, cursor + pct);
    stops.push(`${categoryAccent(seg.category_color)} ${cursor.toFixed(1)}% ${nextCursor.toFixed(1)}%`);
    cursor = nextCursor;
  }
  return `linear-gradient(to bottom, ${stops.join(", ")})`;
}

/**
 * Aggregate top apps/sites across all activity blocks of a single day (used in Week day headers).
 */
export function computeDayTopApps(blocks: TimelineBlock[], limit = 4): DayTopAppSummary[] {
  const map = new Map<string, DayTopAppSummary>();
  let totalSec = 0;

  for (const blk of blocks) {
    if (blk.kind !== "activity") continue;
    for (const it of blk.items ?? []) {
      const dur = Math.max(1, it.duration_sec);
      totalSec += dur;
      const existing = map.get(it.entity_key);
      if (existing) {
        existing.duration_sec += dur;
      } else {
        map.set(it.entity_key, {
          entity_key: it.entity_key,
          display_name: it.display_name,
          entity_type: it.entity_type,
          browser_family: it.browser_family,
          brand_color: it.brand_color,
          category_color: it.category_color || blk.category_color,
          duration_sec: dur,
          share_pct: 0,
        });
      }
    }
  }

  const denom = Math.max(1, totalSec);
  return Array.from(map.values())
    .sort((a, b) => b.duration_sec - a.duration_sec)
    .slice(0, limit)
    .map((item) => ({
      ...item,
      share_pct: Math.max(1, Math.round((item.duration_sec / denom) * 100)),
    }));
}

/**
 * Find the currently selected display block even if zooming caused it to consolidate or unpack.
 */
export function findMatchingDisplayBlock(
  displayBlocks: DisplayTimelineBlock[],
  selectedKey: string | null,
  selectedSourceKeys?: string[],
): DisplayTimelineBlock | null {
  if (!selectedKey) return null;
  const exact = displayBlocks.find((b) => b.block_key === selectedKey);
  if (exact) return exact;

  // Was a single block consolidated into a composite card?
  const container = displayBlocks.find((b) =>
    b.sourceBlocks.some((src) => src.block_key === selectedKey),
  );
  if (container) return container;

  // Was a consolidated block unpacked into its individual source blocks?
  if (selectedSourceKeys && selectedSourceKeys.length > 0) {
    const keySet = new Set(selectedSourceKeys);
    let best: DisplayTimelineBlock | null = null;
    for (const cand of displayBlocks) {
      if (cand.sourceBlocks.some((src) => keySet.has(src.block_key))) {
        if (!best || cand.duration_sec > best.duration_sec) {
          best = cand;
        }
      }
    }
    if (best) return best;
  }

  return null;
}

interface PlacedInternal<T extends TimelineBlock> {
  block: T;
  trueTop: number;
  top: number;
  height: number;
  bottom: number;
  lane: number;
  isShort: boolean;
  isShifted: boolean;
}

/**
 * Deterministic Zero-Overlap Layout Solver (inspired by Solidtime's assignColumns
 * + transitive overlap clustering, upgraded to operate on VISUAL bounding boxes
 * so short 1-3 minute blocks NEVER paint over each other!).
 */
export function layoutTimelineBlocks<T extends TimelineBlock = DisplayTimelineBlock>(
  blocks: T[],
  visibleStartMs: number,
  visibleEndMs: number,
  pxPerHour: number,
  options: {
    minActivityHeight: number;
    minBreakHeight: number;
    verticalGap: number;
    maxLanes: number;
    /** When true (narrow week columns), clip short blocks cleanly before splitting */
    preferExactHeightBeforeSplit?: boolean;
  },
): PositionedTimelineBlock<T>[] {
  const pxPerMin = pxPerHour / 60;
  const stageHeight = ((visibleEndMs - visibleStartMs) / 60_000) * pxPerMin;

  // Clip & sort chronologically (earliest start, then longest duration first)
  const visible = blocks
    .filter((b) => b.end_at > visibleStartMs && b.start_at < visibleEndMs)
    .sort((a, b) => {
      if (a.start_at !== b.start_at) return a.start_at - b.start_at;
      return b.end_at - b.start_at - (a.end_at - a.start_at);
    });

  if (visible.length === 0) return [];

  const {
    minActivityHeight,
    minBreakHeight,
    verticalGap,
    maxLanes,
    preferExactHeightBeforeSplit = false,
  } = options;

  // Precompute raw geometries
  const rawItems = visible.map((block) => {
    const cs = Math.max(visibleStartMs, block.start_at);
    const ce = Math.min(visibleEndMs, block.end_at);
    const trueTop = ((cs - visibleStartMs) / 60_000) * pxPerMin;
    const rawH = ((ce - cs) / 60_000) * pxPerMin;
    return { block, trueTop, rawH };
  });

  // Lane bottom tracker (in visual px)
  const laneBottoms: number[] = [];
  const placed: PlacedInternal<T>[] = [];

  for (let i = 0; i < rawItems.length; i++) {
    const { block, trueTop, rawH } = rawItems[i];
    const isBreak = block.kind !== "activity";
    const nextTrueTop = i + 1 < rawItems.length ? rawItems[i + 1].trueTop : stageHeight;
    const headroom = Math.max(0, nextTrueTop - trueTop - verticalGap);

    let height: number;
    if (isBreak) {
      // Breaks never visually expand past available headroom into an activity card
      const target = Math.max(minBreakHeight, rawH - verticalGap);
      height = Math.max(6, Math.min(target, Math.max(rawH - verticalGap, headroom)));
    } else if (preferExactHeightBeforeSplit) {
      // On narrow 7-day week columns, expand up to minActivityHeight only when headroom permits,
      // otherwise keep a compact legible pill (>= 14px) and let 2-lane solver separate collisions
      const desired = Math.max(minActivityHeight, rawH - verticalGap);
      height =
        headroom >= minActivityHeight
          ? desired
          : Math.max(14, Math.min(desired, Math.max(rawH - verticalGap, 15)));
    } else {
      // In day view, if a tiny fragment sits right before another block, prefer clean tight fit
      // before jumping to multiple horizontal columns whenever headroom >= 20px
      const desired = Math.max(minActivityHeight, rawH - verticalGap);
      if (headroom >= 20 && headroom < desired) {
        height = Math.max(20, headroom);
      } else {
        height = desired;
      }
    }

    // Clamp bottom cleanly inside canvas
    if (trueTop + height > stageHeight) {
      height = Math.max(10, stageHeight - trueTop);
    }

    // Find first lane with zero visual overlap
    let chosenLane = -1;
    for (let c = 0; c < laneBottoms.length; c++) {
      if (laneBottoms[c] <= trueTop + 0.25) {
        chosenLane = c;
        break;
      }
    }

    let placedTop = trueTop;
    let isShifted = false;

    if (chosenLane !== -1) {
      laneBottoms[chosenLane] = placedTop + height + verticalGap;
    } else if (laneBottoms.length < maxLanes) {
      chosenLane = laneBottoms.length;
      laneBottoms.push(placedTop + height + verticalGap);
    } else {
      // Extreme dense burst (> maxLanes concurrent visual boxes):
      // Cascade cleanly below the earliest-finishing lane so ZERO overlap occurs!
      let bestLane = 0;
      let minBottom = laneBottoms[0];
      for (let c = 1; c < laneBottoms.length; c++) {
        if (laneBottoms[c] < minBottom) {
          minBottom = laneBottoms[c];
          bestLane = c;
        }
      }
      chosenLane = bestLane;
      placedTop = Math.max(trueTop, minBottom);
      isShifted = placedTop - trueTop > 1;
      // Keep long blocks anchored to their true chronological end time so they
      // never cascade downward into unrelated later blocks (e.g. next hour's break).
      if (isShifted && !isBreak && rawH >= minActivityHeight + 12) {
        const trueBottom = trueTop + Math.max(minActivityHeight, rawH - verticalGap);
        height = Math.max(minActivityHeight, trueBottom - placedTop);
      }
      laneBottoms[chosenLane] = placedTop + height + verticalGap;
    }

    placed.push({
      block,
      trueTop,
      top: placedTop,
      height,
      bottom: placedTop + height + verticalGap,
      lane: chosenLane,
      isShort: height < 34 || rawH < 24,
      isShifted,
    });
  }

  // Group transitively overlapping visual intervals so each cluster shares exact column count
  const visited = new Uint8Array(placed.length);
  const result: PositionedTimelineBlock<T>[] = [];

  for (let i = 0; i < placed.length; i++) {
    if (visited[i]) continue;
    const cluster: PlacedInternal<T>[] = [placed[i]];
    visited[i] = 1;

    let expanded = true;
    while (expanded) {
      expanded = false;
      for (let j = 0; j < placed.length; j++) {
        if (visited[j]) continue;
        const cand = placed[j];
        for (const member of cluster) {
          if (cand.top < member.bottom - 0.25 && cand.bottom > member.top + 0.25) {
            cluster.push(cand);
            visited[j] = 1;
            expanded = true;
            break;
          }
        }
      }
    }

    let maxLane = 0;
    for (const item of cluster) {
      if (item.lane > maxLane) maxLane = item.lane;
    }
    const totalCols = maxLane + 1;

    // Expand each block rightward across any unused lanes during its exact [top, bottom] interval
    for (const item of cluster) {
      let colSpan = 1;
      for (let nextLane = item.lane + 1; nextLane < totalCols; nextLane++) {
        const blocked = cluster.some(
          (other) =>
            other !== item &&
            other.lane === nextLane &&
            other.top < item.bottom - 0.5 &&
            other.bottom > item.top + 0.5,
        );
        if (blocked) break;
        colSpan += 1;
      }

      result.push({
        block: item.block,
        trueTop: item.trueTop,
        top: item.top,
        height: item.height,
        lane: item.lane,
        colSpan,
        totalCols,
        isShort: item.isShort,
        isShifted: item.isShifted,
      });
    }
  }

  result.sort((a, b) => a.top - b.top || a.lane - b.lane);
  return result;
}
