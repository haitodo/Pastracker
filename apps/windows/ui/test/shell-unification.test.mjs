import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("integrated titlebar replaces PT logo and hosts shared cross-tab controls, while all tabs share unified filter bars", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());

  const { App } = await vite.ssrLoadModule("/src/App.tsx");
  const { AppsSitesView } = await vite.ssrLoadModule("/src/views/AppsSitesView.tsx");
  const { WebHistoryView } = await vite.ssrLoadModule("/src/views/WebHistoryView.tsx");

  const appHtml = renderToStaticMarkup(createElement(App));

  // PT brand logo block is completely removed
  assert.doesNotMatch(appHtml, /brand-row|brand-mark|>PT</);

  // Integrated custom titlebar hosts tab title, global device scope, live recording status, quick sync, and window controls
  assert.match(appHtml, /<header class="app-titlebar" data-tauri-drag-region="deep">/);
  assert.match(appHtml, /class="titlebar-tab-title">タイムライン</);
  assert.match(appHtml, /aria-label="対象デバイス".*すべて.*Win.*Android/s);
  assert.match(appHtml, /class="titlebar-live-pill"[^>]*aria-label="一時停止メニュー"/);
  assert.match(appHtml, /aria-label="今すぐ同期"/);
  assert.match(appHtml, /aria-label="最小化"/);
  assert.match(appHtml, /aria-label="最大化"/);
  assert.match(appHtml, /aria-label="閉じる"/);

  // AppsSitesView uses the unified 2-tier toolbar + filterbar with category chips and カテゴリ編集
  const appsHtml = renderToStaticMarkup(createElement(AppsSitesView, {
    data: {
      period_label: "今週",
      total_items: 1,
      total_sec: 5400,
      productivity_sec: 5400,
      social_sec: 0,
      entertainment_sec: 0,
      other_sec: 0,
      category_totals: [
        { category_id: "work", name: "仕事・開発", color_hex: "#29b6f6", role: "focus", duration_sec: 5400, share_pct: 100 },
      ],
      items: [
        {
          rank: 1,
          key: "github.com",
          display_name: "GitHub",
          entity_type: "website",
          category: "productivity",
          category_id: "work",
          category_name: "仕事・開発",
          brand_color: "#24292f",
          duration_sec: 5400,
          share_pct: 100,
          visits: 10,
          devices: ["windows"],
          sparkline_14d: [5400],
        },
      ],
    },
    period: "week",
    selectedKey: null,
    onChangePeriod: () => {},
    onSelectEntity: () => {},
    onOpenCategoryManager: () => {},
  }));
  assert.match(appsHtml, /class="tab-toolbar"/);
  assert.match(appsHtml, /class="toolbar-search"/);
  assert.match(appsHtml, /class="tab-filterbar"/);
  assert.match(appsHtml, /class="filter-chip active"[^>]*aria-pressed="true"[^>]*><span>すべて<\/span>/);
  assert.match(appsHtml, /仕事・開発/);
  assert.match(appsHtml, /カテゴリ編集/);

  // WebHistoryView uses the unified 2-tier toolbar + filterbar without a duplicate device switcher
  const historyHtml = renderToStaticMarkup(createElement(WebHistoryView, {
    dayCutoffHour: 4,
    scope: "all",
    onInspectItem: () => {},
  }));
  assert.match(historyHtml, /class="tab-toolbar"/);
  assert.match(historyHtml, /class="toolbar-search"/);
  assert.match(historyHtml, /class="tab-filterbar"/);
  assert.match(historyHtml, /aria-label="検索期間".*今日.*7日.*30日.*90日.*全期間/s);
  assert.match(historyHtml, /class="filter-chip active"[^>]*aria-pressed="true"[^>]*><span>すべて<\/span>/);
  assert.match(historyHtml, /class="filter-chip "[^>]*><span>Web<\/span>/);
  assert.doesNotMatch(historyHtml, /aria-label="取得元"/);
});
