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
