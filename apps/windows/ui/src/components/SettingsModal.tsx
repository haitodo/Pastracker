import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  dryRunSanitizeWeb,
  generateE2eeMasterKey,
  getE2eeMasterKey,
  getStartupStatus,
  getSystemStatus,
  registerLogonTask,
  saveSettings,
  selfRegisterIngestToken,
  setStartupEnabled,
  triggerSyncNow,
  unregisterLogonTask,
} from "../api";
import {
  clampSidebarConfigWidth,
  SIDEBAR_FACTORY_DEFAULTS,
  SIDEBAR_MENU_CONFIG,
  SIDEBAR_MENU_ORDER,
  type SidebarMenuKey,
  type SidebarWidthMap,
} from "../sidebarLayout";
import {
  copyTextToClipboard,
  formatTimestampJa,
  type LocalSystemStatus,
  type NativeMessagingStatus,
  type RemoteHealthAlert,
  type SanitizedWebResult,
  type StartupStatus,
} from "../types";
import { BrowserIntegration } from "./BrowserIntegration";
import { CloudflareFreeTierMonitor } from "./CloudflareFreeTierMonitor";
import { DevicePairingPanel } from "./DevicePairingPanel";
import {
  ActivityPulseIcon,
  CheckIcon,
  CloseIcon,
  CloudSyncIcon,
  DatabaseIcon,
  GaugeIcon,
  GlobeIcon,
  KeyboardIcon,
  LayoutPaneIcon,
  NavTabIcon,
  PaletteIcon,
  SearchIcon,
  ShieldCheckIcon,
} from "./NavIcons";

export type SettingsSection =
  | "general"
  | "layout"
  | "shortcuts"
  | "browser"
  | "collector"
  | "sync"
  | "cloudflare"
  | "storage"
  | "privacy";

export interface SettingsModalProps {
  initialSection?: SettingsSection;
  initialStatus?: LocalSystemStatus | null;
  theme: "light" | "dark";
  dayCutoffHour: number;
  sidebarDefaults: SidebarWidthMap;
  sidebarWidths: SidebarWidthMap;
  onChangeTheme: (t: "light" | "dark") => void;
  onChangeDayCutoff: (h: number) => void;
  onChangeSidebarDefault: (menu: SidebarMenuKey, width: number) => void;
  onResetSidebarDefaults: () => void;
  onSynced?: (alerts: RemoteHealthAlert[]) => void;
  onClose: () => void;
}

interface NavBadge {
  text: string;
  tone: "success" | "info" | "warn" | "danger" | "neutral";
}

interface NavItemDef {
  id: SettingsSection;
  label: string;
  keywords: string;
  icon: ReactNode;
  badge?: NavBadge;
}

interface NavGroupDef {
  group: string;
  items: NavItemDef[];
}

function browserNavBadge(nm?: NativeMessagingStatus): NavBadge | undefined {
  if (!nm) return undefined;
  if (!nm.host_exe_exists || nm.registration_error) {
    return { text: "要修復", tone: "danger" };
  }
  if (!nm.registered) {
    return { text: "無効", tone: "neutral" };
  }
  const lastSeen = nm.linked_sources.reduce<number | undefined>(
    (max, src) => (src.last_seen_at > 0 && (max === undefined || src.last_seen_at > max) ? src.last_seen_at : max),
    undefined,
  );
  if (!lastSeen) {
    return { text: "待機中", tone: "info" };
  }
  if (Date.now() - lastSeen > 86_400_000) {
    return { text: "応答なし", tone: "warn" };
  }
  return { text: "接続済", tone: "success" };
}

function startupNavBadge(startup?: StartupStatus): NavBadge | undefined {
  if (!startup) return undefined;
  if (
    startup.disabled_by_windows ||
    (startup.run_registry_registered && !startup.run_registry_matches_current_exe && !startup.enabled)
  ) {
    return { text: "要確認", tone: "warn" };
  }
  if (startup.enabled) {
    return { text: "有効", tone: "success" };
  }
  return { text: "無効", tone: "neutral" };
}

function startupStatusLabel(startup?: StartupStatus): { label: string; color: string } {
  if (!startup) return { label: "確認中...", color: "var(--text-muted)" };
  if (startup.disabled_by_windows) {
    return { label: "Windows 設定で無効", color: "var(--status-warn)" };
  }
  if (startup.logon_task_matches_current_exe) {
    return {
      label: startup.logon_task_highest_available
        ? "有効（最上位特権タスク）"
        : "有効（タスクスケジューラ）",
      color: "var(--status-live)",
    };
  }
  if (startup.enabled) {
    return { label: "有効", color: "var(--status-live)" };
  }
  if (startup.run_registry_registered && !startup.run_registry_matches_current_exe) {
    return { label: "別パスで登録中", color: "var(--status-warn)" };
  }
  return { label: "無効", color: "var(--text-secondary)" };
}

function SidebarWidthSettingRow({
  menuKey,
  defaultWidth,
  currentWidth,
  onChangeDefault,
}: {
  menuKey: SidebarMenuKey;
  defaultWidth: number;
  currentWidth: number;
  onChangeDefault: (width: number) => void;
}) {
  const cfg = SIDEBAR_MENU_CONFIG[menuKey];
  const [draft, setDraft] = useState(() => String(defaultWidth));

  useEffect(() => {
    setDraft(String(defaultWidth));
  }, [defaultWidth]);

  const commitDraft = () => {
    const parsed = Number.parseInt(draft, 10);
    if (!Number.isFinite(parsed)) {
      setDraft(String(defaultWidth));
      return;
    }
    const clamped = clampSidebarConfigWidth(menuKey, parsed);
    setDraft(String(clamped));
    if (clamped !== defaultWidth) {
      onChangeDefault(clamped);
    }
  };

  const hasDraggedDiff = currentWidth !== defaultWidth;

  return (
    <div className="sidebar-width-row">
      <div className="sidebar-width-row-head">
        <div className="sidebar-width-title-group">
          <span className="sidebar-width-icon" aria-hidden="true">
            <NavTabIcon tab={menuKey} />
          </span>
          <div>
            <div className="sidebar-width-name">{cfg.label}</div>
            <div className="sidebar-width-desc">{cfg.description}</div>
          </div>
        </div>

        {hasDraggedDiff && (
          <div className="sidebar-width-live">
            <span className="badge-tag tabular">現在 {currentWidth}px</span>
            <button
              type="button"
              className="pill-btn sidebar-width-adopt-btn"
              onClick={() => onChangeDefault(currentWidth)}
              title="ドラッグで調整した現在の幅をデフォルトとして保存します"
            >
              現在幅を反映
            </button>
          </div>
        )}
      </div>

      <div className="sidebar-width-controls">
        <input
          type="range"
          className="sidebar-width-slider"
          aria-label={`${cfg.label}の右サイドバーデフォルト幅`}
          min={cfg.minWidth}
          max={cfg.maxWidth}
          step={10}
          value={defaultWidth}
          onChange={(e) => onChangeDefault(Number(e.currentTarget.value))}
        />

        <div className="sidebar-width-num-wrap">
          <input
            type="number"
            className="sidebar-width-num tabular"
            aria-label={`${cfg.label}の右サイドバー幅（ピクセル）`}
            min={cfg.minWidth}
            max={cfg.maxWidth}
            step={10}
            value={draft}
            onChange={(e) => {
              const raw = e.currentTarget.value;
              setDraft(raw);
              const parsed = Number.parseInt(raw, 10);
              if (Number.isFinite(parsed) && parsed >= cfg.minWidth && parsed <= cfg.maxWidth) {
                onChangeDefault(parsed);
              }
            }}
            onBlur={commitDraft}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.currentTarget.blur();
              }
            }}
          />
          <span className="sidebar-width-unit tabular">px</span>
        </div>

        <div
          className="segmented sidebar-width-presets"
          role="group"
          aria-label={`${cfg.label}の幅プリセット`}
        >
          {cfg.presets.map((preset) => (
            <button
              key={preset.width}
              type="button"
              className={`seg-btn ${defaultWidth === preset.width ? "active" : ""}`}
              aria-pressed={defaultWidth === preset.width}
              onClick={() => onChangeDefault(preset.width)}
              title={`${preset.width}px`}
            >
              {preset.label}
              <span className="tabular sidebar-width-preset-px">{preset.width}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

const SHORTCUT_ITEMS: ReadonlyArray<readonly [string, string]> = [
  ["Ctrl + 1", "タイムラインを表示"],
  ["Ctrl + 2", "アプリ・サイト一覧を表示"],
  ["Ctrl + 3", "履歴検索を表示"],
  ["Ctrl + F", "アプリ・サイト／履歴検索の検索欄にフォーカス"],
  ["Ctrl + ,", "設定ウィンドウを開く / 閉じる"],
  ["Esc", "モーダル・ポップオーバー・詳細選択を閉じる"],
  ["← / →（区切り線フォーカス時）", "右サイドバーの幅を 24px 単位で調整（Shift で 64px）"],
  ["Home / ダブルクリック（区切り線）", "右サイドバーの幅をデフォルト値にリセット"],
];

export function SettingsModal({
  initialSection = "general",
  initialStatus = null,
  theme,
  dayCutoffHour,
  sidebarDefaults,
  sidebarWidths,
  onChangeTheme,
  onChangeDayCutoff,
  onChangeSidebarDefault,
  onResetSidebarDefaults,
  onSynced,
  onClose,
}: SettingsModalProps) {
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [navQuery, setNavQuery] = useState("");
  const [status, setStatus] = useState<LocalSystemStatus | null>(initialStatus);

  // Sync settings form state
  const [endpoint, setEndpoint] = useState(initialStatus?.ingest_endpoint ?? "");
  const [ingestTokenInput, setIngestTokenInput] = useState("");
  const [appSyncTokenInput, setAppSyncTokenInput] = useState("");
  const [e2eeMasterKeyInput, setE2eeMasterKeyInput] = useState("");
  const [confirmRegenKey, setConfirmRegenKey] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [selfRegBusy, setSelfRegBusy] = useState(false);

  // General / collector feedback messages
  const [copiedSourceId, setCopiedSourceId] = useState(false);
  const [startupBusy, setStartupBusy] = useState(false);
  const [startupMsg, setStartupMsg] = useState<string | null>(null);
  const [taskBusy, setTaskBusy] = useState(false);
  const [taskMsg, setTaskMsg] = useState<string | null>(null);

  // Privacy dry-run state
  const [dryUrl, setDryUrl] = useState(
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&utm_source=x&access_token=secret123",
  );
  const [dryTitle, setDryTitle] = useState("サンプル動画（taro@example.co.jp）");
  const [dryRes, setDryRes] = useState<SanitizedWebResult | null>(null);

  const contentScrollRef = useRef<HTMLDivElement>(null);
  const onSyncedRef = useRef(onSynced);
  onSyncedRef.current = onSynced;

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    if (contentScrollRef.current) {
      contentScrollRef.current.scrollTop = 0;
    }
  }, [section]);

  const reloadStatus = useCallback(async () => {
    try {
      const s = await getSystemStatus();
      setStatus(s);
      setEndpoint((prev) => (prev ? prev : s.ingest_endpoint));
      onSyncedRef.current?.(s.health_alerts ?? []);
    } catch {
      // ignore outside Tauri
    }
  }, []);

  useEffect(() => {
    void reloadStatus();
  }, [reloadStatus]);

  useEffect(() => {
    if (section !== "privacy") return;
    dryRunSanitizeWeb(dryUrl, dryTitle || null)
      .then(setDryRes)
      .catch(() => {});
  }, [section, dryUrl, dryTitle]);

  const handleSaveSync = async () => {
    try {
      await saveSettings(
        dayCutoffHour,
        endpoint,
        ingestTokenInput.trim() || null,
        appSyncTokenInput.trim() || null,
        e2eeMasterKeyInput.trim() || null,
      );
      setIngestTokenInput("");
      setAppSyncTokenInput("");
      setE2eeMasterKeyInput("");
      await reloadStatus();
      setSyncMsg("Windows 資格情報マネージャー (DPAPI) とローカル DB に保存しました。");
    } catch (e) {
      setSyncMsg(`保存エラー: ${String(e)}`);
    }
  };

  const handleCopyE2eeKey = async () => {
    try {
      const mk = await getE2eeMasterKey();
      const ok = await copyTextToClipboard(mk);
      if (ok) {
        setSyncMsg(
          "E2EE マスターキーをコピーしました。Android アプリや別 PC に貼り付けて共通鍵を設定してください。",
        );
      }
    } catch (e) {
      setSyncMsg(`マスターキー取得エラー: ${String(e)}`);
    }
  };

  const handleRegenerateE2eeKey = async () => {
    try {
      const res = await generateE2eeMasterKey();
      setConfirmRegenKey(false);
      await reloadStatus();
      setSyncMsg(`新しい E2EE マスターキーを生成・保管しました（Key ID: ${res.key_id}）。`);
    } catch (e) {
      setSyncMsg(`キー再生成エラー: ${String(e)}`);
    }
  };

  const handleToggleStartup = async (nextEnabled: boolean) => {
    if (startupBusy) return;
    setStartupBusy(true);
    setStartupMsg(null);
    try {
      const next = await setStartupEnabled(nextEnabled);
      setStatus((prev) => (prev ? { ...prev, startup: next } : prev));
      setStartupMsg(
        next.enabled
          ? "Windows 起動時の自動起動を有効にしました。次回サインイン時から自動で常駐します。"
          : "Windows 起動時の自動起動を無効にしました。",
      );
    } catch (e) {
      setStartupMsg(`スタートアップ設定エラー: ${String(e)}`);
      try {
        const refreshed = await getStartupStatus();
        setStatus((prev) => (prev ? { ...prev, startup: refreshed } : prev));
      } catch {
        // ignore secondary refresh failure
      }
    } finally {
      setStartupBusy(false);
    }
  };

  const handleRegisterTask = async (highest: boolean) => {
    if (taskBusy) return;
    setTaskBusy(true);
    setTaskMsg(null);
    try {
      const next = await registerLogonTask(highest);
      setStatus((prev) => (prev ? { ...prev, startup: next } : prev));
      setTaskMsg(
        `タスクスケジューラに登録しました（${highest ? "最上位特権 / UIPI対応" : "標準ユーザー権限"}）。`,
      );
    } catch (e) {
      setTaskMsg(`タスク登録エラー: ${String(e)}`);
    } finally {
      setTaskBusy(false);
    }
  };

  const handleUnregisterTask = async () => {
    if (taskBusy) return;
    setTaskBusy(true);
    setTaskMsg(null);
    try {
      const next = await unregisterLogonTask();
      setStatus((prev) => (prev ? { ...prev, startup: next } : prev));
      setTaskMsg("タスクスケジューラの自動起動登録を解除しました。");
    } catch (e) {
      setTaskMsg(`タスク解除エラー: ${String(e)}`);
    } finally {
      setTaskBusy(false);
    }
  };

  const handleSyncNow = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const msg = await triggerSyncNow();
      setSyncMsg(msg);
    } catch (e) {
      setSyncMsg(`同期未完了　${String(e)}`);
    } finally {
      await reloadStatus();
      setSyncing(false);
    }
  };

  const handleSelfRegisterIngest = async () => {
    if (selfRegBusy) return;
    setSelfRegBusy(true);
    try {
      const msg = await selfRegisterIngestToken({
        endpoint: endpoint.trim() || null,
        appSyncToken: appSyncTokenInput.trim() || null,
        deviceName: status?.device_name ?? null,
      });
      setAppSyncTokenInput("");
      await reloadStatus();
      setSyncMsg(msg);
    } catch (e) {
      setSyncMsg(`書込トークン自動発行エラー: ${String(e)}`);
    } finally {
      setSelfRegBusy(false);
    }
  };

  const handleCopySourceId = async () => {
    if (!status?.source_id) return;
    const ok = await copyTextToClipboard(status.source_id);
    if (ok) {
      setCopiedSourceId(true);
      window.setTimeout(() => setCopiedSourceId(false), 2000);
    }
  };

  const handleNativeMessagingChange = useCallback((next: NativeMessagingStatus) => {
    setStatus((prev) => (prev ? { ...prev, native_messaging: next } : prev));
  }, []);

  const navGroups: NavGroupDef[] = useMemo(
    () => [
      {
        group: "一般",
        items: [
          {
            id: "general",
            label: "外観・基本設定",
            keywords:
              "theme dark light obsidian daylight cutoff hour source id startup autostart 外観 テーマ ダーク ライト 配色 日付 区切り 時刻 端末 スタートアップ 自動起動",
            icon: <PaletteIcon />,
          },
          {
            id: "layout",
            label: "レイアウト",
            keywords:
              "sidebar width panel layout default resize サイドバー 幅 レイアウト 列幅 初期値",
            icon: <LayoutPaneIcon />,
          },
          {
            id: "shortcuts",
            label: "ショートカット",
            keywords: "keyboard shortcut hotkey key ショートカット キーボード 操作",
            icon: <KeyboardIcon />,
          },
        ],
      },
      {
        group: "収集・連携",
        items: [
          {
            id: "browser",
            label: "ブラウザ連携",
            keywords:
              "browser extension chrome edge native messaging id ブラウザ 拡張機能 連携 履歴",
            icon: <GlobeIcon />,
            badge: browserNavBadge(status?.native_messaging),
          },
          {
            id: "collector",
            label: "常駐・自動起動",
            keywords:
              "background tray task scheduler logon startup autostart boot uipi 常駐 自動起動 スタートアップ サインイン バックグラウンド タスクスケジューラ タスクトレイ",
            icon: <ActivityPulseIcon />,
            badge: startupNavBadge(status?.startup),
          },
        ],
      },
      {
        group: "クラウド・データ",
        items: [
          {
            id: "sync",
            label: "クラウド同期",
            keywords:
              "cloud sync worker api token e2ee key dpapi android pc クラウド 同期 暗号化 マスターキー トークン ペアリング",
            icon: <CloudSyncIcon />,
            badge: { text: "E2EE", tone: "success" },
          },
          {
            id: "cloudflare",
            label: "Cloudflare 無料枠",
            keywords:
              "cloudflare graphql quota free tier monitor d1 r2 workers cpu billable 無料枠 モニター 使用率 予測",
            icon: <GaugeIcon />,
          },
          {
            id: "storage",
            label: "保管・エクスポート",
            keywords:
              "archive cold hot psta d1 r2 ndjson export backup データ 保管 アーカイブ エクスポート 出力 バックアップ",
            icon: <DatabaseIcon />,
            badge: { text: "D1/R2", tone: "info" },
          },
        ],
      },
      {
        group: "診断",
        items: [
          {
            id: "privacy",
            label: "プライバシーテスト",
            keywords:
              "privacy sanitize rule dry run mask url title プライバシー サニタイズ テスト 診断 マスク 除外",
            icon: <ShieldCheckIcon />,
          },
        ],
      },
    ],
    [status?.native_messaging, status?.startup],
  );

  const qLower = navQuery.trim().toLowerCase();
  const filteredGroups = useMemo(
    () =>
      navGroups
        .map((grp) => ({
          ...grp,
          items: grp.items.filter(
            (it) =>
              !qLower ||
              it.label.toLowerCase().includes(qLower) ||
              it.keywords.toLowerCase().includes(qLower),
          ),
        }))
        .filter((grp) => grp.items.length > 0),
    [navGroups, qLower],
  );

  const startup = status?.startup;
  const startupInfo = startupStatusLabel(startup);
  const startupChecked = Boolean(startup?.enabled);
  const dbMb = status ? (status.local_db_bytes / (1024 * 1024)).toFixed(2) : "0.00";
  const isFactorySidebarDefaults = SIDEBAR_MENU_ORDER.every(
    (k) =>
      sidebarDefaults[k] === SIDEBAR_FACTORY_DEFAULTS[k] &&
      sidebarWidths[k] === SIDEBAR_FACTORY_DEFAULTS[k],
  );

  return (
    <div
      className="settings-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="設定"
      onClick={onClose}
    >
      <div className="settings-modal" onClick={(e) => e.stopPropagation()}>
        {/* 左ナビゲーションサイドバー */}
        <aside className="settings-sidebar" aria-label="設定カテゴリ">
          <div className="settings-search-wrap">
            <div className="settings-search-box">
              <SearchIcon className="settings-search-icon" />
              <input
                type="text"
                aria-label="設定を検索"
                value={navQuery}
                onChange={(e) => setNavQuery(e.target.value)}
                placeholder="設定を検索..."
              />
              {navQuery && (
                <button
                  type="button"
                  className="settings-search-clear"
                  onClick={() => setNavQuery("")}
                  aria-label="検索をクリア"
                >
                  <CloseIcon />
                </button>
              )}
            </div>
          </div>

          <nav className="settings-nav-scroll">
            {filteredGroups.length === 0 ? (
              <div className="settings-nav-empty">一致する設定項目がありません</div>
            ) : (
              filteredGroups.map((grp) => (
                <div key={grp.group} className="settings-nav-section">
                  <div className="settings-nav-group">{grp.group}</div>
                  {grp.items.map((it) => {
                    const active = section === it.id;
                    return (
                      <button
                        key={it.id}
                        type="button"
                        className={`settings-nav-item ${active ? "active" : ""}`}
                        aria-current={active ? "true" : undefined}
                        onClick={() => setSection(it.id)}
                      >
                        <span className="settings-nav-icon" aria-hidden="true">
                          {it.icon}
                        </span>
                        <span className="settings-nav-label">{it.label}</span>
                        {it.badge && (
                          <span className={`settings-nav-badge ${it.badge.tone}`}>
                            {it.badge.text}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </nav>

          <div className="settings-sidebar-footer">
            <div className="settings-footer-brand">Pastracker Desktop</div>
            <div className="settings-footer-meta tabular">
              ローカル DB {dbMb} MB · SQLite
            </div>
            <button
              type="button"
              className="settings-footer-link"
              onClick={() => setSection("privacy")}
            >
              <ShieldCheckIcon className="settings-footer-link-icon" />
              <span>プライバシー診断を開く</span>
            </button>
          </div>
        </aside>

        {/* 右スクロール設定コンテンツペイン */}
        <div className="settings-content-wrap">
          <button
            type="button"
            className="settings-close-btn"
            onClick={onClose}
            title="閉じる (Esc)"
            aria-label="設定を閉じる"
          >
            <CloseIcon />
          </button>

          <div ref={contentScrollRef} className="settings-content-scroll">
            {/* ==================== 1. 外観・基本設定 ==================== */}
            {section === "general" && (
              <div className="settings-pane">
                <div className="settings-pane-header">
                  <div className="settings-pane-icon tone-cyan" aria-hidden="true">
                    <PaletteIcon />
                  </div>
                  <div>
                    <h2 className="settings-pane-title">外観・基本設定</h2>
                    <p className="settings-pane-subtitle">
                      カラーテーマ、1日の区切り時刻、スタートアップ起動、この端末の識別情報を管理します。
                    </p>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-section-head">カラーテーマ</div>
                  <p className="settings-section-desc">
                    アプリ全体の配色を切り替えます。左下のテーマボタンからもすぐに切り替えられます。
                  </p>
                  <div className="theme-preview-grid" role="group" aria-label="カラーテーマ">
                    <button
                      type="button"
                      className={`theme-preview-card ${theme === "dark" ? "active" : ""}`}
                      aria-pressed={theme === "dark"}
                      onClick={() => onChangeTheme("dark")}
                    >
                      <div className="theme-preview-canvas dark-preview">
                        <div className="theme-preview-rail" />
                        <div className="theme-preview-body">
                          <span className="theme-preview-title">Obsidian</span>
                          <div className="theme-preview-bars">
                            <span style={{ width: "62%", background: "#29b6f6" }} />
                            <span style={{ width: "38%", background: "#a78bfa" }} />
                          </div>
                        </div>
                      </div>
                      <div className="theme-preview-label">
                        <span>ダークモード（Obsidian）</span>
                        {theme === "dark" && <CheckIcon className="theme-preview-check" />}
                      </div>
                    </button>

                    <button
                      type="button"
                      className={`theme-preview-card ${theme === "light" ? "active" : ""}`}
                      aria-pressed={theme === "light"}
                      onClick={() => onChangeTheme("light")}
                    >
                      <div className="theme-preview-canvas light-preview">
                        <div className="theme-preview-rail" />
                        <div className="theme-preview-body">
                          <span className="theme-preview-title">Daylight</span>
                          <div className="theme-preview-bars">
                            <span style={{ width: "62%", background: "#0284c7" }} />
                            <span style={{ width: "38%", background: "#7c3aed" }} />
                          </div>
                        </div>
                      </div>
                      <div className="theme-preview-label">
                        <span>ライトモード（Daylight）</span>
                        {theme === "light" && <CheckIcon className="theme-preview-check" />}
                      </div>
                    </button>
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-section-head">1日の区切り時刻</div>
                  <p className="settings-section-desc">
                    この時刻より前の深夜の活動は前日分として集計されます（保存済みの UTC
                    データは変更されず、再起動後も維持されます）。
                  </p>
                  <div className="segmented" role="group" aria-label="1日の区切り時刻">
                    {[0, 1, 2, 3, 4, 5, 6].map((hr) => (
                      <button
                        key={hr}
                        type="button"
                        className="seg-btn tabular"
                        aria-pressed={dayCutoffHour === hr}
                        onClick={() => onChangeDayCutoff(hr)}
                      >
                        {String(hr).padStart(2, "0")}:00
                      </button>
                    ))}
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-toggle-row">
                    <div className="settings-toggle-copy">
                      <div className="settings-toggle-title-line">
                        <span className="settings-section-head">Windows 起動時に自動起動</span>
                        <span className="status-pill" style={{ color: startupInfo.color }}>
                          {startupInfo.label}
                        </span>
                      </div>
                      <p className="settings-section-desc" style={{ marginBottom: 4 }}>
                        PC へのサインイン時にバックグラウンドで常駐し、自動で記録を開始します（既定でオン）。
                      </p>
                      <button
                        type="button"
                        className="settings-inline-link"
                        onClick={() => setSection("collector")}
                      >
                        詳細・タスクスケジューラ（UIPI対応）を開く
                      </button>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={startupChecked}
                      aria-label="Windows 起動時に自動起動"
                      className={`settings-toggle ${startupChecked ? "on" : ""}`}
                      disabled={startupBusy || !startup}
                      onClick={() => void handleToggleStartup(!startupChecked)}
                    >
                      <span className="settings-toggle-thumb" />
                    </button>
                  </div>
                  {startup?.disabled_by_windows && (
                    <div className="settings-warn-note" role="alert">
                      Windows のスタートアップ設定（タスクマネージャー等）で無効化されています。スイッチをオンにすると再有効化できます。
                    </div>
                  )}
                  {startupMsg && (
                    <div role="status" className="settings-feedback" style={{ marginTop: 8 }}>
                      {startupMsg}
                    </div>
                  )}
                </div>

                <div className="settings-section">
                  <div className="settings-section-head">この PC の端末情報</div>
                  <p className="settings-section-desc">
                    同期やトラブルシューティング時に端末を識別する一意の Source ID です。
                  </p>
                  <div className="settings-inline-code-card">
                    <span className="kicker">Source ID</span>
                    <code className="mono settings-source-id">
                      {status?.source_id ?? "読み込み中..."}
                    </code>
                    <button
                      type="button"
                      className="pill-btn"
                      disabled={!status?.source_id}
                      onClick={() => void handleCopySourceId()}
                    >
                      {copiedSourceId ? "コピー済" : "コピー"}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* ==================== 2. レイアウト ==================== */}
            {section === "layout" && (
              <div className="settings-pane">
                <div className="settings-pane-header">
                  <div className="settings-pane-icon tone-violet" aria-hidden="true">
                    <LayoutPaneIcon />
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <h2 className="settings-pane-title">レイアウト</h2>
                    <p className="settings-pane-subtitle">
                      各画面の右サイドバー初期幅を設定します。画面上の区切り線をドラッグして調整でき、ダブルクリックで初期幅に戻せます。
                    </p>
                  </div>
                </div>

                <div className="settings-card">
                  <div className="settings-card-head">
                    <div>
                      <h3 className="settings-card-title">画面別の右サイドバーデフォルト幅</h3>
                      <p className="settings-description" style={{ marginBottom: 0 }}>
                        タイムライン・アプリ・サイト・履歴検索のそれぞれに最適な幅を個別に指定できます。
                      </p>
                    </div>
                    <button
                      type="button"
                      className="pill-btn"
                      disabled={isFactorySidebarDefaults}
                      onClick={onResetSidebarDefaults}
                    >
                      初期値に戻す
                    </button>
                  </div>

                  <div className="sidebar-width-list">
                    {SIDEBAR_MENU_ORDER.map((menuKey) => (
                      <SidebarWidthSettingRow
                        key={menuKey}
                        menuKey={menuKey}
                        defaultWidth={sidebarDefaults[menuKey]}
                        currentWidth={sidebarWidths[menuKey]}
                        onChangeDefault={(width) => onChangeSidebarDefault(menuKey, width)}
                      />
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* ==================== 3. ショートカット ==================== */}
            {section === "shortcuts" && (
              <div className="settings-pane">
                <div className="settings-pane-header">
                  <div className="settings-pane-icon tone-slate" aria-hidden="true">
                    <KeyboardIcon />
                  </div>
                  <div>
                    <h2 className="settings-pane-title">キーボードショートカット</h2>
                    <p className="settings-pane-subtitle">
                      Pastracker 内の移動や操作を素早く行えるショートカット一覧です。
                    </p>
                  </div>
                </div>

                <div className="settings-card settings-shortcut-card">
                  {SHORTCUT_ITEMS.map(([keys, desc]) => (
                    <div key={keys} className="settings-shortcut-row">
                      <span className="settings-shortcut-desc">{desc}</span>
                      <kbd className="kbd">{keys}</kbd>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* ==================== 4. ブラウザ連携 ==================== */}
            {section === "browser" && (
              <div className="settings-pane">
                <div className="settings-pane-header">
                  <div className="settings-pane-icon tone-pink" aria-hidden="true">
                    <GlobeIcon />
                  </div>
                  <div>
                    <h2 className="settings-pane-title">ブラウザ連携</h2>
                    <p className="settings-pane-subtitle">
                      Chrome・Edge 拡張機能と Native Messaging で連携し、この PC の Web 閲覧履歴をローカル記録します。
                    </p>
                  </div>
                </div>

                <BrowserIntegration
                  initial={status?.native_messaging}
                  onStatusChange={handleNativeMessagingChange}
                />
              </div>
            )}

            {/* ==================== 5. 常駐・自動起動 ==================== */}
            {section === "collector" && (
              <div className="settings-pane">
                <div className="settings-pane-header">
                  <div className="settings-pane-icon tone-emerald" aria-hidden="true">
                    <ActivityPulseIcon />
                  </div>
                  <div>
                    <h2 className="settings-pane-title">常駐・自動起動</h2>
                    <p className="settings-pane-subtitle">
                      バックグラウンド記録の動作仕様と、Windows ログオン時の自動起動タスクを管理します。
                    </p>
                  </div>
                </div>

                <div className="settings-stack">
                  <div className="settings-card">
                    <div className="settings-toggle-row">
                      <div className="settings-toggle-copy">
                        <div className="settings-toggle-title-line">
                          <h3 className="settings-card-title" style={{ margin: 0 }}>
                            Windows 起動時に自動起動
                          </h3>
                          <span className="status-pill" style={{ color: startupInfo.color }}>
                            {startupInfo.label}
                          </span>
                        </div>
                        <p className="settings-description" style={{ margin: "6px 0 0" }}>
                          Windows へのサインイン時に Pastracker をバックグラウンドで自動起動し、タスクトレイに常駐して記録を開始します（既定でオン）。
                        </p>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={startupChecked}
                        aria-label="Windows 起動時に自動起動"
                        className={`settings-toggle ${startupChecked ? "on" : ""}`}
                        disabled={startupBusy || !startup}
                        onClick={() => void handleToggleStartup(!startupChecked)}
                      >
                        <span className="settings-toggle-thumb" />
                      </button>
                    </div>

                    {startup?.disabled_by_windows && (
                      <div className="settings-warn-note" role="alert">
                        <span>
                          Windows のスタートアップ設定（タスクマネージャー等）で無効になっています。
                        </span>
                        <button
                          type="button"
                          className="pill-btn"
                          disabled={startupBusy}
                          onClick={() => void handleToggleStartup(true)}
                        >
                          再有効化する
                        </button>
                      </div>
                    )}

                    {startup?.run_registry_registered &&
                      !startup.run_registry_matches_current_exe &&
                      startup.registered_exe_path && (
                        <div className="settings-warn-note" role="alert">
                          <span>
                            別の場所にある実行ファイルがスタートアップに登録されています:{" "}
                            <code className="mono">{startup.registered_exe_path}</code>
                          </span>
                          <button
                            type="button"
                            className="pill-btn"
                            disabled={startupBusy}
                            onClick={() => void handleToggleStartup(true)}
                          >
                            このアプリに切り替える
                          </button>
                        </div>
                      )}

                    {startup?.logon_task_matches_current_exe && (
                      <p className="settings-description" style={{ margin: "10px 0 0" }}>
                        現在は Windows タスクスケジューラ（
                        {startup.logon_task_highest_available
                          ? "最上位特権・UIPI対応"
                          : "標準ユーザー権限"}
                        ）で自動起動が有効です。上のスイッチをオフにするとタスク登録も解除されます。
                      </p>
                    )}

                    {startupMsg && (
                      <div role="status" className="settings-feedback" style={{ marginTop: 10 }}>
                        {startupMsg}
                      </div>
                    )}
                  </div>

                  <div className="settings-card">
                    <div className="settings-card-head" style={{ marginBottom: 6 }}>
                      <h3 className="settings-card-title" style={{ margin: 0 }}>
                        高度な自動起動（Windows タスクスケジューラ）
                      </h3>
                      <span
                        className="status-pill"
                        style={{
                          color: startup?.logon_task_registered
                            ? "var(--status-live)"
                            : "var(--text-secondary)",
                        }}
                      >
                        {startup?.logon_task_registered
                          ? startup.logon_task_highest_available
                            ? "登録済（最上位特権）"
                            : "登録済（標準権限）"
                          : "未登録"}
                      </span>
                    </div>
                    <p className="settings-description">
                      通常のスタートアップ起動は標準ユーザー権限で動作します。管理者権限アプリのウィンドウタイトルも正確に記録したい場合は、タスクスケジューラに登録してください（登録すると通常のスタートアップ登録から自動で切り替わります）。
                    </p>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="pill-btn primary"
                        disabled={taskBusy}
                        onClick={() => void handleRegisterTask(true)}
                      >
                        ログオン自動起動（最上位特権・UIPI対応）
                      </button>
                      <button
                        type="button"
                        className="pill-btn"
                        disabled={taskBusy}
                        onClick={() => void handleRegisterTask(false)}
                      >
                        標準ユーザー権限で登録
                      </button>
                      {startup?.logon_task_registered && (
                        <button
                          type="button"
                          className="pill-btn"
                          disabled={taskBusy}
                          onClick={() => void handleUnregisterTask()}
                        >
                          タスク登録を解除
                        </button>
                      )}
                    </div>
                    {taskMsg && (
                      <div role="status" className="settings-feedback" style={{ marginTop: 10 }}>
                        {taskMsg}
                      </div>
                    )}
                  </div>

                  <div className="settings-card">
                    <h3 className="settings-card-title">バックグラウンド記録の動作</h3>
                    <p className="settings-description" style={{ marginBottom: 10 }}>
                      ウィンドウを閉じると、画面表示用のプロセスと WebView2 が終了し、タスクトレイで記録が続きます。
                      最小化中は画面をメモリに保持します。自動同期は実行時だけ別プロセスで動作します。
                    </p>
                    <ul className="settings-bullet-list">
                      <li>省メモリ常駐：ウィンドウを閉じても軽量な収集プロセスのみが稼働します。</li>
                      <li>UIPI 対応：最上位特権で登録すると、管理者権限アプリのウィンドウタイトルも正確に記録できます。</li>
                      <li>自動起動を登録してもブラウザ拡張機能は自動インストールされません（「ブラウザ連携」から設定してください）。</li>
                    </ul>
                  </div>
                </div>
              </div>
            )}

            {/* ==================== 6. クラウド同期 ==================== */}
            {section === "sync" && (
              <div className="settings-pane">
                <div className="settings-pane-header">
                  <div className="settings-pane-icon tone-sky" aria-hidden="true">
                    <CloudSyncIcon />
                  </div>
                  <div>
                    <h2 className="settings-pane-title">クラウド同期・E2EE</h2>
                    <p className="settings-pane-subtitle">
                      PC・ブラウザ拡張・Android 間でゼロ知識エンドツーエンド暗号化 (AES-256-GCM-SIV) による双方向同期を行います。
                    </p>
                  </div>
                </div>

                <div className="settings-stack">
                  {/* 同期ステータス KPI */}
                  <div className="settings-card">
                    <div className="settings-card-head" style={{ marginBottom: 10 }}>
                      <div>
                        <h3 className="settings-card-title">同期ステータス</h3>
                        <p className="settings-description" style={{ marginBottom: 0 }}>
                          ローカル DB 容量と送受信の最新状況です。
                        </p>
                      </div>
                      <button
                        type="button"
                        className="pill-btn primary"
                        disabled={syncing}
                        onClick={() => void handleSyncNow()}
                      >
                        {syncing ? "同期中..." : "今すぐ双方向同期"}
                      </button>
                    </div>

                    <div className="settings-kpi-grid-4">
                      <div className="inspector-kpi-box">
                        <div className="kicker">ローカル DB</div>
                        <div className="tabular emphasis" style={{ fontSize: 13.5, marginTop: 2 }}>
                          {dbMb} MB
                        </div>
                      </div>
                      <div className="inspector-kpi-box">
                        <div className="kicker">送信待ち</div>
                        <div className="tabular emphasis" style={{ fontSize: 13.5, marginTop: 2 }}>
                          {status?.pending_count ?? 0}件
                          {(status?.pending_meta_count ?? 0) > 0
                            ? ` (+設定${status!.pending_meta_count})`
                            : ""}
                        </div>
                      </div>
                      <div className="inspector-kpi-box">
                        <div className="kicker">最終送信</div>
                        <div className="tabular emphasis" style={{ fontSize: 12.5, marginTop: 2 }}>
                          {formatTimestampJa(status?.last_push_at)}
                        </div>
                      </div>
                      <div className="inspector-kpi-box">
                        <div className="kicker">最終受信</div>
                        <div className="tabular emphasis" style={{ fontSize: 12.5, marginTop: 2 }}>
                          {status?.last_pull_at
                            ? `#${status.last_pull_batch_seq} (${formatTimestampJa(status.last_pull_at)})`
                            : "未受信"}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* かんたん端末追加・ペアリング & 登録済み端末一覧 */}
                  <DevicePairingPanel
                    status={status}
                    dayCutoffHour={dayCutoffHour}
                    endpointDraft={endpoint}
                    onEndpointDraftChange={setEndpoint}
                    onDayCutoffAdopted={onChangeDayCutoff}
                    onPairingCompleted={async (msg) => {
                      setSyncMsg(msg);
                      await reloadStatus();
                    }}
                  />

                  {/* 接続先 & 認証トークン（手動設定・1台目初期構築） */}
                  <div className="settings-card">
                    <h3 className="settings-card-title">手動設定：API エンドポイントと認証トークン</h3>
                    <p className="settings-description">
                      1 台目の初回構築時や個別に差し替える場合に使用します。トークンは Windows 資格情報マネージャー (DPAPI) に暗号化保管されます。
                    </p>

                    <div className="settings-form-stack">
                      <div>
                        <div className="kicker" style={{ marginBottom: 4 }}>
                          Cloudflare Workers API ベース URL
                        </div>
                        <input
                          className="search-input mono"
                          placeholder="https://pastracker-api.your-domain.workers.dev"
                          value={endpoint}
                          onChange={(e) => setEndpoint(e.target.value)}
                        />
                      </div>

                      <div>
                        <div className="settings-field-head">
                          <span className="kicker">書込専用トークン (pst_ing_*)</span>
                          <span
                            className="mono settings-field-status"
                            data-configured={status?.has_ingest_token ? "true" : "false"}
                          >
                            {status?.has_ingest_token ? "DPAPI 保存済" : "未設定"}
                          </span>
                        </div>
                        <input
                          className="search-input mono"
                          type="password"
                          placeholder={
                            status?.has_ingest_token
                              ? "変更する場合のみ新しい pst_ing_... を入力"
                              : "pst_ing_...（Windows DPAPI で暗号化保管）"
                          }
                          value={ingestTokenInput}
                          onChange={(e) => setIngestTokenInput(e.target.value)}
                        />
                      </div>

                      <div>
                        <div className="settings-field-head">
                          <span className="kicker">双方向同期・閲覧トークン (pst_app_*)</span>
                          <span
                            className="mono settings-field-status"
                            data-configured={status?.has_app_sync_token ? "true" : "false"}
                          >
                            {status?.has_app_sync_token ? "DPAPI 保存済" : "未設定"}
                          </span>
                        </div>
                        <input
                          className="search-input mono"
                          type="password"
                          placeholder={
                            status?.has_app_sync_token
                              ? "変更する場合のみ新しい pst_app_... を入力"
                              : "pst_app_...（他端末履歴の受信・全期間検索に必要）"
                          }
                          value={appSyncTokenInput}
                          onChange={(e) => setAppSyncTokenInput(e.target.value)}
                        />
                      </div>

                      {!status?.has_ingest_token &&
                        endpoint.trim().length > 0 &&
                        (status?.has_app_sync_token || appSyncTokenInput.trim().length > 0) && (
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <button
                              type="button"
                              className="pill-btn primary"
                              disabled={selfRegBusy}
                              onClick={() => void handleSelfRegisterIngest()}
                            >
                              {selfRegBusy
                                ? "書込トークン発行中..."
                                : "この PC の書込トークン (pst_ing_*) を自動発行"}
                            </button>
                            <span className="settings-description" style={{ margin: 0 }}>
                              API URL と pst_app_* から 1 台目用の書込トークンを自動取得します
                            </span>
                          </div>
                        )}
                    </div>
                  </div>

                  {/* ゼロ知識 E2EE マスターキー */}
                  <div className="settings-card">
                    <div className="settings-field-head" style={{ marginBottom: 6 }}>
                      <h3 className="settings-card-title" style={{ margin: 0 }}>
                        ゼロ知識 E2EE マスターキー (AES-256-GCM-SIV)
                      </h3>
                      <span
                        className="mono settings-field-status"
                        data-configured={status?.has_e2ee_key ? "true" : "false"}
                      >
                        {status?.e2ee_key_id
                          ? `DPAPI 保管済 · Key ID: ${status.e2ee_key_id}`
                          : "初回起動時に自動生成"}
                      </span>
                    </div>
                    <p className="settings-description">
                      すべての履歴データはクラウド送信前にこの端末で暗号化されます。Android や別 PC と同期するには同じマスターキーを設定してください。
                    </p>

                    <input
                      className="search-input mono"
                      type="password"
                      placeholder="他端末と共通の pst_e2ee_... を貼り付ける場合のみ入力"
                      value={e2eeMasterKeyInput}
                      onChange={(e) => setE2eeMasterKeyInput(e.target.value)}
                    />

                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
                      <button
                        type="button"
                        className="pill-btn"
                        onClick={() => void handleCopyE2eeKey()}
                      >
                        現在のマスターキーをコピー（他端末ペアリング用）
                      </button>
                      {!confirmRegenKey ? (
                        <button
                          type="button"
                          className="pill-btn"
                          onClick={() => setConfirmRegenKey(true)}
                        >
                          新規キーを再生成...
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="pill-btn danger"
                            onClick={() => void handleRegenerateE2eeKey()}
                          >
                            再生成を確定（旧クラウド暗号データは復号不可）
                          </button>
                          <button
                            type="button"
                            className="pill-btn"
                            onClick={() => setConfirmRegenKey(false)}
                          >
                            キャンセル
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {/* 保存アクション */}
                  <div className="settings-action-bar">
                    <button
                      type="button"
                      className="pill-btn primary"
                      onClick={() => void handleSaveSync()}
                    >
                      設定を保存
                    </button>
                  </div>

                  {syncMsg && (
                    <div role="status" className="settings-feedback">
                      {syncMsg}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* ==================== 7. Cloudflare 無料枠 ==================== */}
            {section === "cloudflare" && (
              <div className="settings-pane">
                <div className="settings-pane-header">
                  <div className="settings-pane-icon tone-amber" aria-hidden="true">
                    <GaugeIcon />
                  </div>
                  <div>
                    <h2 className="settings-pane-title">Cloudflare 無料枠モニター</h2>
                    <p className="settings-pane-subtitle">
                      GraphQL Analytics API で D1・R2・Workers の使用率と無料枠ペースを監視します。
                    </p>
                  </div>
                </div>

                <CloudflareFreeTierMonitor mode="quota" />
              </div>
            )}

            {/* ==================== 8. 保管・エクスポート ==================== */}
            {section === "storage" && (
              <div className="settings-pane">
                <div className="settings-pane-header">
                  <div className="settings-pane-icon tone-indigo" aria-hidden="true">
                    <DatabaseIcon />
                  </div>
                  <div>
                    <h2 className="settings-pane-title">長期保管・データ出力</h2>
                    <p className="settings-pane-subtitle">
                      D1 ホット層と R2 コールドアーカイブの管理、および NDJSON 形式での履歴エクスポートを行います。
                    </p>
                  </div>
                </div>

                <CloudflareFreeTierMonitor mode="storage" />
              </div>
            )}

            {/* ==================== 9. プライバシーテスト ==================== */}
            {section === "privacy" && (
              <div className="settings-pane">
                <div className="settings-pane-header">
                  <div className="settings-pane-icon tone-teal" aria-hidden="true">
                    <ShieldCheckIcon />
                  </div>
                  <div>
                    <h2 className="settings-pane-title">プライバシールールの動作テスト</h2>
                    <p className="settings-pane-subtitle">
                      URL クエリの秘密トークン除去やタイトル内のメール・電話番号マスクが保存前にどう適用されるか即時検証できます。
                    </p>
                  </div>
                </div>

                <div className="settings-card">
                  <div className="settings-form-stack">
                    <div>
                      <div className="kicker" style={{ marginBottom: 4 }}>
                        テスト用 URL
                      </div>
                      <input
                        className="search-input mono"
                        value={dryUrl}
                        onChange={(e) => setDryUrl(e.target.value)}
                        placeholder="テスト用 URL を入力"
                      />
                    </div>
                    <div>
                      <div className="kicker" style={{ marginBottom: 4 }}>
                        テスト用ページタイトル
                      </div>
                      <input
                        className="search-input"
                        value={dryTitle}
                        onChange={(e) => setDryTitle(e.target.value)}
                        placeholder="テスト用ページタイトルを入力"
                      />
                    </div>

                    {dryRes && (
                      <div className="inspector-kpi-box settings-kpi-tile" style={{ marginTop: 4 }}>
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            marginBottom: 8,
                            flexWrap: "wrap",
                          }}
                        >
                          <span className="status-pill">
                            {dryRes.dropped ? "自動除外（保存対象外）" : "E2EE 暗号化保護対象"}
                          </span>
                          <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {dryRes.actions.join(", ") || "変換不要"}
                          </span>
                        </div>
                        <div className="mono" style={{ fontSize: 11.5, wordBreak: "break-all" }}>
                          URL: {dryRes.url ?? "（記録対象外・保存されません）"}
                        </div>
                        <div
                          className="mono"
                          style={{
                            fontSize: 11.5,
                            color: "var(--text-secondary)",
                            marginTop: 4,
                            wordBreak: "break-all",
                          }}
                        >
                          タイトル: {dryRes.title ?? "（非記録）"}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
