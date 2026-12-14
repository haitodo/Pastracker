import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("the timeline keeps a resizable detail sidebar with a placeholder until a block is selected", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { ActivityTimelinePanel } = await vite.ssrLoadModule("/src/components/ActivityTimelinePanel.tsx");
  const { TimelineBlockInspector } = await vite.ssrLoadModule("/src/components/timeline/TimelineBlockInspector.tsx");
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
  const panelProps = {
    dayCutoffHour: 4, scope: "all", sidebarWidth: 460, defaultSidebarWidth: 460,
  };
  const day = {
    logical_date: "2026-12-12", time_zone: "Asia/Tokyo", day_cutoff_hour: 4,
    start_at: start - 5 * 3_600_000, as_of_ms: block.end_at, active_sec: 3600,
    is_today: true, pause_state: { is_paused: false }, categories: [], blocks: [block],
    summary: { category_donut: [], top_entities: [] },
  };
  for (const initialDayVm of [null, day]) {
    const calendar = renderToStaticMarkup(createElement(ActivityTimelinePanel, {
      ...panelProps, initialDayVm,
    }));
    assert.match(calendar, initialDayVm ? /仕事/ : /読み込み中/);
    assert.match(calendar, /role="separator"[^>]*aria-valuenow="460"/);
    assert.match(calendar, /<aside\b[^>]*aria-label="ブロック詳細"[^>]*>.*ブロックが選択されていません.*<\/aside>/s);
    assert.doesNotMatch(calendar, /サマリー|重ねて広げる|選択解除|作業メモ/);
  }

  const details = renderToStaticMarkup(createElement(TimelineBlockInspector, {
    block, onClearSelection: () => {},
  }));
  assert.match(details, /作業メモ/);
  assert.match(details, />選択解除<\/button>/);
  assert.doesNotMatch(details, /サマリー|重ねて広げる|サイドバーを閉じる/);
});
