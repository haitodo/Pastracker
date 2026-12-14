import { describe, expect, it } from "vitest";
import vectors from "../../../contracts/privacy-rules-test-vectors.json" with { type: "json" };
import {
  E2eeKeyring,
  MIN_BF256_BITS,
  PARTITION_BF_BYTES,
  PrivacyEngine,
  base64UrlToBytes,
  bf256Matches,
  paddedBucketSize,
  popcountBf256,
} from "../src/index";

describe("PrivacyEngine v2 shared contract vectors", () => {
  const engine = new PrivacyEngine();

  for (const c of vectors.web_cases) {
    it(`web: ${c.name}`, () => {
      const res = engine.sanitizeWeb(c.url, c.title);
      expect(res.dropped).toBe(c.expected_dropped);
      expect(res.url).toBe(c.expected_url);
      expect(res.domain).toBe(c.expected_domain);
      expect(res.title).toBe(c.expected_title);
    });
  }

  for (const c of vectors.app_cases) {
    it(`app: ${c.name}`, () => {
      const res = engine.sanitizeApp(c.os, c.app_key, c.window_title, c.is_browser);
      expect(res.dropped).toBe(c.expected_dropped);
      expect(res.window_title).toBe(c.expected_title);
    });
  }
});

describe("E2eeKeyring AES-256-GCM-SIV + Two-Tier Keyed Bloom Filter", () => {
  it("keeps invalid or missing Windows names out of the encrypted label", () => {
    const key = "windows:exe:<pf86>/microsoft/edge/application/msedge.exe";
    const ring = E2eeKeyring.fromSecret(
      "pst_e2ee_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );
    for (const name of [null, "  ", key, "C:/browser/msedge.exe", "windows:aumid:X!App", "msedge", "Microsoft Edge"]) {
      const rec = ring.encryptAppSessionRecord({
        os: "windows", app_key: key, app_name: name, record_id: "s", start_at: 1000, end_at: 2000,
      });
      const meta = ring.decryptJsonB64<{ name: string; app_key: string }>(
        `v1:app_ingest:${rec.app_tag}`, rec.enc_app_meta!,
      );
      expect(meta.app_key).toBe(key);
      expect(meta.name).toBe(name === "Microsoft Edge" ? name : "");
      expect(rec.name_priority).toBe(name === "Microsoft Edge" ? 1 : 0);
    }
  });

  it("encrypts with zero stored nonce overhead, enforces context AAD binding, and matches Japanese & ASCII substrings", () => {
    const ring = E2eeKeyring.fromSecret(
      "pst_e2ee_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );
    expect(ring.keyIdHex).toMatch(/^[0-9a-f]{16}$/);

    const plain = "山田太郎さんの面談記録 - 社内コンフィデンシャル";
    const ct = ring.encryptStrB64("v1:page_title:abc", plain);
    expect(base64UrlToBytes(ct).length).toBe(
      paddedBucketSize(new TextEncoder().encode(plain).length) + 16,
    );
    // Different-length strings in the same bucket share identical ciphertext byte length
    const shortA = ring.encryptStrB64("v1:page_title:a", "山");
    const shortB = ring.encryptStrB64("v1:page_title:b", "山田太郎_2026メモ");
    expect(base64UrlToBytes(shortA).length).toBe(base64UrlToBytes(shortB).length);
    expect(base64UrlToBytes(shortA).length).toBe(32 + 16);
    expect(ring.decryptStrB64("v1:page_title:empty", ring.encryptStrB64("v1:page_title:empty", ""))).toBe("");
    expect(ring.encryptStrB64("v1:page_title:abc", plain)).toBe(ct);
    expect(ring.encryptStrB64("v1:page_title:def", plain)).not.toBe(ct);
    expect(ring.decryptStrB64("v1:page_title:abc", ct)).toBe(plain);
    expect(() => ring.decryptStrB64("v1:page_title:def", ct)).toThrow();

    const url = "https://docs.google.com/document/d/12345/edit?q=%E7%A2%BA%E5%AE%9A%E7%94%B3%E5%91%8A";
    const title = "山田太郎_2026年度Pastracker設計レビュー - Google ドキュメント";
    const urlTag = ring.urlTagHex(url);
    const { bf, pbitsB64 } = ring.computeIndexBloom([url, title], urlTag);
    expect(popcountBf256(bf)).toBeGreaterThanOrEqual(MIN_BF256_BITS);

    const pbitsRaw = base64UrlToBytes(pbitsB64);
    const partBf = new Uint8Array(PARTITION_BF_BYTES);
    for (let i = 0; i + 1 < pbitsRaw.length; i += 2) {
      const bit = pbitsRaw[i]! | (pbitsRaw[i + 1]! << 8);
      partBf[bit >> 3]! |= 1 << (bit & 7);
    }

    for (const q of [
      "山田太郎",
      "田太",
      "山",
      "確定申告",
      "tracker",
      "ドキュメント",
      "docs.google.com",
    ]) {
      const { bf: qBf, pbits: qPbits } = ring.computeQueryBloom(q);
      expect(bf256Matches(bf, qBf)).toBe(true);
      expect(qPbits.every((b) => (partBf[b >> 3]! & (1 << (b & 7))) !== 0)).toBe(true);
    }
  });

  it("matches Rust E2eeKeyring golden vectors bit-for-bit across key derivation, tags, AES-256-GCM-SIV, and Bloom filters", () => {
    const ring = E2eeKeyring.fromSecret(
      "pst_e2ee_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );
    expect(ring.keyIdHex).toBe("368b4e1190b83a87");
    expect(ring.domainTagHex("GitHub.com.")).toBe("8ca1c47416a933156b08c4079fdeeb91");
    const urlTag = ring.urlTagHex("https://github.com/rust-lang/rust");
    expect(urlTag).toBe("4f175939057320275ec2609b84d4c2b4");
    expect(
      ring.appTagHex("windows", "windows:exe:<pf>/microsoft/edge/application/msedge.exe"),
    ).toBe("dcf9dcc95a217671128729416ff59dac");
    expect(ring.browserTagHex("Edge")).toBe("82e764971929ead9");

    const ct = ring.encryptStrB64("v1:page_title:abc", "山田太郎さんの面談記録 - 社内");
    expect(ct).toBe(
      "JSAQG7cReDaSd58F9_6fBxr9M0hxSlaRL7rGLaLOwQy8CNSA2gD5seaPip-3TkdKN3feR3OVtlqrKrOtdlmdgv7N6pax-_SEF5k2CjTL-aM",
    );
    expect(() =>
      ring.decryptStrB64(
        "v1:page_title:abc",
        "Ee9Zd2CDPZInh747kvU-bdpn5KqlO9bFyWkJfbI9PgNyf67Q1sUeH85SYeEBV7YsfvMk_OS1yM63iQ",
      ),
    ).toThrow();

    const { bf, pbitsB64 } = ring.computeIndexBloom(
      [
        "https://github.com/rust-lang/rust?q=%E7%A2%BA%E5%AE%9A",
        "github.com",
        "山田太郎サーバー設計",
      ],
      urlTag,
    );
    expect(bf).toEqual([
      2295350085, 10529029, 14516231, 155793794, 1762411286, 2147495441, 48366672, 25965800,
    ]);
    expect(pbitsB64).toBe(
      "cAPFA1sFGAc-B30MEg5gEX0UBhXKFjUbxBxjHbkdIB5WHtwe8R98IGchQCSTJCMl3yXkJ28p-CqLLwUw2TDkMoE0wzTINcA3ATnkOV06kDtbPPU8yz0XPtg-rz-WQOBAzUGHRu9G80gbT6VPc1IxU0lTz1PPVG9XQFzAXJpg52LBZNpkJGZXZzlqS2qia-NrEWyvbNBsE22abYtu2W7dbuBzInQzd3Z4sHjIeH96TnzGfaR-",
    );
  });
});
