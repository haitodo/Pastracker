import { useEffect, useRef, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauriRuntime } from "../api";
import { QuotaIndicator } from "./QuotaIndicator";
import {
  formatDuration,
  formatDurationCompact,
  type DeviceScope,
  type NavTab,
} from "../types";
import {
  NavTabIcon,
  RefreshSyncIcon,
  WindowCloseIcon,
  WindowMaximizeIcon,
  WindowMinimizeIcon,
  WindowRestoreIcon,
} from "./NavIcons";

export interface TitleBarProps {
  tab: NavTab;
  tabLabel: string;
  contextMeta?: ReactNode;
  scope: DeviceScope;
  onChangeScope: (scope: DeviceScope) => void;
  activeSec: number;
  isPaused: boolean;
  startLabel: string | null;
  dayCutoffHour: number;
  showPauseMenu: boolean;
  onTogglePauseMenu: () => void;
  onClosePauseMenu: () => void;
  onTimedPause: (minutes: number | null) => void;
  onResume: () => void;
  quickSyncing: boolean;
  quotaRevision: number;
  settingsOpen: boolean;
  onQuotaSettings: () => void;
  hasHealthAlert: boolean;
  onQuickSync: () => void;
}

const SCOPE_OPTIONS: ReadonlyArray<readonly [DeviceScope, string]> = [
  ["all", "すべて"],
  ["windows", "Win"],
  ["android", "Android"],
];

export function TitleBar({
  tab,
  tabLabel,
  contextMeta,
  scope,
  onChangeScope,
  activeSec,
  isPaused,
  startLabel,
  dayCutoffHour,
  showPauseMenu,
  onTogglePauseMenu,
  onClosePauseMenu,
  onTimedPause,
  onResume,
  quickSyncing,
  quotaRevision,
  settingsOpen,
  onQuotaSettings,
  hasHealthAlert,
  onQuickSync,
}: TitleBarProps) {
  const [isMaximized, setIsMaximized] = useState(false);
  const liveWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    try {
      const win = getCurrentWindow();
      const syncMaximized = () => {
        void win
          .isMaximized()
          .then((max) => {
            if (active) setIsMaximized(max);
          })
          .catch(() => {});
      };
      syncMaximized();
      void win
        .onResized(() => syncMaximized())
        .then((fn) => {
          if (active) unlisten = fn;
          else fn();
        })
        .catch(() => {});
    } catch {
      // Ignore partial/non-Tauri preview environments
    }
    return () => {
      active = false;
      try {
        unlisten?.();
      } catch {
        // Ignore cleanup errors outside full Tauri runtime
      }
    };
  }, []);

  useEffect(() => {
    if (!showPauseMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (liveWrapRef.current && !liveWrapRef.current.contains(e.target as Node)) {
        onClosePauseMenu();
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [showPauseMenu, onClosePauseMenu]);

  const liveCompact = formatDurationCompact(activeSec);

  const handleMinimize = () => {
    if (!isTauriRuntime()) return;
    try {
      void getCurrentWindow().minimize();
    } catch {
      // ignore outside full Tauri window context
    }
  };

  const handleToggleMaximize = () => {
    if (!isTauriRuntime()) return;
    try {
      const win = getCurrentWindow();
      void win
        .toggleMaximize()
        .then(() => win.isMaximized())
        .then((max) => setIsMaximized(max))
        .catch(() => {});
    } catch {
      // ignore outside full Tauri window context
    }
  };

  const handleClose = () => {
    if (!isTauriRuntime()) return;
    try {
      void getCurrentWindow().close();
    } catch {
      // ignore outside full Tauri window context
    }
  };

  return (
    <header className="app-titlebar" data-tauri-drag-region="deep">
      {/* Left: Active tab identity & contextual live summary */}
      <div className="titlebar-left">
        <span className="titlebar-tab-icon" aria-hidden="true">
          <NavTabIcon tab={tab} />
        </span>
        <h1 className="titlebar-tab-title">{tabLabel}</h1>
        {contextMeta && (
          <>
            <span className="titlebar-sep" aria-hidden="true">
              ·
            </span>
            <div className="titlebar-context tabular">{contextMeta}</div>
          </>
        )}
      </div>

      {/* Center: Global Device Scope Filter (shared across Timeline / Apps / History) */}
      <div className="titlebar-center">
        <div
          className="segmented titlebar-scope-seg"
          role="group"
          aria-label="対象デバイス"
          data-tauri-drag-region="false"
        >
          {SCOPE_OPTIONS.map(([id, label]) => (
            <button
              type="button"
              key={id}
              className="seg-btn"
              aria-pressed={scope === id}
              onClick={() => onChangeScope(id)}
            >
              {id !== "all" && <span className={`device-dot ${id}`} aria-hidden="true" />}
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Right: Common Live Status, Quick Sync, and Native-style Window Controls */}
      <div className="titlebar-right">
        <div className="titlebar-utils" data-tauri-drag-region="false">
          <div
            ref={liveWrapRef}
            className={`titlebar-live-wrap ${isPaused ? "paused" : ""}`}
          >
            <button
              type="button"
              className="titlebar-live-pill"
              onClick={onTogglePauseMenu}
              title={
                isPaused
                  ? "記録一時停止中 — クリックで再開"
                  : `記録中 (${formatDuration(activeSec)}) — クリックで一時停止`
              }
              aria-label={isPaused ? "記録を再開" : "一時停止メニュー"}
              aria-expanded={showPauseMenu}
            >
              <span className={`live-dot ${isPaused ? "paused" : ""}`} aria-hidden="true" />
              <span className="titlebar-live-label">{isPaused ? "一時停止" : "記録中"}</span>
              {!isPaused && <span className="titlebar-live-dur tabular">{liveCompact}</span>}
            </button>

            {showPauseMenu && (
              <div className="pause-popover titlebar-pause-popover" role="menu">
                <div className="pause-popover-head">
                  <span>{isPaused ? "一時停止中" : "記録中"}</span>
                  <strong className="tabular">{formatDuration(activeSec)}</strong>
                </div>
                {isPaused ? (
                  <button
                    type="button"
                    className="pause-opt primary"
                    onClick={onResume}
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
                      onClick={() => onTimedPause(15)}
                    >
                      15分間 一時停止
                    </button>
                    <button
                      type="button"
                      className="pause-opt recommended"
                      onClick={() => onTimedPause(60)}
                    >
                      <span>1時間 一時停止（自動再開）</span>
                      <span className="pause-opt-tag">標準</span>
                    </button>
                    <button
                      type="button"
                      className="pause-opt"
                      onClick={() => onTimedPause(180)}
                    >
                      3時間 一時停止
                    </button>
                    <button
                      type="button"
                      className="pause-opt"
                      onClick={() => onTimedPause(null)}
                    >
                      無期限で一時停止
                    </button>
                  </>
                )}
                <div className="pause-popover-meta">
                  <span>開始 {startLabel ?? "--:--"}</span>
                  <span>{String(dayCutoffHour).padStart(2, "0")}:00区切</span>
                </div>
              </div>
            )}
          </div>

          <QuotaIndicator
            revision={quotaRevision}
            syncing={quickSyncing}
            settingsOpen={settingsOpen}
            onSettings={onQuotaSettings}
          />

          <button
            type="button"
            className={`titlebar-icon-btn ${quickSyncing ? "syncing" : ""}`}
            onClick={onQuickSync}
            disabled={quickSyncing}
            title={
              quickSyncing
                ? "クラウド同期を実行中…"
                : hasHealthAlert
                  ? "クラウド同期を今すぐ実行（ヘルス通知あり）"
                  : "クラウド同期を今すぐ実行"
            }
            aria-label="今すぐ同期"
          >
            <RefreshSyncIcon />
            {hasHealthAlert && !quickSyncing && (
              <span className="titlebar-alert-dot" aria-hidden="true" />
            )}
          </button>
        </div>

        <span className="titlebar-win-divider" aria-hidden="true" />

        <div
          className="titlebar-win-controls"
          role="group"
          aria-label="ウィンドウ操作"
          data-tauri-drag-region="false"
        >
          <button
            type="button"
            className="win-ctrl-btn"
            onClick={handleMinimize}
            title="最小化"
            aria-label="最小化"
          >
            <WindowMinimizeIcon />
          </button>
          <button
            type="button"
            className="win-ctrl-btn"
            onClick={handleToggleMaximize}
            title={isMaximized ? "元に戻す" : "最大化"}
            aria-label={isMaximized ? "元に戻す" : "最大化"}
          >
            {isMaximized ? <WindowRestoreIcon /> : <WindowMaximizeIcon />}
          </button>
          <button
            type="button"
            className="win-ctrl-btn win-ctrl-close"
            onClick={handleClose}
            title="閉じる"
            aria-label="閉じる"
          >
            <WindowCloseIcon />
          </button>
        </div>
      </div>
    </header>
  );
}
