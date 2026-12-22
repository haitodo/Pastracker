import { quotaState, reserveWrites, writesToday, type QuotaState } from "./write_budget";
import {
  type PstaAppTitleSearchHit,
  type PstaRawRecord,
  type PstaVisitSearchHit,
  decodePstaV1,
  encodePstaV1,
  mergePstaRawRecord,
  pstaRecordDedupeKey,
  searchPstaV1,
} from "./psta";
import {
  computeEffectiveHotRetentionDays,
  loadR2GuardSnapshot,
  loadStorageLedger,
  r2GuardFromResults,
  r2UsageQueries,
  type StorageLedgerRow,
} from "./quota_guard";
import {
  type Bloom256,
  DAY_MS,
  type Env,
  LAZY_DICT_TOUCH_DAYS,
  PARTITION_BF_BYTES,
  addPbitsToPartitionBf,
  blobToBytes,
  bytesToBase64Url,
  bytesToHex,
  dayBoundsUtc,
  decodeIdBlob,
  encodeIdBlob,
  epochDayUtc,
  extractMaxD1SizeAfter,
  formatDayUtc,
  formatYmUtc,
  hexToBytes,
  padPartitionBfOnce,
  partitionBfContainsAll,
  sha256Hex,
} from "./types";

export type StreamKind =
  | "app_session"
  | "web_session"
  | "web_visit"
  | "device_state"
  | "collection_gap";

export type EncryptedAppTitleSearchItem = PstaAppTitleSearchHit;

export interface ColdManifestDescriptor {
  manifest_id: string;
  partition_day: string;
  partition_ym: string;
  min_start_at: number;
  max_end_at: number;
  record_count: number;
  compressed_size: number;
  sha256_hex: string;
}

interface ArchiveManifestRow {
  segment_start: number | null;
  segment_end: number | null;
  segment_start_key: string | null;
  segment_end_key: string | null;
  manifest_id: unknown;
  stream_kind: string;
  partition_day: string;
  partition_ym: string;
  r2_object_key: string;
  schema_ver: number;
  min_start_at: number;
  max_end_at: number;
  record_count: number;
  compressed_size: number;
  sha256_hex: string;
  partition_bf: unknown;
  status: string;
  created_at: number;
}

export interface ArchiveRunSummary {
  deferred_reason?: string | null;
  r2_enabled: boolean;
  hot_retention_days: number;
  archived_partitions: number;
  archived_records: number;
  gc_deleted_pages: number;
  gc_deleted_titles: number;
  pruned_batches: number;
  r2_cap_reached: boolean;
  r2_cap_reason: string | null;
}

export interface ArchiveStatusSummary {
  r2_enabled: boolean;
  hot_retention_days: number;
  measured_at: number;
  d1_limit_at: number | null;
  d1_daily_growth_bytes: number;
  write_budget_used: number;
  write_retry_at: number | null;
  archive_last_success: number | null;
  archive_last_failure: number | null;
  archive_last_failure_reason: string | null;
  archive_error: string | null;
  archive_checked_at: number | null;
  archive_pending_days: number | null;
  analytics_at: number | null;
  analytics_failed: boolean;
  cpu_profile: import("./cpu").CpuProfile | null;
  batch_records: number;
  archive_cursor: string | null;
  r2_guarded_bytes: number;
  r2_guarded_puts: number;
  r2_put_cap: number;
  d1_size_bytes: number;
  d1_hot_counts: Record<StreamKind, number>;
  r2_active_manifests: number;
  r2_total_records: number;
  r2_compressed_bytes: number;
  r2_oldest_ym: string | null;
  r2_newest_ym: string | null;
  r2_oldest_day: string | null;
  r2_newest_day: string | null;
  r2_hard_cap_bytes: number;
  r2_cap_reached: boolean;
  r2_cap_reason: string | null;
}

const MAX_RECORDS_PER_ARCHIVE_RUN = 64;
const DICT_GC_BATCH_LIMIT = 250;
const INGEST_BATCH_RETENTION_DAYS = 45;
const INGEST_BATCH_PRUNE_LIMIT = 200;

export function coalesceEncryptedAppTitleItems(
  rawItems: readonly EncryptedAppTitleSearchItem[],
  maxGapMs = 15 * 60_000,
  maxSpanMs = 12 * 3_600_000,
): EncryptedAppTitleSearchItem[] {
  if (rawItems.length <= 1) return [...rawItems];
  const byKey = new Map<string, EncryptedAppTitleSearchItem[]>();
  for (const it of rawItems) {
    const k = `${it.source_id}|${it.app_tag}|${it.title_tag}`;
    const arr = byKey.get(k);
    if (arr) arr.push(it);
    else byKey.set(k, [it]);
  }

  const merged: EncryptedAppTitleSearchItem[] = [];
  for (const group of byKey.values()) {
    group.sort((a, b) => a.start_at - b.start_at);
    let cur: EncryptedAppTitleSearchItem | null = null;
    for (const seg of group) {
      const segDur = Math.max(0, seg.end_at - seg.start_at);
      if (!cur) {
        cur = { ...seg, active_ms: seg.active_ms > 0 ? seg.active_ms : segDur };
        continue;
      }
      if (seg.start_at <= cur.end_at + maxGapMs && seg.end_at - cur.start_at <= maxSpanMs) {
        if (seg.start_at >= cur.end_at) {
          cur.active_ms += seg.active_ms > 0 ? seg.active_ms : segDur;
        } else if (seg.end_at > cur.end_at) {
          cur.active_ms += seg.end_at - cur.end_at;
        }
        cur.end_at = Math.max(cur.end_at, seg.end_at);
        cur.enc_app_meta = cur.enc_app_meta ?? seg.enc_app_meta;
      } else {
        merged.push(cur);
        cur = { ...seg, active_ms: seg.active_ms > 0 ? seg.active_ms : segDur };
      }
    }
    if (cur) merged.push(cur);
  }

  merged.sort((a, b) => b.end_at - a.end_at || b.start_at - a.start_at);
  return merged;
}

const FACT_TIMES = [
  ["app_sessions", "start_at"], ["web_sessions", "start_at"], ["web_visits", "visited_at"],
  ["device_states", "start_at"], ["collection_gaps", "start_at"],
] as const;

// Count nonempty days only. Each recursive step seeks to midnight of the
// next occupied day using (source_no, timestamp), skipping every other row.
async function pendingDays(db: D1Database, before: number): Promise<number> {
  const seeks = FACT_TIMES.map(([table, col]) =>
    `SELECT day FROM (
       WITH RECURSIVE occupied(src, day) AS (
         SELECT s.source_no, (SELECT MIN(t.${col}) FROM ${table} t
           WHERE t.source_no=s.source_no AND t.${col} < ?1) / ${DAY_MS} FROM sources s
         UNION ALL
         SELECT src, (SELECT MIN(t.${col}) FROM ${table} t
           WHERE t.source_no=occupied.src AND t.${col} >= (occupied.day+1)*${DAY_MS}
             AND t.${col} < ?1) / ${DAY_MS} FROM occupied WHERE day IS NOT NULL
       ) SELECT day FROM occupied WHERE day IS NOT NULL
     )`);
  const row = await db.prepare(`SELECT COUNT(DISTINCT day) AS n FROM (${seeks.join(" UNION ALL ")})`)
    .bind(before).first<number>("n");
  return row ?? 0;
}

/**
 * Pinpoint PK seek (`WHERE source_no = ?1 AND ts < ?2 ORDER BY ts ASC LIMIT 1`):
 * Reads at most 1 row per `(source_no, table)` (~15 rows total instead of 216,000 full-table-scan rows!).
 */
async function findOldestColdTimestamp(
  db: D1Database,
  sourceNos: readonly number[],
  cutoffMs: number,
): Promise<number | null> {
  if (sourceNos.length === 0) return null;
  const seeks = FACT_TIMES.map(([table, col]) =>
    `SELECT (SELECT ${col} FROM ${table} WHERE source_no = s.source_no
        AND ${col} < ?1 ORDER BY ${col} LIMIT 1) AS ts FROM sources s`);
  return db.prepare(`SELECT MIN(ts) AS oldest FROM (${seeks.join(" UNION ALL ")})`)
    .bind(cutoffMs).first<number>("oldest");
}

// Manifest boundaries are inclusive (millisecond, record key). The key is
// needed for simultaneous events on the same or different devices.
interface Boundary { ts: number; k: string }
interface Segment { first: Boundary; last: Boundary }

function recordKey(alias: string, kind: number) {
  return `hex(${alias}record_id)||':${kind}:'||${alias}source_no`;
}

function rangeClause(kind: number, alias: string, sourceParams: string) {
  const col = alias + FACT_TIMES[kind][1];
  const key = recordKey(alias, kind);
  return `${alias}source_no IN (${sourceParams}) AND ${col} BETWEEN ?1 AND ?2
    AND (${col} > ?1 OR ${key} >= ?3)
    AND (${col} < ?2 OR ${key} <= ?4)`;
}

// Fetch only IDs, times and lengths first. Never materialize an entire day of
// ciphertext in order to decide where to stop. Seek each WITHOUT ROWID PK.
async function planSegment(db: D1Database, sources: readonly number[], day: string,
  minTs: number, endMs: number, q: QuotaState) {
  const failed = q.cpu_json && JSON.parse(q.cpu_json).cron?.exceeded > 0;
  const limit = failed ? 5 : q.cpu_high ? 24 : 64;
  const sizes = [
    ["JOIN apps a ON a.app_id=t.app_id LEFT JOIN app_titles x ON x.title_id=t.title_id",
      "length(a.enc_ingest_meta),length(x.enc_title),length(x.pbits)"],
    ...[0,1].map(() => ["JOIN web_pages x ON x.page_id=t.page_id",
      "length(x.enc_url),length(x.enc_title),length(t.enc_title),length(x.pbits)"]),
    ["","length(t.state),length(t.state_kind)"], ["","length(t.reason),length(t.stream_kind)"],
  ];
  const queries = sources.flatMap(source => FACT_TIMES.map(([table, col],i) => {
    const [join, lengths] = sizes[i];
    const cost = lengths.split(",").map(expr => `COALESCE(${expr},0)`).join("+");
    return db.prepare(`SELECT t.${col} AS ts, ${recordKey("t.",i)} AS k,
      192 + length(t.record_id) + ${cost} AS bytes FROM ${table} t ${join}
      WHERE t.source_no=?1 AND t.${col}>=?2 AND t.${col}<?3
      ORDER BY t.${col},t.record_id LIMIT ?4`).bind(source,minTs,endMs,limit+1);
  }));
  const rows = (await db.batch<Boundary & {bytes:number}>(queries)).flatMap(r => r.results);
  const compare = (a:Boundary,b:Boundary) => a.ts-b.ts || (a.k < b.k ? -1 : a.k > b.k ? 1 : 0);
  rows.sort(compare);
  const first = rows[0];
  if (!first || first.ts !== minTs) throw new Error("incomplete partition");

  // The next intersecting manifest also fences an insertion just before it.
  // Legacy whole-day blobs have no boundaries and retain their old semantics.
  const next = await db.prepare(`SELECT * FROM archive_manifests
    WHERE partition_day=?1 AND status='active' AND
      (segment_end IS NULL OR segment_end>?2 OR (segment_end=?2 AND segment_end_key>=?3))
    ORDER BY segment_start,segment_start_key LIMIT 1`).bind(day,first.ts,first.k).first<ArchiveManifestRow>();
  const left = {ts:next?.segment_start ?? 0,k:next?.segment_start_key ?? ""};
  const right = {ts:next?.segment_end ?? endMs-1,k:next?.segment_end_key ?? "~"};
  const existing = next && compare(left,first) <= 0 ? next : null;
  let total = 0, n = 0;
  let last: Boundary = first;
  for (const row of rows) {
    if (next && (existing ? compare(row,right)>0 : compare(row,left)>=0)) break;
    if (n && (n >= limit || total + row.bytes > (failed ? 8 : q.cpu_high ? 24 : 48) * 1024)) break;
    last = row;
    total += row.bytes;
    n++;
  }
  return {segment:{first,last}, n, existing, more: n < rows.length};
}

async function fetchSegment(
  db: D1Database,
  sourceNos: readonly number[],
  segment: Segment,
): Promise<{
  records: PstaRawRecord[];
  pbitsChunks: Uint8Array[];
  countsByKind: Record<StreamKind, number>;
}> {
  const countsByKind: Record<StreamKind, number> = {
    app_session: 0,
    web_session: 0,
    web_visit: 0,
    device_state: 0,
    collection_gap: 0,
  };
  if (sourceNos.length === 0) {
    return { records: [], pbitsChunks: [], countsByKind };
  }

  const srcPh = sourceNos.map((_, idx) => `?${idx + 5}`).join(",");
  const commonBinds: unknown[] = [segment.first.ts, segment.last.ts, segment.first.k, segment.last.k, ...sourceNos];

  const [appRes, wsRes, wvRes, dsRes, gapRes] = await db.batch([
    db
      .prepare(
        `SELECT s.source_id, d.os, s.browser_tag AS src_btag,
                a.record_id, ap.app_tag, ap.browser_tag AS app_btag, ap.enc_ingest_meta, ap.name_priority,
                at.title_tag, at.enc_title AS enc_window_title,
                at.bf0, at.bf1, at.bf2, at.bf3, at.bf4, at.bf5, at.bf6, at.bf7, at.pbits,
                a.start_at, a.end_at, a.quality, a.is_continued
         FROM app_sessions a
         JOIN sources s ON s.source_no = a.source_no
         JOIN devices d ON d.device_id = s.device_id
         JOIN apps ap ON ap.app_id = a.app_id
         LEFT JOIN app_titles at ON at.title_id = a.title_id
         WHERE ${rangeClause(0,"a.",srcPh)}`,
      )
      .bind(...commonBinds),
    db
      .prepare(
        `SELECT s.source_id, d.os, s.browser_tag AS src_btag,
                ws.record_id, wp.url_tag, wp.domain_tag, wp.enc_url,
                wp.enc_title AS page_enc_title, ws.enc_title AS override_enc_title,
                wp.bf0, wp.bf1, wp.bf2, wp.bf3, wp.bf4, wp.bf5, wp.bf6, wp.bf7, wp.pbits,
                ws.start_at, ws.end_at, ws.quality, ws.is_continued
         FROM web_sessions ws
         JOIN sources s ON s.source_no = ws.source_no
         JOIN devices d ON d.device_id = s.device_id
         JOIN web_pages wp ON wp.page_id = ws.page_id
         WHERE ${rangeClause(1,"ws.",srcPh)}`,
      )
      .bind(...commonBinds),
    db
      .prepare(
        `SELECT s.source_id, d.os, s.browser_tag AS src_btag,
                wv.record_id, wp.url_tag, wp.domain_tag, wp.enc_url,
                wp.enc_title AS page_enc_title, wv.enc_title AS override_enc_title,
                wp.bf0, wp.bf1, wp.bf2, wp.bf3, wp.bf4, wp.bf5, wp.bf6, wp.bf7, wp.pbits,
                wv.visited_at, wv.origin_kind, wv.origin_visit_id
         FROM web_visits wv
         JOIN sources s ON s.source_no = wv.source_no
         JOIN devices d ON d.device_id = s.device_id
         JOIN web_pages wp ON wp.page_id = wv.page_id
         WHERE ${rangeClause(2,"wv.",srcPh)}`,
      )
      .bind(...commonBinds),
    db
      .prepare(
        `SELECT s.source_id, d.os, s.browser_tag AS src_btag,
                ds.record_id, ds.state_kind, ds.state, ds.start_at, ds.end_at, ds.quality, ds.is_continued
         FROM device_states ds
         JOIN sources s ON s.source_no = ds.source_no
         JOIN devices d ON d.device_id = s.device_id
         WHERE ${rangeClause(3,"ds.",srcPh)}`,
      )
      .bind(...commonBinds),
    db
      .prepare(
        `SELECT s.source_id, d.os, s.browser_tag AS src_btag,
                cg.record_id, cg.stream_kind, cg.reason, cg.start_at, cg.end_at, cg.quality, cg.is_continued
         FROM collection_gaps cg
         JOIN sources s ON s.source_no = cg.source_no
         JOIN devices d ON d.device_id = s.device_id
         WHERE ${rangeClause(4,"cg.",srcPh)}`,
      )
      .bind(...commonBinds),
  ]);

  const records: PstaRawRecord[] = [];
  const pbitsChunks: Uint8Array[] = [];
  const seenPbitsTags = new Set<string>();

  for (const r of appRes.results as Record<string, unknown>[]) {
    countsByKind.app_session++;
    const appTag = blobToBytes(r.app_tag);
    if (!appTag) continue;
    const titleTag = blobToBytes(r.title_tag);
    const encWt = blobToBytes(r.enc_window_title);
    const pbits = blobToBytes(r.pbits);
    if (titleTag && pbits && pbits.byteLength >= 2) {
      const k = `t:${bytesToHex(titleTag)}`;
      if (!seenPbitsTags.has(k)) {
        seenPbitsTags.add(k);
        pbitsChunks.push(pbits);
      }
    }
    records.push({
      kind: "app_session",
      source_id: String(r.source_id),
      os: String(r.os),
      source_browser_tag: blobToBytes(r.src_btag),
      record_id: decodeIdBlob(r.record_id),
      start_at: Number(r.start_at),
      end_at: Number(r.end_at),
      quality: Number(r.quality ?? 0),
      is_continued: Number(r.is_continued ?? 0),
      origin_kind: 0,
      origin_visit_id: null,
      app_tag: appTag,
      app_browser_tag: blobToBytes(r.app_btag),
      enc_app_meta: blobToBytes(r.enc_ingest_meta),
      name_priority: Number(r.name_priority ?? 0),
      title_tag: titleTag,
      enc_window_title: encWt,
      title_bf: titleTag
        ? [
            Number(r.bf0 ?? 0) >>> 0,
            Number(r.bf1 ?? 0) >>> 0,
            Number(r.bf2 ?? 0) >>> 0,
            Number(r.bf3 ?? 0) >>> 0,
            Number(r.bf4 ?? 0) >>> 0,
            Number(r.bf5 ?? 0) >>> 0,
            Number(r.bf6 ?? 0) >>> 0,
            Number(r.bf7 ?? 0) >>> 0,
          ]
        : null,
      url_tag: null,
      domain_tag: null,
      enc_url: null,
      page_enc_title: null,
      override_enc_title: null,
      page_bf: null,
      text_a: null,
      text_b: null,
    });
  }

  for (const r of wsRes.results as Record<string, unknown>[]) {
    countsByKind.web_session++;
    const urlTag = blobToBytes(r.url_tag);
    const domainTag = blobToBytes(r.domain_tag);
    const encUrl = blobToBytes(r.enc_url);
    if (!urlTag || !domainTag || !encUrl) continue;
    const pbits = blobToBytes(r.pbits);
    if (pbits && pbits.byteLength >= 2) {
      const k = `u:${bytesToHex(urlTag)}`;
      if (!seenPbitsTags.has(k)) {
        seenPbitsTags.add(k);
        pbitsChunks.push(pbits);
      }
    }
    records.push({
      kind: "web_session",
      source_id: String(r.source_id),
      os: String(r.os),
      source_browser_tag: blobToBytes(r.src_btag),
      record_id: decodeIdBlob(r.record_id),
      start_at: Number(r.start_at),
      end_at: Number(r.end_at),
      quality: Number(r.quality ?? 0),
      is_continued: Number(r.is_continued ?? 0),
      origin_kind: 0,
      origin_visit_id: null,
      app_tag: null,
      app_browser_tag: null,
      enc_app_meta: null,
      name_priority: 0,
      title_tag: null,
      enc_window_title: null,
      title_bf: null,
      url_tag: urlTag,
      domain_tag: domainTag,
      enc_url: encUrl,
      page_enc_title: blobToBytes(r.page_enc_title),
      override_enc_title: blobToBytes(r.override_enc_title),
      page_bf: [
        Number(r.bf0 ?? 0) >>> 0,
        Number(r.bf1 ?? 0) >>> 0,
        Number(r.bf2 ?? 0) >>> 0,
        Number(r.bf3 ?? 0) >>> 0,
        Number(r.bf4 ?? 0) >>> 0,
        Number(r.bf5 ?? 0) >>> 0,
        Number(r.bf6 ?? 0) >>> 0,
        Number(r.bf7 ?? 0) >>> 0,
      ],
      text_a: null,
      text_b: null,
    });
  }

  for (const r of wvRes.results as Record<string, unknown>[]) {
    countsByKind.web_visit++;
    const urlTag = blobToBytes(r.url_tag);
    const domainTag = blobToBytes(r.domain_tag);
    const encUrl = blobToBytes(r.enc_url);
    if (!urlTag || !domainTag || !encUrl) continue;
    const pbits = blobToBytes(r.pbits);
    if (pbits && pbits.byteLength >= 2) {
      const k = `u:${bytesToHex(urlTag)}`;
      if (!seenPbitsTags.has(k)) {
        seenPbitsTags.add(k);
        pbitsChunks.push(pbits);
      }
    }
    const vt = Number(r.visited_at);
    records.push({
      kind: "web_visit",
      source_id: String(r.source_id),
      os: String(r.os),
      source_browser_tag: blobToBytes(r.src_btag),
      record_id: decodeIdBlob(r.record_id),
      start_at: vt,
      end_at: vt,
      quality: 0,
      is_continued: 0,
      origin_kind: Number(r.origin_kind ?? 0),
      origin_visit_id: (r.origin_visit_id as string | null) ?? null,
      app_tag: null,
      app_browser_tag: null,
      enc_app_meta: null,
      name_priority: 0,
      title_tag: null,
      enc_window_title: null,
      title_bf: null,
      url_tag: urlTag,
      domain_tag: domainTag,
      enc_url: encUrl,
      page_enc_title: blobToBytes(r.page_enc_title),
      override_enc_title: blobToBytes(r.override_enc_title),
      page_bf: [
        Number(r.bf0 ?? 0) >>> 0,
        Number(r.bf1 ?? 0) >>> 0,
        Number(r.bf2 ?? 0) >>> 0,
        Number(r.bf3 ?? 0) >>> 0,
        Number(r.bf4 ?? 0) >>> 0,
        Number(r.bf5 ?? 0) >>> 0,
        Number(r.bf6 ?? 0) >>> 0,
        Number(r.bf7 ?? 0) >>> 0,
      ],
      text_a: null,
      text_b: null,
    });
  }

  for (const r of dsRes.results as Record<string, unknown>[]) {
    countsByKind.device_state++;
    records.push({
      kind: "device_state",
      source_id: String(r.source_id),
      os: String(r.os),
      source_browser_tag: blobToBytes(r.src_btag),
      record_id: decodeIdBlob(r.record_id),
      start_at: Number(r.start_at),
      end_at: Number(r.end_at),
      quality: Number(r.quality ?? 0),
      is_continued: Number(r.is_continued ?? 0),
      origin_kind: 0,
      origin_visit_id: null,
      app_tag: null,
      app_browser_tag: null,
      enc_app_meta: null,
      name_priority: 0,
      title_tag: null,
      enc_window_title: null,
      title_bf: null,
      url_tag: null,
      domain_tag: null,
      enc_url: null,
      page_enc_title: null,
      override_enc_title: null,
      page_bf: null,
      text_a: String(r.state_kind),
      text_b: String(r.state),
    });
  }

  for (const r of gapRes.results as Record<string, unknown>[]) {
    countsByKind.collection_gap++;
    records.push({
      kind: "collection_gap",
      source_id: String(r.source_id),
      os: String(r.os),
      source_browser_tag: blobToBytes(r.src_btag),
      record_id: decodeIdBlob(r.record_id),
      start_at: Number(r.start_at),
      end_at: Number(r.end_at),
      quality: Number(r.quality ?? 2),
      is_continued: Number(r.is_continued ?? 0),
      origin_kind: 0,
      origin_visit_id: null,
      app_tag: null,
      app_browser_tag: null,
      enc_app_meta: null,
      name_priority: 0,
      title_tag: null,
      enc_window_title: null,
      title_bf: null,
      url_tag: null,
      domain_tag: null,
      enc_url: null,
      page_enc_title: null,
      override_enc_title: null,
      page_bf: null,
      text_a: String(r.stream_kind),
      text_b: String(r.reason),
    });
  }

  return { records, pbitsChunks, countsByKind };
}

async function readR2PstaBytes(
  bucket: R2Bucket,
  r2Key: string,
  expectedSha256?: string,
): Promise<Uint8Array | null> {
  const obj = await bucket.get(r2Key);
  if (!obj) return null;
  const bytes = new Uint8Array(await obj.arrayBuffer());
  if (expectedSha256) {
    const actual = await sha256Hex(bytes);
    if (actual !== expectedSha256) {
      throw new Error(
        `R2 PSTA checksum mismatch for ${r2Key}: expected ${expectedSha256}, got ${actual}`,
      );
    }
  }
  return bytes;
}

// Keep only actionable, non-sensitive diagnostics in the synced ledger.
function archiveFailure(error: unknown) {
  const message = String(error);
  if (message.includes("archive_snapshot_changed")) return "同期と競合したため次回に再試行";
  if (message.includes("missing archive")) return "既存のR2ファイルが見つかりません";
  if (message.includes("checksum") || message.includes("verification")) return "R2の整合性検証に失敗";
  if (message.includes("incomplete partition")) return "退避対象の一部を読み取れません";
  return "アーカイブ処理に失敗しました";
}

export async function archiveColdPartitions(
  env: Env, nowMs = Date.now(), overrideRetentionDays?: number, maxDaysPerRun = 2,
  asOf = nowMs,
): Promise<ArchiveRunSummary> {
  const q = await quotaState(env.DB);
  const ledger = await loadStorageLedger(env.DB);
  const size = ledger.d1_size_bytes;
  const sample = size > 0 && nowMs - q.sample_at >= DAY_MS;
  const growth = sample && q.sample_at
    ? Math.round(Math.max(0, size - q.sample_bytes) * DAY_MS / (nowMs - q.sample_at))
    : q.growth_per_day;
  const retention = computeEffectiveHotRetentionDays(env, size, overrideRetentionDays, growth);
  if (sample) {
    await env.DB.prepare(`UPDATE quota_state SET sample_at=?1, sample_bytes=?2, growth_per_day=?3
      WHERE id=1 AND sample_at < ?1`).bind(nowMs, size, growth).run();
  }
  const sourceNos = (await env.DB.prepare("SELECT source_no FROM sources").all<{source_no:number}>())
    .results.map(s => s.source_no);
  try {
    // An admin may request an earlier cutoff. Usage, sampling and retry
    // clocks always use server time, so this cannot reset a quota window.
    const cutoff = Math.min(asOf, nowMs) - retention * DAY_MS;
    const result = await runArchive(env, nowMs, retention, Math.min(6, Math.max(0, Math.floor(maxDaysPerRun))),
      sourceNos, q, size + growth * 2 >= 450_000_000, cutoff);
    if (env.ARCHIVE_BUCKET) {
      const pending = await pendingDays(env.DB, (epochDayUtc(nowMs) - retention) * DAY_MS);
      await env.DB.prepare(`UPDATE quota_state SET last_check=?1, pending_days=?2,
        last_success=CASE WHEN ?3 > 0 THEN ?1 ELSE last_success END,
        archive_cursor=CASE WHEN ?2=0 THEN NULL ELSE archive_cursor END,
        last_error=?4 WHERE id=1`).bind(nowMs, pending, result.archived_partitions,
          result.r2_cap_reason ?? result.deferred_reason ?? null).run();
    }
    return result;
  } catch (error) {
    await env.DB.prepare("UPDATE quota_state SET last_failure=?1, last_failure_reason=?2, last_error=?2 WHERE id=1")
      .bind(nowMs, archiveFailure(error)).run().catch(() => {});
    throw error;
  }
}

async function runArchive(
  env: Env, nowMs: number, hotRetentionDays: number, maxDaysPerRun: number,
  sourceNos: number[], q: QuotaState, urgent: boolean, cutoffMs: number,
): Promise<ArchiveRunSummary> {
  if (!env.ARCHIVE_BUCKET) {
    return {
      r2_enabled: false,
      hot_retention_days: hotRetentionDays,
      archived_partitions: 0,
      archived_records: 0,
      gc_deleted_pages: 0,
      gc_deleted_titles: 0,
      pruned_batches: 0,
      r2_cap_reached: false,
      r2_cap_reason: null,
    };
  }

  const r2Guard = await loadR2GuardSnapshot(env, nowMs, q);
  if (r2Guard.cap_reached) {
    return {
      r2_enabled: true,
      hot_retention_days: hotRetentionDays,
      archived_partitions: 0,
      archived_records: 0,
      gc_deleted_pages: 0,
      gc_deleted_titles: 0,
      pruned_batches: 0,
      r2_cap_reached: true,
      r2_cap_reason: r2Guard.cap_reason,
    };
  }

  let archivedPartitions = 0;
  let archivedRecords = 0;
  let runningStoredBytes = r2Guard.guarded_bytes;
  let runningMonthlyPuts = r2Guard.guarded_puts;
  let partial = false;
  let deferred: string | null = null;
  let capReached = false;
  let capReason: string | null = null;

  for (let step = 0; step < maxDaysPerRun; step++) {
    if (archivedRecords >= MAX_RECORDS_PER_ARCHIVE_RUN) break;

    const minTs = await findOldestColdTimestamp(env.DB, sourceNos, cutoffMs);
    if (minTs === null) break;

    const partitionDay = formatDayUtc(minTs);
    const partitionYm = partitionDay.slice(0, 7);
    const { endMs } = dayBoundsUtc(partitionDay);
    if (endMs > cutoffMs) break;

    // Every ingest, including an update to an existing interval, inserts its
    // batch in the same transaction. Capture its high-water mark before reading.
    const seq = await env.DB.prepare("SELECT COALESCE(MAX(batch_seq),0) AS seq FROM ingest_batches")
      .first<number>("seq");
    const {segment, n, existing: existingManifest, more} = await planSegment(
      env.DB, sourceNos, partitionDay, minTs, endMs, q);
    const {records: d1Records, pbitsChunks, countsByKind} =
      await fetchSegment(env.DB, sourceNos, segment);
    if (n !== d1Records.length || Object.values(countsByKind).reduce((a,b) => a+b, 0) !== n) {
      throw new Error("incomplete partition");
    }
    if (archivedRecords && archivedRecords + d1Records.length > MAX_RECORDS_PER_ARCHIVE_RUN) break;
    const mergedMap = new Map<string, PstaRawRecord>();
    if (existingManifest) {
      const prevBytes = await readR2PstaBytes(
        env.ARCHIVE_BUCKET,
        existingManifest.r2_object_key,
        existingManifest.sha256_hex,
      );
      if (!prevBytes) throw new Error("missing archive");
      for (const rec of decodePstaV1(prevBytes)) {
        mergedMap.set(pstaRecordDedupeKey(rec), rec);
      }
    }
    for (const rec of d1Records) {
      const k = pstaRecordDedupeKey(rec);
      const prev = mergedMap.get(k);
      mergedMap.set(k, prev ? mergePstaRawRecord(prev, rec) : rec);
    }

    const encoded = encodePstaV1(Array.from(mergedMap.values()));
    const netAddedBytes = encoded.bytes.byteLength - (existingManifest?.compressed_size ?? 0);
    if (runningStoredBytes + netAddedBytes > r2Guard.hard_cap_bytes) {
      capReached = true;
      capReason = `R2 無料枠保護キャップ到達 (${runningStoredBytes + netAddedBytes} / ${r2Guard.hard_cap_bytes} bytes)`;
      break;
    }
    if (runningMonthlyPuts + 1 > r2Guard.monthly_put_cap) {
      capReached = true;
      capReason = `R2 月次書込キャップ到達 (${runningMonthlyPuts + 1} / ${r2Guard.monthly_put_cap} puts)`;
      break;
    }

    // Android usage has no title dictionary. The keyed app tag supplies eight
    // bit positions so clients can find an app even after a local rename.
    for (const rec of mergedMap.values()) {
      if (rec.os === "android" && rec.app_tag) pbitsChunks.push(rec.app_tag);
    }
    const partBf = new Uint8Array(PARTITION_BF_BYTES);
    const existingBf = existingManifest ? blobToBytes(existingManifest.partition_bf) : null;
    if (existingBf && existingBf.byteLength === PARTITION_BF_BYTES) {
      partBf.set(existingBf);
    }
    if (pbitsChunks.length > 0 || existingBf) {
      for (const pb of pbitsChunks) {
        addPbitsToPartitionBf(partBf, pb);
      }
      padPartitionBfOnce(partBf);
    }
    const storedPartBf = pbitsChunks.length > 0 || existingBf ? partBf : null;

    const sha256 = await sha256Hex(encoded.bytes);
    const manifestIdStr = crypto.randomUUID();
    const manifestIdBlob = encodeIdBlob(manifestIdStr);
    const r2Key = `psta/v1/${partitionDay}/${manifestIdStr}.psta`;

    const budget = await reserveWrites(env, nowMs, 20 + d1Records.length * 2,
      urgent ? "archive" : "maintenance");
    if (budget instanceof Response) {
      deferred = "D1の書き込み枠を確保するため退避を保留";
      break;
    }
    // Count attempts, including a PUT followed by a verification or CAS
    // failure. Serialize the last available Class A slot across concurrent runs.
    const offset = r2Guard.guarded_puts - r2Guard.monthly_puts;
    const slot = await env.DB.prepare(`UPDATE quota_state SET put_month=?1,
      put_attempts=MAX(CASE WHEN put_month=?1 THEN put_attempts ELSE 0 END,?2)+1
      WHERE id=1 AND MAX(CASE WHEN put_month=?1 THEN put_attempts ELSE 0 END,?2) < ?3
      RETURNING put_attempts`)
      .bind(formatYmUtc(nowMs), runningMonthlyPuts - offset, r2Guard.monthly_put_cap - offset)
      .first<number>("put_attempts");
    if (slot === null) {
      await budget.settle();
      capReached = true;
      capReason = "R2 書き込みの保護上限";
      break;
    }
    runningMonthlyPuts = slot + offset;
    try {
      await env.ARCHIVE_BUCKET.put(r2Key, encoded.bytes, {
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata: {
          manifest_id: manifestIdStr,
          partition_day: partitionDay,
          record_count: String(encoded.recordCount),
          sha256_hex: sha256,
        },
      });
      const verified = await readR2PstaBytes(env.ARCHIVE_BUCKET, r2Key, sha256);
      if (!verified || verified.length !== encoded.bytes.byteLength) throw new Error("R2 verification");
    } catch (error) {
      await env.ARCHIVE_BUCKET.delete(r2Key).catch(() => {});
      await budget.settle(1);
      throw error;
    }

    // Verify the joined rows cover every fact before any range DELETE.
    // This also rejects out-of-band inserts that did not write an ingest batch.
    const srcPh = sourceNos.map((_, idx) => `?${idx + 5}`).join(",");
    const delBinds: unknown[] = [segment.first.ts, segment.last.ts, segment.first.k, segment.last.k, ...sourceNos];
    const counts = FACT_TIMES.map(([table, col]) =>
      [table, col, countsByKind[table.slice(0, -1) as StreamKind]] as const);
    const complete = counts.map(([table, , n],kind) =>
      `(SELECT COUNT(*) FROM ${table} WHERE ${rangeClause(kind,"",srcPh)}) = ${n}`).join(" AND ");
    const stmts: D1PreparedStatement[] = [
      // A CHECK violation rolls back the entire D1 batch, including range
      // deletes. Also fence a second archive of the same snapshot.
      env.DB.prepare(`UPDATE quota_state SET archive_revision = -1
        WHERE id=1 AND NOT (${complete})`).bind(...delBinds),
      env.DB.prepare(`UPDATE quota_state SET archive_revision = CASE
        WHEN archive_revision = ?1 AND (SELECT COALESCE(MAX(batch_seq),0) FROM ingest_batches) = ?2
        THEN archive_revision + 1 ELSE -1 END, archive_cursor = ?3 WHERE id=1`)
        .bind(q.archive_revision + archivedPartitions, seq, more ? partitionDay : null),
      env.DB.prepare(
        `INSERT INTO archive_manifests
           (manifest_id, stream_kind, partition_day, partition_ym, r2_object_key, schema_ver,
            min_start_at, max_end_at, record_count, compressed_size, sha256_hex, partition_bf, status, created_at,
            segment_start,segment_end,segment_start_key,segment_end_key)
         VALUES (?1, 'unified_psta', ?2, ?3, ?4, 6, ?5, ?6, ?7, ?8, ?9, ?10, 'active', ?11,?12,?13,?14,?15)`,
      ).bind(
        manifestIdBlob,
        partitionDay,
        partitionYm,
        r2Key,
        encoded.minTs,
        encoded.maxTs,
        encoded.recordCount,
        encoded.bytes.byteLength,
        sha256,
        storedPartBf,
        nowMs,
        existingManifest ? existingManifest.segment_start : segment.first.ts,
        existingManifest ? existingManifest.segment_end : segment.last.ts,
        existingManifest ? existingManifest.segment_start_key : segment.first.k,
        existingManifest ? existingManifest.segment_end_key : segment.last.k,
      ),
    ];

    for (const [kind, [table, , n]] of counts.entries()) {
      if (n > 0) {
        stmts.push(env.DB.prepare(
          `DELETE FROM ${table} WHERE ${rangeClause(kind,"",srcPh)}`,
        ).bind(...delBinds));
      }
    }

    if (existingManifest) {
      stmts.push(
        env.DB.prepare(
          `UPDATE archive_manifests SET status = 'superseded', compacted_at = ?2 WHERE manifest_id = ?1`,
        ).bind(blobToBytes(existingManifest.manifest_id) ?? encodeIdBlob(decodeIdBlob(existingManifest.manifest_id)), nowMs),
      );
    }

    stmts.push(
      env.DB.prepare(
        `UPDATE cloud_storage_state SET
           hot_app_sessions = MAX(0, hot_app_sessions - ?1),
           hot_web_sessions = MAX(0, hot_web_sessions - ?2),
           hot_web_visits = MAX(0, hot_web_visits - ?3),
           hot_device_states = MAX(0, hot_device_states - ?4),
           hot_collection_gaps = MAX(0, hot_collection_gaps - ?5),
           updated_at = ?6
         WHERE id = 1`,
      ).bind(
        countsByKind.app_session,
        countsByKind.web_session,
        countsByKind.web_visit,
        countsByKind.device_state,
        countsByKind.collection_gap,
        nowMs,
      ),
    );

    const commitRes = await env.DB.batch(stmts).catch(async error => {
      // Never remove a blob after an ambiguous D1 timeout. Only a confirmed
      // rollback can safely discard the newly generated object.
      if (String(error).includes("archive_snapshot_changed")) {
        await env.ARCHIVE_BUCKET!.delete(r2Key).catch(() => {});
        await budget.settle(1);
      }
      throw error;
    });
    budget.count(commitRes);
    await budget.settle(2);
    const sizeAfter = extractMaxD1SizeAfter(commitRes);
    if (sizeAfter > 0) {
      await env.DB.prepare(`UPDATE cloud_storage_state SET d1_size_bytes = ?1 WHERE id = 1`)
        .bind(sizeAfter)
        .run();
    }

    if (existingManifest) {
      await env.ARCHIVE_BUCKET.delete(existingManifest.r2_object_key).catch(() => {});
    }

    runningStoredBytes += netAddedBytes;
    archivedPartitions++;
    archivedRecords += d1Records.length;
    if (more) { partial = true; break; }
  }

  // O(1) bounded dictionary GC via `last_seen_day` index + 45-day `ingest_batches` rotation
  // (Only deletes dictionary rows strictly older than `oldestRemainingHotDay - LAZY_DICT_TOUCH_DAYS - 2`)
  let gcDeletedPages = 0;
  let gcDeletedTitles = 0;
  let prunedBatches = 0;

  const gcSeq = await env.DB.prepare("SELECT COALESCE(MAX(batch_seq),0) AS seq FROM ingest_batches")
    .first<number>("seq");
  const postMinHotTs = await findOldestColdTimestamp(env.DB, sourceNos, Number.MAX_SAFE_INTEGER);
  const safeHotFloorDay =
    postMinHotTs !== null
      ? Math.min(epochDayUtc(cutoffMs), epochDayUtc(postMinHotTs))
      : epochDayUtc(cutoffMs);
  const gcSafeExpireDay = safeHotFloorDay - LAZY_DICT_TOUCH_DAYS - 2;
  const batchPruneCutoffMs = nowMs - INGEST_BATCH_RETENTION_DAYS * DAY_MS;

  const gc = !partial && !deferred && !capReached && writesToday(q, nowMs) < 85_000
    ? await reserveWrites(env, nowMs, 2500, "maintenance") : null;
  if (gc && !(gc instanceof Response)) {
    const [fence, gcPagesRes, gcTitlesRes, pruneBatchesRes] = await env.DB.batch([
      env.DB.prepare(`UPDATE quota_state SET gc_revision=gc_revision+1,
        archive_revision=CASE WHEN (SELECT COALESCE(MAX(batch_seq),0) FROM ingest_batches)=?1
          THEN archive_revision ELSE -1 END WHERE id=1`).bind(gcSeq),
      env.DB.prepare(
        `DELETE FROM web_pages
         WHERE page_id IN (
           SELECT page_id FROM web_pages WHERE last_seen_day > 0 AND last_seen_day <= ?1 LIMIT ?2
         )`,
      ).bind(gcSafeExpireDay, DICT_GC_BATCH_LIMIT),
      env.DB.prepare(
        `DELETE FROM app_titles
         WHERE title_id IN (
           SELECT title_id FROM app_titles WHERE last_seen_day > 0 AND last_seen_day <= ?1 LIMIT ?2
         )`,
      ).bind(gcSafeExpireDay, DICT_GC_BATCH_LIMIT),
      env.DB.prepare(
        `DELETE FROM ingest_batches
         WHERE batch_seq IN (
           SELECT batch_seq FROM ingest_batches WHERE committed_at < ?1 LIMIT ?2
         )`,
      ).bind(batchPruneCutoffMs, INGEST_BATCH_PRUNE_LIMIT),
    ]);

    gcDeletedPages = Number(gcPagesRes.meta?.changes ?? 0);
    gcDeletedTitles = Number(gcTitlesRes.meta?.changes ?? 0);
    prunedBatches = Number(pruneBatchesRes.meta?.changes ?? 0);

    gc.count([fence, gcPagesRes, gcTitlesRes, pruneBatchesRes]);
    await gc.settle();
  }
  return {
    r2_enabled: true,
    hot_retention_days: hotRetentionDays,
    archived_partitions: archivedPartitions,
    archived_records: archivedRecords,
    gc_deleted_pages: gcDeletedPages,
    gc_deleted_titles: gcDeletedTitles,
    pruned_batches: prunedBatches,
    r2_cap_reached: capReached,
    r2_cap_reason: capReason,
    deferred_reason: deferred,
  };
}

/**
 * Filter active R2 `archive_manifests` by time range and 4 KB (32,768-bit) `partition_bf`
 * with ZERO R2 GET calls!
 */
export async function findMatchingColdManifests(
  env: Env,
  fromMs: number,
  toMs: number,
  queryPbits: readonly number[],
  androidTags: readonly string[] = [],
): Promise<Array<ColdManifestDescriptor & { r2_object_key: string }>> {
  if (!env.ARCHIVE_BUCKET) return [];

  const manifests = await env.DB.prepare(
    `SELECT manifest_id, partition_day, partition_ym, r2_object_key, schema_ver,
            min_start_at, max_end_at, record_count, compressed_size, sha256_hex, partition_bf
     FROM archive_manifests
     WHERE status = 'active'
       AND max_end_at > ?1 AND min_start_at < ?2
     ORDER BY min_start_at DESC`,
  )
    .bind(fromMs, toMs)
    .all<ArchiveManifestRow>();

  const matched: Array<ColdManifestDescriptor & { r2_object_key: string }> = [];
  const appBits = androidTags.map((tag) => {
    const bytes = hexToBytes(tag, 16)!;
    return Array.from({ length: 8 }, (_, i) => bytes[2 * i]! | (bytes[2 * i + 1]! << 8));
  });
  for (const mf of manifests.results) {
    if (queryPbits.length > 0) {
      const partBf = blobToBytes(mf.partition_bf);
      if (partBf && partBf.byteLength === PARTITION_BF_BYTES) {
        // Manifests before v6 did not index untitled Android apps.
        const mayContainApp = appBits.length > 0 &&
          (mf.schema_ver < 6 || appBits.some((bits) => partitionBfContainsAll(partBf, bits)));
        if (!mayContainApp && !partitionBfContainsAll(partBf, queryPbits)) {
          continue;
        }
      }
    }
    matched.push({
      manifest_id: decodeIdBlob(mf.manifest_id),
      partition_day: mf.partition_day,
      partition_ym: mf.partition_ym,
      r2_object_key: mf.r2_object_key,
      min_start_at: mf.min_start_at,
      max_end_at: mf.max_end_at,
      record_count: mf.record_count,
      compressed_size: mf.compressed_size,
      sha256_hex: mf.sha256_hex,
    });
  }
  return matched;
}

/**
 * Fast binary cold search over matched `PSTA v1` partitions (< 0.2 ms per partition, capped at 16 inline).
 * Native Rust clients can alternatively pass `stream_blobs=1` and fetch raw `PSTA v1` streams directly
 * via `/v1/archive/blob/:manifest_id` with 0 ms Worker search CPU and local LRU caching!
 */
export async function queryArchivedPstaPartitions(
  env: Env,
  matchedManifests: ReadonlyArray<ColdManifestDescriptor & { r2_object_key: string }>,
  opts: {
    fromMs: number;
    toMs: number;
    includeWeb: boolean;
    includeApp: boolean;
    includeAndroid: boolean;
    androidTags: readonly string[];
    domainTagHexFilter: string;
    queryBf: Bloom256;
    originKindFilter: number | null;
    limit: number;
    rawAppScanCap: number;
    maxInlinePartitions?: number;
  },
): Promise<{
  webItems: PstaVisitSearchHit[];
  appItems: PstaAppTitleSearchHit[];
  partitionsScanned: number;
}> {
  if (!env.ARCHIVE_BUCKET || matchedManifests.length === 0) {
    return { webItems: [], appItems: [], partitionsScanned: 0 };
  }

  const maxPartitions = opts.maxInlinePartitions ?? 16;
  const webItems: PstaVisitSearchHit[] = [];
  const rawAppHits: PstaAppTitleSearchHit[] = [];
  let partitionsScanned = 0;

  for (const mf of matchedManifests) {
    if (partitionsScanned >= maxPartitions) break;
    const webDone = !opts.includeWeb || webItems.length >= opts.limit;
    const appDone = !opts.includeApp || rawAppHits.length >= opts.rawAppScanCap;
    if (webDone && appDone) break;

    partitionsScanned++;
    const bytes = await readR2PstaBytes(env.ARCHIVE_BUCKET, mf.r2_object_key, mf.sha256_hex);
    if (!bytes) continue;

    const { webHits, appHits } = searchPstaV1(bytes, {
      fromMs: opts.fromMs,
      toMs: opts.toMs,
      includeWeb: !webDone,
      includeApp: !appDone,
      includeAndroid: opts.includeAndroid,
      androidTags: opts.androidTags,
      domainTagHexFilter: opts.domainTagHexFilter,
      queryBf: opts.queryBf,
      originKindFilter: opts.originKindFilter,
      webLimit: Math.max(0, opts.limit - webItems.length),
      appRawCap: Math.max(0, opts.rawAppScanCap - rawAppHits.length),
    });

    for (const w of webHits) {
      webItems.push(w);
      if (webItems.length >= opts.limit) break;
    }
    for (const a of appHits) {
      rawAppHits.push(a);
      if (rawAppHits.length >= opts.rawAppScanCap) break;
    }
  }

  return {
    webItems,
    // Keep individual intervals until D1 and R2 are deduplicated. A late
    // hot record can occupy a gap between two otherwise adjacent cold hits.
    appItems: rawAppHits,
    partitionsScanned,
  };
}

/**
 * Zero-CPU pass-through streaming of an active `PSTA v1` binary blob to native Rust clients.
 */
export async function streamArchiveBlobById(
  env: Env,
  manifestId: string,
): Promise<Response> {
  if (!env.ARCHIVE_BUCKET) {
    return new Response(JSON.stringify({ error: "R2_NOT_CONFIGURED" }), { status: 404 });
  }
  const mf = await env.DB.prepare(
    `SELECT r2_object_key, sha256_hex, partition_day, compressed_size
     FROM archive_manifests
     WHERE manifest_id = ?1 AND status = 'active'`,
  )
    .bind(encodeIdBlob(manifestId))
    .first<{
      r2_object_key: string;
      sha256_hex: string;
      partition_day: string;
      compressed_size: number;
    }>();

  if (!mf) {
    return new Response(JSON.stringify({ error: "MANIFEST_NOT_FOUND" }), { status: 404 });
  }
  const obj = await env.ARCHIVE_BUCKET.get(mf.r2_object_key);
  if (!obj) {
    return new Response(JSON.stringify({ error: "R2_OBJECT_MISSING" }), { status: 404 });
  }

  const headers = new Headers({
    "content-type": "application/octet-stream",
    "cache-control": "private, max-age=86400, immutable",
    "x-psta-sha256": mf.sha256_hex,
    "x-psta-day": mf.partition_day,
  });

  if ("body" in obj && obj.body) {
    return new Response(obj.body, { status: 200, headers });
  }
  return new Response(await obj.arrayBuffer(), { status: 200, headers });
}

export async function readArchivedRecordsForExport(
  env: Env,
  fromMs: number,
  toMs: number,
): Promise<Array<Record<string, unknown>>> {
  if (!env.ARCHIVE_BUCKET) return [];

  const manifestsRes = await env.DB.prepare(
    `SELECT * FROM archive_manifests
     WHERE status = 'active' AND max_end_at > ?1 AND min_start_at < ?2
     ORDER BY min_start_at ASC`,
  )
    .bind(fromMs, toMs)
    .all<ArchiveManifestRow>();

  const out: Array<Record<string, unknown>> = [];
  for (const mf of manifestsRes.results) {
    const bytes = await readR2PstaBytes(env.ARCHIVE_BUCKET, mf.r2_object_key, mf.sha256_hex);
    if (!bytes) continue;
    for (const r of decodePstaV1(bytes)) {
      const evEnd = r.kind === "web_visit" ? r.start_at + 1 : r.end_at;
      if (evEnd <= fromMs || r.start_at >= toMs) continue;

      if (r.kind === "app_session" && r.app_tag) {
        const btag = r.app_browser_tag ?? r.source_browser_tag;
        out.push({
          kind: "app_session",
          record_id: r.record_id,
          source_id: r.source_id,
          os: r.os,
          app_tag: bytesToHex(r.app_tag),
          browser_tag: btag ? bytesToHex(btag) : undefined,
          enc_app_meta: r.enc_app_meta ? bytesToBase64Url(r.enc_app_meta) : undefined,
          name_priority: r.name_priority,
          title_tag: r.title_tag ? bytesToHex(r.title_tag) : undefined,
          enc_window_title: r.enc_window_title ? bytesToBase64Url(r.enc_window_title) : undefined,
          start_at: r.start_at,
          end_at: r.end_at,
          quality: r.quality,
          is_continued: r.is_continued,
        });
      } else if (
        (r.kind === "web_session" || r.kind === "web_visit") &&
        r.url_tag &&
        r.domain_tag &&
        r.enc_url
      ) {
        const effTitle = r.override_enc_title ?? r.page_enc_title;
        if (r.kind === "web_session") {
          out.push({
            kind: "web_session",
            record_id: r.record_id,
            source_id: r.source_id,
            os: r.os,
            browser_tag: r.source_browser_tag ? bytesToHex(r.source_browser_tag) : undefined,
            url_tag: bytesToHex(r.url_tag),
            domain_tag: bytesToHex(r.domain_tag),
            enc_url: bytesToBase64Url(r.enc_url),
            enc_title: effTitle ? bytesToBase64Url(effTitle) : undefined,
            start_at: r.start_at,
            end_at: r.end_at,
            quality: r.quality,
            is_continued: r.is_continued,
          });
        } else {
          out.push({
            kind: "web_visit",
            record_id: r.record_id,
            source_id: r.source_id,
            os: r.os,
            url_tag: bytesToHex(r.url_tag),
            domain_tag: bytesToHex(r.domain_tag),
            enc_url: bytesToBase64Url(r.enc_url),
            enc_title: effTitle ? bytesToBase64Url(effTitle) : undefined,
            visited_at: r.start_at,
            origin_kind: r.origin_kind,
            origin_visit_id: r.origin_visit_id ?? undefined,
          });
        }
      } else if (r.kind === "device_state") {
        out.push({
          kind: "device_state",
          record_id: r.record_id,
          source_id: r.source_id,
          os: r.os,
          state_kind: r.text_a ?? "power",
          state: r.text_b ?? "sleep",
          start_at: r.start_at,
          end_at: r.end_at,
          quality: r.quality,
          is_continued: r.is_continued,
        });
      } else if (r.kind === "collection_gap") {
        out.push({
          kind: "collection_gap",
          record_id: r.record_id,
          source_id: r.source_id,
          os: r.os,
          stream_kind: r.text_a ?? "all",
          reason: r.text_b ?? "unknown",
          start_at: r.start_at,
          end_at: r.end_at,
          quality: r.quality,
          is_continued: r.is_continued,
        });
      }
    }
  }
  return out;
}

// Keep the ledger and the manifest totals in the same D1 snapshot as the
// pull. A status request never needs to read history tables or R2 objects.
export function archiveStatusQueries(env: Env, nowMs: number) {
  return [
    env.DB.prepare(
      `SELECT q.*, c.d1_size_bytes, c.hot_app_sessions, c.hot_web_sessions,
              c.hot_web_visits, c.hot_device_states, c.hot_collection_gaps
       FROM quota_state q JOIN cloud_storage_state c ON c.id = q.id WHERE q.id = 1`,
    ),
    ...r2UsageQueries(env, nowMs),
  ];
}

export async function getArchiveStatus(env: Env, nowMs = Date.now()): Promise<ArchiveStatusSummary> {
  return archiveStatusFromResults(env, nowMs, await env.DB.batch(archiveStatusQueries(env, nowMs)));
}

export function archiveStatusFromResults(
  env: Env, nowMs: number, [state, active, month]: D1Result[],
): ArchiveStatusSummary {
  const q = state.results[0] as QuotaState & StorageLedgerRow;
  if (!q) throw new Error("Missing storage ledger");
  const ledger = q;
  const r2Guard = r2GuardFromResults(env, nowMs, q, active, month);
  const hotRetentionDays = computeEffectiveHotRetentionDays(env, ledger.d1_size_bytes, undefined, q.growth_per_day);

  return {
    r2_enabled: Boolean(env.ARCHIVE_BUCKET),
    hot_retention_days: hotRetentionDays,
    d1_size_bytes: ledger.d1_size_bytes,
    measured_at: nowMs,
    d1_daily_growth_bytes: q.growth_per_day,
    d1_limit_at: q.growth_per_day > 0 && ledger.d1_size_bytes > 0
      ? nowMs + Math.round(Math.max(0, 500_000_000-ledger.d1_size_bytes) * DAY_MS / q.growth_per_day) : null,
    write_budget_used: writesToday(q, nowMs),
    write_retry_at: q.next_write_at > nowMs ? q.next_write_at : null,
    archive_last_success: q.last_success,
    archive_last_failure: q.last_failure,
    archive_last_failure_reason: q.last_failure_reason,
    archive_error: q.last_error,
    archive_checked_at: q.last_check,
    archive_pending_days: q.pending_days,
    analytics_at: q.analytics_at || null,
    analytics_failed: Boolean(q.analytics_failed),
    cpu_profile: q.cpu_json ? JSON.parse(q.cpu_json) : null,
    batch_records: nowMs - q.analytics_at <= DAY_MS / 3 ? q.batch_records : 20,
    archive_cursor: q.archive_cursor,
    r2_guarded_bytes: r2Guard.guarded_bytes,
    r2_guarded_puts: r2Guard.guarded_puts,
    r2_put_cap: r2Guard.monthly_put_cap,
    d1_hot_counts: {
      app_session: ledger.hot_app_sessions,
      web_session: ledger.hot_web_sessions,
      web_visit: ledger.hot_web_visits,
      device_state: ledger.hot_device_states,
      collection_gap: ledger.hot_collection_gaps,
    },
    r2_active_manifests: r2Guard.active_manifests,
    r2_total_records: r2Guard.total_records,
    r2_compressed_bytes: r2Guard.active_stored_bytes,
    r2_oldest_ym: r2Guard.oldest_day ? r2Guard.oldest_day.slice(0, 7) : null,
    r2_newest_ym: r2Guard.newest_day ? r2Guard.newest_day.slice(0, 7) : null,
    r2_oldest_day: r2Guard.oldest_day,
    r2_newest_day: r2Guard.newest_day,
    r2_hard_cap_bytes: r2Guard.hard_cap_bytes,
    r2_cap_reached: r2Guard.cap_reached,
    r2_cap_reason: r2Guard.cap_reason,
  };
}
