import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  formatDurationCompact,
  type TimelineBlock,
  type WeekTimelineViewModel,
} from "../../types";
import { EntityIcon } from "../EntityIcon";
import { TimelineHoverPopover } from "./TimelineHoverPopover";
import {
  computeActiveHourRange,
  layoutTimelineBlocks,
  type PositionedTimelineBlock,
} from "./timelineLayout";

interface Props {
  data: WeekTimelineViewModel;
  mutedCategories: Set<string>;
  showIdle: boolean;
  selectedBlockKey: string | null;
  onSelectBlock: (block: TimelineBlock) => void;
  onClearSelection?: () => void;
  onJumpToDay: (logicalDate: string) => void;
}

const WEEK_PX_PER_HOUR = 60;

export function TimelineCanvasWeek({
  data,
  mutedCategories,
  showIdle,
  selectedBlockKey,
  onSelectBlock,
  onClearSelection,
  onJumpToDay,
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [trimToActive, setTrimToActive] = useState(true);
  const [hovered, setHovered] = useState<{
    dayIdx: number;
    dayShort: string;
    pos: PositionedTimelineBlock;
  } | null>(null);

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
    return computeActiveHourRange(0, normalizedBlocks, relNow);
  }, [trimToActive, data.days, data.as_of_ms, showIdle]);

  const visibleHours = Math.max(1, hourRange.endHourOffset - hourRange.startHourOffset);
  const baseStageHeight = visibleHours * WEEK_PX_PER_HOUR;

  const dayColumns = useMemo(() => {
    return data.days.map((day) => {
      const visStart = day.start_at + hourRange.startHourOffset * 3_600_000;
      const visEnd = day.start_at + hourRange.endHourOffset * 3_600_000;
      const blocks = day.blocks.filter((b) => showIdle || b.kind === "activity");
      const positioned = layoutTimelineBlocks(blocks, visStart, visEnd, WEEK_PX_PER_HOUR, {
        minActivityHeight: 18,
        minBreakHeight: 11,
        verticalGap: 3,
        maxLanes: 2,
        preferExactHeightBeforeSplit: true,
      });
      const nowTop =
        day.is_today && data.as_of_ms >= visStart && data.as_of_ms <= visEnd
          ? ((data.as_of_ms - visStart) / 60_000) * (WEEK_PX_PER_HOUR / 60)
          : null;
      return { day, positioned, nowTop };
    });
  }, [data.days, data.as_of_ms, hourRange, showIdle]);

  const stageHeight = useMemo(() => {
    let maxH = baseStageHeight;
    for (const col of dayColumns) {
      for (const p of col.positioned) {
        if (p.top + p.height + 14 > maxH) maxH = p.top + p.height + 14;
      }
    }
    return maxH;
  }, [baseStageHeight, dayColumns]);

  const hourMarks = useMemo(() => {
    const out: Array<{ idx: number; offsetPx: number; label: string; isNextDay: boolean }> = [];
    for (let h = hourRange.startHourOffset; h <= hourRange.endHourOffset; h++) {
      const raw = data.day_cutoff_hour + h;
      out.push({
        idx: h,
        offsetPx: (h - hourRange.startHourOffset) * WEEK_PX_PER_HOUR,
        label: `${String(raw % 24).padStart(2, "0")}:00`,
        isNextDay: raw >= 24,
      });
    }
    return out;
  }, [data.day_cutoff_hour, hourRange]);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [data.week_start_date, trimToActive]);

  return (
    <div className="tl-canvas-shell tl-week-shell">
      <div className="tl-canvas-toolbar">
        <div className="tl-canvas-stats">
          <span>
            週間合計 <strong className="tabular">{formatDurationCompact(data.week_total_sec)}</strong>
          </span>
          <span className="tl-canvas-hint">曜日をクリックすると日表示に切り替わります</span>
        </div>

        <div className="tl-canvas-tools">
          <button
            type="button"
            className={`tl-mini-chip ${trimToActive ? "active" : ""}`}
            aria-pressed={trimToActive}
            onClick={() => setTrimToActive((v) => !v)}
          >
            {trimToActive ? "稼働帯" : "24h"}
          </button>
        </div>
      </div>

      {/* Proton Calendar-style Clean Day Headers */}
      <div className="tl-week-head-grid">
        <div className="tl-week-gutter-head" />
        {data.days.map((day) => (
          <button
            key={day.logical_date}
            type="button"
            className={`tl-week-col-head ${day.is_today ? "today" : ""}`}
            onClick={() => onJumpToDay(day.logical_date)}
            title={`${day.logical_date} の日別カレンダーを開く`}
          >
            <span className="tl-week-day-name">{day.day_short}</span>
            <span className={`tl-week-day-num tabular ${day.is_today ? "today" : ""}`}>
              {day.day_number}
            </span>
            <span className="tl-week-day-total tabular">
              {day.active_sec > 0 ? formatDurationCompact(day.active_sec) : "—"}
            </span>
          </button>
        ))}
      </div>

      {/* 7-Column Proton Calendar Grid */}
      <div
        className="tl-canvas-scroll"
        ref={scrollRef}
        onClick={(e) => {
          if (e.target === e.currentTarget) onClearSelection?.();
        }}
      >
        <div className="tl-week-stage" style={{ height: stageHeight + 24 }}>
          {hourMarks.map((mark) => (
            <div key={mark.idx} className="tl-week-hour-line" style={{ top: mark.offsetPx + 12 }}>
              <span className="tl-hour-label tabular">
                {mark.isNextDay && <em className="tl-next-prefix">翌</em>}
                {mark.label}
              </span>
              <span className="tl-hour-rule" />
            </div>
          ))}

          <div
            className="tl-week-cols"
            style={{ top: 12, height: stageHeight }}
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
                  const primaryItem = block.items[0];
                  const title = block.kind === "activity" ? block.category_name : block.title;
                  const duration = formatDurationCompact(block.duration_sec);

                  const leftStyle =
                    lane === 0 ? "3px" : `calc(${(lane / totalCols) * 100}% + 2px)`;
                  const widthStyle =
                    colSpan === totalCols
                      ? "calc(100% - 6px)"
                      : `calc(${widthRatio * 100}% - 4px)`;

                  return (
                    <button
                      key={block.id}
                      type="button"
                      aria-label={`${title} ${duration}（${block.start_label} – ${block.end_label}）`}
                      className={`tl-week-block ${block.kind !== "activity" ? "is-break" : ""} ${height < 28 ? "is-slim" : ""} ${isSelected ? "selected" : ""} ${isMuted ? "muted" : ""}`}
                      style={
                        {
                          top,
                          height,
                          left: leftStyle,
                          width: widthStyle,
                          "--blk-color": block.category_color,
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
                          {block.kind === "activity" && primaryItem && height >= 20 && widthRatio >= 0.7 && (
                            <EntityIcon
                              entityKey={primaryItem.entity_key}
                              displayName={primaryItem.display_name}
                              entityType={primaryItem.entity_type}
                              browserFamily={primaryItem.browser_family}
                              brandColor={primaryItem.brand_color}
                              size={13}
                            />
                          )}
                          <span className="tl-week-block-title">{title}</span>
                        </span>
                      )}
                      {height >= 34 && widthRatio >= 0.75 && (
                        <span className="tl-week-block-time tabular">{duration}</span>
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
                    hovered.pos.top + 185 > stageHeight
                      ? Math.max(8, hovered.pos.top - 165)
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
