import { getAppsSitesView, getTimelineDayView } from "./api";
import type { AppsSitesViewModel, DetailPeriod, DeviceScope, TimelineDayViewModel } from "./types";

// Apps and History share today's live status and categories. A failed status
// read must not prevent the independently computed apps ranking from loading.
export function createTabRefresh({
  dayCutoffHour, scope, appsPeriod, onToday, onApps,
}: {
  dayCutoffHour: number;
  scope: DeviceScope;
  appsPeriod: DetailPeriod | null;
  onToday: (day: TimelineDayViewModel) => void;
  onApps: (apps: AppsSitesViewModel) => void;
}) {
  let revision = 0;
  async function refresh() {
    const current = ++revision;
    const today = getTimelineDayView(null, dayCutoffHour, scope).then((day) => {
      if (current === revision) onToday(day);
    });
    const apps = appsPeriod && getAppsSitesView(null, appsPeriod, dayCutoffHour, scope).then((data) => {
      if (current === revision) onApps(data);
    });
    await Promise.allSettled([today, apps]);
  }
  return { refresh, cancel: () => { revision++; } };
}

// A hidden WebView should have no scheduled dashboard work. When restored,
// refresh once immediately, then wait for each request before scheduling more.
export function refreshWhileVisible(load: () => Promise<void>, loadNow = false) {
  let timer: number | undefined;
  let stopped = false;
  let busy = false;

  function schedule() {
    if (!stopped && document.visibilityState === "visible") {
      timer = window.setTimeout(refresh, 30_000);
    }
  }

  async function refresh() {
    if (busy || stopped || document.visibilityState !== "visible") return;
    busy = true;
    try {
      await load();
    } finally {
      busy = false;
      schedule();
    }
  }

  function onVisibilityChange() {
    window.clearTimeout(timer);
    if (document.visibilityState === "visible") void refresh();
  }

  document.addEventListener("visibilitychange", onVisibilityChange);
  if (loadNow) void refresh();
  else schedule();
  return () => {
    stopped = true;
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}
