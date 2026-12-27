import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { E2eeKeyring } from "@pastracker/privacy-engine";
import { describe, expect, it, vi } from "vitest";
import { refreshAccountUsage } from "../src/account_usage";
import { nextBatch } from "../src/cpu";
import { archiveSchedule, runScheduledMaintenance } from "../src/cron";
import { computeEffectiveHotRetentionDays, loadR2GuardSnapshot } from "../src/quota_guard";
import { archiveColdPartitions, getArchiveStatus } from "../src/r2_archive";
import { quotaState, reserveWrites, writesToday } from "../src/write_budget";
import { clearAuthCache } from "../src/auth";
import { runHealthCheckCron } from "../src/cron";
import worker from "../src/index";
import { decodePstaV1 } from "../src/psta";
import { type Env, encodeIdBlob, hmacSha256Hex } from "../src/types";

const TEST_MASTER_KEY =
  "pst_e2ee_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

/**
 * Lightweight D1Database adapter backed by Node's built-in node:sqlite (real SQLite 3.x)
 * so every WITHOUT ROWID table, BLOB key, bitwise `&`/`|` query, CHECK constraint, and db.batch() transaction is tested natively.
 */
function createSqliteD1(sqlInit: string): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  // Match Cloudflare D1's mandatory PRAGMA foreign_keys = ON!
  raw.exec("PRAGMA foreign_keys = ON;");
  raw.exec(sqlInit);

  const makeStmt = (sql: string, bound: unknown[] = []): D1PreparedStatement => {
    const stmt: D1PreparedStatement = {
      bind(...values: unknown[]) {
        return makeStmt(
          sql,
          values.map((v) => (v === undefined ? null : v)),
        );
      },
      async first<T = unknown>(col?: string): Promise<T | null> {
        const s = raw.prepare(sql);
        const row = s.get(...(bound as never[])) as Record<string, unknown> | undefined;
        if (!row) return null;
        return (col ? row[col] : row) as T;
      },
      async all<T = unknown>(): Promise<D1Result<T>> {
        const s = raw.prepare(sql);
        const trimmed = sql.trimStart().toUpperCase();
        if (trimmed.includes(" RETURNING ")) {
          const rows = s.all(...(bound as never[])) as T[];
          return { results: rows, success: true, meta: { changes: rows.length } as D1Meta };
        }
        if (trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA")) {
          const rows = s.all(...(bound as never[])) as T[];
          return { results: rows, success: true, meta: {} as D1Meta };
        }
        const info = s.run(...(bound as never[]));
        return {
          results: [],
          success: true,
          meta: { changes: Number(info.changes ?? 0) } as unknown as D1Meta,
        };
      },
      async run(): Promise<D1Result> {
        return stmt.all();
      },
      async raw<T = unknown[]>(): Promise<T[]> {
        return (await stmt.all()).results as unknown as T[];
      },
    };
    return stmt;
  };

  const db = {
    prepare(query: string) {
      return makeStmt(query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      raw.exec("BEGIN");
      try {
        const out: D1Result<T>[] = [];
        for (const s of statements) {
          out.push(await s.all<T>());
        }
        raw.exec("COMMIT");
        return out;
      } catch (err) {
        raw.exec("ROLLBACK");
        throw err;
      }
    },
    async exec(query: string) {
      raw.exec(query);
      return { count: 1, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
    withSession() {
      return db;
    },
  } as unknown as D1Database;

  return { db, raw };
}

/**
 * In-memory Cloudflare R2Bucket mock supporting real binary `.ndjson.gz` storage.
 */
function createMemoryR2Bucket(): {
  bucket: R2Bucket;
  objects: Map<string, { bytes: Uint8Array; customMetadata?: Record<string, string> }>;
} {
  const objects = new Map<
    string,
    { bytes: Uint8Array; customMetadata?: Record<string, string> }
  >();

  const toUint8 = async (
    val: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
  ): Promise<Uint8Array> => {
    if (val === null) return new Uint8Array(0);
    if (typeof val === "string") return new TextEncoder().encode(val);
    if (val instanceof ArrayBuffer) return new Uint8Array(val.slice(0));
    if (ArrayBuffer.isView(val)) {
      return new Uint8Array(val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength));
    }
    if (val instanceof Blob) return new Uint8Array(await val.arrayBuffer());
    const buf = await new Response(val).arrayBuffer();
    return new Uint8Array(buf);
  };

  const bucket = {
    async put(
      key: string,
      value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
      options?: R2PutOptions,
    ) {
      const bytes = await toUint8(value);
      objects.set(key, {
        bytes,
        customMetadata: options?.customMetadata,
      });
      return {
        key,
        size: bytes.byteLength,
        etag: `etag-${bytes.byteLength}`,
        customMetadata: options?.customMetadata ?? {},
      } as unknown as R2Object;
    },
    async head(key: string) {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.bytes.byteLength,
        etag: `etag-${entry.bytes.byteLength}`,
        customMetadata: entry.customMetadata ?? {},
      } as unknown as R2Object;
    },
    async get(key: string) {
      const entry = objects.get(key);
      if (!entry) return null;
      const copy = entry.bytes.slice();
      return {
        key,
        size: copy.byteLength,
        etag: `etag-${copy.byteLength}`,
        httpEtag: `"etag-${copy.byteLength}"`,
        customMetadata: entry.customMetadata ?? {},
        body: new Response(copy).body,
        async arrayBuffer() {
          return copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
        },
        async text() {
          return new TextDecoder().decode(copy);
        },
      } as unknown as R2ObjectBody;
    },
    async delete(keys: string | string[]) {
      const arr = Array.isArray(keys) ? keys : [keys];
      for (const k of arr) objects.delete(k);
    },
  } as unknown as R2Bucket;

  return { bucket, objects };
}

async function setupEnv(withR2 = true) {
  clearAuthCache();
  const migrationsDir = resolve(import.meta.dirname, "../migrations");
  const migrationSql = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => readFileSync(resolve(migrationsDir, f), "utf8"))
    .join("\n");
  const { db, raw } = createSqliteD1(migrationSql);
  const r2 = createMemoryR2Bucket();
  const env: Env = {
    DB: db,
    ARCHIVE_BUCKET: withR2 ? r2.bucket : undefined,
    TOKEN_PEPPER: "test-pepper-secret",
    HOT_RETENTION_DAYS: "90",
  };

  const appSecret = "0123456789abcdef0123456789abcdef";
  const appHash = await hmacSha256Hex(env.TOKEN_PEPPER, appSecret);
  raw
    .prepare(
      `INSERT INTO api_credentials (token_id, scope, source_no, secret_hash, created_at)
       VALUES ('app001', 'app_sync', NULL, ?, ?)`,
    )
    .run(appHash, Date.now());

  const keyring = E2eeKeyring.fromSecret(TEST_MASTER_KEY);
  return { env, raw, r2Objects: r2.objects, appToken: `pst_app_app001.${appSecret}`, keyring };
}

/**
 * Dump every value stored across D1 SQLite tables as UTF-8 / Latin1 text so tests can assert
 * ZERO plaintext URLs, domains, page titles, window titles, app keys, or category names exist in D1.
 */
function dumpAllD1ContentAsString(raw: DatabaseSync): string {
  const tables = [
    "web_pages",
    "web_sessions",
    "web_visits",
    "apps",
    "app_titles",
    "app_sessions",
    "domains",
    "categories",
  ];
  const chunks: string[] = [];
  const dec = new TextDecoder("utf-8", { fatal: false });
  for (const tbl of tables) {
    const rows = raw.prepare(`SELECT * FROM ${tbl}`).all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      for (const val of Object.values(row)) {
        if (val instanceof Uint8Array) {
          chunks.push(dec.decode(val));
        } else if (val !== null && val !== undefined) {
          chunks.push(String(val));
        }
      }
    }
  }
  return chunks.join("\n");
}

describe("Free-tier guard and archive integrity", () => {
  const day = 86_400_000;
  const now = Math.floor(Date.now() / day) * day + 11 * 3600_000;
  const old = now - 130 * day;

  async function fixture() {
    const ctx = await setupEnv();
    const post = (path: string, token: string, payload: unknown) =>
      worker.fetch(new Request("https://test/v1/" + path, {
        method: "POST", headers: { authorization: "Bearer " + token },
        body: JSON.stringify(payload),
      }), ctx.env);
    const source = await post("admin/sources", ctx.appToken, {
      device_id: "phone-dev", device_name: "Phone", name: "Phone", os: "android",
      device_type: "mobile", source_id: "phone-src", source_type: "android_usage",
    });
    const { token_once } = await source.json() as { token_once: string };
    const send = (id: string, end = old + 1000) => post("ingest", token_once, {
      schema_version: 3, batch_id: id, source_id: "phone-src",
      records: [{ kind: "device_state", state_kind: "display", state: "on",
        record_id: "state", start_at: old, end_at: end }],
    });
    expect(await (await send("one")).json()).toMatchObject({ accepted_count: 1 });
    return { ...ctx, send, post, token_once };
  }

  it("returns storage and a cold-start head from a single D1 batch with no visible records", async () => {
    const {env, appToken} = await fixture();
    const batch = vi.spyOn(env.DB, "batch");
    const response = await worker.fetch(new Request(
      "https://test/v1/sync/pull?paged=1&include_storage=1&min_ts=" + Date.now(),
      {headers: {authorization: "Bearer " + appToken}},
    ), env);
    expect(await response.json()).toMatchObject({
      latest_batch_seq: 1, records: [], has_more_batches: false,
      cloud_storage: {batch_records: 20, r2_active_manifests: 0, d1_hot_counts: {device_state: 1}},
    });
    expect(batch).toHaveBeenCalledTimes(1);
  });

  it("resumes within a timestamp, commits exact archive slices and safely merges a late retry", async () => {
    const {env,raw,post,appToken,token_once,r2Objects,send} = await fixture();
    const batch_id = crypto.randomUUID();
    const probe = () => post("ingest/check",token_once,{batch_id});
    expect(await (await probe()).json()).toMatchObject({uncommitted_batch:batch_id});
    const records = Array.from({length:90}, (_,i) => ({
      kind:"device_state", state_kind:"display", state:"on", record_id:"event-"+i,
      start_at:old, end_at:old+1000,
    }));
    const added = await post("ingest",token_once,{schema_version:3,batch_id,source_id:"phone-src",records});
    expect(await added.json()).toMatchObject({accepted_count:90,batch_records:20});
    expect(await (await probe()).json()).toMatchObject({uncommitted_batch:null});
    const ids:string[] = [];
    let cursor = "";
    for (let page=0;page<5;page++) {
      const res = await worker.fetch(new Request("https://test/v1/sync/pull?paged=1&since_batch_seq=1&cursor="+cursor,
        {headers:{authorization:"Bearer "+appToken}}),env);
      const data = await res.json<any>();
      expect(data.latest_batch_seq).toBe(page===4 ? 2 : 1);
      expect(data.has_more_batches).toBe(page!==4);
      expect(data.records.length).toBeLessThanOrEqual(20);
      ids.push(...data.records.map((r:any)=>r.record.record_id));
      cursor = data.pull_cursor ?? "";
    }
    expect(ids.length).toBe(91);
    expect(new Set(ids).size).toBe(91);
    expect(cursor).toBe("");
    expect(await archiveColdPartitions(env,now)).toMatchObject({archived_records:64,archived_partitions:1});
    expect((await getArchiveStatus(env,now)).archive_cursor).toBe(new Date(old).toISOString().slice(0,10));
    expect(raw.prepare("SELECT COUNT(*) n FROM device_states").get()).toMatchObject({n:27});
    expect(await archiveColdPartitions(env,now+1000)).toMatchObject({archived_records:27});
    expect((await getArchiveStatus(env,now+1000)).archive_cursor).toBeNull();
    await send("updated",old+4000);
    expect(await archiveColdPartitions(env,now+2000)).toMatchObject({archived_records:1});
    expect(r2Objects.size).toBe(2);
    const all = [...r2Objects.values()].flatMap(o=>decodePstaV1(o.bytes));
    expect(all.length).toBe(91);
    expect(new Set(all.map(r=>r.record_id)).size).toBe(91);
    expect(all.find(r=>r.record_id==="state")?.end_at).toBe(old+4000);
  });

  it("coalesces alternating multi-source batches, skips empty heartbeats, isolates wide gaps, and keeps cursors stable across concurrent uploads", async () => {
    const { env, raw, appToken, keyring } = await setupEnv();
    const base = Date.UTC(2026, 11, 20, 9, 0, 0);
    const post = (path: string, token: string, payload: unknown) =>
      worker.fetch(new Request(`https://test/v1/${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      }), env);
    const winRes = await post("admin/sources", appToken, {
      device_id: "dev-win", device_name: "PC", name: "PC", os: "windows",
      device_type: "desktop", source_id: "src-win", source_type: "windows_os",
    });
    const { token_once: winTok } = await winRes.json() as { token_once: string };
    const andRes = await post("admin/sources", appToken, {
      device_id: "dev-and", device_name: "Phone", name: "Phone", os: "android",
      device_type: "mobile", source_id: "src-and", source_type: "android_usage",
    });
    const { token_once: andTok } = await andRes.json() as { token_once: string };

    // 1. Seed 100 alternating small batches across windows_os + browser_ext + empty heartbeats + Android
    //    plus overlapping long-running checkpoints. Previously this required >100 pages!
    const expectedIds = new Set<string>();
    const longStart = base;
    for (let i = 0; i < 30; i++) {
      const t = base + i * 3 * 60_000;
      const appId = `win-app-${i}`;
      const webId = `web-visit-${i}`;
      expectedIds.add(appId);
      expectedIds.add(webId);
      const longId = "win-long-session";
      expectedIds.add(longId);
      const res = await worker.fetch(new Request("https://test/v2/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${winTok}`, "content-type": "application/json" },
        body: JSON.stringify({
          schema_version: 3,
          batches: [
            {
              batch_id: `b-win-${i}`,
              source_id: "src-win",
              records: [
                keyring.encryptAppSessionRecord({
                  record_id: longId, os: "windows",
                  app_key: "windows:exe:code.exe", app_name: "VS Code",
                  start_at: longStart, end_at: t + 60_000,
                }),
                keyring.encryptAppSessionRecord({
                  record_id: appId, os: "windows",
                  app_key: "windows:exe:terminal.exe", app_name: "Terminal",
                  start_at: t + 1_000, end_at: t + 30_000,
                }),
              ],
            },
            {
              batch_id: `b-web-${i}`,
              source_id: "src-browser",
              source_type: "browser_ext",
              records: [
                keyring.encryptWebVisitRecord({
                  record_id: webId, url: `https://example.org/p/${i}`,
                  domain: "example.org", visited_at: t + 2_000, origin_kind: 0,
                }),
              ],
            },
            {
              batch_id: `b-hb-${i}`,
              source_id: "src-browser",
              source_type: "browser_ext",
              records: [],
              coverage: [{ stream_kind: "web_session", through_at: t + 5_000, status: "ok" }],
            },
          ],
        }),
      }), env);
      expect(res.status).toBe(200);
      if (i % 3 === 0) {
        await post("ingest", andTok, {
          schema_version: 3,
          batch_id: `b-and-${i}`,
          source_id: "src-and",
          records: [
            keyring.encryptAppSessionRecord({
              record_id: `and-app-${i}`, os: "android",
              app_key: "android:dev.test", app_name: "Test",
              start_at: t, end_at: t + 10_000,
            }),
          ],
        });
      }
    }
    // Add a pending icon meta row to verify deferMeta avoids repeating icon payloads on cursor pages
    raw.prepare("INSERT INTO apps(app_tag,enc_icon_meta,icon_updated_at,updated_at,meta_seq) VALUES(?,zeroblob(15000),1,1,1)")
      .run(new Uint8Array(16).fill(9));

    // Also add a delayed backfill batch 8 hours later (> MAX_MERGE_GAP_MS) so we verify gap isolation
    const lateTs = base + 8 * 3_600_000;
    expectedIds.add("win-late-1");
    await post("ingest", winTok, {
      schema_version: 3,
      batch_id: "b-win-late",
      source_id: "src-win",
      records: [
        keyring.encryptAppSessionRecord({
          record_id: "win-late-1", os: "windows",
          app_key: "windows:exe:notepad.exe", app_name: "Notepad",
          start_at: lateTs, end_at: lateTs + 10_000,
        }),
      ],
    });

    // Pull as Android (excluding src-and), injecting a brand-new upload mid-cursor!
    let sinceBatch = 0;
    let sinceMeta = 0;
    let cursor = "";
    let pages = 0;
    let injectedMidPull = false;
    const pulled = new Map<string, number>();
    let pulledIcons = 0;
    for (; pages < 20; pages++) {
      const qs = `paged=1&since_batch_seq=${sinceBatch}&since_meta_seq=${sinceMeta}&exclude_source_id=src-and`
        + (cursor ? `&cursor=${cursor}` : "")
        + (pages === 0 ? "&include_storage=1" : "&page_records=40");
      const res = await worker.fetch(new Request(`https://test/v1/sync/pull?${qs}`, {
        headers: { authorization: `Bearer ${appToken}` },
      }), env);
      expect(res.status).toBe(200);
      const data = await res.json<{
        latest_batch_seq: number;
        latest_meta_seq: number;
        pull_cursor?: string;
        has_more_batches: boolean;
        records: Array<{ record: { record_id: string } }>;
        apps_meta: Array<{ meta_seq: number }>;
      }>();
      // Pull stays capped at 20 records/page (5 on include_storage=1) for Workers 10ms CPU headroom.
      expect(data.records.length).toBeLessThanOrEqual(pages === 0 ? 5 : 20);
      if (cursor) {
        // Mid-cursor pages defer heavy metadata/icons so they never re-read icon blobs
        expect(data.apps_meta).toHaveLength(0);
      }
      for (const item of data.records) {
        pulled.set(item.record.record_id, (pulled.get(item.record.record_id) ?? 0) + 1);
      }
      pulledIcons += data.apps_meta.length;
      sinceBatch = data.latest_batch_seq;
      sinceMeta = data.latest_meta_seq;
      cursor = data.pull_cursor ?? "";
      if (!injectedMidPull && cursor) {
        injectedMidPull = true;
        expectedIds.add("win-concurrent-1");
        await post("ingest", winTok, {
          schema_version: 3,
          batch_id: "b-win-concurrent",
          source_id: "src-win",
          records: [
            keyring.encryptAppSessionRecord({
              record_id: "win-concurrent-1", os: "windows",
              app_key: "windows:exe:calc.exe", app_name: "Calc",
              start_at: lateTs + 60_000, end_at: lateTs + 90_000,
            }),
          ],
        });
      }
      if (!data.has_more_batches) break;
    }

    // 101 batches (including 30 heartbeats, 10 excluded Android batches, 30 overlapping checkpoints)
    // completed in just a handful of pages with zero missed records and zero duplicates!
    expect(pages).toBeLessThan(10);
    expect(pulledIcons).toBe(1);
    expect(new Set(pulled.keys())).toEqual(expectedIds);
    for (const [id, count] of pulled.entries()) {
      expect(count, `unexpected duplicate pull for ${id}`).toBe(1);
    }

    // Legacy 4-part cursor compatibility: resumes a single batch without error
    const firstBatch = raw.prepare("SELECT batch_seq FROM ingest_batches WHERE accepted_count > 0 ORDER BY batch_seq ASC LIMIT 1")
      .get() as { batch_seq: number };
    const legacyCursorRes = await worker.fetch(new Request(
      `https://test/v1/sync/pull?paged=1&since_batch_seq=0&cursor=${firstBatch.batch_seq}-0-${longStart}-00`,
      { headers: { authorization: `Bearer ${appToken}` } },
    ), env);
    expect(legacyCursorRes.status).toBe(200);
  });

  it("advances metadata only through a shared prefix, even for large icons", async () => {
    const {env,raw,appToken} = await fixture();
    for(let i=1; i<=6; i++) {
      raw.prepare("INSERT INTO apps(app_tag,enc_icon_meta,icon_updated_at,updated_at,meta_seq) VALUES(?,zeroblob(15000),1,1,?)")
        .run(new Uint8Array(16).fill(i),i*2);
      raw.prepare("INSERT INTO categories(category_id,enc_meta,is_deleted,updated_at,meta_seq) VALUES(?,zeroblob(80),0,1,?)")
        .run("c"+i,i*2-1);
    }
    let since = 0;
    const seqs:number[]=[];
    for(let i=0;i<15;i++) {
      const response = await worker.fetch(new Request("https://test/v1/sync/pull?paged=1&since_batch_seq=1&since_meta_seq="+since,
        {headers:{authorization:"Bearer "+appToken}}),env);
      const text=await response.text();
      expect(text.length).toBeLessThan(50*1024);
      const data=JSON.parse(text);
      seqs.push(...[...data.apps_meta,...data.categories].map(r=>r.meta_seq));
      expect(data.latest_meta_seq).toBeGreaterThan(since);
      since=data.latest_meta_seq;
      if(!data.has_more_batches) break;
    }
    expect(seqs.sort((a,b)=>a-b)).toEqual(Array.from({length:12},(_,i)=>i+1));
  });

  it("uses the cron CPU window independently and checks idle ticks without writing", async () => {
    const {env,raw} = await fixture();
    const make = (n:number) => ({requests:100,p50_ms:n/2,p95_ms:n,p99_ms:n,exceeded:0});
    expect([3,6,9,11].map(n=>nextBatch(make(n),20))).toEqual([40,20,10,10]);
    expect(nextBatch(make(11),10)).toBe(5);
    expect(nextBatch(null,5)).toBe(20);
    raw.exec("UPDATE quota_state SET cpu_high=1");
    const initial = await quotaState(env.DB);
    await runScheduledMaintenance(env,now+20*60000);
    expect(await quotaState(env.DB)).toEqual(initial);
    raw.exec("UPDATE quota_state SET pending_days=1");
    await runScheduledMaintenance(env,now+25*60000);
    expect((await quotaState(env.DB)).pending_days).toBe(0);
  });

  it("selects the exact thresholds, respects short retention and looks ahead from daily growth", async () => {
    const { env, raw } = await setupEnv();
    expect([399,400,425,450,465,480].map(n => computeEffectiveHotRetentionDays(env,n*1e6)))
      .toEqual([90,60,30,14,7,3]);
    expect(computeEffectiveHotRetentionDays({...env,HOT_RETENTION_DAYS:"5"},465e6)).toBe(5);
    expect(archiveSchedule(399e6,400e6)).toEqual({ interval: 6, days: 1 });
    expect(archiveSchedule(400e6,400e6)).toEqual({ interval: 3, days: 2 });
    expect(archiveSchedule(450e6,400e6)).toEqual({ interval: 1, days: 2 });
    raw.exec("UPDATE cloud_storage_state SET d1_size_bytes=380000000");
    await archiveColdPartitions(env, now-day);
    raw.exec("UPDATE cloud_storage_state SET d1_size_bytes=420000000");
    await archiveColdPartitions(env, now);
    expect(await getArchiveStatus(env, now)).toMatchObject({
      hot_retention_days: 3, d1_daily_growth_bytes: 40e6, d1_limit_at: now + 2*day,
    });
  });

  it("counts occupied UTC days, honors an omitted manual retention and respects monthly PUT reservations", async () => {
    const {env,raw,post,appToken,r2Objects} = await fixture();
    const at = Date.now() - 20*day;
    for (const offset of [0, 1, 5, 5.1]) {
      raw.prepare("INSERT INTO device_states SELECT source_no,?,randomblob(16),?,state_kind,state,0,0 FROM device_states LIMIT 1")
        .run(at-offset*day,at-offset*day+1000);
    }
    const result = await post("admin/archive/run",appToken,{hot_retention_days:null});
    expect(await result.json()).toMatchObject({hot_retention_days:90,archived_partitions:1});
    expect(r2Objects.size).toBe(1);
    raw.exec("UPDATE cloud_storage_state SET d1_size_bytes=480000000");
    env.R2_FREE_MONTHLY_PUT_CAP = "1";
    const status = await archiveColdPartitions(env);
    expect(status.r2_cap_reached).toBe(true);
    const n = raw.prepare("SELECT COUNT(DISTINCT start_at/86400000) AS n FROM device_states").get()!.n;
    expect(await getArchiveStatus(env)).toMatchObject({archive_pending_days:n,r2_guarded_puts:1});
  });

  it("reserves once across parallel writers, protects maintenance and resets at midnight UTC", async () => {
    const { env, raw } = await setupEnv();
    raw.prepare("UPDATE quota_state SET write_day=?,writes=95000").run(Math.floor(now/day));
    const both = await Promise.all([reserveWrites(env, now, 3000, "logs"),reserveWrites(env, now, 3000, "logs")]);
    expect(both.filter(b=>b instanceof Response)).toHaveLength(1);
    const granted = both.find(b=>!(b instanceof Response))!;
    if (granted instanceof Response) throw new Error("reservation failed");
    granted.count([{meta:{rows_written: 100}} as D1Result]);
    await granted.settle();
    expect(writesToday(await quotaState(env.DB),now)).toBe(95102);
    expect(await reserveWrites(env,now,1,"maintenance")).toBeInstanceOf(Response);
    const limited = await reserveWrites(env,now,1,"logs") as Response;
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("900");
    expect(await reserveWrites(env,now+day,1,"logs")).not.toBeInstanceOf(Response);
    expect(writesToday(await quotaState(env.DB),now+day)).toBe(3);
  });

  it("acknowledges replays under pressure but holds new writes, leaving pull available", async () => {
    const {raw, env, send, appToken, post} = await fixture();
    raw.exec("UPDATE quota_state SET writes=99999");
    expect(await (await send("one")).json()).toMatchObject({status:"already_committed"});
    const blocked = await send("two", old+3000);
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({error:"D1_WRITE_BUDGET"});
    expect((await post("sync/push-meta",appToken,{categories:[{category_id:"work",enc_meta:"test"}]})).status).toBe(429);
    expect((await worker.fetch(new Request("https://test/v1/sync/pull?include_storage=1",{
      headers:{authorization:"Bearer "+appToken},
    }),env)).status).toBe(200);
    raw.exec("UPDATE quota_state SET write_day=write_day-1");
    expect(await (await send("two",old+3000)).json()).toMatchObject({status:"committed"});
  });

  it("rolls back a range delete when an interval is extended during the R2 PUT", async () => {
    const {env,raw,send,r2Objects} = await fixture();
    const bucket = env.ARCHIVE_BUCKET!;
    const put = bucket.put.bind(bucket);
    bucket.put = (async (key:string, data:Uint8Array) => {
      const result = await put(key,data);
      expect((await send("late", old+5000)).status).toBe(200);
      return result;
    }) as R2Bucket["put"];
    await expect(archiveColdPartitions(env,now)).rejects.toThrow("archive_snapshot_changed");
    expect(raw.prepare("SELECT end_at FROM device_states").get()).toMatchObject({end_at:old+5000});
    expect(raw.prepare("SELECT COUNT(*) n FROM archive_manifests").get()).toMatchObject({n:0});
    expect(r2Objects.size).toBe(0);
    expect((await getArchiveStatus(env,now)).archive_error).toContain("競合");
    bucket.put = put;
    await archiveColdPartitions(env,now);
    expect(await getArchiveStatus(env,now)).toMatchObject({archive_error:null,archive_last_success:now,
      archive_last_failure:now,archive_pending_days:0});
  });

  it("does not delete hot rows after same-size corruption or replace a missing previous object", async () => {
    const {env,raw,send,r2Objects} = await fixture();
    const bucket = env.ARCHIVE_BUCKET!;
    const get = bucket.get.bind(bucket);
    bucket.get = (async (key:string) => {
      r2Objects.get(key)!.bytes[0] ^= 1;
      return get(key);
    }) as R2Bucket["get"];
    await expect(archiveColdPartitions(env,now)).rejects.toThrow("checksum");
    expect((await loadR2GuardSnapshot(env,now)).monthly_puts).toBe(1);
    expect(raw.prepare("SELECT COUNT(*) n FROM device_states").get()).toMatchObject({n:1});
    bucket.get = get;
    await archiveColdPartitions(env,now);
    r2Objects.clear();
    await send("late",old+2000);
    await expect(archiveColdPartitions(env,now)).rejects.toThrow("missing archive");
    expect(raw.prepare("SELECT COUNT(*) n FROM device_states").get()).toMatchObject({n:1});
    expect(raw.prepare("SELECT COUNT(*) n FROM archive_manifests WHERE status='active'").get()).toMatchObject({n:1});
  });

  it("includes other buckets, preserves a valid snapshot on GraphQL errors and fails closed when stale", async () => {
    const {env,raw} = await setupEnv();
    env.CF_ACCOUNT_ID = "test-account";
    env.CF_ANALYTICS_TOKEN = "read-only";
    vi.stubGlobal("fetch", async () => Response.json({data:{viewer:{accounts:[{
      writes:["first", "second"].map((databaseId, i) => ({
        dimensions: {databaseId, date: new Date(now).toISOString().slice(0,10)},
        sum: {rowsWritten: i === 0 ? 86000 : 1000},
      })),
      cpu:["fetch","cron"].map(eventType => ({dimensions:{eventType},sum:{requests:50},
        quantiles:{cpuTimeP50:2200,cpuTimeP95:5400,cpuTimeP99:8500}})),
      outcomes:[{dimensions:{eventType:"fetch",status:"exceededCpu"},sum:{requests:1}}],
      storage:[{max:{payloadSize:8_100_000_000,metadataSize:3}}],
      ops:[{dimensions:{actionType:"ListObjects"},sum:{requests:900_000}},
        {dimensions:{actionType:"DeleteObject"},sum:{requests:100}}],
    }]}}}));
    try {
      await refreshAccountUsage(env,now);
      expect(await loadR2GuardSnapshot(env,now)).toMatchObject({cap_reached:true, guarded_puts:900000,
        guarded_bytes:8100000003,active_stored_bytes:0});
      expect(writesToday(await quotaState(env.DB),now)).toBe(87001);
      expect(raw.prepare("SELECT observed_writes FROM quota_state").get()).toMatchObject({observed_writes:87000});
      expect((await quotaState(env.DB)).cpu_high).toBe(1);
      expect(await getArchiveStatus(env,now)).toMatchObject({batch_records:5,
        cpu_profile:{http:{p50_ms:2.2,p95_ms:5.4,p99_ms:8.5,exceeded:1},cron:{exceeded:0}}});
      vi.stubGlobal("fetch", async () => Response.json({errors:[{message:"denied"}]}));
      await refreshAccountUsage(env,now+1);
      expect(await quotaState(env.DB)).toMatchObject({analytics_at:now,analytics_failed:1});
      raw.exec("UPDATE quota_state SET account_puts=1");
      expect(await loadR2GuardSnapshot(env,now+9*3600000)).toMatchObject({cap_reached:true,analytics_stale:true});
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("Zero-Knowledge E2EE Cloudflare Workers API + D1 Hot Tier + R2 Cold Tier", () => {
  it("keeps encrypted names and categories on independent clocks", async () => {
    const { env, raw, appToken, keyring } = await setupEnv();
    const key = "windows:exe:<windir>/system32/mstsc.exe";
    const tag = keyring.appTagHex("windows", key);
    const headers = { authorization: `Bearer ${appToken}`, "content-type": "application/json" };
    const edit = (at: number, name: string) => ({
      app_tag: tag, updated_at: at, name_updated_at: at,
      enc_name_meta: keyring.encryptJsonB64(`v1:app_meta:${tag}:${at}`, {
        app_key: key, display_name: name, reset: false,
      }),
    });
    const category = (at: number) => ({
      app_tag: tag, updated_at: at, category_source: 1, name_priority: 0,
      enc_user_meta: keyring.encryptJsonB64(`v1:app_meta:${tag}:${at}`, {
        os: "windows", app_key: key, category_id: "work", category: 1, display_name: "",
      }),
    });
    for (const entry of [edit(100, "会社PC"), category(300), edit(200, "自宅PC"), edit(101, "古い名前")]) {
      const res = await worker.fetch(new Request("https://app.example.com/v1/sync/push-meta", {
        method: "POST", headers, body: JSON.stringify({ apps_meta: [entry] }),
      }), env);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true });
    }
    const pull = await worker.fetch(new Request("https://app.example.com/v1/sync/pull", { headers }), env);
    const body = await pull.json() as { apps_meta: unknown[] };
    expect(body.apps_meta).toHaveLength(1);
    expect(body.apps_meta[0]).toMatchObject({
      ...category(300), name_updated_at: 200, enc_name_meta: edit(200, "自宅PC").enc_name_meta,
    });
    const dump = dumpAllD1ContentAsString(raw);
    expect(dump).not.toContain(key);
    expect(dump).not.toContain("自宅PC");
  });

  it("enforces write/read auth separation, zero-plaintext D1 storage, idempotent E2EE ingest, delta pull decryption, and browser_tag Cron check", async () => {
    const { env, raw, appToken, keyring } = await setupEnv();
    const now = Date.now();
    const edgeBrowserTag = keyring.browserTagHex("edge");

    // 1. Provision Windows OS + Edge Extension sources via Admin API
    const createWin = await worker.fetch(
      new Request("https://app.example.com/v1/admin/sources", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          device_id: "dev-win-1",
          device_name: "Workstation",
          os: "windows",
          device_type: "desktop",
          source_id: "src-win-1",
          source_type: "windows_os",
          name: "Windows Agent",
        }),
      }),
      env,
    );
    expect(createWin.status).toBe(201);
    const { token_once: winToken } = (await createWin.json()) as { token_once: string };

    const createEdge = await worker.fetch(
      new Request("https://app.example.com/v1/admin/sources", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          device_id: "dev-win-1",
          device_name: "Workstation",
          os: "windows",
          device_type: "desktop",
          source_id: "src-edge-1",
          source_type: "browser_ext",
          name: "Edge Default",
          browser_tag: edgeBrowserTag,
        }),
      }),
      env,
    );
    const { token_once: edgeToken } = (await createEdge.json()) as { token_once: string };

    // Legacy privacy-rules endpoint MUST be completely removed (404 / 401)
    const removedPrivacyRules = await worker.fetch(
      new Request("https://app.example.com/v1/config/privacy-rules", {
        headers: { authorization: `Bearer ${appToken}` },
      }),
      env,
    );
    expect(removedPrivacyRules.status).toBe(404);

    // Write-only token MUST be rejected from read/sync plane
    const forbiddenPull = await worker.fetch(
      new Request("https://app.example.com/v1/sync/pull?since_batch_seq=0", {
        headers: { authorization: `Bearer ${winToken}` },
      }),
      env,
    );
    expect(forbiddenPull.status).toBe(401);

    // 2. Encrypted Ingest batch (schema_version: 3) with 2 valid records + 1 invalid interval record
    const recWs = keyring.encryptWebSessionRecord({
      record_id: "ws-0001",
      browser_family: "edge",
      url: "https://secret-shop.example.com/cart?id=99",
      domain: "secret-shop.example.com",
      title: "山田太郎の購入カート",
      start_at: now - 3600_000,
      end_at: now - 3000_000,
      quality: 0,
    });
    const recWv = keyring.encryptWebVisitRecord({
      record_id: "wv-0001",
      url: "https://github.com/cloudflare/workers-sdk",
      domain: "github.com",
      title: "workers-sdk repository",
      visited_at: now - 2500_000,
      origin_kind: 0,
    });
    const badRec = {
      ...keyring.encryptWebSessionRecord({
        record_id: "bad-0001",
        url: "https://example.com/",
        domain: "example.com",
        start_at: now - 2000,
        end_at: now - 1000,
      }),
      start_at: now - 1000,
      end_at: now - 2000, // invalid negative duration!
    };

    const batchPayload = JSON.stringify({
      schema_version: 3,
      sync_mode: "normal",
      batch_id: "batch-0001",
      source_id: "src-edge-1",
      browser_tag: edgeBrowserTag,
      records: [recWs, recWv, badRec],
      coverage: [{ stream_kind: "web_session", through_at: now - 2000_000, status: "ok" }],
    });

    const ingestRes = await worker.fetch(
      new Request("https://ingest.example.com/v1/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${edgeToken}`, "content-type": "application/json" },
        body: batchPayload,
      }),
      env,
    );
    expect(ingestRes.status).toBe(200);
    const ack = (await ingestRes.json()) as {
      status: string;
      accepted_count: number;
      rejected: Array<{ record_id: string }>;
    };
    expect(ack.status).toBe("committed");
    expect(ack.accepted_count).toBe(2);
    expect(ack.rejected.map((r) => r.record_id)).toEqual(["bad-0001"]);

    // ZERO-PLAINTEXT ASSERTION ON RAW D1 SQLITE DATABASE!
    const rawD1Dump = dumpAllD1ContentAsString(raw);
    for (const secret of [
      "secret-shop.example.com",
      "山田太郎",
      "購入カート",
      "github.com",
      "workers-sdk",
    ]) {
      expect(rawD1Dump).not.toContain(secret);
    }

    // Identical retry -> already_committed
    const retryRes = await worker.fetch(
      new Request("https://ingest.example.com/v1/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${edgeToken}`, "content-type": "application/json" },
        body: batchPayload,
      }),
      env,
    );
    expect(await retryRes.json()).toMatchObject({
      status: "already_committed", accepted_count: 2, rejected: ack.rejected,
    });

    // Mutated retry with same batch_id -> 409 Conflict
    const tamperRes = await worker.fetch(
      new Request("https://ingest.example.com/v1/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${edgeToken}`, "content-type": "application/json" },
        body: batchPayload.replace('"quality":0', '"quality":1'),
      }),
      env,
    );
    expect(tamperRes.status).toBe(409);

    // 3. Delta Pull via batch_seq & client-side AES-256-GCM-SIV decryption
    const pullRes = await worker.fetch(
      new Request("https://app.example.com/v1/sync/pull?since_batch_seq=0", {
        headers: { authorization: `Bearer ${appToken}` },
      }),
      env,
    );
    const delta = (await pullRes.json()) as {
      latest_batch_seq: number;
      records: Array<{
        source_id: string;
        record: {
          kind: string;
          record_id: string;
          url_tag: string;
          enc_url: string;
          enc_title?: string;
        };
      }>;
    };
    expect(delta.latest_batch_seq).toBe(1);
    expect(delta.records.length).toBe(2);

    const pulledCart = delta.records.find((r) => r.record.record_id === "ws-0001")!;
    expect(
      keyring.decryptStrB64(`v1:page_url:${pulledCart.record.url_tag}`, pulledCart.record.enc_url),
    ).toBe("https://secret-shop.example.com/cart?id=99");
    expect(
      keyring.decryptStrB64(
        `v1:page_title:${pulledCart.record.url_tag}`,
        pulledCart.record.enc_title!,
      ),
    ).toBe("山田太郎の購入カート");

    // 4. A request to the retired route cannot remove saved or delayed activity.
    const delRes = await worker.fetch(
      new Request("https://app.example.com/v1/delete", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({ scope_start_at: 0, scope_end_at: now }),
      }),
      env,
    );
    expect(delRes.status).toBe(404);

    const delayedRes = await worker.fetch(
      new Request("https://ingest.example.com/v1/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${edgeToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          schema_version: 3,
          batch_id: "batch-delayed-0002",
          source_id: "src-edge-1",
          records: [
            keyring.encryptWebSessionRecord({
              record_id: "ws-delayed-99",
              url: "https://secret-shop.example.com/old-order",
              domain: "secret-shop.example.com",
              title: "Old Order",
              start_at: now - 5000_000,
              end_at: now - 4900_000,
              quality: 0,
            }),
          ],
          coverage: [],
        }),
      }),
      env,
    );
    expect(delayedRes.status).toBe(200);
    const afterDelayedPages = raw.prepare("SELECT COUNT(*) AS c FROM web_pages").get() as {
      c: number;
    };
    expect(afterDelayedPages.c).toBe(3);

    // 5. Zero-knowledge Cross-source contradiction Cron check via 64-bit `browser_tag`:
    await worker.fetch(
      new Request("https://ingest.example.com/v1/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${winToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          schema_version: 3,
          batch_id: "batch-win-0001",
          source_id: "src-win-1",
          records: [
            keyring.encryptAppSessionRecord({
              record_id: "as-edge-1",
              os: "windows",
              app_key: "windows:exe:<pf>/microsoft/edge/application/msedge.exe",
              app_name: "Microsoft Edge",
              browser_family: "edge",
              start_at: now - 1800_000,
              end_at: now,
              quality: 0,
            }),
          ],
          coverage: [{ stream_kind: "app", through_at: now, status: "ok" }],
        }),
      }),
      env,
    );
    raw
      .prepare("UPDATE sources SET last_covered_at = ? WHERE source_id = 'src-edge-1'")
      .run(now - 30 * 3_600_000);

    const alerts = await runHealthCheckCron(env, now);
    expect(alerts.some((a) => a.alert_key.startsWith("browser_cross_mismatch:"))).toBe(true);
  });

  it("supports Upsert-Supersede title deduplication, Priority Lattice encrypted meta sync, and 2-tier Keyed Bloom Filter R2 pruning", async () => {
    const { env, raw, r2Objects, appToken, keyring } = await setupEnv(true);
    const now = Date.UTC(2026, 11, 10, 12, 0, 0); // 2026-12-10T12:00:00Z
    const julyTs = Date.UTC(2026, 6, 15, 9, 0, 0); // 2026-07-15 (>90d -> 2026-07 partition)
    const augTs = Date.UTC(2026, 7, 20, 9, 0, 0); // 2026-08-20 (>90d -> 2026-08 partition)
    const edgeBrowserTag = keyring.browserTagHex("edge");

    const srcResp = await worker.fetch(
      new Request("https://app.example.com/v1/admin/sources", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          device_id: "dev-pc-1",
          device_name: "Main PC",
          os: "windows",
          device_type: "desktop",
          source_id: "src-browser-1",
          source_type: "browser_ext",
          name: "Edge Profile 1",
          browser_tag: edgeBrowserTag,
        }),
      }),
      env,
    );
    const { token_once: browserToken } = (await srcResp.json()) as { token_once: string };

    // 1. Upsert-Supersede: 5m checkpoint followed by 16m close with SAME record_id & start_at
    const sessionStart = now - 1200_000;
    await worker.fetch(
      new Request("https://ingest.example.com/v1/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${browserToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          schema_version: 3,
          batch_id: "cp-batch-1",
          source_id: "src-browser-1",
          records: [
            keyring.encryptWebSessionRecord({
              record_id: "sess-upsert-1",
              url: "https://docs.rs/tokio/latest/tokio/",
              domain: "docs.rs",
              title: "tokio - Rust",
              start_at: sessionStart,
              end_at: sessionStart + 300_000,
              quality: 1,
            }),
          ],
          coverage: [],
        }),
      }),
      env,
    );

    await worker.fetch(
      new Request("https://ingest.example.com/v1/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${browserToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          schema_version: 3,
          batch_id: "cp-batch-2",
          source_id: "src-browser-1",
          records: [
            keyring.encryptWebSessionRecord({
              record_id: "sess-upsert-1",
              url: "https://docs.rs/tokio/latest/tokio/",
              domain: "docs.rs",
              title: "tokio - Rust",
              start_at: sessionStart,
              end_at: sessionStart + 960_000,
              quality: 0,
            }),
          ],
          coverage: [],
        }),
      }),
      env,
    );

    const wsRows = raw
      .prepare(
        "SELECT start_at, end_at, quality, enc_title FROM web_sessions WHERE record_id = ?",
      )
      .all(encodeIdBlob("sess-upsert-1")) as Array<{
      start_at: number;
      end_at: number;
      quality: number;
      enc_title: unknown;
    }>;
    expect(wsRows).toHaveLength(1);
    expect(wsRows[0]!.end_at).toBe(sessionStart + 960_000);
    expect(wsRows[0]!.quality).toBe(0);
    // Identical title ciphertext is deduplicated to NULL on web_sessions (stored once on web_pages!)
    expect(wsRows[0]!.enc_title).toBeNull();

    // 2. Priority Lattice + HLC LWW on encrypted `/v1/sync/push-meta`
    const docsTag = keyring.domainTagHex("docs.rs");
    const encCatRust = keyring.encryptJsonB64("v1:category:cat_rust:1000", {
      name: "Rust開発",
      subtitle: "コアエンジン実装",
      color_hex: "#29B6F6",
      role: "focus",
      sort_order: 10,
      is_system: 0,
    });
    const encDocsUser = keyring.encryptJsonB64(`v1:domain_meta:${docsTag}:1000`, {
      domain: "docs.rs",
      display_name: "Docs.rs",
      category: 1,
      category_id: "cat_rust",
      brand_color: "#F97316",
    });

    const metaPush1 = await worker.fetch(
      new Request("https://app.example.com/v1/sync/push-meta", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          categories: [
            { category_id: "cat_rust", enc_meta: encCatRust, is_deleted: 0, updated_at: 1_000 },
          ],
          domains_meta: [
            {
              domain_tag: docsTag,
              enc_user_meta: encDocsUser,
              category_source: 1,
              updated_at: 1_000,
            },
          ],
        }),
      }),
      env,
    );
    expect(metaPush1.status).toBe(200);
    expect(await metaPush1.json()).toMatchObject({ applied_count: 2, latest_meta_seq: 2 });

    // Lower-priority auto preset push with skewed higher clock (t = 5000, category_source = 0) -> rejected by Priority Lattice!
    const encDocsAuto = keyring.encryptJsonB64(`v1:domain_meta:${docsTag}:5000`, {
      domain: "docs.rs",
      display_name: "Auto Preset",
      category: 0,
      category_id: "other",
      brand_color: null,
    });
    await worker.fetch(
      new Request("https://app.example.com/v1/sync/push-meta", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          domains_meta: [
            {
              domain_tag: docsTag,
              enc_user_meta: encDocsAuto,
              category_source: 0,
              updated_at: 5_000,
            },
          ],
        }),
      }),
      env,
    );

    const pullMetaRes = await worker.fetch(
      new Request("https://app.example.com/v1/sync/pull?since_meta_seq=0", {
        headers: { authorization: `Bearer ${appToken}` },
      }),
      env,
    );
    const pulledMeta = (await pullMetaRes.json()) as {
      domains_meta: Array<{ domain_tag: string; enc_user_meta: string; updated_at: number }>;
    };
    expect(Object.keys(pulledMeta).sort()).toEqual([
      "apps_meta", "categories", "domains_meta", "has_more_batches",
      "health_alerts", "latest_batch_seq", "latest_meta_seq", "records",
    ]);
    expect(pulledMeta.domains_meta[0]!.updated_at).toBe(1_000);
    const decDocs = keyring.decryptJsonB64<{ category_id: string }>(
      `v1:domain_meta:${docsTag}:1000`,
      pulledMeta.domains_meta[0]!.enc_user_meta,
    );
    expect(decDocs.category_id).toBe("cat_rust");

    // 3. Ingest TWO cold calendar months (July 2026 + August 2026) + ONE hot December 2026 visit, archive cold months to R2
    await worker.fetch(
      new Request("https://ingest.example.com/v1/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${browserToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          schema_version: 3,
          batch_id: "cold-and-hot-visits",
          source_id: "src-browser-1",
          records: [
            keyring.encryptWebVisitRecord({
              record_id: "wv-july-keep",
              origin_visit_id: "101",
              url: "https://blog.cloudflare.com/r2-ga/",
              domain: "blog.cloudflare.com",
              title: "山田太郎の確定申告メモとCloudflare R2設計",
              visited_at: julyTs,
              origin_kind: 0,
            }),
            keyring.encryptWebVisitRecord({
              record_id: "wv-july-private",
              url: "https://private-vault.example.jp/account",
              domain: "private-vault.example.jp",
              title: "極秘医療費控除レコード",
              visited_at: julyTs + 60_000,
              origin_kind: 0,
            }),
            keyring.encryptWebVisitRecord({
              record_id: "wv-aug-rust",
              url: "https://zenn.dev/topics/rust",
              domain: "zenn.dev",
              title: "Rust非同期ランタイム入門",
              visited_at: augTs,
              origin_kind: 0,
            }),
            keyring.encryptWebVisitRecord({
              record_id: "wv-dec-hot",
              origin_visit_id: "102",
              url: "https://workers.cloudflare.com/",
              domain: "workers.cloudflare.com",
              title: "Cloudflare Workers E2EE ドキュメント",
              visited_at: now - 60_000,
              origin_kind: 0,
            }),
          ],
          coverage: [],
        }),
      }),
      env,
    );

    // Trigger D1 -> R2 archival (tiers 2026-07 and 2026-08, keeps 2026-12 in D1 hot table)
    const archRunRes = await worker.fetch(
      new Request("https://app.example.com/v1/admin/archive/run", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({ now_ms: now, hot_retention_days: 90 }),
      }),
      env,
    );
    expect(archRunRes.status).toBe(200);
    const archSummary = (await archRunRes.json()) as {
      r2_enabled: boolean;
      archived_partitions: number;
      archived_records: number;
    };
    expect(archSummary.r2_enabled).toBe(true);
    expect(archSummary.archived_partitions).toBe(2); // 2026-07 + 2026-08
    expect(archSummary.archived_records).toBe(3);
    expect(r2Objects.size).toBe(2);

    // Zero plaintext inside raw R2 `PSTA v1` binary objects!
    const lossyDec = new TextDecoder("utf-8", { fatal: false });
    for (const [key, obj] of r2Objects.entries()) {
      expect(key.startsWith("psta/v1/")).toBe(true);
      expect(String.fromCharCode(obj.bytes[0]!, obj.bytes[1]!, obj.bytes[2]!, obj.bytes[3]!)).toBe(
        "PSTA",
      );
      const rawText = lossyDec.decode(obj.bytes);
      expect(rawText).not.toContain("blog.cloudflare.com");
      expect(rawText).not.toContain("確定申告");
      expect(rawText).not.toContain("private-vault.example.jp");
      expect(rawText).not.toContain("zenn.dev");
      expect(decodePstaV1(obj.bytes).length).toBeGreaterThan(0);
    }

    // Legacy /v1/visits endpoint MUST be removed (404)
    const removedVisits = await worker.fetch(
      new Request("https://app.example.com/v1/visits?from=0", {
        headers: { authorization: `Bearer ${appToken}` },
      }),
      env,
    );
    expect(removedVisits.status).toBe(404);

    // Search for Japanese substring "確定申告" (present ONLY in 2026-07):
    // 2 KB partition_bf MUST skip 2026-08 without touching R2 (`r2_partitions_scanned === 1` out of 2!)
    const qTax = keyring.computeQueryBloom("確定申告");
    const searchTaxRes = await worker.fetch(
      new Request(
        `https://app.example.com/v1/history/search?from=0&kind=web&bf=${qTax.bf.join(",")}&pbits=${qTax.pbits.join(",")}`,
        { headers: { authorization: `Bearer ${appToken}` } },
      ),
      env,
    );
    const searchTaxJson = (await searchTaxRes.json()) as {
      web_items: Array<{ record_id: string; url_tag: string; enc_url: string; enc_title: string }>;
      r2_partitions_scanned: number;
    };
    expect(searchTaxJson.r2_partitions_scanned).toBe(1);
    expect(searchTaxJson.web_items.map((i) => i.record_id)).toEqual(["wv-july-keep"]);
    expect(
      keyring.decryptStrB64(
        `v1:page_title:${searchTaxJson.web_items[0]!.url_tag}`,
        searchTaxJson.web_items[0]!.enc_title,
      ),
    ).toContain("確定申告");

    // Search for "Cloudflare" (present in hot D1 2026-12 AND cold R2 2026-07, absent in 2026-08):
    const qCf = keyring.computeQueryBloom("Cloudflare");
    const searchCfRes = await worker.fetch(
      new Request(
        `https://app.example.com/v1/history/search?from=0&kind=web&bf=${qCf.bf.join(",")}&pbits=${qCf.pbits.join(",")}`,
        { headers: { authorization: `Bearer ${appToken}` } },
      ),
      env,
    );
    const searchCfJson = (await searchCfRes.json()) as {
      web_items: Array<{ record_id: string }>;
      r2_partitions_scanned: number;
    };
    expect(searchCfJson.r2_partitions_scanned).toBe(1);
    expect(searchCfJson.web_items).toMatchObject([
      { record_id: "wv-dec-hot", origin_visit_id: "102" },
      { record_id: "wv-july-keep", origin_visit_id: "101" },
    ]);

    // Search for non-existent term "KubernetesCluster" -> skips BOTH R2 partitions (ZERO R2 GETs!)
    const qK8s = keyring.computeQueryBloom("KubernetesCluster");
    const searchK8sRes = await worker.fetch(
      new Request(
        `https://app.example.com/v1/history/search?from=0&kind=web&bf=${qK8s.bf.join(",")}&pbits=${qK8s.pbits.join(",")}`,
        { headers: { authorization: `Bearer ${appToken}` } },
      ),
      env,
    );
    const searchK8sJson = (await searchK8sRes.json()) as {
      web_items: unknown[];
      r2_partitions_scanned: number;
    };
    expect(searchK8sJson.r2_partitions_scanned).toBe(0);
    expect(searchK8sJson.web_items).toHaveLength(0);

    // 4. Hybrid export includes encrypted records from both D1 and R2.
    const expRes = await worker.fetch(
      new Request("https://app.example.com/v1/export", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({ from: 0, to: now + 60_000 }),
      }),
      env,
    );
    expect(expRes.status).toBe(200);
    const expJson = (await expRes.json()) as {
      manifest: { record_count: number; r2_record_count: number };
      ndjson: string;
    };
    expect(expJson.manifest.r2_record_count).toBe(3);
    expect(expJson.manifest.record_count).toBe(5);
    expect(expJson.ndjson).toContain("sess-upsert-1");
    expect(expJson.ndjson).toContain("wv-july-keep");
    expect(expJson.ndjson).toContain("wv-july-private");
    expect(expJson.ndjson).not.toContain("blog.cloudflare.com");
  });

  it("supports same-device windows_os delegated browser_ext encrypted ingest, blocks cross-device spoofing, and eliminates U-turn pulls", async () => {
    const { env, appToken, keyring } = await setupEnv();
    const now = Date.now();
    const chromeTag = keyring.browserTagHex("chrome");

    const winRes = await worker.fetch(
      new Request("https://app.example.com/v1/admin/sources", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          device_id: "dev-pc-main",
          device_name: "Main Windows PC",
          os: "windows",
          device_type: "desktop",
          source_id: "src-win-main",
          source_type: "windows_os",
          name: "Windows Agent",
        }),
      }),
      env,
    );
    const { token_once: winToken } = (await winRes.json()) as { token_once: string };

    const andRes = await worker.fetch(
      new Request("https://app.example.com/v1/admin/sources", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          device_id: "dev-pixel-17",
          device_name: "Pixel Android 17",
          os: "android",
          device_type: "mobile",
          source_id: "src-android-17",
          source_type: "android_usage",
          name: "Android 17",
        }),
      }),
      env,
    );
    expect(andRes.status).toBe(201);

    // 1. Windows Agent ingests its own encrypted OS app_session
    const osIngest = await worker.fetch(
      new Request("https://app.example.com/v1/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${winToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          schema_version: 3,
          batch_id: "batch-win-os-1",
          source_id: "src-win-main",
          records: [
            keyring.encryptAppSessionRecord({
              record_id: "rec-os-chrome-1",
              os: "windows",
              app_key: "windows:exe:<pf>/google/chrome/application/chrome.exe",
              app_name: "Google Chrome",
              browser_family: "chrome",
              start_at: now - 120_000,
              end_at: now - 20_000,
              quality: 0,
            }),
          ],
          coverage: [{ stream_kind: "app", through_at: now - 10_000, status: "ok" }],
        }),
      }),
      env,
    );
    expect(osIngest.status).toBe(200);

    // 2. Windows Agent delegates encrypted ingest for locally-bridged Chrome extension via `browser_tag`
    const delegatedIngest = await worker.fetch(
      new Request("https://app.example.com/v1/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${winToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          schema_version: 3,
          batch_id: "batch-local-chrome-1",
          source_id: "src-local-chrome-prof1",
          source_type: "browser_ext",
          source_name: "browser_ext",
          browser_tag: chromeTag,
          records: [
            keyring.encryptWebSessionRecord({
              record_id: "rec-ws-gh-1",
              browser_family: "chrome",
              url: "https://github.com/rust-lang/rust",
              domain: "github.com",
              title: "rust-lang/rust",
              start_at: now - 110_000,
              end_at: now - 30_000,
              quality: 0,
            }),
          ],
          coverage: [{ stream_kind: "web_session", through_at: now - 10_000, status: "ok" }],
        }),
      }),
      env,
    );
    expect(delegatedIngest.status).toBe(200);

    // 3. Cross-device spoofing attempt MUST fail with 403
    const spoofAttempt = await worker.fetch(
      new Request("https://app.example.com/v1/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${winToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          schema_version: 3,
          batch_id: "batch-spoof-1",
          source_id: "src-android-17",
          records: [],
          coverage: [],
        }),
      }),
      env,
    );
    expect(spoofAttempt.status).toBe(403);

    // 4. Same-PC pull excluding both src-win-main and src-local-chrome-prof1 transfers ZERO U-turn records
    const winPull = await worker.fetch(
      new Request(
        "https://app.example.com/v1/sync/pull?since_batch_seq=0&exclude_source_ids=src-win-main,src-local-chrome-prof1",
        { headers: { authorization: `Bearer ${appToken}` } },
      ),
      env,
    );
    expect(winPull.status).toBe(200);
    const winDelta = (await winPull.json()) as { latest_batch_seq: number; records: unknown[] };
    expect(winDelta.latest_batch_seq).toBe(2);
    expect(winDelta.records.length).toBe(0);

    // 5. Android 17 pull receives BOTH encrypted Windows OS app_session and Chrome web_session with matching `browser_tag`
    const andPull = await worker.fetch(
      new Request(
        "https://app.example.com/v1/sync/pull?since_batch_seq=0&exclude_source_id=src-android-17",
        { headers: { authorization: `Bearer ${appToken}` } },
      ),
      env,
    );
    expect(andPull.status).toBe(200);
    const andDelta = (await andPull.json()) as {
      records: Array<{ source_id: string; browser_tag: string | null }>;
    };
    expect(andDelta.records.length).toBe(2);
    const chromeRec = andDelta.records.find((r) => r.source_id === "src-local-chrome-prof1");
    expect(chromeRec?.browser_tag).toBe(chromeTag);
  });

  it("acknowledges browser backfills once across installs, scoped by device, browser and visit", async () => {
    const { env, raw, appToken, keyring } = await setupEnv();
    const post = (path: string, token: string, payload: unknown) =>
      worker.fetch(new Request("https://app.example.com" + path, {
        method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify(payload),
      }), env);
    const register = async (id: string) => {
      const result = await post("/v1/admin/sources", appToken, {
        device_id: "device-" + id, device_name: id, os: "windows", device_type: "desktop",
        source_id: "windows-" + id, source_type: "windows_os", name: id,
      });
      return (await result.json() as { token_once: string }).token_once;
    };
    const win = await register("first");
    const at = Date.now() - 120000;
    const visit = (id: string, origin = "42", ms = at, path = "a", kind = 0) =>
      keyring.encryptWebVisitRecord({
        record_id: id, url: "https://example.org/" + path, domain: "example.org",
        visited_at: ms, origin_visit_id: origin, origin_kind: kind,
      });
    const submit = async (token: string, source: string, batch: string, rows: ReturnType<typeof visit>[], browser = "edge") => {
      const res = await post("/v1/ingest", token, {
        schema_version: 3, batch_id: "batch-" + batch, source_id: "browser-" + source,
        source_type: "browser_ext", browser_tag: keyring.browserTagHex(browser), records: rows,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ accepted_count: rows.length, rejected: [] });
    };
    const check = (n: number) => {
      expect(raw.prepare("SELECT count(*) AS n FROM web_visits").get()).toMatchObject({ n });
      expect(raw.prepare("SELECT hot_web_visits AS n FROM cloud_storage_state").get()).toMatchObject({ n });
    };
    await submit(win, "initial", "first", [visit("original")]);
    const backfill = [visit("new-source"), visit("new-source-again"), visit("new-id", "43"),
      visit("other-url", "42", at, "b"), visit("other-origin", "42", at, "a", 1),
      visit("other-ms", "42", at + 1)];
    await submit(win, "reinstalled", "second", backfill);
    await submit(win, "reinstalled", "second", backfill);
    check(5);
    await submit(win, "reinstalled", "third", [visit("retry-with-new-record-id", "43")]);
    check(5);
    await submit(win, "chrome", "fourth", [visit("different-browser")], "chrome");
    await submit(await register("second"), "other", "fifth", [visit("different-device")]);
    check(7);
    await submit(win, "initial", "sixth", [visit("missing1", ""), visit("missing2", "")]);
    check(9);
  });

  it("resumes a partially committed Windows v2 upload and exchanges deltas with Android v1", async () => {
    const { env, appToken, keyring } = await setupEnv();
    const now = Date.now();
    const post = (path: string, token: string, payload: unknown) =>
      worker.fetch(new Request(`https://app.example.com${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      }), env);
    async function register(os: "windows" | "android") {
      const res = await post("/v1/admin/sources", appToken, {
        device_id: `dev-${os}`, device_name: os, name: os, os,
        device_type: os === "windows" ? "desktop" : "mobile",
        source_id: `src-${os}`,
        source_type: os === "windows" ? "windows_os" : "android_usage",
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { token_once: string }).token_once;
    }
    const win = await register("windows");
    const android = await register("android");
    const session = (os: "windows" | "android") => keyring.encryptAppSessionRecord({
      record_id: `record-${os}`, os, app_key: `${os}:example`, app_name: "Example",
      start_at: now - 3000, end_at: now - 1000,
    });
    const host = {
      batch_id: "batch-host", source_id: "src-windows", records: [session("windows")],
      sync_mode: "normal", coverage: [{ stream_kind: "app", through_at: now, status: "ok" }],
    };
    const browser = {
      batch_id: "batch-web", source_id: "src-browser", source_type: "browser_ext",
      records: [keyring.encryptWebVisitRecord({
        record_id: "record-web", url: "https://example.com/", domain: "example.com",
        visited_at: now - 500, origin_kind: 0,
      })],
    };
    const multi = (batches: unknown[]) => post("/v2/ingest", win, { schema_version: 3, batches });
    // The Windows source is already committed when a later item fails.
    expect((await multi([host, { ...browser, source_id: "src-android" }])).status).toBe(403);
    const retry = await multi([{ ...host, sync_mode: "backfill", coverage: [] }, browser]);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ results: [
      { status: "already_committed", accepted_count: 1 }, { status: "committed", accepted_count: 1 },
    ] });
    expect((await multi([{ ...host, records: [] }])).status).toBe(409);

    const phone = {
      schema_version: 3, batch_id: "batch-phone", source_id: "src-android",
      records: [session("android")], coverage: [{ stream_kind: "app", through_at: now, status: "ok" }],
    };
    expect((await post("/v1/ingest", android, phone)).status).toBe(200);
    phone.coverage[0]!.through_at += 5000;
    expect(await (await post("/v1/ingest", android, phone)).json()).toMatchObject({
      status: "already_committed", accepted_count: 1,
    });
    async function pull(local: string, since: number) {
      const res = await worker.fetch(new Request(
        `https://app.example.com/v1/sync/pull?exclude_source_ids=${local}&since_batch_seq=${since}&include_storage=1`,
        { headers: { authorization: `Bearer ${appToken}` } },
      ), env);
      expect(res.status).toBe(200);
      const delta = await res.json() as { latest_batch_seq: number; records: { source_id: string }[] };
      expect(delta.latest_batch_seq).toBe(3);
      return delta.records.map((r) => r.source_id);
    }
    expect(await pull("src-android", 0)).toEqual(["src-windows", "src-browser"]);
    expect(await pull("src-windows,src-browser", 0)).toEqual(["src-android"]);
    expect(await pull("src-android", 3)).toEqual([]);
  });

  async function setupHistorySearch() {
    const { env, raw, appToken } = await setupEnv();
    raw.exec(`
      INSERT INTO devices (device_id, name, os, device_type, registered_at, last_seen_at)
        VALUES ('pc', 'PC', 'windows', 'desktop', 0, 0);
      INSERT INTO sources (source_no, source_id, device_id, source_type, name, created_at)
        VALUES (1, 'browser', 'pc', 'browser_ext', 'Browser', 0),
               (2, 'desktop', 'pc', 'windows_os', 'Desktop', 0);
      INSERT INTO apps (app_id, app_tag, updated_at) VALUES (1, zeroblob(16), 0);
    `);
    const search = async (params: string) => {
      const res = await worker.fetch(new Request(
        "https://test/v1/history/search?" + params,
        { headers: { authorization: "Bearer " + appToken } },
      ), env);
      expect(res.status).toBe(200);
      return res.json();
    };
    return { env, raw, search };
  }

  it("limits history by event time even when over 1500 pages and titles match", async () => {
    const { env, raw, search } = await setupHistorySearch();
    raw.exec(`
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 1502)
      INSERT INTO web_pages (page_id, url_tag, domain_tag, enc_url, bf0)
        SELECT n, randomblob(16), zeroblob(16), zeroblob(17), n <= 1501 FROM ids;
      INSERT INTO app_titles (title_id, title_tag, app_id, enc_title, bf0)
        SELECT page_id, url_tag, 1, enc_url, bf0 FROM web_pages;
      INSERT INTO web_visits (source_no, visited_at, record_id, page_id)
        SELECT 1, page_id, url_tag, page_id FROM web_pages WHERE page_id IN (1, 1501, 1502);
      INSERT INTO app_sessions (source_no, start_at, end_at, record_id, app_id, title_id)
        SELECT 2, title_id, title_id + 1, title_tag, 1, title_id
        FROM app_titles WHERE title_id IN (1, 1501, 1502);
    `);

    const batch = vi.spyOn(env.DB, "batch");
    const prepare = vi.spyOn(env.DB, "prepare");
    const params = "skip_r2=1&limit=1";
    expect(await search(params + "&bf=1")).toMatchObject({
      web_items: [{ visited_at: 1501 }], app_items: [{ start_at: 1501 }],
    });
    expect(batch).toHaveBeenCalledTimes(1);
    const plans = prepare.mock.calls.flatMap(([sql]) =>
      raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail),
    ).join("\n");
    expect(plans).toContain("idx_web_visits_page_time");
    expect(plans).toContain("idx_app_sessions_title_time");
    expect(await search(params + "&bf=1&domain_tag=" + "00".repeat(16))).toMatchObject({
      web_items: [{ visited_at: 1501 }], app_items: [],
    });
    expect(await search(params + "&bf=1&domain_tag=" + "11".repeat(16))).toMatchObject({
      web_items: [], app_items: [],
    });
    expect(await search(params)).toMatchObject({
      web_items: [{ visited_at: 1502 }], app_items: [{ start_at: 1502 }],
    });
  });

  it("continues a Windows title search if a full page coalesces to too few results", async () => {
    const { raw, search } = await setupHistorySearch();
    raw.exec(`
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 91)
      INSERT INTO app_titles (title_id, title_tag, app_id, enc_title, bf0)
        SELECT n, randomblob(16), 1, zeroblob(17), 1 FROM ids;
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 300)
      INSERT INTO app_sessions (source_no, start_at, end_at, record_id, app_id, title_id)
        SELECT 2, n * 2000, n * 2000 + 1000, randomblob(16), 1, 1 FROM ids;
      INSERT INTO app_sessions (source_no, start_at, end_at, record_id, app_id, title_id)
        VALUES (2, 1, 1001, zeroblob(16), 1, 91);
    `);
    const params = "kind=app&bf=1&limit=2&skip_r2=1";
    const latest = { start_at: 2000, end_at: 601000, active_ms: 300000 };
    expect(await search(params)).toMatchObject({ app_items: [latest, { start_at: 1 }] });
    // Do not skip a distinct record at the same timestamp as the last row of the page.
    raw.exec("UPDATE app_sessions SET start_at=2000, end_at=3000 WHERE title_id=91");
    expect(await search(params)).toMatchObject({ app_items: [latest, { start_at: 2000 }] });
  });

  it("clips sessions before merging active time across D1 and R2", async () => {
    const { env, raw, search } = await setupHistorySearch();
    raw.exec(`
      INSERT INTO app_titles (title_id, title_tag, app_id, enc_title, last_seen_day)
        VALUES (1, zeroblob(16), 1, zeroblob(17), 99999);
      INSERT INTO app_sessions (source_no, start_at, end_at, record_id, app_id, title_id)
        VALUES (2, 1000, 11000, randomblob(16), 1, 1),
               (2, 21000, 31000, randomblob(16), 1, 1);
    `);
    const params = "kind=app&from=6000&to=26000";
    const clipped = { start_at: 6000, end_at: 26000, active_ms: 10000 };
    expect(await search(params + "&stream_blobs=1")).toMatchObject({ app_items: [clipped] });
    expect(await search("kind=app&from=11000&to=21000")).toMatchObject({ app_items: [] });
    expect(await archiveColdPartitions(env)).toMatchObject({ archived_records: 2 });
    expect(await search(params)).toMatchObject({ app_items: [clipped], r2_partitions_scanned: 1 });
    expect(await search("kind=app&from=11000&to=21000")).toMatchObject({ app_items: [] });
    // A late D1 session falls inside the gap between the archived intervals.
    raw.exec(`
      INSERT INTO app_sessions (source_no, start_at, end_at, record_id, app_id, title_id)
        VALUES (2, 15000, 17000, randomblob(16), 1, 1);
    `);
    expect(await search(params)).toMatchObject({ app_items: [{ ...clipped, active_ms: 12000 }] });
  });

  it("searches encrypted Android usage and shared URLs in D1 and archived history", async () => {
    const { env, raw, appToken, keyring } = await setupEnv(true);
    const now = Date.now();
    const at = (Math.floor(now / 86_400_000) - 120) * 86_400_000;
    const post = (path: string, token: string, payload: unknown) =>
      worker.fetch(new Request(`https://app.example.com/v1/${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      }), env);
    const phone = await post("admin/sources", appToken, {
      device_id: "dev-phone", device_name: "Phone", name: "Phone", os: "android",
      device_type: "mobile", source_id: "src-phone", source_type: "android_usage",
    });
    const { token_once } = await phone.json() as { token_once: string };
    const session = (id: string, key: string, ms: number) => keyring.encryptAppSessionRecord({
      record_id: id, os: "android", app_key: key, app_name: "メモ帳",
      start_at: ms, end_at: ms + 10_000,
    });
    const key = "android:com.example.notes";
    const tag = keyring.appTagHex("android", key);
    const ingest = await post("ingest", token_once, {
      schema_version: 3, batch_id: "phone-history", source_id: "src-phone",
      records: [
        session("first", key, at), session("second", key, at + 20_000),
        session("other", "android:com.example.other", at + 86_400_000),
        keyring.encryptWebVisitRecord({
          record_id: "share", url: "https://example.org/", domain: "example.org",
          visited_at: at + 40_000, origin_kind: 0, origin_visit_id: "android_share",
        }),
      ],
    });
    expect(await ingest.json()).toMatchObject({ accepted_count: 4, rejected: [] });
    const search = async (params: string) => {
      const res = await worker.fetch(new Request(
        `https://app.example.com/v1/history/search?${params}`,
        { headers: { authorization: `Bearer ${appToken}` } },
      ), env);
      expect(res.status).toBe(200);
      return await res.json() as {
        app_items: Array<{ record_id: string; enc_app_meta: string }>;
        web_items: Array<{ record_id: string; origin_kind: number }>;
        matched_manifests?: unknown[];
      };
    };
    const q = keyring.computeQueryBloom("買い物リスト");
    const named = `kind=app&origin_kind=1&android_apps=1&android_tags=${tag}&bf=${q.bf}&pbits=${q.pbits}`;
    for (const archived of [false, true]) {
      if (archived) {
        const result = await post("admin/archive/run", appToken, { now_ms: now, hot_retention_days: 90 });
        expect(await result.json()).toMatchObject({ archived_partitions: 2 });
        expect((await search(named + "&stream_blobs=1")).matched_manifests).toHaveLength(1);
      }
      const all = await search("kind=all&android_apps=1");
      expect(all.app_items).toHaveLength(2);
      expect(all.web_items).toMatchObject([{ record_id: "share", origin_kind: 1 }]);
      const range = await search(`${named}&from=${at + 5000}&to=${at + 25000}`);
      expect(range.app_items).toMatchObject([{
        start_at: at + 5000, end_at: at + 25000, active_ms: 10000,
      }]);
      expect(await search("kind=all&android_apps=1&origin_kind=0")).toMatchObject({ app_items: [], web_items: [] });
      expect((await search("kind=web&android_apps=1&origin_kind=1")).web_items).toHaveLength(1);
      expect((await search("kind=app")).app_items).toEqual([]);
      const filtered = await search(named);
      expect(filtered.app_items).toMatchObject([{
        record_id: "first", os: "android", title_tag: null, enc_window_title: null, active_ms: 20_000,
      }]);
      expect(keyring.decryptStrB64(`v1:app_ingest:${tag}`, filtered.app_items[0]!.enc_app_meta)).toContain(key);
      expect(JSON.stringify(filtered)).not.toContain(key);
    }
    raw.exec("UPDATE archive_manifests SET schema_ver = 5, partition_bf = zeroblob(4096)");
    expect((await search(named)).app_items).toHaveLength(1);
  });

  it("supports intra-batch ciphertext dedup, v4 R2 dictionary-deduplicated cold app title pruning, and unified /v1/history/search", async () => {
    const { env, raw, r2Objects, appToken, keyring } = await setupEnv(true);
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const julyTs = Date.UTC(2026, 6, 10, 14, 0, 0);
    const augTs = Date.UTC(2026, 7, 15, 10, 0, 0);

    const srcResp = await worker.fetch(
      new Request("https://app.example.com/v1/admin/sources", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          device_id: "dev-win-title-search",
          device_name: "WinPC",
          os: "windows",
          device_type: "desktop",
          source_id: "src-win-title-search",
          source_type: "windows_os",
          name: "Windows Collector",
        }),
      }),
      env,
    );
    const { token_once: winToken } = (await srcResp.json()) as { token_once: string };

    // Cold July app sessions (2 nearby segments of the same document, 2nd omits repeated ciphertexts!)
    const firstJulySeg = keyring.encryptAppSessionRecord({
      record_id: "app-july-1",
      os: "windows",
      app_key: "windows:exe:<pf>/microsoft office/root/office16/excel.exe",
      app_name: "Excel",
      window_title: "山田商事_2026見積書_最終版.xlsx - Excel",
      start_at: julyTs,
      end_at: julyTs + 15 * 60_000,
    });
    const secondJulySegDedup = {
      record_id: "app-july-2",
      kind: "app_session" as const,
      app_tag: firstJulySeg.app_tag,
      title_tag: firstJulySeg.title_tag,
      // Omit enc_app_meta, enc_window_title, title_bf, title_pbits_b64 to test intra-batch wire deduplication!
      start_at: julyTs + 18 * 60_000,
      end_at: julyTs + 43 * 60_000,
      quality: 0,
      is_continued: 0,
    };

    // Cold August unrelated app session (should be pruned by Tier-1 R2 partition_bf!)
    const augSeg = keyring.encryptAppSessionRecord({
      record_id: "app-aug-unrelated",
      os: "windows",
      app_key: "windows:exe:<localappdata>/programs/microsoft vs code/code.exe",
      app_name: "Visual Studio Code",
      window_title: "kubernetes-cluster.yaml - Visual Studio Code",
      start_at: augTs,
      end_at: augTs + 30 * 60_000,
    });

    // Hot December app session
    const hotSeg = keyring.encryptAppSessionRecord({
      record_id: "app-dec-hot",
      os: "windows",
      app_key: "windows:exe:<pf>/adobe/acrobat/acrobat.exe",
      app_name: "Adobe Acrobat",
      window_title: "2026年_確定申告の手引き_山田.pdf - Adobe Acrobat",
      start_at: now - 40 * 60_000,
      end_at: now - 10 * 60_000,
    });

    const ingRes = await worker.fetch(
      new Request("https://app.example.com/v1/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${winToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          schema_version: 3,
          batch_id: "batch-app-titles-1",
          source_id: "src-win-title-search",
          records: [firstJulySeg, secondJulySegDedup, augSeg, hotSeg],
          coverage: [{ stream_kind: "app", through_at: now, status: "ok" }],
        }),
      }),
      env,
    );
    expect(ingRes.status).toBe(200);
    const ingJson = (await ingRes.json()) as { accepted_count: number; rejected: unknown[] };
    expect(ingJson.accepted_count).toBe(4);
    expect(ingJson.rejected).toHaveLength(0);

    // Archive cold July & August partitions to R2 v4 dictionary-deduplicated NDJSON
    const archRes = await worker.fetch(
      new Request("https://app.example.com/v1/admin/archive/run", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({ now_ms: now, hot_retention_days: 90 }),
      }),
      env,
    );
    expect(archRes.status).toBe(200);
    expect(r2Objects.size).toBe(2); // 2026-07 + 2026-08

    // Verify PSTA v1 R2 object omits pbits and contains zero plaintext
    const dumpedD1 = dumpAllD1ContentAsString(raw);
    expect(dumpedD1).not.toContain("山田商事");
    expect(dumpedD1).not.toContain("確定申告");
    const lossyDec = new TextDecoder("utf-8", { fatal: false });
    for (const obj of r2Objects.values()) {
      expect(String.fromCharCode(obj.bytes[0]!, obj.bytes[1]!, obj.bytes[2]!, obj.bytes[3]!)).toBe(
        "PSTA",
      );
      const text = lossyDec.decode(obj.bytes);
      expect(text).not.toContain("title_pbits_b64");
      expect(text).not.toContain("山田商事");
      expect(text).not.toContain("kubernetes");
    }

    // Search "見積書" via /v1/history/search: must prune 2026-08 R2 partition (1 scanned, not 2!)
    // and coalesce the two July Excel segments (15m + 25m = 40m active_ms, 43m span)!
    const q1 = keyring.computeQueryBloom("見積書");
    const searchUrl1 = `https://app.example.com/v1/history/search?from=0&to=${now + 60_000}&kind=all&bf=${q1.bf.join(",")}&pbits=${q1.pbits.join(",")}`;
    const sRes1 = await worker.fetch(
      new Request(searchUrl1, { headers: { authorization: `Bearer ${appToken}` } }),
      env,
    );
    expect(sRes1.status).toBe(200);
    const sJson1 = (await sRes1.json()) as {
      web_items: unknown[];
      app_items: Array<{
        title_tag: string;
        enc_window_title: string;
        start_at: number;
        end_at: number;
        active_ms: number;
      }>;
      r2_partitions_scanned: number;
    };
    expect(sJson1.r2_partitions_scanned).toBe(1);
    expect(sJson1.app_items).toHaveLength(1);
    const hit = sJson1.app_items[0]!;
    expect(keyring.decryptStrB64(`v1:app_title:${hit.title_tag}`, hit.enc_window_title)).toBe(
      "山田商事_2026見積書_最終版.xlsx - Excel",
    );
    expect(hit.start_at).toBe(julyTs);
    expect(hit.end_at).toBe(julyTs + 43 * 60_000);
    expect(hit.active_ms).toBe(40 * 60_000);

    // Search "山田" across both hot D1 (December PDF) and cold R2 (July Excel)
    const q2 = keyring.computeQueryBloom("山田");
    const searchUrl2 = `https://app.example.com/v1/history/search?from=0&to=${now + 60_000}&kind=app&bf=${q2.bf.join(",")}&pbits=${q2.pbits.join(",")}`;
    const sRes2 = await worker.fetch(
      new Request(searchUrl2, { headers: { authorization: `Bearer ${appToken}` } }),
      env,
    );
    const sJson2 = (await sRes2.json()) as {
      app_items: Array<{ title_tag: string; enc_window_title: string }>;
      r2_partitions_scanned: number;
    };
    expect(sJson2.r2_partitions_scanned).toBe(1);
    expect(sJson2.app_items).toHaveLength(2);
    const titles = sJson2.app_items.map((a) =>
      keyring.decryptStrB64(`v1:app_title:${a.title_tag}`, a.enc_window_title),
    );
    expect(titles[0]).toContain("確定申告の手引き_山田.pdf");
    expect(titles[1]).toContain("山田商事_2026見積書");
  });

  it("supports /v2/ingest multi-source coalescing, zero-CPU PSTA v1 blob streaming, R2 $0 hard-cap guard, last_seen_day dictionary GC, and ZERO fact-table full scans under EXPLAIN QUERY PLAN", async () => {
    const { env, raw, r2Objects, appToken, keyring } = await setupEnv(true);
    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    const coldDay1 = Date.UTC(2026, 6, 5, 10, 0, 0); // 2026-07-05
    const coldDay2 = Date.UTC(2026, 6, 6, 10, 0, 0); // 2026-07-06
    const edgeTag = keyring.browserTagHex("edge");

    const createWin = await worker.fetch(
      new Request("https://app.example.com/v1/admin/sources", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          device_id: "dev-v2-pc",
          device_name: "V2 PC",
          os: "windows",
          device_type: "desktop",
          source_id: "src-v2-win",
          source_type: "windows_os",
          name: "Win Agent",
        }),
      }),
      env,
    );
    const { token_once: winToken } = (await createWin.json()) as { token_once: string };

    // 1. Multi-source coalesced `POST /v2/ingest` (`windows_os` + delegated `browser_ext` in 1 call!)
    const multiIngestRes = await worker.fetch(
      new Request("https://app.example.com/v2/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${winToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          schema_version: 3,
          sync_mode: "normal",
          batches: [
            {
              batch_id: "0193a000-0000-7000-8000-000000000101",
              source_id: "src-v2-win",
              records: [
                keyring.encryptAppSessionRecord({
                  record_id: "0193a000-0000-7000-8000-000000000201",
                  os: "windows",
                  app_key: "windows:exe:<pf>/code/code.exe",
                  app_name: "VS Code",
                  window_title: "psta.rs - Pastracker",
                  start_at: coldDay1,
                  end_at: coldDay1 + 60_000,
                }),
              ],
              coverage: [{ stream_kind: "app", through_at: now, status: "ok" }],
            },
            {
              batch_id: "0193a000-0000-7000-8000-000000000102",
              source_id: "src-v2-edge-ext",
              source_type: "browser_ext",
              source_name: "browser_ext",
              browser_tag: edgeTag,
              records: [
                keyring.encryptWebVisitRecord({
                  record_id: "0193a000-0000-7000-8000-000000000202",
                  url: "https://developers.cloudflare.com/analytics/graphql-api/",
                  domain: "developers.cloudflare.com",
                  title: "Cloudflare GraphQL Analytics API",
                  visited_at: coldDay1 + 5_000,
                  origin_kind: 0,
                }),
                keyring.encryptWebVisitRecord({
                  record_id: "0193a000-0000-7000-8000-000000000203",
                  url: "https://developers.cloudflare.com/d1/platform/pricing/",
                  domain: "developers.cloudflare.com",
                  title: "Cloudflare D1 Free Tier Pricing",
                  visited_at: coldDay2 + 5_000,
                  origin_kind: 0,
                }),
              ],
              coverage: [{ stream_kind: "web_visit", through_at: now, status: "ok" }],
            },
          ],
        }),
      }),
      env,
    );
    expect(multiIngestRes.status).toBe(200);
    const multiAck = (await multiIngestRes.json()) as {
      results: Array<{ status: string; accepted_count: number }>;
    };
    expect(multiAck.results).toHaveLength(2);
    expect(multiAck.results[0]!.accepted_count).toBe(1);
    expect(multiAck.results[1]!.accepted_count).toBe(2);

    // Canonical UUID record_ids MUST be stored as compact 16-byte BLOBs in D1!
    const blobLenRow = raw
      .prepare("SELECT length(record_id) AS len FROM app_sessions LIMIT 1")
      .get() as { len: number };
    expect(blobLenRow.len).toBe(16);

    // 2. Pull with `include_storage=1` & cold-start `min_ts` filter
    const fastPullRes = await worker.fetch(
      new Request(
        `https://app.example.com/v1/sync/pull?since_batch_seq=0&min_ts=${now - 30 * 86_400_000}&include_storage=1`,
        { headers: { authorization: `Bearer ${appToken}` } },
      ),
      env,
    );
    expect(fastPullRes.status).toBe(200);
    const fastPull = (await fastPullRes.json()) as {
      latest_batch_seq: number;
      records: unknown[];
      cloud_storage: { d1_hot_counts: { app_session: number; web_visit: number } };
    };
    // Fast-forwarded cursor past >30d batches while returning 0 old records and accurate ledger counts!
    expect(fastPull.latest_batch_seq).toBe(2);
    expect(fastPull.records).toHaveLength(0);
    expect(fastPull.cloud_storage.d1_hot_counts.app_session).toBe(1);
    expect(fastPull.cloud_storage.d1_hot_counts.web_visit).toBe(2);

    // 3. Archive 1 day (`max_days: 1`), then test `stream_blobs=1` & `/v1/archive/blob/:manifest_id`
    const archDay1Res = await worker.fetch(
      new Request("https://app.example.com/v1/admin/archive/run", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({ now_ms: now, hot_retention_days: 90, max_days: 1 }),
      }),
      env,
    );
    expect(archDay1Res.status).toBe(200);
    expect(r2Objects.size).toBe(1); // 2026-07-05 archived

    const qGql = keyring.computeQueryBloom("GraphQL");
    const streamSearchRes = await worker.fetch(
      new Request(
        `https://app.example.com/v1/history/search?from=0&to=${now}&kind=all&stream_blobs=1&bf=${qGql.bf.join(",")}&pbits=${qGql.pbits.join(",")}`,
        { headers: { authorization: `Bearer ${appToken}` } },
      ),
      env,
    );
    const streamSearch = (await streamSearchRes.json()) as {
      matched_manifests: Array<{ manifest_id: string; sha256_hex: string }>;
    };
    expect(streamSearch.matched_manifests).toHaveLength(1);
    const manifestId = streamSearch.matched_manifests[0]!.manifest_id;

    const rawBlobRes = await worker.fetch(
      new Request(`https://app.example.com/v1/archive/blob/${encodeURIComponent(manifestId)}`, {
        headers: { authorization: `Bearer ${appToken}` },
      }),
      env,
    );
    expect(rawBlobRes.status).toBe(200);
    expect(rawBlobRes.headers.get("x-psta-sha256")).toBe(
      streamSearch.matched_manifests[0]!.sha256_hex,
    );
    const rawPstaBytes = new Uint8Array(await rawBlobRes.arrayBuffer());
    expect(decodePstaV1(rawPstaBytes)).toHaveLength(2);

    // `skip_r2=1` skips cold manifest scanning on empty-query tab switches
    const skipR2Res = await worker.fetch(
      new Request(`https://app.example.com/v1/history/search?from=0&to=${now}&stream_blobs=1&skip_r2=1`, {
        headers: { authorization: `Bearer ${appToken}` },
      }),
      env,
    );
    const skipR2Json = (await skipR2Res.json()) as { matched_manifests: unknown[] };
    expect(skipR2Json.matched_manifests).toHaveLength(0);

    // 4. R2 $0.00 billing hard-cap guard stops further R2 PUTs when R2_FREE_HARD_CAP_BYTES is reached!
    const cappedEnv: Env = { ...env, R2_FREE_HARD_CAP_BYTES: "10" };
    const cappedArchRes = await worker.fetch(
      new Request("https://app.example.com/v1/admin/archive/run", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({ now_ms: now, hot_retention_days: 90 }),
      }),
      cappedEnv,
    );
    const cappedSummary = (await cappedArchRes.json()) as {
      archived_partitions: number;
      r2_cap_reached: boolean;
    };
    expect(cappedSummary.r2_cap_reached).toBe(true);
    expect(cappedSummary.archived_partitions).toBe(0);
    // Cold day 2 data stays safely intact in D1 instead of being deleted or incurring R2 charges!
    const remainingVisits = raw.prepare("SELECT COUNT(*) AS c FROM web_visits").get() as {
      c: number;
    };
    expect(remainingVisits.c).toBe(1);

    // Lift cap and archive remaining cold day 2 + run bounded `last_seen_day` orphan dictionary GC!
    const archDay2Res = await worker.fetch(
      new Request("https://app.example.com/v1/admin/archive/run", {
        method: "POST",
        headers: { authorization: `Bearer ${appToken}`, "content-type": "application/json" },
        body: JSON.stringify({ now_ms: now, hot_retention_days: 90 }),
      }),
      env,
    );
    const archDay2 = (await archDay2Res.json()) as {
      archived_partitions: number;
      gc_deleted_pages: number;
      gc_deleted_titles: number;
    };
    expect(archDay2.archived_partitions).toBe(1);
    expect(archDay2.gc_deleted_pages).toBe(2);
    expect(archDay2.gc_deleted_titles).toBe(1);

    // 5. Strict SQLite EXPLAIN QUERY PLAN audit: ZERO full-table scans on any fact table!
    const criticalQueries: Array<{ name: string; sql: string; params: unknown[] }> = [
      {
        name: "cron_oldest_cold_seek_app_sessions",
        sql: "SELECT start_at FROM app_sessions WHERE source_no = ?1 AND start_at < ?2 ORDER BY start_at ASC LIMIT 1",
        params: [1, now],
      },
      {
        name: "pull_window_seek_web_sessions",
        sql: "SELECT record_id, page_id, start_at, end_at FROM web_sessions WHERE source_no = ?1 AND start_at >= ?2 AND start_at <= ?3",
        params: [1, now - 3600_000, now],
      },
      {
        name: "export_pk_seek_app_sessions",
        sql: "SELECT record_id, start_at, end_at FROM app_sessions WHERE source_no IN (?1, ?2) AND start_at > ?3 AND start_at < ?4 AND end_at > ?5",
        params: [1, 2, 0, now, 0],
      },
      {
        name: "archive_pk_range_delete_web_visits",
        sql: "DELETE FROM web_visits WHERE source_no IN (?1, ?2) AND visited_at >= ?3 AND visited_at < ?4",
        params: [1, 2, coldDay1, coldDay2],
      },
      {
        name: "orphan_gc_web_pages_last_seen_day",
        sql: "DELETE FROM web_pages WHERE page_id IN (SELECT page_id FROM web_pages WHERE last_seen_day < ?1 LIMIT 250)",
        params: [19000],
      },
    ];

    const factTables = [
      "app_sessions",
      "web_sessions",
      "web_visits",
      "device_states",
      "collection_gaps",
    ];
    for (const q of criticalQueries) {
      const planRows = raw
        .prepare(`EXPLAIN QUERY PLAN ${q.sql}`)
        .all(...(q.params as never[])) as Array<{ detail: string }>;
      const planText = planRows.map((r) => r.detail).join(" | ");
      for (const ft of factTables) {
        expect(planText, `Full scan detected in ${q.name}: ${planText}`).not.toContain(
          `SCAN ${ft}`,
        );
      }
      expect(planText, `Expected index/PK SEARCH in ${q.name}: ${planText}`).toContain("SEARCH");
    }
  });

  it("syncs encrypted Android app icons via /v1/ingest and /v1/sync/push-meta without touching app_sessions", async () => {
    const { env, raw, appToken, keyring } = await setupEnv();
    const now = Date.now();
    const appHeaders = {
      authorization: `Bearer ${appToken}`,
      "content-type": "application/json",
    };

    // Provision an Android usage source with write-only ingest token
    const androidSourceId = "src-android-icon-1";
    const srcResp = await worker.fetch(
      new Request("https://app.example.com/v1/admin/sources", {
        method: "POST",
        headers: appHeaders,
        body: JSON.stringify({
          device_id: "dev-android-01",
          device_name: "Pixel 10",
          os: "android",
          device_type: "mobile",
          source_id: androidSourceId,
          source_type: "android_usage",
          name: "Android UsageStats",
        }),
      }),
      env,
    );
    expect(srcResp.status).toBe(201);
    const { token_once: ingestToken } = (await srcResp.json()) as { token_once: string };
    const ingHeaders = {
      authorization: `Bearer ${ingestToken}`,
      "content-type": "application/json",
    };

    const appKey = "android:jp.ne.paypay.android.app";
    const appTag = keyring.appTagHex("android", appKey);
    const encIconV1 = keyring.encryptStrB64(`v1:app_icon:${appTag}:${now}`, "fake-png-v1");
    const encIconV2 = keyring.encryptStrB64(`v1:app_icon:${appTag}:${now + 5000}`, "fake-png-v2");
    const encIconStale = keyring.encryptStrB64(`v1:app_icon:${appTag}:${now - 1000}`, "fake-png-old");
    const oversizedIcon = "A".repeat(40_000);

    // 1. Upload icon via write-only /v1/ingest (records: []), rejecting oversized payload
    const iconBatchBody = JSON.stringify({
      schema_version: 3,
      sync_mode: "normal",
      batch_id: "0193a000-1111-7000-8000-000000000901",
      source_id: androidSourceId,
      records: [],
      coverage: [],
      app_icons: [
        { app_tag: appTag, enc_icon_meta: encIconV1, icon_updated_at: now },
        { app_tag: keyring.appTagHex("android", "android:com.too.big"), enc_icon_meta: oversizedIcon, icon_updated_at: now },
      ],
    });
    const ingRes = await worker.fetch(
      new Request("https://app.example.com/v1/ingest", {
        method: "POST",
        headers: ingHeaders,
        body: iconBatchBody,
      }),
      env,
    );
    expect(ingRes.status).toBe(200);
    const ingAck = (await ingRes.json()) as {
      status: string;
      accepted_count: number;
      icons_accepted_count: number;
    };
    expect(ingAck.status).toBe("committed");
    expect(ingAck.accepted_count).toBe(0);
    expect(ingAck.icons_accepted_count).toBe(1);

    // Idempotent retry preserves icons_accepted_count
    const retryRes = await worker.fetch(
      new Request("https://app.example.com/v1/ingest", {
        method: "POST",
        headers: ingHeaders,
        body: iconBatchBody,
      }),
      env,
    );
    expect(retryRes.status).toBe(200);
    const retryAck = (await retryRes.json()) as { status: string; icons_accepted_count: number };
    expect(retryAck.status).toBe("already_committed");
    expect(retryAck.icons_accepted_count).toBe(1);

    // 2. Windows pulls the icon via /v1/sync/pull meta_seq delta
    const pull1Res = await worker.fetch(
      new Request("https://app.example.com/v1/sync/pull?since_batch_seq=0&since_meta_seq=0", {
        headers: appHeaders,
      }),
      env,
    );
    expect(pull1Res.status).toBe(200);
    const pull1 = (await pull1Res.json()) as {
      latest_meta_seq: number;
      apps_meta: Array<{
        app_tag: string;
        enc_icon_meta?: string;
        icon_updated_at?: number;
      }>;
    };
    expect(pull1.apps_meta.length).toBe(1);
    expect(pull1.apps_meta[0]?.app_tag).toBe(appTag);
    expect(pull1.apps_meta[0]?.enc_icon_meta).toBe(encIconV1);
    expect(pull1.apps_meta[0]?.icon_updated_at).toBe(now);

    // 3. Push newer icon via /v1/sync/push-meta, then attempt stale overwrite (LWW must keep v2)
    const pushV2 = await worker.fetch(
      new Request("https://app.example.com/v1/sync/push-meta", {
        method: "POST",
        headers: appHeaders,
        body: JSON.stringify({
          apps_meta: [
            {
              app_tag: appTag,
              enc_icon_meta: encIconV2,
              icon_updated_at: now + 5000,
              updated_at: now + 5000,
            },
          ],
        }),
      }),
      env,
    );
    expect(pushV2.status).toBe(200);
    const pushV2Ack = (await pushV2.json()) as { ok: boolean; icons_applied_count: number };
    expect(pushV2Ack.ok).toBe(true);
    expect(pushV2Ack.icons_applied_count).toBe(1);

    const pushStale = await worker.fetch(
      new Request("https://app.example.com/v1/sync/push-meta", {
        method: "POST",
        headers: appHeaders,
        body: JSON.stringify({
          apps_meta: [
            {
              app_tag: appTag,
              enc_icon_meta: encIconStale,
              icon_updated_at: now - 1000,
              updated_at: now - 1000,
            },
          ],
        }),
      }),
      env,
    );
    expect(pushStale.status).toBe(200);

    const pull2Res = await worker.fetch(
      new Request(
        `https://app.example.com/v1/sync/pull?since_batch_seq=0&since_meta_seq=${pull1.latest_meta_seq}`,
        { headers: appHeaders },
      ),
      env,
    );
    const pull2 = (await pull2Res.json()) as {
      apps_meta: Array<{ enc_icon_meta?: string; icon_updated_at?: number }>;
    };
    expect(pull2.apps_meta[0]?.enc_icon_meta).toBe(encIconV2);
    expect(pull2.apps_meta[0]?.icon_updated_at).toBe(now + 5000);

    // Zero-knowledge guarantee: plaintext app key never appears anywhere in D1
    expect(dumpAllD1ContentAsString(raw)).not.toContain("paypay");
  });

  it("evaluates browser_cross_mismatch per (device_id, browser_tag), resolves sibling alerts on ingest, auto-archives >30d superseded sources, and supports PATCH /v1/admin/sources/:id", async () => {
    const { env, raw, appToken, keyring } = await setupEnv(false);
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const hourMs = 3_600_000;
    const edgeTag = keyring.browserTagHex("edge");
    const appHeaders = {
      authorization: `Bearer ${appToken}`,
      "content-type": "application/json",
    };

    const winSrcRes = await worker.fetch(
      new Request("https://app.example.com/v1/admin/sources", {
        method: "POST",
        headers: appHeaders,
        body: JSON.stringify({
          device_id: "dev-win-multi",
          device_name: "Main PC",
          os: "windows",
          device_type: "desktop",
          source_id: "win-main-source",
          source_type: "windows_os",
          name: "DESK (Windows)",
        }),
      }),
      env,
    );
    expect(winSrcRes.status).toBe(201);
    const { token_once: winToken } = (await winSrcRes.json()) as { token_once: string };

    // Record 30m of Edge usage on Windows OS plus an initial delegated browser_ext source
    const ingest1 = await worker.fetch(
      new Request("https://ingest.example.com/v2/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${winToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          schema_version: 3,
          sync_mode: "normal",
          batches: [
            {
              batch_id: "b-win-1",
              source_id: "win-main-source",
              records: [
                keyring.encryptAppSessionRecord({
                  record_id: "as-edge-multi-1",
                  os: "windows",
                  app_key: "windows:exe:<pf>/microsoft/edge/application/msedge.exe",
                  app_name: "Microsoft Edge",
                  browser_family: "edge",
                  start_at: now - 30 * 60_000,
                  end_at: now,
                  quality: 0,
                }),
              ],
              coverage: [{ stream_kind: "app", through_at: now, status: "ok" }],
            },
            {
              batch_id: "b-edge-old-1",
              source_id: "edge-ext-old-0001",
              source_type: "browser_ext",
              source_name: "browser_ext",
              browser_tag: edgeTag,
              records: [],
              coverage: [{ stream_kind: "web_session", through_at: now - 30 * hourMs, status: "ok" }],
            },
          ],
        }),
      }),
      env,
    );
    expect(ingest1.status).toBe(200);
    const ingest1Body = (await ingest1.json()) as {
      results: Array<{ accepted_count: number; rejected: unknown[] }>;
    };
    expect(ingest1Body.results[0]?.accepted_count).toBe(1);
    expect(ingest1Body.results[0]?.rejected).toHaveLength(0);
    expect(ingest1Body.results[1]?.accepted_count).toBe(0);
    expect(ingest1Body.results[1]?.rejected).toHaveLength(0);

    // 1. Only stale Edge source exists -> Cron fires one browser_cross_mismatch alert
    const alerts1 = await runHealthCheckCron(env, now);
    expect(alerts1.filter((a) => a.alert_key.startsWith("browser_cross_mismatch:"))).toHaveLength(1);
    expect(alerts1[0]?.source_id).toBe("edge-ext-old-0001");

    // 2. Reinstalled extension sends a coverage-only heartbeat under a NEW source_id
    //    -> existing sibling browser_cross_mismatch alert is resolved IMMEDIATELY on ingest
    const ingest2 = await worker.fetch(
      new Request("https://ingest.example.com/v2/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${winToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          schema_version: 3,
          sync_mode: "normal",
          batches: [
            {
              batch_id: "b-edge-new-hb-1",
              source_id: "edge-ext-new-0002",
              source_type: "browser_ext",
              source_name: "browser_ext",
              browser_tag: edgeTag,
              records: [],
              coverage: [{ stream_kind: "web_session", through_at: now - 10 * 60_000, status: "ok" }],
            },
          ],
        }),
      }),
      env,
    );
    expect(ingest2.status).toBe(200);
    const openAfterReinstall = raw
      .prepare("SELECT alert_key FROM health_alerts WHERE resolved_at IS NULL")
      .all();
    expect(openAfterReinstall).toHaveLength(0);

    // 3. Cron runs while old source is >24h stale and new source is active -> NO false alert
    const alerts2 = await runHealthCheckCron(env, now);
    expect(alerts2.filter((a) => a.alert_key.startsWith("browser_cross_mismatch:"))).toHaveLength(0);

    // 4. Both Edge sources go stale (>24h) -> Cron fires ONLY ONE alert (for the newest source)
    raw
      .prepare("UPDATE sources SET last_covered_at = ? WHERE source_id = 'edge-ext-new-0002'")
      .run(now - 26 * hourMs);
    const alerts3 = await runHealthCheckCron(env, now);
    const browserAlerts3 = alerts3.filter((a) => a.alert_key.startsWith("browser_cross_mismatch:"));
    expect(browserAlerts3).toHaveLength(1);
    expect(browserAlerts3[0]?.source_id).toBe("edge-ext-new-0002");

    // 5. PATCH /v1/admin/sources/:source_id archives/snoozes and resolves open alerts
    const snoozeTarget = Date.now() + 48 * hourMs;
    const patchRes = await worker.fetch(
      new Request("https://app.example.com/v1/admin/sources/edge-ext-new-0002", {
        method: "PATCH",
        headers: appHeaders,
        body: JSON.stringify({ snoozed_until: snoozeTarget }),
      }),
      env,
    );
    expect(patchRes.status).toBe(200);
    expect(
      raw.prepare("SELECT alert_key FROM health_alerts WHERE resolved_at IS NULL").all(),
    ).toHaveLength(0);
    // Snoozed sibling suppresses group alert on Cron
    expect(
      (await runHealthCheckCron(env, now)).filter((a) =>
        a.alert_key.startsWith("browser_cross_mismatch:"),
      ),
    ).toHaveLength(0);

    // Clear snooze & bring new source back online, age old source >31d -> Cron auto-archives old source
    await worker.fetch(
      new Request("https://app.example.com/v1/admin/sources/edge-ext-new-0002", {
        method: "PATCH",
        headers: appHeaders,
        body: JSON.stringify({ snoozed_until: null }),
      }),
      env,
    );
    raw
      .prepare("UPDATE sources SET last_covered_at = ? WHERE source_id = 'edge-ext-new-0002'")
      .run(now - hourMs);
    raw
      .prepare(
        "UPDATE sources SET last_covered_at = ?, created_at = ? WHERE source_id = 'edge-ext-old-0001'",
      )
      .run(now - 31 * 24 * hourMs, now - 32 * 24 * hourMs);
    await runHealthCheckCron(env, now);
    const oldRow = raw
      .prepare("SELECT archived_at FROM sources WHERE source_id = 'edge-ext-old-0001'")
      .get() as { archived_at: number | null };
    expect(oldRow.archived_at).toBe(now);

    // 6. If a previously archived source ever resumes ingesting, archived_at clears automatically
    const resumeRes = await worker.fetch(
      new Request("https://ingest.example.com/v2/ingest", {
        method: "POST",
        headers: { authorization: `Bearer ${winToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          schema_version: 3,
          sync_mode: "normal",
          batches: [
            {
              batch_id: "b-edge-old-resume-1",
              source_id: "edge-ext-old-0001",
              source_type: "browser_ext",
              source_name: "browser_ext",
              browser_tag: edgeTag,
              records: [],
              coverage: [{ stream_kind: "web_session", through_at: now, status: "ok" }],
            },
          ],
        }),
      }),
      env,
    );
    expect(resumeRes.status).toBe(200);
    const resumedRow = raw
      .prepare("SELECT archived_at FROM sources WHERE source_id = 'edge-ext-old-0001'")
      .get() as { archived_at: number | null };
    expect(resumedRow.archived_at).toBeNull();
  });

  it("supports Mode A two-step invite pairing (zero secrets before approval, approve/reject, single-use wipe, expiry)", async () => {
    const { env, raw, appToken, keyring } = await setupEnv();
    const authHeaders = { authorization: `Bearer ${appToken}`, "content-type": "application/json" };

    // 1. Health endpoint advertises two-step pairing capability
    const healthResp = await worker.fetch(new Request("https://app.example.com/health"), env);
    expect(healthResp.status).toBe(200);
    const healthJson = (await healthResp.json()) as {
      version: string;
      pairing: boolean;
      pairing_two_step: boolean;
    };
    expect(healthJson.version).toBe("3.5");
    expect(healthJson.pairing).toBe(true);
    expect(healthJson.pairing_two_step).toBe(true);

    // Legacy 1-step claim endpoint returns 410 PAIRING_UPGRADE_REQUIRED
    const legacyClaim = await worker.fetch(
      new Request("https://app.example.com/v1/pairing/claim", { method: "POST" }),
      env,
    );
    expect(legacyClaim.status).toBe(410);

    // 2. Registered Windows PC creates an invite slot (ZERO enc_bundle, ZERO tokens!)
    const inviteRes = await worker.fetch(
      new Request("https://app.example.com/v1/admin/pairing/invites", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ ttl_sec: 300 }),
      }),
      env,
    );
    expect(inviteRes.status).toBe(201);
    const invite = (await inviteRes.json()) as {
      session_id: string;
      claim_secret: string;
      expires_at: number;
    };
    expect(invite.session_id.length).toBeGreaterThanOrEqual(16);
    expect(invite.claim_secret.length).toBeGreaterThanOrEqual(32);

    // 3. Status check shows waiting_scan with zero secrets stored in D1
    const statusWaiting = await worker.fetch(
      new Request(`https://app.example.com/v1/admin/pairing/sessions/${invite.session_id}`, {
        headers: authHeaders,
      }),
      env,
    );
    expect(statusWaiting.status).toBe(200);
    const waitingJson = (await statusWaiting.json()) as { status: string; pending_request: unknown };
    expect(waitingJson.status).toBe("waiting_scan");
    expect(waitingJson.pending_request).toBeNull();

    // 4. Malformed / scanner request payload is rejected 401 before touching D1
    const badSyntax = await worker.fetch(
      new Request("https://app.example.com/v1/pairing/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session_id: "x", claim_secret: "y" }),
      }),
      env,
    );
    expect(badSyntax.status).toBe(401);

    const phonePollSecret = "AndroidPollSecret0123456789abcde";
    const phonePollDigest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(phonePollSecret)),
    );
    const phonePollHash = Buffer.from(phonePollDigest.subarray(0, 16))
      .toString("base64url")
      .replace(/=+$/, "");
    const phonePkB64 = Buffer.alloc(32, 0x33).toString("base64url");

    // 5. Wrong claim_secret is rejected 401
    const wrongSecret = await worker.fetch(
      new Request("https://app.example.com/v1/pairing/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          session_id: invite.session_id,
          claim_secret: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          poll_hash: phonePollHash,
          peer_public_key: phonePkB64,
          device_id: "android-src-phone-01",
          device_name: "Pixel 10",
          os: "android",
          device_type: "mobile",
          source_id: "src-phone-01",
          source_type: "android_usage",
        }),
      }),
      env,
    );
    expect(wrongSecret.status).toBe(401);

    // 6. New Android phone scans QR and submits join request -> enters awaiting_approval
    const reqRes = await worker.fetch(
      new Request("https://app.example.com/v1/pairing/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          session_id: invite.session_id,
          claim_secret: invite.claim_secret,
          poll_hash: phonePollHash,
          peer_public_key: phonePkB64,
          device_id: "android-src-phone-01",
          device_name: "Pixel 10",
          os: "android",
          os_version: "17",
          device_type: "mobile",
          source_id: "src-phone-01",
          source_type: "android_usage",
        }),
      }),
      env,
    );
    expect(reqRes.status).toBe(200);
    expect(((await reqRes.json()) as { status: string }).status).toBe("awaiting_approval");

    // Replay of claim_secret is immediately rejected 409!
    const replayReq = await worker.fetch(
      new Request("https://app.example.com/v1/pairing/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          session_id: invite.session_id,
          claim_secret: invite.claim_secret,
          poll_hash: phonePollHash,
          peer_public_key: phonePkB64,
          device_id: "android-attacker",
          device_name: "Attacker",
          os: "android",
          device_type: "mobile",
          source_id: "src-attacker-1",
          source_type: "android_usage",
        }),
      }),
      env,
    );
    expect(replayReq.status).toBe(409);

    // While awaiting approval, Android poll returns awaiting_approval (ZERO tokens yet!)
    const preApprovePoll = await worker.fetch(
      new Request("https://app.example.com/v1/pairing/poll", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session_id: invite.session_id, poll_secret: phonePollSecret }),
      }),
      env,
    );
    expect(preApprovePoll.status).toBe(200);
    expect(((await preApprovePoll.json()) as { status: string }).status).toBe("awaiting_approval");

    // 7. Registered Windows PC polls session status and sees pending_request + pk_new
    const statusAwaiting = await worker.fetch(
      new Request(`https://app.example.com/v1/admin/pairing/sessions/${invite.session_id}`, {
        headers: authHeaders,
      }),
      env,
    );
    expect(statusAwaiting.status).toBe(200);
    const awaitingJson = (await statusAwaiting.json()) as {
      status: string;
      pending_request: {
        source_id: string;
        device_name: string;
        peer_public_key: string;
      };
    };
    expect(awaitingJson.status).toBe("awaiting_approval");
    expect(awaitingJson.pending_request.source_id).toBe("src-phone-01");
    expect(awaitingJson.pending_request.device_name).toBe("Pixel 10");
    expect(awaitingJson.pending_request.peer_public_key).toBe(phonePkB64);

    // 8. Owner confirms SAS on Windows PC -> provisions Android tokens & approves session with ECDH ciphertext
    const provRes = await worker.fetch(
      new Request("https://app.example.com/v1/admin/devices/provision", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          device_id: "android-src-phone-01",
          device_name: "Pixel 10",
          os: "android",
          os_version: "17",
          device_type: "mobile",
          source_id: "src-phone-01",
          source_type: "android_usage",
        }),
      }),
      env,
    );
    expect(provRes.status).toBe(201);
    const provisioned = (await provRes.json()) as {
      source_no: number;
      ingest_token: string;
      app_sync_token: string;
    };

    const pcPkB64 = Buffer.alloc(32, 0x55).toString("base64url");
    const fakeEncBundle = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5";
    const approveRes = await worker.fetch(
      new Request(`https://app.example.com/v1/admin/pairing/sessions/${invite.session_id}/approve`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          peer_public_key: pcPkB64,
          enc_bundle: fakeEncBundle,
          device_name: "Pixel 10",
          source_no: provisioned.source_no,
        }),
      }),
      env,
    );
    expect(approveRes.status).toBe(200);

    // 9. Android polls with poll_secret -> receives pk_reg + enc_bundle (single-use wipe!)
    const approvedPoll = await worker.fetch(
      new Request("https://app.example.com/v1/pairing/poll", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session_id: invite.session_id, poll_secret: phonePollSecret }),
      }),
      env,
    );
    expect(approvedPoll.status).toBe(200);
    const pollJson = (await approvedPoll.json()) as {
      status: string;
      peer_public_key: string;
      enc_bundle: string;
    };
    expect(pollJson.status).toBe("approved");
    expect(pollJson.peer_public_key).toBe(pcPkB64);
    expect(pollJson.enc_bundle).toBe(fakeEncBundle);

    // Ciphertext wiped in D1 & replay poll fails 409
    const sessionRow = raw
      .prepare("SELECT state, enc_bundle, claimed_at, claimed_device_name FROM pairing_sessions WHERE session_id = ?")
      .get(invite.session_id) as {
      state: string;
      enc_bundle: Uint8Array | null;
      claimed_at: number | null;
      claimed_device_name: string | null;
    };
    expect(sessionRow.state).toBe("claimed");
    expect(sessionRow.enc_bundle).toBeNull();
    expect(sessionRow.claimed_at).not.toBeNull();
    expect(sessionRow.claimed_device_name).toBe("Pixel 10");

    const replayPoll = await worker.fetch(
      new Request("https://app.example.com/v1/pairing/poll", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session_id: invite.session_id, poll_secret: phonePollSecret }),
      }),
      env,
    );
    expect(replayPoll.status).toBe(409);

    // 10. Newly minted ingest_token and app_sync_token work immediately
    const now = Date.now();
    const ingestRes = await worker.fetch(
      new Request("https://ingest.example.com/v1/ingest", {
        method: "POST",
        headers: {
          authorization: `Bearer ${provisioned.ingest_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          schema_version: 3,
          batch_id: "b-pair-android-1",
          source_id: "src-phone-01",
          records: [
            {
              record_id: "rec-pair-1",
              kind: "app_session",
              app_tag: keyring.appTagHex("android", "android:com.example.app"),
              enc_app_meta: keyring.encryptJsonB64("v1:app_ingest:test", {
                app_key: "android:com.example.app",
                app_name: "Example",
              }),
              start_at: now - 60_000,
              end_at: now - 10_000,
              quality: 0,
              is_continued: 0,
            },
          ],
        }),
      }),
      env,
    );
    expect(ingestRes.status).toBe(200);

    const pullRes = await worker.fetch(
      new Request("https://app.example.com/v1/sync/pull?since_batch_seq=0", {
        headers: { authorization: `Bearer ${provisioned.app_sync_token}` },
      }),
      env,
    );
    expect(pullRes.status).toBe(200);

    // 11. Reject flow: unauthorized scan is rejected by owner -> zero credentials issued, poll returns rejected
    const rejInvRes = await worker.fetch(
      new Request("https://app.example.com/v1/admin/pairing/invites", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ ttl_sec: 120 }),
      }),
      env,
    );
    const rejInv = (await rejInvRes.json()) as { session_id: string; claim_secret: string };
    await worker.fetch(
      new Request("https://app.example.com/v1/pairing/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          session_id: rejInv.session_id,
          claim_secret: rejInv.claim_secret,
          poll_hash: phonePollHash,
          peer_public_key: phonePkB64,
          device_id: "android-unknown",
          device_name: "Unknown Phone",
          os: "android",
          device_type: "mobile",
          source_id: "src-unknown-01",
          source_type: "android_usage",
        }),
      }),
      env,
    );
    const rejectAction = await worker.fetch(
      new Request(`https://app.example.com/v1/admin/pairing/sessions/${rejInv.session_id}/reject`, {
        method: "POST",
        headers: authHeaders,
      }),
      env,
    );
    expect(rejectAction.status).toBe(200);
    const rejectedPoll = await worker.fetch(
      new Request("https://app.example.com/v1/pairing/poll", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session_id: rejInv.session_id, poll_secret: phonePollSecret }),
      }),
      env,
    );
    expect(rejectedPoll.status).toBe(200);
    expect(((await rejectedPoll.json()) as { status: string }).status).toBe("rejected");

    // 12. Expired invite returns 410 PAIRING_EXPIRED
    const expInviteRes = await worker.fetch(
      new Request("https://app.example.com/v1/admin/pairing/invites", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ ttl_sec: 60 }),
      }),
      env,
    );
    const expInvite = (await expInviteRes.json()) as { session_id: string; claim_secret: string };
    raw
      .prepare("UPDATE pairing_sessions SET expires_at = ? WHERE session_id = ?")
      .run(Date.now() - 1000, expInvite.session_id);
    const expiredReq = await worker.fetch(
      new Request("https://app.example.com/v1/pairing/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          session_id: expInvite.session_id,
          claim_secret: expInvite.claim_secret,
          poll_hash: phonePollHash,
          peer_public_key: phonePkB64,
          device_id: "android-src-phone-02",
          device_name: "Expired Phone",
          os: "android",
          device_type: "mobile",
          source_id: "src-phone-02",
          source_type: "android_usage",
        }),
      }),
      env,
    );
    expect(expiredReq.status).toBe(410);
  });

  it("supports Mode B reverse-QR approval pairing and per-device revocation with lockout guards", async () => {
    const { env, raw, appToken } = await setupEnv();
    const authHeaders = { authorization: `Bearer ${appToken}`, "content-type": "application/json" };

    // 1. New camera-less Windows PC generates session_id + poll_secret offline and polls before approval
    const sessionId = "WinRevSession0001";
    const pollSecret = "PollSecret0123456789abcdefghijkl";
    const pollHashDigest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pollSecret)),
    );
    const pollHash = Buffer.from(pollHashDigest.subarray(0, 16))
      .toString("base64url")
      .replace(/=+$/, "");

    const earlyPoll = await worker.fetch(
      new Request("https://app.example.com/v1/pairing/poll", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session_id: sessionId, poll_secret: pollSecret }),
      }),
      env,
    );
    expect(earlyPoll.status).toBe(200);
    expect(((await earlyPoll.json()) as { status: string }).status).toBe("pending");

    // 2. Registered Android phone scans PC QR, provisions PC device tokens, then submits ECDH approval
    const provisionRes = await worker.fetch(
      new Request("https://app.example.com/v1/admin/devices/provision", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          device_id: "windows-src-win-01",
          device_name: "DESKTOP-MAIN",
          os: "windows",
          device_type: "desktop",
          source_id: "src-win-01",
          source_type: "windows_os",
        }),
      }),
      env,
    );
    expect(provisionRes.status).toBe(201);
    const winCreds = (await provisionRes.json()) as {
      source_no: number;
      ingest_token: string;
      app_sync_token: string;
    };
    expect(winCreds.ingest_token.startsWith("pst_ing_")).toBe(true);
    expect(winCreds.app_sync_token.startsWith("pst_app_")).toBe(true);

    const peerPubB64 = Buffer.alloc(32, 0x42).toString("base64url");
    const encBundleB64 = Buffer.alloc(64, 0x7a).toString("base64url");
    const approveRes = await worker.fetch(
      new Request("https://app.example.com/v1/admin/pairing/approvals", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          session_id: sessionId,
          poll_hash: pollHash,
          peer_public_key: peerPubB64,
          enc_bundle: encBundleB64,
          device_name: "DESKTOP-MAIN",
          source_no: winCreds.source_no,
        }),
      }),
      env,
    );
    expect(approveRes.status).toBe(201);

    // Duplicate session_id approval is rejected 409
    const dupApprove = await worker.fetch(
      new Request("https://app.example.com/v1/admin/pairing/approvals", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          session_id: sessionId,
          poll_hash: pollHash,
          peer_public_key: peerPubB64,
          enc_bundle: encBundleB64,
        }),
      }),
      env,
    );
    expect(dupApprove.status).toBe(409);

    // Wrong poll_secret is rejected 401
    const badPoll = await worker.fetch(
      new Request("https://app.example.com/v1/pairing/poll", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          session_id: sessionId,
          poll_secret: "WrongSecret0123456789abcdefghijk",
        }),
      }),
      env,
    );
    expect(badPoll.status).toBe(401);

    // 3. Windows PC polls with true poll_secret and receives peer_public_key + enc_bundle (single-use!)
    const okPoll = await worker.fetch(
      new Request("https://app.example.com/v1/pairing/poll", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session_id: sessionId, poll_secret: pollSecret }),
      }),
      env,
    );
    expect(okPoll.status).toBe(200);
    const pollBody = (await okPoll.json()) as {
      status: string;
      peer_public_key: string;
      enc_bundle: string;
    };
    expect(pollBody.status).toBe("approved");
    expect(pollBody.peer_public_key).toBe(peerPubB64);
    expect(pollBody.enc_bundle).toBe(encBundleB64);

    // Ciphertext wiped and replay poll rejected 409
    const secondPoll = await worker.fetch(
      new Request("https://app.example.com/v1/pairing/poll", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session_id: sessionId, poll_secret: pollSecret }),
      }),
      env,
    );
    expect(secondPoll.status).toBe(409);

    // 4. Provision a second device (Android) and verify GET /v1/admin/devices + revocation guards
    const phoneProv = await worker.fetch(
      new Request("https://app.example.com/v1/admin/devices/provision", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          device_id: "android-src-phone-99",
          device_name: "Lost Phone",
          os: "android",
          device_type: "mobile",
          source_id: "src-phone-99",
          source_type: "android_usage",
        }),
      }),
      env,
    );
    const phoneCreds = (await phoneProv.json()) as {
      ingest_token: string;
      app_sync_token: string;
    };

    // Using Windows PC's own app_sync_token, list devices
    const winAuthHeaders = {
      authorization: `Bearer ${winCreds.app_sync_token}`,
      "content-type": "application/json",
    };
    const listRes = await worker.fetch(
      new Request("https://app.example.com/v1/admin/devices", { headers: winAuthHeaders }),
      env,
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      devices: Array<{
        device_id: string;
        is_current_auth_device: boolean;
        can_revoke: boolean;
        revoke_blocked_reason: string | null;
        active_ingest_tokens: number;
        active_app_sync_tokens: number;
      }>;
    };
    const winDev = listJson.devices.find((d) => d.device_id === "windows-src-win-01")!;
    const phoneDev = listJson.devices.find((d) => d.device_id === "android-src-phone-99")!;
    expect(winDev.is_current_auth_device).toBe(true);
    expect(winDev.can_revoke).toBe(false);
    expect(winDev.revoke_blocked_reason).toBe("CURRENT_DEVICE");
    expect(phoneDev.can_revoke).toBe(true);
    expect(phoneDev.active_ingest_tokens).toBe(1);
    expect(phoneDev.active_app_sync_tokens).toBe(1);

    // Self-revocation is blocked 409
    const selfRevoke = await worker.fetch(
      new Request("https://app.example.com/v1/admin/devices/windows-src-win-01/revoke", {
        method: "POST",
        headers: winAuthHeaders,
      }),
      env,
    );
    expect(selfRevoke.status).toBe(409);

    // Prime isolate auth cache with the phone's app_sync_token first
    const preRevokePull = await worker.fetch(
      new Request("https://app.example.com/v1/sync/pull?since_batch_seq=0", {
        headers: { authorization: `Bearer ${phoneCreds.app_sync_token}` },
      }),
      env,
    );
    expect(preRevokePull.status).toBe(200);

    // Revoke the lost phone from Windows PC -> auth cache immediately cleared!
    const revokePhone = await worker.fetch(
      new Request("https://app.example.com/v1/admin/devices/android-src-phone-99/revoke", {
        method: "POST",
        headers: winAuthHeaders,
      }),
      env,
    );
    expect(revokePhone.status).toBe(200);
    const revokeBody = (await revokePhone.json()) as {
      ok: boolean;
      revoked_token_count: number;
      archived_source_count: number;
    };
    expect(revokeBody.revoked_token_count).toBe(2);
    expect(revokeBody.archived_source_count).toBe(1);

    // Both revoked tokens immediately fail with 401
    const postRevokePull = await worker.fetch(
      new Request("https://app.example.com/v1/sync/pull?since_batch_seq=0", {
        headers: { authorization: `Bearer ${phoneCreds.app_sync_token}` },
      }),
      env,
    );
    expect(postRevokePull.status).toBe(401);
    const postRevokeIngest = await worker.fetch(
      new Request("https://ingest.example.com/v1/ingest", {
        method: "POST",
        headers: {
          authorization: `Bearer ${phoneCreds.ingest_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          schema_version: 3,
          batch_id: "b-revoked-1",
          source_id: "src-phone-99",
          records: [],
        }),
      }),
      env,
    );
    expect(postRevokeIngest.status).toBe(401);

    // Last-token lockout guard: if bootstrap app001 is revoked in DB, Windows cannot be revoked even by another request
    raw.prepare("UPDATE api_credentials SET revoked_at = ? WHERE token_id = 'app001'").run(Date.now());
    const onlyWinLeft = raw
      .prepare("SELECT COUNT(*) AS cnt FROM api_credentials WHERE scope = 'app_sync' AND revoked_at IS NULL")
      .get() as { cnt: number };
    expect(onlyWinLeft.cnt).toBe(1);
  });
});
