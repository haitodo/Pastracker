import {
  type CSSProperties,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { getTimelineDayView, getWeekTimelineView } from "../api";
import { categoryAccent } from "../categoryAccent";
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
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  SlidersIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "./NavIcons";
import {
  TimelineCanvasDay,
  type TimelineZoomCommand,
} from "./timeline/TimelineCanvasDay";
import { TimelineCanvasWeek } from "./timeline/TimelineCanvasWeek";
import {
  DAY_DEFAULT_PX_PER_HOUR,
  DAY_MAX_PX_PER_HOUR,
  DAY_MIN_PX_PER_HOUR,
  WEEK_DEFAULT_PX_PER_HOUR,
  WEEK_MAX_PX_PER_HOUR,
  WEEK_MIN_PX_PER_HOUR,
  type DisplayTimelineBlock,
} from "./timeline/timelineLayout";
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
  selectedSourceKeys?: string[];
  onSelectBlock?: (block: TimelineBlock | null) => void;
  onActiveBlockSync?: (block: TimelineBlock | null) => void;
  onHeaderSummaryChange?: (summary: TimelineHeaderSummary) => void;
  onTodaySnapshot?: (vm: TimelineDayViewModel) => void;
  onWeekTodaySummary?: (activeSec: number, categories: CategoryDef[]) => void;
  onResumeCollection?: () => void;
  onOpenCategoryManager?: () => void;
}

type TimelineMode = "day" | "week";

interface ZoomState {
  mode: "fit" | "custom";
  pxPerHour: number;
}

export function ActivityTimelinePanel({
  dayCutoffHour,
  scope,
  isPaused = false,
  initialDayVm,
  refreshTrigger = 0,
  selectedBlockKey: controlledSelectedBlockKey,
  selectedSourceKeys,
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

  const [dayZoom, setDayZoom] = useState<ZoomState>({
    mode: "custom",
    pxPerHour: DAY_DEFAULT_PX_PER_HOUR,
  });
  const [weekZoom, setWeekZoom] = useState<ZoomState>({
    mode: "custom",
    pxPerHour: WEEK_DEFAULT_PX_PER_HOUR,
  });
  const [effectiveDayPx, setEffectiveDayPx] = useState<number>(DAY_DEFAULT_PX_PER_HOUR);
  const [effectiveWeekPx, setEffectiveWeekPx] = useState<number>(WEEK_DEFAULT_PX_PER_HOUR);
  const [zoomCommand, setZoomCommand] = useState<TimelineZoomCommand | null>(null);
  const zoomCmdSeqRef = useRef(1);

  const [dayVm, setDayVm] = useState<TimelineDayViewModel | null>(() => initialDayVm ?? null);
  const [weekVm, setWeekVm] = useState<WeekTimelineViewModel | null>(null);
  const [failed, setFailed] = useState(false);

  const [mutedCategories, setMutedCategories] = useState<Set<string>>(() => new Set());
  const [showIdle, setShowIdle] = useState(true);
  const [internalBlockKey, setInternalBlockKey] = useState<string | null>(null);
  const [internalSourceKeys, setInternalSourceKeys] = useState<string[] | undefined>(undefined);

  const isControlled = controlledSelectedBlockKey !== undefined;
  const selectedBlockKey = isControlled ? controlledSelectedBlockKey : internalBlockKey;
  const effectiveSourceKeys = isControlled ? selectedSourceKeys : internalSourceKeys;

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

  const issueZoomCommand = useCallback(
    (cmd: Omit<TimelineZoomCommand, "id">) => {
      const id = ++zoomCmdSeqRef.current;
      setZoomCommand({ id, ...cmd });
    },
    [],
  );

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

  // Keyboard zoom shortcuts (Ctrl+= / Ctrl+- / Ctrl+0) when viewing the timeline
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) {
        return;
      }
      if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        issueZoomCommand({ kind: "in" });
      } else if (e.key === "-") {
        e.preventDefault();
        issueZoomCommand({ kind: "out" });
      } else if (e.key === "0") {
        e.preventDefault();
        if (mode === "day") {
          setDayZoom((prev) =>
            prev.mode === "fit"
              ? { mode: "custom", pxPerHour: DAY_DEFAULT_PX_PER_HOUR }
              : { ...prev, mode: "fit" },
          );
        } else {
          setWeekZoom((prev) =>
            prev.mode === "fit"
              ? { mode: "custom", pxPerHour: WEEK_DEFAULT_PX_PER_HOUR }
              : { ...prev, mode: "fit" },
          );
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [issueZoomCommand, mode]);

  const categories = useMemo(
    () => (mode === "week" ? weekVm?.categories : dayVm?.categories) ?? [],
    [mode, weekVm, dayVm],
  );

  const clearSelection = useCallback(() => {
    if (!isControlled) {
      setInternalBlockKey(null);
      setInternalSourceKeys(undefined);
    }
    onSelectBlock?.(null);
  }, [isControlled, onSelectBlock]);

  const toggleBlock = useCallback(
    (block: DisplayTimelineBlock) => {
      const next = selectedBlockKey === block.block_key ? null : block;
      if (!isControlled) {
        setInternalBlockKey(next?.block_key ?? null);
        setInternalSourceKeys(next ? next.sourceBlocks.map((s) => s.block_key) : undefined);
      }
      onSelectBlock?.(next);
    },
    [isControlled, onSelectBlock, selectedBlockKey],
  );

  const handleResolvedSelection = useCallback(
    (block: DisplayTimelineBlock | null) => {
      if (!isControlled) {
        setInternalBlockKey(block?.block_key ?? null);
        setInternalSourceKeys(block ? block.sourceBlocks.map((s) => s.block_key) : undefined);
      }
      onActiveBlockSyncRef.current?.(block);
    },
    [isControlled],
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

  const activeZoom = mode === "day" ? dayZoom : weekZoom;
  const activeEffectivePx = mode === "day" ? effectiveDayPx : effectiveWeekPx;
  const activeDefaultPx = mode === "day" ? DAY_DEFAULT_PX_PER_HOUR : WEEK_DEFAULT_PX_PER_HOUR;
  const activeMinPx = mode === "day" ? DAY_MIN_PX_PER_HOUR : WEEK_MIN_PX_PER_HOUR;
  const activeMaxPx = mode === "day" ? DAY_MAX_PX_PER_HOUR : WEEK_MAX_PX_PER_HOUR;
  const zoomPct = Math.round((activeEffectivePx / activeDefaultPx) * 100);
  const isFitMode = activeZoom.mode === "fit";

  const toggleFitMode = () => {
    if (mode === "day") {
      setDayZoom((prev) =>
        prev.mode === "fit"
          ? { mode: "custom", pxPerHour: DAY_DEFAULT_PX_PER_HOUR }
          : { ...prev, mode: "fit" },
      );
    } else {
      setWeekZoom((prev) =>
        prev.mode === "fit"
          ? { mode: "custom", pxPerHour: WEEK_DEFAULT_PX_PER_HOUR }
          : { ...prev, mode: "fit" },
      );
    }
  };

  return (
    <section className="tab-view activity-timeline-panel" aria-label="タイムライン">
      {/* Row 1: Unified Primary Toolbar (Date Navigation + Interactive Zoom + Range & Scale) */}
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

          {/* Interactive Vertical Zoom & Overview Fit Controls */}
          <div className="segmented tl-zoom-group" role="group" aria-label="表示倍率">
            <button
              type="button"
              className="seg-btn"
              aria-pressed={isFitMode}
              onClick={toggleFitMode}
              title="表示時間帯を画面内に収めて全体を見る (Ctrl+0)"
            >
              全体
            </button>
            <button
              type="button"
              className="seg-btn tl-zoom-icon-btn"
              aria-label="縮小"
              disabled={!isFitMode && activeEffectivePx <= activeMinPx + 0.5}
              onClick={() => issueZoomCommand({ kind: "out" })}
              title="時間軸を縮小して広く見る (Ctrl+- / Ctrl+ホイール)"
            >
              <ZoomOutIcon />
            </button>
            <button
              type="button"
              className="seg-btn tl-zoom-pct tabular"
              aria-pressed={!isFitMode && zoomPct === 100}
              onClick={() => issueZoomCommand({ kind: "reset" })}
              title="標準倍率 (100%) に戻す · Ctrl+ホイールで滑らかに拡縮"
            >
              {zoomPct}%
            </button>
            <button
              type="button"
              className="seg-btn tl-zoom-icon-btn"
              aria-label="拡大"
              disabled={!isFitMode && activeEffectivePx >= activeMaxPx - 0.5}
              onClick={() => issueZoomCommand({ kind: "in" })}
              title="時間軸を拡大して個別ブロック・切替を展開 (Ctrl++ / Ctrl+ホイール)"
            >
              <ZoomInIcon />
            </button>
          </div>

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
                style={{ "--chip-color": categoryAccent(cat.color_hex) } as CSSProperties}
                aria-pressed={!muted}
                onClick={() => toggleMuteCategory(cat.id)}
                title={muted ? `${cat.name} を強調表示に戻す` : `${cat.name} を薄く表示する`}
              >
                <span className="filter-chip-dot" />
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
            <span className="filter-chip-dot idle" />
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
            zoomMode={dayZoom.mode}
            customPxPerHour={dayZoom.pxPerHour}
            zoomCommand={zoomCommand}
            scrollToNowTick={scrollToNowTick}
            selectedBlockKey={selectedBlockKey}
            selectedSourceKeys={effectiveSourceKeys}
            onSelectBlock={toggleBlock}
            onResolvedSelectionChange={handleResolvedSelection}
            onClearSelection={clearSelection}
            onZoomChange={setDayZoom}
            onEffectiveScaleChange={setEffectiveDayPx}
            onResumeCollection={onResumeCollection}
          />
        ) : mode === "week" && weekVm ? (
          <TimelineCanvasWeek
            data={weekVm}
            mutedCategories={mutedCategories}
            showIdle={showIdle}
            trimToActive={trimToActive}
            zoomMode={weekZoom.mode}
            customPxPerHour={weekZoom.pxPerHour}
            zoomCommand={zoomCommand}
            selectedBlockKey={selectedBlockKey}
            selectedSourceKeys={effectiveSourceKeys}
            onSelectBlock={toggleBlock}
            onResolvedSelectionChange={handleResolvedSelection}
            onClearSelection={clearSelection}
            onZoomChange={setWeekZoom}
            onEffectiveScaleChange={setEffectiveWeekPx}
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
