import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  getAppsSitesView,
  getLastPullAt,
  getSystemStatus,
  getTimelineDayView,
  listCategories,
  pendingBootNames,
  readBootCutoffHour,
  readBootTimelineSnapshot,
  resumeCollection,
  setDayCutoffHour as persistDayCutoffHour,
  setPause,
  setWindowTheme,
  triggerSyncNow,
  watchDashboardSync,
} from "./api";
import { refreshSyncedAppIcons } from "./iconCache";
import { refreshWhileVisible } from "./liveRefresh";
import {
  ActivityTimelinePanel,
  type TimelineHeaderSummary,
} from "./components/ActivityTimelinePanel";
import type { DisplayTimelineBlock } from "./components/timeline/timelineLayout";
import { DetailPanel, type DetailSelection } from "./components/DetailPanel";
import { InspectorPlaceholder } from "./components/InspectorPlaceholder";
import { MoonIcon, NavTabIcon, SettingsIcon, SunIcon } from "./components/NavIcons";
import { SettingsModal, type SettingsSection } from "./components/SettingsModal";
import { TitleBar } from "./components/TitleBar";
import { CategoryManagerModal } from "./components/timeline/CategoryManagerModal";
import { TimelineBlockInspector } from "./components/timeline/TimelineBlockInspector";
import {
  clampEffectiveSidebarWidth,
  clampSidebarConfigWidth,
  getMaxAllowedSidebarWidth,
  loadSidebarDefaults,
  loadSidebarWidths,
  saveSidebarDefaults,
  saveSidebarWidths,
  SIDEBAR_FACTORY_DEFAULTS,
  SIDEBAR_MENU_CONFIG,
  type SidebarMenuKey,
} from "./sidebarLayout";
import {
  formatDuration,
  formatDurationCompact,
  formatHealthAlertJa,
  type AppsSitesViewModel,
  type CategoryDef,
  type DeviceScope,
  type NavTab,
  type RemoteHealthAlert,
  type TimelineBlock,
  type TimelineDayViewModel,
} from "./types";
import { AppsSitesView, type AppsFilterSummary } from "./views/AppsSitesView";
import { WebHistoryView, type HistoryHeaderSummary } from "./views/WebHistoryView";
import "./views/timeline.css";

const navigation = [
  ["timeline", "タイムライン"],
  ["apps", "アプリ・サイト"],
  ["history", "履歴検索"],
] as const satisfies ReadonlyArray<readonly [NavTab, string]>;

const THEME_STORAGE_KEY = "pastracker.theme";

interface LiveStatus {
  activeSec: number;
  isPaused: boolean;
  startLabel: string | null;
}

function loadInitialTheme(): "light" | "dark" {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // ignore storage failures
  }
  return "dark";
}

export function App() {
  const [tab, setTab] = useState<NavTab>("timeline");
  const [theme, setTheme] = useState<"light" | "dark">(loadInitialTheme);
  const [scope, setScope] = useState<DeviceScope>("all");
  // Hydrate initial cutoff from Rust 0-RTT boot snapshot so reopening from tray never overwrites user cutoff
  const [dayCutoffHour, setDayCutoffHour] = useState<number>(() => readBootCutoffHour());

  // Rust initialization_script からの 0-RTT 初期タイムラインスナップショット
  const [bootTimeline] = useState<TimelineDayViewModel | null>(() => readBootTimelineSnapshot());
  const [liveStatus, setLiveStatus] = useState<LiveStatus>(() => ({
    activeSec: bootTimeline?.active_sec ?? 0,
    isPaused: bootTimeline?.pause_state.is_paused ?? false,
    startLabel: bootTimeline?.summary.start_label ?? null,
  }));
  const [appsPeriod, setAppsPeriod] = useState<"today" | "week" | "all">("week");
  const [appsData, setAppsData] = useState<AppsSitesViewModel | null>(null);

  // Unified right inspector state:
  // - Timeline: selectedBlock (block inspector) or selection (entity detail drill-down from block)
  // - Apps / History: selection (entity or history detail)
  const [selectedBlock, setSelectedBlock] = useState<TimelineBlock | null>(null);
  const [selection, setSelection] = useState<DetailSelection | null>(null);

  const [timelineSummary, setTimelineSummary] = useState<TimelineHeaderSummary | null>(() =>
    bootTimeline
      ? {
          mode: "day",
          dateLabel: bootTimeline.date_subtitle,
          totalSec: bootTimeline.active_sec,
          windowsSec: bootTimeline.windows_sec,
          androidSec: bootTimeline.android_sec,
        }
      : null,
  );
  const [appsSummary, setAppsSummary] = useState<AppsFilterSummary | null>(null);
  const [historySummary, setHistorySummary] = useState<HistoryHeaderSummary | null>(null);

  const [categories, setCategories] = useState<CategoryDef[]>(() => bootTimeline?.categories ?? []);
  const [showCategoryModal, setShowCategoryModal] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [showPauseMenu, setShowPauseMenu] = useState(false);
  const [settingsState, setSettingsState] = useState<{
    open: boolean;
    section: SettingsSection;
  }>({ open: false, section: "general" });

  const openSettings = useCallback((section: SettingsSection = "general") => {
    setShowPauseMenu(false);
    setSettingsState({ open: true, section });
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev));
  }, []);

  const [healthAlerts, setHealthAlerts] = useState<RemoteHealthAlert[]>([]);
  const [dismissedAlertKeys, setDismissedAlertKeys] = useState<string[]>([]);
  const [quickSyncing, setQuickSyncing] = useState(false);
  const [quotaRevision, setQuotaRevision] = useState(0);
  const [syncNotice, setSyncNotice] = useState<{ message: string; failed: boolean } | null>(null);

  // Per-menu right sidebar widths & configurable defaults (timeline / apps / history)
  const [sidebarState, setSidebarState] = useState(() => {
    const defaults = loadSidebarDefaults();
    const widths = loadSidebarWidths(defaults);
    return { defaults, widths };
  });
  const [workspaceWidth, setWorkspaceWidth] = useState<number>(0);
  const [isRightPaneResizing, setIsRightPaneResizing] = useState(false);
  const workspaceBodyRef = useRef<HTMLDivElement>(null);
  const rightPaneScrollRef = useRef<HTMLDivElement>(null);
  const rightPaneDragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const el = workspaceBodyRef.current;
    if (!el) return;

    const update = (w: number) => {
      const rounded = Math.round(w);
      setWorkspaceWidth((prev) => (prev === rounded ? prev : rounded));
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

  useEffect(() => {
    return () => {
      rightPaneDragCleanupRef.current?.();
    };
  }, []);

  const handleChangeSidebarWidth = useCallback(
    (menu: SidebarMenuKey, nextWidth: number, persist = true) => {
      const clamped = clampSidebarConfigWidth(menu, nextWidth);
      setSidebarState((prev) => {
        const widths = { ...prev.widths, [menu]: clamped };
        if (persist) saveSidebarWidths(widths);
        return { ...prev, widths };
      });
    },
    [],
  );

  const handleChangeSidebarDefault = useCallback(
    (menu: SidebarMenuKey, nextDefault: number) => {
      const clamped = clampSidebarConfigWidth(menu, nextDefault);
      setSidebarState((prev) => {
        const defaults = { ...prev.defaults, [menu]: clamped };
        const widths = { ...prev.widths, [menu]: clamped };
        saveSidebarDefaults(defaults);
        saveSidebarWidths(widths);
        return { defaults, widths };
      });
    },
    [],
  );

  const handleResetSidebarDefaults = useCallback(() => {
    const defaults = { ...SIDEBAR_FACTORY_DEFAULTS };
    const widths = { ...SIDEBAR_FACTORY_DEFAULTS };
    saveSidebarDefaults(defaults);
    saveSidebarWidths(widths);
    setSidebarState({ defaults, widths });
  }, []);

  const rightPaneMenuKey: SidebarMenuKey = tab;
  const rightPaneConfig = SIDEBAR_MENU_CONFIG[rightPaneMenuKey];

  const rightPaneMaxWidth = useMemo(
    () =>
      getMaxAllowedSidebarWidth(
        rightPaneMenuKey,
        workspaceWidth,
        sidebarState.widths[rightPaneMenuKey],
      ),
    [rightPaneMenuKey, sidebarState.widths, workspaceWidth],
  );

  const rightPaneWidth = useMemo(
    () =>
      clampEffectiveSidebarWidth(
        rightPaneMenuKey,
        sidebarState.widths[rightPaneMenuKey],
        workspaceWidth,
      ),
    [rightPaneMenuKey, sidebarState.widths, workspaceWidth],
  );

  const handleRightPaneResizePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();

      rightPaneDragCleanupRef.current?.();

      const menuKey = rightPaneMenuKey;
      const minW = rightPaneConfig.minWidth;
      const maxW = rightPaneMaxWidth;
      const startX = e.clientX;
      const startWidth = rightPaneWidth;
      let latestWidth = startWidth;

      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      setIsRightPaneResizing(true);

      const onPointerMove = (ev: PointerEvent) => {
        const delta = startX - ev.clientX;
        const clamped = Math.round(Math.max(minW, Math.min(maxW, startWidth + delta)));
        latestWidth = clamped;
        handleChangeSidebarWidth(menuKey, clamped, false);
      };

      const finish = () => {
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevUserSelect;
        rightPaneDragCleanupRef.current = null;
        setIsRightPaneResizing(false);
        handleChangeSidebarWidth(menuKey, latestWidth, true);
      };

      rightPaneDragCleanupRef.current = finish;
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
    },
    [
      handleChangeSidebarWidth,
      rightPaneConfig.minWidth,
      rightPaneMaxWidth,
      rightPaneMenuKey,
      rightPaneWidth,
    ],
  );

  const handleRightPaneResizeDoubleClick = useCallback(() => {
    handleChangeSidebarWidth(rightPaneMenuKey, sidebarState.defaults[rightPaneMenuKey], true);
  }, [handleChangeSidebarWidth, rightPaneMenuKey, sidebarState.defaults]);

  const handleRightPaneResizeKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = e.shiftKey ? 64 : 24;
      let next: number | null = null;
      if (e.key === "ArrowLeft") {
        next = Math.min(rightPaneMaxWidth, rightPaneWidth + step);
      } else if (e.key === "ArrowRight") {
        next = Math.max(rightPaneConfig.minWidth, rightPaneWidth - step);
      } else if (e.key === "Home") {
        next = sidebarState.defaults[rightPaneMenuKey];
      }
      if (next !== null) {
        e.preventDefault();
        handleChangeSidebarWidth(rightPaneMenuKey, next, true);
      }
    },
    [
      handleChangeSidebarWidth,
      rightPaneConfig.minWidth,
      rightPaneMaxWidth,
      rightPaneMenuKey,
      rightPaneWidth,
      sidebarState.defaults,
    ],
  );

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore storage failures
    }
    void setWindowTheme(theme);
  }, [theme]);

  // Hydrate persisted dayCutoffHour & remote health alerts from SQLite on mount
  useEffect(() => {
    getSystemStatus()
      .then((st) => {
        if (typeof st.day_cutoff_hour === "number") {
          setDayCutoffHour(st.day_cutoff_hour);
        }
        setHealthAlerts(st.health_alerts ?? []);
      })
      .catch(() => {});
  }, []);

  const handleTodaySnapshot = useCallback((vm: TimelineDayViewModel) => {
    setLiveStatus({
      activeSec: vm.active_sec,
      isPaused: vm.pause_state.is_paused,
      startLabel: vm.summary.start_label,
    });
    if (vm.categories.length > 0) setCategories(vm.categories);
  }, []);

  const handleWeekTodaySummary = useCallback((activeSec: number, cats: CategoryDef[]) => {
    setLiveStatus((prev) => ({ ...prev, activeSec }));
    if (cats.length > 0) setCategories(cats);
  }, []);

  const refreshActiveTab = useCallback(async () => {
    try {
      if (tab !== "timeline") {
        const [todayTimeline, cats] = await Promise.all([
          getTimelineDayView(null, dayCutoffHour, scope),
          listCategories().catch(() => [] as CategoryDef[]),
        ]);
        setLiveStatus({
          activeSec: todayTimeline.active_sec,
          isPaused: todayTimeline.pause_state.is_paused,
          startLabel: todayTimeline.summary.start_label,
        });
        if (cats.length > 0) {
          setCategories(cats);
        } else if (todayTimeline.categories.length > 0) {
          setCategories(todayTimeline.categories);
        }
        if (tab === "apps") {
          setAppsData(await getAppsSitesView(null, appsPeriod, dayCutoffHour, scope));
        }
      }
    } catch {
      // Tauri ランタイム外でのプレビュー時は無視
    }
  }, [dayCutoffHour, scope, tab, appsPeriod]);

  useEffect(() => {
    void refreshActiveTab();
  }, [refreshActiveTab]);

  const refreshAfterChange = useCallback(async () => {
    setRefreshTick((t) => t + 1);
    await refreshActiveTab();
  }, [refreshActiveTab]);

  const latestRefresh = useRef(refreshAfterChange);
  useEffect(() => {
    latestRefresh.current = refreshAfterChange;
  }, [refreshAfterChange]);
  useEffect(() => {
    let active = true;
    void pendingBootNames()
      ?.then(() => {
        if (active) void latestRefresh.current();
      })
      .catch(() => {
        /* The regular 30s refresh still runs. */
      });
    return () => {
      active = false;
    };
  }, []);

  // Refresh foreground live metrics every 30s on Apps tab ONLY while window is open
  // (Timeline tab manages its own 30s live refresh loop)
  useEffect(() => {
    if (tab !== "apps") return;
    return refreshWhileVisible(refreshAfterChange);
  }, [tab, refreshAfterChange]);

  // Refresh immediately on completion. Checking the local cursor on restore
  // also covers a sync that finished while the WebView was suspended.
  useEffect(() => {
    let lastPull: string | null | undefined;
    const checkPull = async () => {
      const next = await getLastPullAt();
      if (lastPull !== undefined && next && next !== lastPull) {
        refreshSyncedAppIcons();
        setQuotaRevision(v => v + 1);
        void latestRefresh.current();
      }
      lastPull = next;
    };
    const stopChecking = refreshWhileVisible(checkPull, true);
    const stopWatching = watchDashboardSync(() => {
      if (document.visibilityState === "visible") void checkPull();
    });
    return () => {
      stopWatching?.();
      stopChecking();
    };
  }, []);

  const changeTab = useCallback(
    (next: NavTab) => {
      if (next === tab) return;
      setSelection(null);
      setSelectedBlock(null);
      setTab(next);
    },
    [tab],
  );

  // Reset block inspector scroll when selected block changes
  useEffect(() => {
    rightPaneScrollRef.current?.scrollTo({ top: 0 });
    rightPaneScrollRef.current?.querySelector(".tl-insp-body")?.scrollTo({ top: 0 });
  }, [selectedBlock?.block_key, tab]);

  // キーボードショートカット Ctrl+1..3（画面切替）、Ctrl+,（設定ウィンドウ開閉）、Esc（階層的に閉じる）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key >= "1" && e.key <= "3") {
        e.preventDefault();
        closeSettings();
        setShowCategoryModal(false);
        changeTab(navigation[Number(e.key) - 1][0]);
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "," || e.key === "4")) {
        e.preventDefault();
        setShowPauseMenu(false);
        setSettingsState((prev) =>
          prev.open ? { ...prev, open: false } : { open: true, section: "general" },
        );
      } else if (e.key === "Escape") {
        if (settingsState.open) {
          e.preventDefault();
          closeSettings();
          return;
        }
        if (showCategoryModal) {
          e.preventDefault();
          setShowCategoryModal(false);
          return;
        }
        if (showPauseMenu) {
          e.preventDefault();
          setShowPauseMenu(false);
          return;
        }
        if (selection) {
          setSelection(null);
          return;
        }
        if (selectedBlock) {
          setSelectedBlock(null);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [changeTab, closeSettings, selectedBlock, selection, settingsState.open, showCategoryModal, showPauseMenu]);

  const handleChangeDayCutoff = async (nextHour: number) => {
    setDayCutoffHour(nextHour);
    try {
      await persistDayCutoffHour(nextHour);
    } catch {
      // ignore outside Tauri
    }
  };

  const handleTimedPause = async (minutes: number | null) => {
    const nextPause = await setPause(minutes);
    setLiveStatus((prev) => ({ ...prev, isPaused: nextPause.is_paused }));
    setShowPauseMenu(false);
    await refreshAfterChange();
  };

  const handleResume = async () => {
    const nextPause = await resumeCollection();
    setLiveStatus((prev) => ({ ...prev, isPaused: nextPause.is_paused }));
    setShowPauseMenu(false);
    await refreshAfterChange();
  };

  const handleQuickSync = async () => {
    if (quickSyncing) return;
    setQuickSyncing(true);
    setSyncNotice(null);
    try {
      const message = await triggerSyncNow();
      setSyncNotice({ message, failed: false });
    } catch (e) {
      setSyncNotice({ message: `同期未完了　${String(e)}`, failed: true });
    } finally {
      refreshSyncedAppIcons();
      const st = await getSystemStatus().catch(() => null);
      if (st) setHealthAlerts(st.health_alerts ?? []);
      await refreshAfterChange();
      setQuickSyncing(false);
    }
  };

  const handleSelectTimelineBlock = useCallback((block: TimelineBlock | null) => {
    setSelection(null);
    setSelectedBlock(block);
  }, []);

  const handleSyncActiveBlock = useCallback((block: TimelineBlock | null) => {
    setSelectedBlock((prev) => {
      if (!prev && !block) return prev;
      return block;
    });
  }, []);

  const selectedSourceKeys = useMemo(() => {
    const disp = selectedBlock as Partial<DisplayTimelineBlock> | null;
    return disp?.sourceBlocks?.map((b) => b.block_key);
  }, [selectedBlock]);
  const isPaused = liveStatus.isPaused;
  // 履歴から開いたサイト・アプリ詳細は全デバイス横断で表示し、同期モバイル訪問でも利用統計が見えるようにする。
  const detailScope = tab === "history" ? "all" : scope;
  const pageLabel = navigation.find(([id]) => id === tab)?.[1] ?? "タイムライン";

  const visibleAlerts = healthAlerts.filter(
    (a) => !dismissedAlertKeys.includes(a.alert_key),
  );

  const titlebarContextMeta = useMemo(() => {
    if (tab === "timeline" && timelineSummary && timelineSummary.totalSec !== null) {
      return (
        <span className="titlebar-meta-group">
          <span>
            {timelineSummary.mode === "week" ? "週間 " : "稼働 "}
            <strong className="titlebar-meta-strong">
              {formatDurationCompact(timelineSummary.totalSec)}
            </strong>
          </span>
          {timelineSummary.mode === "day" && timelineSummary.windowsSec > 0 && (
            <span className="titlebar-dev-stat">
              <span className="device-dot windows" aria-hidden="true" />
              {formatDurationCompact(timelineSummary.windowsSec)}
            </span>
          )}
          {timelineSummary.mode === "day" && timelineSummary.androidSec > 0 && (
            <span className="titlebar-dev-stat">
              <span className="device-dot android" aria-hidden="true" />
              {formatDurationCompact(timelineSummary.androidSec)}
            </span>
          )}
        </span>
      );
    }
    if (tab === "apps" && appsData) {
      if (appsSummary?.filtered) {
        return `${appsSummary.visibleCount}/${appsSummary.totalCount}件 · ${formatDuration(appsSummary.visibleSec)}`;
      }
      return `${appsData.total_items}件 · ${formatDuration(appsData.total_sec)}`;
    }
    if (tab === "history" && historySummary) {
      if (historySummary.loading) return "検索中…";
      return `${historySummary.count}件${historySummary.useCloud ? " · クラウド横断" : ""}`;
    }
    return null;
  }, [appsData, appsSummary, historySummary, tab, timelineSummary]);

  const showingBlockInspector = tab === "timeline" && !selection && selectedBlock !== null;
  const inspectorMode = showingBlockInspector ? "block" : selection ? "detail" : "empty";
  const rightPaneAriaLabel = tab === "timeline" && !selection ? "ブロック詳細" : "詳細インスペクタ";

  const timelineParentBack =
    tab === "timeline" && selectedBlock
      ? {
          label: `${selectedBlock.kind === "activity" ? selectedBlock.category_name : selectedBlock.title} (${selectedBlock.start_label}–${selectedBlock.end_label})`,
          onBack: () => setSelection(null),
        }
      : undefined;

  return (
    <div className="app-shell">
      {/* Integrated Full-Width Frameless Title Bar with Common Cross-Tab Controls */}
      <TitleBar
        tab={tab}
        tabLabel={pageLabel}
        contextMeta={titlebarContextMeta}
        scope={scope}
        onChangeScope={setScope}
        activeSec={liveStatus.activeSec}
        isPaused={isPaused}
        startLabel={liveStatus.startLabel}
        dayCutoffHour={dayCutoffHour}
        showPauseMenu={showPauseMenu}
        onTogglePauseMenu={() => setShowPauseMenu((v) => !v)}
        onClosePauseMenu={() => setShowPauseMenu(false)}
        onTimedPause={(mins) => void handleTimedPause(mins)}
        onResume={() => void handleResume()}
        quickSyncing={quickSyncing}
        quotaRevision={quotaRevision}
        settingsOpen={settingsState.open}
        onQuotaSettings={() => openSettings("cloudflare")}
        hasHealthAlert={visibleAlerts.length > 0}
        onQuickSync={() => void handleQuickSync()}
      />

      <div className="app-body">
        {/* Slim Icon Navigation Rail (no PT logo area) */}
        <aside className="sidebar" aria-label="メインナビゲーション">
          <nav className="nav-list">
            {navigation.map(([id, label], idx) => (
              <button
                key={id}
                type="button"
                className="nav-btn"
                aria-current={tab === id ? "page" : undefined}
                aria-label={label}
                title={`${label} (Ctrl+${idx + 1})`}
                onClick={() => changeTab(id)}
              >
                <NavTabIcon tab={id} />
              </button>
            ))}
          </nav>

          <div className="sidebar-spacer" />

          <div className="rail-bottom">
            <button
              type="button"
              className="rail-icon-btn"
              onClick={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
              title={theme === "dark" ? "ライトモードに切替" : "ダークモードに切替"}
              aria-label={theme === "dark" ? "ライトモードに切替" : "ダークモードに切替"}
            >
              {theme === "dark" ? <SunIcon /> : <MoonIcon />}
            </button>

            <button
              type="button"
              className={`rail-icon-btn rail-settings-btn ${settingsState.open ? "active" : ""}`}
              onClick={() =>
                settingsState.open ? closeSettings() : openSettings("general")
              }
              title="設定 (Ctrl+,)"
              aria-label="設定"
              aria-haspopup="dialog"
              aria-expanded={settingsState.open}
            >
              <SettingsIcon />
            </button>
          </div>
        </aside>

        {/* Workspace Column: Global Notices + Unified 2-Pane Body (Main | Right Inspector) */}
        <div className="workspace-column">
          {syncNotice && (
            <div
              className={`global-notice-bar ${syncNotice.failed ? "danger" : ""}`}
              role={syncNotice.failed ? "alert" : "status"}
            >
              <span className="global-notice-text">{syncNotice.message}</span>
              <button type="button" className="pill-btn" onClick={() => setSyncNotice(null)}>
                閉じる
              </button>
            </div>
          )}

          {visibleAlerts.length > 0 && (
            <div className="global-notice-bar warn" role="status">
              <span className="global-notice-text">
                ⚠ {formatHealthAlertJa(visibleAlerts[0].alert_key, visibleAlerts[0])}
                {visibleAlerts.length > 1 ? `（他 ${visibleAlerts.length - 1}件）` : ""}
              </span>
              <div className="global-notice-actions">
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => void handleQuickSync()}
                >
                  {quickSyncing ? "同期中..." : "今すぐ同期"}
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() =>
                    setDismissedAlertKeys((prev) => [
                      ...prev,
                      visibleAlerts[0].alert_key,
                    ])
                  }
                >
                  閉じる
                </button>
              </div>
            </div>
          )}

          <div ref={workspaceBodyRef} className="workspace-body">
            <main className="workspace-main">
              {tab === "timeline" && (
                <ActivityTimelinePanel
                  dayCutoffHour={dayCutoffHour}
                  scope={scope}
                  isPaused={isPaused}
                  initialDayVm={bootTimeline}
                  refreshTrigger={refreshTick}
                  selectedBlockKey={selectedBlock?.block_key ?? null}
                  selectedSourceKeys={selectedSourceKeys}
                  onSelectBlock={handleSelectTimelineBlock}
                  onActiveBlockSync={handleSyncActiveBlock}
                  onHeaderSummaryChange={setTimelineSummary}
                  onTodaySnapshot={handleTodaySnapshot}
                  onWeekTodaySummary={handleWeekTodaySummary}
                  onResumeCollection={() => void handleResume()}
                  onOpenCategoryManager={() => setShowCategoryModal(true)}
                />
              )}

              {tab === "apps" && appsData && (
                <AppsSitesView
                  data={appsData}
                  period={appsPeriod}
                  selectedKey={selection?.backTarget?.key ?? selection?.key ?? null}
                  onChangePeriod={setAppsPeriod}
                  onSelectEntity={(key) => setSelection({ key, period: appsPeriod })}
                  onOpenCategoryManager={() => setShowCategoryModal(true)}
                  onSummaryChange={setAppsSummary}
                />
              )}

              {tab === "apps" && !appsData && (
                <section className="tab-view" aria-label="アプリ・サイト">
                  <div className="tab-scroll">
                    <div className="card list-empty" role="status">
                      読み込み中…
                    </div>
                  </div>
                </section>
              )}

              {tab === "history" && (
                <WebHistoryView
                  refreshTrigger={refreshTick}
                  dayCutoffHour={dayCutoffHour}
                  scope={scope}
                  selectedId={selection?.historyItem?.record_id}
                  onInspectItem={(item) =>
                    setSelection({
                      key:
                        item.item_kind === "app"
                          ? (item.app_key ?? item.subtitle)
                          : (item.domain ?? item.subtitle).toLowerCase(),
                      period: "all",
                      historyItem: item,
                    })
                  }
                  onSummaryChange={setHistorySummary}
                />
              )}
            </main>

            {/* Unified Resizable Right Sidebar — Identical Top Alignment Across All 3 Tabs */}
            <aside
              className={`right-pane ${isRightPaneResizing ? "is-resizing" : ""}`}
              data-inspector-mode={inspectorMode}
              style={{ "--right-pane-width": `${rightPaneWidth}px` } as CSSProperties}
              aria-label={rightPaneAriaLabel}
            >
              <div
                className={`pane-resizer ${isRightPaneResizing ? "active" : ""}`}
                role="separator"
                aria-orientation="vertical"
                aria-label={`${rightPaneConfig.label}の右サイドバー幅を変更`}
                aria-valuemin={rightPaneConfig.minWidth}
                aria-valuemax={rightPaneMaxWidth}
                aria-valuenow={rightPaneWidth}
                tabIndex={0}
                title={`ドラッグで幅を変更 · ダブルクリックでデフォルト幅 (${sidebarState.defaults[rightPaneMenuKey]}px) にリセット`}
                onPointerDown={handleRightPaneResizePointerDown}
                onDoubleClick={handleRightPaneResizeDoubleClick}
                onKeyDown={handleRightPaneResizeKeyDown}
              />

              <div
                ref={rightPaneScrollRef}
                className={`right-pane-scroll ${showingBlockInspector ? "is-block-inspector" : ""}`}
                key={
                  showingBlockInspector
                    ? `block:${selectedBlock.block_key}`
                    : `${tab}:${detailScope}:${selection?.historyItem?.record_id ?? selection?.key ?? "empty"}`
                }
              >
                {showingBlockInspector ? (
                  <TimelineBlockInspector
                    block={selectedBlock}
                    onClearSelection={() => setSelectedBlock(null)}
                    onInspectEntity={(key) => setSelection({ key, period: "today" })}
                  />
                ) : selection ? (
                  <DetailPanel
                    selection={selection}
                    onSelect={setSelection}
                    onClearSelection={() => {
                      setSelection(null);
                      if (tab === "timeline") setSelectedBlock(null);
                    }}
                    parentBack={timelineParentBack}
                    pinned
                    scope={detailScope}
                    dayCutoffHour={dayCutoffHour}
                    categories={categories}
                    refreshTrigger={refreshTick}
                    onChanged={refreshAfterChange}
                  />
                ) : (
                  <InspectorPlaceholder tab={rightPaneMenuKey} />
                )}
              </div>
            </aside>
          </div>
        </div>
      </div>

      {/* Shared Category Manager Modal (accessible from both Timeline & Apps tabs) */}
      {showCategoryModal && (
        <CategoryManagerModal
          categories={categories}
          onClose={() => setShowCategoryModal(false)}
          onUpdated={(next) => {
            setCategories(next);
            void refreshAfterChange();
          }}
        />
      )}

      {/* 左下から開く2ペイン設定ウィンドウ */}
      {settingsState.open && (
        <SettingsModal
          initialSection={settingsState.section}
          theme={theme}
          dayCutoffHour={dayCutoffHour}
          sidebarDefaults={sidebarState.defaults}
          sidebarWidths={sidebarState.widths}
          onChangeTheme={setTheme}
          onChangeDayCutoff={(hr) => void handleChangeDayCutoff(hr)}
          onChangeSidebarDefault={handleChangeSidebarDefault}
          onResetSidebarDefaults={handleResetSidebarDefaults}
          onSynced={(alerts) => {
            setSyncNotice(null);
            refreshSyncedAppIcons();
            setHealthAlerts(alerts);
            void refreshAfterChange();
          }}
          onClose={closeSettings}
        />
      )}
    </div>
  );
}
