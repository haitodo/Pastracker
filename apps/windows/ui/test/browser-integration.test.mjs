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
  const source = { name: "Chrome", source_id: "id", last_seen_at: Date.now(), total_ingested: 2 };
  const live = render({ linked_sources: [source] });
  assert.match(live, /累計 2件/);
  assert.match(live, /最終反映 未実行/);
  assert.match(render({ linked_sources: [{ ...source, last_seen_at: 1 }] }), /24時間以上/);
});
