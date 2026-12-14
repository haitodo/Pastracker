import { useCallback, useEffect, useRef, useState } from "react";
import {
  dryRunSanitizeWeb,
  exportNdjson,
  generateE2eeMasterKey,
  getCloudArchiveStatus,
  getE2eeMasterKey,
  getSystemStatus,
  registerLogonTask,
  registerNativeMessaging,
  runCloudArchive,
  saveSettings,
  triggerSyncNow,
  unregisterNativeMessaging,
} from "../api";
import { NavTabIcon } from "../components/NavIcons";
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
  formatBytes,
  formatTimestampJa,
  type CloudArchiveStatus,
  type LocalSystemStatus,
  type RemoteHealthAlert,
  type SanitizedWebResult,
} from "../types";

interface Props {
  theme: "light" | "dark";
  dayCutoffHour: number;
  sidebarDefaults: SidebarWidthMap;
  sidebarWidths: SidebarWidthMap;
  onChangeTheme: (t: "light" | "dark") => void;
  onChangeDayCutoff: (h: number) => void;
  onChangeSidebarDefault: (menu: SidebarMenuKey, width: number) => void;
  onResetSidebarDefaults: () => void;
  onSynced?: (alerts: RemoteHealthAlert[]) => void;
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

        <div className="segmented sidebar-width-presets" role="group" aria-label={`${cfg.label}の幅プリセット`}>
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

export function SettingsView({
  theme,
  dayCutoffHour,
  sidebarDefaults,
  sidebarWidths,
  onChangeTheme,
  onChangeDayCutoff,
  onChangeSidebarDefault,
  onResetSidebarDefaults,
  onSynced,
}: Props) {
  const [status, setStatus] = useState<LocalSystemStatus | null>(null);
  const [endpoint, setEndpoint] = useState("");
  const [ingestTokenInput, setIngestTokenInput] = useState("");
  const [appSyncTokenInput, setAppSyncTokenInput] = useState("");
  const [e2eeMasterKeyInput, setE2eeMasterKeyInput] = useState("");
  const [confirmRegenKey, setConfirmRegenKey] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);

  const [archiveStatus, setArchiveStatus] = useState<CloudArchiveStatus | null>(null);
  const [archiveMsg, setArchiveMsg] = useState<string | null>(null);
  const [archiveBusy, setArchiveBusy] = useState(false);

  const [exportMsg, setExportMsg] = useState<string | null>(null);
  const [extIdInput, setExtIdInput] = useState("");
  const [nmMsg, setNmMsg] = useState<string | null>(null);
  const [nmBusy, setNmBusy] = useState(false);

  const [dryUrl, setDryUrl] = useState(
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&utm_source=x&access_token=secret123",
  );
  const [dryTitle, setDryTitle] = useState("サンプル動画（taro@example.co.jp）");
  const [dryRes, setDryRes] = useState<SanitizedWebResult | null>(null);

  const onSyncedRef = useRef(onSynced);
  onSyncedRef.current = onSynced;

  const reloadStatus = useCallback(async () => {
    try {
      const s = await getSystemStatus();
      setStatus(s);
      setEndpoint((prev) => (prev ? prev : s.ingest_endpoint));
      if (s.native_messaging?.extension_id) {
        setExtIdInput(s.native_messaging.extension_id);
      }
      onSyncedRef.current?.(s.health_alerts ?? []);
      if (s.has_app_sync_token && s.ingest_endpoint) {
        getCloudArchiveStatus()
          .then(setArchiveStatus)
          .catch(() => {});
      }
    } catch {
      // ignore outside Tauri
    }
  }, []);

  useEffect(() => {
    void reloadStatus();
  }, [reloadStatus]);

  useEffect(() => {
    dryRunSanitizeWeb(dryUrl, dryTitle || null)
      .then(setDryRes)
      .catch(() => {});
  }, [dryUrl, dryTitle]);

  const handleSave = async () => {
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
      setSaveMsg("Windows 資格情報マネージャー (DPAPI) とローカル DB に保存しました。");
      setTimeout(() => setSaveMsg(null), 3500);
    } catch (e) {
      setSaveMsg(`保存エラー: ${String(e)}`);
    }
  };

  const handleCopyE2eeKey = async () => {
    try {
      const mk = await getE2eeMasterKey();
      const ok = await copyTextToClipboard(mk);
      if (ok) {
        setSaveMsg(
          "E2EE マスターキーをコピーしました。Android アプリや別 PC に貼り付けて共通鍵を設定してください。",
        );
        setTimeout(() => setSaveMsg(null), 4000);
      }
    } catch (e) {
      setSaveMsg(`マスターキー取得エラー: ${String(e)}`);
    }
  };

  const handleRegenerateE2eeKey = async () => {
    try {
      const res = await generateE2eeMasterKey();
      setConfirmRegenKey(false);
      await reloadStatus();
      setSaveMsg(`新しい E2EE マスターキーを生成・保管しました（Key ID: ${res.key_id}）。`);
    } catch (e) {
      setSaveMsg(`キー再生成エラー: ${String(e)}`);
    }
  };

  const handleRegisterTask = async (highest: boolean) => {
    try {
      await registerLogonTask(highest);
      setSaveMsg(
        `タスクスケジューラに登録しました（${highest ? "最上位特権 / UIPI対応" : "標準ユーザー権限"}）。`,
      );
    } catch (e) {
      setSaveMsg(`タスク登録エラー: ${String(e)}`);
    }
  };

  const handleRegisterNativeMessaging = async () => {
    setNmBusy(true);
    try {
      const res = await registerNativeMessaging(extIdInput.trim() || null);
      await reloadStatus();
      setNmMsg(
        `ブラウザ拡張連携を登録しました（${res.registered_browsers.join(" / ")}）。拡張機能が自動的にローカル DB と直結します。`,
      );
    } catch (e) {
      setNmMsg(`連携登録エラー: ${String(e)}`);
    } finally {
      setNmBusy(false);
    }
  };

  const handleUnregisterNativeMessaging = async () => {
    setNmBusy(true);
    try {
      await unregisterNativeMessaging();
      await reloadStatus();
      setNmMsg("ブラウザ拡張とのローカル連携（HKCU NativeMessagingHosts）を解除しました。");
    } catch (e) {
      setNmMsg(`連携解除エラー: ${String(e)}`);
    } finally {
      setNmBusy(false);
    }
  };

  const handleSync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const msg = await triggerSyncNow();
      setSaveMsg(msg);
      await reloadStatus();
    } catch (e) {
      setSaveMsg(`同期エラー: ${String(e)}`);
    } finally {
      setSyncing(false);
    }
  };

  const handleRefreshArchive = async () => {
    setArchiveBusy(true);
    try {
      const st = await getCloudArchiveStatus();
      setArchiveStatus(st);
      setArchiveMsg(null);
    } catch (e) {
      setArchiveMsg(String(e));
    } finally {
      setArchiveBusy(false);
    }
  };

  const handleRunArchive = async () => {
    setArchiveBusy(true);
    try {
      const res = await runCloudArchive();
      setArchiveMsg(
        `R2 アーカイブ完了: ${res.archived_partitions}パーティション (${res.archived_records}件) 移管`,
      );
      const st = await getCloudArchiveStatus();
      setArchiveStatus(st);
    } catch (e) {
      setArchiveMsg(`アーカイブエラー: ${String(e)}`);
    } finally {
      setArchiveBusy(false);
    }
  };

  const handleExport = async (target: "local" | "cloud") => {
    setExportMsg("エクスポート生成中...");
    try {
      const res = await exportNdjson(target, target === "local" ? 30 : null);
      const blob = new Blob([res.ndjson], { type: "application/x-ndjson;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const stamp = new Date().toISOString().slice(0, 10);
      a.href = url;
      a.download = `pastracker-${res.source}-${stamp}.ndjson`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setExportMsg(`${res.record_count}件のレコードを NDJSON ファイルとして出力しました。`);
    } catch (e) {
      setExportMsg(`エクスポート失敗: ${String(e)}`);
    }
  };

  const handleCopySourceId = async () => {
    if (!status?.source_id) return;
    const ok = await copyTextToClipboard(status.source_id);
    if (ok) {
      setSaveMsg("Source ID をクリップボードにコピーしました。");
      setTimeout(() => setSaveMsg(null), 2000);
    }
  };

  const dbMb = status ? (status.local_db_bytes / (1024 * 1024)).toFixed(2) : "0.00";
  const isFactorySidebarDefaults = SIDEBAR_MENU_ORDER.every(
    (k) =>
      sidebarDefaults[k] === SIDEBAR_FACTORY_DEFAULTS[k] &&
      sidebarWidths[k] === SIDEBAR_FACTORY_DEFAULTS[k],
  );

  return (
    <div className="settings-flow">
      {/* 1. 基本設定（日常的に使う設定） */}
      <div className="settings-group-head">基本設定</div>
      <div className="card">
        <h2 className="section-title">日付の区切りと外観</h2>
        <div className="settings-pair" style={{ border: "none", background: "transparent", gap: 18 }}>
          <div>
            <h3 className="settings-label" style={{ marginTop: 2 }}>1日の区切り時刻</h3>
            <p className="settings-description">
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

          <div>
            <h3 className="settings-label" style={{ marginTop: 2 }}>カラーテーマ</h3>
            <p className="settings-description">
              アプリ全体の配色を切り替えます。
            </p>
            <div className="segmented" role="group" aria-label="カラーテーマ">
              <button
                type="button"
                className="seg-btn"
                aria-pressed={theme === "dark"}
                onClick={() => onChangeTheme("dark")}
              >
                ダークモード（Obsidian）
              </button>
              <button
                type="button"
                className="seg-btn"
                aria-pressed={theme === "light"}
                onClick={() => onChangeTheme("light")}
              >
                ライトモード（Daylight）
              </button>
            </div>
          </div>
        </div>

        {status?.source_id && (
          <div style={{ marginTop: 12, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className="kicker">この PC の Source ID:</span>
            <code className="mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
              {status.source_id}
            </code>
            <button
              type="button"
              className="pill-btn"
              style={{ padding: "2px 8px", fontSize: 10.5 }}
              onClick={() => void handleCopySourceId()}
            >
              コピー
            </button>
          </div>
        )}
      </div>

      {/* 1.5 右サイドバーのデフォルト列幅（メニュー別） */}
      <div className="card">
        <div className="settings-card-head">
          <div>
            <h2 className="section-title">
              右サイドバーのデフォルト幅
            </h2>
            <p className="settings-description">
              メニューごとの初期幅を設定します。各画面の区切り線をドラッグして自由に調整でき、ダブルクリックでここで設定したデフォルト幅に戻ります。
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

      {/* 2. 収集・常駐セットアップ */}
      <div className="settings-group-head">収集・常駐セットアップ</div>
      <div className="settings-pair">
        <div className="card">
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 8,
              flexWrap: "wrap",
              marginBottom: 6,
            }}
          >
            <h2 className="section-title" style={{ margin: 0 }}>
              PC ブラウザ拡張とのローカル連携
            </h2>
            <span
              className="status-pill mono"
              style={{
                color: status?.native_messaging?.registered
                  ? "var(--status-live)"
                  : "var(--text-muted)",
              }}
            >
              {status?.native_messaging?.registered
                ? `登録済 (${status.native_messaging.registered_browsers.join(" / ")})`
                : "未登録"}
            </span>
          </div>
          <p className="settings-description">
            手動導入したブラウザ拡張機能と <code>pastracker-nmhost.exe</code>
            （ローカルポート開放ゼロ）を直結し、閲覧ログを即座にローカル SQLite へ反映します。
          </p>

          <div style={{ display: "flex", flexDirection: "column", gap: 7, marginBottom: 8 }}>
            <span className="kicker">許可する拡張機能 ID (allowed_origins)</span>
            <input
              className="search-input mono"
              value={extIdInput}
              onChange={(e) => setExtIdInput(e.target.value)}
              placeholder="拡張機能 ID（a〜p の32文字 / extension-id.txt で確認）"
            />
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className="pill-btn primary"
                disabled={nmBusy}
                onClick={() => void handleRegisterNativeMessaging()}
              >
                {status?.native_messaging?.registered
                  ? "ローカル連携を再登録"
                  : "ローカル連携を登録"}
              </button>
              {status?.native_messaging?.registered && (
                <button
                  type="button"
                  className="pill-btn"
                  disabled={nmBusy}
                  onClick={() => void handleUnregisterNativeMessaging()}
                >
                  連携を解除
                </button>
              )}
            </div>
          </div>

          {status?.native_messaging && !status.native_messaging.host_exe_exists && (
            <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 6 }}>
              ※ ホスト予定パス: <code className="mono">{status.native_messaging.host_exe_path}</code>
            </div>
          )}

          {(status?.native_messaging?.linked_sources.length ?? 0) > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 5, marginBottom: 6 }}>
              {status!.native_messaging!.linked_sources.map((src) => (
                <div key={src.source_id} className="inspector-kpi-box">
                  <div className="kicker">{src.name}</div>
                  <div className="tabular" style={{ fontSize: 11.5, marginTop: 2 }}>
                    最終受信: {formatTimestampJa(src.last_seen_at)} · 累計 {src.total_ingested}件
                  </div>
                </div>
              ))}
            </div>
          )}

          {nmMsg && <div style={{ fontSize: 11.5, color: "var(--stamp-text)" }}>{nmMsg}</div>}
        </div>

        <div className="card">
          <h2 className="section-title">バックグラウンドでの記録</h2>
          <p className="settings-description">
            ウィンドウを閉じると、画面表示用のプロセスと WebView2 が終了し、タスクトレイで記録が続きます。
            最小化中は画面をメモリに保持します。自動同期は実行時だけ別プロセスで動作します。
            自動起動を登録してもブラウザ拡張機能はインストールされません。
          </p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              className="pill-btn primary"
              onClick={() => void handleRegisterTask(true)}
            >
              ログオン自動起動（最上位特権・UIPI対応）
            </button>
            <button
              type="button"
              className="pill-btn"
              onClick={() => void handleRegisterTask(false)}
            >
              標準ユーザー権限で登録
            </button>
          </div>
        </div>
      </div>

      {/* 3. クラウド同期・長期保管・データ出力 */}
      <div className="settings-group-head">クラウド同期・データ管理</div>
      <div className="settings-pair">
        <div className="card">
          <h2 className="section-title">クラウド双方向同期（PC・拡張・Android）</h2>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(4, 1fr)",
              gap: 1,
              background: "var(--border-subtle)",
              border: "1px solid var(--border-subtle)",
              borderRadius: "var(--control-radius)",
              overflow: "hidden",
              marginBottom: 10,
            }}
          >
            <div className="inspector-kpi-box">
              <div className="kicker">ローカル DB</div>
              <div className="tabular emphasis" style={{ fontSize: 13.5 }}>
                {dbMb} MB
              </div>
            </div>
            <div className="inspector-kpi-box">
              <div className="kicker">送信待ち</div>
              <div className="tabular emphasis" style={{ fontSize: 13.5 }}>
                {status?.pending_count ?? 0}件
                {(status?.pending_meta_count ?? 0) > 0
                  ? ` (+設定${status!.pending_meta_count})`
                  : ""}
              </div>
            </div>
            <div className="inspector-kpi-box">
              <div className="kicker">最終送信</div>
              <div className="tabular emphasis" style={{ fontSize: 12.5 }}>
                {formatTimestampJa(status?.last_push_at)}
              </div>
            </div>
            <div className="inspector-kpi-box">
              <div className="kicker">最終受信</div>
              <div className="tabular emphasis" style={{ fontSize: 12.5 }}>
                {status?.last_pull_at
                  ? `#${status.last_pull_batch_seq} (${formatTimestampJa(status.last_pull_at)})`
                  : "未受信"}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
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
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  marginBottom: 4,
                }}
              >
                <span className="kicker">書込専用トークン (pst_ing_*)</span>
                <span
                  className="mono"
                  style={{
                    fontSize: 10.5,
                    color: status?.has_ingest_token ? "var(--status-live)" : "var(--text-muted)",
                  }}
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
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  marginBottom: 4,
                }}
              >
                <span className="kicker">双方向同期・閲覧トークン (pst_app_*)</span>
                <span
                  className="mono"
                  style={{
                    fontSize: 10.5,
                    color: status?.has_app_sync_token ? "var(--status-live)" : "var(--text-muted)",
                  }}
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

            <div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 6,
                  marginBottom: 4,
                }}
              >
                <span className="kicker">ゼロ知識 E2EE マスターキー (AES-256-GCM-SIV)</span>
                <span
                  className="mono"
                  style={{
                    fontSize: 10.5,
                    color: status?.has_e2ee_key ? "var(--status-live)" : "var(--text-muted)",
                  }}
                >
                  {status?.e2ee_key_id
                    ? `DPAPI 保管済 · Key ID: ${status.e2ee_key_id}`
                    : "初回起動時に自動生成"}
                </span>
              </div>
              <input
                className="search-input mono"
                type="password"
                placeholder="他端末と共通の pst_e2ee_... を貼り付ける場合のみ入力"
                value={e2eeMasterKeyInput}
                onChange={(e) => setE2eeMasterKeyInput(e.target.value)}
              />
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
                <button
                  type="button"
                  className="pill-btn"
                  style={{ fontSize: 11, padding: "3px 9px" }}
                  onClick={() => void handleCopyE2eeKey()}
                >
                  現在のマスターキーをコピー（他端末ペアリング用）
                </button>
                {!confirmRegenKey ? (
                  <button
                    type="button"
                    className="pill-btn"
                    style={{ fontSize: 11, padding: "3px 9px" }}
                    onClick={() => setConfirmRegenKey(true)}
                  >
                    新規キーを再生成...
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="pill-btn danger"
                      style={{ fontSize: 11, padding: "3px 9px" }}
                      onClick={() => void handleRegenerateE2eeKey()}
                    >
                      再生成を確定（旧クラウド暗号データは復号不可）
                    </button>
                    <button
                      type="button"
                      className="pill-btn"
                      style={{ fontSize: 11, padding: "3px 9px" }}
                      onClick={() => setConfirmRegenKey(false)}
                    >
                      キャンセル
                    </button>
                  </>
                )}
              </div>
            </div>

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="button" className="pill-btn primary" onClick={() => void handleSave()}>
                設定を保存
              </button>
              <button
                type="button"
                className="pill-btn"
                disabled={syncing}
                onClick={() => void handleSync()}
              >
                {syncing ? "同期中..." : "今すぐ双方向同期"}
              </button>
            </div>
            {saveMsg && <div style={{ fontSize: 12, color: "var(--stamp-text)" }}>{saveMsg}</div>}
          </div>
        </div>

        <div className="card">
          <h2 className="section-title">Cloudflare D1 / R2 長期保管・データ出力</h2>
          <p className="settings-description">
            直近90日分は D1（高速 SQL 層）に保持し、それ以前の履歴は月次 Gzipped NDJSON（SHA-256
            検証付き）として R2 に自動移管して長期保管します。
          </p>

          {archiveStatus && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: 8,
                marginBottom: 10,
              }}
            >
              <div className="inspector-kpi-box">
                <div className="kicker">
                  D1 ホット層（直近 {archiveStatus.hot_retention_days}日）
                </div>
                <div className="tabular" style={{ fontSize: 12, marginTop: 4 }}>
                  App {archiveStatus.d1_hot_counts.app_session} · Web{" "}
                  {archiveStatus.d1_hot_counts.web_session} · Visit{" "}
                  {archiveStatus.d1_hot_counts.web_visit}
                </div>
              </div>
              <div className="inspector-kpi-box">
                <div className="kicker">
                  R2 コールド層
                  {archiveStatus.r2_oldest_ym
                    ? ` (${archiveStatus.r2_oldest_ym}〜${archiveStatus.r2_newest_ym ?? ""})`
                    : ""}
                </div>
                <div className="tabular" style={{ fontSize: 12, marginTop: 4 }}>
                  {archiveStatus.r2_enabled
                    ? `${archiveStatus.r2_active_manifests}分割 · ${archiveStatus.r2_total_records}件 (${formatBytes(archiveStatus.r2_compressed_bytes)})`
                    : "R2 バケット未バインド"}
                </div>
              </div>
            </div>
          )}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
            <button
              type="button"
              className="pill-btn"
              disabled={archiveBusy}
              onClick={() => void handleRefreshArchive()}
            >
              保管状況を更新
            </button>
            <button
              type="button"
              className="pill-btn"
              disabled={archiveBusy}
              onClick={() => void handleRunArchive()}
            >
              {archiveBusy ? "処理中..." : "R2 アーカイブを実行"}
            </button>
          </div>
          {archiveMsg && (
            <div style={{ fontSize: 11.5, color: "var(--stamp-text)", marginBottom: 10 }}>
              {archiveMsg}
            </div>
          )}

          <h3 className="settings-label">NDJSON データエクスポート</h3>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              className="pill-btn"
              onClick={() => void handleExport("local")}
            >
              ローカル履歴を出力 (30日)
            </button>
            <button
              type="button"
              className="pill-btn"
              onClick={() => void handleExport("cloud")}
            >
              クラウド全期間を出力 (D1 + R2)
            </button>
          </div>
          {exportMsg && (
            <div style={{ fontSize: 11.5, color: "var(--stamp-text)", marginTop: 6 }}>
              {exportMsg}
            </div>
          )}
        </div>
      </div>

      {/* 4. 診断・テストツール（普段は折りたたんで視界をすっきり保つ） */}
      <div className="card">
        <details className="settings-diag-details">
          <summary>
            <span className="section-title" style={{ margin: 0 }}>
              プライバシールールの動作テスト（サニタイズ確認）
            </span>
            <span className="kicker">開いて確認 ▾</span>
          </summary>
          <div className="settings-diag-body">
            <p className="settings-description" style={{ marginBottom: 2 }}>
              URL クエリの秘密トークン除去やタイトル内メール・電話番号マスクが保存前にどう適用されるか即時検証できます。
            </p>
            <input
              className="search-input mono"
              value={dryUrl}
              onChange={(e) => setDryUrl(e.target.value)}
              placeholder="テスト用 URL を入力"
            />
            <input
              className="search-input"
              value={dryTitle}
              onChange={(e) => setDryTitle(e.target.value)}
              placeholder="テスト用ページタイトルを入力"
            />
            {dryRes && (
              <div className="inspector-kpi-box">
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    marginBottom: 6,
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
                  style={{ fontSize: 11.5, color: "var(--text-secondary)", marginTop: 3 }}
                >
                  タイトル: {dryRes.title ?? "（非記録）"}
                </div>
              </div>
            )}
          </div>
        </details>
      </div>
    </div>
  );
}
