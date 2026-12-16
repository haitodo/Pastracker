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
      startup: {
        enabled: true,
        run_registry_registered: true,
        run_registry_matches_current_exe: true,
        registered_exe_path: "C:\\Users\\Alice\\AppData\\Local\\Programs\\Pastracker\\Pastracker.exe",
        disabled_by_windows: false,
        logon_task_registered: false,
        logon_task_highest_available: false,
        logon_task_matches_current_exe: false,
        current_exe_path: "C:\\Users\\Alice\\AppData\\Local\\Programs\\Pastracker\\Pastracker.exe",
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
  assert.match(generalHtml, /Windows 起動時に自動起動/);
  assert.match(generalHtml, /role="switch"[^>]*aria-checked="true"[^>]*aria-label="Windows 起動時に自動起動"/);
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
  assert.match(collectorHtml, /Windows 起動時に自動起動/);
  assert.match(collectorHtml, /role="switch"[^>]*aria-checked="true"[^>]*aria-label="Windows 起動時に自動起動"/);
  assert.match(collectorHtml, /ログオン自動起動（最上位特権・UIPI対応）/);

  // Disabled, Task-Manager-blocked, mismatched-path, and Task-Scheduler states render distinct UI.
  const disabledCollectorHtml = renderToStaticMarkup(
    createElement(SettingsModal, {
      ...baseProps,
      initialSection: "collector",
      initialStatus: {
        ...baseProps.initialStatus,
        startup: {
          ...baseProps.initialStatus.startup,
          enabled: false,
          run_registry_registered: false,
          run_registry_matches_current_exe: false,
          registered_exe_path: null,
        },
      },
    }),
  );
  assert.match(disabledCollectorHtml, /role="switch"[^>]*aria-checked="false"[^>]*aria-label="Windows 起動時に自動起動"/);
  assert.match(disabledCollectorHtml, /無効/);

  const winDisabledHtml = renderToStaticMarkup(
    createElement(SettingsModal, {
      ...baseProps,
      initialSection: "collector",
      initialStatus: {
        ...baseProps.initialStatus,
        startup: {
          ...baseProps.initialStatus.startup,
          enabled: false,
          disabled_by_windows: true,
        },
      },
    }),
  );
  assert.match(winDisabledHtml, /Windows 設定で無効/);
  assert.match(winDisabledHtml, /再有効化する/);
  assert.match(winDisabledHtml, /要確認/);

  const mismatchHtml = renderToStaticMarkup(
    createElement(SettingsModal, {
      ...baseProps,
      initialSection: "collector",
      initialStatus: {
        ...baseProps.initialStatus,
        startup: {
          ...baseProps.initialStatus.startup,
          enabled: false,
          run_registry_registered: true,
          run_registry_matches_current_exe: false,
          registered_exe_path: "D:\\old\\Pastracker.exe",
        },
      },
    }),
  );
  assert.match(mismatchHtml, /別パスで登録中/);
  assert.match(mismatchHtml, /D:\\old\\Pastracker\.exe/);
  assert.match(mismatchHtml, /このアプリに切り替える/);

  const taskHtml = renderToStaticMarkup(
    createElement(SettingsModal, {
      ...baseProps,
      initialSection: "collector",
      initialStatus: {
        ...baseProps.initialStatus,
        startup: {
          ...baseProps.initialStatus.startup,
          enabled: true,
          run_registry_registered: false,
          run_registry_matches_current_exe: false,
          registered_exe_path: null,
          logon_task_registered: true,
          logon_task_highest_available: true,
          logon_task_matches_current_exe: true,
        },
      },
    }),
  );
  assert.match(taskHtml, /有効（最上位特権タスク）/);
  assert.match(taskHtml, /タスク登録を解除/);

  const syncHtml = renderToStaticMarkup(
    createElement(SettingsModal, { ...baseProps, initialSection: "sync" }),
  );
  assert.match(syncHtml, /ゼロ知識 E2EE マスターキー/);
  assert.match(syncHtml, /key-1234/);
  assert.match(syncHtml, /3件 \(\+設定1\)/);
  assert.match(syncHtml, /かんたん端末追加・ペアリング/);
  assert.match(syncHtml, /新しい端末を追加（QR \/ コード発行）/);
  assert.match(syncHtml, /登録済み端末一覧・連携解除/);

  // Unconfigured Windows PC renders multi-pattern quick pairing options right away.
  const unconfiguredSyncHtml = renderToStaticMarkup(
    createElement(SettingsModal, {
      ...baseProps,
      initialSection: "sync",
      initialStatus: {
        ...baseProps.initialStatus,
        ingest_endpoint: "",
        has_ingest_token: false,
        has_app_sync_token: false,
      },
    }),
  );
  assert.match(unconfiguredSyncHtml, /既存の端末と連携してかんたん設定/);
  assert.match(unconfiguredSyncHtml, /PC に QR を表示（カメラなし PC 向け）/);
  assert.match(unconfiguredSyncHtml, /ペアリングコードを貼り付け/);
  assert.match(unconfiguredSyncHtml, /QR 画像 \/ Webカメラ読取/);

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
