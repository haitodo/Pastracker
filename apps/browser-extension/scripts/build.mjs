/**
 * Pastracker Browser Extension Build Pipeline (pnpm only)
 * Outputs:
 *   1. dist/unpacked/                         -> Developer Mode ("Load unpacked")
 *   2. dist/pastracker-browser-ext-v0.1.0.zip -> Store / Manual Archive Package
 *   3. dist/pastracker-browser-ext-v0.1.0.crx -> Signed CRX3 Package
 *
 * STRICT POLICY: This script NEVER writes to Windows Registry, Group Policy,
 * or any browser User Data / External Extensions directories.
 * Installation is 100% manual by the user per target browser profile.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import * as esbuild from "esbuild";

const ROOT = path.resolve(import.meta.dirname, "..");
const KEY_DIR = path.join(ROOT, ".keys");
const KEY_PATH = path.join(KEY_DIR, "extension.pem");
const DIST_DIR = path.join(ROOT, "dist");
const UNPACKED_DIR = path.join(DIST_DIR, "unpacked");
const VERSION = "0.1.0";
const ZIP_PATH = path.join(DIST_DIR, `pastracker-browser-ext-v${VERSION}.zip`);
const CRX_PATH = path.join(DIST_DIR, `pastracker-browser-ext-v${VERSION}.crx`);

function ensureKeyPair() {
  fs.mkdirSync(KEY_DIR, { recursive: true });
  if (!fs.existsSync(KEY_PATH)) {
    const { privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "der" },
    });
    fs.writeFileSync(KEY_PATH, privateKey, { mode: 0o600 });
  }
  const pem = fs.readFileSync(KEY_PATH, "utf8");
  const privKey = crypto.createPrivateKey(pem);
  const pubDer = crypto.createPublicKey(privKey).export({ type: "spki", format: "der" });
  const digest = crypto.createHash("sha256").update(pubDer).digest();
  // Chrome/Edge Extension ID: first 16 bytes mapped to ASCII 'a'..'p'
  let extId = "";
  for (let i = 0; i < 16; i++) {
    extId += String.fromCharCode(97 + ((digest[i] >> 4) & 0x0f));
    extId += String.fromCharCode(97 + (digest[i] & 0x0f));
  }
  return {
    privKey,
    pubDer,
    pubBase64: pubDer.toString("base64"),
    crxIdBytes: digest.subarray(0, 16),
    extId,
  };
}

async function buildUnpacked() {
  const keyInfo = ensureKeyPair();
  fs.rmSync(UNPACKED_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(UNPACKED_DIR, "icons"), { recursive: true });

  await esbuild.build({
    entryPoints: {
      background: path.join(ROOT, "src/background.ts"),
      popup: path.join(ROOT, "src/popup.ts"),
      options: path.join(ROOT, "src/options.ts"),
      styles: path.join(ROOT, "src/styles.css"),
    },
    outdir: UNPACKED_DIR,
    bundle: true,
    format: "esm",
    target: "es2022",
    minify: true,
    sourcemap: false,
  });

  fs.copyFileSync(path.join(ROOT, "src/popup.html"), path.join(UNPACKED_DIR, "popup.html"));
  fs.copyFileSync(path.join(ROOT, "src/options.html"), path.join(UNPACKED_DIR, "options.html"));
  const icons = {};
  for (const size of [16, 24, 32, 48, 128]) {
    const file = `icons/icon${size}.png`;
    fs.copyFileSync(path.join(ROOT, "src", file), path.join(UNPACKED_DIR, file));
    icons[size] = file;
  }

  // Minimal-privilege MV3 manifest with fixed public "key" so unpacked & packaged share identical Extension ID
  const manifest = {
    manifest_version: 3,
    name: "Pastracker Web コレクター",
    version: VERSION,
    description: "この PC の閲覧履歴を Pastracker に記録します。Windows 版でブラウザ連携を有効にすると自動で接続します。",
    key: keyInfo.pubBase64,
    permissions: ["history", "tabs", "storage", "alarms", "idle", "nativeMessaging"],
    incognito: "not_allowed",
    background: {
      service_worker: "background.js",
      type: "module",
    },
    action: {
      default_title: "Pastracker",
      default_popup: "popup.html",
      default_icon: icons,
    },
    options_page: "options.html",
    icons,
  };
  fs.writeFileSync(path.join(UNPACKED_DIR, "manifest.json"), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(DIST_DIR, "extension-id.txt"), `${keyInfo.extId}\n`);
  console.log(`[unpacked] Built ${UNPACKED_DIR} (Fixed Extension ID: ${keyInfo.extId})`);
  return keyInfo;
}

/** Pure Node deterministic ZIP builder (DEFLATE, zero external CLI deps). */
function buildZipFromDir(srcDir, outZipPath) {
  const files = [];
  function walk(curDir, relPrefix) {
    for (const entry of fs.readdirSync(curDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(curDir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else files.push({ rel, data: fs.readFileSync(full) });
    }
  }
  walk(srcDir, "");

  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.rel, "utf8");
    const deflated = zlib.deflateRawSync(f.data);
    const crc = crc32(f.data);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0, 6);
    localHdr.writeUInt16LE(8, 8); // DEFLATE
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(deflated.length, 18);
    localHdr.writeUInt32LE(f.data.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localParts.push(localHdr, nameBuf, deflated);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(0, 8);
    centralHdr.writeUInt16LE(8, 10);
    centralHdr.writeUInt16LE(0, 12);
    centralHdr.writeUInt16LE(0, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(deflated.length, 20);
    centralHdr.writeUInt32LE(f.data.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);

    centralParts.push(centralHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + deflated.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const zipBuf = Buffer.concat([...localParts, centralBuf, eocd]);
  fs.writeFileSync(outZipPath, zipBuf);
  console.log(`[zip] Built ${outZipPath} (${zipBuf.length} bytes)`);
  return zipBuf;
}

/** Minimal protobuf length-delimited encoder for valid CRX3 binary headers. */
function encodeVarint(n) {
  const bytes = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function pbBytesField(fieldNumber, buf) {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(buf.length);
  return Buffer.concat([tag, len, buf]);
}

function buildCrx3(zipBuf, keyInfo) {
  // SignedData { bytes crx_id = 1; }
  const signedHeaderData = pbBytesField(1, keyInfo.crxIdBytes);
  const prefix = Buffer.from("CRX3 SignedData\0", "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(signedHeaderData.length, 0);

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(prefix);
  signer.update(lenBuf);
  signer.update(signedHeaderData);
  signer.update(zipBuf);
  const signature = signer.sign(keyInfo.privKey);

  // AsymmetricKeyProof { bytes public_key = 1; bytes signature = 2; }
  const proof = Buffer.concat([pbBytesField(1, keyInfo.pubDer), pbBytesField(2, signature)]);
  // CrxFileHeader { repeated AsymmetricKeyProof sha256_with_rsa = 2; bytes signed_header_data = 10000; }
  const crxHeader = Buffer.concat([pbBytesField(2, proof), pbBytesField(10000, signedHeaderData)]);

  const magic = Buffer.from("Cr24", "ascii");
  const ver = Buffer.alloc(4);
  ver.writeUInt32LE(3, 0);
  const hdrLen = Buffer.alloc(4);
  hdrLen.writeUInt32LE(crxHeader.length, 0);

  const crxBuf = Buffer.concat([magic, ver, hdrLen, crxHeader, zipBuf]);
  fs.writeFileSync(CRX_PATH, crxBuf);
  console.log(`[crx3] Built ${CRX_PATH} (${crxBuf.length} bytes, Extension ID: ${keyInfo.extId})`);
  console.log(`[manual-install] Open edge://extensions or chrome://extensions -> Developer Mode -> Load unpacked (${UNPACKED_DIR}) or install package manually. No automatic registration performed.`);
}

const cmd = process.argv[2] ?? "all";
if (cmd === "keygen") {
  const info = ensureKeyPair();
  console.log(`Generated/loaded key at ${KEY_PATH}\nFixed Extension ID: ${info.extId}`);
} else if (cmd === "unpacked") {
  await buildUnpacked();
} else if (cmd === "zip") {
  await buildUnpacked();
  buildZipFromDir(UNPACKED_DIR, ZIP_PATH);
} else if (cmd === "crx") {
  const info = await buildUnpacked();
  const zipBuf = buildZipFromDir(UNPACKED_DIR, ZIP_PATH);
  buildCrx3(zipBuf, info);
} else {
  const info = await buildUnpacked();
  const zipBuf = buildZipFromDir(UNPACKED_DIR, ZIP_PATH);
  buildCrx3(zipBuf, info);
}
