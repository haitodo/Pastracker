import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("the timeline renders inside the unified shell with a resizable detail sidebar and placeholder until a block is selected", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { App } = await vite.ssrLoadModule("/src/App.tsx");
  const { ActivityTimelinePanel } = await vite.ssrLoadModule("/src/components/ActivityTimelinePanel.tsx");
  const { TimelineBlockInspector } = await vite.ssrLoadModule("/src/components/timeline/TimelineBlockInspector.tsx");
  const { DetailPanelContent } = await vite.ssrLoadModule("/src/components/DetailPanel.tsx");

  const start = Date.parse("2026-12-12T09:00:00+09:00");
  const block = {
    id: "a", block_key: "a", kind: "activity", category_name: "仕事",
    start_at: start, end_at: start + 3_600_000, start_label: "09:00", end_label: "10:00",
    duration_sec: 3600, devices: ["windows"], items: [], visits: [],
    steps: [{
      id: "1", start_at: start, start_label: "09:00", duration_sec: 3600,
      entity_key: "editor", entity_type: "app", display_name: "Editor", detail_title: "作業メモ",
    }],
  };
  const day = {
    logical_date: "2026-12-12", date_subtitle: "2026年12月12日（土）",
    time_zone: "Asia/Tokyo", day_cutoff_hour: 4,
    start_at: start - 5 * 3_600_000, as_of_ms: block.end_at,
    active_sec: 3600, windows_sec: 3600, android_sec: 0,
    is_today: true, pause_state: { is_paused: false }, categories: [], blocks: [block],
    summary: { category_donut: [], top_entities: [] },
  };

  // App shell hosts the unified top-aligned resizable right sidebar across all tabs (including Timeline)
  for (const boot of [undefined, day]) {
    if (boot) {
      globalThis.window = { __PASTRACKER_BOOT__: boot };
    } else {
      delete globalThis.window;
    }
    const appHtml = renderToStaticMarkup(createElement(App));
    assert.match(appHtml, boot ? /仕事/ : /読み込み中/);
    assert.match(appHtml, /role="separator"[^>]*aria-valuenow="460"/);
    assert.match(
      appHtml,
      /<aside\b[^>]*class="right-pane[^"]*"[^>]*aria-label="ブロック詳細"[^>]*>.*ブロックが選択されていません.*<\/aside>/s,
    );
    assert.doesNotMatch(appHtml, /サマリー|重ねて広げる|選択解除|作業メモ/);
  }
  delete globalThis.window;

  // Standalone ActivityTimelinePanel renders the unified 2-tier toolbar + filterbar and canvas without duplicating a sidebar
  const panelHtml = renderToStaticMarkup(createElement(ActivityTimelinePanel, {
    dayCutoffHour: 4,
    scope: "all",
    initialDayVm: day,
    onOpenCategoryManager: () => {},
  }));
  assert.match(panelHtml, /class="tab-toolbar"/);
  assert.match(panelHtml, /class="tab-filterbar"/);
  assert.match(panelHtml, />稼働帯<\/button>/);
  assert.match(panelHtml, />24h<\/button>/);
  assert.match(panelHtml, />日<\/button>.*>週<\/button>/s);
  assert.match(panelHtml, /カテゴリ編集/);
  assert.doesNotMatch(panelHtml, /tl-split-layout|tl-side-panel/);

  const details = renderToStaticMarkup(createElement(TimelineBlockInspector, {
    block, onClearSelection: () => {},
  }));
  assert.match(details, /作業メモ/);
  assert.match(details, />選択解除<\/button>/);
  assert.doesNotMatch(details, /サマリー|重ねて広げる|サイドバーを閉じる/);

  // Drilling from a timeline block into an entity detail renders a parent-back breadcrumb inside the same sidebar
  const drillHtml = renderToStaticMarkup(createElement(DetailPanelContent, {
    selection: { key: "editor", period: "today" },
    onSelect: () => {},
    parentBack: { label: "仕事 (09:00–10:00)", onBack: () => {} },
    pinned: true,
    categories: [],
    onChanged: async () => {},
    detail: "loading",
  }));
  assert.match(drillHtml, /← 仕事 \(09:00–10:00\) に戻る/);
  assert.match(drillHtml, />選択解除<\/button>/);
});
