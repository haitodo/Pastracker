import { shiftIsoDate } from "../dates";

export interface ChartPadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface ChartPoint {
  index: number;
  value: number;
  x: number;
  y: number;
}

export interface ChartGeometry {
  points: ChartPoint[];
  linePath: string;
  areaPath: string;
  lastPoint: ChartPoint | null;
  hasActivity: boolean;
  scaleMax: number;
  plotLeft: number;
  plotRight: number;
  plotTop: number;
  plotBottom: number;
}

export interface TrendStats {
  totalSec: number;
  activeDays: number;
  maxSec: number;
  latestSec: number;
  avgActiveSec: number;
  avgAllSec: number;
  /** Recent-half vs earlier-half percentage change, or null when comparison is not meaningful. */
  momentumPct: number | null;
}

const NICE_DURATION_CEILINGS_SEC = [
  60, // 1m
  120, // 2m
  240, // 4m
  360, // 6m
  600, // 10m
  1200, // 20m
  1800, // 30m
  2400, // 40m
  3600, // 1h
  5400, // 1h30m
  7200, // 2h
  10800, // 3h
  14400, // 4h
  21600, // 6h
  28800, // 8h
  43200, // 12h
  57600, // 16h
  86400, // 24h
] as const;

const WEEKDAYS_JA = ["日", "月", "火", "水", "木", "金", "土"] as const;

function fmtCoord(n: number): string {
  return Number.isFinite(n) ? n.toFixed(2) : "0";
}

/**
 * Picks a clean, human-readable duration ceiling (with subtle headroom)
 * so Y-axis midpoint and top ticks divide cleanly (e.g. 2h / 1h / 0m).
 */
export function computeNiceDurationMax(rawMaxSec: number): number {
  if (!Number.isFinite(rawMaxSec) || rawMaxSec <= 0) return 3600;
  const target = rawMaxSec * 1.1;
  for (const step of NICE_DURATION_CEILINGS_SEC) {
    if (step >= target) return step;
  }
  return Math.ceil(target / 7200) * 7200;
}

/**
 * Compact tabular duration formatter tailored for right-aligned chart Y-axis ticks.
 */
export function formatAxisDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s === 0) return "0m";
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  if (h > 0 && m === 60) return `${h + 1}h`;
  if (h > 0 && m > 0) return `${h}h${m}m`;
  if (h > 0) return `${h}h`;
  return `${Math.round(s / 60)}m`;
}

/**
 * Builds crisp linear stock-chart SVG paths (line + vertical-gradient area)
 * for any series length, including empty, single-point, constant, and all-zero series.
 */
export function buildChartGeometry(
  rawValues: ReadonlyArray<number>,
  width: number,
  height: number,
  padding: ChartPadding,
  options?: {
    /** Fixed Y-axis ceiling (used by the labeled detail chart). */
    scaleMax?: number;
    /** Gently lift floor on always-active sparklines so small daily moves remain vivid. */
    compressSparklineFloor?: boolean;
  },
): ChartGeometry {
  const values = rawValues.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const plotLeft = padding.left;
  const plotRight = Math.max(plotLeft + 1, width - padding.right);
  const plotTop = padding.top;
  const plotBottom = Math.max(plotTop + 1, height - padding.bottom);
  const plotWidth = plotRight - plotLeft;
  const plotHeight = plotBottom - plotTop;

  if (values.length === 0) {
    return {
      points: [],
      linePath: "",
      areaPath: "",
      lastPoint: null,
      hasActivity: false,
      scaleMax: options?.scaleMax ?? 3600,
      plotLeft,
      plotRight,
      plotTop,
      plotBottom,
    };
  }

  let rawMax = 0;
  let rawMin = Number.POSITIVE_INFINITY;
  for (const v of values) {
    if (v > rawMax) rawMax = v;
    if (v < rawMin) rawMin = v;
  }

  const hasActivity = rawMax > 0;
  const explicitMax = options?.scaleMax;
  const scaleMax =
    explicitMax && explicitMax > 0
      ? explicitMax
      : hasActivity
        ? rawMax / 0.88
        : 3600;

  let floor = 0;
  let ceil = scaleMax;
  if (!explicitMax && options?.compressSparklineFloor && hasActivity && rawMin > 0 && rawMax > rawMin) {
    // Keep zero-activity days anchored at bottom while giving everyday apps a crisp silhouette.
    floor = rawMin * 0.72;
    ceil = rawMax + (rawMax - floor) * 0.14;
  }

  const mapY = (v: number): number => {
    if (!hasActivity) return plotBottom;
    if (!explicitMax && rawMin === rawMax) {
      return plotBottom - plotHeight * 0.58;
    }
    const span = Math.max(1e-6, ceil - floor);
    const ratio = Math.min(1, Math.max(0, (v - floor) / span));
    return plotBottom - ratio * plotHeight;
  };

  if (values.length === 1) {
    const y = mapY(values[0]);
    const pt: ChartPoint = { index: 0, value: values[0], x: plotRight, y };
    const linePath = `M ${fmtCoord(plotLeft)} ${fmtCoord(y)} L ${fmtCoord(plotRight)} ${fmtCoord(y)}`;
    const areaPath = hasActivity
      ? `${linePath} L ${fmtCoord(plotRight)} ${fmtCoord(plotBottom)} L ${fmtCoord(plotLeft)} ${fmtCoord(plotBottom)} Z`
      : "";
    return {
      points: [pt],
      linePath,
      areaPath,
      lastPoint: pt,
      hasActivity,
      scaleMax,
      plotLeft,
      plotRight,
      plotTop,
      plotBottom,
    };
  }

  const denom = values.length - 1;
  const points: ChartPoint[] = values.map((value, index) => ({
    index,
    value,
    x: plotLeft + (index / denom) * plotWidth,
    y: mapY(value),
  }));

  const linePath = buildPolylinePath(points);
  const areaPath = hasActivity ? buildAreaPath(points, plotBottom) : "";

  return {
    points,
    linePath,
    areaPath,
    lastPoint: points[points.length - 1] ?? null,
    hasActivity,
    scaleMax,
    plotLeft,
    plotRight,
    plotTop,
    plotBottom,
  };
}

export function buildPolylinePath(points: ReadonlyArray<ChartPoint>): string {
  if (points.length === 0) return "";
  return points
    .map((p, i) => `${i === 0 ? "M" : "L"} ${fmtCoord(p.x)} ${fmtCoord(p.y)}`)
    .join(" ");
}

export function buildAreaPath(points: ReadonlyArray<ChartPoint>, plotBottom: number): string {
  if (points.length < 2) return "";
  const first = points[0];
  const last = points[points.length - 1];
  return `${buildPolylinePath(points)} L ${fmtCoord(last.x)} ${fmtCoord(plotBottom)} L ${fmtCoord(first.x)} ${fmtCoord(plotBottom)} Z`;
}

/**
 * Computes summary metrics and half-over-half momentum for the visible window.
 */
export function computeTrendStats(rawValues: ReadonlyArray<number>): TrendStats {
  const values = rawValues.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  let totalSec = 0;
  let activeDays = 0;
  let maxSec = 0;

  for (const v of values) {
    totalSec += v;
    if (v > 0) activeDays += 1;
    if (v > maxSec) maxSec = v;
  }

  const latestSec = values.length > 0 ? values[values.length - 1] : 0;
  const avgActiveSec = activeDays > 0 ? Math.round(totalSec / activeDays) : 0;
  const avgAllSec = values.length > 0 ? Math.round(totalSec / values.length) : 0;

  let momentumPct: number | null = null;
  if (values.length >= 4) {
    const split = Math.floor(values.length / 2);
    const prevSlice = values.slice(0, split);
    const currSlice = values.slice(split);
    const prevAvg = prevSlice.reduce((a, b) => a + b, 0) / prevSlice.length;
    const currAvg = currSlice.reduce((a, b) => a + b, 0) / currSlice.length;
    if (prevAvg > 0) {
      momentumPct = Math.round(((currAvg - prevAvg) / prevAvg) * 100);
    }
  }

  return {
    totalSec,
    activeDays,
    maxSec,
    latestSec,
    avgActiveSec,
    avgAllSec,
    momentumPct,
  };
}

/**
 * Computes ISO dates (oldest -> anchorDate) aligned with each index of a trailing daily series.
 */
export function buildSeriesDates(count: number, anchorIsoDate: string): string[] {
  if (count <= 0) return [];
  const dates: string[] = [];
  for (let i = 0; i < count; i += 1) {
    dates.push(shiftIsoDate(anchorIsoDate, i - (count - 1)));
  }
  return dates;
}

export function formatShortMonthDay(iso: string): string {
  const parts = iso.split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) return iso;
  return `${parts[1]}/${parts[2]}`;
}

export function formatShortDateWithWeekdayJa(iso: string): string {
  const parts = iso.split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) return iso;
  const [y, m, d] = parts;
  const dt = new Date(Date.UTC(y, m - 1, d));
  const wd = WEEKDAYS_JA[dt.getUTCDay()] ?? "";
  return `${m}/${d}（${wd}）`;
}

/**
 * Selects evenly spaced X-axis tick indices that never crowd narrow inspector widths.
 */
export function computeXTickIndices(count: number, plotWidth: number): number[] {
  if (count <= 0) return [];
  if (count === 1) return [0];
  const last = count - 1;
  if (count === 2) return [0, last];

  const desiredTicks = plotWidth < 210 ? 3 : 4;
  const set = new Set<number>([0, last]);
  for (let t = 1; t < desiredTicks - 1; t += 1) {
    const idx = Math.round((t * last) / (desiredTicks - 1));
    set.add(idx);
  }
  return Array.from(set).sort((a, b) => a - b);
}

/**
 * Maps a pointer X coordinate inside the SVG to the nearest plotted point index.
 */
export function findNearestPointIndex(
  svgX: number,
  points: ReadonlyArray<ChartPoint>,
): number | null {
  if (points.length === 0) return null;
  if (points.length === 1) return 0;
  let bestIdx = 0;
  let bestDist = Math.abs(svgX - points[0].x);
  for (let i = 1; i < points.length; i += 1) {
    const dist = Math.abs(svgX - points[i].x);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function formatSignedPct(pct: number): string {
  if (pct > 0) return `+${pct}%`;
  return `${pct}%`;
}
