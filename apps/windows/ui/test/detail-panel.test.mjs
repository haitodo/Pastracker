import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("pinned inspectors retain history details independently of domain or app usage", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { InspectorPlaceholder } = await vite.ssrLoadModule("/src/components/InspectorPlaceholder.tsx");
  const { DetailPanelContent } = await vite.ssrLoadModule("/src/components/DetailPanel.tsx");
  for (const tab of ["apps", "history"]) {
    const empty = renderToStaticMarkup(createElement(InspectorPlaceholder, { tab }));
    assert.match(empty, /選択されていません/);
    assert.doesNotMatch(empty, /選択解除|閉じる|「詳細」/);
  }

  const ts = Date.parse("2026-12-12T02:03:00+09:00");
  const webItem = {
    record_id: "a",
    item_kind: "web",
    logical_date: "2026-12-11",
    sort_ts: ts,
    start_at: ts,
    end_at: ts,
    time_label: "02:03",
    title: "同期したページ",
    subtitle: "https://example.org/a",
    url: "https://example.org/a",
    domain: "example.org",
    origin_kind: 1,
    active_sec: 0,
    brand_color: "#1F3FE0",
  };
  const selection = { key: webItem.domain, historyItem: webItem, period: "all" };
  const render = (detail, selected = selection) =>
    renderToStaticMarkup(
      createElement(DetailPanelContent, { selection: selected, pinned: true, detail }),
    );
  const usage = {
    key: webItem.domain,
    display_name: "Example",
    entity_type: "website",
    category: "other",
    today_sec: 0,
    week_sec: 60,
    all_time_sec: 60,
    last_30d_sec: [60],
    active_days_30d: 1,
    avg_daily_30d_sec: 60,
    visits_total: 1,
    recent_pages: [],
  };
  for (const [state, expected] of [
    ["loading", /読み込んでいます/],
    [null, /過去30日間.*閲覧記録がありません/],
    ["error", /取得できませんでした/],
    [usage, /利用回数/],
  ]) {
    const html = render(state);
    assert.match(html, expected);
    assert.match(html, /同期したページ/);
    assert.ok(html.includes(webItem.url));
    assert.match(html, /ブラウザで開く/);
    assert.match(html, /2026年12月12日/);
    assert.match(html, /同期モバイル/);
    assert.equal(html.match(/>選択解除</g)?.length, 1);
    assert.doesNotMatch(html, /詳細パネルを閉じる/);
    if (state !== usage) assert.doesNotMatch(html, /利用回数|カテゴリ分類/);
  }

  const other = render(usage, {
    ...selection,
    historyItem: {
      ...webItem,
      record_id: "b",
      title: "",
      subtitle: "https://example.org/b",
      url: "https://example.org/b",
      origin_kind: 0,
    },
  });
  assert.match(other, /example\.org\/b/);
  assert.match(other, /PC ブラウザ/);
  assert.ok(!other.includes(webItem.url));

  const webRun = render(null, {
    ...selection,
    historyItem: {
      ...webItem,
      time_label: "02:03–02:10",
      end_at: ts + 420_000,
      active_sec: 65,
      pages: [{ record_id: "b" }, { record_id: "a" }],
    },
  });
  assert.match(webRun, /02:03–02:10/);
  assert.match(webRun, /閲覧計 1分5秒/);
  assert.match(webRun, /最初と最後の訪問/);
  assert.doesNotMatch(webRun, /利用計|合計に含みません/);

  const apps = render(usage, { key: usage.key, period: "week" });
  assert.match(apps, />選択解除</);
  assert.doesNotMatch(apps, /訪問ページ|詳細パネルを閉じる/);

  const appHistoryItem = {
    record_id: "app-hit-1",
    item_kind: "app",
    logical_date: "2026-12-10",
    sort_ts: Date.parse("2026-12-10T14:40:00+09:00"),
    start_at: Date.parse("2026-12-10T14:00:00+09:00"),
    end_at: Date.parse("2026-12-10T14:40:00+09:00"),
    time_label: "14:00–14:40",
    title: "山田商事_見積書_v3.xlsx - Excel",
    subtitle: "Excel",
    app_key: "windows:exe:<pf>/microsoft office/root/office16/excel.exe",
    app_name: "Excel",
    origin_kind: 0,
    active_sec: 2400,
    brand_color: "#217346",
  };
  const appHtml = render(null, {
    key: appHistoryItem.app_key,
    period: "all",
    historyItem: appHistoryItem,
  });
  assert.match(appHtml, /アプリタイトル/);
  assert.match(appHtml, /山田商事_見積書_v3\.xlsx - Excel/);
  assert.match(appHtml, /14:00–14:40/);
  assert.match(appHtml, /利用 40分/);
  assert.doesNotMatch(appHtml, /利用計|合計に含みません/);
  assert.match(appHtml, /過去30日間.*このアプリの利用時間を集計できる記録がありません/);

  const mobileHtml = render(null, {
    key: "android:com.example.notes",
    period: "all",
    historyItem: {
      ...appHistoryItem,
      app_key: "android:com.example.notes",
      title: "メモ帳",
      app_name: "メモ帳",
      subtitle: "メモ帳",
      origin_kind: 1,
    },
  });
  assert.match(mobileHtml, /Android アプリ/);
  assert.equal(mobileHtml.match(/メモ帳/g)?.length, 1);
  assert.ok(!mobileHtml.includes("com.example.notes"));
  assert.doesNotMatch(mobileHtml, /アプリタイトル/);

  const grouped = render(null, {
    key: appHistoryItem.app_key,
    period: "all",
    historyItem: {
      ...appHistoryItem,
      end_at: appHistoryItem.start_at + 420_000,
      time_label: "14:00–14:07",
      active_sec: 75,
      gap_sec: 345,
    },
  });
  assert.match(grouped, /14:00–14:07/);
  assert.match(grouped, /利用計 1分15秒/);
  assert.match(grouped, /間の5分45秒は合計に含みません/);
});
