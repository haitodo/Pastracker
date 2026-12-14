import type { TimelineBlock } from "../../types";

export interface PositionedTimelineBlock {
  block: TimelineBlock;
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

/**
 * Compute a tight visible hour window around actual blocks (plus "now" on today),
 * eliminating empty sleeping hours while keeping at least 8 hours of context.
 */
export function computeActiveHourRange(
  dayStartMs: number,
  blocksList: TimelineBlock[][],
  nowMs?: number | null,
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
    // Default working day window (08:00..21:00 if cutoff=04:00 -> offset 4..17)
    return { startHourOffset: 4, endHourOffset: 17 };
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

interface PlacedInternal {
  block: TimelineBlock;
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
export function layoutTimelineBlocks(
  blocks: TimelineBlock[],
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
): PositionedTimelineBlock[] {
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
  const placed: PlacedInternal[] = [];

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
      // otherwise keep a compact legible pill (>= 12px) and let 2-lane solver separate collisions
      const desired = Math.max(minActivityHeight, rawH - verticalGap);
      height =
        headroom >= minActivityHeight
          ? desired
          : Math.max(11, Math.min(desired, Math.max(rawH - verticalGap, 13)));
    } else {
      height = Math.max(minActivityHeight, rawH - verticalGap);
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
  const result: PositionedTimelineBlock[] = [];

  for (let i = 0; i < placed.length; i++) {
    if (visited[i]) continue;
    const cluster: PlacedInternal[] = [placed[i]];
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
    // (Google Calendar / Solidtime polish so long blocks & breaks never stay artificially narrow!)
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
