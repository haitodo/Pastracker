export interface Env {
  DB: D1Database;
  ARCHIVE_BUCKET?: R2Bucket;
  TOKEN_PEPPER: string;
  CF_ACCESS_AUD?: string;
  CF_ACCESS_SERVICE_CLIENT_ID?: string;
  ALERT_WEBHOOK_URL?: string;
  BACKFILL_PACE_MS?: string;
  HOT_RETENTION_DAYS?: string;
}

export type Bloom256 = [number, number, number, number, number, number, number, number];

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

export const MAX_INTERVAL_MS = 86_400_000;
export const MAX_FUTURE_SKEW_MS = 300_000;
export const PARTITION_BF_BYTES = 2048; // 16,384 bits (2 KB)

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(hash));
}

export async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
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

export async function gzipCompressUtf8(text: string): Promise<Uint8Array> {
  const raw = new TextEncoder().encode(text);
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  void writer.write(raw);
  void writer.close();
  const buf = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(buf);
}

export async function gzipDecompressToUtf8(compressed: ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = compressed instanceof Uint8Array ? compressed : new Uint8Array(compressed);
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  void writer.write(bytes);
  void writer.close();
  const buf = await new Response(ds.readable).arrayBuffer();
  return new TextDecoder().decode(buf);
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string, expectedBytes?: number): Uint8Array | null {
  const clean = hex.trim().toLowerCase();
  if (clean.length === 0 || clean.length % 2 !== 0) return null;
  if (expectedBytes !== undefined && clean.length !== expectedBytes * 2) return null;
  if (!/^[0-9a-f]+$/.test(clean)) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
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
  const set = new Set<number>();
  for (let i = 0; i + 1 < a.length; i += 2) {
    set.add((a[i]! | (a[i + 1]! << 8)) & 0x3fff);
  }
  for (let i = 0; i + 1 < b.length; i += 2) {
    set.add((b[i]! | (b[i + 1]! << 8)) & 0x3fff);
  }
  const sorted = Array.from(set)
    .sort((x, y) => x - y)
    .slice(0, 256);
  const out = new Uint8Array(sorted.length * 2);
  for (let i = 0; i < sorted.length; i++) {
    const v = sorted[i]!;
    out[i * 2] = v & 0xff;
    out[i * 2 + 1] = (v >> 8) & 0x3f;
  }
  return out;
}

export function addPbitsToPartitionBf(partitionBf: Uint8Array, pbitsBytes: Uint8Array): void {
  for (let i = 0; i + 1 < pbitsBytes.length; i += 2) {
    const bit = (pbitsBytes[i]! | (pbitsBytes[i + 1]! << 8)) & 0x3fff;
    partitionBf[bit >> 3]! |= 1 << (bit & 7);
  }
}

export function partitionBfContainsAll(partitionBf: Uint8Array, queryPbits: readonly number[]): boolean {
  for (const rawBit of queryPbits) {
    const bit = rawBit & 0x3fff;
    if ((partitionBf[bit >> 3]! & (1 << (bit & 7))) === 0) {
      return false;
    }
  }
  return true;
}

export function randomTokenSecret(byteLen = 32): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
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
