import {
  type ArchivedEnvelope,
  type Bloom256,
  type Env,
  PARTITION_BF_BYTES,
  addPbitsToPartitionBf,
  base64UrlToBytes,
  blobToBytes,
  bloom256Contains,
  bytesToBase64Url,
  bytesToHex,
  gzipCompressUtf8,
  gzipDecompressToUtf8,
  normalizeBloom256,
  orBloom256,
  partitionBfContainsAll,
  sha256Hex,
} from "./types";

export type StreamKind =
  | "app_session"
  | "web_session"
  | "web_visit"
  | "device_state"
  | "collection_gap";

interface ArchiveManifestRow {
  manifest_id: string;
  stream_kind: StreamKind;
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
}

export interface ArchiveStatusSummary {
  r2_enabled: boolean;
  hot_retention_days: number;
  d1_hot_counts: Record<StreamKind, number>;
  r2_active_manifests: number;
  r2_total_records: number;
  r2_compressed_bytes: number;
  r2_oldest_ym: string | null;
  r2_newest_ym: string | null;
}

function resolveHotRetentionDays(env: Env): number {
  const parsed = Number(env.HOT_RETENTION_DAYS ?? "90");
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 90;
}

function formatYmUtc(ms: number): string {
  const dt = new Date(ms);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function ymBoundsUtc(ym: string): { startMs: number; endMs: number } {
  const [yStr, mStr] = ym.split("-");
  const y = Number(yStr);
  const m = Number(mStr) - 1;
  const startMs = Date.UTC(y, m, 1, 0, 0, 0, 0);
  const endMs = Date.UTC(y, m + 1, 1, 0, 0, 0, 0);
  return { startMs, endMs };
}

function envelopeKey(envl: ArchivedEnvelope): string {
  const ts =
    envl.record.kind === "web_visit"
      ? (envl.record.visited_at ?? 0)
      : (envl.record.start_at ?? 0);
  return `${envl.source_id}|${ts}|${envl.record.record_id}`;
}

function mergeEnvelope(prev: ArchivedEnvelope, next: ArchivedEnvelope): ArchivedEnvelope {
  const prevBf = prev.record.bf ? normalizeBloom256(prev.record.bf) : null;
  const nextBf = next.record.bf ? normalizeBloom256(next.record.bf) : null;
  const mergedBf = prevBf && nextBf ? orBloom256(prevBf, nextBf) : (nextBf ?? prevBf ?? undefined);

  if (next.record.kind === "web_visit") {
    return {
      ...next,
      record: {
        ...prev.record,
        ...next.record,
        enc_title: next.record.enc_title ?? prev.record.enc_title ?? null,
        bf: mergedBf,
        pbits_b64: next.record.pbits_b64 ?? prev.record.pbits_b64 ?? null,
      },
    };
  }
  const prevEnd = prev.record.end_at ?? 0;
  const nextEnd = next.record.end_at ?? 0;
  const prevQ = prev.record.quality ?? 0;
  const nextQ = next.record.quality ?? 0;
  return {
    source_id: next.source_id,
    os: next.os,
    browser_tag: next.browser_tag ?? prev.browser_tag,
    record: {
      ...prev.record,
      ...next.record,
      end_at: Math.max(prevEnd, nextEnd),
      quality: Math.min(prevQ, nextQ),
      title_tag: next.record.title_tag ?? prev.record.title_tag,
      enc_window_title: next.record.enc_window_title ?? prev.record.enc_window_title,
      enc_title: next.record.enc_title ?? prev.record.enc_title,
      bf: mergedBf,
      pbits_b64: next.record.pbits_b64 ?? prev.record.pbits_b64,
    },
  };
}

function envelopeBounds(envl: ArchivedEnvelope): { startAt: number; endAt: number } {
  if (envl.record.kind === "web_visit") {
    const v = envl.record.visited_at ?? 0;
    return { startAt: v, endAt: v + 1 };
  }
  const s = envl.record.start_at ?? 0;
  const e = envl.record.end_at ?? s + 1;
  return { startAt: s, endAt: e };
}

export interface EncryptedAppTitleSearchItem {
  record_id: string;
  source_id: string;
  os: string;
  app_tag: string;
  enc_app_meta: string | null;
  title_tag: string;
  enc_window_title: string;
  start_at: number;
  end_at: number;
  active_ms: number;
}

interface CompactManifestDictHeader {
  _v: 4;
  apps?: Record<string, { m?: string; p?: number; b?: string }>;
  titles?: Record<string, { t: string; bf?: Bloom256 }>;
  pages?: Record<string, { d: string; u: string; t?: string; bf?: Bloom256 }>;
}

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

function buildPartitionBfFromEnvelopes(
  stream: StreamKind,
  envelopes: readonly ArchivedEnvelope[],
  existingBfBytes?: Uint8Array | null,
): Uint8Array | null {
  if (stream !== "web_visit" && stream !== "web_session" && stream !== "app_session") {
    return null;
  }
  const bf = new Uint8Array(PARTITION_BF_BYTES);
  let hasAny = false;
  if (existingBfBytes && existingBfBytes.length === PARTITION_BF_BYTES) {
    bf.set(existingBfBytes);
    hasAny = existingBfBytes.some((b) => b !== 0);
  }
  for (const envl of envelopes) {
    const pb64 =
      stream === "app_session" ? envl.record.title_pbits_b64 : envl.record.pbits_b64;
    if (typeof pb64 === "string" && pb64) {
      const pbytes = base64UrlToBytes(pb64);
      if (pbytes && pbytes.length >= 2) {
        addPbitsToPartitionBf(bf, pbytes);
        hasAny = true;
      }
    }
  }
  return hasAny ? bf : null;
}

async function fetchD1StreamMonth(
  db: D1Database,
  stream: StreamKind,
  startMs: number,
  endMs: number,
): Promise<ArchivedEnvelope[]> {
  if (stream === "app_session") {
    const res = await db
      .prepare(
        `SELECT s.source_id, d.os, COALESCE(ap.browser_tag, s.browser_tag) AS browser_tag,
                a.record_id, ap.app_tag, ap.enc_ingest_meta, ap.name_priority,
                at.title_tag, at.enc_title AS enc_window_title,
                at.bf0, at.bf1, at.bf2, at.bf3, at.bf4, at.bf5, at.bf6, at.bf7, at.pbits,
                a.start_at, a.end_at, a.quality, a.is_continued
         FROM app_sessions a
         JOIN sources s ON s.source_no = a.source_no
         JOIN devices d ON d.device_id = s.device_id
         JOIN apps ap ON ap.app_id = a.app_id
         LEFT JOIN app_titles at ON at.title_id = a.title_id
         WHERE a.start_at >= ?1 AND a.start_at < ?2
         ORDER BY a.start_at ASC`,
      )
      .bind(startMs, endMs)
      .all<Record<string, unknown>>();
    return res.results.flatMap((r) => {
      const atag = blobToBytes(r.app_tag);
      if (!atag) return [];
      const btag = blobToBytes(r.browser_tag);
      const btagHex = btag ? bytesToHex(btag) : null;
      const encIng = blobToBytes(r.enc_ingest_meta);
      const ttag = blobToBytes(r.title_tag);
      const encWt = blobToBytes(r.enc_window_title);
      const tpbits = blobToBytes(r.pbits);
      const titleBf: number[] | undefined = ttag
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
        : undefined;
      return [
        {
          source_id: String(r.source_id),
          os: String(r.os),
          browser_tag: btagHex,
          record: {
            kind: "app_session",
            record_id: String(r.record_id),
            app_tag: bytesToHex(atag),
            browser_tag: btagHex ?? undefined,
            enc_app_meta: encIng ? bytesToBase64Url(encIng) : undefined,
            name_priority: Number(r.name_priority ?? 0),
            title_tag: ttag ? bytesToHex(ttag) : undefined,
            enc_window_title: encWt ? bytesToBase64Url(encWt) : undefined,
            title_bf: titleBf,
            title_pbits_b64: tpbits ? bytesToBase64Url(tpbits) : undefined,
            start_at: Number(r.start_at),
            end_at: Number(r.end_at),
            quality: Number(r.quality ?? 0),
            is_continued: Number(r.is_continued ?? 0),
          },
        },
      ];
    });
  }

  if (stream === "web_session") {
    const res = await db
      .prepare(
        `SELECT s.source_id, d.os, s.browser_tag,
                ws.record_id, wp.url_tag, wp.domain_tag, wp.enc_url,
                COALESCE(ws.enc_title, wp.enc_title) AS enc_title,
                wp.bf0, wp.bf1, wp.bf2, wp.bf3, wp.bf4, wp.bf5, wp.bf6, wp.bf7, wp.pbits,
                ws.start_at, ws.end_at, ws.quality, ws.is_continued
         FROM web_sessions ws
         JOIN sources s ON s.source_no = ws.source_no
         JOIN devices d ON d.device_id = s.device_id
         JOIN web_pages wp ON wp.page_id = ws.page_id
         WHERE ws.start_at >= ?1 AND ws.start_at < ?2
         ORDER BY ws.start_at ASC`,
      )
      .bind(startMs, endMs)
      .all<Record<string, unknown>>();
    return res.results.flatMap((r) => {
      const utag = blobToBytes(r.url_tag);
      const dtag = blobToBytes(r.domain_tag);
      const encUrl = blobToBytes(r.enc_url);
      if (!utag || !dtag || !encUrl) return [];
      const btag = blobToBytes(r.browser_tag);
      const btagHex = btag ? bytesToHex(btag) : null;
      const encTitle = blobToBytes(r.enc_title);
      const pbits = blobToBytes(r.pbits);
      return [
        {
          source_id: String(r.source_id),
          os: String(r.os),
          browser_tag: btagHex,
          record: {
            kind: "web_session",
            record_id: String(r.record_id),
            browser_tag: btagHex ?? undefined,
            url_tag: bytesToHex(utag),
            domain_tag: bytesToHex(dtag),
            enc_url: bytesToBase64Url(encUrl),
            enc_title: encTitle ? bytesToBase64Url(encTitle) : undefined,
            bf: [
              Number(r.bf0 ?? 0) >>> 0,
              Number(r.bf1 ?? 0) >>> 0,
              Number(r.bf2 ?? 0) >>> 0,
              Number(r.bf3 ?? 0) >>> 0,
              Number(r.bf4 ?? 0) >>> 0,
              Number(r.bf5 ?? 0) >>> 0,
              Number(r.bf6 ?? 0) >>> 0,
              Number(r.bf7 ?? 0) >>> 0,
            ],
            pbits_b64: pbits ? bytesToBase64Url(pbits) : undefined,
            start_at: Number(r.start_at),
            end_at: Number(r.end_at),
            quality: Number(r.quality ?? 0),
            is_continued: Number(r.is_continued ?? 0),
          },
        },
      ];
    });
  }

  if (stream === "web_visit") {
    const res = await db
      .prepare(
        `SELECT s.source_id, d.os, s.browser_tag,
                wv.record_id, wp.url_tag, wp.domain_tag, wp.enc_url,
                COALESCE(wv.enc_title, wp.enc_title) AS enc_title,
                wp.bf0, wp.bf1, wp.bf2, wp.bf3, wp.bf4, wp.bf5, wp.bf6, wp.bf7, wp.pbits,
                wv.visited_at, wv.origin_kind, wv.origin_visit_id
         FROM web_visits wv
         JOIN sources s ON s.source_no = wv.source_no
         JOIN devices d ON d.device_id = s.device_id
         JOIN web_pages wp ON wp.page_id = wv.page_id
         WHERE wv.visited_at >= ?1 AND wv.visited_at < ?2
         ORDER BY wv.visited_at ASC`,
      )
      .bind(startMs, endMs)
      .all<Record<string, unknown>>();
    return res.results.flatMap((r) => {
      const utag = blobToBytes(r.url_tag);
      const dtag = blobToBytes(r.domain_tag);
      const encUrl = blobToBytes(r.enc_url);
      if (!utag || !dtag || !encUrl) return [];
      const btag = blobToBytes(r.browser_tag);
      const btagHex = btag ? bytesToHex(btag) : null;
      const encTitle = blobToBytes(r.enc_title);
      const pbits = blobToBytes(r.pbits);
      return [
        {
          source_id: String(r.source_id),
          os: String(r.os),
          browser_tag: btagHex,
          record: {
            kind: "web_visit",
            record_id: String(r.record_id),
            url_tag: bytesToHex(utag),
            domain_tag: bytesToHex(dtag),
            enc_url: bytesToBase64Url(encUrl),
            enc_title: encTitle ? bytesToBase64Url(encTitle) : undefined,
            bf: [
              Number(r.bf0 ?? 0) >>> 0,
              Number(r.bf1 ?? 0) >>> 0,
              Number(r.bf2 ?? 0) >>> 0,
              Number(r.bf3 ?? 0) >>> 0,
              Number(r.bf4 ?? 0) >>> 0,
              Number(r.bf5 ?? 0) >>> 0,
              Number(r.bf6 ?? 0) >>> 0,
              Number(r.bf7 ?? 0) >>> 0,
            ],
            pbits_b64: pbits ? bytesToBase64Url(pbits) : undefined,
            visited_at: Number(r.visited_at),
            origin_kind: Number(r.origin_kind ?? 0),
            origin_visit_id: (r.origin_visit_id as string | null) ?? null,
          },
        },
      ];
    });
  }

  if (stream === "device_state") {
    const res = await db
      .prepare(
        `SELECT s.source_id, d.os, s.browser_tag,
                ds.record_id, ds.state_kind, ds.state, ds.start_at, ds.end_at, ds.quality, ds.is_continued
         FROM device_states ds
         JOIN sources s ON s.source_no = ds.source_no
         JOIN devices d ON d.device_id = s.device_id
         WHERE ds.start_at >= ?1 AND ds.start_at < ?2
         ORDER BY ds.start_at ASC`,
      )
      .bind(startMs, endMs)
      .all<Record<string, unknown>>();
    return res.results.map((r) => {
      const btag = blobToBytes(r.browser_tag);
      return {
        source_id: String(r.source_id),
        os: String(r.os),
        browser_tag: btag ? bytesToHex(btag) : null,
        record: {
          kind: "device_state",
          record_id: String(r.record_id),
          state_kind: String(r.state_kind),
          state: String(r.state),
          start_at: Number(r.start_at),
          end_at: Number(r.end_at),
          quality: Number(r.quality ?? 0),
          is_continued: Number(r.is_continued ?? 0),
        },
      };
    });
  }

  const res = await db
    .prepare(
      `SELECT s.source_id, d.os, s.browser_tag,
              cg.record_id, cg.stream_kind, cg.reason, cg.start_at, cg.end_at, cg.quality, cg.is_continued
       FROM collection_gaps cg
       JOIN sources s ON s.source_no = cg.source_no
       JOIN devices d ON d.device_id = s.device_id
       WHERE cg.start_at >= ?1 AND cg.start_at < ?2
       ORDER BY cg.start_at ASC`,
    )
    .bind(startMs, endMs)
    .all<Record<string, unknown>>();
  return res.results.map((r) => {
    const btag = blobToBytes(r.browser_tag);
    return {
      source_id: String(r.source_id),
      os: String(r.os),
      browser_tag: btag ? bytesToHex(btag) : null,
      record: {
        kind: "collection_gap",
        record_id: String(r.record_id),
        stream_kind: String(r.stream_kind),
        reason: String(r.reason),
        start_at: Number(r.start_at),
        end_at: Number(r.end_at),
        quality: Number(r.quality ?? 2),
        is_continued: Number(r.is_continued ?? 0),
      },
    };
  });
}

async function readManifestText(
  bucket: R2Bucket,
  r2Key: string,
  expectedSha256?: string,
): Promise<string | null> {
  const obj = await bucket.get(r2Key);
  if (!obj) return null;
  const compressed = await obj.arrayBuffer();
  const ndjson = await gzipDecompressToUtf8(compressed);
  if (expectedSha256) {
    const actual = await sha256Hex(ndjson);
    if (actual !== expectedSha256) {
      throw new Error(
        `R2 archive checksum mismatch for ${r2Key}: expected ${expectedSha256}, got ${actual}`,
      );
    }
  }
  return ndjson;
}

function serializeCompactManifestNdjson(
  stream: StreamKind,
  envelopes: readonly ArchivedEnvelope[],
): string {
  if (stream !== "app_session" && stream !== "web_session" && stream !== "web_visit") {
    return envelopes.map((item) => JSON.stringify(item)).join("\n");
  }

  const dict: CompactManifestDictHeader = { _v: 4 };
  const lines: string[] = [];

  if (stream === "app_session") {
    const apps: NonNullable<CompactManifestDictHeader["apps"]> = {};
    const titles: NonNullable<CompactManifestDictHeader["titles"]> = {};
    for (const envl of envelopes) {
      const rec = envl.record;
      const atag = rec.app_tag?.toLowerCase();
      if (atag) {
        const prev = apps[atag];
        const prio = rec.name_priority ?? 0;
        const keepPrev = prev && (prev.p ?? 0) > prio && Boolean(prev.m);
        apps[atag] = {
          ...(keepPrev ? (prev.m ? { m: prev.m } : {}) : rec.enc_app_meta ? { m: rec.enc_app_meta } : prev?.m ? { m: prev.m } : {}),
          p: keepPrev ? prev.p : prio,
          ...((rec.browser_tag ?? prev?.b) ? { b: (rec.browser_tag ?? prev?.b)! } : {}),
        };
      }
      const ttag = rec.title_tag?.toLowerCase();
      if (ttag && rec.enc_window_title) {
        const prevT = titles[ttag];
        const nextBf = rec.title_bf ? normalizeBloom256(rec.title_bf) : undefined;
        titles[ttag] = {
          t: rec.enc_window_title,
          bf:
            prevT?.bf && nextBf
              ? orBloom256(prevT.bf, nextBf)
              : (nextBf ?? prevT?.bf),
        };
      }
    }
    dict.apps = apps;
    dict.titles = titles;
    lines.push(JSON.stringify(dict));

    for (const envl of envelopes) {
      const {
        enc_app_meta: _m,
        name_priority: _p,
        enc_window_title: _wt,
        title_bf: _tbf,
        title_pbits_b64: _tpb,
        pbits_b64: _pb,
        ...compactRec
      } = envl.record;
      lines.push(
        JSON.stringify({
          source_id: envl.source_id,
          os: envl.os,
          browser_tag: envl.browser_tag,
          record: compactRec,
        }),
      );
    }
    return lines.join("\n");
  }

  // web_session / web_visit dictionary deduplication
  const pages: NonNullable<CompactManifestDictHeader["pages"]> = {};
  for (const envl of envelopes) {
    const rec = envl.record;
    const utag = rec.url_tag?.toLowerCase();
    if (!utag || !rec.domain_tag || !rec.enc_url) continue;
    const prev = pages[utag];
    const nextBf = rec.bf ? normalizeBloom256(rec.bf) : undefined;
    pages[utag] = {
      d: rec.domain_tag.toLowerCase(),
      u: rec.enc_url,
      ...((rec.enc_title ?? prev?.t) ? { t: (rec.enc_title ?? prev?.t)! } : {}),
      bf: prev?.bf && nextBf ? orBloom256(prev.bf, nextBf) : (nextBf ?? prev?.bf),
    };
  }
  dict.pages = pages;
  lines.push(JSON.stringify(dict));

  for (const envl of envelopes) {
    const rec = envl.record;
    const utag = rec.url_tag?.toLowerCase();
    const dictPage = utag ? pages[utag] : undefined;
    const {
      domain_tag: _d,
      enc_url: _u,
      enc_title: recTitle,
      bf: _bf,
      pbits_b64: _pb,
      title_pbits_b64: _tpb,
      ...compactRec
    } = rec;
    const overrideTitle =
      recTitle && dictPage?.t !== recTitle ? { enc_title: recTitle } : {};
    lines.push(
      JSON.stringify({
        source_id: envl.source_id,
        os: envl.os,
        browser_tag: envl.browser_tag,
        record: { ...compactRec, ...overrideTitle },
      }),
    );
  }
  return lines.join("\n");
}

function rehydrateEnvelopeFromDict(
  envl: ArchivedEnvelope,
  dict: CompactManifestDictHeader,
): ArchivedEnvelope {
  const rec = envl.record;
  if (rec.kind === "app_session") {
    const atag = rec.app_tag?.toLowerCase();
    const appEntry = atag ? dict.apps?.[atag] : undefined;
    const ttag = rec.title_tag?.toLowerCase();
    const titleEntry = ttag ? dict.titles?.[ttag] : undefined;
    return {
      ...envl,
      record: {
        ...rec,
        browser_tag: rec.browser_tag ?? appEntry?.b,
        enc_app_meta: rec.enc_app_meta ?? appEntry?.m,
        name_priority: rec.name_priority ?? appEntry?.p ?? 0,
        enc_window_title: rec.enc_window_title ?? titleEntry?.t,
        title_bf: rec.title_bf ?? titleEntry?.bf,
      },
    };
  }
  if (rec.kind === "web_session" || rec.kind === "web_visit") {
    const utag = rec.url_tag?.toLowerCase();
    const pageEntry = utag ? dict.pages?.[utag] : undefined;
    if (pageEntry) {
      return {
        ...envl,
        record: {
          ...rec,
          domain_tag: rec.domain_tag ?? pageEntry.d,
          enc_url: rec.enc_url ?? pageEntry.u,
          enc_title: rec.enc_title ?? pageEntry.t ?? null,
          bf: rec.bf ?? pageEntry.bf,
        },
      };
    }
  }
  return envl;
}

async function readManifestEnvelopes(
  bucket: R2Bucket,
  r2Key: string,
  expectedSha256?: string,
): Promise<ArchivedEnvelope[]> {
  const ndjson = await readManifestText(bucket, r2Key, expectedSha256);
  if (!ndjson) return [];
  const rawLines = ndjson.split("\n");
  const out: ArchivedEnvelope[] = [];
  let dict: CompactManifestDictHeader | null = null;

  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.trim();
    if (!trimmed) continue;
    if (dict === null && i === 0 && trimmed.startsWith('{"_v":4')) {
      dict = JSON.parse(trimmed) as CompactManifestDictHeader;
      continue;
    }
    const parsed = JSON.parse(trimmed) as ArchivedEnvelope;
    out.push(dict ? rehydrateEnvelopeFromDict(parsed, dict) : parsed);
  }
  return out;
}

/**
 * Tier completed calendar months older than `HOT_RETENTION_DAYS` from D1 into immutable
 * Gzipped encrypted NDJSON partitions on Cloudflare R2, compute 2 KB `partition_bf` for
 * zero-R2-GET cold search pruning, verify SHA-256 + R2 HEAD durability, and prune D1 hot rows.
 */
export async function archiveColdPartitions(
  env: Env,
  nowMs = Date.now(),
  overrideRetentionDays?: number,
): Promise<ArchiveRunSummary> {
  const hotRetentionDays = overrideRetentionDays ?? resolveHotRetentionDays(env);
  if (!env.ARCHIVE_BUCKET) {
    return {
      r2_enabled: false,
      hot_retention_days: hotRetentionDays,
      archived_partitions: 0,
      archived_records: 0,
    };
  }

  const cutoffMs = nowMs - hotRetentionDays * 86_400_000;
  const tableColumnPairs: ReadonlyArray<[StreamKind, string, string]> = [
    ["app_session", "app_sessions", "start_at"],
    ["web_session", "web_sessions", "start_at"],
    ["web_visit", "web_visits", "visited_at"],
    ["device_state", "device_states", "start_at"],
    ["collection_gap", "collection_gaps", "start_at"],
  ];

  let archivedPartitions = 0;
  let archivedRecords = 0;

  for (const [stream, table, tsCol] of tableColumnPairs) {
    const minRow = await env.DB.prepare(
      `SELECT MIN(${tsCol}) AS min_ts FROM ${table} WHERE ${tsCol} < ?1`,
    )
      .bind(cutoffMs)
      .first<{ min_ts: number | null }>();
    if (!minRow || minRow.min_ts === null) continue;

    let cursorYm = formatYmUtc(minRow.min_ts);
    let processedMonths = 0;
    while (processedMonths < 6) {
      const { startMs, endMs } = ymBoundsUtc(cursorYm);
      if (endMs > cutoffMs) break;
      processedMonths++;

      const d1Envelopes = await fetchD1StreamMonth(env.DB, stream, startMs, endMs);
      if (d1Envelopes.length > 0) {
        const existingManifest = await env.DB.prepare(
          `SELECT * FROM archive_manifests
           WHERE partition_ym = ?1 AND stream_kind = ?2 AND status = 'active'
           LIMIT 1`,
        )
          .bind(cursorYm, stream)
          .first<ArchiveManifestRow>();

        const mergedMap = new Map<string, ArchivedEnvelope>();
        if (existingManifest) {
          const prevRows = await readManifestEnvelopes(
            env.ARCHIVE_BUCKET,
            existingManifest.r2_object_key,
            existingManifest.sha256_hex,
          );
          for (const envl of prevRows) {
            mergedMap.set(envelopeKey(envl), envl);
          }
        }
        for (const envl of d1Envelopes) {
          const k = envelopeKey(envl);
          const prev = mergedMap.get(k);
          mergedMap.set(k, prev ? mergeEnvelope(prev, envl) : envl);
        }

        const merged = Array.from(mergedMap.values()).sort((a, b) => {
          const ta = envelopeBounds(a).startAt;
          const tb = envelopeBounds(b).startAt;
          return ta - tb;
        });

        let minStart = Number.MAX_SAFE_INTEGER;
        let maxEnd = 0;
        for (const item of merged) {
          const b = envelopeBounds(item);
          minStart = Math.min(minStart, b.startAt);
          maxEnd = Math.max(maxEnd, b.endAt);
        }
        const existingPartBf = existingManifest ? blobToBytes(existingManifest.partition_bf) : null;
        const partitionBf = buildPartitionBfFromEnvelopes(stream, d1Envelopes, existingPartBf);
        const ndjson = serializeCompactManifestNdjson(stream, merged);
        const sha256 = await sha256Hex(ndjson);
        const compressed = await gzipCompressUtf8(ndjson);
        const manifestId = crypto.randomUUID();
        const r2Key = `v4/${stream}/${cursorYm}/${manifestId}.ndjson.gz`;

        await env.ARCHIVE_BUCKET.put(r2Key, compressed, {
          httpMetadata: { contentType: "application/x-ndjson", contentEncoding: "gzip" },
          customMetadata: {
            manifest_id: manifestId,
            stream_kind: stream,
            partition_ym: cursorYm,
            record_count: String(merged.length),
            sha256_hex: sha256,
          },
        });

        const head = await env.ARCHIVE_BUCKET.head(r2Key);
        if (!head || head.size !== compressed.byteLength) {
          throw new Error(`R2 durability verification failed for ${r2Key}`);
        }

        const stmts: D1PreparedStatement[] = [
          env.DB.prepare(
            `INSERT INTO archive_manifests
               (manifest_id, stream_kind, partition_ym, r2_object_key, schema_ver,
                min_start_at, max_end_at, record_count, compressed_size, sha256_hex, partition_bf, status, created_at)
             VALUES (?1, ?2, ?3, ?4, 4, ?5, ?6, ?7, ?8, ?9, ?10, 'active', ?11)`,
          ).bind(
            manifestId,
            stream,
            cursorYm,
            r2Key,
            minStart,
            maxEnd,
            merged.length,
            compressed.byteLength,
            sha256,
            partitionBf,
            nowMs,
          ),
          env.DB.prepare(`DELETE FROM ${table} WHERE ${tsCol} >= ?1 AND ${tsCol} < ?2`).bind(
            startMs,
            endMs,
          ),
        ];
        if (existingManifest) {
          stmts.push(
            env.DB.prepare(
              `UPDATE archive_manifests SET status = 'superseded', compacted_at = ?2 WHERE manifest_id = ?1`,
            ).bind(existingManifest.manifest_id, nowMs),
          );
        }
        if (stream === "web_session" || stream === "web_visit") {
          stmts.push(
            env.DB.prepare(
              `DELETE FROM web_pages
               WHERE page_id NOT IN (SELECT DISTINCT page_id FROM web_sessions)
                 AND page_id NOT IN (SELECT DISTINCT page_id FROM web_visits)`,
            ),
          );
        }
        if (stream === "app_session") {
          stmts.push(
            env.DB.prepare(
              `DELETE FROM app_titles
               WHERE title_id NOT IN (SELECT DISTINCT title_id FROM app_sessions WHERE title_id IS NOT NULL)`,
            ),
          );
        }
        await env.DB.batch(stmts);

        if (existingManifest) {
          await env.ARCHIVE_BUCKET.delete(existingManifest.r2_object_key).catch(() => {});
        }

        archivedPartitions++;
        archivedRecords += d1Envelopes.length;
      }

      cursorYm = formatYmUtc(endMs + 3_600_000);
    }
  }

  return {
    r2_enabled: true,
    hot_retention_days: hotRetentionDays,
    archived_partitions: archivedPartitions,
    archived_records: archivedRecords,
  };
}

export async function queryArchivedWebVisits(
  env: Env,
  fromMs: number,
  toMs: number,
  domainTagHexFilter: string,
  queryBf: Bloom256,
  queryPbits: readonly number[],
  originKindFilter: number | null,
  limit: number,
): Promise<{
  items: Array<{
    record_id: string;
    source_id: string;
    url_tag: string;
    domain_tag: string;
    enc_url: string;
    enc_title: string | null;
    visited_at: number;
    origin_kind: number;
  }>;
  partitionsScanned: number;
}> {
  if (!env.ARCHIVE_BUCKET) {
    return { items: [], partitionsScanned: 0 };
  }

  const manifests = await env.DB.prepare(
    `SELECT * FROM archive_manifests
     WHERE stream_kind = 'web_visit' AND status = 'active'
       AND max_end_at > ?1 AND min_start_at < ?2
     ORDER BY min_start_at DESC`,
  )
    .bind(fromMs, toMs)
    .all<ArchiveManifestRow>();

  const hasBfQuery = queryBf.some((w) => w !== 0);
  const domTagLower = domainTagHexFilter.trim().toLowerCase();
  const out: Array<{
    record_id: string;
    source_id: string;
    url_tag: string;
    domain_tag: string;
    enc_url: string;
    enc_title: string | null;
    visited_at: number;
    origin_kind: number;
  }> = [];

  let partitionsScanned = 0;
  for (const mf of manifests.results) {
    // Tier-1 Partition Bloom Filter gate: skip entire R2 object with ZERO R2 GET calls!
    if (queryPbits.length > 0) {
      const partBf = blobToBytes(mf.partition_bf);
      if (partBf && partBf.length === PARTITION_BF_BYTES) {
        if (!partitionBfContainsAll(partBf, queryPbits)) {
          continue;
        }
      }
    }

    partitionsScanned++;
    const ndjson = await readManifestText(
      env.ARCHIVE_BUCKET,
      mf.r2_object_key,
      mf.sha256_hex,
    );
    if (!ndjson) continue;
    const rawLines = ndjson.split("\n");
    const firstTrimmed = rawLines[0]?.trim() ?? "";
    if (!firstTrimmed.startsWith('{"_v":4')) continue;

    const dict = JSON.parse(firstTrimmed) as CompactManifestDictHeader;
    const pagesDict = dict.pages ?? {};
    const matchingPages = new Map<string, { d: string; u: string; t?: string }>();
    for (const [utag, p] of Object.entries(pagesDict)) {
      if (domTagLower && p.d.toLowerCase() !== domTagLower) continue;
      if (hasBfQuery && Array.isArray(p.bf) && p.bf.length === 8) {
        if (!bloom256Contains(p.bf, queryBf)) continue;
      }
      matchingPages.set(utag.toLowerCase(), p);
    }
    // Dictionary-level short-circuit: skip parsing all N event rows if 0 unique pages match!
    if (matchingPages.size === 0) continue;

    for (let i = rawLines.length - 1; i >= 1; i--) {
      const line = rawLines[i]!.trim();
      if (!line) continue;
      const envl = JSON.parse(line) as ArchivedEnvelope;
      const rec = envl.record;
      const urlTag = (rec.url_tag ?? "").toLowerCase();
      const page = matchingPages.get(urlTag);
      if (!page) continue;

      const vt = rec.visited_at ?? 0;
      if (vt < fromMs || vt >= toMs) continue;
      if (originKindFilter !== null && (rec.origin_kind ?? 0) !== originKindFilter) continue;

      out.push({
        record_id: rec.record_id,
        source_id: envl.source_id,
        url_tag: urlTag,
        domain_tag: page.d.toLowerCase(),
        enc_url: page.u,
        enc_title: rec.enc_title ?? page.t ?? null,
        visited_at: vt,
        origin_kind: rec.origin_kind ?? 0,
      });
      if (out.length >= limit) break;
    }
    if (out.length >= limit) break;
  }

  return { items: out, partitionsScanned };
}

export async function queryArchivedAppTitles(
  env: Env,
  fromMs: number,
  toMs: number,
  queryBf: Bloom256,
  queryPbits: readonly number[],
  limit: number,
): Promise<{
  items: EncryptedAppTitleSearchItem[];
  partitionsScanned: number;
}> {
  if (!env.ARCHIVE_BUCKET) {
    return { items: [], partitionsScanned: 0 };
  }

  const manifests = await env.DB.prepare(
    `SELECT * FROM archive_manifests
     WHERE stream_kind = 'app_session' AND status = 'active'
       AND max_end_at > ?1 AND min_start_at < ?2
     ORDER BY min_start_at DESC`,
  )
    .bind(fromMs, toMs)
    .all<ArchiveManifestRow>();

  const hasBfQuery = queryBf.some((w) => w !== 0);
  const rawHits: EncryptedAppTitleSearchItem[] = [];
  const rawScanCap = Math.min(2000, Math.max(limit * 6, 300));
  let partitionsScanned = 0;

  for (const mf of manifests.results) {
    if (queryPbits.length > 0) {
      const partBf = blobToBytes(mf.partition_bf);
      if (partBf && partBf.length === PARTITION_BF_BYTES) {
        if (!partitionBfContainsAll(partBf, queryPbits)) {
          continue;
        }
      }
    }

    partitionsScanned++;
    const ndjson = await readManifestText(
      env.ARCHIVE_BUCKET,
      mf.r2_object_key,
      mf.sha256_hex,
    );
    if (!ndjson) continue;
    const rawLines = ndjson.split("\n");
    const firstTrimmed = rawLines[0]?.trim() ?? "";
    if (!firstTrimmed.startsWith('{"_v":4')) continue;

    const dict = JSON.parse(firstTrimmed) as CompactManifestDictHeader;
    const titlesDict = dict.titles ?? {};
    const appsDict = dict.apps ?? {};
    const matchingTitles = new Map<string, string>();
    for (const [ttag, tEntry] of Object.entries(titlesDict)) {
      if (!tEntry.t) continue;
      if (hasBfQuery && Array.isArray(tEntry.bf) && tEntry.bf.length === 8) {
        if (!bloom256Contains(tEntry.bf, queryBf)) continue;
      }
      matchingTitles.set(ttag.toLowerCase(), tEntry.t);
    }
    if (matchingTitles.size === 0) continue;

    for (let i = rawLines.length - 1; i >= 1; i--) {
      const line = rawLines[i]!.trim();
      if (!line) continue;
      const envl = JSON.parse(line) as ArchivedEnvelope;
      const rec = envl.record;
      const titleTag = (rec.title_tag ?? "").toLowerCase();
      if (!titleTag) continue;
      const encWt = matchingTitles.get(titleTag);
      if (!encWt) continue;

      const sAt = rec.start_at ?? 0;
      const eAt = rec.end_at ?? sAt;
      if (eAt <= fromMs || sAt >= toMs) continue;
      const appTag = (rec.app_tag ?? "").toLowerCase();
      if (!appTag) continue;
      const appEntry = appsDict[appTag];

      rawHits.push({
        record_id: rec.record_id,
        source_id: envl.source_id,
        os: envl.os,
        app_tag: appTag,
        enc_app_meta: rec.enc_app_meta ?? appEntry?.m ?? null,
        title_tag: titleTag,
        enc_window_title: encWt,
        start_at: sAt,
        end_at: eAt,
        active_ms: Math.max(0, eAt - sAt),
      });
      if (rawHits.length >= rawScanCap) break;
    }
    if (rawHits.length >= rawScanCap) break;
  }

  const coalesced = coalesceEncryptedAppTitleItems(rawHits).slice(0, limit);
  return { items: coalesced, partitionsScanned };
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
    const envelopes = await readManifestEnvelopes(
      env.ARCHIVE_BUCKET,
      mf.r2_object_key,
      mf.sha256_hex,
    );
    for (const envl of envelopes) {
      const { startAt, endAt } = envelopeBounds(envl);
      if (endAt <= fromMs || startAt >= toMs) continue;
      const {
        bf: _omitBf,
        pbits_b64: _omitPbits,
        title_bf: _omitTitleBf,
        title_pbits_b64: _omitTitlePbits,
        ...cleanRec
      } = envl.record;
      out.push({
        source_id: envl.source_id,
        os: envl.os,
        ...cleanRec,
      });
    }
  }
  return out;
}

export async function getArchiveStatus(env: Env): Promise<ArchiveStatusSummary> {
  const hotRetentionDays = resolveHotRetentionDays(env);
  const [appC, wsC, wvC, dsC, gapC, mfStat] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) AS c FROM app_sessions`),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM web_sessions`),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM web_visits`),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM device_states`),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM collection_gaps`),
    env.DB.prepare(
      `SELECT COUNT(*) AS cnt,
              COALESCE(SUM(record_count), 0) AS total_records,
              COALESCE(SUM(compressed_size), 0) AS total_bytes,
              MIN(partition_ym) AS oldest_ym,
              MAX(partition_ym) AS newest_ym
       FROM archive_manifests
       WHERE status = 'active'`,
    ),
  ]);

  const countOf = (res: D1Result) =>
    Number((res.results[0] as { c?: number } | undefined)?.c ?? 0);
  const mf = (mfStat.results[0] as
    | {
        cnt: number;
        total_records: number;
        total_bytes: number;
        oldest_ym: string | null;
        newest_ym: string | null;
      }
    | undefined) ?? {
    cnt: 0,
    total_records: 0,
    total_bytes: 0,
    oldest_ym: null,
    newest_ym: null,
  };

  return {
    r2_enabled: Boolean(env.ARCHIVE_BUCKET),
    hot_retention_days: hotRetentionDays,
    d1_hot_counts: {
      app_session: countOf(appC),
      web_session: countOf(wsC),
      web_visit: countOf(wvC),
      device_state: countOf(dsC),
      collection_gap: countOf(gapC),
    },
    r2_active_manifests: Number(mf.cnt ?? 0),
    r2_total_records: Number(mf.total_records ?? 0),
    r2_compressed_bytes: Number(mf.total_bytes ?? 0),
    r2_oldest_ym: mf.oldest_ym ?? null,
    r2_newest_ym: mf.newest_ym ?? null,
  };
}
