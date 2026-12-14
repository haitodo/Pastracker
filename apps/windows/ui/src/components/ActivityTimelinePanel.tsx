import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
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
import {
  clampEffectiveSidebarWidth,
  getMaxAllowedSidebarWidth,
  SIDEBAR_MENU_CONFIG,
} from "../sidebarLayout";
import { InspectorPlaceholder } from "./InspectorPlaceholder";
import { ChevronLeftIcon, ChevronRightIcon } from "./NavIcons";
import { CategoryManagerModal } from "./timeline/CategoryManagerModal";
import { TimelineBlockInspector } from "./timeline/TimelineBlockInspector";
import { TimelineCanvasDay } from "./timeline/TimelineCanvasDay";
import { TimelineCanvasWeek } from "./timeline/TimelineCanvasWeek";
import "../views/timeline.css";

const MIN_SIDEBAR_WIDTH = SIDEBAR_MENU_CONFIG.timeline.minWidth;

interface Props {
  dayCutoffHour: number;
  scope: DeviceScope;
  isPaused: boolean;
  deviceControls: ReactNode;
  sidebarWidth: number;
  defaultSidebarWidth: number;
  onChangeSidebarWidth: (width: number, persist?: boolean) => void;
  initialDayVm?: TimelineDayViewModel | null;
  refreshTrigger?: number;
  onTodaySnapshot?: (vm: TimelineDayViewModel) => void;
  onWeekTodaySummary?: (activeSec: number, categories: CategoryDef[]) => void;
  onInspectEntity?: (entityKey: string) => void;
  onResumeCollection?: () => void;
  onCategoriesChanged?: (categories: CategoryDef[]) => void;
}

type TimelineMode = "day" | "week";

export function ActivityTimelinePanel({
  dayCutoffHour,
  scope,
  isPaused,
  deviceControls,
  sidebarWidth,
  defaultSidebarWidth,
  onChangeSidebarWidth,
  initialDayVm,
  refreshTrigger = 0,
  onTodaySnapshot,
  onWeekTodaySummary,
  onInspectEntity,
  onResumeCollection,
  onCategoriesChanged,
}: Props) {
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [mode, setMode] = useState<TimelineMode>("day");
  const [refreshTick, setRefreshTick] = useState(0);

  const [dayVm, setDayVm] = useState<TimelineDayViewModel | null>(() => initialDayVm ?? null);
  const [weekVm, setWeekVm] = useState<WeekTimelineViewModel | null>(null);
  const [failed, setFailed] = useState(false);

  const [mutedCategories, setMutedCategories] = useState<Set<string>>(() => new Set());
  const [showIdle, setShowIdle] = useState(true);
  const [selectedBlockKey, setSelectedBlockKey] = useState<string | null>(null);
  const [showCategoryModal, setShowCategoryModal] = useState(false);

  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [isResizing, setIsResizing] = useState(false);

  const splitLayoutRef = useRef<HTMLDivElement>(null);
  const sidePanelRef = useRef<HTMLElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const usedBootRef = useRef(false);
  const onTodaySnapshotRef = useRef(onTodaySnapshot);
  onTodaySnapshotRef.current = onTodaySnapshot;
  const onWeekTodaySummaryRef = useRef(onWeekTodaySummary);
  onWeekTodaySummaryRef.current = onWeekTodaySummary;

  const maxSidebarWidth = useMemo(
    () => getMaxAllowedSidebarWidth("timeline", containerWidth, sidebarWidth),
    [containerWidth, sidebarWidth],
  );

  const effectiveSidebarWidth = useMemo(
    () => clampEffectiveSidebarWidth("timeline", sidebarWidth, containerWidth),
    [sidebarWidth, containerWidth],
  );

  useLayoutEffect(() => {
    const el = splitLayoutRef.current;
    if (!el) return;

    const update = (w: number) => {
      const rounded = Math.round(w);
      setContainerWidth((prev) => (prev === rounded ? prev : rounded));
    };

    update(el.getBoundingClientRect().width);

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        update(entry.contentRect.width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => () => dragCleanupRef.current?.(), []);

  useEffect(() => {
    sidePanelRef.current?.scrollTo({ top: 0 });
    sidePanelRef.current?.querySelector(".tl-insp-body")?.scrollTo({ top: 0 });
  }, [selectedBlockKey, selectedDate, mode]);

  const handleResizePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();

      dragCleanupRef.current?.();

      const startX = e.clientX;
      const startWidth = effectiveSidebarWidth;
      const maxW = maxSidebarWidth;
      let latestWidth = startWidth;

      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      setIsResizing(true);

      const onPointerMove = (ev: PointerEvent) => {
        const delta = startX - ev.clientX;
        const clamped = Math.round(
          Math.max(MIN_SIDEBAR_WIDTH, Math.min(maxW, startWidth + delta)),
        );
        latestWidth = clamped;
        onChangeSidebarWidth(clamped, false);
      };

      const finish = () => {
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevUserSelect;
        dragCleanupRef.current = null;
        setIsResizing(false);
        onChangeSidebarWidth(latestWidth, true);
      };

      dragCleanupRef.current = finish;
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
    },
    [effectiveSidebarWidth, maxSidebarWidth, onChangeSidebarWidth],
  );

  const handleResizeDoubleClick = useCallback(() => {
    onChangeSidebarWidth(defaultSidebarWidth, true);
  }, [defaultSidebarWidth, onChangeSidebarWidth]);

  const handleResizeKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = e.shiftKey ? 64 : 24;
      let next: number | null = null;
      if (e.key === "ArrowLeft") {
        next = Math.min(maxSidebarWidth, effectiveSidebarWidth + step);
      } else if (e.key === "ArrowRight") {
        next = Math.max(MIN_SIDEBAR_WIDTH, effectiveSidebarWidth - step);
      } else if (e.key === "Home") {
        next = defaultSidebarWidth;
      }
      if (next !== null) {
        e.preventDefault();
        onChangeSidebarWidth(next, true);
      }
    },
    [defaultSidebarWidth, effectiveSidebarWidth, maxSidebarWidth, onChangeSidebarWidth],
  );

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

  const clearSelection = useCallback(() => setSelectedBlockKey(null), []);

  useEffect(() => {
    if (!selectedBlockKey || showCategoryModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") clearSelection();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [clearSelection, selectedBlockKey, showCategoryModal]);

  const toggleBlock = (block: TimelineBlock) => {
    setSelectedBlockKey((prev) => (prev === block.block_key ? null : block.block_key));
  };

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

  const centerTotalSec = mode === "week" ? weekVm?.week_total_sec : dayVm?.active_sec;

  return (
    <section className="activity-timeline-panel" aria-label="タイムライン">
      {/* Clean 3-Zone Calendar Header */}
      <header className="page-header">
        <div className="page-header-left">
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
        </div>

        <div className="page-header-center">
          <h1 className="page-title tabular">{centerTitle}</h1>
          {typeof centerTotalSec === "number" && (
            <span className="page-subtitle tabular">{formatDurationCompact(centerTotalSec)}</span>
          )}
        </div>

        <div className="page-header-right">
          {deviceControls}

          <div className="segmented" role="group" aria-label="表示期間">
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
          </div>
        </div>
      </header>

      {/* Slim Category Filter Strip */}
      {categories.length > 0 && (
        <div className="tl-filter-bar" role="toolbar" aria-label="カテゴリ表示切替">
          <div className="tl-filter-chips">
            {categories.map((cat) => {
              const muted = mutedCategories.has(cat.id);
              const dur = categoryDurations.get(cat.id) ?? 0;
              return (
                <button
                  key={cat.id}
                  type="button"
                  className={`tl-filter-chip ${muted ? "muted" : ""}`}
                  aria-pressed={!muted}
                  onClick={() => toggleMuteCategory(cat.id)}
                  title={muted ? `${cat.name} を強調表示に戻す` : `${cat.name} を薄く表示する`}
                >
                  <span className="tl-cat-dot" style={{ background: cat.color_hex }} />
                  <span>{cat.name}</span>
                  {dur > 0 && (
                    <span className="tl-chip-dur tabular">{formatDurationCompact(dur)}</span>
                  )}
                </button>
              );
            })}
            <button
              type="button"
              className={`tl-filter-chip tl-chip-idle ${!showIdle ? "muted" : ""}`}
              aria-pressed={showIdle}
              onClick={() => setShowIdle((v) => !v)}
            >
              <span>離席・中断</span>
            </button>
            {mutedCategories.size > 0 && (
              <button
                type="button"
                className="tl-link-btn"
                onClick={() => setMutedCategories(new Set())}
              >
                すべて表示
              </button>
            )}
          </div>

          <div className="tl-filter-actions">
            <button
              type="button"
              className="tl-mini-chip"
              onClick={() => setShowCategoryModal(true)}
            >
              カテゴリ編集
            </button>
          </div>
        </div>
      )}

      {failed && (
        <div className="activity-timeline-notice" role="status">
          <span>タイムラインを読み込めませんでした。</span>
          <button type="button" className="pill-btn" onClick={reload}>
            再読み込み
          </button>
        </div>
      )}

      <div
        ref={splitLayoutRef}
        className="tl-split-layout"
        style={{ "--tl-sidebar-width": `${effectiveSidebarWidth}px` } as CSSProperties}
      >
        <div className="tl-canvas-pane">
          {mode === "day" && dayVm ? (
            <TimelineCanvasDay
              data={dayVm}
              mutedCategories={mutedCategories}
              showIdle={showIdle}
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

        <div
          className={`tl-split-resizer ${isResizing ? "active" : ""}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="右サイドバーの幅を変更"
          aria-valuemin={MIN_SIDEBAR_WIDTH}
          aria-valuemax={maxSidebarWidth}
          aria-valuenow={effectiveSidebarWidth}
          tabIndex={0}
          title={`ドラッグで幅を変更 · ダブルクリックでデフォルト幅 (${defaultSidebarWidth}px) にリセット`}
          onPointerDown={handleResizePointerDown}
          onDoubleClick={handleResizeDoubleClick}
          onKeyDown={handleResizeKeyDown}
        />

        <aside ref={sidePanelRef} className="tl-side-panel" aria-label="ブロック詳細">
          {selectedBlock ? (
            <TimelineBlockInspector
              block={selectedBlock}
              onClearSelection={clearSelection}
              onInspectEntity={onInspectEntity}
            />
          ) : (
            <InspectorPlaceholder tab="timeline" />
          )}
        </aside>
      </div>

      {showCategoryModal && (
        <CategoryManagerModal
          categories={categories}
          onClose={() => setShowCategoryModal(false)}
          onUpdated={(next) => {
            onCategoriesChanged?.(next);
            reload();
          }}
        />
      )}
    </section>
  );
}
