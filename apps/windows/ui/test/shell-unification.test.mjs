import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("history distinguishes failed searches from empty results and retries without disclosing IPC errors", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { loadHistory, HistorySearchNotice } = await vite.ssrLoadModule("/src/views/WebHistoryView.tsx");
  const calls = [];
  globalThis.window = {
    __TAURI_INTERNALS__: {
      async invoke(cmd, args) {
        calls.push({ cmd, args });
        if (calls.length === 1) throw new Error("HTTP 500 private-response");
        return { items: [], r2_partitions_scanned: 0 };
      },
    },
  };
  t.after(() => { delete globalThis.window; });
  const filters = {
    query: "メモ", kind: "web", domain: "example.org", days: 90,
    originKind: 1, dayCutoffHour: 4, useCloud: true,
  };
  const search = () => loadHistory(filters);
  const failed = await search();
  assert.deepEqual(failed, { status: "failed", items: [], r2_partitions_scanned: 0 });
  const notice = (status) => HistorySearchNotice({
    status, useCloud: true, onRetry: search, onReset: () => assert.fail("unexpected reset"),
  });
  const error = notice(failed.status);
  const html = renderToStaticMarkup(error);
  assert.match(html, /role="alert">履歴を検索できませんでした。/);
  assert.match(html, /<button[^>]*>再試行<\/button>/);
  assert.doesNotMatch(html, /private-response|見つかりません|リセット/);
  assert.doesNotMatch(renderToStaticMarkup(notice("loading")), /再試行|見つかりません/);
  const retry = error.props.children[1].props.children;
  const empty = await retry.props.onClick();
  assert.deepEqual(calls, Array(2).fill({ cmd: "cmd_search_unified_history", args: filters }));
  assert.equal(empty.status, "ready");
  const emptyHtml = renderToStaticMarkup(notice(empty.status));
  assert.match(emptyHtml, /一致する履歴が見つかりません/);
  assert.doesNotMatch(emptyHtml, /再試行|role="alert"/);
});

test("app ranking counts visible groups and keeps custom categories separate from legacy roles", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { appsRanking } = await vite.ssrLoadModule("/src/views/AppsSitesView.tsx");
  const data = {
    total_items: 2, total_sec: 90,
    category_totals: [{ category_id: "other" }, { category_id: "custom" }],
    items: [
      { key: "a", display_name: "Alpha", category: "other", category_id: "custom", duration_sec: 60 },
      { key: "b", display_name: "Beta", category: "other", category_id: "other", duration_sec: 30 },
    ],
    app_grouped_items: [
      { key: "app", display_name: "Browser", grouped_top_sites: ["Example.com"], duration_sec: 90 },
    ],
  };
  const grouped = appsRanking(data, "app", "all", "");
  assert.equal(grouped.items, data.app_grouped_items);
  assert.equal(grouped.summary.totalCount, 1);
  assert.equal(appsRanking(data, "app", "all", "  EXAMPLE ").summary.visibleCount, 1);
  const filtered = appsRanking(data, "flat", "other", "");
  assert.deepEqual(filtered.items, [data.items[1]]);
  assert.deepEqual(filtered.summary, {
    visibleCount: 1, totalCount: 2, visibleSec: 30, totalSec: 90, filtered: true,
  });
  const legacy = { ...data, category_totals: undefined };
  assert.equal(appsRanking(legacy, "flat", "other", "").summary.visibleCount, 2);
});

test("integrated titlebar replaces PT logo and hosts shared cross-tab controls, while all tabs share unified filter bars", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());

  const { App } = await vite.ssrLoadModule("/src/App.tsx");
  const { AppsSitesView } = await vite.ssrLoadModule("/src/views/AppsSitesView.tsx");
  const { WebHistoryView } = await vite.ssrLoadModule("/src/views/WebHistoryView.tsx");
  const { DetailInspector } = await vite.ssrLoadModule("/src/components/DetailInspector.tsx");

  const appHtml = renderToStaticMarkup(createElement(App));

  // PT brand logo block is completely removed
  assert.doesNotMatch(appHtml, /brand-row|brand-mark|>PT</);

  // Integrated custom titlebar hosts tab title, global device scope, live recording status, quick sync, and window controls
  assert.match(appHtml, /<header class="app-titlebar" data-tauri-drag-region="deep">/);
  assert.match(appHtml, /class="titlebar-tab-title">タイムライン</);
  assert.match(appHtml, /aria-label="対象デバイス".*すべて.*Win.*Android/s);
  assert.match(appHtml, /class="titlebar-live-pill"[^>]*aria-label="一時停止メニュー"/);
  assert.match(appHtml, /class="quota-trigger"[^>]*aria-expanded="false"[^>]*aria-label="無料枠 /);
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
  // Usage column renders modern translucent data-bar meter instead of legacy blue progress bar
  assert.match(appsHtml, /class="rank-usage-meter"/);
  assert.match(appsHtml, /class="rank-usage-fill"/);
  assert.match(appsHtml, /class="rank-usage-pct tabular">100%</);
  assert.doesNotMatch(appsHtml, /background:var\(--stamp\)/);

  // Category picker in DetailInspector renders soft colored pills instead of a stiff 2x2 grid
  const inspectorHtml = renderToStaticMarkup(createElement(DetailInspector, {
    detail: {
      key: "github.com",
      display_name: "GitHub",
      entity_type: "website",
      category: "productivity",
      category_id: "work",
      brand_color: "#24292f",
      today_sec: 1200,
      week_sec: 5400,
      all_time_sec: 18000,
      visits_total: 10,
      last_30d_sec: [1200],
      active_days_30d: 1,
      avg_daily_30d_sec: 1200,
      recent_pages: [],
    },
    categories: [
      { id: "work", name: "仕事・開発", subtitle: "", color_hex: "#29b6f6", role: "focus", sort_order: 0, is_system: true },
      { id: "social", name: "コミュニケーション", subtitle: "", color_hex: "#a78bfa", role: "communication", sort_order: 1, is_system: true },
    ],
    period: "week",
    onChangePeriod: () => {},
    onRename: async () => {},
    onUpdate: () => {},
  }));
  assert.match(inspectorHtml, /class="cat-pill-flow"[^>]*role="radiogroup"/);
  assert.match(inspectorHtml, /role="radio"[^>]*aria-checked="true"[^>]*class="cat-pick-pill active"/);
  assert.doesNotMatch(inspectorHtml, /cat-picker-2x2/);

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
