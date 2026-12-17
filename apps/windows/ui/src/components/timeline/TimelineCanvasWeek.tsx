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
  type WeekTimelineViewModel,
} from "../../types";
import { EntityIcon } from "../EntityIcon";
import { TimelineHoverPopover } from "./TimelineHoverPopover";
import type { TimelineZoomCommand } from "./TimelineCanvasDay";
import {
  buildAccentStripeBackground,
  clampPxPerHour,
  computeActiveHourRange,
  computeDayTopApps,
  computeFitPxPerHour,
  computeTimeGridMarks,
  computeWheelZoomPxPerHour,
  consolidateTimelineBlocks,
  findMatchingDisplayBlock,
  formatTimeClock,
  layoutTimelineBlocks,
  WEEK_DEFAULT_PX_PER_HOUR,
  type DisplayTimelineBlock,
  type PositionedTimelineBlock,
} from "./timelineLayout";

interface Props {
  data: WeekTimelineViewModel;
  mutedCategories: Set<string>;
  showIdle: boolean;
  trimToActive?: boolean;
  zoomMode?: "fit" | "custom";
  customPxPerHour?: number;
  zoomCommand?: TimelineZoomCommand | null;
  selectedBlockKey: string | null;
  selectedSourceKeys?: string[];
  onSelectBlock: (block: DisplayTimelineBlock) => void;
  onResolvedSelectionChange?: (block: DisplayTimelineBlock | null) => void;
  onClearSelection?: () => void;
  onZoomChange?: (next: { mode: "fit" | "custom"; pxPerHour: number }) => void;
  onEffectiveScaleChange?: (pxPerHour: number) => void;
  onJumpToDay: (logicalDate: string) => void;
}

const WEEK_STAGE_TOP_PAD = 12;
const WEEK_STAGE_BOTTOM_PAD = 16;

export function TimelineCanvasWeek({
  data,
  mutedCategories,
  showIdle,
  trimToActive = true,
  zoomMode = "custom",
  customPxPerHour = WEEK_DEFAULT_PX_PER_HOUR,
  zoomCommand = null,
  selectedBlockKey,
  selectedSourceKeys,
  onSelectBlock,
  onResolvedSelectionChange,
  onClearSelection,
  onZoomChange,
  onEffectiveScaleChange,
  onJumpToDay,
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewportHeight, setViewportHeight] = useState<number>(560);
  const [hovered, setHovered] = useState<{
    dayIdx: number;
    dayShort: string;
    pos: PositionedTimelineBlock<DisplayTimelineBlock>;
  } | null>(null);

  const pendingScrollRef = useRef<
    | { kind: "anchor"; anchorRelMs: number; offsetInViewport: number }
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

  const hourRange = useMemo(() => {
    if (!trimToActive) return { startHourOffset: 0, endHourOffset: 24 };
    const normalizedBlocks: TimelineBlock[][] = data.days.map((day) =>
      day.blocks
        .filter((b) => showIdle || b.kind === "activity")
        .map((b) => ({
          ...b,
          start_at: b.start_at - day.start_at,
          end_at: b.end_at - day.start_at,
        })),
    );
    const todayDay = data.days.find((d) => d.is_today);
    const relNow = todayDay ? data.as_of_ms - todayDay.start_at : null;
    return computeActiveHourRange(0, normalizedBlocks, relNow, data.day_cutoff_hour);
  }, [trimToActive, data.days, data.as_of_ms, data.day_cutoff_hour, showIdle]);

  const visibleHours = Math.max(1, hourRange.endHourOffset - hourRange.startHourOffset);
  const visibleStartRelMs = hourRange.startHourOffset * 3_600_000;
  const visibleEndRelMs = hourRange.endHourOffset * 3_600_000;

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
    () =>
      computeFitPxPerHour(
        viewportHeight,
        visibleHours,
        WEEK_STAGE_TOP_PAD + WEEK_STAGE_BOTTOM_PAD + 8,
        "week",
      ),
    [viewportHeight, visibleHours],
  );

  const effectivePxPerHour = useMemo(
    () => (zoomMode === "fit" ? fitPxPerHour : clampPxPerHour(customPxPerHour, "week")),
    [zoomMode, fitPxPerHour, customPxPerHour],
  );
  const pxPerMin = effectivePxPerHour / 60;
  const baseStageHeight = visibleHours * effectivePxPerHour;

  useEffect(() => {
    onEffectiveScaleChangeRef.current?.(effectivePxPerHour);
  }, [effectivePxPerHour]);

  // Daily top apps for the 7 column headers (so every day reveals what apps ran at a glance)
  const dayHeaderApps = useMemo(() => {
    return data.days.map((day) => {
      const topAll = computeDayTopApps(day.blocks, 6);
      const uniqueCount = new Set(
        day.blocks
          .filter((b) => b.kind === "activity")
          .flatMap((b) => (b.items ?? []).map((it) => it.entity_key)),
      ).size;
      return { topApps: topAll.slice(0, 4), tooltipApps: topAll.slice(0, 5), uniqueCount };
    });
  }, [data.days]);

  const dayColumns = useMemo(() => {
    const minActH = effectivePxPerHour < 38 ? 16 : 20;
    const minBrkH = effectivePxPerHour < 38 ? 9 : 11;
    return data.days.map((day) => {
      const visStart = day.start_at + visibleStartRelMs;
      const visEnd = day.start_at + visibleEndRelMs;
      const rawBlocks = day.blocks.filter((b) => showIdle || b.kind === "activity");
      const displayBlocks = consolidateTimelineBlocks(rawBlocks, effectivePxPerHour, {
        mode: "week",
        mutedCategories,
      });
      const positioned = layoutTimelineBlocks(displayBlocks, visStart, visEnd, effectivePxPerHour, {
        minActivityHeight: minActH,
        minBreakHeight: minBrkH,
        verticalGap: effectivePxPerHour < 38 ? 2 : 3,
        maxLanes: 2,
        preferExactHeightBeforeSplit: true,
      });
      const nowTop =
        day.is_today && data.as_of_ms >= visStart && data.as_of_ms <= visEnd
          ? ((data.as_of_ms - visStart) / 60_000) * pxPerMin
          : null;
      return { day, displayBlocks, positioned, nowTop };
    });
  }, [
    data.days,
    data.as_of_ms,
    visibleStartRelMs,
    visibleEndRelMs,
    showIdle,
    effectivePxPerHour,
    mutedCategories,
    pxPerMin,
  ]);

  const allDisplayBlocks = useMemo(
    () => dayColumns.flatMap((col) => col.displayBlocks),
    [dayColumns],
  );

  useEffect(() => {
    if (!selectedBlockKey) return;
    const matched = findMatchingDisplayBlock(allDisplayBlocks, selectedBlockKey, selectedSourceKeys);
    onResolvedSelectionChangeRef.current?.(matched);
  }, [allDisplayBlocks, selectedBlockKey, selectedSourceKeys]);

  const stageHeight = useMemo(() => {
    let maxH = baseStageHeight;
    for (const col of dayColumns) {
      for (const p of col.positioned) {
        if (p.top + p.height + 14 > maxH) maxH = p.top + p.height + 14;
      }
    }
    return maxH;
  }, [baseStageHeight, dayColumns]);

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

  const zoomAroundViewportCenter = useCallback(
    (nextPxPerHour: number) => {
      const el = scrollRef.current;
      const clamped = clampPxPerHour(nextPxPerHour, "week");
      if (el) {
        const centerY = el.scrollTop + el.clientHeight / 2 - WEEK_STAGE_TOP_PAD;
        const anchorRelMs =
          visibleStartRelMs + (Math.max(0, centerY) / effectivePxPerHour) * 3_600_000;
        pendingScrollRef.current = {
          kind: "anchor",
          anchorRelMs,
          offsetInViewport: el.clientHeight / 2,
        };
      }
      onZoomChangeRef.current?.({ mode: "custom", pxPerHour: clamped });
    },
    [effectivePxPerHour, visibleStartRelMs],
  );

  useEffect(() => {
    if (!zoomCommand || zoomCommand.id === handledCommandIdRef.current) return;
    handledCommandIdRef.current = zoomCommand.id;
    if (zoomCommand.kind === "in") {
      zoomAroundViewportCenter(effectivePxPerHour * 1.2);
    } else if (zoomCommand.kind === "out") {
      zoomAroundViewportCenter(effectivePxPerHour / 1.2);
    } else if (zoomCommand.kind === "reset") {
      zoomAroundViewportCenter(WEEK_DEFAULT_PX_PER_HOUR);
    }
  }, [zoomCommand, effectivePxPerHour, zoomAroundViewportCenter]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    const pending = pendingScrollRef.current;
    if (!el || !pending) return;
    pendingScrollRef.current = null;
    if (pending.kind === "scrollTop") {
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = Math.max(0, Math.min(maxScroll, pending.scrollTop));
      return;
    }
    const anchorY =
      WEEK_STAGE_TOP_PAD +
      ((pending.anchorRelMs - visibleStartRelMs) / 3_600_000) * effectivePxPerHour;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = Math.max(0, Math.min(maxScroll, anchorY - pending.offsetInViewport));
  }, [effectivePxPerHour, stageHeight, visibleStartRelMs]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const offsetInViewport = e.clientY - rect.top;
      const contentY = el.scrollTop + offsetInViewport - WEEK_STAGE_TOP_PAD;
      const anchorRelMs =
        visibleStartRelMs + (Math.max(0, contentY) / effectivePxPerHour) * 3_600_000;
      const nextPx = computeWheelZoomPxPerHour(effectivePxPerHour, e.deltaY, e.deltaMode, "week");
      if (Math.abs(nextPx - effectivePxPerHour) < 0.01) return;
      pendingScrollRef.current = { kind: "anchor", anchorRelMs, offsetInViewport };
      onZoomChangeRef.current?.({ mode: "custom", pxPerHour: nextPx });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [effectivePxPerHour, visibleStartRelMs]);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [data.week_start_date, trimToActive]);

  const formatAnchorClock = (ms: number) => formatTimeClock(ms, data.time_zone);

  return (
    <div className="tl-canvas-shell tl-week-shell">
      {/* Weekday Headers with Daily Top-Apps Icon Dock */}
      <div className="tl-week-head-grid">
        <div className="tl-week-gutter-head" />
        {data.days.map((day, idx) => {
          const { topApps, tooltipApps, uniqueCount } = dayHeaderApps[idx];
          const extraApps = Math.max(0, uniqueCount - topApps.length);
          const appsTooltip =
            tooltipApps.length > 0
              ? `${day.logical_date} の主要アプリ:\n${tooltipApps
                  .map((a) => `・${a.display_name} (${formatDurationCompact(a.duration_sec)})`)
                  .join("\n")}\nクリックで日別タイムラインを開く`
              : `${day.logical_date} の日別カレンダーを開く`;

          return (
            <button
              key={day.logical_date}
              type="button"
              className={`tl-week-col-head ${day.is_today ? "today" : ""}`}
              onClick={() => onJumpToDay(day.logical_date)}
              title={appsTooltip}
            >
              <div className="tl-week-col-head-top">
                <span className="tl-week-day-name">{day.day_short}</span>
                <span className={`tl-week-day-num tabular ${day.is_today ? "today" : ""}`}>
                  {day.day_number}
                </span>
                <span className="tl-week-day-total tabular">
                  {day.active_sec > 0 ? formatDurationCompact(day.active_sec) : "—"}
                </span>
              </div>

              <div className="tl-week-day-apps" aria-label={topApps.length > 0 ? `${day.day_short}曜の主要アプリ` : undefined}>
                {topApps.length > 0 ? (
                  <>
                    {topApps.map((app) => (
                      <EntityIcon
                        key={app.entity_key}
                        entityKey={app.entity_key}
                        displayName={app.display_name}
                        entityType={app.entity_type}
                        browserFamily={app.browser_family}
                        brandColor={app.brand_color}
                        size={14}
                      />
                    ))}
                    {extraApps > 0 && (
                      <span className="tl-week-day-apps-more tabular">+{extraApps}</span>
                    )}
                  </>
                ) : (
                  <span className="tl-week-day-apps-empty">—</span>
                )}
              </div>
            </button>
          );
        })}
      </div>

      {/* 7-Column Interactive Calendar Grid */}
      <div
        className="tl-canvas-scroll"
        ref={scrollRef}
        onClick={(e) => {
          if (e.target === e.currentTarget) onClearSelection?.();
        }}
      >
        <div
          className="tl-week-stage"
          style={{ height: stageHeight + WEEK_STAGE_TOP_PAD + WEEK_STAGE_BOTTOM_PAD }}
        >
          {gridMarks.map((mark) => {
            const top = mark.offsetPx + WEEK_STAGE_TOP_PAD;
            if (mark.level === "hour") {
              return (
                <div key={mark.key} className="tl-week-hour-line" style={{ top }}>
                  <span className="tl-hour-label tabular">
                    {mark.label && (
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
                {mark.label && (
                  <span className="tl-sub-hour-label tabular">{mark.label}</span>
                )}
              </div>
            );
          })}

          <div
            className="tl-week-cols"
            style={{ top: WEEK_STAGE_TOP_PAD, height: stageHeight }}
            onClick={(e) => {
              if (e.target === e.currentTarget) onClearSelection?.();
            }}
          >
            {dayColumns.map(({ day, positioned, nowTop }, dayIdx) => (
              <div
                key={day.logical_date}
                className={`tl-week-col ${day.is_today ? "today" : ""}`}
                onClick={(e) => {
                  if (e.target === e.currentTarget) onClearSelection?.();
                }}
              >
                {positioned.map((pos) => {
                  const { block, top, height, lane, colSpan, totalCols } = pos;
                  const isSelected = selectedBlockKey === block.block_key;
                  const isMuted =
                    block.kind === "activity" && mutedCategories.has(block.category_id);
                  const widthRatio = colSpan / totalCols;
                  const items = block.items ?? [];
                  const primaryItem = items[0];
                  const secondaryItems = items.slice(1);
                  const isActivity = block.kind === "activity";
                  const appHeadline = isActivity
                    ? primaryItem?.display_name || block.primary_entity_name || block.category_name
                    : block.title;
                  const duration = formatDurationCompact(block.duration_sec);
                  const accentStripe = isActivity
                    ? buildAccentStripeBackground(block.categoryBreakdown, block.category_color)
                    : block.category_color;

                  const leftStyle =
                    lane === 0 ? "3px" : `calc(${(lane / totalCols) * 100}% + 2px)`;
                  const widthStyle =
                    colSpan === totalCols
                      ? "calc(100% - 6px)"
                      : `calc(${widthRatio * 100}% - 4px)`;

                  const showSecondRow = isActivity && height >= 34 && widthRatio >= 0.65;
                  const showExpandedApps =
                    isActivity && height >= 64 && widthRatio >= 0.7 && items.length > 1;
                  const availableExtraSlots = showExpandedApps
                    ? Math.floor((height - 46 + 2.5) / 15)
                    : 0;
                  const maxExtraRows =
                    availableExtraSlots <= 0
                      ? 0
                      : secondaryItems.length <= availableExtraSlots
                        ? secondaryItems.length
                        : Math.max(1, availableExtraSlots - 1);

                  const ariaSummary = isActivity
                    ? `${appHeadline}${secondaryItems.length > 0 ? ` ほか${secondaryItems.length}件` : ""}（${block.category_name}） ${duration}（${formatAnchorClock(block.start_at)} – ${formatAnchorClock(block.end_at)}）`
                    : `${block.title} ${duration}（${block.start_label} – ${block.end_label}）`;

                  return (
                    <button
                      key={block.id}
                      type="button"
                      aria-label={ariaSummary}
                      className={`tl-week-block ${!isActivity ? "is-break" : ""} ${block.isConsolidated ? "is-consolidated" : ""} ${height < 30 ? "is-slim" : ""} ${isSelected ? "selected" : ""} ${isMuted ? "muted" : ""}`}
                      style={
                        {
                          top,
                          height,
                          left: leftStyle,
                          width: widthStyle,
                          "--blk-color": block.category_color,
                          "--blk-stripe": accentStripe,
                        } as CSSProperties
                      }
                      onClick={() => {
                        setHovered(null);
                        onSelectBlock(block);
                      }}
                      onMouseEnter={() => {
                        if (!isSelected) setHovered({ dayIdx, dayShort: day.day_short, pos });
                      }}
                      onMouseLeave={() =>
                        setHovered((prev) => (prev?.pos.block.id === block.id ? null : prev))
                      }
                    >
                      {height >= 14 && (
                        <span className="tl-week-block-head">
                          {isActivity && primaryItem && widthRatio >= 0.6 && (
                            <EntityIcon
                              entityKey={primaryItem.entity_key}
                              displayName={primaryItem.display_name}
                              entityType={primaryItem.entity_type}
                              browserFamily={primaryItem.browser_family}
                              brandColor={primaryItem.brand_color}
                              size={13}
                            />
                          )}
                          <span className="tl-week-block-title">{appHeadline}</span>
                          {isActivity && !showSecondRow && secondaryItems.length > 0 && widthRatio >= 0.7 && (
                            <span className="tl-week-block-extra tabular">
                              +{secondaryItems.length}
                            </span>
                          )}
                        </span>
                      )}

                      {showSecondRow && !showExpandedApps && (
                        <span className="tl-week-block-sub">
                          {secondaryItems.length > 0 ? (
                            <span className="tl-week-block-icons" aria-hidden="true">
                              {secondaryItems.slice(0, 3).map((it) => (
                                <EntityIcon
                                  key={it.entity_key}
                                  entityKey={it.entity_key}
                                  displayName={it.display_name}
                                  entityType={it.entity_type}
                                  browserFamily={it.browser_family}
                                  brandColor={it.brand_color}
                                  size={12}
                                />
                              ))}
                              {secondaryItems.length > 3 && (
                                <span className="tl-week-block-extra tabular">
                                  +{secondaryItems.length - 3}
                                </span>
                              )}
                            </span>
                          ) : (
                            <span className="tl-week-block-cat">{block.category_name}</span>
                          )}
                          <span className="tl-week-block-time tabular">{duration}</span>
                        </span>
                      )}

                      {showExpandedApps && (
                        <span className="tl-week-block-app-list">
                          <span className="tl-week-block-meta-row">
                            <span className="tl-week-block-cat">{block.category_name}</span>
                            <span className="tl-week-block-time tabular">{duration}</span>
                          </span>
                          {secondaryItems.slice(0, maxExtraRows).map((it) => (
                            <span key={it.entity_key} className="tl-week-block-app-row">
                              <EntityIcon
                                entityKey={it.entity_key}
                                displayName={it.display_name}
                                entityType={it.entity_type}
                                browserFamily={it.browser_family}
                                brandColor={it.brand_color}
                                size={11}
                              />
                              <span className="tl-week-block-app-name">{it.display_name}</span>
                              <span className="tl-week-block-app-dur tabular">
                                {formatDurationCompact(it.duration_sec)}
                              </span>
                            </span>
                          ))}
                          {secondaryItems.length > maxExtraRows && (
                            <span className="tl-week-block-more tabular">
                              +{secondaryItems.length - maxExtraRows} アプリ
                            </span>
                          )}
                        </span>
                      )}
                    </button>
                  );
                })}

                {nowTop !== null && <div className="tl-week-now-line" style={{ top: nowTop }} />}
              </div>
            ))}

            {hovered && hovered.pos.block.block_key !== selectedBlockKey && (
              <TimelineHoverPopover
                block={hovered.pos.block}
                dayPrefix={hovered.dayShort}
                style={{
                  top: Math.max(
                    8,
                    hovered.pos.top + 195 > stageHeight
                      ? Math.max(8, hovered.pos.top - 175)
                      : hovered.pos.top + 6,
                  ),
                  left:
                    hovered.dayIdx < 4
                      ? `min(${((hovered.dayIdx + 1) / 7) * 100}% + 8px, var(--tl-pop-max-offset))`
                      : undefined,
                  right:
                    hovered.dayIdx >= 4
                      ? `min(${((7 - hovered.dayIdx) / 7) * 100}% + 8px, var(--tl-pop-max-offset))`
                      : undefined,
                }}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
