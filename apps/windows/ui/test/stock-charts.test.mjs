import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("stock chart math computes clean duration scales, linear paths, stats, and dates", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());

  const math = await vite.ssrLoadModule("/src/components/stockChartMath.ts");

  // Nice duration ceilings divide cleanly into half ticks
  assert.equal(math.computeNiceDurationMax(0), 3600);
  assert.equal(math.computeNiceDurationMax(1500), 1800); // 25m -> 30m ceiling
  assert.equal(math.computeNiceDurationMax(3600), 5400); // 1h + 10% headroom -> 1h30m
  assert.equal(math.computeNiceDurationMax(6400), 7200); // ~1h46m -> 2h

  assert.equal(math.formatAxisDuration(0), "0m");
  assert.equal(math.formatAxisDuration(45), "45s");
  assert.equal(math.formatAxisDuration(1800), "30m");
  assert.equal(math.formatAxisDuration(3600), "1h");
  assert.equal(math.formatAxisDuration(5400), "1h30m");

  // Multi-point geometry produces valid linear M/L paths and closed Z area
  const series = [1800, 2400, 1200, 3600, 3000];
  const geo = math.buildChartGeometry(
    series,
    112,
    28,
    { top: 4, right: 6, bottom: 4, left: 3 },
    { compressSparklineFloor: true },
  );
  assert.equal(geo.hasActivity, true);
  assert.equal(geo.points.length, 5);
  assert.ok(geo.linePath.startsWith("M "));
  assert.ok(geo.areaPath.endsWith(" Z"));
  assert.ok(!geo.linePath.includes("NaN"));
  assert.ok(!geo.areaPath.includes("NaN"));
  assert.equal(geo.lastPoint.index, 4);
  assert.equal(geo.lastPoint.value, 3000);
  // Peak point is strictly higher (smaller y) than lowest point
  assert.ok(geo.points[3].y < geo.points[2].y);

  // Single-point, all-zero, and empty edge cases never produce NaN
  const single = math.buildChartGeometry([120], 112, 28, { top: 4, right: 6, bottom: 4, left: 3 });
  assert.equal(single.hasActivity, true);
  assert.equal(single.points.length, 1);
  assert.ok(single.linePath.includes(" L "));
  assert.ok(!single.linePath.includes("NaN"));

  const allZero = math.buildChartGeometry([0, 0, 0, 0], 112, 28, { top: 4, right: 6, bottom: 4, left: 3 });
  assert.equal(allZero.hasActivity, false);
  assert.equal(allZero.areaPath, "");
  assert.equal(allZero.lastPoint.y, 24);

  const empty = math.buildChartGeometry([], 112, 28, { top: 4, right: 6, bottom: 4, left: 3 });
  assert.equal(empty.points.length, 0);
  assert.equal(empty.lastPoint, null);

  // Trend stats & half-over-half momentum
  const stats = math.computeTrendStats([600, 600, 1200, 1200]);
  assert.equal(stats.totalSec, 3600);
  assert.equal(stats.activeDays, 4);
  assert.equal(stats.maxSec, 1200);
  assert.equal(stats.latestSec, 1200);
  assert.equal(stats.avgActiveSec, 900);
  assert.equal(stats.momentumPct, 100);

  // Trailing dates & nearest point snapping
  const dates = math.buildSeriesDates(3, "2026-12-15");
  assert.deepEqual(dates, ["2026-12-13", "2026-12-14", "2026-12-15"]);
  assert.equal(math.formatShortMonthDay("2026-12-08"), "12/8");
  assert.equal(math.formatShortDateWithWeekdayJa("2026-12-15"), "12/15（火）");
  assert.equal(math.findNearestPointIndex(geo.points[2].x + 1, geo.points), 2);
});

test("StockSparkline and StockTrendChart render area gradient, linear path, terminal dot, and axis controls", async (t) => {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());

  const { StockSparkline, StockTrendChart } = await vite.ssrLoadModule("/src/components/StockTrendChart.tsx");
  const { AppsSitesView } = await vite.ssrLoadModule("/src/views/AppsSitesView.tsx");
  const { DetailInspector } = await vite.ssrLoadModule("/src/components/DetailInspector.tsx");

  const spark14 = [1200, 1800, 900, 2100, 1500, 600, 300, 1900, 2400, 2200, 1600, 2800, 3100, 2700];
  const sparkHtml = renderToStaticMarkup(createElement(StockSparkline, {
    values: spark14,
    selected: true,
  }));
  assert.match(sparkHtml, /class="stock-sparkline is-selected"/);
  assert.match(sparkHtml, /<linearGradient\b[^>]*id="spg-/);
  assert.match(sparkHtml, /class="stock-area"/);
  assert.match(sparkHtml, /class="stock-spark-line"/);
  assert.match(sparkHtml, /class="stock-dot-halo"/);
  assert.match(sparkHtml, /class="stock-dot-core"/);
  assert.doesNotMatch(sparkHtml, /NaN/);

  const emptySparkHtml = renderToStaticMarkup(createElement(StockSparkline, {
    values: [0, 0, 0, 0, 0, 0, 0],
  }));
  assert.match(emptySparkHtml, /is-empty/);
  assert.match(emptySparkHtml, /stock-dot-muted/);
  assert.doesNotMatch(emptySparkHtml, /class="stock-area"/);

  const series30 = Array.from({ length: 30 }, (_, i) => ((i * 7) % 11) * 420 + 600);
  const trendHtml = renderToStaticMarkup(createElement(StockTrendChart, {
    values: series30,
    activeDays30d: 30,
    avgDaily30dSec: 2700,
    anchorDate: "2026-12-15",
    entityResetKey: "windows:exe:secret-key-should-not-leak",
  }));
  assert.match(trendHtml, /過去30日間の推移/);
  assert.match(trendHtml, />7日<\/button>/);
  assert.match(trendHtml, />14日<\/button>/);
  assert.match(trendHtml, />30日<\/button>/);
  assert.match(trendHtml, /<linearGradient\b[^>]*id="dtg-/);
  assert.match(trendHtml, /class="stock-detail-line"/);
  assert.match(trendHtml, /class="stock-avg-line"/);
  assert.match(trendHtml, /class="stock-dot-core"/);
  assert.match(trendHtml, />今日<\/text>/);
  assert.match(trendHtml, />11\/16<\/text>/);
  assert.match(trendHtml, />0m<\/text>/);
  assert.doesNotMatch(trendHtml, /secret-key-should-not-leak/);
  assert.doesNotMatch(trendHtml, /NaN/);

  // Integration check inside AppsSitesView and DetailInspector
  const item = {
    rank: 1,
    key: "github.com",
    display_name: "GitHub",
    entity_type: "website",
    category: "productivity",
    brand_color: "#24292f",
    duration_sec: 5400,
    share_pct: 60,
    visits: 18,
    devices: ["windows"],
    sparkline_14d: spark14,
  };
  const appsHtml = renderToStaticMarkup(createElement(AppsSitesView, {
    data: {
      period_label: "今週",
      total_items: 1,
      total_sec: 5400,
      productivity_sec: 5400,
      social_sec: 0,
      entertainment_sec: 0,
      other_sec: 0,
      items: [item],
    },
    period: "week",
    selectedKey: "github.com",
    onChangePeriod: () => {},
    onSelectEntity: () => {},
  }));
  assert.match(appsHtml, /class="stock-sparkline is-selected"/);
  assert.doesNotMatch(appsHtml, /<polyline\b/);

  const detailHtml = renderToStaticMarkup(createElement(DetailInspector, {
    detail: {
      key: "github.com",
      display_name: "GitHub",
      entity_type: "website",
      category: "productivity",
      brand_color: "#24292f",
      today_sec: 2700,
      week_sec: 5400,
      all_time_sec: 48000,
      visits_total: 42,
      last_30d_sec: series30,
      active_days_30d: 30,
      avg_daily_30d_sec: 1600,
      recent_pages: [],
    },
    period: "week",
    dayCutoffHour: 4,
    onChangePeriod: () => {},
    onRename: async () => {},
    onUpdate: () => {},
  }));
  assert.match(detailHtml, /class="stock-chart-card"/);
  assert.match(detailHtml, /class="stock-detail-line"/);
  assert.match(detailHtml, /class="stock-dot-core"/);
});
