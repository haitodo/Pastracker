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
let flushTimer: number | null = null;

export function supportsNativeAppIcon(key: string | null | undefined): key is string {
  return isTauriRuntime() && !!key && /^windows:(?:exe|aumid):.+/.test(key);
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
    if (!entry) continue;
    entry.loading = undefined;
    const next = pngUrl(results[key]);
    publish(entry, next);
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
  const entry = icons.get(key);
  if (!entry || !supportsNativeAppIcon(key)) return Promise.resolve(false);
  return entry.refreshing ??= refresh(key, entry);
}

export function subscribeNativeAppIcon(key: string | null | undefined, notify: () => void) {
  if (!supportsNativeAppIcon(key)) return () => {};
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
