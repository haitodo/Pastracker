import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { getTimelineDayView, getWeekTimelineView } from "../api";
import { refreshWhileVisible } from "../liveRefresh";
import { currentLogicalDate, shiftIsoDate } from "../dates";
import {
  formatDurationCompact,
  formatIsoDateJa,
  type CategoryDef,
  type DeviceScope,
  type TimelineBlock,
  type TimelineDayViewModel,
  type WeekTimelineViewModel,
} from "../types";
import { ChevronLeftIcon, ChevronRightIcon, SlidersIcon } from "./NavIcons";
import { TimelineCanvasDay } from "./timeline/TimelineCanvasDay";
import { TimelineCanvasWeek } from "./timeline/TimelineCanvasWeek";
import "../views/timeline.css";

export interface TimelineHeaderSummary {
  mode: "day" | "week";
  dateLabel: string;
  totalSec: number | null;
  windowsSec: number;
  androidSec: number;
}

interface Props {
  dayCutoffHour: number;
  scope: DeviceScope;
  isPaused?: boolean;
  initialDayVm?: TimelineDayViewModel | null;
  refreshTrigger?: number;
  selectedBlockKey?: string | null;
  onSelectBlock?: (block: TimelineBlock | null) => void;
  onActiveBlockSync?: (block: TimelineBlock | null) => void;
  onHeaderSummaryChange?: (summary: TimelineHeaderSummary) => void;
  onTodaySnapshot?: (vm: TimelineDayViewModel) => void;
  onWeekTodaySummary?: (activeSec: number, categories: CategoryDef[]) => void;
  onResumeCollection?: () => void;
  onOpenCategoryManager?: () => void;
}

type TimelineMode = "day" | "week";

export function ActivityTimelinePanel({
  dayCutoffHour,
  scope,
  isPaused = false,
  initialDayVm,
  refreshTrigger = 0,
  selectedBlockKey: controlledSelectedBlockKey,
  onSelectBlock,
  onActiveBlockSync,
  onHeaderSummaryChange,
  onTodaySnapshot,
  onWeekTodaySummary,
  onResumeCollection,
  onOpenCategoryManager,
}: Props) {
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [mode, setMode] = useState<TimelineMode>("day");
  const [trimToActive, setTrimToActive] = useState(true);
  const [scrollToNowTick, setScrollToNowTick] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);

  const [dayVm, setDayVm] = useState<TimelineDayViewModel | null>(() => initialDayVm ?? null);
  const [weekVm, setWeekVm] = useState<WeekTimelineViewModel | null>(null);
  const [failed, setFailed] = useState(false);

  const [mutedCategories, setMutedCategories] = useState<Set<string>>(() => new Set());
  const [showIdle, setShowIdle] = useState(true);
  const [internalBlockKey, setInternalBlockKey] = useState<string | null>(null);

  const isControlled = controlledSelectedBlockKey !== undefined;
  const selectedBlockKey = isControlled ? controlledSelectedBlockKey : internalBlockKey;

  const usedBootRef = useRef(false);
  const onTodaySnapshotRef = useRef(onTodaySnapshot);
  onTodaySnapshotRef.current = onTodaySnapshot;
  const onWeekTodaySummaryRef = useRef(onWeekTodaySummary);
  onWeekTodaySummaryRef.current = onWeekTodaySummary;
  const onActiveBlockSyncRef = useRef(onActiveBlockSync);
  onActiveBlockSyncRef.current = onActiveBlockSync;
  const onHeaderSummaryChangeRef = useRef(onHeaderSummaryChange);
  onHeaderSummaryChangeRef.current = onHeaderSummaryChange;

  const today = currentLogicalDate(dayCutoffHour);
  const displayDate = selectedDate ?? today;

  const reload = useCallback(() => {
    setRefreshTick((t) => t + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      setFailed(false);
      try {
        if (mode === "week") {
          const w = await getWeekTimelineView(selectedDate, dayCutoffHour, scope);
          if (!cancelled) {
            setWeekVm(w);
            const todayCol = w.days.find((d) => d.is_today);
            if (todayCol) {
              onWeekTodaySummaryRef.current?.(todayCol.active_sec, w.categories);
            }
          }
        } else {
          const day = await getTimelineDayView(selectedDate, dayCutoffHour, scope);
          if (!cancelled) {
            setDayVm(day);
            if (selectedDate === null && day.is_today) {
              onTodaySnapshotRef.current?.(day);
            }
          }
        }
      } catch {
        if (!cancelled) {
          setFailed(true);
        }
      }
    };

    const canReuseBoot =
      !usedBootRef.current &&
      initialDayVm != null &&
      mode === "day" &&
      selectedDate === null &&
      scope === "all" &&
      dayCutoffHour === initialDayVm.day_cutoff_hour &&
      refreshTick === 0 &&
      refreshTrigger === 0;

    usedBootRef.current = true;
    if (canReuseBoot) {
      setDayVm(initialDayVm);
      if (initialDayVm.is_today) {
        onTodaySnapshotRef.current?.(initialDayVm);
      }
    }

    let stopRefresh: (() => void) | undefined;
    if (selectedDate === null) {
      stopRefresh = refreshWhileVisible(load, !canReuseBoot);
    } else {
      void load();
    }

    return () => {
      cancelled = true;
      stopRefresh?.();
    };
  }, [dayCutoffHour, initialDayVm, isPaused, mode, refreshTick, refreshTrigger, scope, selectedDate]);

  const categories = useMemo(
    () => (mode === "week" ? weekVm?.categories : dayVm?.categories) ?? [],
    [mode, weekVm, dayVm],
  );

  const selectedBlock: TimelineBlock | null = useMemo(() => {
    if (!selectedBlockKey) return null;
    if (mode === "day" && dayVm) {
      return dayVm.blocks.find((b) => b.block_key === selectedBlockKey) ?? null;
    }
    if (mode === "week" && weekVm) {
      for (const col of weekVm.days) {
        const hit = col.blocks.find((b) => b.block_key === selectedBlockKey);
        if (hit) return hit;
      }
    }
    return null;
  }, [selectedBlockKey, mode, dayVm, weekVm]);

  useEffect(() => {
    onActiveBlockSyncRef.current?.(selectedBlock);
  }, [selectedBlock]);

  const clearSelection = useCallback(() => {
    if (!isControlled) setInternalBlockKey(null);
    onSelectBlock?.(null);
  }, [isControlled, onSelectBlock]);

  const toggleBlock = useCallback(
    (block: TimelineBlock) => {
      const next = selectedBlockKey === block.block_key ? null : block;
      if (!isControlled) setInternalBlockKey(next?.block_key ?? null);
      onSelectBlock?.(next);
    },
    [isControlled, onSelectBlock, selectedBlockKey],
  );

  const categoryDurations = useMemo(() => {
    const map = new Map<string, number>();
    if (mode === "day" && dayVm) {
      for (const slice of dayVm.summary.category_donut) {
        map.set(slice.category_id, slice.duration_sec);
      }
    } else if (mode === "week" && weekVm) {
      for (const col of weekVm.days) {
        for (const b of col.blocks) {
          if (b.kind === "activity") {
            map.set(b.category_id, (map.get(b.category_id) ?? 0) + b.duration_sec);
          }
        }
      }
    }
    return map;
  }, [mode, dayVm, weekVm]);

  const chooseDate = (date: string) => {
    setSelectedDate(date === today ? null : date);
    clearSelection();
  };

  const toggleMuteCategory = (catId: string) => {
    setMutedCategories((prev) => {
      const next = new Set(prev);
      if (next.has(catId)) next.delete(catId);
      else next.add(catId);
      return next;
    });
  };

  const centerTitle =
    mode === "week"
      ? weekVm?.week_range_label ?? formatIsoDateJa(displayDate)
      : dayVm?.date_subtitle ?? formatIsoDateJa(displayDate);

  const centerTotalSec = mode === "week" ? weekVm?.week_total_sec ?? null : dayVm?.active_sec ?? null;
  const windowsSec = mode === "day" ? dayVm?.windows_sec ?? 0 : 0;
  const androidSec = mode === "day" ? dayVm?.android_sec ?? 0 : 0;

  useEffect(() => {
    onHeaderSummaryChangeRef.current?.({
      mode,
      dateLabel: centerTitle,
      totalSec: centerTotalSec,
      windowsSec,
      androidSec,
    });
  }, [mode, centerTitle, centerTotalSec, windowsSec, androidSec]);

  const hasActiveFilter = mutedCategories.size > 0 || !showIdle;

  return (
    <section className="tab-view activity-timeline-panel" aria-label="タイムライン">
      {/* Row 1: Unified Primary Toolbar (Date Navigation + Range & Scale Controls) */}
      <div className="tab-toolbar">
        <div className="tab-toolbar-left">
          <div className="activity-timeline-controls" role="group" aria-label="表示日を変更">
            <button
              type="button"
              className="nav-step-btn"
              aria-label={mode === "week" ? "前の週" : "前の日"}
              disabled={displayDate <= "0001-01-01"}
              onClick={() => chooseDate(shiftIsoDate(displayDate, mode === "week" ? -7 : -1))}
            >
              <ChevronLeftIcon />
            </button>
            <button
              type="button"
              className="nav-step-btn"
              aria-label={mode === "week" ? "次の週" : "次の日"}
              disabled={displayDate >= today}
              onClick={() => {
                const next = shiftIsoDate(displayDate, mode === "week" ? 7 : 1);
                chooseDate(next > today ? today : next);
              }}
            >
              <ChevronRightIcon />
            </button>
            <button
              type="button"
              className="nav-step-btn"
              aria-pressed={selectedDate === null}
              onClick={() => chooseDate(today)}
            >
              {mode === "week" ? "今週" : "今日"}
            </button>
            <input
              className="activity-timeline-date"
              type="date"
              aria-label="タイムラインの表示日"
              min="0001-01-01"
              max={today}
              value={displayDate}
              onChange={(event) => {
                const { value, validity } = event.currentTarget;
                if (value && validity.valid) chooseDate(value);
              }}
            />
          </div>

          <span className="toolbar-date-label tabular">{centerTitle}</span>
        </div>

        <div className="tab-toolbar-right">
          {mode === "day" && dayVm?.is_today && (
            <button
              type="button"
              className="toolbar-chip-btn"
              onClick={() => setScrollToNowTick((t) => t + 1)}
              title="現在時刻のラインまでスクロール"
            >
              現在時刻
            </button>
          )}

          <div className="segmented" role="group" aria-label="表示時間帯">
            <button
              type="button"
              className="seg-btn"
              aria-pressed={trimToActive}
              onClick={() => setTrimToActive(true)}
              title="稼働している時間帯だけを表示して余白を省きます"
            >
              稼働帯
            </button>
            <button
              type="button"
              className="seg-btn"
              aria-pressed={!trimToActive}
              onClick={() => setTrimToActive(false)}
              title="24時間すべてを表示します"
            >
              24h
            </button>
          </div>

          <div className="segmented" role="group" aria-label="表示期間">
            <button
              type="button"
              className="seg-btn"
              aria-pressed={mode === "day"}
              onClick={() => {
                setMode("day");
                clearSelection();
              }}
            >
              日
            </button>
            <button
              type="button"
              className="seg-btn"
              aria-pressed={mode === "week"}
              onClick={() => {
                setMode("week");
                clearSelection();
              }}
            >
              週
            </button>
          </div>
        </div>
      </div>

      {/* Row 2: Unified Category Filter Strip */}
      <div className="tab-filterbar" role="toolbar" aria-label="カテゴリ表示切替">
        <div className="filterbar-chips">
          {categories.map((cat) => {
            const muted = mutedCategories.has(cat.id);
            const dur = categoryDurations.get(cat.id) ?? 0;
            return (
              <button
                key={cat.id}
                type="button"
                className={`filter-chip ${muted ? "muted" : "active"}`}
                aria-pressed={!muted}
                onClick={() => toggleMuteCategory(cat.id)}
                title={muted ? `${cat.name} を強調表示に戻す` : `${cat.name} を薄く表示する`}
              >
                <span className="filter-chip-dot" style={{ background: cat.color_hex }} />
                <span>{cat.name}</span>
                {dur > 0 && (
                  <span className="filter-chip-meta tabular">{formatDurationCompact(dur)}</span>
                )}
              </button>
            );
          })}
          <button
            type="button"
            className={`filter-chip ${!showIdle ? "muted" : "active"}`}
            aria-pressed={showIdle}
            onClick={() => setShowIdle((v) => !v)}
          >
            <span>離席・中断</span>
          </button>
          {hasActiveFilter && (
            <button
              type="button"
              className="filterbar-reset-btn"
              onClick={() => {
                setMutedCategories(new Set());
                setShowIdle(true);
              }}
            >
              リセット
            </button>
          )}
        </div>

        {onOpenCategoryManager && (
          <div className="filterbar-actions">
            <button
              type="button"
              className="toolbar-chip-btn"
              onClick={onOpenCategoryManager}
            >
              <SlidersIcon />
              <span>カテゴリ編集</span>
            </button>
          </div>
        )}
      </div>

      {failed && (
        <div className="activity-timeline-notice" role="status">
          <span>タイムラインを読み込めませんでした。</span>
          <button type="button" className="pill-btn" onClick={reload}>
            再読み込み
          </button>
        </div>
      )}

      <div className="tl-canvas-pane">
        {mode === "day" && dayVm ? (
          <TimelineCanvasDay
            data={dayVm}
            mutedCategories={mutedCategories}
            showIdle={showIdle}
            trimToActive={trimToActive}
            scrollToNowTick={scrollToNowTick}
            selectedBlockKey={selectedBlockKey}
            onSelectBlock={toggleBlock}
            onClearSelection={clearSelection}
            onResumeCollection={onResumeCollection}
          />
        ) : mode === "week" && weekVm ? (
          <TimelineCanvasWeek
            data={weekVm}
            mutedCategories={mutedCategories}
            showIdle={showIdle}
            trimToActive={trimToActive}
            selectedBlockKey={selectedBlockKey}
            onSelectBlock={toggleBlock}
            onClearSelection={clearSelection}
            onJumpToDay={(date) => {
              chooseDate(date);
              setMode("day");
            }}
          />
        ) : failed ? null : (
          <div className="tl-canvas-shell tl-canvas-loading">
            <p className="activity-timeline-notice" role="status">
              読み込み中…
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
