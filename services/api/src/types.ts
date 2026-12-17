export interface Env {
  DB: D1Database;
  ARCHIVE_BUCKET?: R2Bucket;
  TOKEN_PEPPER: string;
  CF_ACCESS_AUD?: string;
  CF_ACCESS_SERVICE_CLIENT_ID?: string;
  ALERT_WEBHOOK_URL?: string;
  BACKFILL_PACE_MS?: string;
  HOT_RETENTION_DAYS?: string;
  /** Hard R2 byte cap to guarantee $0.00 pay-as-you-go charges (default 9.0 GB = 9,000,000,000). */
  R2_FREE_HARD_CAP_BYTES?: string;
  /** Hard monthly R2 Put cap (default 900,000 = 90% of 1M Class A Free Tier). */
  R2_FREE_MONTHLY_PUT_CAP?: string;
  /** Optional read-only account analytics credentials, held only by the Worker. */
  CF_ACCOUNT_ID?: string;
  CF_ANALYTICS_TOKEN?: string;
  CF_WORKER_SCRIPT_NAME?: string;
  /** First early-archive threshold (default 400 MB). */
  D1_AUTO_SHRINK_BYTES?: string;
}

export type Bloom256 = [number, number, number, number, number, number, number, number];

export interface EncryptedAppIconPayload {
  app_tag: string;
  enc_icon_meta: string;
  icon_updated_at: number;
}

export interface EncryptedIngestRecordPayload {
  record_id: string;
  kind: "app_session" | "web_session" | "web_visit" | "device_state" | "collection_gap";
  // app_session
  app_tag?: string;
  browser_tag?: string | null;
  enc_app_meta?: string | null;
  name_priority?: number;
  title_tag?: string | null;
  enc_window_title?: string | null;
  title_bf?: number[] | null;
  title_pbits_b64?: string | null;
  // web_session / web_visit
  url_tag?: string;
  domain_tag?: string;
  enc_url?: string;
  enc_title?: string | null;
  bf?: number[] | null;
  pbits_b64?: string | null;
  // timestamps & intervals
  start_at?: number;
  end_at?: number;
  visited_at?: number;
  origin_kind?: number;
  origin_visit_id?: string | null;
  // device_state / collection_gap
  state_kind?: string;
  state?: string;
  stream_kind?: string;
  reason?: string;
  quality?: number;
  is_continued?: number;
}

export interface ArchivedEnvelope {
  source_id: string;
  os: string;
  browser_tag: string | null;
  record: EncryptedIngestRecordPayload;
}

export const DAY_MS = 86_400_000;
export const MAX_INTERVAL_MS = 86_400_000;
export const MAX_FUTURE_SKEW_MS = 300_000;
export const PARTITION_BF_BYTES = 4096; // 32,768 bits (4 KB)
export const PARTITION_BF_MASK = 0x7fff;
export const MIN_PARTITION_BF_BITS = 6554; // 20% minimum density applied once per archive segment
export const LAZY_DICT_TOUCH_DAYS = 7;
export const MAX_ENC_ICON_META_BYTES = 24 * 1024;

const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder();
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function epochDayUtc(ms: number): number {
  return Math.floor(ms / DAY_MS);
}

export function formatDayUtc(ms: number): string {
  const dt = new Date(ms);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function formatYmUtc(ms: number): string {
  return formatDayUtc(ms).slice(0, 7);
}

export function dayBoundsUtc(dayIso: string): { startMs: number; endMs: number } {
  const [yStr, mStr, dStr] = dayIso.split("-");
  const startMs = Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr), 0, 0, 0, 0);
  return { startMs, endMs: startMs + DAY_MS };
}

/**
 * Lossless compact binary encoding for UUIDs & arbitrary string IDs in D1 `BLOB` columns:
 * - Canonical lowercase 36-char UUID -> exact 16-byte binary BLOB (`byteLength === 16`).
 * - Any non-UUID string (e.g. custom IDs in tests) -> `>= 17` bytes `[0x7f, lenHi, lenLo, ...utf8, 0-pad]`.
 */
export function encodeIdBlob(id: string): Uint8Array {
  if (id.length === 36 && CANONICAL_UUID_RE.test(id)) {
    const out = new Uint8Array(16);
    let p = 0;
    for (let i = 0; i < 16; i++) {
      if (id.charCodeAt(p) === 45) p++;
      const hi = hexNibble(id.charCodeAt(p));
      const lo = hexNibble(id.charCodeAt(p + 1));
      out[i] = (hi << 4) | lo;
      p += 2;
    }
    return out;
  }
  const raw = UTF8_ENC.encode(id);
  const totalLen = Math.max(17, 3 + raw.byteLength);
  const out = new Uint8Array(totalLen);
  out[0] = 0x7f;
  out[1] = (raw.byteLength >>> 8) & 0xff;
  out[2] = raw.byteLength & 0xff;
  out.set(raw, 3);
  return out;
}

export function decodeIdBlob(val: unknown): string {
  if (typeof val === "string") return val;
  const bytes = blobToBytes(val);
  if (!bytes || bytes.byteLength === 0) return "";
  if (bytes.byteLength === 16) {
    return formatUuidBytes(bytes);
  }
  if (bytes[0] === 0x7f && bytes.byteLength >= 3) {
    const len = ((bytes[1]! << 8) | bytes[2]!) >>> 0;
    return UTF8_DEC.decode(bytes.subarray(3, 3 + len));
  }
  return UTF8_DEC.decode(bytes);
}

export function tryEncodeCanonicalUuid16(id: string): Uint8Array | null {
  if (id.length !== 36 || !CANONICAL_UUID_RE.test(id)) return null;
  return encodeIdBlob(id);
}

export function formatUuidBytes(b: Uint8Array): string {
  const h = bytesToHex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function hexNibble(code: number): number {
  return code <= 57 ? code - 48 : (code | 32) - 87;
}

export async function sha256Bytes(input: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof input === "string" ? UTF8_ENC.encode(input) : input;
  const buf = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? (bytes.buffer as ArrayBuffer)
    : bytes.slice().buffer;
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return new Uint8Array(hash);
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  return bytesToHex(await sha256Bytes(input));
}

export async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    UTF8_ENC.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, UTF8_ENC.encode(payload));
  return bytesToHex(new Uint8Array(sig));
}

export async function allocateMetaSequenceBlock(db: D1Database, count = 1): Promise<number> {
  const row = await db
    .prepare(
      `UPDATE sync_sequences SET seq_val = seq_val + ?1
       WHERE seq_key = 'meta_seq' RETURNING seq_val`,
    )
    .bind(count)
    .first<{ seq_val: number }>();
  if (!row) throw new Error("Missing metadata sequence");
  return row.seq_val - count + 1;
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

// Use the native codecs on recent workerd builds. Retain the fallback for
// older runtimes and for D1 adapters that hand back a Buffer subclass.
type Codec = Uint8Array & {
  toHex?(): string;
  toBase64?(opts: {alphabet: "base64url"; omitPadding: boolean}): string;
};
const codecs = Uint8Array as typeof Uint8Array & {
  fromHex?(text: string): Uint8Array;
  fromBase64?(text: string, opts: {alphabet: "base64url"}): Uint8Array;
};
const hexPairs = Array.from({length:256}, (_, i) => i.toString(16).padStart(2, "0"));

export function bytesToHex(bytes: Uint8Array): string {
  if ((bytes as Codec).toHex) return (bytes as Codec).toHex!();
  let out = "";
  for (const b of bytes) {
    out += hexPairs[b];
  }
  return out;
}

export function hexToBytes(hex: string, expectedBytes?: number): Uint8Array | null {
  const clean = hex.trim().toLowerCase();
  if (clean.length === 0 || clean.length % 2 !== 0) return null;
  if (expectedBytes !== undefined && clean.length !== expectedBytes * 2) return null;
  if (!/^[0-9a-f]+$/.test(clean)) return null;
  if (codecs.fromHex) return codecs.fromHex(clean);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = (hexNibble(clean.charCodeAt(i*2)) << 4) | hexNibble(clean.charCodeAt(i*2+1));
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  if ((bytes as Codec).toBase64) return (bytes as Codec).toBase64!({alphabet:"base64url", omitPadding:true});
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(b64: string): Uint8Array | null {
  const trimmed = b64.trim();
  if (!trimmed) return null;
  if (!/^[A-Za-z0-9\-_]+={0,2}$/.test(trimmed)) return null;
  if (codecs.fromBase64) {
    try { return codecs.fromBase64(trimmed, {alphabet:"base64url"}); }
    catch { return null; }
  }
  const std = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (std.length % 4)) % 4;
  try {
    const bin = atob(std + "=".repeat(padLen));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function blobToBytes(val: unknown): Uint8Array | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (ArrayBuffer.isView(val)) {
    return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  }
  if (Array.isArray(val)) return new Uint8Array(val);
  return null;
}

export function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function normalizeBloom256(input: unknown): Bloom256 {
  const out: Bloom256 = [0, 0, 0, 0, 0, 0, 0, 0];
  if (!Array.isArray(input)) return out;
  for (let i = 0; i < 8 && i < input.length; i++) {
    const n = Number(input[i]);
    if (Number.isFinite(n)) {
      out[i] = n >>> 0;
    }
  }
  return out;
}

export function orBloom256(a: Bloom256, b: Bloom256): Bloom256 {
  return [
    (a[0] | b[0]) >>> 0,
    (a[1] | b[1]) >>> 0,
    (a[2] | b[2]) >>> 0,
    (a[3] | b[3]) >>> 0,
    (a[4] | b[4]) >>> 0,
    (a[5] | b[5]) >>> 0,
    (a[6] | b[6]) >>> 0,
    (a[7] | b[7]) >>> 0,
  ];
}

export function bloom256Contains(haystack: readonly number[], needle: readonly number[]): boolean {
  for (let i = 0; i < 8; i++) {
    const q = (needle[i] ?? 0) >>> 0;
    if (q !== 0 && (((haystack[i] ?? 0) & q) >>> 0) !== q) {
      return false;
    }
  }
  return true;
}

export function mergePbitsBlobs(a: Uint8Array | null, b: Uint8Array | null): Uint8Array | null {
  if (!a || a.length < 2) return b && b.length >= 2 ? b : null;
  if (!b || b.length < 2) return a;
  if (a === b || bytesEqual(a, b)) return a;
  const set = new Set<number>();
  for (let i = 0; i + 1 < a.length; i += 2) {
    set.add((a[i]! | (a[i + 1]! << 8)) & PARTITION_BF_MASK);
  }
  for (let i = 0; i + 1 < b.length; i += 2) {
    set.add((b[i]! | (b[i + 1]! << 8)) & PARTITION_BF_MASK);
  }
  const sorted = Array.from(set)
    .sort((x, y) => x - y)
    .slice(0, 4096);
  const out = new Uint8Array(sorted.length * 2);
  for (let i = 0; i < sorted.length; i++) {
    const v = sorted[i]!;
    out[i * 2] = v & 0xff;
    out[i * 2 + 1] = (v >> 8) & 0x7f;
  }
  return out;
}

export function addPbitsToPartitionBf(partitionBf: Uint8Array, pbitsBytes: Uint8Array): void {
  const mask = (partitionBf.byteLength << 3) - 1;
  for (let i = 0; i + 1 < pbitsBytes.length; i += 2) {
    const bit = (pbitsBytes[i]! | (pbitsBytes[i + 1]! << 8)) & mask;
    partitionBf[bit >> 3]! |= 1 << (bit & 7);
  }
}

export function popcountBytes(bytes: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    let v = bytes[i]!;
    v = v - ((v >>> 1) & 0x55);
    v = (v & 0x33) + ((v >>> 2) & 0x33);
    count += ((v + (v >>> 4)) & 0x0f);
  }
  return count;
}

/**
 * Pad a 4 KB (32,768-bit) partition Bloom Filter once per archive segment
 * (instead of padding 48 bits on every single URL row, which saturated 2 KB filters to 100%).
 */
export function padPartitionBfOnce(
  partitionBf: Uint8Array,
  minBits = MIN_PARTITION_BF_BITS,
): void {
  const mask = (partitionBf.byteLength << 3) - 1;
  let setBits = popcountBytes(partitionBf);
  if (setBits >= minBits) return;
  // Dummy bits are not used to derive lookup keys. Fill them in one random
  // block instead of hundreds of asynchronous digest calls per segment.
  const noise = new Uint16Array(8192);
  for (let pass = 0; pass < 4 && setBits < minBits; pass++) {
    crypto.getRandomValues(noise);
    for (const value of noise) {
      const bit = value & mask;
      const flag = 1 << (bit & 7);
      if (!(partitionBf[bit >> 3] & flag)) {
        partitionBf[bit >> 3] |= flag;
        if (++setBits >= minBits) return;
      }
    }
  }
  if (setBits < minBits) throw new Error("archive filter padding incomplete");
}

export function partitionBfContainsAll(partitionBf: Uint8Array, queryPbits: readonly number[]): boolean {
  const mask = (partitionBf.byteLength << 3) - 1;
  for (const rawBit of queryPbits) {
    const bit = rawBit & mask;
    if ((partitionBf[bit >> 3]! & (1 << (bit & 7))) === 0) {
      return false;
    }
  }
  return true;
}

export function extractMaxD1SizeAfter(results: readonly D1Result<unknown>[]): number {
  let maxBytes = 0;
  for (const r of results) {
    const sz = Number((r.meta as { size_after?: number } | undefined)?.size_after ?? 0);
    if (Number.isFinite(sz) && sz > maxBytes) {
      maxBytes = sz;
    }
  }
  return maxBytes;
}

export function randomTokenSecret(byteLen = 32): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

export function randomBase64Url(byteLen = 24): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return bytesToBase64Url(buf);
}

export function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}
