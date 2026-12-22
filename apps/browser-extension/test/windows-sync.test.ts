import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectionMode } from "../src/connection";
import {
  idbAddPausedInterval, idbAssignBatch, idbGetKv, idbListPending, idbPendingCount, idbPutPending,
} from "../src/idb";

const cloud = {
  ingest_endpoint: "https://example.invalid",
  ingest_token: "test-token",
  e2ee_master_key: "test passphrase",
};

async function startWorker(initial?: Record<string, unknown>, database = new IDBFactory()) {
  vi.resetModules();
  vi.stubGlobal("indexedDB", database);
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  let settings = initial;
  const alarms = new Map();
  const listeners = new Map();
  const listen = (name: string) => ({ addListener: (fn: Function) => listeners.set(name, fn) });
  const send = vi.fn((_host, payload, reply) => reply({
    ok: true, host_version: "0.1.0", accepted_count: payload.records?.length ?? 0,
  }));
  const request = vi.fn(async (_url, init) => {
    const body = JSON.parse(init.body);
    return { ok: true, json: async () => ({
      batch_id: body.batch_id, accepted_count: body.records.length, status: "committed",
    }) };
  });
  vi.stubGlobal("fetch", request);
  const history = {
    search: vi.fn(async () => []),
    getVisits: vi.fn(async () => []),
  };
  const getLastFocused = vi.fn(async (): Promise<Partial<chrome.windows.Window> | null> => null);
  vi.stubGlobal("chrome", {
    storage: { local: {
      get: async () => ({ pastracker_settings: structuredClone(settings) }),
      set: async (update) => { settings = structuredClone(update.pastracker_settings); },
    } },
    runtime: {
      onInstalled: listen("install"), onStartup: listen("startup"),
      onMessage: listen("message"), sendNativeMessage: send,
    },
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
    alarms: {
      onAlarm: listen("alarm"),
      create: (name, spec) => alarms.set(name, spec),
      clear: (name) => alarms.delete(name),
      get: (name) => alarms.get(name),
    },
    history,
    idle: { setDetectionInterval: vi.fn(), onStateChanged: listen("idle") },
    tabs: {
      query: async () => [], onActivated: listen("activate"), onUpdated: listen("update"),
      onRemoved: listen("remove"),
    },
    windows: { onFocusChanged: listen("focus"), getLastFocused },
  });
  await import("../src/background");
  const message = (type: string, fields?: object) =>
    new Promise<any>((reply) => listeners.get("message")({ type, fields }, {}, reply));
  // An empty key preview runs behind all previously enqueued events without a host request.
  const event = async (name: string, data?: object) => {
    listeners.get(name)(data);
    await message("GET_KEY_ID");
  };
  const installWithTab = async () => {
    getLastFocused.mockResolvedValueOnce({
      focused: true,
      tabs: [{ active: true, id: 1, windowId: 2, url: "https://example.org/" } as chrome.tabs.Tab],
    });
    await event("install");
  };
  return { send, request, history, event, installWithTab, message, alarms, settings: () => settings };
}

function visit(id: number) {
  const record_id = String(id);
  return {
    record_id, kind: "web_visit", assigned_batch_id: null, timestamp_ms: 1000,
    payload: { record_id, kind: "web_visit", visited_at: 1000, url: "https://example.org/", domain: "example.org" },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Windows browser integration", () => {
  it("normalizes known variants before queuing, preserving product, query, mode and page changes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 5, 1, 12));
    const app = await startWorker();
    const start = Date.now() - 45_000;
    const urls = [
      "https://www.amazon.co.jp/widget/dp/B012345678/ref=sr_1_2?sr=1-2",
      "https://www.amazon.co.jp/widget/dp/B012345678/ref=sr_1_2?sr=1-2&th=1",
      "https://www.amazon.co.jp/dp/B012345679?th=1",
      "https://www.google.com/search?biw=100&q=a",
      "https://www.google.com/search?q=a&biw=120&dpr=2",
      "https://www.google.com/search?q=a&udm=2",
      "https://www.google.com/search?q=b&udm=2",
      "https://direct.sanwa.co.jp/outlet/123?page=3",
      "https://direct.sanwa.co.jp/outlet/123?page=5",
    ];
    app.history.search.mockResolvedValueOnce(urls.map(url => ({ url, title: "Same title" })));
    app.history.getVisits.mockImplementation(async ({url}) => {
      const n = urls.indexOf(url);
      return [{ visitId: String(100 + n), visitTime: start + 1000 * n, isLocal: true }];
    });
    await app.event("install");
    const rows = app.send.mock.calls[0][1].records.sort((a, b) => a.visited_at - b.visited_at);
    expect(rows.map(r => r.url)).toEqual([
      "https://www.amazon.co.jp/dp/B012345678", "https://www.amazon.co.jp/dp/B012345679",
      "https://www.google.com/search?q=a", ...urls.slice(5),
    ]);
  });

  it.each([undefined, 6])("starts a new visit at midnight by default or at the Windows cutoff (%s)", async (cutoff) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const boundary = new Date(2026, 5, 1, cutoff ?? 0).getTime();
    vi.setSystemTime(boundary);
    const app = await startWorker();
    app.send.mockImplementation((_name, payload, reply) => reply({
      ok: true, accepted_count: payload.records.length, day_cutoff_hour: cutoff,
    }));
    app.history.search.mockResolvedValue([{ url: "https://example.org/page" }]);
    app.history.getVisits.mockResolvedValue([
      { visitId: "1", visitTime: boundary - 10000, isLocal: true },
      { visitId: "2", visitTime: boundary, isLocal: true },
    ]);
    await app.event("install");
    vi.setSystemTime(boundary + 10000);
    await app.message("SYNC_NOW");
    expect(app.send.mock.calls.map(c => c[1].records[0].origin_visit_id)).toEqual(["1", "2"]);
  });

  it("collapses adjacent sanitized reloads within 15m in time order, keeping revisits, origins and pauses", async () => {
    const app = await startWorker({ synced_history_policy: "record_tagged" });
    const start = Date.now() - 2_400_000;
    const hit = (id: number, offset: number, isLocal = true) =>
      ({ visitId: String(id), visitTime: start + offset, isLocal });
    await idbAddPausedInterval({ start_at: start + 8_000, end_at: start + 10_000 });
    app.history.search.mockResolvedValueOnce([
      { url: "https://example.org/a#section", title: "Article" },
      { url: "https://example.org/b" },
      { url: "https://example.org/a?utm_source=ad" },
    ]);
    app.history.getVisits
      .mockResolvedValueOnce([
        hit(10, 1_812_001), hit(9, 912_000), hit(8, 12_000), hit(7, 9_000),
        hit(6, 6_000), hit(5, 5_000, false), hit(4, 4_000), hit(2, 2_000),
      ])
      .mockResolvedValueOnce([hit(3, 3_000)])
      .mockResolvedValueOnce([hit(1, 1_000)]);
    await app.event("install");
    const rows = app.send.mock.calls[0][1].records.sort((a, b) => a.visited_at - b.visited_at);
    expect(rows.map((r) => r.origin_visit_id)).toEqual(["1", "3", "4", "5", "6", "8", "10"]);
    expect(rows[0]).toMatchObject({ url: "https://example.org/a", title: "Article" });
    expect(rows[3].origin_kind).toBe(1);
  });

  it("retains the last observation across worker restarts, ACKs and empty scans", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const db = new IDBFactory();
    const start = Date.now();
    const url = "https://example.org/article";
    const read = async (app: Awaited<ReturnType<typeof startWorker>>, seconds: number, times: number[]) => {
      vi.setSystemTime(start + seconds * 1_000 + 5_000);
      app.history.search.mockResolvedValueOnce([{ url }]);
      app.history.getVisits.mockResolvedValueOnce(times.map((t) => ({
        visitId: String(t), visitTime: start + t * 1_000, isLocal: true,
      })));
      return (await app.message("SYNC_NOW")).synced;
    };
    const app = await startWorker({ ...cloud, connection_mode: "cloud_only" }, db);
    expect(await read(app, 10, [0, 10])).toBe(1);
    expect(await idbPendingCount()).toBe(0);
    expect(JSON.stringify(await idbGetKv("history_visit_tail"))).not.toContain(url);
    const restarted = await startWorker(app.settings(), db);
    expect(await read(restarted, 25, [0, 10])).toBe(0);
    expect(await read(restarted, 30, [])).toBe(0);
    // 14m59s (899s) after t=10 -> within 15m uninterrupted window -> collapsed!
    expect(await read(restarted, 910, [909])).toBe(0);
    expect(restarted.request).not.toHaveBeenCalled();
    // 15m01s (901s) after t=909 -> new visit!
    expect(await read(restarted, 1820, [1810])).toBe(1);
    expect(restarted.request).toHaveBeenCalledTimes(1);
    const body = JSON.parse(restarted.request.mock.calls[0][1].body);
    expect(body.records[0]).toMatchObject({ kind: "web_visit", origin_visit_id: "1810" });
    expect(JSON.stringify(body)).not.toContain(url);
    // >30m after t=1810 -> both tail and recent reload digests expire and are purged
    expect(await read(restarted, 3700, [])).toBe(0);
    expect(await idbGetKv("history_visit_tail")).toBeNull();
  });

  it("suppresses Memory Saver reloads within 30m, drops auto_subframe, and preserves intentional revisits", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const db = new IDBFactory();
    const base = new Date(2026, 5, 1, 10, 0, 0).getTime();
    vi.setSystemTime(base + 40 * 60_000);
    const app = await startWorker({ ...cloud, connection_mode: "cloud_only" }, db);
    const urlA = "https://example.org/doc";
    const urlB = "https://example.org/other";
    const urlIframe = "https://ads.example.org/embed";
    app.history.search.mockResolvedValueOnce([
      { url: urlA, title: "Doc" },
      { url: urlB, title: "Other" },
      { url: urlIframe, title: "Embed" },
    ]);
    app.history.getVisits.mockImplementation(async ({ url }) => {
      if (url === urlA) {
        return [
          { visitId: "1", visitTime: base + 0, isLocal: true, transition: "link" },
          // Memory Saver reload of tab A 20m later after visiting B -> suppressed!
          { visitId: "3", visitTime: base + 20 * 60_000, isLocal: true, transition: "reload" },
          // Intentional link click back to A 22m later -> preserved!
          { visitId: "5", visitTime: base + 22 * 60_000, isLocal: true, transition: "link" },
        ];
      }
      if (url === urlB) {
        return [
          { visitId: "2", visitTime: base + 5 * 60_000, isLocal: true, transition: "link" },
          { visitId: "4", visitTime: base + 21 * 60_000, isLocal: true, transition: "link" },
        ];
      }
      return [{ visitId: "9", visitTime: base + 6 * 60_000, isLocal: true, transition: "auto_subframe" }];
    });
    await app.event("install");
    const pending = (await idbListPending()).sort((a, b) => a.timestamp_ms - b.timestamp_ms);
    expect(pending.map((r) => r.payload.origin_visit_id)).toEqual(["1", "2", "4", "5"]);

    // Across worker restart: reload of B within 30m is suppressed; reload of A after 35m is recorded
    const restarted = await startWorker(app.settings(), db);
    vi.setSystemTime(base + 65 * 60_000);
    restarted.history.search.mockResolvedValueOnce([{ url: urlA }, { url: urlB }]);
    restarted.history.getVisits.mockImplementation(async ({ url }) => {
      if (url === urlB) {
        return [{ visitId: "6", visitTime: base + 45 * 60_000, isLocal: true, transition: "reload" }];
      }
      return [{ visitId: "7", visitTime: base + 58 * 60_000, isLocal: true, transition: "reload" }];
    });
    await restarted.message("SYNC_NOW");
    const sent = JSON.parse(restarted.request.mock.calls[0][1].body).records.sort(
      (a: any, b: any) => a.visited_at - b.visited_at,
    );
    expect(sent.map((r: any) => r.origin_visit_id)).toEqual(["1", "2", "4", "5", "7"]);
  });

  it("drops transient redirect hops and immediate SPA rewrites without dropping genuine clicks or paging", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = new Date(2026, 5, 1, 12, 0, 0).getTime();
    vi.setSystemTime(base + 60_000);
    const app = await startWorker();
    const items = [
      { url: "https://t.co/short123", title: "" },
      { url: "https://blog.example.com/post", title: "Blog Post" },
      { url: "http://docs.example.com/guide", title: "Guide" },
      { url: "https://docs.example.com/guide", title: "Guide" },
      { url: "https://app.example.com/items/42", title: "Item 42" },
      { url: "https://app.example.com/items/42/overview", title: "Item 42" },
      { url: "https://portal.example.com/", title: "Home" },
      { url: "https://portal.example.com/news", title: "News" },
      { url: "https://shop.example.com/catalog", title: "Catalog" },
      { url: "https://shop.example.com/catalog?page=2", title: "Catalog" },
    ];
    app.history.search.mockResolvedValueOnce(items);
    const visitsByUrl: Record<string, any[]> = {
      "https://t.co/short123": [{ visitId: "10", visitTime: base + 1_000, isLocal: true }],
      "https://blog.example.com/post": [{ visitId: "11", visitTime: base + 1_300, referringVisitId: "10", isLocal: true }],
      "http://docs.example.com/guide": [{ visitId: "20", visitTime: base + 5_000, isLocal: true }],
      "https://docs.example.com/guide": [{ visitId: "21", visitTime: base + 5_400, referringVisitId: "20", isLocal: true }],
      "https://app.example.com/items/42": [{ visitId: "30", visitTime: base + 10_000, isLocal: true }],
      "https://app.example.com/items/42/overview": [{ visitId: "31", visitTime: base + 10_400, referringVisitId: "30", isLocal: true }],
      "https://portal.example.com/": [{ visitId: "40", visitTime: base + 15_000, isLocal: true }],
      "https://portal.example.com/news": [{ visitId: "41", visitTime: base + 16_000, referringVisitId: "40", isLocal: true }],
      "https://shop.example.com/catalog": [{ visitId: "50", visitTime: base + 20_000, isLocal: true }],
      "https://shop.example.com/catalog?page=2": [{ visitId: "51", visitTime: base + 20_800, referringVisitId: "50", isLocal: true }],
    };
    app.history.getVisits.mockImplementation(async ({ url }) => visitsByUrl[url] ?? []);
    await app.event("install");
    const rows = app.send.mock.calls[0][1].records.sort((a: any, b: any) => a.visited_at - b.visited_at);
    expect(rows.map((r: any) => r.url)).toEqual([
      "https://blog.example.com/post",
      "https://docs.example.com/guide",
      "https://app.example.com/items/42/overview",
      "https://portal.example.com/",
      "https://portal.example.com/news",
      "https://shop.example.com/catalog",
      "https://shop.example.com/catalog?page=2",
    ]);
  });

  it("canonicalizes Amazon/Google/Bing/YouTube/X variants to identical URLs before collapsing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = new Date(2026, 5, 1, 14, 0, 0).getTime();
    vi.setSystemTime(base + 60_000);
    const app = await startWorker();
    const urls = [
      "https://amazon.co.jp/-/en/Widget/dp/B012345678/ref=pd_rhf?pd_rd_w=1&pf_rd_r=2",
      "https://www.amazon.co.jp/gp/product/B012345678?th=1&content-id=amzn1.sym.1",
      "https://youtu.be/dQw4w9WgXcQ?si=abc&feature=shared",
      "https://m.youtube.com/watch?pp=ygUI&v=dQw4w9WgXcQ&ab_channel=Test",
      "https://google.co.jp/search?udm=2&q=rust&sourceid=chrome&oq=ru",
      "https://www.google.co.jp/search?q=rust&udm=2&biw=1200",
      "https://bing.com/search?q=pastracker&cvid=1&FORM=QBRE&PC=U531",
      "https://www.bing.com/search?q=pastracker&cvid=2&FORM=PERE",
      "https://mobile.twitter.com/rustlang/status/123456/?s=20&t=short",
      "https://x.com/rustlang/status/123456",
    ];
    app.history.search.mockResolvedValueOnce(urls.map((url) => ({ url, title: "Title" })));
    app.history.getVisits.mockImplementation(async ({ url }) => {
      const idx = urls.indexOf(url);
      return [{ visitId: String(200 + idx), visitTime: base + 1_000 * idx, isLocal: true }];
    });
    await app.event("install");
    const rows = app.send.mock.calls[0][1].records.sort((a: any, b: any) => a.visited_at - b.visited_at);
    expect(rows.map((r: any) => r.url)).toEqual([
      "https://www.amazon.co.jp/dp/B012345678",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://www.google.co.jp/search?q=rust&udm=2",
      "https://www.bing.com/search?q=pastracker",
      "https://x.com/rustlang/status/123456",
    ]);
  });

  it("queues one row for a reload storm and records the cursor boundary exactly once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const app = await startWorker({ ...cloud, connection_mode: "cloud_only" });
    const boundary = Date.now() - 5_000;
    const reloads = Array.from({ length: 1000 }, (_, i) => ({
      visitId: String(1000 - i), visitTime: boundary - i - 0.25, isLocal: true,
    }));
    const other = { visitId: "1001", visitTime: boundary, isLocal: true };
    app.history.search.mockResolvedValue([
      { url: "https://example.org/reload" }, { url: "https://example.org/next" },
    ]);
    app.history.getVisits.mockImplementation(async ({ url }) => url.endsWith("/next") ? [other] : reloads);
    await app.event("install");
    const pending = await idbListPending();
    expect(pending.map((row) => row.payload.origin_visit_id)).toEqual(["1"]);
    vi.setSystemTime(Date.now() + 1_000);
    expect((await app.message("SYNC_NOW")).synced).toBe(2);
    const sent = JSON.parse(app.request.mock.calls[0][1].body).records;
    expect(sent.map((row) => row.origin_visit_id).sort()).toEqual(["1", "1001"]);
    vi.setSystemTime(Date.now() + 1_000);
    expect((await app.message("SYNC_NOW")).synced).toBe(0);
    expect(app.request).toHaveBeenCalledTimes(1);
  });

  it("installs with zero settings, imports local visits and reuses the profile ID", async () => {
    const app = await startWorker();
    app.history.search.mockResolvedValueOnce([{ url: "https://example.org/" }]);
    const visitTime = Date.now() - 20_000;
    app.history.getVisits.mockResolvedValueOnce([
      { visitId: "here", visitTime, isLocal: true },
      { visitId: "remote", visitTime, isLocal: false },
    ]);
    await app.event("install");
    const first = app.settings();
    expect(first).toMatchObject({ connection_mode: "local_only", native_connected: true });
    expect(first?.source_id).toMatch(/^[a-f0-9-]{36}$/);
    expect(app.send).toHaveBeenCalledWith("dev.pastracker.nmhost", expect.objectContaining({
      type: "sync_local",
      source_id: first?.source_id,
      records: [expect.objectContaining({ origin_visit_id: "here" })],
    }), expect.any(Function));
    await app.event("startup");
    expect(app.settings()?.source_id).toBe(first?.source_id);
    expect(await idbPendingCount()).toBe(0);
    expect(app.request).not.toHaveBeenCalled();
  });

  it("keeps an unacknowledged session editable until a retry succeeds", async () => {
    const app = await startWorker();
    const row = { ...visit(1), kind: "web_session", payload: { record_id: "1", end_at: 10 } };
    await idbPutPending([row]);
    app.send.mockImplementationOnce((_name, _data, reply) => reply(null));
    await app.event("install");
    expect(app.alarms.has("retry_windows")).toBe(true);
    expect((await idbListPending())[0].assigned_batch_id).toBeNull();
    await idbPutPending([{ ...row, payload: { ...row.payload, end_at: 50 } }]);
    app.alarms.delete("retry_windows");
    await app.event("alarm", { name: "retry_windows" });
    expect(app.send.mock.calls[1][1].records[0].end_at).toBe(50);
    expect(app.settings()).toMatchObject({ native_connected: true, last_error: null });
    expect(await idbPendingCount()).toBe(0);
    expect(app.alarms.has("retry_windows")).toBe(false);
    expect(app.request).not.toHaveBeenCalled();
  });

  it("pins legacy auto to Windows even when the second page fails, and never falls back", async () => {
    const app = await startWorker({ ...cloud, connection_mode: "auto", source_id: "old-profile" });
    await idbPutPending(Array.from({ length: 501 }, (_, i) => visit(i)));
    app.send.mockImplementationOnce((_name, _data, reply) => reply({ ok: true, accepted_count: 500 }))
      .mockImplementation((_name, _data, reply) => reply({ ok: false, error: "offline" }));
    expect(await app.message("SYNC_NOW")).toMatchObject({ synced: 500, error: "offline" });
    expect(app.settings()).toMatchObject({ connection_mode: "local_only", native_connected: false });
    expect(await idbPendingCount()).toBe(1);
    await app.event("startup");
    await app.event("alarm", { name: "sync_batch" });
    await app.message("SYNC_NOW");
    expect(app.request).not.toHaveBeenCalled();
    expect(await idbPendingCount()).toBe(1);
  });

  it("also recognizes earlier pairing after an upgrade or a successful ping", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    expect(connectionMode({ ...cloud, connection_mode: "auto", last_local_sync_at: 100 })).toBe("local_only");
    expect(connectionMode({ ...cloud, connection_mode: "auto", native_host_version: "0.1" })).toBe("local_only");
    const app = await startWorker({ ...cloud, connection_mode: "auto" });
    expect(await app.message("TEST_LOCAL_HOST")).toMatchObject({ ok: true });
    expect(app.settings()?.connection_mode).toBe("local_only");
  });

  it("keeps a never-linked legacy standalone profile working while Windows is unavailable", async () => {
    const app = await startWorker({ ...cloud, connection_mode: "auto" });
    app.send.mockImplementation((_name, _data, reply) => reply(null));
    await app.event("install");
    await idbPutPending([visit(1)]);
    await app.event("alarm", { name: "sync_batch" });
    expect(app.request).toHaveBeenCalledTimes(1);
    expect(app.settings()?.connection_mode).toBe("auto");
    expect(app.alarms.has("retry_windows")).toBe(false);
    expect(await idbPendingCount()).toBe(0);
  });

  it("keeps the active session and alarm if preparing its final row fails", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const app = await startWorker({ ...cloud, connection_mode: "cloud_only" });
    const start = Date.now();
    await app.installWithTab();
    vi.setSystemTime(start + 1000);
    vi.spyOn(crypto.subtle, "digest").mockRejectedValueOnce(new Error("cannot create record ID"));
    await app.event("idle", "locked");
    expect(await idbGetKv("active_web_session")).toMatchObject({ startAt: start });
    expect(app.alarms.has("session_checkpoint")).toBe(true);
    expect(await idbPendingCount()).toBe(0);
    await app.event("idle", "locked");
    expect(await idbGetKv("active_web_session")).toBeNull();
    expect(app.alarms.has("session_checkpoint")).toBe(false);
    expect(await idbListPending()).toMatchObject([{ payload: { start_at: start, end_at: start + 1000 } }]);
  });

  it("retries a lost cloud ACK intact and then sends the final session after a worker restart", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const db = new IDBFactory();
    const app = await startWorker({ ...cloud, connection_mode: "cloud_only" }, db);
    const start = Date.now();
    await app.installWithTab();
    vi.setSystemTime(start + 1000);
    app.request.mockRejectedValueOnce(new Error("offline"));
    expect(await app.message("SYNC_NOW")).toMatchObject({ error: "offline" });
    const original = JSON.parse(app.request.mock.calls[0][1].body);
    vi.setSystemTime(start + 2000);
    app.request.mockRejectedValueOnce(new Error("offline"));
    expect(await app.message("SYNC_NOW")).toMatchObject({ error: "offline" });
    vi.setSystemTime(start + 3000);
    await app.event("idle", "locked");
    expect(await idbGetKv("active_web_session")).toBeNull();
    const restarted = await startWorker(app.settings(), db);
    expect(await restarted.message("SYNC_NOW")).toMatchObject({ synced: 2 });
    const [retry, final] = restarted.request.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(retry.batch_id).toBe(original.batch_id);
    expect(final.batch_id).not.toBe(original.batch_id);
    const record_id = original.records[0].record_id;
    expect(retry.records).toMatchObject([{ record_id, end_at: start + 1000 }]);
    expect(final.records).toMatchObject([{ record_id, end_at: start + 3000 }]);
    expect(await idbPendingCount()).toBe(0);
  });

  it("uses the latest merged checkpoint when a cloud batch is confirmed uncommitted", async () => {
    await startWorker();
    const row = {
      ...visit(1), kind: "web_session",
      payload: { record_id: "1", end_at: 10, quality: 1, title: null },
    };
    await idbPutPending([row]);
    await idbAssignBatch("batch", ["1"]);
    await idbPutPending([{ ...row, payload: { ...row.payload, end_at: 20, quality: 0, title: "Title" } }]);
    await idbPutPending([{ ...row, payload: { ...row.payload, end_at: 30 } }]);
    expect((await idbListPending())[0].payload).toEqual(row.payload);
    await idbAssignBatch(null, ["1"]);
    expect(await idbListPending()).toMatchObject([{
      assigned_batch_id: null, payload: { end_at: 30, quality: 0, title: "Title" },
    }]);
  });

  it("confirms an interrupted cloud batch before splitting and retries a lost ACK intact", async () => {
    for (const confirmed of [true, false]) {
      const app = await startWorker({ ...cloud, connection_mode: "cloud_only" });
      await app.event("install");
      await idbPutPending(Array.from({ length: 28 }, (_, i) => visit(i)));
      const calls: number[] = [];
      let failedId = "";
      let checked = false;
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        const data = JSON.parse(init.body as string);
        if (url.endsWith("/check")) {
          checked = data.batch_id === failedId;
          return Response.json({ uncommitted_batch: confirmed ? failedId : null });
        }
        calls.push(data.records.length);
        if (calls.length === 2) {
          failedId = data.batch_id;
          return new Response("Error 1102", { status: 503 });
        }
        if (calls.length === 3) expect(data.batch_id !== failedId).toBe(confirmed);
        return Response.json({
          batch_id: data.batch_id, batch_records: 20, accepted_count: data.records.length,
          status: data.batch_id === failedId ? "already_committed" : "committed",
        });
      });
      expect(await app.message("SYNC_NOW")).toMatchObject({ via: "cloud", synced: 28 });
      expect(checked).toBe(true);
      expect(calls).toEqual(confirmed ? [5, 20, 5, 5, 5, 5, 3] : [5, 20, 20, 3]);
      expect(await idbPendingCount()).toBe(0);
    }
  });

  it("respects standalone cloud mode and immediately connects when switched to Windows", async () => {
    const app = await startWorker({ ...cloud, connection_mode: "cloud_only" });
    await app.event("install");
    await idbPutPending([visit(1)]);
    expect(await app.message("SYNC_NOW")).toMatchObject({ via: "cloud", synced: 1 });
    expect(app.request).toHaveBeenCalledTimes(1);
    expect(app.send).not.toHaveBeenCalled();
    await app.message("SAVE_OPTIONS", { connection_mode: "local_only" });
    expect(app.settings()?.native_connected).toBe(true);
    expect(app.send).toHaveBeenCalledTimes(1);
  });
});
