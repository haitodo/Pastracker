import {
  DEFAULT_PRIVACY_RULES,
  E2eeKeyring,
  type EncryptedIngestRecord,
  PrivacyEngine,
} from "@pastracker/privacy-engine";
import { connectionMode, hasCloudConfig, type ConnectionMode } from "./connection";
import {
  idbAddPausedInterval,
  idbAssignBatch,
  idbFinalizeBatch,
  idbGetKv,
  idbListPending,
  idbLoadHistoryState,
  idbPendingCount,
  idbPutPending,
  idbQuarantineCount,
  idbSetKv,
  type ActiveWebSession,
  type PendingLogRow,
} from "./idb";

const NATIVE_HOST_NAME = "dev.pastracker.nmhost";
const ALARM_CHECKPOINT = "session_checkpoint";
const ALARM_SYNC = "sync_batch";
const ALARM_LOCAL_RETRY = "retry_windows";
const ALARM_RESUME = "pause_auto_resume";
const SAFE_LAG_MS = 5_000;
const VISIT_GAP_MS = 60_000;
const MAX_INTERVAL_MS = 86_400_000;
const MAX_BATCH_BYTES = 240 * 1024;
const LOCAL_FLUSH_DEBOUNCE_MS = 2_500;

interface ExtensionSettings {
  source_id: string;
  connection_mode: ConnectionMode;
  native_connected: boolean;
  native_host_version: string | null;
  last_local_sync_at: number | null;
  ingest_endpoint: string;
  ingest_token: string;
  e2ee_master_key: string;
  synced_history_policy: "exclude" | "record_tagged";
  initial_backfill_hours: number; // 0 | 24 (default) | 168
  day_cutoff_hour: number;
  pause_started_at: number | null;
  pause_until: number | null;
  last_sync_at: number | null;
  last_error: string | null;
}

interface NativeHostPauseState {
  is_paused: boolean;
  pause_started_at: number | null;
  pause_until: number | null;
}

interface NativeHostResponse {
  ok: boolean;
  protocol_version?: number;
  host_version?: string;
  day_cutoff_hour?: number;
  windows_source_id?: string | null;
  accepted_count?: number;
  persisted_count?: number;
  rejected?: Array<{ record_id: string; code: string; message: string }>;
  pause_state?: NativeHostPauseState | null;
  error?: string | null;
}

const privacyEngine = new PrivacyEngine(DEFAULT_PRIVACY_RULES);

let transitionQueue: Promise<void> = Promise.resolve();
function enqueueTransition(task: () => Promise<void>, onError: (err: unknown) => void = () => {}) {
  transitionQueue = transitionQueue.then(task).catch(onError);
}

let syncInFlight = false;
let localFlushTimer: ReturnType<typeof setTimeout> | null = null;
let nextLegacyProbeAt = 0;

function sendNativeHostMessage(
  payload: Record<string, unknown>,
): Promise<{ resp: NativeHostResponse | null; error: string | null }> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, payload, (response) => {
        const lastErr = chrome.runtime.lastError;
        if (lastErr) {
          resolve({ resp: null, error: lastErr.message ?? "Native host unavailable" });
          return;
        }
        resolve({ resp: (response as NativeHostResponse | undefined) ?? null, error: null });
      });
    } catch (e) {
      resolve({ resp: null, error: e instanceof Error ? e.message : String(e) });
    }
  });
}

async function deterministicId(sourceId: string, name: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${sourceId}:${name}`);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(hash.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function deterministicSessionId(
  sourceId: string,
  kind: string,
  entityKey: string,
  startAt: number,
): Promise<string> {
  return deterministicId(sourceId, `session:${kind}:${entityKey}:${startAt}`);
}

export function normalizeCloudBaseUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed.startsWith("https://") && !trimmed.startsWith("http://")) {
    return null;
  }
  return trimmed
    .replace(/\/v[12]\/ingest$/i, "")
    .replace(/\/v[12]\/sync\/pull$/i, "")
    .replace(/\/v[12]$/i, "")
    .replace(/\/+$/, "");
}

async function loadSettings(): Promise<ExtensionSettings> {
  const stored = await chrome.storage.local.get("pastracker_settings");
  const cur = stored.pastracker_settings as Partial<ExtensionSettings> | undefined;
  let sourceId = cur?.source_id;
  if (!sourceId) {
    sourceId = (await idbGetKv<string>("source_id")) ?? crypto.randomUUID();
    await idbSetKv("source_id", sourceId);
  }
  const mode = connectionMode(cur);
  const merged: ExtensionSettings = {
    source_id: sourceId,
    connection_mode: mode,
    native_connected: cur?.native_connected ?? false,
    native_host_version: cur?.native_host_version ?? null,
    last_local_sync_at: cur?.last_local_sync_at ?? null,
    ingest_endpoint: cur?.ingest_endpoint ?? "",
    ingest_token: cur?.ingest_token ?? "",
    e2ee_master_key: cur?.e2ee_master_key ?? "",
    synced_history_policy: cur?.synced_history_policy ?? "exclude",
    initial_backfill_hours: cur?.initial_backfill_hours ?? 24,
    day_cutoff_hour: cur?.day_cutoff_hour ?? 4,
    pause_started_at: cur?.pause_started_at ?? null,
    pause_until: cur?.pause_until ?? null,
    last_sync_at: cur?.last_sync_at ?? null,
    last_error: cur?.last_error ?? null,
  };
  if (!cur?.source_id || cur.connection_mode !== mode) {
    await chrome.storage.local.set({ pastracker_settings: merged });
  }
  return merged;
}

async function saveSettings(next: ExtensionSettings): Promise<void> {
  await chrome.storage.local.set({ pastracker_settings: next });
  await idbSetKv("source_id", next.source_id);
}

async function updateBadge(settings: ExtensionSettings): Promise<void> {
  if (settings.pause_started_at !== null) {
    await chrome.action.setBadgeText({ text: "PAUS" });
    await chrome.action.setBadgeBackgroundColor({ color: "#D97706" });
  } else if (settings.last_error) {
    await chrome.action.setBadgeText({ text: "ERR" });
    await chrome.action.setBadgeBackgroundColor({ color: "#DC2626" });
  } else {
    await chrome.action.setBadgeText({ text: "" });
  }
}

async function applyNativeHostState(
  settings: ExtensionSettings,
  resp: NativeHostResponse,
  nowMs: number,
): Promise<void> {
  // Once Windows has acknowledged this source it excludes it from cloud
  // downloads. Never divert a later batch from this source to the cloud.
  settings.connection_mode = "local_only";
  settings.native_connected = true;
  nextLegacyProbeAt = 0;
  settings.last_error = null;
  if (resp.host_version) {
    settings.native_host_version = resp.host_version;
  }
  if (resp.day_cutoff_hour !== undefined) settings.day_cutoff_hour = resp.day_cutoff_hour;
  if (resp.pause_state) {
    const hp = resp.pause_state;
    if (hp.is_paused) {
      const pStart = hp.pause_started_at ?? nowMs;
      const active = await idbGetKv<ActiveWebSession>("active_web_session");
      if (active) {
        await idbSetKv("active_web_session", null);
        await chrome.alarms.clear(ALARM_CHECKPOINT);
        await persistWebSessionRows(active, settings.source_id, Math.min(nowMs, pStart), 0);
      }
      settings.pause_started_at = pStart;
      settings.pause_until = hp.pause_until ?? null;
      if (settings.pause_until) {
        chrome.alarms.create(ALARM_RESUME, { when: settings.pause_until });
      } else {
        await chrome.alarms.clear(ALARM_RESUME);
      }
    } else if (settings.pause_started_at !== null) {
      const prevStart = settings.pause_started_at;
      await chrome.alarms.clear(ALARM_RESUME);
      if (nowMs > prevStart) {
        await idbAddPausedInterval({ start_at: prevStart, end_at: nowMs });
      }
      settings.pause_started_at = null;
      settings.pause_until = null;
    }
  }
}

async function markHostUnavailable(settings: ExtensionSettings, reason: string | null): Promise<void> {
  const wasConnected = settings.native_connected;
  settings.native_connected = false;
  if (settings.connection_mode === "local_only") {
    settings.last_error = reason ?? "Windows に接続できません";
    // A named alarm survives MV3 worker suspension. Repeated tab changes or
    // opening the popup must not keep postponing a scheduled retry.
    if (!(await chrome.alarms.get(ALARM_LOCAL_RETRY))) {
      await chrome.alarms.create(ALARM_LOCAL_RETRY, { delayInMinutes: wasConnected ? 1 : 5 });
    }
  } else {
    // Older standalone profiles do not need periodic Windows wakeups.
    nextLegacyProbeAt = Date.now() + 5 * 60_000;
  }
  await saveSettings(settings);
  await updateBadge(settings);
}

function scheduleDebouncedLocalFlush(): void {
  if (localFlushTimer !== null) {
    clearTimeout(localFlushTimer);
  }
  localFlushTimer = setTimeout(() => {
    localFlushTimer = null;
    enqueueTransition(async () => {
      await syncPendingToLocalHost(false);
    });
  }, LOCAL_FLUSH_DEBOUNCE_MS);
}

async function completePauseInterval(
  settings: ExtensionSettings,
  startAt: number,
  endAt: number,
): Promise<void> {
  await chrome.alarms.clear(ALARM_RESUME);
  if (endAt > startAt) {
    await idbAddPausedInterval({ start_at: startAt, end_at: endAt });
    const rows: PendingLogRow[] = [];
    let cur = startAt;
    let cont = 0;
    while (cur < endAt) {
      const chunkEnd = Math.min(cur + MAX_INTERVAL_MS, endAt);
      const recId = await deterministicSessionId(
        settings.source_id,
        "collection_gap",
        "all:user_paused",
        cur,
      );
      rows.push({
        record_id: recId,
        kind: "collection_gap",
        timestamp_ms: cur,
        assigned_batch_id: null,
        payload: {
          record_id: recId,
          kind: "collection_gap",
          stream_kind: "all",
          reason: "user_paused",
          start_at: cur,
          end_at: chunkEnd,
          quality: 0,
          is_continued: cont,
        },
      });
      cur = chunkEnd;
      cont = 1;
    }
    await idbPutPending(rows);
  }
  settings.pause_started_at = null;
  settings.pause_until = null;
  await saveSettings(settings);
  await updateBadge(settings);
}

async function checkAndAutoResume(nowMs: number): Promise<ExtensionSettings> {
  const settings = await loadSettings();
  if (
    settings.pause_started_at !== null &&
    settings.pause_until !== null &&
    nowMs >= settings.pause_until
  ) {
    const startAt = settings.pause_started_at;
    const endAt = Math.min(nowMs, settings.pause_until);
    await completePauseInterval(settings, startAt, endAt);
  }
  return settings;
}

function detectBrowserFamily(): string | null {
  const nav = globalThis.navigator as (Navigator & { brave?: unknown }) | undefined;
  if (!nav) return null;
  if (nav.brave) return "brave";
  const ua = nav.userAgent ?? "";
  if (ua.includes("Edg/") || ua.includes("EdgA/") || ua.includes("EdgiOS/")) return "edge";
  if (ua.includes("OPR/") || ua.includes("Opera")) return "opera";
  if (ua.includes("Vivaldi/")) return "vivaldi";
  if (ua.includes("Firefox/")) return "firefox";
  if (ua.includes("Chrome/")) return "chrome";
  return null;
}

async function persistWebSessionRows(
  active: ActiveWebSession,
  sourceId: string,
  endAt: number,
  quality: number,
): Promise<void> {
  if (endAt - active.startAt < 500) return;
  const browserFamily = detectBrowserFamily();
  const rows: PendingLogRow[] = [];
  let cur = active.startAt;
  let cont = active.isContinued;
  while (cur < endAt) {
    const chunkEnd = Math.min(cur + MAX_INTERVAL_MS, endAt);
    const recId = await deterministicSessionId(sourceId, "web_session", active.url, cur);
    const payload: Record<string, unknown> = {
      record_id: recId,
      kind: "web_session",
      url: active.url,
      domain: active.domain,
      title: active.title,
      start_at: cur,
      end_at: chunkEnd,
      quality,
      is_continued: cont,
    };
    if (browserFamily) {
      payload.browser_family = browserFamily;
    }
    rows.push({
      record_id: recId,
      kind: "web_session",
      timestamp_ms: cur,
      assigned_batch_id: null,
      payload,
    });
    cur = chunkEnd;
    cont = 1;
  }
  await idbPutPending(rows);
}

async function closeActiveSession(endAt: number, quality = 0): Promise<void> {
  const active = await idbGetKv<ActiveWebSession>("active_web_session");
  if (!active) return;
  await idbSetKv("active_web_session", null);
  await chrome.alarms.clear(ALARM_CHECKPOINT);

  const settings = await loadSettings();
  await persistWebSessionRows(active, settings.source_id, endAt, quality);
  scheduleDebouncedLocalFlush();
}

async function checkpointActiveSession(nowMs: number): Promise<void> {
  const active = await idbGetKv<ActiveWebSession>("active_web_session");
  if (!active || nowMs - active.startAt < 500) return;
  const settings = await loadSettings();

  if (nowMs - active.startAt >= MAX_INTERVAL_MS - 300_000) {
    await persistWebSessionRows(active, settings.source_id, nowMs, 0);
    const rolled: ActiveWebSession = {
      ...active,
      startAt: nowMs,
      lastPersistedAt: nowMs,
      isContinued: 1,
    };
    await idbSetKv("active_web_session", rolled);
    scheduleDebouncedLocalFlush();
    return;
  }

  await persistWebSessionRows(active, settings.source_id, nowMs, 0);
  active.lastPersistedAt = nowMs;
  await idbSetKv("active_web_session", active);
  scheduleDebouncedLocalFlush();
}

async function startSessionFromTab(
  tab: chrome.tabs.Tab | undefined,
  nowMs: number,
): Promise<void> {
  const settings = await checkAndAutoResume(nowMs);
  if (settings.pause_started_at !== null) {
    await closeActiveSession(nowMs, 0);
    return;
  }
  if (!tab || tab.incognito || !tab.url || tab.id === undefined) {
    await closeActiveSession(nowMs, 0);
    return;
  }

  const prev = await idbGetKv<ActiveWebSession>("active_web_session");
  const titleLooksStale =
    tab.status === "loading" ||
    (prev !== null && prev.url !== tab.url && tab.title === prev.title);
  const san = privacyEngine.sanitizeWeb(tab.url, titleLooksStale ? null : (tab.title ?? null));

  if (san.dropped || !san.url || !san.domain) {
    await closeActiveSession(nowMs, 0);
    return;
  }

  if (prev && prev.url === san.url && prev.tabId === tab.id) {
    if (prev.titlePending && san.title) {
      prev.title = san.title;
      prev.titlePending = false;
      await idbSetKv("active_web_session", prev);
      scheduleDebouncedLocalFlush();
    }
    return;
  }

  const hadPrev = prev !== null;
  if (hadPrev) {
    await idbSetKv("active_web_session", null);
    await persistWebSessionRows(prev, settings.source_id, nowMs, 0);
  }
  const next: ActiveWebSession = {
    tabId: tab.id,
    windowId: tab.windowId,
    url: san.url,
    domain: san.domain,
    title: san.title,
    titlePending: titleLooksStale || san.title === null,
    startAt: nowMs,
    lastPersistedAt: nowMs,
    isContinued: 0,
  };
  await idbSetKv("active_web_session", next);
  chrome.alarms.create(ALARM_CHECKPOINT, { periodInMinutes: 5 });
  scheduleDebouncedLocalFlush();
}

interface HistoryVisit {
  url: string;
  domain: string;
  title: string | null;
  visited_at: number;
  origin_kind: number;
  origin_visit_id: string;
}

// Keep only a source-scoped digest past ACK, never a second copy of the last URL.
function visitFingerprint(sourceId: string, visit: HistoryVisit): Promise<string> {
  return deterministicId(sourceId, `visit_tail:${visit.origin_kind}:${visit.url}`);
}

async function harvestHistoryDiff(): Promise<number> {
  const nowMs = Date.now();
  const settings = await checkAndAutoResume(nowMs);
  const upperMs = nowMs - SAFE_LAG_MS;

  const { cursorMs: storedCursor, tail, pausedIntervals: pauses } = await idbLoadHistoryState();
  const cursorMs = storedCursor ?? nowMs - settings.initial_backfill_hours * 3_600_000;
  if (storedCursor === null) {
    await idbSetKv("history_cursor_ms", cursorMs);
  }
  if (upperMs <= cursorMs) return 0;

  const pausedIntervals = pauses.filter((p) => p.end_at >= cursorMs - VISIT_GAP_MS);
  if (settings.pause_started_at !== null) {
    pausedIntervals.push({ start_at: settings.pause_started_at, end_at: nowMs });
  }

  const seenUrls = new Map<string, chrome.history.HistoryItem>();
  let pageEndMs = upperMs;

  while (pageEndMs > cursorMs) {
    const batch = await chrome.history.search({
      text: "",
      startTime: cursorMs,
      endTime: pageEndMs,
      maxResults: 500,
    });
    if (batch.length === 0) break;

    let minLastVisit = pageEndMs;
    for (const item of batch) {
      if (item.url && !seenUrls.has(item.url)) {
        seenUrls.set(item.url, item);
      }
      if (typeof item.lastVisitTime === "number" && item.lastVisitTime < minLastVisit) {
        minLastVisit = item.lastVisitTime;
      }
    }

    if (batch.length < 500 || minLastVisit <= cursorMs || minLastVisit >= pageEndMs) {
      break;
    }
    // Overlap the last millisecond where possible, but always make progress.
    pageEndMs = minLastVisit + 1 < pageEndMs ? minLastVisit + 1 : minLastVisit;
  }

  const candidates: HistoryVisit[] = [];
  for (const [rawUrl, item] of seenUrls.entries()) {
    const san = privacyEngine.sanitizeWeb(rawUrl, item.title ?? null);
    if (san.dropped || !san.url || !san.domain) continue;

    const visits = await chrome.history.getVisits({ url: rawUrl });
    for (const v of visits) {
      // Use the same half-open range as history.search, before rounding fractional ms.
      if (v.visitTime === undefined || v.visitTime < cursorMs || v.visitTime >= upperMs) continue;
      const vt = Math.round(v.visitTime);

      if (pausedIntervals.some((p) => vt >= p.start_at && vt <= p.end_at)) {
        continue;
      }

      const isLocal = (v as chrome.history.VisitItem & { isLocal?: boolean }).isLocal;
      let originKind = 0;
      if (isLocal === false) {
        if (settings.synced_history_policy === "exclude") continue;
        originKind = 1;
      } else if (isLocal === undefined) {
        originKind = 2;
      }

      candidates.push({
        url: san.url,
        domain: san.domain,
        title: san.title,
        visited_at: vt,
        origin_kind: originKind,
        origin_visit_id: String(v.visitId),
      });
    }
  }

  // getVisits groups by raw URL. Restore navigation order before collapsing reloads
  // so A → B → A survives, including when tracking parameters were stripped.
  candidates.sort((a, b) =>
    a.visited_at - b.visited_at || Number(a.origin_visit_id) - Number(b.origin_visit_id));
  const uninterrupted = (from: number, to: number) => {
    if (from > to || to - from > VISIT_GAP_MS) return false;
    const boundary = new Date(to);
    boundary.setHours(settings.day_cutoff_hour, 0, 0, 0);
    return !(from < boundary.getTime() && boundary.getTime() <= to) &&
      !pausedIntervals.some((p) => p.start_at <= to && p.end_at >= from);
  };
  let previous: HistoryVisit | undefined;
  let fingerprint: string | undefined;
  const rows: PendingLogRow[] = [];
  for (const visit of candidates) {
    let repeat = false;
    if (previous) {
      repeat = previous.url === visit.url && previous.origin_kind === visit.origin_kind &&
        uninterrupted(previous.visited_at, visit.visited_at);
      if (!repeat) fingerprint = undefined;
    } else if (tail && uninterrupted(tail.at, visit.visited_at)) {
      fingerprint = await visitFingerprint(settings.source_id, visit);
      repeat = tail.fingerprint === fingerprint;
    }
    previous = visit;
    if (repeat) {
      if (rows.length && visit.title) rows[rows.length - 1].payload.title ??= visit.title;
      continue;
    }

    const recId = await deterministicId(
      settings.source_id, `web_visit:${visit.origin_visit_id}:${visit.visited_at}`,
    );
    rows.push({
      record_id: recId,
      kind: "web_visit",
      timestamp_ms: visit.visited_at,
      assigned_batch_id: null,
      payload: { record_id: recId, kind: "web_visit", ...visit },
    });
  }

  // Advance the cursor and the last *observed* visit even for an all-reload batch.
  // The queue and both values must survive MV3 suspension as one atomic commit.
  const checkpoint: Record<string, unknown> = { history_cursor_ms: upperMs };
  if (previous && upperMs - previous.visited_at <= VISIT_GAP_MS) {
    checkpoint.history_visit_tail = {
      at: previous.visited_at,
      fingerprint: fingerprint ?? await visitFingerprint(settings.source_id, previous),
    };
  } else if (tail && upperMs - tail.at > VISIT_GAP_MS) {
    checkpoint.history_visit_tail = null;
  }
  await idbPutPending(rows, checkpoint);
  return rows.length;
}

async function syncPendingToLocalHost(
  forceProbe: boolean,
): Promise<{ localAvailable: boolean; synced: number; error: string | null }> {
  if (syncInFlight) {
    return { localAvailable: false, synced: 0, error: null };
  }
  const initialSettings = await loadSettings();
  if (initialSettings.connection_mode === "cloud_only") {
    return { localAvailable: false, synced: 0, error: null };
  }
  if (
    !forceProbe &&
    !initialSettings.native_connected &&
    (initialSettings.connection_mode === "auto"
      ? Date.now() < nextLegacyProbeAt
      : await chrome.alarms.get(ALARM_LOCAL_RETRY))
  ) {
    return { localAvailable: false, synced: 0, error: null };
  }

  syncInFlight = true;
  try {
    await harvestHistoryDiff();
    const nowMs = Date.now();
    const settings = await checkAndAutoResume(nowMs);
    const browserFamily = detectBrowserFamily() ?? "edge";
    const active = await idbGetKv<ActiveWebSession>("active_web_session");
    const activePayload =
      active && settings.pause_started_at === null
        ? {
            url: active.url,
            domain: active.domain,
            title: active.title,
            start_at: active.startAt,
            is_continued: active.isContinued,
          }
        : null;

    let totalSynced = 0;
    let sentAtLeastOnce = false;

    for (let page = 0; page < 10; page++) {
      const pending = await idbListPending(500);
      if (pending.length === 0 && sentAtLeastOnce) {
        break;
      }

      const batchRows: PendingLogRow[] = [];
      let approxBytes = 512;
      for (const r of pending) {
        const itemLen = JSON.stringify(r.payload).length;
        if (batchRows.length > 0 && approxBytes + itemLen > MAX_BATCH_BYTES) break;
        approxBytes += itemLen + 2;
        batchRows.push(r);
      }

      const stepNow = Date.now();
      const { resp, error } = await sendNativeHostMessage({
        protocol_version: 1,
        type: "sync_local",
        source_id: settings.source_id,
        browser_family: browserFamily,
        now_ms: stepNow,
        through_at: stepNow,
        records: batchRows.map((r) => r.payload),
        active_web_session: activePayload,
      });

      if (!resp || !resp.ok) {
        await markHostUnavailable(settings, resp?.error ?? error);
        return {
          localAvailable: false,
          synced: totalSynced,
          error: settings.connection_mode === "local_only" ? settings.last_error : null,
        };
      }

      sentAtLeastOnce = true;
      if (settings.connection_mode === "auto") {
        settings.connection_mode = "local_only";
        await saveSettings(settings);
      }
      if (batchRows.length) await idbFinalizeBatch(batchRows, resp.rejected ?? []);
      await applyNativeHostState(settings, resp, stepNow);
      totalSynced += resp.accepted_count ?? batchRows.length;

      if (batchRows.length === 0) {
        break;
      }
    }

    settings.last_local_sync_at = Date.now();
    settings.last_sync_at = settings.last_local_sync_at;
    settings.last_error = null;
    await saveSettings(settings);
    await updateBadge(settings);
    await chrome.alarms.clear(ALARM_LOCAL_RETRY);
    if (await idbPendingCount()) scheduleDebouncedLocalFlush();
    return { localAvailable: true, synced: totalSynced, error: null };
  } finally {
    syncInFlight = false;
  }
}

function encryptPendingPayload(
  keyring: E2eeKeyring,
  payload: Record<string, unknown>,
  defaultBrowserFamily: string | null,
  seenWebIndex: Set<string>,
  seenUrlTags: Set<string>,
): EncryptedIngestRecord {
  const kind = String(payload.kind);
  if (kind === "web_session") {
    const url = String(payload.url ?? "");
    const domain = String(payload.domain ?? "");
    const title = typeof payload.title === "string" ? payload.title : null;
    const dedupKey = `${url}|${title ?? ""}`;
    const includeIdx = !seenWebIndex.has(dedupKey);
    seenWebIndex.add(dedupKey);
    const enc = keyring.encryptWebSessionRecord(
      {
        record_id: String(payload.record_id),
        browser_family:
          typeof payload.browser_family === "string"
            ? payload.browser_family
            : defaultBrowserFamily,
        url,
        domain,
        title,
        start_at: Number(payload.start_at),
        end_at: Number(payload.end_at),
        quality: Number(payload.quality ?? 0),
        is_continued: Number(payload.is_continued ?? 0),
      },
      includeIdx,
    );
    if (enc.url_tag) {
      if (seenUrlTags.has(enc.url_tag)) {
        delete enc.enc_url;
      } else {
        seenUrlTags.add(enc.url_tag);
      }
    }
    return enc;
  }
  if (kind === "web_visit") {
    const url = String(payload.url ?? "");
    const domain = String(payload.domain ?? "");
    const title = typeof payload.title === "string" ? payload.title : null;
    const dedupKey = `${url}|${title ?? ""}`;
    const includeIdx = !seenWebIndex.has(dedupKey);
    seenWebIndex.add(dedupKey);
    const enc = keyring.encryptWebVisitRecord(
      {
        record_id: String(payload.record_id),
        url,
        domain,
        title,
        visited_at: Number(payload.visited_at),
        origin_kind: Number(payload.origin_kind ?? 0),
        origin_visit_id:
          typeof payload.origin_visit_id === "string" ? payload.origin_visit_id : null,
      },
      includeIdx,
    );
    if (enc.url_tag) {
      if (seenUrlTags.has(enc.url_tag)) {
        delete enc.enc_url;
      } else {
        seenUrlTags.add(enc.url_tag);
      }
    }
    return enc;
  }
  return {
    record_id: String(payload.record_id),
    kind: "collection_gap",
    stream_kind: String(payload.stream_kind ?? "all"),
    reason: String(payload.reason ?? "user_paused"),
    start_at: Number(payload.start_at),
    end_at: Number(payload.end_at),
    quality: Number(payload.quality ?? 0),
    is_continued: Number(payload.is_continued ?? 0),
  };
}

async function syncPendingToCloud(): Promise<{ synced: number; error: string | null }> {
  if (syncInFlight) {
    return { synced: 0, error: null };
  }
  syncInFlight = true;
  try {
    await harvestHistoryDiff();
    const nowMs = Date.now();
    const settings = await checkAndAutoResume(nowMs);
    if (settings.connection_mode === "local_only") {
      return { synced: 0, error: "Windows の再接続を待っています" };
    }
    const baseUrl = normalizeCloudBaseUrl(settings.ingest_endpoint);
    if (!baseUrl || !settings.ingest_token.trim() || !settings.e2ee_master_key.trim()) {
      return {
        synced: 0,
        error: "クラウド同期先 URL・トークン・E2EE マスターキーのいずれかが未設定です",
      };
    }

    let keyring: E2eeKeyring;
    try {
      keyring = E2eeKeyring.fromSecret(settings.e2ee_master_key);
    } catch (e) {
      settings.last_error = e instanceof Error ? e.message : "E2EE マスターキーが不正です";
      await saveSettings(settings);
      await updateBadge(settings);
      return { synced: 0, error: settings.last_error };
    }

    await checkpointActiveSession(nowMs);

    const totalPending = await idbPendingCount();
    if (totalPending === 0) {
      return { synced: 0, error: null };
    }

    const syncMode = totalPending > 500 ? "backfill" : "normal";
    const maxPerBatch = syncMode === "backfill" ? 250 : 500;
    const ingestUrl = `${baseUrl}/v1/ingest`;
    const browserFamily = detectBrowserFamily();
    const browserTag = browserFamily ? keyring.browserTagHex(browserFamily) : undefined;
    let totalSynced = 0;

    for (let page = 0; page < 10; page++) {
      const pending = await idbListPending(maxPerBatch);
      if (pending.length === 0) break;

      const seenWebIndex = new Set<string>();
      const seenUrlTags = new Set<string>();
      const existingBid = pending.find((r) => r.assigned_batch_id)?.assigned_batch_id;
      const batchId = existingBid ?? crypto.randomUUID();
      let encRecords: EncryptedIngestRecord[] = [];

      if (existingBid) {
        const batchRows = pending.filter((r) => r.assigned_batch_id === batchId);
        encRecords = batchRows.map((r) =>
          encryptPendingPayload(keyring, r.payload, browserFamily, seenWebIndex, seenUrlTags),
        );
      } else {
        const assignedIds: string[] = [];
        let approxBytes = 512;
        for (const r of pending) {
          const enc = encryptPendingPayload(
            keyring,
            r.payload,
            browserFamily,
            seenWebIndex,
            seenUrlTags,
          );
          const itemLen = JSON.stringify(enc).length;
          if (encRecords.length > 0 && approxBytes + itemLen > MAX_BATCH_BYTES) {
            break;
          }
          approxBytes += itemLen + 2;
          encRecords.push(enc);
          assignedIds.push(r.record_id);
        }
        await idbAssignBatch(batchId, assignedIds);
      }

      const stepNow = Date.now();
      const resp = await fetch(ingestUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${settings.ingest_token.trim()}`,
        },
        body: JSON.stringify({
          schema_version: 3,
          sync_mode: syncMode,
          batch_id: batchId,
          source_id: settings.source_id,
          browser_tag: browserTag,
          records: encRecords,
          coverage:
            page === 0
              ? [
                  {
                    stream_kind: "web_session",
                    through_at: stepNow,
                    status: settings.pause_started_at ? "paused" : "ok",
                  },
                  {
                    stream_kind: "web_visit",
                    through_at: stepNow - SAFE_LAG_MS,
                    status: settings.pause_started_at ? "paused" : "ok",
                  },
                ]
              : [],
        }),
      });

      if (!resp.ok) {
        settings.last_error = `HTTP ${resp.status}`;
        await saveSettings(settings);
        await updateBadge(settings);
        return { synced: totalSynced, error: settings.last_error };
      }

      const ack = (await resp.json()) as {
        batch_id: string;
        status: string;
        accepted_count: number;
        rejected: Array<{ record_id: string; code: string; message: string }>;
      };
      if (
        ack.batch_id !== batchId ||
        (ack.status !== "committed" && ack.status !== "already_committed")
      ) {
        return { synced: totalSynced, error: "サーバーからの応答が不正です" };
      }

      await idbFinalizeBatch(batchId, ack.rejected ?? []);
      totalSynced += ack.accepted_count;

      if (syncMode === "backfill") {
        await new Promise((r) => setTimeout(r, 200));
      }
    }

    settings.last_sync_at = Date.now();
    settings.last_error = null;
    await saveSettings(settings);
    await updateBadge(settings);
    return { synced: totalSynced, error: null };
  } catch (err) {
    const settings = await loadSettings();
    settings.last_error = err instanceof Error ? err.message : String(err);
    await saveSettings(settings);
    await updateBadge(settings);
    return { synced: 0, error: settings.last_error };
  } finally {
    syncInFlight = false;
  }
}

async function syncNowUnified(
  forceLocalProbe: boolean,
): Promise<{ synced: number; via: "local" | "cloud" | "none"; error: string | null }> {
  const settings = await loadSettings();
  if (settings.connection_mode !== "cloud_only") {
    const localRes = await syncPendingToLocalHost(forceLocalProbe);
    if (localRes.localAvailable) {
      return { synced: localRes.synced, via: "local", error: null };
    }
    // An earlier page in this same attempt may already have been committed.
    if (settings.connection_mode === "local_only" || (await loadSettings()).connection_mode === "local_only") {
      return { synced: localRes.synced, via: "none", error: localRes.error };
    }
  }
  if (!hasCloudConfig(settings) && !forceLocalProbe) {
    return { synced: 0, via: "none", error: null };
  }
  const cloudRes = await syncPendingToCloud();
  return {
    synced: cloudRes.synced,
    via: cloudRes.error ? "none" : "cloud",
    error: cloudRes.error,
  };
}

// ---------- MV3 Event Listeners ----------

function initializeCollector() {
  chrome.alarms.create(ALARM_SYNC, { periodInMinutes: 360 });
  chrome.idle.setDetectionInterval(60);
  enqueueTransition(async () => {
    const settings = await loadSettings();
    if (settings.connection_mode === "cloud_only") {
      await chrome.alarms.clear(ALARM_LOCAL_RETRY);
      await harvestHistoryDiff();
    } else {
      await syncPendingToLocalHost(true);
    }
    const win = await chrome.windows.getLastFocused({ populate: true }).catch(() => null);
    if (win?.focused && !win.incognito) {
      await startSessionFromTab(win.tabs?.find((tab) => tab.active), Date.now());
    }
    await updateBadge(await loadSettings());
  });
}

chrome.runtime.onInstalled.addListener(initializeCollector);
chrome.runtime.onStartup.addListener(initializeCollector);

chrome.tabs.onActivated.addListener((info) => {
  enqueueTransition(async () => {
    const win = await chrome.windows.get(info.windowId).catch(() => null);
    if (!win || !win.focused || win.incognito) {
      await closeActiveSession(Date.now(), 0);
      return;
    }
    const tab = await chrome.tabs.get(info.tabId).catch(() => undefined);
    await startSessionFromTab(tab, Date.now());
  });
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (!changeInfo.url && !changeInfo.title) return;
  if (!tab.active) return;
  enqueueTransition(async () => {
    const win = await chrome.windows.get(tab.windowId).catch(() => null);
    if (!win || !win.focused || win.incognito) return;
    await startSessionFromTab(tab, Date.now());
  });
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  enqueueTransition(async () => {
    const nowMs = Date.now();
    if (windowId === chrome.windows.WINDOW_ID_NONE) {
      await closeActiveSession(nowMs, 0);
      return;
    }
    const win = await chrome.windows.get(windowId, { populate: true }).catch(() => null);
    if (!win || !win.focused || win.incognito) {
      await closeActiveSession(nowMs, 0);
      return;
    }
    const activeTab = win.tabs?.find((t) => t.active);
    await startSessionFromTab(activeTab, nowMs);
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueueTransition(async () => {
    const active = await idbGetKv<ActiveWebSession>("active_web_session");
    if (active && active.tabId === tabId) {
      await closeActiveSession(Date.now(), 0);
    }
  });
});

chrome.idle.onStateChanged.addListener((newState) => {
  enqueueTransition(async () => {
    const nowMs = Date.now();
    if (newState === "locked") {
      await closeActiveSession(nowMs, 0);
    } else if (newState === "idle") {
      const win = await chrome.windows.getLastFocused().catch(() => null);
      if (!win || !win.focused) {
        await closeActiveSession(nowMs, 1);
      }
    } else if (newState === "active") {
      const win = await chrome.windows.getLastFocused({ populate: true }).catch(() => null);
      if (win && win.focused && !win.incognito) {
        const activeTab = win.tabs?.find((t) => t.active);
        await startSessionFromTab(activeTab, nowMs);
      }
    }
  });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_CHECKPOINT) {
    enqueueTransition(async () => {
      const active = await idbGetKv<ActiveWebSession>("active_web_session");
      if (!active) {
        await chrome.alarms.clear(ALARM_CHECKPOINT);
        return;
      }
      const win = await chrome.windows.get(active.windowId).catch(() => null);
      if (!win || !win.focused) {
        await closeActiveSession(Date.now(), 1);
        return;
      }
      await checkpointActiveSession(Date.now());
    });
  } else if (alarm.name === ALARM_LOCAL_RETRY) {
    enqueueTransition(async () => {
      await syncPendingToLocalHost(true);
    });
  } else if (alarm.name === ALARM_SYNC) {
    enqueueTransition(async () => {
      await syncNowUnified(false);
    });
  } else if (alarm.name === ALARM_RESUME) {
    enqueueTransition(async () => {
      await checkAndAutoResume(Date.now());
    });
  }
});

function extractRawHostname(urlStr: string): string | null {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.hostname.toLowerCase();
  } catch {
    return null;
  }
}

async function probeHost(settings: ExtensionSettings) {
  if (settings.connection_mode === "cloud_only") {
    return { ok: false, message: "Windows 連携を選んで設定を保存してください。" };
  }
  const nowMs = Date.now();
  const { resp, error } = await sendNativeHostMessage({
    protocol_version: 1,
    type: "ping",
    source_id: settings.source_id,
    browser_family: detectBrowserFamily() ?? "edge",
    now_ms: nowMs,
  });
  if (!resp?.ok) {
    await markHostUnavailable(settings, resp?.error ?? error);
    return {
      ok: false,
      message: "未接続です。Windows 版の設定でブラウザ連携を有効にしてください。",
    };
  }
  const reconnecting = !settings.native_connected;
  await applyNativeHostState(settings, resp, nowMs);
  await saveSettings(settings);
  await updateBadge(settings);
  if (reconnecting) scheduleDebouncedLocalFlush();
  return { ok: true, message: "Windows ローカル連携 OK" };
}

// Serialize UI operations with tab events so a stale snapshot cannot undo a
// first successful pairing or send the same queue through two transports.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  enqueueTransition(async () => {
    if (msg.type === "GET_POPUP_STATE") {
      const settings = await checkAndAutoResume(Date.now());
      if (settings.connection_mode !== "cloud_only") await probeHost(settings);
      const [pendingCount, quarantineCount] = await Promise.all([
        idbPendingCount(),
        idbQuarantineCount(),
      ]);
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      let domain: string | null = null;
      let isExcluded = false;
      if (tab?.url) {
        const rawHost = extractRawHostname(tab.url);
        if (rawHost) {
          domain = rawHost;
          isExcluded = privacyEngine.isDomainExcluded(rawHost);
        }
      }
      sendResponse({
        paused: settings.pause_started_at !== null,
        pauseUntil: settings.pause_until,
        pendingCount,
        quarantineCount,
        lastSyncAt: settings.connection_mode === "local_only" ? settings.last_local_sync_at : settings.last_sync_at,
        lastError: settings.last_error,
        nativeConnected: settings.native_connected && settings.connection_mode !== "cloud_only",
        connectionMode: settings.connection_mode,
        hasConfig: settings.connection_mode !== "local_only" && hasCloudConfig(settings),
        domain,
        isExcluded,
      });
    } else if (msg.type === "PAUSE") {
      const nowMs = Date.now();
      const settings = await loadSettings();
      await closeActiveSession(nowMs, 0);
      settings.pause_started_at = nowMs;
      settings.pause_until = msg.minutes ? nowMs + msg.minutes * 60_000 : null;
      if (settings.connection_mode !== "cloud_only") {
        const { resp } = await sendNativeHostMessage({
          protocol_version: 1,
          type: "set_pause",
          source_id: settings.source_id,
          now_ms: nowMs,
          duration_minutes: msg.minutes ?? null,
        });
        if (resp?.ok) {
          await applyNativeHostState(settings, resp, nowMs);
        }
      }
      await saveSettings(settings);
      await updateBadge(settings);
      if (settings.pause_until) {
        chrome.alarms.create(ALARM_RESUME, { when: settings.pause_until });
      }
      sendResponse({ ok: true });
    } else if (msg.type === "RESUME") {
      const nowMs = Date.now();
      const settings = await loadSettings();
      let handledByHost = false;
      if (settings.connection_mode !== "cloud_only") {
        const { resp } = await sendNativeHostMessage({
          protocol_version: 1,
          type: "resume",
          source_id: settings.source_id,
          now_ms: nowMs,
        });
        if (resp?.ok) {
          handledByHost = true;
          await applyNativeHostState(settings, resp, nowMs);
          await saveSettings(settings);
          await updateBadge(settings);
        }
      }
      if (!handledByHost && settings.pause_started_at !== null) {
        await completePauseInterval(settings, settings.pause_started_at, nowMs);
      }
      const win = await chrome.windows.getLastFocused({ populate: true }).catch(() => null);
      if (win && win.focused && !win.incognito) {
        const activeTab = win.tabs?.find((t) => t.active);
        await startSessionFromTab(activeTab, Date.now());
      }
      sendResponse({ ok: true });
    } else if (msg.type === "TEST_LOCAL_HOST") {
      sendResponse(await probeHost(await loadSettings()));
    } else if (msg.type === "SAVE_OPTIONS") {
      const current = await loadSettings();
      const fields = msg.fields;
      const mode = connectionMode({ ...current, connection_mode: fields.connection_mode ?? current.connection_mode });
      const next: ExtensionSettings = {
        ...current,
        connection_mode: mode,
        source_id: fields.source_id?.trim() || current.source_id,
        ingest_endpoint: fields.ingest_endpoint?.trim() ?? current.ingest_endpoint,
        ingest_token: fields.ingest_token?.trim() ?? current.ingest_token,
        e2ee_master_key: fields.e2ee_master_key?.trim() ?? current.e2ee_master_key,
        synced_history_policy: fields.synced_history_policy ?? current.synced_history_policy,
        initial_backfill_hours: fields.initial_backfill_hours ?? current.initial_backfill_hours,
      };
      if (mode !== current.connection_mode) {
        next.last_error = null;
        next.native_connected = false;
        next.last_sync_at = null;
      }
      await saveSettings(next);
      await updateBadge(next);
      if (mode === "cloud_only") {
        await chrome.alarms.clear(ALARM_LOCAL_RETRY);
      } else {
        await syncPendingToLocalHost(true);
      }
      sendResponse({ ok: true });
    } else if (msg.type === "GET_KEY_ID") {
      const raw = String(msg.masterKey ?? "").trim();
      if (!raw) {
        sendResponse({ ok: false, keyId: "" });
        return;
      }
      try {
        const ring = E2eeKeyring.fromSecret(raw);
        sendResponse({ ok: true, keyId: ring.keyIdHex });
      } catch (e) {
        sendResponse({ ok: false, keyId: "", error: e instanceof Error ? e.message : String(e) });
      }
    } else if (msg.type === "TEST_CONNECTION") {
      const baseUrl = normalizeCloudBaseUrl(String(msg.endpoint ?? ""));
      const tok = String(msg.token ?? "").trim();
      const mk = String(msg.masterKey ?? "").trim();
      if (!baseUrl) {
        sendResponse({ ok: false, message: "URL は https:// または http:// で始めてください" });
        return;
      }
      let keyIdInfo = "E2EE キー未入力";
      if (mk) {
        try {
          const ring = E2eeKeyring.fromSecret(mk);
          keyIdInfo = `E2EE Key ID: ${ring.keyIdHex}`;
        } catch (e) {
          sendResponse({
            ok: false,
            message: e instanceof Error ? e.message : "E2EE マスターキーの形式が不正です",
          });
          return;
        }
      }
      try {
        const hResp = await fetch(`${baseUrl}/health`);
        if (!hResp.ok) {
          sendResponse({ ok: false, message: `ヘルスチェック失敗 (HTTP ${hResp.status})` });
          return;
        }
        if (tok && !tok.startsWith("pst_ing_")) {
          sendResponse({
            ok: false,
            message: "書込専用トークンは pst_ing_ で始まる値を指定してください",
          });
          return;
        }
        sendResponse({
          ok: true,
          message: `API 到達確認 OK（${keyIdInfo}）`,
        });
      } catch (e) {
        sendResponse({
          ok: false,
          message: `通信失敗: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    } else if (msg.type === "SYNC_NOW") {
      const res = await syncNowUnified(true);
      sendResponse(res);
    }
  }, (err) => {
    const message = err instanceof Error ? err.message : String(err);
    sendResponse({ ok: false, message, error: message });
  });
  return true;
});
