import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectionMode } from "../src/connection";
import { idbListPending, idbPendingCount, idbPutPending } from "../src/idb";

const cloud = {
  ingest_endpoint: "https://example.invalid",
  ingest_token: "test-token",
  e2ee_master_key: "test passphrase",
};

async function startWorker(initial?: Record<string, unknown>) {
  vi.resetModules();
  vi.stubGlobal("indexedDB", new IDBFactory());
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
    windows: { onFocusChanged: listen("focus"), getLastFocused: async () => null },
  });
  await import("../src/background");
  const message = (type: string, fields?: object) =>
    new Promise<any>((reply) => listeners.get("message")({ type, fields }, {}, reply));
  // An empty key preview runs behind all previously enqueued events without a host request.
  const event = async (name: string, data?: object) => {
    listeners.get(name)(data);
    await message("GET_KEY_ID");
  };
  return { send, request, history, event, message, alarms, settings: () => settings };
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
  vi.unstubAllGlobals();
});

describe("Windows browser integration", () => {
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
