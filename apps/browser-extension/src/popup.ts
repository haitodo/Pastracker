const brandDot = document.getElementById("brand-dot")!;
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
  return `停止中 (残${mins}分)`;
}

async function refresh() {
  const st = await chrome.runtime.sendMessage({ type: "GET_POPUP_STATE" });
  isLocalMode = st.connectionMode === "local_only";

  if (st.paused) {
    statusBadge.textContent = formatRemaining(st.pauseUntil);
    statusBadge.style.color = "var(--warn)";
    brandDot.style.background = "var(--warn)";
  } else if (isLocalMode && !st.nativeConnected) {
    statusBadge.textContent = "Windows 再接続待ち";
    statusBadge.style.color = "var(--warn)";
    brandDot.style.background = "var(--warn)";
  } else if (st.lastError) {
    statusBadge.textContent = "同期エラー";
    statusBadge.style.color = "var(--err)";
    brandDot.style.background = "var(--err)";
  } else if (st.nativeConnected) {
    statusBadge.textContent = "Windows 連携中";
    statusBadge.style.color = "var(--ok)";
    brandDot.style.background = "var(--ok)";
  } else if (!st.hasConfig) {
    statusBadge.textContent = "クラウド未設定";
    statusBadge.style.color = "var(--warn)";
    brandDot.style.background = "var(--warn)";
  } else {
    statusBadge.textContent = "記録中 (E2EE)";
    statusBadge.style.color = "var(--ok)";
    brandDot.style.background = "var(--ok)";
  }

  syncMeta.textContent = `未送信: ${st.pendingCount}件${!isLocalMode && st.lastError ? ` · ${st.lastError}` : ""}`;
  lastSyncEl.textContent = `${isLocalMode ? "ローカル反映" : "同期"}: ${formatTimeShort(st.lastSyncAt)}`;
  btnSync.textContent = isLocalMode ? "今すぐローカル反映" : "今すぐ同期";

  if (st.domain) {
    curDomainEl.textContent = st.domain;
    if (st.isExcluded) {
      domainNoteEl.textContent = "パスワード管理ドメインのため自動的に記録対象外になります。";
    } else if (isLocalMode) {
      domainNoteEl.textContent = "この PC に記録します。クラウド同期は Windows 版の設定に従います。";
    } else {
      domainNoteEl.textContent = "URL 内のトークンを自動除去し、E2EE 暗号化して保護されます。";
    }
  } else {
    curDomainEl.textContent = "内部ページ（記録対象外）";
    domainNoteEl.textContent = "ブラウザ内部ページやシークレットタブは記録されません。";
  }

  const hint = document.getElementById("connection-hint")!;
  hint.hidden = !isLocalMode || st.nativeConnected;
  hint.textContent = "Windows 版の設定でブラウザ連携を有効にしてください。保留した履歴は接続時に自動で反映します。";
  pauseButtons.style.display = st.paused ? "none" : "grid";
  btnResume.style.display = st.paused ? "block" : "none";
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
  btnSync.disabled = true;
  btnSync.textContent = "同期中...";
  const res = await chrome.runtime.sendMessage({ type: "SYNC_NOW" });
  btnSync.disabled = false;
  await refresh();
  btnSync.textContent = res.error
    ? isLocalMode ? "未接続・自動で再試行します" : `失敗: ${res.error}`
    : res.via === "local"
      ? `Windows DB へ ${res.synced}件反映`
      : `${res.synced}件を E2EE 同期完了`;
  setTimeout(() => {
    btnSync.textContent = isLocalMode ? "今すぐローカル反映" : "今すぐ同期";
  }, 2400);
};
btnOptions.onclick = () => chrome.runtime.openOptionsPage();

void refresh();
