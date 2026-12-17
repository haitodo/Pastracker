import type { PstaVisitSearchHit as EncryptedVisitSearchItem } from "./psta";
import {
  type ColdManifestDescriptor,
  type EncryptedAppTitleSearchItem,
  coalesceEncryptedAppTitleItems,
  findMatchingColdManifests,
  archiveStatusFromResults,
  archiveStatusQueries,
  queryArchivedPstaPartitions,
} from "./r2_archive";
import {
  type Bloom256,
  type Env,
  MAX_ENC_ICON_META_BYTES,
  PARTITION_BF_MASK,
  allocateMetaSequenceBlock,
  base64UrlToBytes,
  blobToBytes,
  bytesToBase64Url,
  bytesToHex,
  chunkArray,
  decodeIdBlob,
  hexToBytes,
  jsonResponse,
} from "./types";
import { reserveWrites } from "./write_budget";

// D1 would serialize these large BLOBs as number arrays. SQLite hex(NULL)
// is empty, which is also the missing-value marker for optional ciphertext.
function unpack(value: unknown): Uint8Array | null {
  return typeof value === "string" ? hexToBytes(value) : blobToBytes(value);
}

// Conservative JSON envelope + Base64URL lengths. A single oversized item
// must make progress, so it gets its own page.
function wireEstimate(row: Record<string, unknown>) {
  let bytes = 768;
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === "string") bytes += value.length * (key.startsWith("enc_") ? 1 : 3);
    else if (Array.isArray(value)) bytes += 2 * value.length;
    else if (value && typeof value === "object") bytes += 2 * (blobToBytes(value)?.length ?? 0);
  }
  return bytes;
}

/**
 * Zero-knowledge pinpoint delta pull (`GET /v1/sync/pull` & `GET /v2/sync/pull`):
 *   1. `ingest_batches(batch_seq, source_no, min_ts, max_ts)` exact clustered PK window seek
 *   2. Optional `min_ts` fast-forward for cold-start new devices (skips >31d batches already outside local cache)
 *   3. Monotonic `meta_seq` cursor across encrypted `categories`, `apps`, and `domains`
 *   4. Unresolved `health_alerts` (+ optional `cloud_storage` summary when `include_storage=1`)
 */
export async function handleSyncPull(req: Request, env: Env): Promise<Response> {
  const u = new URL(req.url);
  const sinceBatchSeq = Number(u.searchParams.get("since_batch_seq") ?? "0");
  const minTsFilter = Number(u.searchParams.get("min_ts") ?? "0");
  const includeStorage = u.searchParams.get("include_storage") === "1";

  const excludedSourceIds = new Set<string>();
  for (const single of u.searchParams.getAll("exclude_source_id")) {
    const t = single.trim();
    if (t) excludedSourceIds.add(t);
  }
  for (const multi of u.searchParams.getAll("exclude_source_ids")) {
    for (const part of multi.split(",")) {
      const t = part.trim();
      if (t) excludedSourceIds.add(t);
    }
  }
  const sinceMetaSeq = Number(u.searchParams.get("since_meta_seq") ?? "0");

  type BatchWindow = {
    batch_seq: number;
    source_no: number;
    min_ts: number;
    max_ts: number;
    source_id: string;
    browser_tag: unknown;
    os: string;
  };
  const paged = u.searchParams.get("paged") === "1";
  const limit = paged ? " LIMIT 5" : "";
  const now = Date.now();
  // Even on an empty sync, metadata, coverage and quota checks used to
  // require separate D1 calls. Read all fixed queries in a single batch.
  const [windows, appsMetaRes, domainsMetaRes, categoriesMetaRes, alertsRes, ...extra] =
    await env.DB.batch([
      env.DB.prepare(
        `SELECT b.batch_seq, b.source_no, b.min_ts, b.max_ts, s.source_id, s.browser_tag, d.os
         FROM ingest_batches b
         JOIN sources s ON s.source_no = b.source_no
         JOIN devices d ON d.device_id = s.device_id
         WHERE b.batch_seq > ?1 AND (?2 <= 0 OR b.max_ts >= ?2)
         ORDER BY b.batch_seq ASC
         LIMIT 101`,
      ).bind(sinceBatchSeq, minTsFilter),
      env.DB.prepare(
        `SELECT app_tag, browser_tag, enc_ingest_meta, enc_user_meta, name_priority, enc_name_meta, name_updated_at,
                hex(enc_icon_meta) AS enc_icon_meta, icon_updated_at, category_source, updated_at, meta_seq
         FROM apps WHERE meta_seq > ?1 ORDER BY meta_seq ASC${limit}`,
      ).bind(sinceMetaSeq),
      env.DB.prepare(
        `SELECT domain_tag, enc_user_meta, category_source, updated_at, meta_seq
         FROM domains WHERE meta_seq > ?1 ORDER BY meta_seq ASC${limit}`,
      ).bind(sinceMetaSeq),
      env.DB.prepare(
        `SELECT category_id, enc_meta, is_deleted, updated_at, meta_seq
         FROM categories WHERE meta_seq > ?1 ORDER BY meta_seq ASC${limit}`,
      ).bind(sinceMetaSeq),
      env.DB.prepare(
        `SELECT ha.alert_key, s.source_id, s.name AS source_name, ha.severity, ha.first_fired_at, ha.last_notified_at
         FROM health_alerts ha
         JOIN sources s ON s.source_no = ha.source_no
         WHERE ha.resolved_at IS NULL`,
      ),
      ...(includeStorage ? archiveStatusQueries(env, now) : []),
      ...(minTsFilter > 0 ? [env.DB.prepare(
        "SELECT COALESCE(MAX(batch_seq), 0) AS max_seq FROM ingest_batches",
      )] : []),
    ]);
  const batchRows = windows as D1Result<BatchWindow>;

  // Older clients cannot resume within a batch. New clients commit the
  // continuation key atomically with each local page.
  // The first pull also reads the quota ledger. Keep that request small.
  const requested = u.searchParams.get("page_records");
  const pageSize = includeStorage || requested === "5" ? 5 : requested === "10" ? 10 : 20;
  const input = u.searchParams.get("cursor")?.match(/^(\d+)-(\d)-(\d+)-([0-9a-f]+)$/);
  let nextCursor: string | undefined;
  let hasMoreBatches = batchRows.results.length > 100;
  let pageBatches = batchRows.results.slice(0, 100);
  let pendingSeq = 0;
  if (paged) {
    const index = pageBatches.findIndex(row => !excludedSourceIds.has(row.source_id));
    if (index >= 0) {
      pendingSeq = pageBatches[index].batch_seq;
      if (index + 1 < pageBatches.length) hasMoreBatches = true;
      pageBatches = pageBatches.slice(0, index + 1);
    }
  }

  let latestBatchSeq = sinceBatchSeq;
  if (pageBatches.length === 0 && minTsFilter > 0) {
    const headRow = extra[extra.length - 1].results[0] as {max_seq: number};
    if (headRow && headRow.max_seq > latestBatchSeq) {
      latestBatchSeq = headRow.max_seq;
    }
  }

  const windowsBySource = new Map<
    number,
    {
      source_id: string;
      os: string;
      browser_tag: string | null;
      min_ts: number;
      max_ts: number;
    }
  >();

  for (const row of pageBatches) {
    latestBatchSeq = Math.max(latestBatchSeq, row.batch_seq);
    if (excludedSourceIds.has(row.source_id)) continue;
    const effMin = minTsFilter > 0 ? Math.max(row.min_ts, minTsFilter) : row.min_ts;
    if (effMin > row.max_ts) continue;

    const prev = windowsBySource.get(row.source_no);
    const btagBytes = blobToBytes(row.browser_tag);
    const btagHex = btagBytes ? bytesToHex(btagBytes) : null;
    if (!prev) {
      windowsBySource.set(row.source_no, {
        source_id: row.source_id,
        os: row.os,
        browser_tag: btagHex,
        min_ts: effMin,
        max_ts: row.max_ts,
      });
    } else {
      prev.min_ts = Math.min(prev.min_ts, effMin);
      prev.max_ts = Math.max(prev.max_ts, row.max_ts);
    }
  }

  const records: Array<{
    source_id: string;
    os: string;
    browser_tag: string | null;
    record: unknown;
  }> = [];

  let remainingBytes = 48 * 1024;
  for (const [sourceNo, win] of windowsBySource.entries()) {
    const cursor = paged && input && Number(input[1]) === pendingSeq && Number(input[2]) < 5
      && input[4].length <= 2048 && hexToBytes(input[4]) ? input : null;
    const afterKind = cursor ? Number(cursor[2]) : -1;
    const stmt = (kind: number, prefix: string, clock: string, sql: string) => {
      const params: unknown[] = [sourceNo, win.min_ts, win.max_ts];
      if (paged) {
        if (kind === afterKind && cursor) {
          sql += ` AND (${prefix}${clock},${prefix}record_id) > (?4,?5)`;
          params.push(Number(cursor[3]), hexToBytes(cursor[4]));
        }
        sql += ` ORDER BY ${prefix}${clock},${prefix}record_id LIMIT ${kind < afterKind ? 0 : pageSize + 1}`;
      }
      return env.DB.prepare(sql).bind(...params);
    };
    const pages = await env.DB.batch<Record<string,unknown>>([
      stmt(0, "a.", "start_at",
        `SELECT a.record_id, ap.app_tag, ap.browser_tag, hex(ap.enc_ingest_meta) AS enc_ingest_meta, ap.name_priority,
                at.title_tag, hex(at.enc_title) AS enc_window_title,
                a.start_at, a.end_at, a.quality, a.is_continued
         FROM app_sessions a
         JOIN apps ap ON ap.app_id = a.app_id
         LEFT JOIN app_titles at ON at.title_id = a.title_id
         WHERE a.source_no = ?1 AND a.start_at >= ?2 AND a.start_at <= ?3`,
      ),
      stmt(1, "ws.", "start_at",
        `SELECT ws.record_id, wp.url_tag, wp.domain_tag, hex(wp.enc_url) AS enc_url,
                hex(COALESCE(ws.enc_title, wp.enc_title)) AS enc_title,
                ws.start_at, ws.end_at, ws.quality, ws.is_continued
         FROM web_sessions ws
         JOIN web_pages wp ON wp.page_id = ws.page_id
         WHERE ws.source_no = ?1 AND ws.start_at >= ?2 AND ws.start_at <= ?3`,
      ),
      stmt(2, "wv.", "visited_at",
        `SELECT wv.record_id, wp.url_tag, wp.domain_tag, hex(wp.enc_url) AS enc_url,
                hex(COALESCE(wv.enc_title, wp.enc_title)) AS enc_title,
                wv.visited_at, wv.origin_kind, wv.origin_visit_id
         FROM web_visits wv
         JOIN web_pages wp ON wp.page_id = wv.page_id
         WHERE wv.source_no = ?1 AND wv.visited_at >= ?2 AND wv.visited_at <= ?3`,
      ),
      stmt(3, "", "start_at",
        `SELECT record_id, state_kind, state, start_at, end_at, quality, is_continued
         FROM device_states
         WHERE source_no = ?1 AND start_at >= ?2 AND start_at <= ?3`,
      ),
      stmt(4, "", "start_at",
        `SELECT record_id, stream_kind, reason, start_at, end_at, quality, is_continued
         FROM collection_gaps
         WHERE source_no = ?1 AND start_at >= ?2 AND start_at <= ?3`,
      ),
    ]);

    if (paged) {
      let used = 0;
      let last = "";
      for (const [kind, page] of pages.entries()) {
        if (nextCursor) { page.results = []; continue; }
        const keep: Record<string,unknown>[] = [];
        for (const row of page.results) {
          const bytes = wireEstimate(row);
          if (used >= pageSize || (used > 0 && remainingBytes < bytes)) {
            nextCursor = last;
            hasMoreBatches = true;
            latestBatchSeq = sinceBatchSeq;
            break;
          }
          keep.push(row);
          remainingBytes -= bytes;
          used++;
          last = [pendingSeq, kind, row.visited_at ?? row.start_at,
            bytesToHex(blobToBytes(row.record_id)!)].join("-");
        }
        page.results = keep;
      }
    }
    const [appRes, wsRes, wvRes, dsRes, gapRes] = pages;
    for (const r of appRes.results as Record<string, unknown>[]) {
      const appTag = blobToBytes(r.app_tag);
      if (!appTag) continue;
      const btag = blobToBytes(r.browser_tag);
      const encIngMeta = unpack(r.enc_ingest_meta);
      const ttag = blobToBytes(r.title_tag);
      const encWt = unpack(r.enc_window_title);
      records.push({
        source_id: win.source_id,
        os: win.os,
        browser_tag: btag ? bytesToHex(btag) : win.browser_tag,
        record: {
          kind: "app_session",
          record_id: decodeIdBlob(r.record_id),
          app_tag: bytesToHex(appTag),
          browser_tag: btag ? bytesToHex(btag) : undefined,
          enc_app_meta: encIngMeta ? bytesToBase64Url(encIngMeta) : undefined,
          name_priority: Number(r.name_priority ?? 0),
          title_tag: ttag ? bytesToHex(ttag) : undefined,
          enc_window_title: encWt ? bytesToBase64Url(encWt) : undefined,
          start_at: Number(r.start_at),
          end_at: Number(r.end_at),
          quality: Number(r.quality ?? 0),
          is_continued: Number(r.is_continued ?? 0),
        },
      });
    }

    for (const r of wsRes.results as Record<string, unknown>[]) {
      const utag = blobToBytes(r.url_tag);
      const dtag = blobToBytes(r.domain_tag);
      const encUrl = unpack(r.enc_url);
      if (!utag || !dtag || !encUrl) continue;
      const encTitle = unpack(r.enc_title);
      records.push({
        source_id: win.source_id,
        os: win.os,
        browser_tag: win.browser_tag,
        record: {
          kind: "web_session",
          record_id: decodeIdBlob(r.record_id),
          browser_tag: win.browser_tag ?? undefined,
          url_tag: bytesToHex(utag),
          domain_tag: bytesToHex(dtag),
          enc_url: bytesToBase64Url(encUrl),
          enc_title: encTitle ? bytesToBase64Url(encTitle) : undefined,
          start_at: Number(r.start_at),
          end_at: Number(r.end_at),
          quality: Number(r.quality ?? 0),
          is_continued: Number(r.is_continued ?? 0),
        },
      });
    }

    for (const r of wvRes.results as Record<string, unknown>[]) {
      const utag = blobToBytes(r.url_tag);
      const dtag = blobToBytes(r.domain_tag);
      const encUrl = unpack(r.enc_url);
      if (!utag || !dtag || !encUrl) continue;
      const encTitle = unpack(r.enc_title);
      records.push({
        source_id: win.source_id,
        os: win.os,
        browser_tag: win.browser_tag,
        record: {
          kind: "web_visit",
          record_id: decodeIdBlob(r.record_id),
          url_tag: bytesToHex(utag),
          domain_tag: bytesToHex(dtag),
          enc_url: bytesToBase64Url(encUrl),
          enc_title: encTitle ? bytesToBase64Url(encTitle) : undefined,
          visited_at: Number(r.visited_at),
          origin_kind: Number(r.origin_kind ?? 0),
          origin_visit_id: (r.origin_visit_id as string | null) ?? undefined,
        },
      });
    }

    for (const r of dsRes.results as Record<string, unknown>[]) {
      records.push({
        source_id: win.source_id,
        os: win.os,
        browser_tag: win.browser_tag,
        record: {
          kind: "device_state",
          ...r,
          record_id: decodeIdBlob(r.record_id),
        },
      });
    }
    for (const r of gapRes.results as Record<string, unknown>[]) {
      records.push({
        source_id: win.source_id,
        os: win.os,
        browser_tag: win.browser_tag,
        record: {
          kind: "collection_gap",
          ...r,
          record_id: decodeIdBlob(r.record_id),
        },
      });
    }
  }

  if (paged) {
    // Sequence numbers are allocated globally. Truncate the merged prefix,
    // never advance one table past an unsent row from another table.
    const groups = [appsMetaRes, domainsMetaRes, categoriesMetaRes];
    const merged = groups.flatMap(g => g.results as Record<string,unknown>[])
      .sort((a,b) => Number(a.meta_seq) - Number(b.meta_seq));
    let through = sinceMetaSeq;
    for (const [index, row] of merged.entries()) {
      const bytes = wireEstimate(row);
      if (index >= 4 || (remainingBytes < bytes && (index || records.length))) {
        hasMoreBatches = true;
        break;
      }
      remainingBytes -= bytes;
      through = Number(row.meta_seq);
    }
    for (const group of groups) {
      group.results = group.results.filter(r => Number((r as {meta_seq:number}).meta_seq) <= through);
    }
  }
  let latestMetaSeq = sinceMetaSeq;
  const appsMeta = (appsMetaRes.results as Record<string, unknown>[]).flatMap((r) => {
    const atag = blobToBytes(r.app_tag);
    if (!atag) return [];
    const seq = Number(r.meta_seq ?? 0);
    latestMetaSeq = Math.max(latestMetaSeq, seq);
    const btag = blobToBytes(r.browser_tag);
    const encIng = unpack(r.enc_ingest_meta);
    const encUsr = blobToBytes(r.enc_user_meta);
    const encName = blobToBytes(r.enc_name_meta);
    const encIcon = unpack(r.enc_icon_meta);
    return [
      {
        app_tag: bytesToHex(atag),
        browser_tag: btag ? bytesToHex(btag) : undefined,
        enc_ingest_meta: encIng ? bytesToBase64Url(encIng) : undefined,
        enc_name_meta: encName ? bytesToBase64Url(encName) : undefined,
        name_updated_at: encName ? Number(r.name_updated_at) : undefined,
        enc_icon_meta: encIcon ? bytesToBase64Url(encIcon) : undefined,
        icon_updated_at: encIcon && r.icon_updated_at != null ? Number(r.icon_updated_at) : undefined,
        enc_user_meta: encUsr ? bytesToBase64Url(encUsr) : undefined,
        name_priority: Number(r.name_priority ?? 0),
        category_source: Number(r.category_source ?? 0),
        updated_at: Number(r.updated_at),
        meta_seq: seq,
      },
    ];
  });

  const domainsMeta = (domainsMetaRes.results as Record<string, unknown>[]).flatMap((r) => {
    const dtag = blobToBytes(r.domain_tag);
    const encUsr = blobToBytes(r.enc_user_meta);
    if (!dtag || !encUsr) return [];
    const seq = Number(r.meta_seq ?? 0);
    latestMetaSeq = Math.max(latestMetaSeq, seq);
    return [
      {
        domain_tag: bytesToHex(dtag),
        enc_user_meta: bytesToBase64Url(encUsr),
        category_source: Number(r.category_source ?? 0),
        updated_at: Number(r.updated_at),
        meta_seq: seq,
      },
    ];
  });

  const categoriesMeta = (categoriesMetaRes.results as Record<string, unknown>[]).flatMap((r) => {
    const enc = blobToBytes(r.enc_meta);
    if (!enc) return [];
    const seq = Number(r.meta_seq ?? 0);
    latestMetaSeq = Math.max(latestMetaSeq, seq);
    return [
      {
        category_id: String(r.category_id),
        enc_meta: bytesToBase64Url(enc),
        is_deleted: Number(r.is_deleted ?? 0),
        updated_at: Number(r.updated_at),
        meta_seq: seq,
      },
    ];
  });

  const payload: Record<string, unknown> = {
    latest_batch_seq: latestBatchSeq,
    pull_cursor: nextCursor,
    has_more_batches: hasMoreBatches,
    latest_meta_seq: latestMetaSeq,
    records,
    apps_meta: appsMeta,
    domains_meta: domainsMeta,
    categories: categoriesMeta,
    health_alerts: alertsRes.results,
  };

  if (includeStorage) {
    payload.cloud_storage = archiveStatusFromResults(env, now, extra);
  }

  return jsonResponse(payload);
}

interface EncryptedMetaPushBody {
  categories?: Array<{
    category_id: string;
    enc_meta: string;
    is_deleted?: boolean | number;
    updated_at: number;
  }>;
  apps_meta?: Array<{
    app_tag: string;
    browser_tag?: string | null;
    enc_user_meta?: string;
    enc_name_meta?: string;
    name_updated_at?: number;
    enc_icon_meta?: string;
    icon_updated_at?: number;
    name_priority?: number;
    category_source?: number;
    updated_at: number;
  }>;
  domains_meta?: Array<{
    domain_tag: string;
    enc_user_meta: string;
    category_source?: number;
    updated_at: number;
  }>;
}

export async function handleSyncPushMeta(req: Request, env: Env): Promise<Response> {
  const body = (await req.json().catch(() => null)) as EncryptedMetaPushBody | null;
  if (!body) {
    return jsonResponse({ error: "INVALID_JSON" }, 400);
  }

  const cats = (body.categories ?? []).filter((c) => Boolean(c.category_id && c.enc_meta));
  const apps = (body.apps_meta ?? []).filter((a) =>
    Boolean(a.app_tag && (a.enc_user_meta || a.enc_name_meta || a.enc_icon_meta)),
  );
  const domains = (body.domains_meta ?? []).filter((d) => Boolean(d.domain_tag && d.enc_user_meta));

  const totalSeqNeeded = cats.length + apps.length + domains.length;
  if (totalSeqNeeded === 0) {
    const cur = await env.DB.prepare(
      `SELECT seq_val FROM sync_sequences WHERE seq_key = 'meta_seq'`,
    ).first<{ seq_val: number }>();
    return jsonResponse({
      ok: true,
      applied_count: 0,
      icons_applied_count: 0,
      latest_meta_seq: cur?.seq_val ?? 0,
    });
  }

  const budget = await reserveWrites(env, Date.now(), totalSeqNeeded * 10 + 1, "optional");
  if (budget instanceof Response) return budget;
  let nextSeq = await allocateMetaSequenceBlock(env.DB, totalSeqNeeded);
  const stmts: D1PreparedStatement[] = [];
  let appliedCount = 0;
  let iconsAppliedCount = 0;

  for (const c of cats) {
    const encBlob = base64UrlToBytes(c.enc_meta);
    if (!encBlob || encBlob.length < 17) continue;
    const isDel = c.category_id !== "other" && Boolean(c.is_deleted) ? 1 : 0;
    const seq = nextSeq++;
    appliedCount++;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO categories (category_id, enc_meta, is_deleted, updated_at, meta_seq)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(category_id) DO UPDATE SET
           enc_meta = excluded.enc_meta,
           is_deleted = excluded.is_deleted,
           updated_at = excluded.updated_at,
           meta_seq = excluded.meta_seq
         WHERE excluded.updated_at >= categories.updated_at`,
      ).bind(c.category_id, encBlob, isDel, c.updated_at, seq),
    );
  }

  for (const a of apps) {
    const appTagBlob = hexToBytes(a.app_tag, 16);
    if (!appTagBlob) continue;
    const seq = nextSeq++;
    let rowApplied = false;
    if (a.enc_name_meta && a.name_updated_at != null && Number.isSafeInteger(a.name_updated_at)) {
      const enc = base64UrlToBytes(a.enc_name_meta);
      if (enc && enc.length >= 17) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO apps (app_tag, enc_name_meta, name_updated_at, updated_at, meta_seq)
             VALUES (?1, ?2, ?3, 0, ?4)
             ON CONFLICT(app_tag) DO UPDATE SET
               enc_name_meta = excluded.enc_name_meta,
               name_updated_at = excluded.name_updated_at,
               meta_seq = excluded.meta_seq
             WHERE apps.name_updated_at IS NULL
                OR excluded.name_updated_at >= apps.name_updated_at`,
          ).bind(appTagBlob, enc, a.name_updated_at, seq),
        );
        rowApplied = true;
      }
    }
    if (
      a.enc_icon_meta &&
      a.icon_updated_at != null &&
      Number.isSafeInteger(a.icon_updated_at) &&
      a.icon_updated_at > 0
    ) {
      const encIcon = base64UrlToBytes(a.enc_icon_meta);
      if (encIcon && encIcon.length >= 17 && encIcon.length <= MAX_ENC_ICON_META_BYTES) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO apps (app_tag, enc_icon_meta, icon_updated_at, updated_at, meta_seq)
             VALUES (?1, ?2, ?3, 0, ?4)
             ON CONFLICT(app_tag) DO UPDATE SET
               enc_icon_meta = excluded.enc_icon_meta,
               icon_updated_at = excluded.icon_updated_at,
               meta_seq = excluded.meta_seq
             WHERE apps.icon_updated_at IS NULL
                OR excluded.icon_updated_at >= apps.icon_updated_at`,
          ).bind(appTagBlob, encIcon, a.icon_updated_at, seq),
        );
        iconsAppliedCount++;
        rowApplied = true;
      }
    }
    if (a.enc_user_meta) {
      const encBlob = base64UrlToBytes(a.enc_user_meta);
      if (encBlob && encBlob.length >= 17) {
        const btagBlob = typeof a.browser_tag === "string" ? hexToBytes(a.browser_tag, 8) : null;
        const catSrc = a.category_source ?? 1;
        stmts.push(
          env.DB.prepare(
            `INSERT INTO apps
               (app_tag, browser_tag, enc_user_meta, category_source, updated_at, meta_seq)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(app_tag) DO UPDATE SET
               browser_tag = COALESCE(excluded.browser_tag, apps.browser_tag),
               enc_user_meta = excluded.enc_user_meta,
               category_source = MAX(apps.category_source, excluded.category_source),
               updated_at = excluded.updated_at,
               meta_seq = excluded.meta_seq
             WHERE excluded.category_source > apps.category_source
                OR (excluded.category_source = apps.category_source AND excluded.updated_at >= apps.updated_at)`,
          ).bind(appTagBlob, btagBlob, encBlob, catSrc, a.updated_at, seq),
        );
        rowApplied = true;
      }
    }
    if (rowApplied) appliedCount++;
  }

  for (const d of domains) {
    const domainTagBlob = hexToBytes(d.domain_tag, 16);
    const encBlob = base64UrlToBytes(d.enc_user_meta);
    if (!domainTagBlob || !encBlob || encBlob.length < 17) continue;
    const catSrc = d.category_source ?? 1;
    const seq = nextSeq++;
    appliedCount++;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO domains (domain_tag, enc_user_meta, category_source, updated_at, meta_seq)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(domain_tag) DO UPDATE SET
           enc_user_meta = excluded.enc_user_meta,
           category_source = MAX(domains.category_source, excluded.category_source),
           updated_at = excluded.updated_at,
           meta_seq = excluded.meta_seq
         WHERE excluded.category_source > domains.category_source
            OR (excluded.category_source = domains.category_source AND excluded.updated_at >= domains.updated_at)`,
      ).bind(domainTagBlob, encBlob, catSrc, d.updated_at, seq),
    );
  }

  if (stmts.length > 0) {
    budget.count(await env.DB.batch(stmts));
  }
  await budget.settle(1);

  return jsonResponse({
    ok: true,
    applied_count: appliedCount,
    icons_applied_count: iconsAppliedCount,
    latest_meta_seq: nextSeq - 1,
  });
}

function parseBloomQueryParams(u: URL): {
  qBf: Bloom256;
  hasBfMask: boolean;
  qPbits: number[];
} {
  const bfRaw = (u.searchParams.get("bf") ?? "").trim();
  const qBf: Bloom256 = [0, 0, 0, 0, 0, 0, 0, 0];
  let hasBfMask = false;
  if (bfRaw) {
    const parts = bfRaw.split(",");
    for (let i = 0; i < 8 && i < parts.length; i++) {
      const n = Number(parts[i]);
      if (Number.isFinite(n)) {
        const u32 = n >>> 0;
        qBf[i] = u32;
        if (u32 !== 0) hasBfMask = true;
      }
    }
  }

  const pbitsRaw = (u.searchParams.get("pbits") ?? "").trim();
  const qPbits: number[] = [];
  if (pbitsRaw) {
    for (const part of pbitsRaw.split(",")) {
      const n = Number(part.trim());
      if (Number.isFinite(n) && n >= 0 && n <= PARTITION_BF_MASK) {
        qPbits.push(n & PARTITION_BF_MASK);
      }
    }
  }
  return { qBf, hasBfMask, qPbits };
}

function decodeD1WebVisitRows(rows: readonly Record<string, unknown>[]): EncryptedVisitSearchItem[] {
  const out: EncryptedVisitSearchItem[] = [];
  for (const r of rows) {
    const utag = blobToBytes(r.url_tag);
    const dtag = blobToBytes(r.domain_tag);
    const encUrl = unpack(r.enc_url);
    if (!utag || !dtag || !encUrl) continue;
    const encTitle = unpack(r.enc_title);
    out.push({
      record_id: decodeIdBlob(r.record_id),
      source_id: String(r.source_id),
      url_tag: bytesToHex(utag),
      domain_tag: bytesToHex(dtag),
      enc_url: bytesToBase64Url(encUrl),
      enc_title: encTitle ? bytesToBase64Url(encTitle) : null,
      visited_at: Number(r.visited_at),
      origin_kind: Number(r.origin_kind ?? 0),
      origin_visit_id: (r.origin_visit_id as string | null) ?? undefined,
    });
  }
  return out;
}

function decodeD1AppTitleRows(
  rows: readonly Record<string, unknown>[],
): EncryptedAppTitleSearchItem[] {
  const out: EncryptedAppTitleSearchItem[] = [];
  for (const r of rows) {
    const atag = blobToBytes(r.app_tag);
    const ttag = blobToBytes(r.title_tag);
    const encWt = unpack(r.enc_window_title);
    const encIngMeta = unpack(r.enc_ingest_meta);
    if (!atag || ((!ttag || !encWt) && (r.os !== "android" || !encIngMeta))) continue;
    const sAt = Number(r.start_at);
    const eAt = Number(r.end_at);
    out.push({
      record_id: decodeIdBlob(r.record_id),
      source_id: String(r.source_id),
      os: String(r.os),
      app_tag: bytesToHex(atag),
      enc_app_meta: encIngMeta ? bytesToBase64Url(encIngMeta) : null,
      title_tag: ttag ? bytesToHex(ttag) : null,
      enc_window_title: encWt ? bytesToBase64Url(encWt) : null,
      start_at: sAt,
      end_at: eAt,
      active_ms: Math.max(0, eAt - sAt),
    });
  }
  return out;
}

/**
 * Two-Stage Zero-Knowledge History Search (`GET /v1/history/search` & `GET /v2/history/search`):
 *   - Stage 1: Resolves matching dictionary IDs (`web_pages` + `app_titles`) first.
 *     If 0 IDs match, skips querying the large fact table (`web_visits` / `app_sessions`) completely!
 *   - Stage 2: Seeks `idx_web_visits_page_time(page_id, visited_at)` and partial index
 *     `idx_app_sessions_title_time(title_id, start_at) WHERE title_id IS NOT NULL` (0 full scans!).
 *   - Cold Tier: Filters `archive_manifests` by 4 KB `partition_bf`. When `stream_blobs=1`, returns
 *     `matched_manifests` so native Rust streams & caches raw `PSTA v1` blobs with 0 ms Worker CPU.
 *     When `skip_r2=1` (e.g. empty query tab switch), skips cold R2 reads entirely.
 */
export async function handleSearchHistory(req: Request, env: Env): Promise<Response> {
  const u = new URL(req.url);
  const fromMs = Number(u.searchParams.get("from") ?? "0");
  const toMs = Number(u.searchParams.get("to") ?? String(Date.now() + 60_000));
  const kindParam = (u.searchParams.get("kind") ?? "all").trim().toLowerCase();
  const domainTagParam = (u.searchParams.get("domain_tag") ?? "").trim().toLowerCase();
  const domainTagBlob = domainTagParam ? hexToBytes(domainTagParam, 16) : null;
  const originParam = u.searchParams.get("origin_kind");
  const originKind = originParam !== null && originParam !== "" ? Number(originParam) : null;
  const limit = Math.min(500, Math.max(1, Number(u.searchParams.get("limit") ?? "120")));
  const streamBlobs = u.searchParams.get("stream_blobs") === "1";
  const skipR2 = u.searchParams.get("skip_r2") === "1";
  const { qBf, hasBfMask, qPbits } = parseBloomQueryParams(u);

  const includeWeb = kindParam !== "app";
  const allowApps = kindParam !== "web" && domainTagBlob === null;
  const includeTitles = allowApps && (originKind === null || originKind === 0);
  // Older clients can't decode an app hit with no encrypted window title.
  const includeAndroid = allowApps && (originKind === null || originKind === 1)
    && u.searchParams.get("android_apps") === "1";
  const includeApp = includeTitles || includeAndroid;
  const androidTags = includeAndroid
    ? (u.searchParams.get("android_tags") ?? "").split(",").filter((t) => /^[0-9a-f]{32}$/.test(t))
    : [];

  const sourcesRes = await env.DB.prepare(`SELECT source_no, source_type FROM sources`).all<{
    source_no: number;
    source_type: string;
  }>();
  const sourceNos = sourcesRes.results.map((s) => s.source_no);

  const rawAppScanCap = Math.min(2000, Math.max(limit * 6, 300));
  let d1WebItems: EncryptedVisitSearchItem[] = [];
  let d1AppRaw: EncryptedAppTitleSearchItem[] = [];

  if (sourceNos.length > 0 && (includeWeb || includeApp)) {
    const filterWebByDict = includeWeb && (hasBfMask || domainTagBlob !== null);
    const filterAppByDict = includeTitles && hasBfMask;

    // Stage 1: Dictionary pre-resolution
    const dictStmts: D1PreparedStatement[] = [];
    if (filterWebByDict) {
      const binds: unknown[] = [];
      const parts: string[] = [];
      if (domainTagBlob) {
        binds.push(domainTagBlob);
        parts.push(`domain_tag = ?${binds.length}`);
      }
      for (let k = 0; k < 8; k++) {
        const mask = qBf[k]!;
        if (mask !== 0) {
          binds.push(mask);
          parts.push(`(bf${k} & ?${binds.length}) = ?${binds.length}`);
        }
      }
      dictStmts.push(
        env.DB.prepare(`SELECT page_id FROM web_pages WHERE ${parts.join(" AND ")} LIMIT 1500`).bind(
          ...binds,
        ),
      );
    }
    if (filterAppByDict) {
      const binds: unknown[] = [];
      const parts: string[] = [];
      for (let k = 0; k < 8; k++) {
        const mask = qBf[k]!;
        if (mask !== 0) {
          binds.push(mask);
          parts.push(`(bf${k} & ?${binds.length}) = ?${binds.length}`);
        }
      }
      dictStmts.push(
        env.DB.prepare(`SELECT title_id FROM app_titles WHERE ${parts.join(" AND ")} LIMIT 1500`).bind(
          ...binds,
        ),
      );
    }

    let matchedPageIds: number[] | null = null;
    let matchedTitleIds: number[] | null = null;
    if (dictStmts.length > 0) {
      const dictRes = await env.DB.batch(dictStmts);
      let dIdx = 0;
      if (filterWebByDict) {
        matchedPageIds = (dictRes[dIdx++]!.results as Array<{ page_id: number }>).map(
          (r) => r.page_id,
        );
      }
      if (filterAppByDict) {
        matchedTitleIds = (dictRes[dIdx++]!.results as Array<{ title_id: number }>).map(
          (r) => r.title_id,
        );
      }
    }

    // Stage 2: Pinpoint index seek on fact tables (short-circuits immediately if 0 dictionary hits!)
    const factStmts: Array<{ kind: "web" | "app"; stmt: D1PreparedStatement }> = [];

    if (includeWeb) {
      // Local share intents on Android have origin_kind 0 in the raw event log.
      const webOrigin = "CASE WHEN wv.origin_visit_id = 'android_share' THEN 1 ELSE wv.origin_kind END";
      if (matchedPageIds !== null) {
        for (const idChunk of chunkArray(matchedPageIds, 90)) {
          const binds: unknown[] = [fromMs, toMs, originKind];
          const idPh = idChunk.map((pid) => {
            binds.push(pid);
            return `?${binds.length}`;
          });
          binds.push(limit);
          factStmts.push({
            kind: "web",
            stmt: env.DB.prepare(
              `SELECT wv.record_id, s.source_id, wp.url_tag, wp.domain_tag, wp.enc_url,
                      COALESCE(wv.enc_title, wp.enc_title) AS enc_title,
                      wv.visited_at, ${webOrigin} AS origin_kind, wv.origin_visit_id
               FROM web_visits wv
               JOIN web_pages wp ON wp.page_id = wv.page_id
               JOIN sources s ON s.source_no = wv.source_no
               WHERE wv.page_id IN (${idPh.join(",")})
                 AND wv.visited_at >= ?1 AND wv.visited_at < ?2
                 AND (?3 IS NULL OR ${webOrigin} = ?3)
               ORDER BY wv.visited_at DESC
               LIMIT ?${binds.length}`,
            ).bind(...binds),
          });
        }
      } else {
        const binds: unknown[] = [fromMs, toMs, originKind];
        const srcPh = sourceNos.map((sno) => {
          binds.push(sno);
          return `?${binds.length}`;
        });
        binds.push(limit);
        factStmts.push({
          kind: "web",
          stmt: env.DB.prepare(
            `SELECT wv.record_id, s.source_id, wp.url_tag, wp.domain_tag, wp.enc_url,
                    COALESCE(wv.enc_title, wp.enc_title) AS enc_title,
                    wv.visited_at, ${webOrigin} AS origin_kind, wv.origin_visit_id
             FROM web_visits wv
             JOIN web_pages wp ON wp.page_id = wv.page_id
             JOIN sources s ON s.source_no = wv.source_no
             WHERE wv.source_no IN (${srcPh.join(",")})
               AND wv.visited_at >= ?1 AND wv.visited_at < ?2
               AND (?3 IS NULL OR ${webOrigin} = ?3)
             ORDER BY wv.visited_at DESC
             LIMIT ?${binds.length}`,
          ).bind(...binds),
        });
      }
    }

    if (includeTitles) {
      if (matchedTitleIds !== null) {
        // Uses `idx_app_sessions_title_time(title_id, start_at) WHERE title_id IS NOT NULL`!
        for (const idChunk of chunkArray(matchedTitleIds, 90)) {
          const binds: unknown[] = [fromMs - 86_400_000, toMs, fromMs];
          const idPh = idChunk.map((tid) => {
            binds.push(tid);
            return `?${binds.length}`;
          });
          binds.push(rawAppScanCap);
          factStmts.push({
            kind: "app",
            stmt: env.DB.prepare(
              `SELECT a.record_id, s.source_id, d.os,
                      ap.app_tag, ap.enc_ingest_meta,
                      at.title_tag, at.enc_title AS enc_window_title,
                      a.start_at, a.end_at
               FROM app_sessions a
               JOIN app_titles at ON at.title_id = a.title_id
               JOIN apps ap ON ap.app_id = a.app_id
               JOIN sources s ON s.source_no = a.source_no
               JOIN devices d ON d.device_id = s.device_id
               WHERE a.title_id IS NOT NULL
                 AND d.os = 'windows'
                 AND a.title_id IN (${idPh.join(",")})
                 AND a.start_at > ?1 AND a.start_at < ?2 AND a.end_at > ?3
               ORDER BY a.start_at DESC
               LIMIT ?${binds.length}`,
            ).bind(...binds),
          });
        }
      } else {
        const binds: unknown[] = [fromMs - 86_400_000, toMs, fromMs];
        const srcPh = sourceNos.map((sno) => {
          binds.push(sno);
          return `?${binds.length}`;
        });
        binds.push(rawAppScanCap);
        factStmts.push({
          kind: "app",
          stmt: env.DB.prepare(
            `SELECT a.record_id, s.source_id, d.os,
                    ap.app_tag, ap.enc_ingest_meta,
                    at.title_tag, at.enc_title AS enc_window_title,
                    a.start_at, a.end_at
             FROM app_sessions a
             JOIN app_titles at ON at.title_id = a.title_id
             JOIN apps ap ON ap.app_id = a.app_id
             JOIN sources s ON s.source_no = a.source_no
             JOIN devices d ON d.device_id = s.device_id
             WHERE a.source_no IN (${srcPh.join(",")})
               AND a.start_at > ?1 AND a.start_at < ?2 AND a.end_at > ?3
               AND a.title_id IS NOT NULL
               AND d.os = 'windows'
             ORDER BY a.start_at DESC
             LIMIT ?${binds.length}`,
          ).bind(...binds),
        });
      }
    }

    if (includeAndroid && sourcesRes.results.some((s) => s.source_type === "android_usage")) {
      // Seek by Android source and time. App names and package IDs stay on the client.
      // One JSON bind keeps broad package searches below D1's parameter limit.
      const tags = androidTags.length ? JSON.stringify(androidTags.map((t) => t.toUpperCase())) : null;
      factStmts.push({
        kind: "app",
        stmt: env.DB.prepare(
          `SELECT a.record_id, s.source_id, 'android' AS os,
                  ap.app_tag, ap.enc_ingest_meta, a.start_at, a.end_at
           FROM app_sessions a
           JOIN apps ap ON ap.app_id = a.app_id
           JOIN sources s ON s.source_no = a.source_no
           WHERE a.source_no IN (SELECT source_no FROM sources WHERE source_type = 'android_usage')
             AND a.start_at > ?1 AND a.start_at < ?2 AND a.end_at > ?3
             AND (?4 IS NULL OR a.app_id IN (
               SELECT app_id FROM apps WHERE hex(app_tag) IN (SELECT value FROM json_each(?4))
             ))
           ORDER BY a.start_at DESC
           LIMIT ?5`,
        ).bind(fromMs - 86_400_000, toMs, fromMs, tags, rawAppScanCap),
      });
    }

    if (factStmts.length > 0) {
      const factRes = await env.DB.batch(factStmts.map((f) => f.stmt));
      for (let i = 0; i < factStmts.length; i++) {
        const rows = (factRes[i]?.results ?? []) as Record<string, unknown>[];
        if (factStmts[i]!.kind === "web") {
          d1WebItems.push(...decodeD1WebVisitRows(rows));
        } else {
          d1AppRaw.push(...decodeD1AppTitleRows(rows));
        }
      }
      if (d1WebItems.length > limit) {
        d1WebItems.sort((a, b) => b.visited_at - a.visited_at);
        d1WebItems = d1WebItems.slice(0, limit);
      }
    }
  }

  // Cold R2 tier resolution
  const matchedCold = skipR2
    ? []
    : await findMatchingColdManifests(env, fromMs, toMs, qPbits, androidTags);

  if (streamBlobs) {
    // Zero-Worker-CPU mode: return hot D1 hits + pruned cold manifest descriptors for client-side Rust PSTA streaming
    const descriptors: ColdManifestDescriptor[] = matchedCold.map(
      ({ r2_object_key: _key, ...desc }) => desc,
    );
    return jsonResponse({
      web_items: d1WebItems,
      app_items: includeApp ? coalesceEncryptedAppTitleItems(d1AppRaw).slice(0, limit) : [],
      r2_partitions_scanned: 0,
      matched_manifests: descriptors,
    });
  }

  const r2Res = await queryArchivedPstaPartitions(env, matchedCold, {
    fromMs,
    toMs,
    includeWeb,
    includeApp,
    includeAndroid,
    androidTags,
    domainTagHexFilter: domainTagBlob ? bytesToHex(domainTagBlob) : "",
    queryBf: qBf,
    originKindFilter: originKind,
    limit,
    rawAppScanCap,
  });

  let mergedWeb = d1WebItems;
  if (r2Res.webItems.length > 0) {
    const byId = new Map<string, EncryptedVisitSearchItem>();
    for (const item of d1WebItems) byId.set(item.record_id, item);
    for (const item of r2Res.webItems) {
      if (!byId.has(item.record_id)) byId.set(item.record_id, item);
    }
    mergedWeb = Array.from(byId.values())
      .sort((a, b) => b.visited_at - a.visited_at)
      .slice(0, limit);
  }

  const appById = new Map<string, EncryptedAppTitleSearchItem>();
  for (const item of d1AppRaw) appById.set(item.record_id, item);
  for (const item of r2Res.appItems) {
    if (!appById.has(item.record_id)) appById.set(item.record_id, item);
  }
  const mergedApp = includeApp
    ? coalesceEncryptedAppTitleItems(Array.from(appById.values())).slice(0, limit)
    : [];

  return jsonResponse({
    web_items: mergedWeb,
    app_items: mergedApp,
    r2_partitions_scanned: r2Res.partitionsScanned,
  });
}
