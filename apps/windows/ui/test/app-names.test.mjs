import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("app keys appear only inside closed technical details", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { DetailInspector } = await vite.ssrLoadModule("/src/components/DetailInspector.tsx");
  const { AppsSitesView } = await vite.ssrLoadModule("/src/views/AppsSitesView.tsx");
  globalThis.window = { __TAURI_INTERNALS__: {} };
  t.after(() => { delete globalThis.window; });
  for (const [key, display_name, is_browser] of [
    ["windows:exe:<windir>/system32/mstsc.exe", "リモート デスクトップ接続", false],
    ["windows:exe:<pf86>/microsoft/edge/application/msedge.exe", "Microsoft Edge", true],
    ["windows:aumid:OpenAI.Codex_2p2nqsd0c76g0!App", "ChatGPT", false],
    ["windows:exe:<pf86>/lionfx_c2/jre/bin/javaw.exe", "LION FX C2", false],
  ]) {
    const item = {
      key, display_name, is_browser, entity_type: "app", category: "other",
      rank: 1, devices: ["windows"], duration_sec: 60, share_pct: 100,
      visits: 1, sparkline_14d: [60], brand_color: "#0078d4",
    };
    const list = renderToStaticMarkup(createElement(AppsSitesView, {
      data: { items: [item], total_sec: 60, total_items: 1, other_sec: 60,
        productivity_sec: 0, social_sec: 0, entertainment_sec: 0 },
      period: "today", selectedKey: null,
    }));
    assert.ok(list.includes(display_name));
    assert.doesNotMatch(list, /windows:(?:exe|aumid):/);
    const renderPanel = (key, entity_type = "app") => renderToStaticMarkup(createElement(DetailInspector, {
      detail: { ...item, key, entity_type, today_sec: 60, week_sec: 60, all_time_sec: 60,
        last_30d_sec: [60], active_days_30d: 1, avg_daily_30d_sec: 60,
        visits_total: 1, recent_pages: [] },
      period: "today",
    }));
    const panel = renderPanel(key);
    const technical = panel.match(/<details\b[^>]*>.*?<\/details>/s)?.[0];
    assert.ok(technical?.includes("技術情報"));
    assert.match(technical, /windows:(?:exe|aumid):/);
    assert.match(technical, /アイコンを再取得/);
    assert.doesNotMatch(technical, /<details\b[^>]*\bopen\b/);
    assert.doesNotMatch(list + panel.replace(technical, ""), /windows:(?:exe|aumid):|アイコンを再取得/);
    assert.doesNotMatch(renderPanel("android:example"), /アイコンを再取得/);
    assert.match(renderPanel("android:example"), /アイコンを再同期/);
    assert.doesNotMatch(renderPanel("example.org", "website"), /アイコンを再取得/);
    assert.ok(panel.includes(display_name));
  }
});

test("native icons batch Windows and synced Android apps, retry misses and never leak between rows", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { refreshSyncedAppIcons, subscribeNativeAppIcon } = await vite.ssrLoadModule("/src/iconCache.ts");
  const { EntityIcon } = await vite.ssrLoadModule("/src/components/EntityIcon.tsx");
  const packaged = "windows:aumid:Vendor.Editor_123!App";
  const desktop = "windows:exe:<pf>/suite/jre/bin/javaw.exe";
  const android = "android:jp.ne.paypay.android.app";
  const timers = [];
  const batches = [];
  const url = "data:image/png;base64,AQID";
  const androidUrl = "data:image/png;base64,BwgJ";
  globalThis.window = {
    setTimeout: (fn, delay) => {
      const handle = { fn, delay, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      if (handle && typeof handle === "object") handle.cleared = true;
    },
    __TAURI_INTERNALS__: { invoke: async (cmd, args) => {
      assert.equal(cmd, "cmd_get_app_icons");
      batches.push(args.appKeys);
      if (batches.length === 1) return { [desktop]: url };
      if (batches.length === 2) return { [packaged]: url + "BA==" };
      return { [android]: androidUrl };
    } },
  };
  t.after(() => { delete globalThis.window; });
  const render = (entityKey) => renderToStaticMarkup(createElement(EntityIcon, {
    entityKey, displayName: "App", entityType: "app",
  }));
  let notifications = 0;
  const cleanups = [packaged, desktop, desktop, android, "example.org", "windows:system:protected"]
    .map((key) => subscribeNativeAppIcon(key, () => { notifications++; }));
  assert.equal(timers.length, 1);
  await timers.shift().fn();
  assert.deepEqual(batches, [[packaged, desktop, android]]);
  assert.equal(notifications, 2);
  assert.ok(render(desktop).includes(url));
  assert.ok(!render(packaged).includes(url));
  assert.ok(!render(android).includes(androidUrl));

  // Retry scheduled miss for packaged Windows app
  const retryTimer = timers.find((entry) => !entry.cleared && entry.delay === 60_000);
  retryTimer.cleared = true;
  retryTimer.fn();
  const retryFlush = timers.findLast((entry) => !entry.cleared && entry.delay === 12);
  retryFlush.cleared = true;
  await retryFlush.fn();
  assert.deepEqual(batches[1], [packaged]);
  assert.ok(render(packaged).includes(url + "BA=="));
  assert.equal(notifications, 3);

  // Cloud sync completion refreshes both Windows backfills and Android icons.
  refreshSyncedAppIcons();
  const syncFlush = timers.findLast((entry) => !entry.cleared && entry.delay === 12);
  syncFlush.cleared = true;
  await syncFlush.fn();
  assert.deepEqual(batches[2], [packaged, desktop, android]);
  assert.ok(render(desktop).includes(url));
  assert.ok(render(packaged).includes(url + "BA=="));
  assert.ok(render(android).includes(androidUrl));
  assert.equal(notifications, 4);
  for (const cleanup of cleanups) cleanup();
});

test("a completed sync replaces visible icons even if a previous history read is still in flight", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { refreshSyncedAppIcons, subscribeNativeAppIcon } = await vite.ssrLoadModule("/src/iconCache.ts");
  const { EntityIcon } = await vite.ssrLoadModule("/src/components/EntityIcon.tsx");
  const key = "android:example.editor";
  const image = (id) => ({ [key]: "data:image/png;base64," + id });
  const old = Promise.withResolvers();
  const calls = [image("AAAA"), old.promise, image("CCCC")];
  const timers = new Set();
  globalThis.window = {
    setTimeout: (fn, ms) => { if (ms === 12) timers.add(fn); return fn; },
    clearTimeout: (fn) => timers.delete(fn),
    __TAURI_INTERNALS__: { invoke: async () => calls.shift() },
  };
  t.after(() => { delete globalThis.window; });
  const flush = () => {
    const [fn] = timers;
    timers.delete(fn);
    return fn();
  };
  const render = () => renderToStaticMarkup(createElement(EntityIcon, { entityKey: key, displayName: "Editor" }));
  const unsubscribe = subscribeNativeAppIcon(key, () => {});
  await flush();
  assert.match(render(), /base64,AAAA/);
  refreshSyncedAppIcons();
  const pending = flush();
  refreshSyncedAppIcons();
  await flush();
  old.resolve(image("BBBB"));
  await pending;
  assert.match(render(), /base64,CCCC/);
  unsubscribe();
  subscribeNativeAppIcon("android:already.unmounted", () => {})();
  refreshSyncedAppIcons();
  await flush();
  assert.equal(calls.length, 0);
});

test("manual refresh updates only the selected app, shares requests and keeps the last good icon", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { refreshNativeAppIcon, subscribeNativeAppIcon } = await vite.ssrLoadModule("/src/iconCache.ts");
  const { EntityIcon } = await vite.ssrLoadModule("/src/components/EntityIcon.tsx");
  const key = "windows:exe:d:/apps/ratelet.exe";
  const other = "windows:aumid:Vendor.Editor_123!App";
  const old = "data:image/png;base64,AQID";
  const fresh = "data:image/png;base64,BAUG";
  const calls = [];
  const initial = Promise.withResolvers();
  const timers = new Set();
  globalThis.window = {
    setTimeout: (fn) => { timers.add(fn); return fn; },
    clearTimeout: (fn) => timers.delete(fn),
    __TAURI_INTERNALS__: { invoke: async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === "cmd_get_app_icons") return initial.promise;
      if (calls.length === 2) return fresh;
      if (calls.length === 3) return null;
      throw new Error("IPC failed");
    } },
  };
  t.after(() => { delete globalThis.window; });
  const render = (entityKey) => renderToStaticMarkup(createElement(EntityIcon, {
    entityKey, displayName: "App", entityType: "app",
  }));
  const notifications = [0, 0, 0];
  const cleanups = [key, key, other].map((k, i) =>
    subscribeNativeAppIcon(k, () => { notifications[i]++; }));
  const [flush] = timers;
  timers.delete(flush);
  const loading = flush();
  const first = refreshNativeAppIcon(key);
  const second = refreshNativeAppIcon(key);
  initial.resolve({ [key]: old, [other]: old });
  await loading;
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.deepEqual(calls, [
    ["cmd_get_app_icons", { appKeys: [key, other] }],
    ["cmd_refresh_app_icon", { appKey: key }],
  ]);
  assert.equal(await refreshNativeAppIcon(key), false);
  assert.equal(await refreshNativeAppIcon(key), false);
  assert.equal(await refreshNativeAppIcon("android:example"), false);
  assert.equal(calls.length, 4);
  assert.deepEqual(notifications, [2, 2, 1]);
  assert.ok(render(key).includes(fresh));
  assert.ok(render(other).includes(old));
  assert.equal(timers.size, 2);
  for (const cleanup of cleanups) cleanup();
});
