import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

test("dashboard requests sync once after subscribing and stops observing on close", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { watchDashboardSync } = await vite.ssrLoadModule("/src/api.ts");
  const requests = [];
  const listeners = new Map();
  let nextId = 0;
  globalThis.window = {
    __TAURI_INTERNALS__: {
      transformCallback(fn) {
        listeners.set(++nextId, fn);
        return nextId;
      },
      async invoke(cmd, args) {
        if (cmd === "plugin:event|listen") {
          assert.equal(args.event, "cloud-sync-finished");
          return args.handler;
        }
        if (cmd === "plugin:event|unlisten") return;
        requests.push(cmd);
        for (const listener of listeners.values()) listener({});
      },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener(_name, id) { listeners.delete(id); },
    },
  };
  t.after(() => { delete globalThis.window; });
  let refreshed = 0;
  // React StrictMode mounts then disposes the first effect immediately.
  watchDashboardSync(() => refreshed++)();
  const close = watchDashboardSync(() => refreshed++);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, ["cmd_dashboard_shown"]);
  assert.equal(refreshed, 1);
  close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(listeners.size, 0);
});

test("hidden windows have no live timer and restoring never overlaps a request", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { refreshWhileVisible } = await vite.ssrLoadModule("/src/liveRefresh.ts");
  const timers = new Map();
  let id = 0;
  globalThis.window = {
    setTimeout(fn, ms) {
      assert.equal(ms, 30_000);
      timers.set(++id, fn);
      return id;
    },
    clearTimeout(key) { timers.delete(key); },
  };
  globalThis.document = new EventTarget();
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  function visibility(state) {
    document.visibilityState = state;
    document.dispatchEvent(new Event("visibilitychange"));
  }
  let calls = 0;
  let finish;
  const load = () => new Promise(resolve => { calls++; finish = resolve; });
  visibility("visible");
  const stop = refreshWhileVisible(load);
  assert.equal(timers.size, 1);
  assert.equal(calls, 0);
  visibility("hidden");
  assert.equal(timers.size, 0);
  visibility("visible");
  visibility("hidden");
  visibility("visible");
  assert.equal(calls, 1);
  finish();
  await Promise.resolve();
  assert.equal(timers.size, 1);
  stop();
  assert.equal(timers.size, 0);
  visibility("hidden");
  const stopSecond = refreshWhileVisible(load, true);
  assert.equal(calls, 1);
  visibility("visible");
  assert.equal(calls, 2);
  stopSecond();
  finish();
  await Promise.resolve();
  assert.equal(timers.size, 0);
});
