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
  const { readBootCutoffHour } = await vite.ssrLoadModule("/src/api.ts");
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
    assert.equal(readBootCutoffHour(), boot ? 4 : 0);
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

  // Interactive zoom controls and full-day minimap bar render cleanly inside ActivityTimelinePanel
  assert.match(panelHtml, /aria-label="表示倍率"/);
  assert.match(panelHtml, />全体<\/button>/);
  assert.match(panelHtml, />100%<\/button>/);
  assert.match(panelHtml, /class="tl-minimap-bar/);
});

test("zoom-linked consolidation merges fragmented switches at standard zoom, unpacks when zoomed in, and week view highlights apps", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());

  const {
    buildAccentStripeBackground,
    computeActiveHourRange,
    computeDayTopApps,
    computeFitPxPerHour,
    computeRangeZoomTarget,
    computeTimeGridMarks,
    computeWheelZoomPxPerHour,
    consolidateTimelineBlocks,
    findMatchingDisplayBlock,
  } = await vite.ssrLoadModule("/src/components/timeline/timelineLayout.ts");
  const { TimelineCanvasDay } = await vite.ssrLoadModule("/src/components/timeline/TimelineCanvasDay.tsx");
  const { TimelineCanvasWeek } = await vite.ssrLoadModule("/src/components/timeline/TimelineCanvasWeek.tsx");
  const { TimelineBlockInspector } = await vite.ssrLoadModule("/src/components/timeline/TimelineBlockInspector.tsx");

  const dayStart = Date.parse("2026-12-14T04:00:00+09:00");
  assert.deepEqual(computeActiveHourRange(0, []), { startHourOffset: 8, endHourOffset: 21 });
  assert.deepEqual(computeActiveHourRange(dayStart, [], null, 4), { startHourOffset: 4, endHourOffset: 17 });
  const atMin = (m) => dayStart + m * 60_000;
  const mkBlock = (key, startMin, endMin, catId, catName, catColor, appKey, appName) => ({
    id: key,
    block_key: key,
    logical_date: "2026-12-14",
    kind: "activity",
    start_at: atMin(startMin),
    end_at: atMin(endMin),
    duration_sec: (endMin - startMin) * 60,
    start_label: `${String(4 + Math.floor(startMin / 60)).padStart(2, "0")}:${String(startMin % 60).padStart(2, "0")}`,
    end_label: `${String(4 + Math.floor(endMin / 60)).padStart(2, "0")}:${String(endMin % 60).padStart(2, "0")}`,
    category_id: catId,
    category_name: catName,
    category_color: catColor,
    title: appName,
    primary_entity_key: appKey,
    primary_entity_name: appName,
    primary_brand_color: catColor,
    secondary_entity_name: null,
    devices: ["windows"],
    is_current: false,
    switch_count: 1,
    items: [{
      entity_key: appKey,
      display_name: appName,
      entity_type: "app",
      category_id: catId,
      category_name: catName,
      category_color: catColor,
      brand_color: catColor,
      duration_sec: (endMin - startMin) * 60,
      share_pct: 100,
      session_count: 1,
      detail_title: null,
      url: null,
      devices: ["windows"],
    }],
    visits: [],
    steps: [{
      id: `step:${key}`,
      start_at: atMin(startMin),
      end_at: atMin(endMin),
      start_label: `${String(4 + Math.floor(startMin / 60)).padStart(2, "0")}:${String(startMin % 60).padStart(2, "0")}`,
      end_label: `${String(4 + Math.floor(endMin / 60)).padStart(2, "0")}:${String(endMin % 60).padStart(2, "0")}`,
      duration_sec: (endMin - startMin) * 60,
      entity_key: appKey,
      display_name: appName,
      entity_type: "app",
      brand_color: catColor,
      detail_title: null,
      url: null,
      device: "windows",
    }],
  });

  // 09:00-09:20 rapid multi-category switching (5 x 4-min blocks)
  // 09:20-09:30 idle break
  // 09:30-10:15 long work block (45m)
  // 10:15-10:55 long entertainment block (40m)
  const rawBlocks = [
    mkBlock("b1", 300, 304, "work", "仕事・開発", "#4154B3", "vscode", "VS Code"),
    mkBlock("b2", 304, 308, "research", "調査・学習", "#0D9488", "claude", "Claude"),
    mkBlock("b3", 308, 312, "social", "コミュニケーション", "#7C5CFA", "slack", "Slack"),
    mkBlock("b4", 312, 316, "work", "仕事・開発", "#4154B3", "vscode", "VS Code"),
    mkBlock("b5", 316, 320, "other", "その他", "#64748B", "explorer", "エクスプローラー"),
    {
      id: "idle1",
      block_key: "idle1",
      logical_date: "2026-12-14",
      kind: "idle",
      start_at: atMin(320),
      end_at: atMin(330),
      duration_sec: 600,
      start_label: "09:20",
      end_label: "09:30",
      category_id: "idle",
      category_name: "離席・休憩",
      category_color: "#94A3B8",
      title: "離席",
      primary_entity_key: null,
      primary_entity_name: "離席",
      primary_brand_color: "#94A3B8",
      secondary_entity_name: null,
      devices: ["windows"],
      is_current: false,
      switch_count: 0,
      items: [],
      visits: [],
      steps: [],
    },
    mkBlock("b6", 330, 375, "work", "仕事・開発", "#4154B3", "vscode", "VS Code"),
    mkBlock("b7", 375, 415, "entertainment", "エンタメ・SNS", "#E85D3F", "youtube", "YouTube"),
  ];

  // Standard Day zoom (76 px/h): the 5 rapid 4-min blocks consolidate into 1 card, while
  // the idle boundary and the two long distinct sessions (45m work, 40m entertainment) stay separate
  const atStandard = consolidateTimelineBlocks(rawBlocks, 76, {
    mode: "day",
    mutedCategories: new Set(),
  });
  assert.equal(atStandard.length, 4);
  assert.equal(atStandard[0].isConsolidated, true);
  assert.equal(atStandard[0].sourceBlocks.length, 5);
  assert.equal(atStandard[0].categoryBreakdown.length, 4);
  assert.equal(atStandard[0].items[0].display_name, "VS Code");
  const stripe = buildAccentStripeBackground(atStandard[0].categoryBreakdown, "#4154B3");
  assert.match(stripe, /^linear-gradient\(to bottom,/);
  // Display correction applies to each segment independently; the tint and saved color stay unchanged.
  const workAccent = buildAccentStripeBackground([], "#4154B3");
  assert.notEqual(workAccent, "#4154B3");
  assert.equal(atStandard[0].category_color, "#4154B3");
  assert.ok(stripe.includes(`${workAccent} 0.0% 40.0%`));
  assert.ok(stripe.includes(`${buildAccentStripeBackground([], "#0D9488")} 40.0% 60.0%`));
  assert.equal(atStandard[1].kind, "idle");
  assert.equal(atStandard[2].isConsolidated, false);
  assert.equal(atStandard[2].block_key, "b6");
  assert.equal(atStandard[3].isConsolidated, false);
  assert.equal(atStandard[3].block_key, "b7");

  // High zoom (300 px/h): all 5 fragmented blocks unpack cleanly into individual blocks
  const atHighZoom = consolidateTimelineBlocks(rawBlocks, 300, {
    mode: "day",
    mutedCategories: new Set(),
  });
  assert.equal(atHighZoom.length, rawBlocks.length);
  assert.equal(atHighZoom.every((b) => !b.isConsolidated), true);

  // Selection stays synced across zoom consolidation and unpacking
  const consolidatedKey = atStandard[0].block_key;
  const sourceKeys = atStandard[0].sourceBlocks.map((b) => b.block_key);
  const unpackedMatch = findMatchingDisplayBlock(atHighZoom, consolidatedKey, sourceKeys);
  assert.ok(unpackedMatch);
  const repackedMatch = findMatchingDisplayBlock(atStandard, "b2");
  assert.equal(repackedMatch?.block_key, consolidatedKey);

  // Category muting never merges muted blocks with active unmuted blocks
  const withMutedSocial = consolidateTimelineBlocks(rawBlocks.slice(0, 5), 76, {
    mode: "day",
    mutedCategories: new Set(["social"]),
  });
  assert.equal(withMutedSocial.some((b) => b.category_id === "social" && b.sourceBlocks.length === 1), true);

  // Adaptive time grid marks, fit scale, and range zoom math
  const fitPx = computeFitPxPerHour(540, 12, 38, "day");
  assert.ok(fitPx >= 40 && fitPx <= 43);
  const zoomTarget = computeRangeZoomTarget({
    rangeStartMs: atMin(300),
    rangeEndMs: atMin(360),
    visibleStartMs: atMin(240),
    visibleEndMs: atMin(720),
    viewportHeight: 500,
    topPadding: 14,
    mode: "day",
  });
  assert.equal(zoomTarget.pxPerHour, 420);
  assert.ok(zoomTarget.scrollTop > 0);
  assert.ok(computeTimeGridMarks(4, 4, 16, 300).some((m) => m.level === "five"));
  assert.ok(computeTimeGridMarks(4, 4, 16, 150).some((m) => m.level === "quarter"));
  assert.equal(computeTimeGridMarks(4, 4, 16, 36).some((m) => m.level === "half"), false);

  // Fine-grained Ctrl+Wheel zoom: 1 mouse wheel notch (-100px) zooms ~8%, and small pinch steps never stall
  const oneNotchIn = computeWheelZoomPxPerHour(76, -100, 0, "day");
  assert.ok(oneNotchIn > 81 && oneNotchIn < 84, `expected ~82.3 px/h, got ${oneNotchIn}`);
  const oneNotchOut = computeWheelZoomPxPerHour(76, 100, 0, "day");
  assert.ok(oneNotchOut > 69 && oneNotchOut < 72, `expected ~70.2 px/h, got ${oneNotchOut}`);
  const tinyPinchIn = computeWheelZoomPxPerHour(30, -4, 0, "day");
  assert.ok(tinyPinchIn > 30, `expected smooth pinch progression, got ${tinyPinchIn}`);

  // Day top apps aggregation & App-First Week view rendering
  const topApps = computeDayTopApps(rawBlocks, 4);
  assert.equal(topApps[0].display_name, "VS Code");
  assert.equal(topApps[1].display_name, "YouTube");

  const weekVm = {
    week_range_label: "12月14日 〜 12月20日",
    week_start_date: "2026-12-14",
    week_end_date: "2026-12-20",
    time_zone: "Asia/Tokyo",
    day_cutoff_hour: 4,
    as_of_ms: atMin(420),
    week_total_sec: 6300,
    categories: [],
    days: [
      {
        logical_date: "2026-12-14",
        day_short: "月",
        day_number: 14,
        is_today: true,
        start_at: dayStart,
        end_at: dayStart + 86_400_000,
        active_sec: 6300,
        blocks: rawBlocks,
      },
    ],
  };

  const weekHtml = renderToStaticMarkup(createElement(TimelineCanvasWeek, {
    data: weekVm,
    mutedCategories: new Set(),
    showIdle: true,
    selectedBlockKey: null,
    onSelectBlock: () => {},
    onJumpToDay: () => {},
  }));
  // Week header shows daily top-apps dock and week blocks display app names (VS Code / YouTube) with multi-color stripe
  assert.match(weekHtml, /class="tl-week-day-apps"/);
  assert.match(weekHtml, /class="tl-week-block-title">VS Code</);
  assert.match(weekHtml, /class="tl-week-block-extra tabular">\+3</);
  assert.match(weekHtml, /--blk-stripe:linear-gradient\(to bottom,/);
  assert.ok(weekHtml.includes(`--blk-color:#4154B3;--blk-stripe:${stripe}`));
  assert.match(weekHtml, /class="tl-week-block-title">YouTube</);

  // When zoomed in on Week view, taller consolidated blocks reveal secondary app icons inline
  const weekZoomedHtml = renderToStaticMarkup(createElement(TimelineCanvasWeek, {
    data: weekVm,
    mutedCategories: new Set(),
    showIdle: true,
    customPxPerHour: 120,
    selectedBlockKey: null,
    onSelectBlock: () => {},
    onJumpToDay: () => {},
  }));
  assert.match(weekZoomedHtml, /class="tl-week-block-icons"/);

  // High-zoom Day view fills tall blocks with all steps that fit without an arbitrary 7-step cap
  const twelveSteps = Array.from({ length: 12 }, (_, idx) => ({
    id: `step:tall:${idx}`,
    start_at: atMin(300 + idx * 5),
    end_at: atMin(305 + idx * 5),
    start_label: `09:${String(idx * 5).padStart(2, "0")}`,
    end_label: `09:${String((idx + 1) * 5).padStart(2, "0")}`,
    duration_sec: 300,
    entity_key: idx % 2 === 0 ? "vscode" : "claude",
    display_name: idx % 2 === 0 ? "VS Code" : "Claude",
    entity_type: "app",
    brand_color: idx % 2 === 0 ? "#4154B3" : "#0D9488",
    detail_title: `Task ${idx + 1}`,
    url: null,
    device: "windows",
  }));
  const multiStepBlock = {
    ...atStandard[0],
    start_at: atMin(300),
    end_at: atMin(360),
    duration_sec: 3600,
    steps: twelveSteps,
  };
  const dayHighZoomHtml = renderToStaticMarkup(createElement(TimelineCanvasDay, {
    data: {
      logical_date: "2026-12-14",
      date_subtitle: "2026年12月14日（月）",
      time_zone: "Asia/Tokyo",
      day_cutoff_hour: 4,
      start_at: dayStart,
      end_at: dayStart + 86_400_000,
      as_of_ms: atMin(420),
      is_today: true,
      active_sec: 3600,
      windows_sec: 3600,
      android_sec: 0,
      pause_state: { is_paused: false, pause_started_at: null, pause_until: null },
      categories: [],
      blocks: [multiStepBlock],
      summary: { total_tracked_sec: 3600, total_idle_sec: 0, active_block_count: 1, start_label: "09:00", end_label: "10:00", category_donut: [], top_entities: [] },
    },
    mutedCategories: new Set(),
    showIdle: true,
    customPxPerHour: 320,
    selectedBlockKey: null,
    onSelectBlock: () => {},
  }));
  assert.match(dayHighZoomHtml, /class="tl-cal-inline-steps"/);
  // At 11:00 the time badge replaces only the colliding gutter label.
  assert.match(dayHighZoomHtml, /class="tl-now-pill tabular">11:00</);
  assert.doesNotMatch(dayHighZoomHtml, /class="tl-hour-label tabular">11:00</);
  assert.match(dayHighZoomHtml, /class="tl-hour-label tabular">10:00</);
  assert.match(dayHighZoomHtml, /Task 12/);
  assert.doesNotMatch(dayHighZoomHtml, /件の切替/);
  assert.doesNotMatch(dayHighZoomHtml, /tl-gutter-zoom-hit|tl-cal-zoom-btn|ダブルクリックで展開/);
  assert.doesNotMatch(weekHtml, /tl-gutter-zoom-hit/);

  // Consolidated block inspector displays multi-category breakdown without block-zoom button
  const consolidatedInspHtml = renderToStaticMarkup(createElement(TimelineBlockInspector, {
    block: atStandard[0],
    onClearSelection: () => {},
  }));
  assert.match(consolidatedInspHtml, /5統合/);
  assert.match(consolidatedInspHtml, /class="tl-insp-cat-breakdown"/);
  assert.doesNotMatch(consolidatedInspHtml, /tl-insp-zoom-btn/);
});
