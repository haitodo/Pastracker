import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  formatDurationCompact,
  type TimelineBlock,
  type TimelineDayViewModel,
} from "../../types";
import { EntityIcon } from "../EntityIcon";
import { TimelineHoverPopover } from "./TimelineHoverPopover";
import {
  computeActiveHourRange,
  layoutTimelineBlocks,
  type PositionedTimelineBlock,
} from "./timelineLayout";

/** Unified Proton Calendar-inspired vertical scale (1 hour = 76px) */
const DAY_PX_PER_HOUR = 76;
const DAY_PX_PER_MIN = DAY_PX_PER_HOUR / 60;

interface Props {
  data: TimelineDayViewModel;
  mutedCategories: Set<string>;
  showIdle: boolean;
  selectedBlockKey: string | null;
  onSelectBlock: (block: TimelineBlock) => void;
  onClearSelection?: () => void;
  onResumeCollection?: () => void;
}

function summarizeApps(block: TimelineBlock): string {
  const names = block.items
    .slice(0, 3)
    .map((it) => it.display_name)
    .filter(Boolean);
  if (names.length === 0) return block.primary_entity_name;
  const extra = block.items.length - names.length;
  return extra > 0 ? `${names.join(" · ")} +${extra}` : names.join(" · ");
}

export function TimelineCanvasDay({
  data,
  mutedCategories,
  showIdle,
  selectedBlockKey,
  onSelectBlock,
  onClearSelection,
  onResumeCollection,
}: Props) {
  const [trimToActive, setTrimToActive] = useState(true);
  const [hovered, setHovered] = useState<PositionedTimelineBlock | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const handleBlockClick = (block: TimelineBlock) => {
    setHovered(null);
    onSelectBlock(block);
  };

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
    );
  }, [trimToActive, data.start_at, visibleBlocks, data.is_today, data.as_of_ms]);

  const visibleStartMs = data.start_at + hourRange.startHourOffset * 3_600_000;
  const visibleEndMs = data.start_at + hourRange.endHourOffset * 3_600_000;
  const visibleHours = Math.max(1, hourRange.endHourOffset - hourRange.startHourOffset);
  const baseStageHeight = visibleHours * DAY_PX_PER_HOUR;

  const positioned = useMemo(
    () =>
      layoutTimelineBlocks(visibleBlocks, visibleStartMs, visibleEndMs, DAY_PX_PER_HOUR, {
        minActivityHeight: 28,
        minBreakHeight: 18,
        verticalGap: 4,
        maxLanes: 4,
      }),
    [visibleBlocks, visibleStartMs, visibleEndMs],
  );

  const stageHeight = useMemo(() => {
    let maxBottom = baseStageHeight;
    for (const p of positioned) {
      if (p.top + p.height + 16 > maxBottom) maxBottom = p.top + p.height + 16;
    }
    return maxBottom;
  }, [baseStageHeight, positioned]);

  const hourMarks = useMemo(() => {
    const out: Array<{ idx: number; offsetPx: number; label: string; isNextDay: boolean }> = [];
    for (let h = hourRange.startHourOffset; h <= hourRange.endHourOffset; h++) {
      const rawHour = data.day_cutoff_hour + h;
      const clockHour = rawHour % 24;
      out.push({
        idx: h,
        offsetPx: (h - hourRange.startHourOffset) * DAY_PX_PER_HOUR,
        label: `${String(clockHour).padStart(2, "0")}:00`,
        isNextDay: rawHour >= 24,
      });
    }
    return out;
  }, [data.day_cutoff_hour, hourRange.startHourOffset, hourRange.endHourOffset]);

  const nowOffsetY = useMemo(() => {
    if (!data.is_today) return null;
    if (data.as_of_ms < visibleStartMs || data.as_of_ms > visibleEndMs) return null;
    return ((data.as_of_ms - visibleStartMs) / 60_000) * DAY_PX_PER_MIN;
  }, [data.is_today, data.as_of_ms, visibleStartMs, visibleEndMs]);

  const nowClockLabel = useMemo(() => {
    const fmt = new Intl.DateTimeFormat("ja-JP", {
      timeZone: data.time_zone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    return fmt.format(data.as_of_ms);
  }, [data.as_of_ms, data.time_zone]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (data.is_today && nowOffsetY !== null) {
      el.scrollTop = Math.max(0, nowOffsetY - el.clientHeight * 0.52);
      return;
    }
    const first = positioned.find((p) => p.block.kind === "activity");
    if (first) {
      el.scrollTop = Math.max(0, first.top - 24);
    } else {
      el.scrollTop = 0;
    }
  }, [data.logical_date, trimToActive]); // eslint-disable-line react-hooks/exhaustive-deps

  const scrollToNow = () => {
    if (!scrollRef.current || nowOffsetY === null) return;
    scrollRef.current.scrollTo({
      top: Math.max(0, nowOffsetY - scrollRef.current.clientHeight * 0.5),
      behavior: "smooth",
    });
  };

  return (
    <div className="tl-canvas-shell">
      {/* Minimal Proton Calendar-style Subbar */}
      <div className="tl-canvas-toolbar">
        <div className="tl-canvas-stats">
          <span>
            稼働 <strong className="tabular">{formatDurationCompact(data.active_sec)}</strong>
          </span>
          {data.windows_sec > 0 && (
            <span className="tl-stat-dev">
              <i className="tl-origin tl-windows" />
              <span className="tabular">{formatDurationCompact(data.windows_sec)}</span>
            </span>
          )}
          {data.android_sec > 0 && (
            <span className="tl-stat-dev">
              <i className="tl-origin tl-android" />
              <span className="tabular">{formatDurationCompact(data.android_sec)}</span>
            </span>
          )}
        </div>

        <div className="tl-canvas-tools">
          {data.is_today && nowOffsetY !== null && (
            <button type="button" className="tl-mini-chip" onClick={scrollToNow}>
              現在時刻
            </button>
          )}
          <button
            type="button"
            className={`tl-mini-chip ${trimToActive ? "active" : ""}`}
            aria-pressed={trimToActive}
            onClick={() => setTrimToActive((v) => !v)}
            title="稼働している時間帯だけを表示して余白を省きます"
          >
            {trimToActive ? "稼働帯" : "24h"}
          </button>
        </div>
      </div>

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

      {/* Proton Calendar-inspired Vertical Day Grid */}
      <div
        className="tl-canvas-scroll"
        ref={scrollRef}
        onClick={(e) => {
          if (e.target === e.currentTarget) onClearSelection?.();
        }}
      >
        <div
          className="tl-day-stage"
          style={{ height: stageHeight + 28 }}
          onClick={(e) => {
            if (e.target === e.currentTarget) onClearSelection?.();
          }}
        >
          {/* Gutter vertical divider line */}
          <div className="tl-gutter-divider" aria-hidden="true" />

          {nowOffsetY !== null && nowOffsetY < baseStageHeight && (
            <div
              className="tl-future-veil"
              style={{ top: nowOffsetY + 14, height: baseStageHeight - nowOffsetY }}
            />
          )}

          {/* Hour + 30-min Hairline Grid */}
          {hourMarks.map((mark, idx) => {
            const top = mark.offsetPx + 14;
            const isLast = idx === hourMarks.length - 1;
            return (
              <div key={mark.idx}>
                <div className="tl-hour-line" style={{ top }}>
                  <span className="tl-hour-label tabular">
                    {mark.isNextDay && <em className="tl-next-prefix">翌</em>}
                    {mark.label}
                  </span>
                  <span className="tl-hour-rule" />
                </div>
                {!isLast && (
                  <div
                    className="tl-half-hour-line"
                    style={{ top: top + DAY_PX_PER_HOUR / 2 }}
                  />
                )}
              </div>
            );
          })}

          {/* Unified Category Event Cards Layer */}
          <div
            className="tl-blocks-layer"
            style={{ top: 14, height: stageHeight }}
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
              const isSpacious = height >= 84 && !isNarrow;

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
                    className={`tl-cal-break ${isSelected ? "selected" : ""}`}
                    style={{ top, height, left: leftStyle, width: widthStyle }}
                    onClick={() => handleBlockClick(block)}
                    onMouseEnter={() => setHovered(isSelected ? null : pos)}
                    onMouseLeave={() => setHovered((p) => (p?.block.id === block.id ? null : p))}
                  >
                    <span className="tl-break-label">
                      {block.kind === "idle" ? "Ⅱ" : "–"} {block.title}
                    </span>
                    {height >= 16 && !isNarrow && (
                      <span className="tl-break-meta tabular">
                        {formatDurationCompact(block.duration_sec)}
                      </span>
                    )}
                  </button>
                );
              }

              const iconItems = block.items.slice(0, isNarrow ? 2 : 5);
              const appsSummary = summarizeApps(block);

              return (
                <div key={block.id} className="tl-block-wrap">
                  {isShifted && (
                    <span
                      className="tl-time-anchor-tick"
                      style={{ top: trueTop, background: block.category_color }}
                      aria-hidden="true"
                    />
                  )}
                  <button
                    type="button"
                    className={`tl-cal-event ${isMultiLine ? "is-multi" : "is-compact"} ${isSpacious ? "is-spacious" : ""} ${isSelected ? "selected" : ""} ${isMuted ? "muted" : ""} ${block.is_current ? "current" : ""}`}
                    style={
                      {
                        top,
                        height,
                        left: leftStyle,
                        width: widthStyle,
                        "--blk-color": block.category_color,
                      } as CSSProperties
                    }
                    onClick={() => handleBlockClick(block)}
                    onMouseEnter={() => setHovered(isSelected ? null : pos)}
                    onMouseLeave={() => setHovered((p) => (p?.block.id === block.id ? null : p))}
                  >
                    <div className="tl-cal-body">
                      {/* Row 1: Category Name + Time Range + Duration */}
                      <div className="tl-cal-row1">
                        {!isMultiLine && iconItems[0] && (
                          <EntityIcon
                            entityKey={iconItems[0].entity_key}
                            displayName={iconItems[0].display_name}
                            entityType={iconItems[0].entity_type}
                            browserFamily={iconItems[0].browser_family}
                            brandColor={iconItems[0].brand_color}
                            size={16}
                          />
                        )}
                        <strong className="tl-cal-cat">{block.category_name}</strong>
                        {!isMultiLine && !isNarrow && (
                          <span className="tl-cal-inline-apps">{appsSummary}</span>
                        )}
                        {isMultiLine && !isNarrow && (
                          <span className="tl-cal-range tabular">
                            {block.start_label} – {block.end_label}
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

                      {/* Row 3 (tall blocks): Subtle count & device chips */}
                      {isSpacious && (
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
                    hovered.top + hovered.height + 190 > stageHeight
                      ? Math.max(8, hovered.top - 172)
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
            <div className="tl-now-line" style={{ top: nowOffsetY + 14 }}>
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
