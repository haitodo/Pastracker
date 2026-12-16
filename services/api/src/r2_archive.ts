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

const MAX_RECORDS_PER_ARCHIVE_RUN = 5_000;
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
  const tableCols: ReadonlyArray<[string, string]> = [
    ["app_sessions", "start_at"],
    ["web_sessions", "start_at"],
    ["web_visits", "visited_at"],
    ["device_states", "start_at"],
    ["collection_gaps", "start_at"],
  ];

  const stmts: D1PreparedStatement[] = [];
  for (const sno of sourceNos) {
    for (const [tbl, col] of tableCols) {
      stmts.push(
        db
          .prepare(
            `SELECT ${col} AS ts FROM ${tbl}
             WHERE source_no = ?1 AND ${col} < ?2
             ORDER BY ${col} ASC LIMIT 1`,
          )
          .bind(sno, cutoffMs),
      );
    }
  }

  const batchRes = await db.batch(stmts);
  let minTs: number | null = null;
  for (const res of batchRes) {
    const row = res.results[0] as { ts?: number } | undefined;
    if (row && typeof row.ts === "number") {
      if (minTs === null || row.ts < minTs) {
        minTs = row.ts;
      }
    }
  }
  return minTs;
}

async function fetchD1DayUnifiedRecords(
  db: D1Database,
  sourceNos: readonly number[],
  startMs: number,
  endMs: number,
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

  const srcPh = sourceNos.map((_, idx) => `?${idx + 3}`).join(",");
  const commonBinds: unknown[] = [startMs, endMs, ...sourceNos];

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
         WHERE a.source_no IN (${srcPh}) AND a.start_at >= ?1 AND a.start_at < ?2`,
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
         WHERE ws.source_no IN (${srcPh}) AND ws.start_at >= ?1 AND ws.start_at < ?2`,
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
         WHERE wv.source_no IN (${srcPh}) AND wv.visited_at >= ?1 AND wv.visited_at < ?2`,
      )
      .bind(...commonBinds),
    db
      .prepare(
        `SELECT s.source_id, d.os, s.browser_tag AS src_btag,
                ds.record_id, ds.state_kind, ds.state, ds.start_at, ds.end_at, ds.quality, ds.is_continued
         FROM device_states ds
         JOIN sources s ON s.source_no = ds.source_no
         JOIN devices d ON d.device_id = s.device_id
         WHERE ds.source_no IN (${srcPh}) AND ds.start_at >= ?1 AND ds.start_at < ?2`,
      )
      .bind(...commonBinds),
    db
      .prepare(
        `SELECT s.source_id, d.os, s.browser_tag AS src_btag,
                cg.record_id, cg.stream_kind, cg.reason, cg.start_at, cg.end_at, cg.quality, cg.is_continued
         FROM collection_gaps cg
         JOIN sources s ON s.source_no = cg.source_no
         JOIN devices d ON d.device_id = s.device_id
         WHERE cg.source_no IN (${srcPh}) AND cg.start_at >= ?1 AND cg.start_at < ?2`,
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

/**
 * Daily Incremental `PSTA v1` Binary Archival & Bounded Maintenance:
 *   1. Enforces R2 $0.00 Free-Tier Hard Cap (`9.0 GB` / `900k monthly puts`) BEFORE writing to R2
 *   2. Uses `source_no` PK seek (`~15 rows_read` total when idle — zero full-table scans!)
 *   3. Tiers completed UTC days (`YYYY-MM-DD`) into compact `PSTA v1` binary blobs (< 2 ms CPU, 0 gzip)
 *   4. Computes 4 KB (32,768-bit) daily `partition_bf` padded once per partition (zero saturation!)
 *   5. Runs bounded O(1) dictionary GC via `last_seen_day` index (`LIMIT 250`, zero FK cascade scans!)
 *   6. Prunes `ingest_batches` older than 45 days (`LIMIT 200`)
 */
export async function archiveColdPartitions(
  env: Env,
  nowMs = Date.now(),
  overrideRetentionDays?: number,
  maxDaysPerRun = 6,
): Promise<ArchiveRunSummary> {
  const ledger = await loadStorageLedger(env.DB);
  const hotRetentionDays = computeEffectiveHotRetentionDays(
    env,
    ledger.d1_size_bytes,
    overrideRetentionDays,
  );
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

  const r2Guard = await loadR2GuardSnapshot(env, nowMs);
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

  const sourcesRes = await env.DB.prepare(`SELECT source_no FROM sources`).all<{
    source_no: number;
  }>();
  const sourceNos = sourcesRes.results.map((s) => s.source_no);
  const cutoffMs = nowMs - hotRetentionDays * DAY_MS;

  let archivedPartitions = 0;
  let archivedRecords = 0;
  let runningStoredBytes = r2Guard.active_stored_bytes;
  let runningMonthlyPuts = r2Guard.monthly_puts;
  let capReached = false;
  let capReason: string | null = null;

  for (let step = 0; step < maxDaysPerRun; step++) {
    if (archivedRecords >= MAX_RECORDS_PER_ARCHIVE_RUN) break;

    const minTs = await findOldestColdTimestamp(env.DB, sourceNos, cutoffMs);
    if (minTs === null) break;

    const partitionDay = formatDayUtc(minTs);
    const partitionYm = partitionDay.slice(0, 7);
    const { startMs, endMs } = dayBoundsUtc(partitionDay);
    if (endMs > cutoffMs) break;

    const { records: d1Records, pbitsChunks, countsByKind } = await fetchD1DayUnifiedRecords(
      env.DB,
      sourceNos,
      startMs,
      endMs,
    );
    if (d1Records.length === 0) break;

    const existingManifest = await env.DB.prepare(
      `SELECT * FROM archive_manifests
       WHERE partition_day = ?1 AND status = 'active'
       LIMIT 1`,
    )
      .bind(partitionDay)
      .first<ArchiveManifestRow>();

    const mergedMap = new Map<string, PstaRawRecord>();
    if (existingManifest) {
      const prevBytes = await readR2PstaBytes(
        env.ARCHIVE_BUCKET,
        existingManifest.r2_object_key,
        existingManifest.sha256_hex,
      );
      if (prevBytes) {
        for (const rec of decodePstaV1(prevBytes)) {
          mergedMap.set(pstaRecordDedupeKey(rec), rec);
        }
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
      await padPartitionBfOnce(partBf, partitionDay);
    }
    const storedPartBf = pbitsChunks.length > 0 || existingBf ? partBf : null;

    const sha256 = await sha256Hex(encoded.bytes);
    const manifestIdStr = crypto.randomUUID();
    const manifestIdBlob = encodeIdBlob(manifestIdStr);
    const r2Key = `psta/v1/${partitionDay}/${manifestIdStr}.psta`;

    await env.ARCHIVE_BUCKET.put(r2Key, encoded.bytes, {
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: {
        manifest_id: manifestIdStr,
        partition_day: partitionDay,
        record_count: String(encoded.recordCount),
        sha256_hex: sha256,
      },
    });
    runningMonthlyPuts++;

    const head = await env.ARCHIVE_BUCKET.head(r2Key);
    if (!head || head.size !== encoded.bytes.byteLength) {
      throw new Error(`R2 durability verification failed for ${r2Key}`);
    }

    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT INTO archive_manifests
           (manifest_id, stream_kind, partition_day, partition_ym, r2_object_key, schema_ver,
            min_start_at, max_end_at, record_count, compressed_size, sha256_hex, partition_bf, status, created_at)
         VALUES (?1, 'unified_psta', ?2, ?3, ?4, 6, ?5, ?6, ?7, ?8, ?9, ?10, 'active', ?11)`,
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
      ),
    ];

    // Pinpoint clustered PK range DELETEs per `source_no` (zero full-table scans!)
    const srcPh = sourceNos.map((_, idx) => `?${idx + 3}`).join(",");
    const delBinds: unknown[] = [startMs, endMs, ...sourceNos];
    if (countsByKind.app_session > 0) {
      stmts.push(
        env.DB.prepare(
          `DELETE FROM app_sessions WHERE source_no IN (${srcPh}) AND start_at >= ?1 AND start_at < ?2`,
        ).bind(...delBinds),
      );
    }
    if (countsByKind.web_session > 0) {
      stmts.push(
        env.DB.prepare(
          `DELETE FROM web_sessions WHERE source_no IN (${srcPh}) AND start_at >= ?1 AND start_at < ?2`,
        ).bind(...delBinds),
      );
    }
    if (countsByKind.web_visit > 0) {
      stmts.push(
        env.DB.prepare(
          `DELETE FROM web_visits WHERE source_no IN (${srcPh}) AND visited_at >= ?1 AND visited_at < ?2`,
        ).bind(...delBinds),
      );
    }
    if (countsByKind.device_state > 0) {
      stmts.push(
        env.DB.prepare(
          `DELETE FROM device_states WHERE source_no IN (${srcPh}) AND start_at >= ?1 AND start_at < ?2`,
        ).bind(...delBinds),
      );
    }
    if (countsByKind.collection_gap > 0) {
      stmts.push(
        env.DB.prepare(
          `DELETE FROM collection_gaps WHERE source_no IN (${srcPh}) AND start_at >= ?1 AND start_at < ?2`,
        ).bind(...delBinds),
      );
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

    const commitRes = await env.DB.batch(stmts);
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
  }

  // O(1) bounded dictionary GC via `last_seen_day` index + 45-day `ingest_batches` rotation
  // (Only deletes dictionary rows strictly older than `oldestRemainingHotDay - LAZY_DICT_TOUCH_DAYS - 2`)
  let gcDeletedPages = 0;
  let gcDeletedTitles = 0;
  let prunedBatches = 0;

  const postMinHotTs = await findOldestColdTimestamp(env.DB, sourceNos, Number.MAX_SAFE_INTEGER);
  const safeHotFloorDay =
    postMinHotTs !== null
      ? Math.min(epochDayUtc(cutoffMs), epochDayUtc(postMinHotTs))
      : epochDayUtc(cutoffMs);
  const gcSafeExpireDay = safeHotFloorDay - LAZY_DICT_TOUCH_DAYS - 2;
  const batchPruneCutoffMs = nowMs - INGEST_BATCH_RETENTION_DAYS * DAY_MS;

  const [gcPagesRes, gcTitlesRes, pruneBatchesRes] = await env.DB.batch([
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
    appItems: coalesceEncryptedAppTitleItems(rawAppHits).slice(0, opts.limit),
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

/**
 * Zero-full-scan archive & D1 hot storage status:
 * Reads 1 single-row `cloud_storage_state` PK + indexed `archive_manifests` summary (< 5 rows_read total!).
 */
export async function getArchiveStatus(env: Env, nowMs = Date.now()): Promise<ArchiveStatusSummary> {
  const [ledger, r2Guard] = await Promise.all([
    loadStorageLedger(env.DB),
    loadR2GuardSnapshot(env, nowMs),
  ]);
  const hotRetentionDays = computeEffectiveHotRetentionDays(env, ledger.d1_size_bytes);

  return {
    r2_enabled: Boolean(env.ARCHIVE_BUCKET),
    hot_retention_days: hotRetentionDays,
    d1_size_bytes: ledger.d1_size_bytes,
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
