import { useCallback, useSyncExternalStore } from "react";
import { getAppIcons, isTauriRuntime, refreshAppIcon } from "./api";

interface IconEntry {
  url: string | null;
  listeners: Set<() => void>;
  timer?: number;
  loading?: Promise<Record<string, string>>;
  refreshing?: Promise<boolean>;
}

const icons = new Map<string, IconEntry>();
const queued = new Set<string>();
const syncListeners = new Set<() => void>();
let syncRevision = 0;
let flushTimer: number | null = null;

/** Local Windows apps support on-demand Shell icon refresh from the inspector. */
export function supportsNativeAppIcon(key: string | null | undefined): key is string {
  return isTauriRuntime() && !!key && /^windows:(?:exe|aumid):.+/.test(key);
}

/** Both local Windows apps and cloud-synced Android apps resolve PNG icons via IPC. */
export function supportsAppIconLookup(key: string | null | undefined): key is string {
  return isTauriRuntime() && !!key && /^(?:windows:(?:exe|aumid):|android:).+/.test(key);
}

function enqueue(key: string) {
  queued.add(key);
  if (flushTimer === null) flushTimer = window.setTimeout(flush, 12);
}

function pngUrl(value: unknown): string | null {
  return typeof value === "string" && value.startsWith("data:image/png;base64,") ? value : null;
}

function publish(entry: IconEntry, url: string | null) {
  if (entry.url === url) return;
  entry.url = url;
  for (const notify of entry.listeners) notify();
}

function schedule(key: string, entry: IconEntry, success: boolean) {
  // A temporary Shell failure must recover even if the row stays mounted.
  entry.timer = window.setTimeout(() => {
    if (entry.listeners.size) enqueue(key);
    else icons.delete(key);
  }, success ? 30 * 60_000 : 60_000);
}

async function flush() {
  flushTimer = null;
  const batch = Array.from(queued).slice(0, 100);
  if (!batch.length) return;
  const loading = getAppIcons(batch);
  for (const key of batch) {
    queued.delete(key);
    icons.get(key)!.loading = loading;
  }
  if (queued.size) flushTimer = window.setTimeout(flush, 16);

  const results = await loading;
  for (const key of batch) {
    const entry = icons.get(key);
    if (!entry || entry.loading !== loading) continue;
    entry.loading = undefined;
    const next = pngUrl(results[key]);
    if (next) publish(entry, next);
    schedule(key, entry, !!next);
  }
}

async function refresh(key: string, entry: IconEntry) {
  // Finish any older read first, so it cannot overwrite the manual refresh.
  if (entry.loading) await entry.loading;
  queued.delete(key);
  window.clearTimeout(entry.timer);
  const url = pngUrl(await refreshAppIcon(key));
  if (url) publish(entry, url);
  schedule(key, entry, !!entry.url);
  entry.refreshing = undefined;
  return !!url;
}

export function refreshNativeAppIcon(key: string): Promise<boolean> {
  if (!supportsNativeAppIcon(key)) return Promise.resolve(false);
  let entry = icons.get(key);
  if (!entry) {
    entry = { url: null, listeners: new Set() };
    icons.set(key, entry);
  }
  return entry.refreshing ??= refresh(key, entry);
}

/** Re-read both backfilled Windows icons and remote icons after sync. */
export function refreshSyncedAppIcons(): void {
  if (!isTauriRuntime()) return;
  syncRevision++;
  for (const notify of syncListeners) notify();
  for (const [key, entry] of icons.entries()) {
    if (entry.refreshing) continue;
    window.clearTimeout(entry.timer);
    entry.loading = undefined;
    if (entry.listeners.size > 0) {
      enqueue(key);
    } else {
      queued.delete(key);
      icons.delete(key);
    }
  }
}

function subscribeToSync(notify: () => void) {
  syncListeners.add(notify);
  return () => { syncListeners.delete(notify); };
}

export function useIconSyncRevision() {
  return useSyncExternalStore(subscribeToSync, () => syncRevision, () => syncRevision);
}

export function subscribeNativeAppIcon(key: string | null | undefined, notify: () => void) {
  if (!supportsAppIconLookup(key)) return () => {};
  let entry = icons.get(key);
  if (!entry) {
    entry = { url: null, listeners: new Set() };
    icons.set(key, entry);
    enqueue(key);
  }
  const listeners = entry.listeners;
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

/** Read by key on every render, including the first render after a recycled row changes apps. */
export function useNativeAppIcon(key?: string | null): string | null {
  const subscribe = useCallback((notify: () => void) => subscribeNativeAppIcon(key, notify), [key]);
  const snapshot = () => key ? (icons.get(key)?.url ?? null) : null;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
