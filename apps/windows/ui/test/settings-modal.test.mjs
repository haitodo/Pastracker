import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("settings button lives in the bottom-left rail dock and opens as a two-pane dialog", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());

  const { App } = await vite.ssrLoadModule("/src/App.tsx");
  const { SettingsModal } = await vite.ssrLoadModule("/src/components/SettingsModal.tsx");
  const { SIDEBAR_DEFAULT_WIDTH, SIDEBAR_FACTORY_DEFAULTS, SIDEBAR_MENU_ORDER } =
    await vite.ssrLoadModule("/src/sidebarLayout.ts");

  for (const key of SIDEBAR_MENU_ORDER) {
    assert.equal(SIDEBAR_FACTORY_DEFAULTS[key], SIDEBAR_DEFAULT_WIDTH);
  }

  // Top nav contains only workspace tabs; settings trigger is in bottom-left rail-bottom dock.
  const appHtml = renderToStaticMarkup(createElement(App));
  assert.match(appHtml, /<nav class="nav-list">.*タイムライン.*アプリ・サイト.*履歴検索.*<\/nav>/s);
  assert.doesNotMatch(appHtml, /<nav class="nav-list">[^]*?aria-label="設定"[^]*?<\/nav>/);
  assert.match(
    appHtml,
    /<div class="rail-bottom">[^]*?class="rail-icon-btn rail-settings-btn[^"]*"[^>]*aria-label="設定"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"/,
  );
  assert.doesNotMatch(appHtml, /role="dialog"[^>]*aria-label="設定"/);

  const baseProps = {
    theme: "dark",
    dayCutoffHour: 4,
    sidebarDefaults: SIDEBAR_FACTORY_DEFAULTS,
    sidebarWidths: SIDEBAR_FACTORY_DEFAULTS,
    onChangeTheme: () => {},
    onChangeDayCutoff: () => {},
    onChangeSidebarDefault: () => {},
    onResetSidebarDefaults: () => {},
    onClose: () => {},
    initialStatus: {
      source_id: "pc-test-source-id",
      pending_count: 3,
      quarantine_count: 0,
      pending_meta_count: 1,
      local_db_bytes: 5 * 1024 * 1024,
      day_cutoff_hour: 4,
      ingest_endpoint: "https://pastracker-api.example.workers.dev",
      has_ingest_token: true,
      has_app_sync_token: true,
      has_e2ee_key: true,
      e2ee_key_id: "key-1234",
      last_push_at: Date.parse("2026-12-15T12:00:00+09:00"),
      last_pull_at: Date.parse("2026-12-15T12:05:00+09:00"),
      last_pull_batch_seq: 42,
      health_alerts: [],
      native_messaging: {
        host_name: "dev.pastracker.nmhost",
        registered: true,
        host_exe_path: "C:\\Program Files\\Pastracker\\pastracker-nmhost.exe",
        host_exe_exists: true,
        manifest_path: "C:\\Program Files\\Pastracker\\manifest.json",
        manifest_exists: true,
        extension_id: "a".repeat(32),
        bundled_extension_id: "a".repeat(32),
        extension_dir: "C:\\Program Files\\Pastracker\\browser-extension",
        registration_error: null,
        registered_browsers: ["chrome"],
        linked_sources: [
          {
            source_id: "browser-1",
            browser_family: "chrome",
            name: "Chrome",
            first_linked_at: Date.now() - 10_000,
            last_seen_at: Date.now(),
            last_through_at: Date.now(),
            total_ingested: 12,
          },
        ],
      },
    },
  };

  // General section renders organized sidebar groups, search box, theme previews, cutoff and source ID.
  const generalHtml = renderToStaticMarkup(
    createElement(SettingsModal, { ...baseProps, initialSection: "general" }),
  );
  assert.match(generalHtml, /role="dialog"[^>]*aria-modal="true"[^>]*aria-label="設定"/);
  assert.match(generalHtml, /aria-label="設定を検索"/);
  assert.match(generalHtml, /一般/);
  assert.match(generalHtml, /収集・連携/);
  assert.match(generalHtml, /クラウド・データ/);
  assert.match(generalHtml, /診断/);
  assert.match(generalHtml, /接続済/);
  assert.match(generalHtml, /E2EE/);
  assert.match(generalHtml, /ダークモード（Obsidian）/);
  assert.match(generalHtml, /ライトモード（Daylight）/);
  assert.match(generalHtml, /pc-test-source-id/);
  assert.match(generalHtml, /ローカル DB 5\.00 MB/);

  // Each categorized section renders its dedicated content.
  const layoutHtml = renderToStaticMarkup(
    createElement(SettingsModal, { ...baseProps, initialSection: "layout" }),
  );
  assert.match(layoutHtml, /画面別の右サイドバーデフォルト幅/);

  const shortcutsHtml = renderToStaticMarkup(
    createElement(SettingsModal, { ...baseProps, initialSection: "shortcuts" }),
  );
  assert.match(shortcutsHtml, /Ctrl \+ ,/);

  const browserHtml = renderToStaticMarkup(
    createElement(SettingsModal, { ...baseProps, initialSection: "browser" }),
  );
  assert.match(browserHtml, /接続確認済み/);
  assert.match(browserHtml, /累計 12件/);

  const collectorHtml = renderToStaticMarkup(
    createElement(SettingsModal, { ...baseProps, initialSection: "collector" }),
  );
  assert.match(collectorHtml, /ログオン自動起動（最上位特権・UIPI対応）/);

  const syncHtml = renderToStaticMarkup(
    createElement(SettingsModal, { ...baseProps, initialSection: "sync" }),
  );
  assert.match(syncHtml, /ゼロ知識 E2EE マスターキー/);
  assert.match(syncHtml, /key-1234/);
  assert.match(syncHtml, /3件 \(\+設定1\)/);

  const cloudflareHtml = renderToStaticMarkup(
    createElement(SettingsModal, { ...baseProps, initialSection: "cloudflare" }),
  );
  assert.match(cloudflareHtml, /Cloudflare 無料枠モニター/);
  assert.doesNotMatch(cloudflareHtml, /NDJSON データエクスポート/);

  const storageHtml = renderToStaticMarkup(
    createElement(SettingsModal, { ...baseProps, initialSection: "storage" }),
  );
  assert.match(storageHtml, /D1 ホット層 \/ R2 PSTA v1 日次コールドアーカイブ/);
  assert.match(storageHtml, /NDJSON データエクスポート/);

  const privacyHtml = renderToStaticMarkup(
    createElement(SettingsModal, { ...baseProps, initialSection: "privacy" }),
  );
  assert.match(privacyHtml, /プライバシールールの動作テスト/);
});
