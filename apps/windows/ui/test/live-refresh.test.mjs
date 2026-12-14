import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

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
