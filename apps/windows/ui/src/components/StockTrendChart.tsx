import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { currentLogicalDate, DEFAULT_DAY_CUTOFF_HOUR } from "../dates";
import { formatDuration } from "../types";
import {
  buildAreaPath,
  buildChartGeometry,
  buildPolylinePath,
  buildSeriesDates,
  computeNiceDurationMax,
  computeTrendStats,
  computeXTickIndices,
  findNearestPointIndex,
  formatAxisDuration,
  formatShortDateWithWeekdayJa,
  formatShortMonthDay,
  formatSignedPct,
} from "./stockChartMath";

export type ChartRangeDays = 7 | 14 | 30;

const RANGE_OPTIONS: ReadonlyArray<{ days: ChartRangeDays; label: string }> = [
  { days: 7, label: "7日" },
  { days: 14, label: "14日" },
  { days: 30, label: "30日" },
];

const SPARKLINE_PADDING = { top: 4, right: 6, bottom: 4, left: 3 } as const;
const DETAIL_PLOT_HEIGHT = 132;
const DETAIL_PADDING = { top: 12, right: 44, bottom: 22, left: 6 } as const;
const DEFAULT_DETAIL_WIDTH = 360;

function sanitizeSvgId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "");
}

export interface StockSparklineProps {
  values: ReadonlyArray<number>;
  selected?: boolean;
  width?: number;
  height?: number;
  ariaLabel?: string;
}

/**
 * Compact watchlist-style stock sparkline with linear stroke,
 * soft vertical area gradient, and latest-point terminal dot.
 */
export function StockSparkline({
  values,
  selected = false,
  width = 112,
  height = 28,
  ariaLabel = "過去14日間の推移",
}: StockSparklineProps) {
  const reactId = useId();
  const gradId = `spg-${sanitizeSvgId(reactId)}`;

  const geometry = useMemo(
    () =>
      buildChartGeometry(values, width, height, SPARKLINE_PADDING, {
        compressSparklineFloor: true,
      }),
    [values, width, height],
  );

  const stats = useMemo(() => computeTrendStats(values), [values]);
  const tooltipText = geometry.hasActivity
    ? `${ariaLabel}: 合計 ${formatDuration(stats.totalSec)} · 最新 ${formatDuration(stats.latestSec)} · 最大 ${formatDuration(stats.maxSec)}`
    : `${ariaLabel}: 記録なし`;

  const last = geometry.lastPoint;

  return (
    <svg
      className={`stock-sparkline${selected ? " is-selected" : ""}${geometry.hasActivity ? "" : " is-empty"}`}
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      role="img"
      aria-label={ariaLabel}
    >
      <title>{tooltipText}</title>
      {geometry.hasActivity && (
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" className="stock-grad-top" />
            <stop offset="58%" className="stock-grad-mid" />
            <stop offset="100%" className="stock-grad-bottom" />
          </linearGradient>
        </defs>
      )}

      {/* Subtle floor hairline anchoring the sparkline */}
      <line
        className="stock-spark-baseline"
        x1={geometry.plotLeft}
        y1={geometry.plotBottom}
        x2={geometry.plotRight}
        y2={geometry.plotBottom}
        shapeRendering="crispEdges"
      />

      {geometry.hasActivity ? (
        <>
          {geometry.areaPath && (
            <path
              className="stock-area"
              d={geometry.areaPath}
              fill={`url(#${gradId})`}
              shapeRendering="geometricPrecision"
            />
          )}
          {geometry.linePath && (
            <path
              className="stock-spark-line"
              d={geometry.linePath}
              fill="none"
              strokeLinecap="round"
              strokeLinejoin="round"
              shapeRendering="geometricPrecision"
            />
          )}
          {last && (
            <g className="stock-terminal-dot">
              <circle className="stock-dot-halo" cx={last.x} cy={last.y} r={4.8} />
              <circle className="stock-dot-core" cx={last.x} cy={last.y} r={2.5} />
            </g>
          )}
        </>
      ) : (
        last && (
          <circle
            className="stock-dot-muted"
            cx={last.x}
            cy={last.y}
            r={1.9}
          />
        )
      )}
    </svg>
  );
}

export interface StockTrendChartProps {
  values: ReadonlyArray<number>;
  activeDays30d?: number;
  avgDaily30dSec?: number;
  dayCutoffHour?: number;
  anchorDate?: string;
  /** Changing this value resets active hover/scrub state without appearing in DOM. */
  entityResetKey?: string;
}

/**
 * Interactive stock-terminal style trend chart for the Detail Inspector.
 * Features linear price line, vertical fade area fill, terminal live dot,
 * hairline grid + average reference, right Y-axis ticks, range switcher (7D/14D/30D),
 * and smooth pointer/keyboard crosshair scrubbing with TradingView-style axis tags.
 */
export function StockTrendChart({
  values,
  activeDays30d,
  avgDaily30dSec,
  dayCutoffHour = DEFAULT_DAY_CUTOFF_HOUR,
  anchorDate,
  entityResetKey,
}: StockTrendChartProps) {
  const reactId = useId();
  const gradId = `dtg-${sanitizeSvgId(reactId)}`;
  const plotWrapRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  const [range, setRange] = useState<ChartRangeDays>(30);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [chartWidth, setChartWidth] = useState<number>(DEFAULT_DETAIL_WIDTH);

  useEffect(() => {
    setHoverIndex(null);
  }, [entityResetKey, range]);

  useEffect(() => {
    const el = plotWrapRef.current;
    if (!el) return;

    const update = (w: number) => {
      const next = Math.max(200, Math.round(w));
      setChartWidth((prev) => (prev === next ? prev : next));
    };

    const rect = el.getBoundingClientRect();
    if (rect.width > 0) update(rect.width);

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) update(entry.contentRect.width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const slicedValues = useMemo(() => {
    if (values.length <= range) return values;
    return values.slice(values.length - range);
  }, [values, range]);

  const resolvedAnchorDate = anchorDate ?? currentLogicalDate(dayCutoffHour);

  const dates = useMemo(
    () => buildSeriesDates(slicedValues.length, resolvedAnchorDate),
    [slicedValues.length, resolvedAnchorDate],
  );

  const stats = useMemo(() => computeTrendStats(slicedValues), [slicedValues]);
  const displayActiveDays =
    range === 30 && typeof activeDays30d === "number" ? activeDays30d : stats.activeDays;
  const displayAvgSec =
    range === 30 && typeof avgDaily30dSec === "number" ? avgDaily30dSec : stats.avgActiveSec;

  const niceMax = useMemo(() => computeNiceDurationMax(stats.maxSec), [stats.maxSec]);

  const geometry = useMemo(
    () =>
      buildChartGeometry(slicedValues, chartWidth, DETAIL_PLOT_HEIGHT, DETAIL_PADDING, {
        scaleMax: niceMax,
      }),
    [slicedValues, chartWidth, niceMax],
  );

  const clampedHoverIndex =
    hoverIndex !== null && hoverIndex >= 0 && hoverIndex < geometry.points.length
      ? hoverIndex
      : null;

  const activePoint = clampedHoverIndex !== null ? geometry.points[clampedHoverIndex] : null;
  const activeDate = clampedHoverIndex !== null ? (dates[clampedHoverIndex] ?? "") : "";
  const isHoveringLast =
    clampedHoverIndex !== null && clampedHoverIndex === geometry.points.length - 1;

  // Split paths during active scrubbing so historical segment up to cursor pops crisply
  const splitPaths = useMemo(() => {
    if (clampedHoverIndex === null || geometry.points.length < 2) return null;
    const leftPts = geometry.points.slice(0, clampedHoverIndex + 1);
    const rightPts = geometry.points.slice(clampedHoverIndex);
    return {
      leftLine: buildPolylinePath(leftPts),
      leftArea: geometry.hasActivity ? buildAreaPath(leftPts, geometry.plotBottom) : "",
      rightLine: buildPolylinePath(rightPts),
      rightArea: geometry.hasActivity ? buildAreaPath(rightPts, geometry.plotBottom) : "",
    };
  }, [clampedHoverIndex, geometry]);

  const xTickIndices = useMemo(
    () => computeXTickIndices(slicedValues.length, geometry.plotRight - geometry.plotLeft),
    [slicedValues.length, geometry.plotRight, geometry.plotLeft],
  );

  const plotHeight = geometry.plotBottom - geometry.plotTop;
  const midY = geometry.plotTop + plotHeight / 2;

  const avgY =
    geometry.hasActivity && displayAvgSec > 0
      ? geometry.plotBottom - (Math.min(niceMax, displayAvgSec) / niceMax) * plotHeight
      : null;

  const updateHoverFromClientX = (clientX: number) => {
    const svg = svgRef.current;
    if (!svg || geometry.points.length === 0) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((clientX - rect.left) / rect.width) * chartWidth;
    const idx = findNearestPointIndex(svgX, geometry.points);
    if (idx !== null) setHoverIndex(idx);
  };

  const handlePointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    updateHoverFromClientX(e.clientX);
  };

  const handlePointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    updateHoverFromClientX(e.clientX);
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const count = geometry.points.length;
    if (count === 0) return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setHoverIndex((prev) => (prev === null ? count - 1 : Math.max(0, prev - 1)));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setHoverIndex((prev) => (prev === null ? 0 : Math.min(count - 1, prev + 1)));
    } else if (e.key === "Home") {
      e.preventDefault();
      setHoverIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setHoverIndex(count - 1);
    } else if (e.key === "Escape") {
      setHoverIndex(null);
    }
  };

  // Compute readout delta pill
  let deltaLabel: string | null = null;
  let deltaTone: "up" | "down" | "flat" = "flat";
  let deltaTitle = "";

  if (activePoint) {
    if (displayAvgSec > 0) {
      const diffPct = Math.round(((activePoint.value - displayAvgSec) / displayAvgSec) * 100);
      deltaLabel = `${diffPct > 0 ? "▲" : diffPct < 0 ? "▼" : "—"} ${formatSignedPct(diffPct)}`;
      deltaTone = diffPct > 0 ? "up" : diffPct < 0 ? "down" : "flat";
      deltaTitle = "稼働日平均との比較";
    }
  } else if (stats.momentumPct !== null) {
    const pct = stats.momentumPct;
    deltaLabel = `${pct > 0 ? "▲" : pct < 0 ? "▼" : "—"} ${formatSignedPct(pct)}`;
    deltaTone = pct > 0 ? "up" : pct < 0 ? "down" : "flat";
    deltaTitle = `過去${range}日間の前半比`;
  }

  const readoutPrimary = formatDuration(activePoint ? activePoint.value : stats.latestSec);
  const readoutDateLabel = activePoint
    ? isHoveringLast
      ? `今日 · ${formatShortDateWithWeekdayJa(activeDate)}`
      : formatShortDateWithWeekdayJa(activeDate)
    : "最新（今日）";

  // Clamp live pill coordinates inside SVG bounds
  const yPillHeight = 15;
  const yPillY = activePoint
    ? Math.max(
        geometry.plotTop,
        Math.min(geometry.plotBottom - yPillHeight, activePoint.y - yPillHeight / 2),
      )
    : 0;
  const yPillX = geometry.plotRight + 4;
  const yPillW = Math.max(36, chartWidth - yPillX - 2);

  const xPillW = isHoveringLast ? 34 : 42;
  const xPillX = activePoint
    ? Math.max(
        geometry.plotLeft,
        Math.min(geometry.plotRight - xPillW, activePoint.x - xPillW / 2),
      )
    : 0;

  const lastPoint = geometry.lastPoint;

  return (
    <section className="stock-chart-card" aria-label={`過去${range}日間の推移チャート`}>
      <div className="stock-chart-head">
        <span className="stock-chart-title">過去{range}日間の推移</span>
        <div className="segmented stock-range-seg" role="group" aria-label="チャート期間">
          {RANGE_OPTIONS.map((opt) => (
            <button
              key={opt.days}
              type="button"
              className="seg-btn"
              aria-pressed={range === opt.days}
              onClick={() => setRange(opt.days)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="stock-chart-readout">
        <div className="stock-chart-quote">
          <span className="stock-chart-primary tabular">{readoutPrimary}</span>
          <span className="stock-chart-date tabular">{readoutDateLabel}</span>
          {deltaLabel && (
            <span
              className={`stock-delta-pill ${deltaTone} tabular`}
              title={deltaTitle}
            >
              {deltaLabel}
            </span>
          )}
        </div>
        <div className="stock-chart-stats tabular">
          <span>
            {displayActiveDays}日
          </span>
          <span aria-hidden="true">·</span>
          <span>平均 {formatDuration(displayAvgSec)}</span>
          <span aria-hidden="true">·</span>
          <span>最大 {formatDuration(stats.maxSec)}</span>
        </div>
      </div>

      <div
        ref={plotWrapRef}
        className="stock-chart-plot"
        tabIndex={0}
        role="group"
        aria-label={`過去${range}日間の日次利用時間推移（左右キーで日付を移動）`}
        onKeyDown={handleKeyDown}
        onBlur={() => setHoverIndex(null)}
      >
        <svg
          ref={svgRef}
          className="stock-chart-svg"
          viewBox={`0 0 ${chartWidth} ${DETAIL_PLOT_HEIGHT}`}
          width="100%"
          height={DETAIL_PLOT_HEIGHT}
          onPointerMove={handlePointerMove}
          onPointerDown={handlePointerDown}
          onPointerLeave={() => setHoverIndex(null)}
        >
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" className="stock-grad-top" />
              <stop offset="56%" className="stock-grad-mid" />
              <stop offset="100%" className="stock-grad-bottom" />
            </linearGradient>
          </defs>

          {/* Horizontal hairline grid + right-aligned price-scale ticks */}
          <g className="stock-grid-layer" aria-hidden="true">
            <line
              className="stock-grid-line"
              x1={geometry.plotLeft}
              y1={geometry.plotTop}
              x2={geometry.plotRight}
              y2={geometry.plotTop}
              shapeRendering="crispEdges"
            />
            <line
              className="stock-grid-line"
              x1={geometry.plotLeft}
              y1={midY}
              x2={geometry.plotRight}
              y2={midY}
              shapeRendering="crispEdges"
            />
            <line
              className="stock-grid-line is-base"
              x1={geometry.plotLeft}
              y1={geometry.plotBottom}
              x2={geometry.plotRight}
              y2={geometry.plotBottom}
              shapeRendering="crispEdges"
            />

            <text
              className="stock-axis-label"
              x={chartWidth - 3}
              y={geometry.plotTop + 3.5}
              textAnchor="end"
            >
              {formatAxisDuration(niceMax)}
            </text>
            <text
              className="stock-axis-label"
              x={chartWidth - 3}
              y={midY + 3.5}
              textAnchor="end"
            >
              {formatAxisDuration(niceMax / 2)}
            </text>
            <text
              className="stock-axis-label"
              x={chartWidth - 3}
              y={geometry.plotBottom + 3}
              textAnchor="end"
            >
              0m
            </text>
          </g>

          {/* Dashed daily average reference line (Prev Close / Moving Avg feel) */}
          {avgY !== null && (
            <g className="stock-avg-layer" aria-hidden="true">
              <line
                className="stock-avg-line"
                x1={geometry.plotLeft}
                y1={avgY}
                x2={geometry.plotRight}
                y2={avgY}
                shapeRendering="crispEdges"
              />
              <text
                className="stock-avg-label"
                x={geometry.plotLeft + 3}
                y={avgY > geometry.plotTop + 13 ? avgY - 3.5 : avgY + 9.5}
                textAnchor="start"
              >
                平均
              </text>
            </g>
          )}

          {/* Area fill & crisp linear price line */}
          {geometry.hasActivity ? (
            splitPaths ? (
              <>
                {splitPaths.rightArea && (
                  <path
                    className="stock-area is-dimmed"
                    d={splitPaths.rightArea}
                    fill={`url(#${gradId})`}
                    shapeRendering="geometricPrecision"
                  />
                )}
                {splitPaths.leftArea && (
                  <path
                    className="stock-area"
                    d={splitPaths.leftArea}
                    fill={`url(#${gradId})`}
                    shapeRendering="geometricPrecision"
                  />
                )}
                {splitPaths.rightLine && (
                  <path
                    className="stock-detail-line is-dimmed"
                    d={splitPaths.rightLine}
                    fill="none"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    shapeRendering="geometricPrecision"
                  />
                )}
                {splitPaths.leftLine && (
                  <path
                    className="stock-detail-line"
                    d={splitPaths.leftLine}
                    fill="none"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    shapeRendering="geometricPrecision"
                  />
                )}
              </>
            ) : (
              <>
                {geometry.areaPath && (
                  <path
                    className="stock-area"
                    d={geometry.areaPath}
                    fill={`url(#${gradId})`}
                    shapeRendering="geometricPrecision"
                  />
                )}
                {geometry.linePath && (
                  <path
                    className="stock-detail-line"
                    d={geometry.linePath}
                    fill="none"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    shapeRendering="geometricPrecision"
                  />
                )}
              </>
            )
          ) : (
            geometry.linePath && (
              <path
                className="stock-detail-line is-empty"
                d={geometry.linePath}
                fill="none"
                shapeRendering="crispEdges"
              />
            )
          )}

          {/* Rightmost latest-point terminal dot (signature stock-tool marker) */}
          {lastPoint && (!activePoint || !isHoveringLast) && (
            <g
              className={`stock-terminal-dot${activePoint ? " is-dimmed" : ""}`}
              aria-hidden="true"
            >
              {geometry.hasActivity ? (
                <>
                  <circle className="stock-dot-halo" cx={lastPoint.x} cy={lastPoint.y} r={7.5} />
                  <circle className="stock-dot-core" cx={lastPoint.x} cy={lastPoint.y} r={3.6} />
                </>
              ) : (
                <circle className="stock-dot-muted" cx={lastPoint.x} cy={lastPoint.y} r={2.4} />
              )}
            </g>
          )}

          {/* Bottom X-axis date ticks */}
          <g
            className={`stock-xaxis-layer${activePoint ? " is-dimmed" : ""}`}
            aria-hidden="true"
          >
            {xTickIndices.map((idx, pos) => {
              const pt = geometry.points[idx];
              const iso = dates[idx];
              if (!pt || !iso) return null;
              const isLast = idx === geometry.points.length - 1;
              const anchor =
                pos === xTickIndices.length - 1 ? "end" : pos === 0 ? "start" : "middle";
              return (
                <text
                  key={idx}
                  className="stock-axis-label"
                  x={pt.x}
                  y={geometry.plotBottom + 14}
                  textAnchor={anchor}
                >
                  {isLast ? "今日" : formatShortMonthDay(iso)}
                </text>
              );
            })}
          </g>

          {/* Interactive crosshair + active point + live axis pills */}
          {activePoint && (
            <g className="stock-crosshair-layer" aria-hidden="true">
              <line
                className="stock-crosshair-line"
                x1={activePoint.x}
                y1={geometry.plotTop}
                x2={activePoint.x}
                y2={geometry.plotBottom}
                shapeRendering="crispEdges"
              />
              <line
                className="stock-crosshair-line is-horizontal"
                x1={geometry.plotLeft}
                y1={activePoint.y}
                x2={geometry.plotRight}
                y2={activePoint.y}
                shapeRendering="crispEdges"
              />
              <circle
                className="stock-active-halo"
                cx={activePoint.x}
                cy={activePoint.y}
                r={7.5}
              />
              <circle
                className="stock-active-dot"
                cx={activePoint.x}
                cy={activePoint.y}
                r={3.7}
              />

              {/* Right Y-axis live value tag */}
              <g className="stock-live-pill">
                <rect
                  className="stock-live-pill-bg"
                  x={yPillX}
                  y={yPillY}
                  width={yPillW}
                  height={yPillHeight}
                  rx={3}
                />
                <text
                  className="stock-live-pill-text"
                  x={yPillX + yPillW / 2}
                  y={yPillY + 10.5}
                  textAnchor="middle"
                >
                  {formatAxisDuration(activePoint.value)}
                </text>
              </g>

              {/* Bottom X-axis live date tag */}
              <g className="stock-date-pill">
                <rect
                  className="stock-date-pill-bg"
                  x={xPillX}
                  y={geometry.plotBottom + 4}
                  width={xPillW}
                  height={15}
                  rx={3}
                />
                <text
                  className="stock-date-pill-text"
                  x={xPillX + xPillW / 2}
                  y={geometry.plotBottom + 14.5}
                  textAnchor="middle"
                >
                  {isHoveringLast ? "今日" : formatShortMonthDay(activeDate)}
                </text>
              </g>
            </g>
          )}
        </svg>
      </div>
    </section>
  );
}
