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
} from "./api";
import { refreshSyncedAppIcons } from "./iconCache";
import { refreshWhileVisible } from "./liveRefresh";
import { ActivityTimelinePanel } from "./components/ActivityTimelinePanel";
import { DetailPanel, type DetailSelection } from "./components/DetailPanel";
import { InspectorPlaceholder } from "./components/InspectorPlaceholder";
import { MoonIcon, NavTabIcon, SettingsIcon, SunIcon } from "./components/NavIcons";
import { SettingsModal, type SettingsSection } from "./components/SettingsModal";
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
  type TimelineDayViewModel,
} from "./types";
import { AppsSitesView } from "./views/AppsSitesView";
import { WebHistoryView } from "./views/WebHistoryView";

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

  const [selection, setSelection] = useState<DetailSelection | null>(null);
  const [categories, setCategories] = useState<CategoryDef[]>(() => bootTimeline?.categories ?? []);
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

  const rightPaneMenuKey: SidebarMenuKey = tab === "history" ? "history" : "apps";
  const rightPaneConfig = SIDEBAR_MENU_CONFIG[rightPaneMenuKey];
  const pinned = tab === "apps" || tab === "history";
  const rightPaneOverlay = tab === "timeline" && workspaceWidth > 0 && workspaceWidth < 1180;

  const rightPaneMaxWidth = useMemo(() => {
    if (rightPaneOverlay && workspaceWidth > 0) {
      return Math.max(
        rightPaneConfig.minWidth,
        Math.min(rightPaneConfig.maxWidth, workspaceWidth - 48),
      );
    }
    return getMaxAllowedSidebarWidth(
      rightPaneMenuKey,
      workspaceWidth,
      sidebarState.widths[rightPaneMenuKey],
    );
  }, [rightPaneConfig, rightPaneMenuKey, rightPaneOverlay, sidebarState.widths, workspaceWidth]);

  const rightPaneWidth = useMemo(() => {
    const desired = sidebarState.widths[rightPaneMenuKey];
    if (rightPaneOverlay && workspaceWidth > 0) {
      return Math.round(Math.max(rightPaneConfig.minWidth, Math.min(rightPaneMaxWidth, desired)));
    }
    return clampEffectiveSidebarWidth(rightPaneMenuKey, desired, workspaceWidth);
  }, [
    rightPaneConfig.minWidth,
    rightPaneMaxWidth,
    rightPaneMenuKey,
    rightPaneOverlay,
    sidebarState.widths,
    workspaceWidth,
  ]);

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
  useEffect(() => { latestRefresh.current = refreshAfterChange; }, [refreshAfterChange]);
  useEffect(() => {
    let active = true;
    void pendingBootNames()?.then(() => {
      if (active) void latestRefresh.current();
    }).catch(() => { /* The regular 30s refresh still runs. */ });
    return () => { active = false; };
  }, []);

  // Refresh foreground live metrics every 30s on Apps tab ONLY while window is open
  // (Timeline tab manages its own 30s live refresh loop)
  useEffect(() => {
    if (tab !== "apps") return;
    return refreshWhileVisible(refreshAfterChange);
  }, [tab, refreshAfterChange]);

  const changeTab = useCallback((next: NavTab) => {
    if (next === tab) return;
    setSelection(null);
    setTab(next);
  }, [tab]);

  // キーボードショートカット Ctrl+1..3（画面切替）、Ctrl+,（設定ウィンドウ開閉）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key >= "1" && e.key <= "3") {
        e.preventDefault();
        closeSettings();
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
        setSelection(null);
        setShowPauseMenu(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [changeTab, closeSettings, settingsState.open]);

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

  const isPaused = liveStatus.isPaused;
  const showRightPane = pinned || (tab === "timeline" && selection !== null);
  // Web履歴にはデバイス切替がなく、別画面の Android 絞り込みは適用しない。
  const detailScope = tab === "history" ? "all" : scope;
  const pageLabel = navigation.find(([id]) => id === tab)?.[1];
  const pageSubtitle =
    tab === "apps" && appsData
      ? `${appsData.total_items}件 · ${formatDuration(appsData.total_sec)}`
      : null;

  const visibleAlerts = healthAlerts.filter(
    (a) => !dismissedAlertKeys.includes(a.alert_key),
  );

  const deviceControls = tab !== "history" && (
    <div className="segmented" role="group" aria-label="対象デバイス">
      {(
        [
          ["all", "すべて"],
          ["windows", "Win"],
          ["android", "Android"],
        ] as const
      ).map(([id, label]) => (
        <button
          type="button"
          key={id}
          className="seg-btn"
          aria-pressed={scope === id}
          onClick={() => setScope(id)}
        >
          {id !== "all" && <span className={`device-dot ${id}`} aria-hidden="true" />}
          {label}
        </button>
      ))}
    </div>
  );

  const liveCompact = formatDurationCompact(liveStatus.activeSec).replace(" ", "");

  return (
    <div className="app-shell">
      <aside className="sidebar" aria-label="メインナビゲーション">
        <div className="brand-row" title="Pastracker">
          <div className="brand-mark">PT</div>
        </div>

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
          {/* ライブ記録ステータス + 時間指定一時停止ポップオーバー */}
          <div className={`live-widget ${isPaused ? "paused" : ""}`}>
            {showPauseMenu && (
              <div className="pause-popover" role="menu">
                <div className="pause-popover-head">
                  <span>{isPaused ? "一時停止中" : "記録中"}</span>
                  <strong className="tabular">{formatDuration(liveStatus.activeSec)}</strong>
                </div>
                {isPaused ? (
                  <button
                    type="button"
                    className="pause-opt primary"
                    onClick={handleResume}
                  >
                    ▶ 今すぐ記録を再開
                  </button>
                ) : (
                  <>
                    <div className="kicker" style={{ padding: "2px 6px" }}>
                      時間指定の一時停止
                    </div>
                    <button
                      type="button"
                      className="pause-opt"
                      onClick={() => handleTimedPause(15)}
                    >
                      15分間 一時停止
                    </button>
                    <button
                      type="button"
                      className="pause-opt primary"
                      onClick={() => handleTimedPause(60)}
                    >
                      1時間 一時停止（自動再開）
                    </button>
                    <button
                      type="button"
                      className="pause-opt"
                      onClick={() => handleTimedPause(180)}
                    >
                      3時間 一時停止
                    </button>
                    <button
                      type="button"
                      className="pause-opt"
                      onClick={() => handleTimedPause(null)}
                    >
                      無期限で一時停止
                    </button>
                  </>
                )}
                <div className="pause-popover-meta">
                  <span>開始 {liveStatus.startLabel ?? "--:--"}</span>
                  <span>{String(dayCutoffHour).padStart(2, "0")}:00区切</span>
                </div>
              </div>
            )}

            <button
              type="button"
              className="rail-live-btn"
              onClick={() => setShowPauseMenu((v) => !v)}
              title={
                isPaused
                  ? "記録一時停止中 — クリックで再開"
                  : `記録中 (${formatDuration(liveStatus.activeSec)}) — クリックで一時停止`
              }
              aria-label={isPaused ? "記録を再開" : "一時停止メニュー"}
              aria-expanded={showPauseMenu}
            >
              <span
                className={`live-dot ${isPaused ? "paused" : ""}`}
                aria-hidden="true"
              />
            </button>
            <span
              className="rail-live-dur"
              title={formatDuration(liveStatus.activeSec)}
            >
              {isPaused ? "停止" : liveCompact}
            </span>
          </div>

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

      {/* メインスクロール領域 + 右詳細インスペクタ */}
      <div ref={workspaceBodyRef} className="workspace-body">
        <main className="main-scroll">
          {syncNotice && (
            <div
              role={syncNotice.failed ? "alert" : "status"}
              style={{
                display: "flex", alignItems: "center", gap: 10, padding: "7px 14px",
                fontSize: 12, borderBottom: "1px solid var(--border-subtle)",
                color: syncNotice.failed ? "var(--status-danger)" : "var(--text-primary)",
              }}
            >
              <span style={{ flex: 1, overflowWrap: "anywhere" }}>{syncNotice.message}</span>
              <button type="button" className="pill-btn" onClick={() => setSyncNotice(null)}>
                閉じる
              </button>
            </div>
          )}
          {visibleAlerts.length > 0 && (
            <div
              role="status"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                padding: "7px 14px",
                background: "var(--dev-android-soft)",
                borderBottom: "1px solid var(--border-subtle)",
                fontSize: 11.5,
                color: "var(--text-primary)",
              }}
            >
              <span>⚠ {formatHealthAlertJa(visibleAlerts[0].alert_key)}</span>
              <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="pill-btn"
                  style={{ padding: "2px 9px", fontSize: 11 }}
                  onClick={() => void handleQuickSync()}
                >
                  {quickSyncing ? "同期中..." : "今すぐ同期"}
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  style={{ padding: "2px 8px", fontSize: 11 }}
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

          {tab !== "timeline" && (
            <header className="page-header">
              <div className="page-header-left">
                <div className="title-group">
                  <h1 className="page-title">{pageLabel}</h1>
                  {pageSubtitle && (
                    <div className="page-subtitle tabular">{pageSubtitle}</div>
                  )}
                </div>
              </div>

              <div className="page-header-right">{deviceControls}</div>
            </header>
          )}

          {/* 各タブの内容 */}
          {tab === "timeline" && (
            <ActivityTimelinePanel
              dayCutoffHour={dayCutoffHour}
              scope={scope}
              isPaused={isPaused}
              deviceControls={deviceControls}
              sidebarWidth={sidebarState.widths.timeline}
              defaultSidebarWidth={sidebarState.defaults.timeline}
              onChangeSidebarWidth={(width, persist = true) =>
                handleChangeSidebarWidth("timeline", width, persist)
              }
              initialDayVm={bootTimeline}
              refreshTrigger={refreshTick}
              onTodaySnapshot={handleTodaySnapshot}
              onWeekTodaySummary={handleWeekTodaySummary}
              onInspectEntity={(key) => setSelection({ key, period: "today" })}
              onResumeCollection={handleResume}
              onCategoriesChanged={(next) => {
                setCategories(next);
                void refreshAfterChange();
              }}
            />
          )}
          {tab === "apps" && appsData && (
            <AppsSitesView
              data={appsData}
              period={appsPeriod}
              selectedKey={selection?.backTarget?.key ?? selection?.key ?? null}
              onChangePeriod={setAppsPeriod}
              onSelectEntity={(key) => setSelection({ key, period: appsPeriod })}
            />
          )}
          {tab === "history" && (
            <WebHistoryView
              dayCutoffHour={dayCutoffHour}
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
            />
          )}
        </main>

        {/* 右コンテキストペイン（リサイズ対応の詳細インスペクタ） */}
        {showRightPane && (
          <aside
            className={[
              "right-pane",
              rightPaneOverlay ? "is-overlay" : "",
              isRightPaneResizing ? "is-resizing" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            style={{ "--right-pane-width": `${rightPaneWidth}px` } as CSSProperties}
            aria-label="詳細インスペクタ"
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
            {/* 選択先が変わったら前の詳細とスクロール位置をリセットする。 */}
            <div
              className="right-pane-scroll"
              key={`${detailScope}:${selection?.historyItem?.record_id ?? selection?.key ?? ""}`}
            >
              {selection ? (
                <DetailPanel
                  selection={selection}
                  onSelect={setSelection}
                  pinned={pinned}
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
        )}
      </div>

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
