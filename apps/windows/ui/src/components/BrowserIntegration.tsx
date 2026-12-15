import { useEffect, useState } from "react";
import { getNativeMessagingStatus, registerNativeMessaging, unregisterNativeMessaging } from "../api";
import { refreshWhileVisible } from "../liveRefresh";
import {
  copyTextToClipboard,
  formatTimestampJa,
  type LocalBrowserSourceInfo,
  type NativeMessagingStatus,
} from "../types";

const ACTIVE_WINDOW_MS = 86_400_000;

function latestLinkedSeenAt(sources: LocalBrowserSourceInfo[]): number | undefined {
  let latest: number | undefined;
  for (const s of sources) {
    if (s.last_seen_at > 0 && (latest === undefined || s.last_seen_at > latest)) {
      latest = s.last_seen_at;
    }
  }
  return latest;
}

export function partitionLinkedSources(
  sources: LocalBrowserSourceInfo[],
  nowMs = Date.now(),
): { primary: LocalBrowserSourceInfo[]; superseded: LocalBrowserSourceInfo[] } {
  const sorted = [...sources].sort((a, b) => b.last_seen_at - a.last_seen_at);
  const seenFamilies = new Set<string>();
  const primary: LocalBrowserSourceInfo[] = [];
  const superseded: LocalBrowserSourceInfo[] = [];
  for (const src of sorted) {
    const familyKey = (src.browser_family || src.name || src.source_id).toLowerCase();
    const isNewestForFamily = !seenFamilies.has(familyKey);
    seenFamilies.add(familyKey);
    const isRecentlyActive = src.last_seen_at > 0 && nowMs - src.last_seen_at <= ACTIVE_WINDOW_MS;
    if (isNewestForFamily || isRecentlyActive) {
      primary.push(src);
    } else {
      superseded.push(src);
    }
  }
  return { primary, superseded };
}

function connectionStatus(status: NativeMessagingStatus) {
  if (!status.host_exe_exists) return { label: "ホストなし", color: "var(--status-danger)" };
  if (status.registration_error) return { label: "要修復", color: "var(--status-danger)" };
  if (!status.registered) return { label: "無効", color: "var(--text-secondary)" };
  const lastSeen = latestLinkedSeenAt(status.linked_sources);
  if (!lastSeen) return { label: "拡張機能の接続待ち", color: "var(--text-secondary)" };
  if (Date.now() - lastSeen > ACTIVE_WINDOW_MS) return { label: "24時間以上応答なし", color: "var(--status-warn)" };
  return { label: "接続確認済み", color: "var(--status-live)" };
}

export function BrowserIntegration({
  initial,
  onStatusChange,
}: {
  initial?: NativeMessagingStatus;
  onStatusChange?: (next: NativeMessagingStatus) => void;
}) {
  const [status, setStatus] = useState(initial);
  const [customId, setCustomId] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => { setStatus(initial); }, [initial]);
  useEffect(() => {
    if (busy) return;
    let cancelled = false;
    // Refresh only local registration and receipt data, without a cloud request.
    const stop = refreshWhileVisible(async () => {
      try {
        const next = await getNativeMessagingStatus();
        if (!cancelled) {
          setStatus(next);
          onStatusChange?.(next);
        }
      } catch {
        if (!cancelled) setMessage("連携状態を取得できませんでした。");
      }
    });
    return () => { cancelled = true; stop(); };
  }, [busy, onStatusChange]);

  async function change(action: "enable" | "disable" | "check", id?: string) {
    setBusy(true);
    setMessage("");
    try {
      const next = action === "disable" ? await unregisterNativeMessaging()
        : action === "enable" ? await registerNativeMessaging(id)
        : await getNativeMessagingStatus();
      setStatus(next);
      onStatusChange?.(next);
      if (action === "enable" && next.registered) {
        setCustomId("");
        setMessage("ブラウザ連携を有効にしました。");
      } else if (action === "disable") {
        setMessage("ブラウザ連携を解除しました。");
      } else if (action === "check") {
        setMessage("登録と拡張機能からの受信状況を確認しました。");
      }
    } catch (e) {
      setMessage(String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!status) return <div className="card">ブラウザ連携を確認中…</div>;
  const { label, color } = connectionStatus(status);
  const dir = status.extension_dir;
  const hasRegistration = status.manifest_exists || status.registered_browsers.length > 0
    || (status.host_exe_exists && status.registration_error);
  const differentId = status.bundled_extension_id && status.extension_id !== status.bundled_extension_id;
  const { primary: activeSources, superseded: supersededSources } = partitionLinkedSources(
    status.linked_sources,
  );
  return (
    <div className="card browser-integration">
      <div className="settings-card-head">
        <h2 className="section-title">ブラウザ連携</h2>
        <span className="status-pill" style={{ color }}>{label}</span>
      </div>
      {status.registration_error && <p role="alert">{status.registration_error}</p>}
      <p className="settings-description">
        {status.registered
          ? "この PC に閲覧履歴を記録します。拡張機能での同期設定は不要です。"
          : "連携を有効にして、Chrome または Edge に Pastracker 拡張機能を追加してください。"}
      </p>
      {dir && (
        <div className="settings-description">
          chrome://extensions または edge://extensions で開発者モードを有効にし、
          「パッケージ化されていない拡張機能を読み込む」から次のフォルダーを選びます。
          <code>{dir}</code>
          <button type="button" className="pill-btn" onClick={async () =>
            setMessage(await copyTextToClipboard(dir) ? "フォルダーの場所をコピーしました。" : "コピーできませんでした。")
          }>フォルダーの場所をコピー</button>
        </div>
      )}
      {status.registered && activeSources.map((src) => (
        <div key={src.source_id} className="inspector-kpi-box">
          <div className="kicker">{src.name} · 累計 {src.total_ingested}件</div>
          <div className="tabular">
            最終応答 {formatTimestampJa(src.last_seen_at)} · 最終反映 {formatTimestampJa(src.last_through_at)}
          </div>
        </div>
      ))}
      {status.registered && supersededSources.length > 0 && (
        <details>
          <summary>過去の連携履歴（{supersededSources.length}件）</summary>
          {supersededSources.map((src) => (
            <div key={src.source_id} className="inspector-kpi-box">
              <div className="kicker">{src.name}（旧連携） · 累計 {src.total_ingested}件</div>
              <div className="tabular">
                最終応答 {formatTimestampJa(src.last_seen_at)} · 最終反映 {formatTimestampJa(src.last_through_at)}
              </div>
            </div>
          ))}
        </details>
      )}
      {differentId && <p>同梱版と異なる拡張機能 ID が登録されています。</p>}
      <div className="browser-actions">
        {status.host_exe_exists && (status.bundled_extension_id || status.extension_id) && (
          <button type="button" className="pill-btn primary" disabled={busy}
            onClick={() => void change("enable")}>
            {differentId ? "同梱版に切り替える" : hasRegistration ? "連携を再登録" : "ブラウザ連携を有効にする"}
          </button>
        )}
        <button type="button" className="pill-btn" disabled={busy}
          onClick={() => void change("check")}>状態を確認</button>
        {hasRegistration && (
          <button type="button" className="pill-btn" disabled={busy}
            onClick={() => void change("disable")}>連携を解除</button>
        )}
      </div>
      <details>
        <summary>詳細設定・別の拡張機能 ID を使う</summary>
        <div className="browser-actions">
          <input className="search-input mono" aria-label="許可する拡張機能 ID"
            placeholder={status.extension_id || "拡張機能 ID（a〜p の32文字）"}
            value={customId} onChange={(e) => setCustomId(e.target.value)} />
          <button type="button" className="pill-btn" disabled={busy || !customId.trim()}
            onClick={() => void change("enable", customId.trim())}>この ID で登録</button>
        </div>
      </details>
      <div role="status">{message}</div>
    </div>
  );
}
