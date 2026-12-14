import { gcmsiv } from "@noble/ciphers/aes.js";
import { expand, extract } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";

export const MASTER_KEY_PREFIX = "pst_e2ee_";
export const MIN_BF256_BITS = 40;
export const MIN_PBITS_COUNT = 48;
export const PARTITION_BF_BYTES = 2048; // 16,384 bits

export type Bloom256 = [number, number, number, number, number, number, number, number];

export interface EncryptedIngestRecord {
  record_id: string;
  kind: "app_session" | "web_session" | "web_visit" | "device_state" | "collection_gap";
  app_tag?: string;
  browser_tag?: string;
  enc_app_meta?: string;
  name_priority?: number;
  title_tag?: string;
  enc_window_title?: string;
  title_bf?: Bloom256;
  title_pbits_b64?: string;
  url_tag?: string;
  domain_tag?: string;
  enc_url?: string;
  enc_title?: string;
  bf?: Bloom256;
  pbits_b64?: string;
  start_at?: number;
  end_at?: number;
  visited_at?: number;
  origin_kind?: number;
  origin_visit_id?: string;
  state_kind?: string;
  state?: string;
  stream_kind?: string;
  reason?: string;
  quality?: number;
  is_continued?: number;
}

const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder("utf-8", { fatal: false });
const UTF8_STRICT_DEC = new TextDecoder("utf-8", { fatal: true });

function utf8(s: string): Uint8Array {
  return UTF8_ENC.encode(s);
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
    throw new Error("Invalid hex string");
  }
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

export function base64UrlToBytes(b64: string): Uint8Array {
  const trimmed = b64.trim();
  const std = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (std.length % 4)) % 4;
  const bin = atob(std + "=".repeat(padLen));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function normalizeDomainStr(domain: string): string {
  return domain.trim().replace(/\.+$/, "").toLowerCase();
}

export function paddedBucketSize(rawLen: number): number {
  const minLen = rawLen + 1;
  const step = minLen <= 128 ? 32 : 64;
  return Math.ceil(minLen / step) * step;
}

export function padUtf8Bucket(raw: Uint8Array): Uint8Array {
  const total = paddedBucketSize(raw.length);
  const buf = new Uint8Array(total);
  buf.set(raw, 0);
  buf[raw.length] = 0x80;
  return buf;
}

export function unpadUtf8Bucket(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 32 || bytes.length % 32 !== 0) {
    throw new Error("invalid padded utf8 envelope length");
  }
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) {
    end--;
  }
  if (end === 0 || bytes[end - 1] !== 0x80) {
    throw new Error("invalid padded utf8 envelope delimiter");
  }
  return bytes.subarray(0, end - 1);
}

function popcount32(x: number): number {
  let v = x >>> 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

export function popcountBf256(bf: ArrayLike<number>): number {
  let total = 0;
  for (let i = 0; i < 8; i++) {
    total += popcount32(bf[i] ?? 0);
  }
  return total;
}

export function bf256Matches(rowBf: ArrayLike<number>, queryBf: ArrayLike<number>): boolean {
  for (let i = 0; i < 8; i++) {
    const q = (queryBf[i] ?? 0) >>> 0;
    if ((((rowBf[i] ?? 0) & q) >>> 0) !== q) {
      return false;
    }
  }
  return true;
}

/**
 * Zero-Knowledge E2EE Keyring & Two-Tier Keyed Bloom Filter Engine (TypeScript counterpart to Rust `E2eeKeyring`).
 * Bit-for-bit compatible with `crates/pastracker-core/src/crypto.rs`.
 */
export class E2eeKeyring {
  private readonly kEnc: Uint8Array;
  private readonly kTag: Uint8Array;
  private readonly kNonce: Uint8Array;
  private readonly kBf: Uint8Array;
  private readonly kPad: Uint8Array;
  readonly keyIdHex: string;

  private constructor(
    kEnc: Uint8Array,
    kTag: Uint8Array,
    kNonce: Uint8Array,
    kBf: Uint8Array,
    kPad: Uint8Array,
    keyIdHex: string,
  ) {
    this.kEnc = kEnc;
    this.kTag = kTag;
    this.kNonce = kNonce;
    this.kBf = kBf;
    this.kPad = kPad;
    this.keyIdHex = keyIdHex;
  }

  static generateMasterKey(): string {
    const buf = new Uint8Array(32);
    crypto.getRandomValues(buf);
    return `${MASTER_KEY_PREFIX}${bytesToHex(buf)}`;
  }

  static fromSecret(secret: string): E2eeKeyring {
    const trimmed = secret.trim();
    if (!trimmed) {
      throw new Error("E2EE マスターキーが未設定です。");
    }

    const rawCandidate = trimmed.startsWith(MASTER_KEY_PREFIX)
      ? trimmed.slice(MASTER_KEY_PREFIX.length)
      : trimmed;

    let prk: Uint8Array;
    if (rawCandidate.length === 64 && /^[0-9a-fA-F]{64}$/.test(rawCandidate)) {
      const rawBytes = hexToBytes(rawCandidate);
      prk = extract(sha256, rawBytes, utf8("pastracker-e2ee-v1-raw"));
    } else {
      if (Array.from(trimmed).length < 8) {
        throw new Error(
          "E2EE マスターキーは8文字以上、または pst_e2ee_ 形式で指定してください。",
        );
      }
      prk = extract(sha256, utf8(trimmed), utf8("pastracker-e2ee-v1-passphrase"));
    }

    const kEnc = expand(sha256, prk, utf8("pastracker/v1/aead-gcm-siv"), 32);
    const kTag = expand(sha256, prk, utf8("pastracker/v1/entity-tag"), 32);
    const kNonce = expand(sha256, prk, utf8("pastracker/v1/synthetic-nonce"), 32);
    const kBf = expand(sha256, prk, utf8("pastracker/v1/bloom-token"), 32);
    const kPad = expand(sha256, prk, utf8("pastracker/v1/bloom-pad"), 32);
    const keyId = expand(sha256, prk, utf8("pastracker/v1/key-id"), 8);

    return new E2eeKeyring(kEnc, kTag, kNonce, kBf, kPad, bytesToHex(keyId));
  }

  appTagHex(os: string, appKey: string): string {
    const normOs = os.trim().toLowerCase();
    const normKey = appKey.trim().toLowerCase();
    const mac = hmac(sha256, this.kTag, utf8(`app:${normOs}:${normKey}`));
    return bytesToHex(mac.subarray(0, 16));
  }

  domainTagHex(domain: string): string {
    const normDom = normalizeDomainStr(domain);
    const mac = hmac(sha256, this.kTag, utf8(`domain:${normDom}`));
    return bytesToHex(mac.subarray(0, 16));
  }

  urlTagHex(url: string): string {
    const mac = hmac(sha256, this.kTag, utf8(`url:${url}`));
    return bytesToHex(mac.subarray(0, 16));
  }

  titleTagHex(appTagHex: string, windowTitle: string): string {
    const mac = hmac(sha256, this.kTag, utf8(`app_title:${appTagHex}:${windowTitle}`));
    return bytesToHex(mac.subarray(0, 16));
  }

  browserTagHex(browserFamily: string): string {
    const normBf = browserFamily.trim().toLowerCase();
    const mac = hmac(sha256, this.kTag, utf8(`browser:${normBf}`));
    return bytesToHex(mac.subarray(0, 8));
  }

  encryptScoped(context: string, plaintext: Uint8Array): Uint8Array {
    const ctxBytes = utf8(context);
    const nonce = hmac(sha256, this.kNonce, ctxBytes).subarray(0, 12);
    return gcmsiv(this.kEnc, nonce, ctxBytes).encrypt(plaintext);
  }

  decryptScoped(context: string, ciphertext: Uint8Array): Uint8Array {
    if (ciphertext.length < 16) {
      throw new Error("ciphertext shorter than 16-byte authentication tag");
    }
    const ctxBytes = utf8(context);
    const nonce = hmac(sha256, this.kNonce, ctxBytes).subarray(0, 12);
    return gcmsiv(this.kEnc, nonce, ctxBytes).decrypt(ciphertext);
  }

  encryptStrB64(context: string, text: string): string {
    return bytesToBase64Url(this.encryptScoped(context, padUtf8Bucket(utf8(text))));
  }

  decryptStrB64(context: string, ciphertextB64: string): string {
    const plain = this.decryptScoped(context, base64UrlToBytes(ciphertextB64));
    return UTF8_STRICT_DEC.decode(unpadUtf8Bucket(plain));
  }

  encryptJsonB64(context: string, value: unknown): string {
    return this.encryptStrB64(context, JSON.stringify(value));
  }

  decryptJsonB64<T = unknown>(context: string, ciphertextB64: string): T {
    return JSON.parse(this.decryptStrB64(context, ciphertextB64)) as T;
  }

  computeIndexBloom(texts: readonly string[], padContext: string): { bf: Bloom256; pbitsB64: string } {
    const tokens = extractSearchTokens(texts);
    const bfArr = new Uint32Array(8);
    const pset = new Set<number>();

    for (const tok of tokens) {
      const mac = hmac(sha256, this.kBf, utf8(tok));
      for (const byteIdx of [0, 1, 2]) {
        const bit = mac[byteIdx]!;
        bfArr[bit >> 5]! |= 1 << (bit & 31);
      }
      pset.add((mac[3]! | (mac[4]! << 8)) & 0x3fff);
      pset.add((mac[5]! | (mac[6]! << 8)) & 0x3fff);
      pset.add((mac[7]! | (mac[8]! << 8)) & 0x3fff);
    }

    let ctr = 0;
    while (popcountBf256(bfArr) < MIN_BF256_BITS && ctr < 16) {
      const padMac = hmac(sha256, this.kPad, utf8(`bf256:${padContext}:${ctr}`));
      for (let i = 0; i < padMac.length; i++) {
        const bit = padMac[i]!;
        bfArr[bit >> 5]! |= 1 << (bit & 31);
        if (popcountBf256(bfArr) >= MIN_BF256_BITS) break;
      }
      ctr++;
    }

    let pctr = 0;
    while (pset.size < MIN_PBITS_COUNT && pctr < 16) {
      const padMac = hmac(sha256, this.kPad, utf8(`pbits:${padContext}:${pctr}`));
      for (let i = 0; i + 1 < padMac.length; i += 2) {
        const idx = (padMac[i]! | (padMac[i + 1]! << 8)) & 0x3fff;
        pset.add(idx);
        if (pset.size >= MIN_PBITS_COUNT) break;
      }
      pctr++;
    }

    const sortedPbits = Array.from(pset).sort((a, b) => a - b);
    const rawLe = new Uint8Array(sortedPbits.length * 2);
    for (let i = 0; i < sortedPbits.length; i++) {
      const v = sortedPbits[i]!;
      rawLe[i * 2] = v & 0xff;
      rawLe[i * 2 + 1] = (v >> 8) & 0x3f;
    }

    const bf = Array.from(bfArr) as Bloom256;
    return { bf, pbitsB64: bytesToBase64Url(rawLe) };
  }

  computeQueryBloom(query?: string | null, domain?: string | null): { bf: Bloom256; pbits: number[] } {
    const inputs: string[] = [];
    const q = query?.trim();
    if (q) inputs.push(q);
    const d = domain?.trim();
    if (d) inputs.push(d);
    if (inputs.length === 0) {
      return { bf: [0, 0, 0, 0, 0, 0, 0, 0], pbits: [] };
    }

    const tokens = extractSearchTokens(inputs);
    const bfArr = new Uint32Array(8);
    const pset = new Set<number>();

    for (const tok of tokens) {
      const mac = hmac(sha256, this.kBf, utf8(tok));
      for (const byteIdx of [0, 1, 2]) {
        const bit = mac[byteIdx]!;
        bfArr[bit >> 5]! |= 1 << (bit & 31);
      }
      pset.add((mac[3]! | (mac[4]! << 8)) & 0x3fff);
      pset.add((mac[5]! | (mac[6]! << 8)) & 0x3fff);
      pset.add((mac[7]! | (mac[8]! << 8)) & 0x3fff);
    }

    return {
      bf: Array.from(bfArr) as Bloom256,
      pbits: Array.from(pset).sort((a, b) => a - b),
    };
  }

  encryptWebSessionRecord(rec: {
    record_id: string;
    browser_family?: string | null;
    url: string;
    domain: string;
    title?: string | null;
    start_at: number;
    end_at: number;
    quality?: number;
    is_continued?: number;
  }, includeIndex = true): EncryptedIngestRecord {
    const urlTag = this.urlTagHex(rec.url);
    const domainTag = this.domainTagHex(rec.domain);
    const browserTag = rec.browser_family ? this.browserTagHex(rec.browser_family) : undefined;
    const encUrl = this.encryptStrB64(`v1:page_url:${urlTag}`, rec.url);
    const cleanTitle = rec.title?.trim() || null;
    const encTitle = cleanTitle ? this.encryptStrB64(`v1:page_title:${urlTag}`, cleanTitle) : undefined;

    let bf: Bloom256 | undefined;
    let pbitsB64: string | undefined;
    if (includeIndex) {
      const texts = cleanTitle ? [rec.url, rec.domain, cleanTitle] : [rec.url, rec.domain];
      const idx = this.computeIndexBloom(texts, urlTag);
      bf = idx.bf;
      pbitsB64 = idx.pbitsB64;
    }

    return {
      record_id: rec.record_id,
      kind: "web_session",
      browser_tag: browserTag,
      url_tag: urlTag,
      domain_tag: domainTag,
      enc_url: encUrl,
      enc_title: encTitle,
      bf,
      pbits_b64: pbitsB64,
      start_at: rec.start_at,
      end_at: rec.end_at,
      quality: rec.quality ?? 0,
      is_continued: rec.is_continued ?? 0,
    };
  }

  encryptWebVisitRecord(rec: {
    record_id: string;
    url: string;
    domain: string;
    title?: string | null;
    visited_at: number;
    origin_kind?: number;
    origin_visit_id?: string | null;
  }, includeIndex = true): EncryptedIngestRecord {
    const urlTag = this.urlTagHex(rec.url);
    const domainTag = this.domainTagHex(rec.domain);
    const encUrl = this.encryptStrB64(`v1:page_url:${urlTag}`, rec.url);
    const cleanTitle = rec.title?.trim() || null;
    const encTitle = cleanTitle ? this.encryptStrB64(`v1:page_title:${urlTag}`, cleanTitle) : undefined;

    let bf: Bloom256 | undefined;
    let pbitsB64: string | undefined;
    if (includeIndex) {
      const texts = cleanTitle ? [rec.url, rec.domain, cleanTitle] : [rec.url, rec.domain];
      const idx = this.computeIndexBloom(texts, urlTag);
      bf = idx.bf;
      pbitsB64 = idx.pbitsB64;
    }

    return {
      record_id: rec.record_id,
      kind: "web_visit",
      url_tag: urlTag,
      domain_tag: domainTag,
      enc_url: encUrl,
      enc_title: encTitle,
      bf,
      pbits_b64: pbitsB64,
      visited_at: rec.visited_at,
      origin_kind: rec.origin_kind ?? 0,
      origin_visit_id: rec.origin_visit_id ?? undefined,
    };
  }

  encryptAppSessionRecord(rec: {
    record_id: string;
    os: string;
    app_key: string;
    app_name?: string | null;
    browser_family?: string | null;
    window_title?: string | null;
    start_at: number;
    end_at: number;
    quality?: number;
    is_continued?: number;
  }, includeTitleIndex = true): EncryptedIngestRecord {
    const appTag = this.appTagHex(rec.os, rec.app_key);
    const browserTag = rec.browser_family ? this.browserTagHex(rec.browser_family) : undefined;
    const resolvedName = observedAppName(rec.app_key, rec.app_name);
    const namePriority = resolvedName ? 1 : 0;
    const encAppMeta = this.encryptJsonB64(`v1:app_ingest:${appTag}`, {
      os: rec.os,
      app_key: rec.app_key,
      name: resolvedName,
      ...(rec.browser_family ? { browser_family: rec.browser_family } : {}),
    });

    let titleTag: string | undefined;
    let encWindowTitle: string | undefined;
    let titleBf: Bloom256 | undefined;
    let titlePbitsB64: string | undefined;
    const cleanWt = rec.window_title?.trim() || null;
    if (cleanWt) {
      titleTag = this.titleTagHex(appTag, cleanWt);
      encWindowTitle = this.encryptStrB64(`v1:app_title:${titleTag}`, cleanWt);
      if (includeTitleIndex) {
        const idx = this.computeIndexBloom([resolvedName, cleanWt], titleTag);
        titleBf = idx.bf;
        titlePbitsB64 = idx.pbitsB64;
      }
    }

    return {
      record_id: rec.record_id,
      kind: "app_session",
      app_tag: appTag,
      browser_tag: browserTag,
      enc_app_meta: encAppMeta,
      name_priority: namePriority,
      title_tag: titleTag,
      enc_window_title: encWindowTitle,
      title_bf: titleBf,
      title_pbits_b64: titlePbitsB64,
      start_at: rec.start_at,
      end_at: rec.end_at,
      quality: rec.quality ?? 0,
      is_continued: rec.is_continued ?? 0,
    };
  }
}

// Mirror pastracker_core::app_names::observed_name for the v1 encrypted wire format.
function observedAppName(key: string, value?: string | null): string {
  const name = value?.trim() ?? "";
  const stem = key.startsWith("windows:exe:")
    ? key.slice("windows:exe:".length).split(/[\\/]/).pop()?.replace(/\.exe$/i, "")
    : key.startsWith("windows:aumid:")
      ? key.slice("windows:aumid:".length).split(/[_!]/)[0]?.split(".").pop()
      : key.startsWith("android:") ? key.split(".").pop() : undefined;
  if (!name || name === stem || name.toLowerCase() === key.trim().toLowerCase()
    || /^(?:windows:|android:|browser:|[a-z]:\/|[</]|unknown$|不明なアプリ$)|\\|\.exe$/i.test(name)
    || (key.startsWith("android:") && key.slice(8).toLowerCase() === name.toLowerCase())
    || /\p{Cc}/u.test(name)) return "";
  return name;
}

function percentDecodeLossy(raw: string): string {
  const bytes = utf8(raw);
  const out: number[] = [];
  let i = 0;
  while (i < bytes.length) {
    if (bytes[i] === 0x25 && i + 2 < bytes.length) {
      const h1 = hexVal(bytes[i + 1]!);
      const h2 = hexVal(bytes[i + 2]!);
      if (h1 >= 0 && h2 >= 0) {
        out.push((h1 << 4) | h2);
        i += 3;
        continue;
      }
    }
    out.push(bytes[i]!);
    i++;
  }
  return UTF8_DEC.decode(new Uint8Array(out));
}

function hexVal(b: number): number {
  if (b >= 48 && b <= 57) return b - 48;
  if (b >= 65 && b <= 70) return b - 55;
  if (b >= 97 && b <= 102) return b - 87;
  return -1;
}

function foldChar(ch: string): string {
  const u = ch.codePointAt(0)!;
  if (u >= 0x41 && u <= 0x5a) return String.fromCodePoint(u + 32);
  if (u >= 0xff21 && u <= 0xff3a) return String.fromCodePoint(u - 0xff21 + 0x61);
  if (u >= 0xff41 && u <= 0xff5a) return String.fromCodePoint(u - 0xff41 + 0x61);
  if (u >= 0xff10 && u <= 0xff19) return String.fromCodePoint(u - 0xff10 + 0x30);
  return ch;
}

function isCjkKanji(ch: string): boolean {
  const u = ch.codePointAt(0)!;
  return (
    (u >= 0x4e00 && u <= 0x9fff) ||
    (u >= 0x3400 && u <= 0x4dbf) ||
    (u >= 0xf900 && u <= 0xfaff) ||
    (u >= 0x20000 && u <= 0x2a6df)
  );
}

const NON_ASCII_SEPARATORS = new Set<string>([
  "、",
  "。",
  "・",
  "「",
  "」",
  "『",
  "』",
  "（",
  "）",
  "【",
  "】",
  "［",
  "］",
  "〈",
  "〉",
  "《",
  "》",
  "〜",
  "～",
  "：",
  "；",
  "！",
  "？",
  "　",
  "―",
  "ー",
]);

function isUnicodeWhitespace(ch: string): boolean {
  return /^\s$/u.test(ch);
}

export function extractSearchTokens(texts: readonly string[]): string[] {
  const tokenSet = new Set<string>();

  for (const raw of texts) {
    if (!raw) continue;
    const decoded = percentDecodeLossy(raw)
      .replaceAll("[REDACTED]", " ")
      .replaceAll("[EMAIL]", " ");

    let asciiRun = "";
    let cjkRun: string[] = [];

    const flushAscii = () => {
      if (asciiRun.length >= 3) {
        for (let i = 0; i <= asciiRun.length - 3; i++) {
          tokenSet.add(`a:${asciiRun.slice(i, i + 3)}`);
        }
      }
      asciiRun = "";
    };

    const flushCjk = () => {
      for (const c of cjkRun) {
        if (isCjkKanji(c)) {
          tokenSet.add(`k:${c}`);
        }
      }
      if (cjkRun.length >= 2) {
        for (let i = 0; i < cjkRun.length - 1; i++) {
          tokenSet.add(`c:${cjkRun[i]}${cjkRun[i + 1]}`);
        }
      }
      cjkRun = [];
    };

    for (const rawCh of decoded) {
      const ch = foldChar(rawCh);
      const u = ch.codePointAt(0)!;
      const isAsciiAlnum = (u >= 0x61 && u <= 0x7a) || (u >= 0x30 && u <= 0x39);
      if (isAsciiAlnum) {
        flushCjk();
        asciiRun += ch;
      } else if (
        u > 0x7f &&
        !isUnicodeWhitespace(ch) &&
        (!NON_ASCII_SEPARATORS.has(ch) || ch === "ー")
      ) {
        flushAscii();
        cjkRun.push(ch);
      } else {
        flushAscii();
        flushCjk();
      }
    }
    flushAscii();
    flushCjk();
  }

  return Array.from(tokenSet).sort();
}
