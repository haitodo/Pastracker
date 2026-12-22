import {
  type Bloom256,
  bloom256Contains,
  bytesEqual,
  bytesToBase64Url,
  bytesToHex,
  formatUuidBytes,
  hexToBytes,
  orBloom256,
  tryEncodeCanonicalUuid16,
} from "./types";

/**
 * PSTA v1 (Pastracker Archive Binary Container v1):
 * Zero-JSON, zero-Base64, zero-Gzip dictionary-deduplicated binary format for E2EE records.
 * - ~3.3x smaller than gzipped NDJSON on high-entropy AES-256-GCM-SIV ciphertexts (~170 KB/day)
 * - < 2 ms Worker CPU time per UTC day (fits comfortably inside Workers Free 10 ms CPU cap)
 * - Identical Little-Endian layout decoded natively in Rust (`crates/pastracker-core/src/psta.rs`)
 */

export const PSTA_MAGIC_0 = 0x50; // 'P'
export const PSTA_MAGIC_1 = 0x53; // 'S'
export const PSTA_MAGIC_2 = 0x54; // 'T'
export const PSTA_MAGIC_3 = 0x41; // 'A'
export const PSTA_VERSION = 1;
export const PSTA_NONE_U32 = 0xffffffff;
export const PSTA_EVENT_STRIDE = 48;

export const PSTA_KIND_APP_SESSION = 0;
export const PSTA_KIND_WEB_SESSION = 1;
export const PSTA_KIND_WEB_VISIT = 2;
export const PSTA_KIND_DEVICE_STATE = 3;
export const PSTA_KIND_COLLECTION_GAP = 4;

const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder();

export interface PstaRawRecord {
  kind: "app_session" | "web_session" | "web_visit" | "device_state" | "collection_gap";
  source_id: string;
  os: "windows" | "android" | string;
  source_browser_tag: Uint8Array | null;
  record_id: string;
  start_at: number; // visited_at for web_visit
  end_at: number; // visited_at for web_visit
  quality: number;
  is_continued: number;
  origin_kind: number;
  origin_visit_id: string | null;
  // app_session
  app_tag: Uint8Array | null;
  app_browser_tag: Uint8Array | null;
  enc_app_meta: Uint8Array | null;
  name_priority: number;
  title_tag: Uint8Array | null;
  enc_window_title: Uint8Array | null;
  title_bf: Bloom256 | null;
  // web_session / web_visit
  url_tag: Uint8Array | null;
  domain_tag: Uint8Array | null;
  enc_url: Uint8Array | null;
  page_enc_title: Uint8Array | null;
  override_enc_title: Uint8Array | null;
  page_bf: Bloom256 | null;
  // device_state / collection_gap
  text_a: string | null; // state_kind or stream_kind
  text_b: string | null; // state or reason
}

export interface PstaVisitSearchHit {
  record_id: string;
  source_id: string;
  url_tag: string;
  domain_tag: string;
  enc_url: string;
  enc_title: string | null;
  visited_at: number;
  origin_kind: number;
  origin_visit_id?: string;
}

export interface PstaAppTitleSearchHit {
  record_id: string;
  source_id: string;
  os: string;
  app_tag: string;
  enc_app_meta: string | null;
  title_tag: string | null;
  enc_window_title: string | null;
  start_at: number;
  end_at: number;
  active_ms: number;
}

export function pstaRecordDedupeKey(r: PstaRawRecord): string {
  return `${r.kind}|${r.source_id}|${r.start_at}|${r.record_id}`;
}

export function mergePstaRawRecord(prev: PstaRawRecord, next: PstaRawRecord): PstaRawRecord {
  if (next.kind === "web_visit") {
    return {
      ...prev,
      ...next,
      override_enc_title: next.override_enc_title ?? prev.override_enc_title,
      page_enc_title: next.page_enc_title ?? prev.page_enc_title,
      page_bf:
        prev.page_bf && next.page_bf
          ? orBloom256(prev.page_bf, next.page_bf)
          : (next.page_bf ?? prev.page_bf),
    };
  }
  const keepPrevAppMeta =
    prev.enc_app_meta !== null && prev.name_priority > next.name_priority;
  return {
    ...prev,
    ...next,
    end_at: Math.max(prev.end_at, next.end_at),
    quality: Math.min(prev.quality, next.quality),
    is_continued: Math.min(prev.is_continued, next.is_continued),
    enc_app_meta: keepPrevAppMeta
      ? prev.enc_app_meta
      : (next.enc_app_meta ?? prev.enc_app_meta),
    name_priority: keepPrevAppMeta ? prev.name_priority : Math.max(prev.name_priority, next.name_priority),
    title_tag: next.title_tag ?? prev.title_tag,
    enc_window_title: next.enc_window_title ?? prev.enc_window_title,
    title_bf:
      prev.title_bf && next.title_bf
        ? orBloom256(prev.title_bf, next.title_bf)
        : (next.title_bf ?? prev.title_bf),
    override_enc_title: next.override_enc_title ?? prev.override_enc_title,
    page_enc_title: next.page_enc_title ?? prev.page_enc_title,
    page_bf:
      prev.page_bf && next.page_bf
        ? orBloom256(prev.page_bf, next.page_bf)
        : (next.page_bf ?? prev.page_bf),
  };
}

export function encodePstaV1(recordsInput: readonly PstaRawRecord[]): {
  bytes: Uint8Array;
  minTs: number;
  maxTs: number;
  recordCount: number;
} {
  const sorted = [...recordsInput].sort((a, b) => a.start_at - b.start_at);

  // 1. Deduplicate dictionaries
  const sourcesList: Array<{
    sourceIdBytes: Uint8Array;
    osCode: number;
    btag: Uint8Array | null;
  }> = [];
  const sourceIdxByKey = new Map<string, number>();

  const appsList: Array<{
    appTag: Uint8Array;
    btag: Uint8Array | null;
    priority: number;
    encMeta: Uint8Array | null;
  }> = [];
  const appIdxByHex = new Map<string, number>();

  const titlesList: Array<{
    titleTag: Uint8Array;
    appIdx: number;
    bf: Bloom256;
    encTitle: Uint8Array;
  }> = [];
  const titleIdxByHex = new Map<string, number>();

  const pagesList: Array<{
    urlTag: Uint8Array;
    domainTag: Uint8Array;
    bf: Bloom256;
    encUrl: Uint8Array;
    encTitle: Uint8Array | null;
  }> = [];
  const pageIdxByHex = new Map<string, number>();

  const poolList: Uint8Array[] = [];
  const poolIdxByKey = new Map<string, number>();

  const internString = (s: string | null): number => {
    if (s === null || s.length === 0) return PSTA_NONE_U32;
    const key = `s:${s}`;
    const ex = poolIdxByKey.get(key);
    if (ex !== undefined) return ex;
    const bytes = UTF8_ENC.encode(s);
    const idx = poolList.length;
    poolList.push(bytes);
    poolIdxByKey.set(key, idx);
    return idx;
  };

  const internBlob = (b: Uint8Array | null): number => {
    if (!b || b.byteLength === 0) return PSTA_NONE_U32;
    const key = `b:${bytesToHex(b)}`;
    const ex = poolIdxByKey.get(key);
    if (ex !== undefined) return ex;
    const idx = poolList.length;
    poolList.push(b);
    poolIdxByKey.set(key, idx);
    return idx;
  };

  let minTs = Number.MAX_SAFE_INTEGER;
  let maxTs = 0;

  interface PreparedEvent {
    kindCode: number;
    flags: number;
    sourceIdx: number;
    uuid16: Uint8Array | null;
    idPoolIdx: number;
    startAt: number;
    endAt: number;
    primaryIdx: number;
    secondaryIdx: number;
    tertiaryIdx: number;
  }

  const events: PreparedEvent[] = [];

  for (const r of sorted) {
    const evStart = r.start_at;
    const evEnd = r.kind === "web_visit" ? evStart + 1 : Math.max(evStart + 1, r.end_at);
    if (evStart < minTs) minTs = evStart;
    if (evEnd > maxTs) maxTs = evEnd;

    let srcIdx = sourceIdxByKey.get(r.source_id);
    if (srcIdx === undefined) {
      srcIdx = sourcesList.length;
      sourcesList.push({
        sourceIdBytes: UTF8_ENC.encode(r.source_id),
        osCode: r.os === "android" ? 1 : 0,
        btag: r.source_browser_tag && r.source_browser_tag.byteLength === 8 ? r.source_browser_tag : null,
      });
      sourceIdxByKey.set(r.source_id, srcIdx);
    } else if (!sourcesList[srcIdx]!.btag && r.source_browser_tag?.byteLength === 8) {
      sourcesList[srcIdx]!.btag = r.source_browser_tag;
    }

    const uuid16 = tryEncodeCanonicalUuid16(r.record_id);
    const idPoolIdx = uuid16 ? 0 : internString(r.record_id);
    let flags =
      (r.quality & 0x03) |
      ((r.is_continued & 0x01) << 2) |
      ((r.origin_kind & 0x03) << 3) |
      (uuid16 ? 0 : 0x80);

    if (r.kind === "app_session") {
      if (!r.app_tag || r.app_tag.byteLength !== 16) continue;
      const appHex = bytesToHex(r.app_tag);
      let appIdx = appIdxByHex.get(appHex);
      if (appIdx === undefined) {
        appIdx = appsList.length;
        appsList.push({
          appTag: r.app_tag,
          btag: r.app_browser_tag?.byteLength === 8 ? r.app_browser_tag : null,
          priority: r.name_priority,
          encMeta: r.enc_app_meta,
        });
        appIdxByHex.set(appHex, appIdx);
      } else {
        const cur = appsList[appIdx]!;
        if (!cur.btag && r.app_browser_tag?.byteLength === 8) cur.btag = r.app_browser_tag;
        if (r.enc_app_meta && (!cur.encMeta || r.name_priority >= cur.priority)) {
          cur.encMeta = r.enc_app_meta;
          cur.priority = Math.max(cur.priority, r.name_priority);
        }
      }

      let titleIdx = PSTA_NONE_U32;
      if (r.title_tag && r.title_tag.byteLength === 16 && r.enc_window_title) {
        const tHex = bytesToHex(r.title_tag);
        const exT = titleIdxByHex.get(tHex);
        const nextBf: Bloom256 = r.title_bf ?? [0, 0, 0, 0, 0, 0, 0, 0];
        if (exT === undefined) {
          titleIdx = titlesList.length;
          titlesList.push({
            titleTag: r.title_tag,
            appIdx,
            bf: nextBf,
            encTitle: r.enc_window_title,
          });
          titleIdxByHex.set(tHex, titleIdx);
        } else {
          titleIdx = exT;
          titlesList[exT]!.bf = orBloom256(titlesList[exT]!.bf, nextBf);
        }
      }

      events.push({
        kindCode: PSTA_KIND_APP_SESSION,
        flags,
        sourceIdx: srcIdx,
        uuid16,
        idPoolIdx,
        startAt: r.start_at,
        endAt: r.end_at,
        primaryIdx: appIdx,
        secondaryIdx: titleIdx,
        tertiaryIdx: PSTA_NONE_U32,
      });
    } else if (r.kind === "web_session" || r.kind === "web_visit") {
      if (
        !r.url_tag ||
        r.url_tag.byteLength !== 16 ||
        !r.domain_tag ||
        r.domain_tag.byteLength !== 16 ||
        !r.enc_url
      ) {
        continue;
      }
      const uHex = bytesToHex(r.url_tag);
      let pageIdx = pageIdxByHex.get(uHex);
      const nextBf: Bloom256 = r.page_bf ?? [0, 0, 0, 0, 0, 0, 0, 0];
      const candidatePageTitle = r.page_enc_title ?? r.override_enc_title;
      if (pageIdx === undefined) {
        pageIdx = pagesList.length;
        pagesList.push({
          urlTag: r.url_tag,
          domainTag: r.domain_tag,
          bf: nextBf,
          encUrl: r.enc_url,
          encTitle: candidatePageTitle,
        });
        pageIdxByHex.set(uHex, pageIdx);
      } else {
        const cur = pagesList[pageIdx]!;
        cur.bf = orBloom256(cur.bf, nextBf);
        if (!cur.encTitle && candidatePageTitle) {
          cur.encTitle = candidatePageTitle;
        }
      }

      const pageEntry = pagesList[pageIdx]!;
      const effRecTitle = r.override_enc_title ?? r.page_enc_title;
      const overridePoolIdx =
        effRecTitle && !bytesEqual(effRecTitle, pageEntry.encTitle)
          ? internBlob(effRecTitle)
          : PSTA_NONE_U32;
      const visitIdIdx =
        r.kind === "web_visit" ? internString(r.origin_visit_id) : PSTA_NONE_U32;

      events.push({
        kindCode: r.kind === "web_session" ? PSTA_KIND_WEB_SESSION : PSTA_KIND_WEB_VISIT,
        flags,
        sourceIdx: srcIdx,
        uuid16,
        idPoolIdx,
        startAt: r.start_at,
        endAt: r.kind === "web_visit" ? r.start_at : r.end_at,
        primaryIdx: pageIdx,
        secondaryIdx: overridePoolIdx,
        tertiaryIdx: visitIdIdx,
      });
    } else if (r.kind === "device_state") {
      events.push({
        kindCode: PSTA_KIND_DEVICE_STATE,
        flags,
        sourceIdx: srcIdx,
        uuid16,
        idPoolIdx,
        startAt: r.start_at,
        endAt: r.end_at,
        primaryIdx: internString(r.text_a ?? "power"),
        secondaryIdx: internString(r.text_b ?? "sleep"),
        tertiaryIdx: PSTA_NONE_U32,
      });
    } else if (r.kind === "collection_gap") {
      events.push({
        kindCode: PSTA_KIND_COLLECTION_GAP,
        flags,
        sourceIdx: srcIdx,
        uuid16,
        idPoolIdx,
        startAt: r.start_at,
        endAt: r.end_at,
        primaryIdx: internString(r.text_a ?? "all"),
        secondaryIdx: internString(r.text_b ?? "unknown"),
        tertiaryIdx: PSTA_NONE_U32,
      });
    }
  }

  if (events.length === 0) {
    minTs = 0;
    maxTs = 0;
  }

  // 2. Compute exact byte size
  let size = 32; // Header
  size += 2; // sources count
  for (const s of sourcesList) {
    size += 1 + 1 + 8 + 2 + s.sourceIdBytes.byteLength;
  }
  size += 4; // apps count
  for (const a of appsList) {
    size += 16 + 1 + 8 + 1 + 2 + (a.encMeta?.byteLength ?? 0);
  }
  size += 4; // titles count
  for (const t of titlesList) {
    size += 16 + 4 + 32 + 2 + t.encTitle.byteLength;
  }
  size += 4; // pages count
  for (const p of pagesList) {
    size += 16 + 16 + 32 + 2 + p.encUrl.byteLength + 2 + (p.encTitle?.byteLength ?? 0);
  }
  size += 4; // pool count
  for (const b of poolList) {
    size += 2 + b.byteLength;
  }
  const eventsOffset = size;
  size += events.length * PSTA_EVENT_STRIDE;

  // 3. Serialize binary frame
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  out[0] = PSTA_MAGIC_0;
  out[1] = PSTA_MAGIC_1;
  out[2] = PSTA_MAGIC_2;
  out[3] = PSTA_MAGIC_3;
  dv.setUint32(4, PSTA_VERSION, true);
  dv.setBigInt64(8, BigInt(minTs), true);
  dv.setBigInt64(16, BigInt(maxTs), true);
  dv.setUint32(24, events.length, true);
  dv.setUint32(28, eventsOffset, true);

  let off = 32;

  // Section 1: Sources
  dv.setUint16(off, sourcesList.length, true);
  off += 2;
  for (const s of sourcesList) {
    out[off] = s.osCode;
    out[off + 1] = s.btag ? 1 : 0;
    if (s.btag) out.set(s.btag, off + 2);
    off += 10;
    dv.setUint16(off, s.sourceIdBytes.byteLength, true);
    off += 2;
    out.set(s.sourceIdBytes, off);
    off += s.sourceIdBytes.byteLength;
  }

  // Section 2: Apps
  dv.setUint32(off, appsList.length, true);
  off += 4;
  for (const a of appsList) {
    out.set(a.appTag, off);
    off += 16;
    out[off] = a.btag ? 1 : 0;
    if (a.btag) out.set(a.btag, off + 1);
    out[off + 9] = a.priority & 0xff;
    off += 10;
    const mLen = a.encMeta?.byteLength ?? 0;
    dv.setUint16(off, mLen, true);
    off += 2;
    if (a.encMeta && mLen > 0) {
      out.set(a.encMeta, off);
      off += mLen;
    }
  }

  // Section 3: App Titles
  dv.setUint32(off, titlesList.length, true);
  off += 4;
  for (const t of titlesList) {
    out.set(t.titleTag, off);
    off += 16;
    dv.setUint32(off, t.appIdx, true);
    off += 4;
    for (let k = 0; k < 8; k++) {
      dv.setUint32(off + k * 4, t.bf[k]! >>> 0, true);
    }
    off += 32;
    dv.setUint16(off, t.encTitle.byteLength, true);
    off += 2;
    out.set(t.encTitle, off);
    off += t.encTitle.byteLength;
  }

  // Section 4: Web Pages
  dv.setUint32(off, pagesList.length, true);
  off += 4;
  for (const p of pagesList) {
    out.set(p.urlTag, off);
    off += 16;
    out.set(p.domainTag, off);
    off += 16;
    for (let k = 0; k < 8; k++) {
      dv.setUint32(off + k * 4, p.bf[k]! >>> 0, true);
    }
    off += 32;
    dv.setUint16(off, p.encUrl.byteLength, true);
    off += 2;
    out.set(p.encUrl, off);
    off += p.encUrl.byteLength;
    const tLen = p.encTitle?.byteLength ?? 0;
    dv.setUint16(off, tLen, true);
    off += 2;
    if (p.encTitle && tLen > 0) {
      out.set(p.encTitle, off);
      off += tLen;
    }
  }

  // Section 5: Aux Pool
  dv.setUint32(off, poolList.length, true);
  off += 4;
  for (const b of poolList) {
    dv.setUint16(off, b.byteLength, true);
    off += 2;
    out.set(b, off);
    off += b.byteLength;
  }

  // Section 6: Fixed-stride 48-byte events
  for (const ev of events) {
    out[off] = ev.kindCode;
    out[off + 1] = ev.flags;
    dv.setUint16(off + 2, ev.sourceIdx, true);
    if (ev.uuid16) {
      out.set(ev.uuid16, off + 4);
    } else {
      dv.setUint32(off + 4, ev.idPoolIdx, true);
    }
    dv.setBigInt64(off + 20, BigInt(ev.startAt), true);
    dv.setBigInt64(off + 28, BigInt(ev.endAt), true);
    dv.setUint32(off + 36, ev.primaryIdx, true);
    dv.setUint32(off + 40, ev.secondaryIdx, true);
    dv.setUint32(off + 44, ev.tertiaryIdx, true);
    off += PSTA_EVENT_STRIDE;
  }

  return { bytes: out, minTs, maxTs, recordCount: events.length };
}

interface ParsedPstaDicts {
  dv: DataView;
  bytes: Uint8Array;
  recordCount: number;
  eventsOffset: number;
  sources: Array<{ sourceId: string; os: string; btag: Uint8Array | null }>;
  apps: Array<{
    appTag: Uint8Array;
    btag: Uint8Array | null;
    priority: number;
    encMeta: Uint8Array | null;
  }>;
  titles: Array<{
    titleTag: Uint8Array;
    appIdx: number;
    bf: Bloom256;
    encTitle: Uint8Array;
  }>;
  pages: Array<{
    urlTag: Uint8Array;
    domainTag: Uint8Array;
    bf: Bloom256;
    encUrl: Uint8Array;
    encTitle: Uint8Array | null;
  }>;
  pool: Uint8Array[];
}

function parsePstaDictionaries(bytes: Uint8Array): ParsedPstaDicts {
  if (
    bytes.byteLength < 32 ||
    bytes[0] !== PSTA_MAGIC_0 ||
    bytes[1] !== PSTA_MAGIC_1 ||
    bytes[2] !== PSTA_MAGIC_2 ||
    bytes[3] !== PSTA_MAGIC_3
  ) {
    throw new Error("Invalid PSTA magic header");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ver = dv.getUint32(4, true);
  if (ver !== PSTA_VERSION) {
    throw new Error(`Unsupported PSTA version: ${ver}`);
  }
  const recordCount = dv.getUint32(24, true);
  const eventsOffset = dv.getUint32(28, true);

  let off = 32;
  const srcCount = dv.getUint16(off, true);
  off += 2;
  const sources: ParsedPstaDicts["sources"] = [];
  for (let i = 0; i < srcCount; i++) {
    const osCode = bytes[off]!;
    const hasBtag = bytes[off + 1]! !== 0;
    const btag = hasBtag ? bytes.slice(off + 2, off + 10) : null;
    off += 10;
    const sLen = dv.getUint16(off, true);
    off += 2;
    const sourceId = UTF8_DEC.decode(bytes.subarray(off, off + sLen));
    off += sLen;
    sources.push({ sourceId, os: osCode === 1 ? "android" : "windows", btag });
  }

  const appCount = dv.getUint32(off, true);
  off += 4;
  const apps: ParsedPstaDicts["apps"] = [];
  for (let i = 0; i < appCount; i++) {
    const appTag = bytes.slice(off, off + 16);
    off += 16;
    const hasBtag = bytes[off]! !== 0;
    const btag = hasBtag ? bytes.slice(off + 1, off + 9) : null;
    const priority = bytes[off + 9]!;
    off += 10;
    const mLen = dv.getUint16(off, true);
    off += 2;
    const encMeta = mLen > 0 ? bytes.slice(off, off + mLen) : null;
    off += mLen;
    apps.push({ appTag, btag, priority, encMeta });
  }

  const titleCount = dv.getUint32(off, true);
  off += 4;
  const titles: ParsedPstaDicts["titles"] = [];
  for (let i = 0; i < titleCount; i++) {
    const titleTag = bytes.slice(off, off + 16);
    off += 16;
    const appIdx = dv.getUint32(off, true);
    off += 4;
    const bf: Bloom256 = [
      dv.getUint32(off, true),
      dv.getUint32(off + 4, true),
      dv.getUint32(off + 8, true),
      dv.getUint32(off + 12, true),
      dv.getUint32(off + 16, true),
      dv.getUint32(off + 20, true),
      dv.getUint32(off + 24, true),
      dv.getUint32(off + 28, true),
    ];
    off += 32;
    const tLen = dv.getUint16(off, true);
    off += 2;
    const encTitle = bytes.slice(off, off + tLen);
    off += tLen;
    titles.push({ titleTag, appIdx, bf, encTitle });
  }

  const pageCount = dv.getUint32(off, true);
  off += 4;
  const pages: ParsedPstaDicts["pages"] = [];
  for (let i = 0; i < pageCount; i++) {
    const urlTag = bytes.slice(off, off + 16);
    off += 16;
    const domainTag = bytes.slice(off, off + 16);
    off += 16;
    const bf: Bloom256 = [
      dv.getUint32(off, true),
      dv.getUint32(off + 4, true),
      dv.getUint32(off + 8, true),
      dv.getUint32(off + 12, true),
      dv.getUint32(off + 16, true),
      dv.getUint32(off + 20, true),
      dv.getUint32(off + 24, true),
      dv.getUint32(off + 28, true),
    ];
    off += 32;
    const uLen = dv.getUint16(off, true);
    off += 2;
    const encUrl = bytes.slice(off, off + uLen);
    off += uLen;
    const tLen = dv.getUint16(off, true);
    off += 2;
    const encTitle = tLen > 0 ? bytes.slice(off, off + tLen) : null;
    off += tLen;
    pages.push({ urlTag, domainTag, bf, encUrl, encTitle });
  }

  const poolCount = dv.getUint32(off, true);
  off += 4;
  const pool: Uint8Array[] = [];
  for (let i = 0; i < poolCount; i++) {
    const bLen = dv.getUint16(off, true);
    off += 2;
    pool.push(bytes.slice(off, off + bLen));
    off += bLen;
  }

  return { dv, bytes, recordCount, eventsOffset, sources, apps, titles, pages, pool };
}

function readEventRecordId(d: ParsedPstaDicts, evOff: number, flags: number): string {
  if ((flags & 0x80) === 0) {
    return formatUuidBytes(d.bytes.subarray(evOff + 4, evOff + 20));
  }
  const poolIdx = d.dv.getUint32(evOff + 4, true);
  const raw = d.pool[poolIdx];
  return raw ? UTF8_DEC.decode(raw) : "";
}

export function decodePstaV1(bytes: Uint8Array): PstaRawRecord[] {
  const d = parsePstaDictionaries(bytes);
  const out: PstaRawRecord[] = [];

  for (let i = 0; i < d.recordCount; i++) {
    const off = d.eventsOffset + i * PSTA_EVENT_STRIDE;
    const kindCode = d.bytes[off]!;
    const flags = d.bytes[off + 1]!;
    const srcIdx = d.dv.getUint16(off + 2, true);
    const src = d.sources[srcIdx];
    if (!src) continue;

    const recordId = readEventRecordId(d, off, flags);
    const startAt = Number(d.dv.getBigInt64(off + 20, true));
    const endAt = Number(d.dv.getBigInt64(off + 28, true));
    const primaryIdx = d.dv.getUint32(off + 36, true);
    const secondaryIdx = d.dv.getUint32(off + 40, true);
    const tertiaryIdx = d.dv.getUint32(off + 44, true);

    const quality = flags & 0x03;
    const isContinued = (flags >>> 2) & 0x01;
    const originKind = (flags >>> 3) & 0x03;

    if (kindCode === PSTA_KIND_APP_SESSION) {
      const app = d.apps[primaryIdx];
      if (!app) continue;
      const title = secondaryIdx !== PSTA_NONE_U32 ? d.titles[secondaryIdx] : undefined;
      out.push({
        kind: "app_session",
        source_id: src.sourceId,
        os: src.os,
        source_browser_tag: src.btag,
        record_id: recordId,
        start_at: startAt,
        end_at: endAt,
        quality,
        is_continued: isContinued,
        origin_kind: 0,
        origin_visit_id: null,
        app_tag: app.appTag,
        app_browser_tag: app.btag,
        enc_app_meta: app.encMeta,
        name_priority: app.priority,
        title_tag: title?.titleTag ?? null,
        enc_window_title: title?.encTitle ?? null,
        title_bf: title?.bf ?? null,
        url_tag: null,
        domain_tag: null,
        enc_url: null,
        page_enc_title: null,
        override_enc_title: null,
        page_bf: null,
        text_a: null,
        text_b: null,
      });
    } else if (kindCode === PSTA_KIND_WEB_SESSION || kindCode === PSTA_KIND_WEB_VISIT) {
      const page = d.pages[primaryIdx];
      if (!page) continue;
      const overrideTitle =
        secondaryIdx !== PSTA_NONE_U32 ? (d.pool[secondaryIdx] ?? null) : null;
      const visitId =
        kindCode === PSTA_KIND_WEB_VISIT && tertiaryIdx !== PSTA_NONE_U32 && d.pool[tertiaryIdx]
          ? UTF8_DEC.decode(d.pool[tertiaryIdx]!)
          : null;
      out.push({
        kind: kindCode === PSTA_KIND_WEB_SESSION ? "web_session" : "web_visit",
        source_id: src.sourceId,
        os: src.os,
        source_browser_tag: src.btag,
        record_id: recordId,
        start_at: startAt,
        end_at: endAt,
        quality,
        is_continued: isContinued,
        origin_kind: originKind,
        origin_visit_id: visitId,
        app_tag: null,
        app_browser_tag: null,
        enc_app_meta: null,
        name_priority: 0,
        title_tag: null,
        enc_window_title: null,
        title_bf: null,
        url_tag: page.urlTag,
        domain_tag: page.domainTag,
        enc_url: page.encUrl,
        page_enc_title: page.encTitle,
        override_enc_title: overrideTitle,
        page_bf: page.bf,
        text_a: null,
        text_b: null,
      });
    } else if (kindCode === PSTA_KIND_DEVICE_STATE || kindCode === PSTA_KIND_COLLECTION_GAP) {
      const aBytes = primaryIdx !== PSTA_NONE_U32 ? d.pool[primaryIdx] : undefined;
      const bBytes = secondaryIdx !== PSTA_NONE_U32 ? d.pool[secondaryIdx] : undefined;
      out.push({
        kind: kindCode === PSTA_KIND_DEVICE_STATE ? "device_state" : "collection_gap",
        source_id: src.sourceId,
        os: src.os,
        source_browser_tag: src.btag,
        record_id: recordId,
        start_at: startAt,
        end_at: endAt,
        quality,
        is_continued: isContinued,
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
        text_a: aBytes ? UTF8_DEC.decode(aBytes) : null,
        text_b: bBytes ? UTF8_DEC.decode(bBytes) : null,
      });
    }
  }
  return out;
}

/**
 * Ultra-fast binary Bloom search over a single `PSTA v1` buffer (< 0.2 ms CPU, zero JSON/gunzip).
 */
export function searchPstaV1(
  bytes: Uint8Array,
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
    webLimit: number;
    appRawCap: number;
  },
): {
  webHits: PstaVisitSearchHit[];
  appHits: PstaAppTitleSearchHit[];
} {
  const d = parsePstaDictionaries(bytes);
  const hasBf = opts.queryBf.some((w) => w !== 0);
  const domBlob = opts.domainTagHexFilter ? hexToBytes(opts.domainTagHexFilter, 16) : null;

  const matchingPages = new Map<
    number,
    { urlTagHex: string; domainTagHex: string; encUrlB64: string; encTitleB64: string | null }
  >();
  if (opts.includeWeb) {
    for (let idx = 0; idx < d.pages.length; idx++) {
      const p = d.pages[idx]!;
      if (domBlob && !bytesEqual(p.domainTag, domBlob)) continue;
      if (hasBf && !bloom256Contains(p.bf, opts.queryBf)) continue;
      matchingPages.set(idx, {
        urlTagHex: bytesToHex(p.urlTag),
        domainTagHex: bytesToHex(p.domainTag),
        encUrlB64: bytesToBase64Url(p.encUrl),
        encTitleB64: p.encTitle ? bytesToBase64Url(p.encTitle) : null,
      });
    }
  }

  const matchingTitles = new Map<
    number,
    { titleTagHex: string; encTitleB64: string; appTagHex: string; encAppMetaB64: string | null }
  >();
  if (opts.includeApp && opts.originKindFilter !== 1) {
    for (let idx = 0; idx < d.titles.length; idx++) {
      const t = d.titles[idx]!;
      if (hasBf && !bloom256Contains(t.bf, opts.queryBf)) continue;
      const app = d.apps[t.appIdx];
      if (!app) continue;
      matchingTitles.set(idx, {
        titleTagHex: bytesToHex(t.titleTag),
        encTitleB64: bytesToBase64Url(t.encTitle),
        appTagHex: bytesToHex(app.appTag),
        encAppMetaB64: app.encMeta ? bytesToBase64Url(app.encMeta) : null,
      });
    }
  }

  const webHits: PstaVisitSearchHit[] = [];
  const appHits: PstaAppTitleSearchHit[] = [];
  const needWeb = opts.includeWeb && matchingPages.size > 0 && opts.webLimit > 0;
  const needApp = opts.includeApp && (opts.includeAndroid || matchingTitles.size > 0) && opts.appRawCap > 0;

  // Walk fixed-stride 48-byte array backwards (newest -> oldest) in O(1) stride jumps
  for (let i = d.recordCount - 1; i >= 0; i--) {
    const webDone = !needWeb || webHits.length >= opts.webLimit;
    const appDone = !needApp || appHits.length >= opts.appRawCap;
    if (webDone && appDone) break;

    const off = d.eventsOffset + i * PSTA_EVENT_STRIDE;
    const kindCode = d.bytes[off]!;

    if (kindCode === PSTA_KIND_WEB_VISIT && !webDone) {
      const pageIdx = d.dv.getUint32(off + 36, true);
      const page = matchingPages.get(pageIdx);
      if (!page) continue;

      const vt = Number(d.dv.getBigInt64(off + 20, true));
      if (vt < opts.fromMs || vt >= opts.toMs) continue;

      const flags = d.bytes[off + 1]!;
      const visitIdx = d.dv.getUint32(off + 44, true);
      const visitId = d.pool[visitIdx] ? UTF8_DEC.decode(d.pool[visitIdx]) : undefined;
      const originKind = visitId === "android_share" ? 1 : (flags >>> 3) & 0x03;
      if (opts.originKindFilter !== null && originKind !== opts.originKindFilter) continue;

      const src = d.sources[d.dv.getUint16(off + 2, true)];
      if (!src) continue;
      const secondaryIdx = d.dv.getUint32(off + 40, true);
      const overrideTitle =
        secondaryIdx !== PSTA_NONE_U32 && d.pool[secondaryIdx]
          ? bytesToBase64Url(d.pool[secondaryIdx]!)
          : null;

      webHits.push({
        record_id: readEventRecordId(d, off, flags),
        source_id: src.sourceId,
        url_tag: page.urlTagHex,
        domain_tag: page.domainTagHex,
        enc_url: page.encUrlB64,
        enc_title: overrideTitle ?? page.encTitleB64,
        visited_at: vt,
        origin_kind: originKind,
        origin_visit_id: visitId,
      });
    } else if (kindCode === PSTA_KIND_APP_SESSION && !appDone) {
      const sAt = Math.max(opts.fromMs, Number(d.dv.getBigInt64(off + 20, true)));
      const eAt = Math.min(opts.toMs, Number(d.dv.getBigInt64(off + 28, true)));
      if (sAt >= eAt) continue;

      const flags = d.bytes[off + 1]!;
      const src = d.sources[d.dv.getUint16(off + 2, true)];
      if (!src) continue;

      const android = src.os === "android";
      if (android && !opts.includeAndroid) continue;
      if (opts.originKindFilter !== null && opts.originKindFilter !== Number(android)) continue;
      const title = matchingTitles.get(d.dv.getUint32(off + 40, true));
      const app = d.apps[d.dv.getUint32(off + 36, true)];
      if (!app || (!title && (!android || !app.encMeta))) continue;
      const appTag = title?.appTagHex ?? bytesToHex(app.appTag);
      if (android && opts.androidTags.length && !opts.androidTags.includes(appTag)) continue;
      appHits.push({
        record_id: readEventRecordId(d, off, flags),
        source_id: src.sourceId,
        os: src.os,
        app_tag: appTag,
        enc_app_meta: title?.encAppMetaB64 ?? (app.encMeta ? bytesToBase64Url(app.encMeta) : null),
        title_tag: title?.titleTagHex ?? null,
        enc_window_title: title?.encTitleB64 ?? null,
        start_at: sAt,
        end_at: eAt,
        active_ms: eAt - sAt,
      });
    }
  }

  return { webHits, appHits };
}
