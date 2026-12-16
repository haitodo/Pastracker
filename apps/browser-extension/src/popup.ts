import "./theme";

const syncLabel = document.getElementById("sync-label")!;
const syncAction = document.getElementById("sync-action")!;
const syncResult = document.getElementById("sync-result")!;
const pauseTitle = document.getElementById("pause-title")!;
const statusBadge = document.getElementById("status-badge")!;
const syncMeta = document.getElementById("sync-meta")!;
const lastSyncEl = document.getElementById("last-sync")!;
const curDomainEl = document.getElementById("cur-domain")!;
const domainNoteEl = document.getElementById("domain-note")!;
const pauseButtons = document.getElementById("pause-buttons")!;
const btnP15 = document.getElementById("btn-p15") as HTMLButtonElement;
const btnP60 = document.getElementById("btn-p60") as HTMLButtonElement;
const btnP180 = document.getElementById("btn-p180") as HTMLButtonElement;
const btnResume = document.getElementById("btn-resume") as HTMLButtonElement;
const btnSync = document.getElementById("btn-sync") as HTMLButtonElement;
const btnOptions = document.getElementById("btn-options") as HTMLButtonElement;

let isLocalMode = true;
let resultTimer: number | undefined;

function setStatus(text: string, tone: "live" | "warn" | "danger") {
  statusBadge.textContent = text;
  statusBadge.dataset.tone = tone;
}

function formatTimeShort(ts: number | null): string {
  if (!ts) return "未同期";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatRemaining(pauseUntil: number | null): string {
  if (!pauseUntil) return "一時停止中";
  const mins = Math.max(1, Math.ceil((pauseUntil - Date.now()) / 60_000));
  return `一時停止中 · 残り${mins}分`;
}

async function refresh() {
  const st = await chrome.runtime.sendMessage({ type: "GET_POPUP_STATE" });
  isLocalMode = st.connectionMode === "local_only";

  if (st.paused) {
    setStatus(formatRemaining(st.pauseUntil), "warn");
  } else if (isLocalMode && !st.nativeConnected) {
    setStatus("Windows 再接続待ち", "warn");
  } else if (st.lastError) {
    setStatus("同期エラー", "danger");
  } else if (st.nativeConnected) {
    setStatus("Windows 連携中", "live");
  } else if (!st.hasConfig) {
    setStatus("クラウド未設定", "warn");
  } else {
    setStatus("記録中 (E2EE)", "live");
  }

  syncMeta.textContent = `${st.pendingCount}件`;
  syncLabel.textContent = isLocalMode ? "ローカル反映" : "最終同期";
  lastSyncEl.textContent = formatTimeShort(st.lastSyncAt);
  syncAction.textContent = isLocalMode ? "今すぐローカル反映" : "今すぐ同期";

  if (st.domain) {
    curDomainEl.textContent = st.domain;
    if (st.isExcluded) {
      domainNoteEl.textContent = "パスワード管理ドメインのため自動的に記録対象外になります。";
    } else if (st.paused) {
      domainNoteEl.textContent = "一時停止中の閲覧履歴は記録されません。";
    } else if (isLocalMode) {
      domainNoteEl.textContent = "この PC に記録します。クラウド同期は Windows 版で管理します。";
    } else {
      domainNoteEl.textContent = "URL 内のトークンを自動除去し、E2EE 暗号化して保護されます。";
    }
  } else {
    curDomainEl.textContent = "内部ページ（記録対象外）";
    domainNoteEl.textContent = "ブラウザ内部ページやシークレットタブは記録されません。";
  }

  const hint = document.getElementById("connection-hint")!;
  const disconnected = isLocalMode && !st.nativeConnected;
  hint.textContent = disconnected
    ? "Windows 版の設定でブラウザ連携を有効にしてください。保留した履歴は接続時に自動で反映します。"
    : !isLocalMode ? st.lastError : "";
  hint.hidden = !hint.textContent;
  hint.dataset.tone = disconnected ? "warn" : "danger";
  pauseTitle.textContent = st.paused ? "記録の再開" : "一時停止（指定時間後に自動再開）";
  pauseButtons.hidden = st.paused;
  btnResume.hidden = !st.paused;
  btnSync.classList.toggle("primary", !st.paused);
}

btnP15.onclick = async () => {
  await chrome.runtime.sendMessage({ type: "PAUSE", minutes: 15 });
  await refresh();
};
btnP60.onclick = async () => {
  await chrome.runtime.sendMessage({ type: "PAUSE", minutes: 60 });
  await refresh();
};
btnP180.onclick = async () => {
  await chrome.runtime.sendMessage({ type: "PAUSE", minutes: 180 });
  await refresh();
};
btnResume.onclick = async () => {
  await chrome.runtime.sendMessage({ type: "RESUME" });
  await refresh();
};

btnSync.onclick = async () => {
  window.clearTimeout(resultTimer);
  syncResult.textContent = "";
  btnSync.disabled = true;
  syncAction.textContent = "同期中…";
  try {
    const res = await chrome.runtime.sendMessage({ type: "SYNC_NOW" });
    await refresh();
    syncResult.dataset.tone = res.error ? "danger" : "live";
    syncResult.textContent = res.error
      ? isLocalMode ? "未接続・自動で再試行します" : `失敗: ${res.error}`
      : res.via === "local"
        ? `Windows DB へ ${res.synced}件反映`
        : `${res.synced}件を E2EE 同期完了`;
  } catch {
    syncResult.dataset.tone = "danger";
    syncResult.textContent = "同期状況を確認できませんでした。";
  } finally {
    btnSync.disabled = false;
    syncAction.textContent = isLocalMode ? "今すぐローカル反映" : "今すぐ同期";
    resultTimer = window.setTimeout(() => { syncResult.textContent = ""; }, 2400);
  }
};
btnOptions.onclick = () => chrome.runtime.openOptionsPage();

void refresh();
