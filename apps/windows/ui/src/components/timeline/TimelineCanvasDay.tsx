import { categoryAccent } from "../../categoryAccent";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  formatDurationCompact,
  type TimelineBlock,
  type TimelineDayViewModel,
} from "../../types";
import { EntityIcon } from "../EntityIcon";
import { TimelineHoverPopover } from "./TimelineHoverPopover";
import { TimelineMinimapBar } from "./TimelineMinimapBar";
import {
  buildAccentStripeBackground,
  clampPxPerHour,
  computeActiveHourRange,
  computeFitPxPerHour,
  computeRangeZoomTarget,
  computeTimeGridMarks,
  computeWheelZoomPxPerHour,
  consolidateTimelineBlocks,
  DAY_DEFAULT_PX_PER_HOUR,
  findMatchingDisplayBlock,
  formatTimeClock,
  layoutTimelineBlocks,
  type DisplayTimelineBlock,
  type PositionedTimelineBlock,
} from "./timelineLayout";

export interface TimelineZoomCommand {
  id: number;
  kind: "in" | "out" | "reset";
}

interface Props {
  data: TimelineDayViewModel;
  mutedCategories: Set<string>;
  showIdle: boolean;
  trimToActive?: boolean;
  zoomMode?: "fit" | "custom";
  customPxPerHour?: number;
  zoomCommand?: TimelineZoomCommand | null;
  scrollToNowTick?: number;
  selectedBlockKey: string | null;
  selectedSourceKeys?: string[];
  onSelectBlock: (block: DisplayTimelineBlock) => void;
  onResolvedSelectionChange?: (block: DisplayTimelineBlock | null) => void;
  onClearSelection?: () => void;
  onZoomChange?: (next: { mode: "fit" | "custom"; pxPerHour: number }) => void;
  onEffectiveScaleChange?: (pxPerHour: number) => void;
  onResumeCollection?: () => void;
}

const STAGE_TOP_PAD = 14;
const STAGE_BOTTOM_PAD = 16;

function summarizeApps(block: TimelineBlock, limit = 3): string {
  const names = (block.items ?? [])
    .slice(0, limit)
    .map((it) => it.display_name)
    .filter(Boolean);
  if (names.length === 0) return block.primary_entity_name || block.category_name;
  const extra = (block.items?.length ?? 0) - names.length;
  return extra > 0 ? `${names.join(" · ")} +${extra}` : names.join(" · ");
}

function formatStepDur(sec: number): string {
  if (sec < 60) return `${sec}s`;
  return formatDurationCompact(sec);
}

export function TimelineCanvasDay({
  data,
  mutedCategories,
  showIdle,
  trimToActive = true,
  zoomMode = "custom",
  customPxPerHour = DAY_DEFAULT_PX_PER_HOUR,
  zoomCommand = null,
  scrollToNowTick = 0,
  selectedBlockKey,
  selectedSourceKeys,
  onSelectBlock,
  onResolvedSelectionChange,
  onClearSelection,
  onZoomChange,
  onEffectiveScaleChange,
  onResumeCollection,
}: Props) {
  const [hovered, setHovered] = useState<PositionedTimelineBlock<DisplayTimelineBlock> | null>(null);
  const [viewportHeight, setViewportHeight] = useState<number>(560);
  const [scrollTop, setScrollTop] = useState<number>(0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingScrollRef = useRef<
    | { kind: "anchor"; anchorMs: number; offsetInViewport: number }
    | { kind: "scrollTop"; scrollTop: number }
    | null
  >(null);
  const handledCommandIdRef = useRef<number>(0);
  const onResolvedSelectionChangeRef = useRef(onResolvedSelectionChange);
  onResolvedSelectionChangeRef.current = onResolvedSelectionChange;
  const onZoomChangeRef = useRef(onZoomChange);
  onZoomChangeRef.current = onZoomChange;
  const onEffectiveScaleChangeRef = useRef(onEffectiveScaleChange);
  onEffectiveScaleChangeRef.current = onEffectiveScaleChange;

  const visibleBlocks = useMemo(
    () => data.blocks.filter((b) => showIdle || b.kind === "activity"),
    [data.blocks, showIdle],
  );

  const hourRange = useMemo(() => {
    if (!trimToActive) return { startHourOffset: 0, endHourOffset: 24 };
    return computeActiveHourRange(
      data.start_at,
      [visibleBlocks],
      data.is_today ? data.as_of_ms : null,
      data.day_cutoff_hour,
    );
  }, [trimToActive, data.start_at, visibleBlocks, data.is_today, data.as_of_ms, data.day_cutoff_hour]);

  const visibleStartMs = data.start_at + hourRange.startHourOffset * 3_600_000;
  const visibleEndMs = data.start_at + hourRange.endHourOffset * 3_600_000;
  const visibleHours = Math.max(1, hourRange.endHourOffset - hourRange.startHourOffset);

  // Measure scroll viewport height for fit-to-screen zoom & minimap viewport lens
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const sync = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(sync);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const fitPxPerHour = useMemo(
    () => computeFitPxPerHour(viewportHeight, visibleHours, STAGE_TOP_PAD + STAGE_BOTTOM_PAD + 8, "day"),
    [viewportHeight, visibleHours],
  );

  const effectivePxPerHour = useMemo(
    () => (zoomMode === "fit" ? fitPxPerHour : clampPxPerHour(customPxPerHour, "day")),
    [zoomMode, fitPxPerHour, customPxPerHour],
  );
  const pxPerMin = effectivePxPerHour / 60;
  const baseStageHeight = visibleHours * effectivePxPerHour;

  useEffect(() => {
    onEffectiveScaleChangeRef.current?.(effectivePxPerHour);
  }, [effectivePxPerHour]);

  // Zoom-linked adaptive consolidation of fragmented app-switch blocks
  const displayBlocks = useMemo(
    () =>
      consolidateTimelineBlocks(visibleBlocks, effectivePxPerHour, {
        mode: "day",
        mutedCategories,
      }),
    [visibleBlocks, effectivePxPerHour, mutedCategories],
  );

  // Keep right-pane selection smoothly synced if zooming consolidates or unpacks blocks
  useEffect(() => {
    if (!selectedBlockKey) return;
    const matched = findMatchingDisplayBlock(displayBlocks, selectedBlockKey, selectedSourceKeys);
    onResolvedSelectionChangeRef.current?.(matched);
  }, [displayBlocks, selectedBlockKey, selectedSourceKeys]);

  const minActivityHeight = effectivePxPerHour < 38 ? 20 : effectivePxPerHour < 56 ? 24 : 28;
  const minBreakHeight = effectivePxPerHour < 38 ? 12 : 16;

  const positioned = useMemo(
    () =>
      layoutTimelineBlocks(displayBlocks, visibleStartMs, visibleEndMs, effectivePxPerHour, {
        minActivityHeight,
        minBreakHeight,
        verticalGap: effectivePxPerHour < 38 ? 2 : 4,
        maxLanes: 4,
      }),
    [displayBlocks, visibleStartMs, visibleEndMs, effectivePxPerHour, minActivityHeight, minBreakHeight],
  );

  const stageHeight = useMemo(() => {
    let maxBottom = baseStageHeight;
    for (const p of positioned) {
      if (p.top + p.height + 16 > maxBottom) maxBottom = p.top + p.height + 16;
    }
    return maxBottom;
  }, [baseStageHeight, positioned]);

  const gridMarks = useMemo(
    () =>
      computeTimeGridMarks(
        data.day_cutoff_hour,
        hourRange.startHourOffset,
        hourRange.endHourOffset,
        effectivePxPerHour,
      ),
    [data.day_cutoff_hour, hourRange.startHourOffset, hourRange.endHourOffset, effectivePxPerHour],
  );

  const nowOffsetY = useMemo(() => {
    if (!data.is_today) return null;
    if (data.as_of_ms < visibleStartMs || data.as_of_ms > visibleEndMs) return null;
    return ((data.as_of_ms - visibleStartMs) / 60_000) * pxPerMin;
  }, [data.is_today, data.as_of_ms, visibleStartMs, visibleEndMs, pxPerMin]);

  const nowClockLabel = useMemo(
    () => formatTimeClock(data.as_of_ms, data.time_zone),
    [data.as_of_ms, data.time_zone],
  );

  const zoomToRange = useCallback(
    (rangeStartMs: number, rangeEndMs: number) => {
      const el = scrollRef.current;
      const vh = el?.clientHeight || viewportHeight;
      const target = computeRangeZoomTarget({
        rangeStartMs,
        rangeEndMs,
        visibleStartMs,
        visibleEndMs,
        viewportHeight: vh,
        topPadding: STAGE_TOP_PAD,
        mode: "day",
      });
      pendingScrollRef.current = { kind: "scrollTop", scrollTop: target.scrollTop };
      onZoomChangeRef.current?.({ mode: "custom", pxPerHour: target.pxPerHour });
    },
    [viewportHeight, visibleEndMs, visibleStartMs],
  );

  const zoomAroundViewportCenter = useCallback(
    (nextPxPerHour: number) => {
      const el = scrollRef.current;
      const clamped = clampPxPerHour(nextPxPerHour, "day");
      if (el) {
        const centerY = el.scrollTop + el.clientHeight / 2 - STAGE_TOP_PAD;
        const anchorMs = visibleStartMs + (Math.max(0, centerY) / effectivePxPerHour) * 3_600_000;
        pendingScrollRef.current = {
          kind: "anchor",
          anchorMs,
          offsetInViewport: el.clientHeight / 2,
        };
      }
      onZoomChangeRef.current?.({ mode: "custom", pxPerHour: clamped });
    },
    [effectivePxPerHour, visibleStartMs],
  );

  // Execute toolbar zoom commands with exact anchor preservation
  useEffect(() => {
    if (!zoomCommand || zoomCommand.id === handledCommandIdRef.current) return;
    handledCommandIdRef.current = zoomCommand.id;
    if (zoomCommand.kind === "in") {
      zoomAroundViewportCenter(effectivePxPerHour * 1.2);
    } else if (zoomCommand.kind === "out") {
      zoomAroundViewportCenter(effectivePxPerHour / 1.2);
    } else if (zoomCommand.kind === "reset") {
      zoomAroundViewportCenter(DAY_DEFAULT_PX_PER_HOUR);
    }
  }, [zoomCommand, effectivePxPerHour, zoomAroundViewportCenter]);

  // Apply cursor-anchored / range-target scroll immediately after scale layout commits
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const pending = pendingScrollRef.current;
    if (!el || !pending) return;
    pendingScrollRef.current = null;
    if (pending.kind === "scrollTop") {
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      const nextTop = Math.max(0, Math.min(maxScroll, pending.scrollTop));
      el.scrollTop = nextTop;
      setScrollTop(nextTop);
      return;
    }
    const anchorY =
      STAGE_TOP_PAD + ((pending.anchorMs - visibleStartMs) / 3_600_000) * effectivePxPerHour;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    const nextTop = Math.max(0, Math.min(maxScroll, anchorY - pending.offsetInViewport));
    el.scrollTop = nextTop;
    setScrollTop(nextTop);
  }, [effectivePxPerHour, stageHeight, visibleStartMs]);

  // Non-passive Ctrl+Wheel / Trackpad Pinch cursor-anchored vertical zoom
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const offsetInViewport = e.clientY - rect.top;
      const contentY = el.scrollTop + offsetInViewport - STAGE_TOP_PAD;
      const anchorMs = visibleStartMs + (Math.max(0, contentY) / effectivePxPerHour) * 3_600_000;
      const nextPx = computeWheelZoomPxPerHour(effectivePxPerHour, e.deltaY, e.deltaMode, "day");
      if (Math.abs(nextPx - effectivePxPerHour) < 0.01) return;
      pendingScrollRef.current = { kind: "anchor", anchorMs, offsetInViewport };
      onZoomChangeRef.current?.({ mode: "custom", pxPerHour: nextPx });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [effectivePxPerHour, visibleStartMs]);

  // Initial scroll positioning when changing logical date or active/24h range
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (pendingScrollRef.current) return;
    if (zoomMode === "fit") {
      el.scrollTop = 0;
      setScrollTop(0);
      return;
    }
    if (data.is_today && nowOffsetY !== null) {
      const nextTop = Math.max(0, nowOffsetY - el.clientHeight * 0.52);
      el.scrollTop = nextTop;
      setScrollTop(nextTop);
      return;
    }
    const first = positioned.find((p) => p.block.kind === "activity");
    const nextTop = first ? Math.max(0, first.top - 24) : 0;
    el.scrollTop = nextTop;
    setScrollTop(nextTop);
  }, [data.logical_date, trimToActive]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (zoomMode !== "fit" || !scrollRef.current) return;
    scrollRef.current.scrollTop = 0;
    setScrollTop(0);
  }, [zoomMode]);

  useEffect(() => {
    if (!scrollToNowTick || !scrollRef.current || nowOffsetY === null) return;
    scrollRef.current.scrollTo({
      top: Math.max(0, nowOffsetY - scrollRef.current.clientHeight * 0.5),
      behavior: "smooth",
    });
  }, [scrollToNowTick]); // eslint-disable-line react-hooks/exhaustive-deps

  // Viewport [startMs, endMs] for the interactive overview minimap lens
  const viewportWindow = useMemo(() => {
    const startMs = Math.max(
      visibleStartMs,
      Math.min(
        visibleEndMs,
        visibleStartMs + (Math.max(0, scrollTop - STAGE_TOP_PAD) / effectivePxPerHour) * 3_600_000,
      ),
    );
    const endMs = Math.max(
      startMs + 60_000,
      Math.min(
        visibleEndMs,
        visibleStartMs +
          (Math.max(0, scrollTop + viewportHeight - STAGE_TOP_PAD) / effectivePxPerHour) * 3_600_000,
      ),
    );
    const isFullView =
      zoomMode === "fit" || stageHeight + STAGE_TOP_PAD + STAGE_BOTTOM_PAD <= viewportHeight + 6;
    return {
      startMs: isFullView ? visibleStartMs : startMs,
      endMs: isFullView ? visibleEndMs : endMs,
      isFullView,
    };
  }, [effectivePxPerHour, scrollTop, stageHeight, viewportHeight, visibleEndMs, visibleStartMs, zoomMode]);

  const handleMinimapPan = useCallback(
    (targetStartMs: number) => {
      const el = scrollRef.current;
      if (!el) return;
      const nextTop = Math.max(
        0,
        STAGE_TOP_PAD + ((targetStartMs - visibleStartMs) / 3_600_000) * effectivePxPerHour,
      );
      el.scrollTop = nextTop;
      setScrollTop(nextTop);
    },
    [effectivePxPerHour, visibleStartMs],
  );

  const handleToggleFit = useCallback(() => {
    if (zoomMode === "fit" || viewportWindow.isFullView) {
      zoomAroundViewportCenter(DAY_DEFAULT_PX_PER_HOUR);
    } else {
      pendingScrollRef.current = { kind: "scrollTop", scrollTop: 0 };
      onZoomChangeRef.current?.({ mode: "fit", pxPerHour: fitPxPerHour });
    }
  }, [fitPxPerHour, viewportWindow.isFullView, zoomAroundViewportCenter, zoomMode]);

  const handleBlockClick = (block: DisplayTimelineBlock) => {
    setHovered(null);
    onSelectBlock(block);
  };

  const showDetailedSteps = effectivePxPerHour >= 180;

  return (
    <div className="tl-canvas-shell">
      {data.is_today && data.pause_state.is_paused && (
        <div className="tl-pause-banner">
          <span>記録は一時停止中です（この区間のアクティビティは保存されません）。</span>
          {onResumeCollection && (
            <button
              type="button"
              className="pill-btn primary"
              style={{ minHeight: 22 }}
              onClick={onResumeCollection}
            >
              ▶ 今すぐ再開
            </button>
          )}
        </div>
      )}

      {/* Interactive Full-Day Overview Minimap & Viewport Lens Scrubber */}
      <TimelineMinimapBar
        blocks={visibleBlocks}
        mutedCategories={mutedCategories}
        visibleStartMs={visibleStartMs}
        visibleEndMs={visibleEndMs}
        dayCutoffHour={data.day_cutoff_hour}
        startHourOffset={hourRange.startHourOffset}
        endHourOffset={hourRange.endHourOffset}
        timeZone={data.time_zone}
        nowMs={data.is_today ? data.as_of_ms : null}
        viewportStartMs={viewportWindow.startMs}
        viewportEndMs={viewportWindow.endMs}
        isFullView={viewportWindow.isFullView}
        onPanToMs={handleMinimapPan}
        onZoomToRange={zoomToRange}
        onToggleFit={handleToggleFit}
      />

      {/* Interactive Vertical Day Calendar Grid */}
      <div
        className="tl-canvas-scroll"
        ref={scrollRef}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        onClick={(e) => {
          if (e.target === e.currentTarget) onClearSelection?.();
        }}
      >
        <div
          className="tl-day-stage"
          style={{ height: stageHeight + STAGE_TOP_PAD + STAGE_BOTTOM_PAD }}
          onClick={(e) => {
            if (e.target === e.currentTarget) onClearSelection?.();
          }}
        >
          {/* Gutter vertical divider line */}
          <div className="tl-gutter-divider" aria-hidden="true" />

          {nowOffsetY !== null && nowOffsetY < baseStageHeight && (
            <div
              className="tl-future-veil"
              style={{ top: nowOffsetY + STAGE_TOP_PAD, height: baseStageHeight - nowOffsetY }}
            />
          )}

          {/* Adaptive Hour / 30m / 15m / 5m Hairline Grid */}
          {gridMarks.map((mark) => {
            const top = mark.offsetPx + STAGE_TOP_PAD;
            // Leave room for the current-time badge without interrupting grid lines.
            const showLabel = mark.label && (nowOffsetY === null || Math.abs(mark.offsetPx - nowOffsetY) >= 18);
            if (mark.level === "hour") {
              return (
                <div key={mark.key} className="tl-hour-line" style={{ top }}>
                  <span className="tl-hour-label tabular">
                    {showLabel && (
                      <>
                        {mark.isNextDay && <em className="tl-next-prefix">翌</em>}
                        {mark.label}
                      </>
                    )}
                  </span>
                  <span className="tl-hour-rule" />
                </div>
              );
            }
            return (
              <div
                key={mark.key}
                className={`tl-sub-line is-${mark.level}`}
                style={{ top }}
              >
                {showLabel && (
                  <span className="tl-sub-hour-label tabular">{mark.label}</span>
                )}
              </div>
            );
          })}

          {/* Unified Category & Consolidated Session Event Cards Layer */}
          <div
            className="tl-blocks-layer"
            style={{ top: STAGE_TOP_PAD, height: stageHeight }}
            onClick={(e) => {
              if (e.target === e.currentTarget) onClearSelection?.();
            }}
          >
            {positioned.length === 0 && (
              <div className="tl-canvas-empty">
                この日のアクティビティ記録はまだありません。
              </div>
            )}

            {positioned.map((pos) => {
              const { block, top, height, lane, colSpan, totalCols, isShifted, trueTop } = pos;
              const isSelected = selectedBlockKey === block.block_key;
              const isMuted = block.kind === "activity" && mutedCategories.has(block.category_id);
              const widthRatio = colSpan / totalCols;
              const isNarrow = widthRatio < 0.36;
              const isMultiLine = height >= 46;
              const isSpacious = height >= 86 && !isNarrow;

              const leftStyle =
                lane === 0 ? "0px" : `calc(${(lane / totalCols) * 100}% + 4px)`;
              const rightGap = lane + colSpan < totalCols ? 4 : 0;
              const leftGap = lane > 0 ? 4 : 0;
              const widthStyle =
                colSpan === totalCols
                  ? "100%"
                  : `calc(${widthRatio * 100}% - ${leftGap + rightGap}px)`;

              if (block.kind !== "activity") {
                return (
                  <button
                    key={block.id}
                    type="button"
                    aria-label={`${block.title} ${block.start_label} – ${block.end_label}（${formatDurationCompact(block.duration_sec)}）`}
                    className={`tl-cal-break ${isSelected ? "selected" : ""}`}
                    style={{ top, height, left: leftStyle, width: widthStyle }}
                    onClick={() => handleBlockClick(block)}
                    onMouseEnter={() => setHovered(isSelected ? null : pos)}
                    onMouseLeave={() => setHovered((p) => (p?.block.id === block.id ? null : p))}
                  >
                    {height >= 14 && (
                      <span className="tl-break-label">
                        {block.kind === "idle" ? "Ⅱ" : "–"} {block.title}
                      </span>
                    )}
                    {height >= 16 && !isNarrow && (
                      <span className="tl-break-meta tabular">
                        {formatDurationCompact(block.duration_sec)}
                      </span>
                    )}
                  </button>
                );
              }

              const iconItems = (block.items ?? []).slice(0, isNarrow ? 2 : 6);
              const appsSummary = summarizeApps(block, isNarrow ? 2 : 4);
              const accentStripe = buildAccentStripeBackground(
                block.categoryBreakdown,
                block.category_color,
              );
              const isMixedCategory = block.categoryBreakdown.length > 1;
              const steps = block.steps ?? [];
              const stepHeaderOverhead = isMixedCategory ? 76 : 68;
              const stepRowPitch = 17; // 14px row height + 3px vertical gap
              const availableStepSlots =
                showDetailedSteps && height >= 84 && !isNarrow && steps.length > 1
                  ? Math.floor((height - stepHeaderOverhead + 3) / stepRowPitch)
                  : 0;
              const visibleStepCount =
                availableStepSlots <= 0
                  ? 0
                  : steps.length <= availableStepSlots
                    ? steps.length
                    : Math.max(1, availableStepSlots - 1);
              const visibleSteps = visibleStepCount > 0 ? steps.slice(0, visibleStepCount) : [];
              const extraStepsCount = steps.length - visibleSteps.length;

              return (
                <div
                  key={block.id}
                  className="tl-block-wrap"
                  style={{ top, height, left: leftStyle, width: widthStyle }}
                >
                  {isShifted && (
                    <span
                      className="tl-time-anchor-tick"
                      style={{ top: trueTop - top, background: categoryAccent(block.category_color) }}
                      aria-hidden="true"
                    />
                  )}
                  <button
                    type="button"
                    className={`tl-cal-event ${isMultiLine ? "is-multi" : "is-compact"} ${isSpacious ? "is-spacious" : ""} ${block.isConsolidated ? "is-consolidated" : ""} ${isSelected ? "selected" : ""} ${isMuted ? "muted" : ""} ${block.is_current ? "current" : ""}`}
                    style={
                      {
                        "--blk-color": block.category_color,
                        "--blk-stripe": accentStripe,
                      } as CSSProperties
                    }
                    onClick={() => handleBlockClick(block)}
                    onMouseEnter={() => setHovered(isSelected ? null : pos)}
                    onMouseLeave={() => setHovered((p) => (p?.block.id === block.id ? null : p))}
                  >
                    <div className="tl-cal-body">
                      {/* Row 1: Category (+ mix badge) + Time Range + Duration */}
                      <div className="tl-cal-row1">
                        {!isMultiLine && iconItems.length > 0 && (
                          <span className="tl-cal-icon-strip is-compact" aria-hidden="true">
                            {iconItems.slice(0, block.isConsolidated && !isNarrow ? 3 : 1).map((it) => (
                              <EntityIcon
                                key={it.entity_key}
                                entityKey={it.entity_key}
                                displayName={it.display_name}
                                entityType={it.entity_type}
                                browserFamily={it.browser_family}
                                brandColor={it.brand_color}
                                size={15}
                              />
                            ))}
                          </span>
                        )}
                        <strong className="tl-cal-cat">
                          {block.category_name}
                          {isMixedCategory && (
                            <span className="tl-cal-mix-suffix">
                              {" "}
                              +{block.categoryBreakdown.length - 1}
                            </span>
                          )}
                        </strong>
                        {!isMultiLine && !isNarrow && (
                          <span className="tl-cal-inline-apps">{appsSummary}</span>
                        )}
                        {isMultiLine && !isNarrow && (
                          <span className="tl-cal-range tabular">
                            {block.start_label} – {block.end_label}
                          </span>
                        )}
                        {block.isConsolidated && !isNarrow && (
                          <span className="tl-cal-cluster-pill tabular">
                            {block.sourceBlocks.length}統合
                          </span>
                        )}
                        <span className="tl-cal-right">
                          {block.is_current && <span className="tl-live-dot-mini" title="記録中" />}
                          <span className="tl-cal-dur tabular">
                            {formatDurationCompact(block.duration_sec)}
                          </span>
                        </span>
                      </div>

                      {/* Row 2: Constituent App Icons + App Names */}
                      {isMultiLine && (
                        <div className="tl-cal-row2">
                          {iconItems.length > 0 && (
                            <span className="tl-cal-icon-strip" aria-hidden="true">
                              {iconItems.map((it) => (
                                <EntityIcon
                                  key={it.entity_key}
                                  entityKey={it.entity_key}
                                  displayName={it.display_name}
                                  entityType={it.entity_type}
                                  browserFamily={it.browser_family}
                                  brandColor={it.brand_color}
                                  size={16}
                                />
                              ))}
                            </span>
                          )}
                          {!isNarrow && <span className="tl-cal-apps-text">{appsSummary}</span>}
                        </div>
                      )}

                      {/* Proportional Category Mix Ribbon for Consolidated Multi-Category Sessions */}
                      {isMixedCategory && height >= 66 && !isNarrow && (
                        <div className="tl-cal-mix-bar" aria-hidden="true">
                          {block.categoryBreakdown.slice(0, 5).map((seg) => (
                            <span
                              key={seg.category_id}
                              className="tl-cal-mix-seg"
                              style={{
                                flexGrow: Math.max(1, seg.duration_sec),
                                background: categoryAccent(seg.category_color),
                              }}
                            />
                          ))}
                        </div>
                      )}

                      {/* High-Zoom Inline Chronological Step Breakdown */}
                      {visibleSteps.length > 0 && (
                        <ul className="tl-cal-inline-steps" aria-label="この区間のアプリ切替">
                          {visibleSteps.map((st) => (
                            <li key={st.id} className="tl-cal-step-row">
                              <span className="tl-cal-step-time tabular">{st.start_label}</span>
                              <EntityIcon
                                entityKey={st.entity_key}
                                displayName={st.display_name}
                                entityType={st.entity_type}
                                browserFamily={st.browser_family}
                                brandColor={st.brand_color}
                                size={13}
                              />
                              <span className="tl-cal-step-name">
                                {st.display_name}
                                {st.detail_title && st.detail_title !== st.display_name && (
                                  <span className="tl-cal-step-detail"> · {st.detail_title}</span>
                                )}
                              </span>
                              <span className="tl-cal-step-dur tabular">
                                {formatStepDur(st.duration_sec)}
                              </span>
                            </li>
                          ))}
                          {extraStepsCount > 0 && (
                            <li className="tl-cal-step-more tabular">ほか {extraStepsCount} 件の切替</li>
                          )}
                        </ul>
                      )}

                      {/* Row 3 (tall blocks without inline step overflow): Count & Device chips */}
                      {isSpacious && visibleSteps.length === 0 && (
                        <div className="tl-cal-row3 tabular">
                          <span>{block.items.length}アプリ・サイト</span>
                          {block.switch_count > 0 && <span>· 切替 {block.switch_count}回</span>}
                          <span className="tl-block-devs">
                            {block.devices.map((dev) => (
                              <i key={dev} className={`tl-origin tl-${dev}`} title={dev} />
                            ))}
                          </span>
                        </div>
                      )}
                    </div>
                  </button>
                </div>
              );
            })}

            {/* Hover preview only for unselected blocks so it never obscures the active inspector */}
            {hovered && hovered.block.block_key !== selectedBlockKey && (
              <TimelineHoverPopover
                block={hovered.block}
                style={{
                  top: Math.max(
                    8,
                    hovered.top + hovered.height + 200 > stageHeight
                      ? Math.max(8, hovered.top - 185)
                      : hovered.height >= 96
                        ? hovered.top + 56
                        : hovered.top + hovered.height + 8,
                  ),
                  left:
                    hovered.totalCols > 1 && hovered.lane >= hovered.totalCols / 2
                      ? undefined
                      : hovered.totalCols === 1
                        ? "auto"
                        : `min(${(hovered.lane / hovered.totalCols) * 100}%, var(--tl-pop-max-offset))`,
                  right:
                    hovered.totalCols === 1
                      ? "12px"
                      : hovered.lane >= hovered.totalCols / 2
                        ? `min(${((hovered.totalCols - 1 - hovered.lane) / hovered.totalCols) * 100}%, var(--tl-pop-max-offset))`
                        : undefined,
                }}
              />
            )}
          </div>

          {nowOffsetY !== null && (
            <div className="tl-now-line" style={{ top: nowOffsetY + STAGE_TOP_PAD }}>
              <span className="tl-now-pill tabular">{nowClockLabel}</span>
              <span className="tl-now-dot" />
              <span className="tl-now-bar" />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
