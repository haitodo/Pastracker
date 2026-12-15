import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("browser registration, actual receipt, and broken registrations are distinct", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { BrowserIntegration } = await vite.ssrLoadModule("/src/components/BrowserIntegration.tsx");
  const render = (overrides) => renderToStaticMarkup(createElement(BrowserIntegration, {
    initial: {
      registered: true,
      host_exe_exists: true,
      manifest_exists: true,
      bundled_extension_id: "a".repeat(32),
      extension_id: "a".repeat(32),
      extension_dir: "C:\\Program Files\\Pastracker\\browser-extension",
      linked_sources: [],
      ...overrides,
    },
  }));
  const first = render({ registered: false, manifest_exists: false, registered_browsers: [] });
  assert.match(first, /ブラウザ連携を有効にする/);
  assert.match(first, /browser-extension/);
  assert.match(first, /<details>.*拡張機能 ID.*<\/details>/);
  assert.match(render({}), /拡張機能の接続待ち/);
  assert.match(render({ registered: false, registration_error: "不正な登録" }), /要修復/);
  assert.match(render({ host_exe_exists: false }), /ホストなし/);
  const source = { name: "Chrome", browser_family: "chrome", source_id: "id", last_seen_at: Date.now(), total_ingested: 2 };
  const live = render({ linked_sources: [source] });
  assert.match(live, /累計 2件/);
  assert.match(live, /最終反映 未実行/);
  assert.match(render({ linked_sources: [{ ...source, last_seen_at: 1 }] }), /24時間以上/);

  const now = Date.now();
  const supersededView = render({
    linked_sources: [
      { name: "Microsoft Edge 拡張", browser_family: "edge", source_id: "edge-new", last_seen_at: now - 10_000, last_through_at: now - 10_000, total_ingested: 300 },
      { name: "Microsoft Edge 拡張", browser_family: "edge", source_id: "edge-profile-2", last_seen_at: now - 3_600_000, last_through_at: now - 3_600_000, total_ingested: 120 },
      { name: "Microsoft Edge 拡張", browser_family: "edge", source_id: "edge-old", last_seen_at: now - 2 * 86_400_000, last_through_at: now - 2 * 86_400_000, total_ingested: 1500 },
    ],
  });
  assert.match(supersededView, /接続確認済み/);
  assert.match(supersededView, /累計 300件/);
  assert.match(supersededView, /累計 120件/);
  assert.match(supersededView, /<details><summary>過去の連携履歴（1件）<\/summary>.*旧連携.*累計 1500件.*<\/details>/);
});
