import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const DIST = path.resolve(import.meta.dirname, "../dist");

describe("Browser extension manual-install & dual packaging verification", () => {
  it("bundles the same light and dark theme for both extension pages", () => {
    const unpacked = path.join(DIST, "unpacked");
    const styles = fs.readFileSync(path.join(unpacked, "styles.css"), "utf8");
    expect(styles).toContain("--bg-canvas:");
    expect(styles).toContain("--control-face:");
    expect(styles).toMatch(/data-theme=["']?light/);
    expect(styles).not.toContain("@import");
    for (const page of ["popup", "options"]) {
      const html = fs.readFileSync(path.join(unpacked, page + ".html"), "utf8");
      expect(html).toContain('href="./styles.css"');
    }
  });

  it("produces valid unpacked manifest, zip package, and CRX3 package with fixed key and minimal permissions", () => {
    const manifestPath = path.join(DIST, "unpacked/manifest.json");
    expect(fs.existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    expect(manifest.manifest_version).toBe(3);
    expect(typeof manifest.key).toBe("string");
    expect(manifest.key.length).toBeGreaterThan(100);
    expect(manifest.incognito).toBe("not_allowed");
    expect(manifest.content_scripts).toBeUndefined();
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.permissions).toEqual([
      "history",
      "tabs",
      "storage",
      "alarms",
      "idle",
      "nativeMessaging",
    ]);

    const extIdPath = path.join(DIST, "extension-id.txt");
    expect(fs.existsSync(extIdPath)).toBe(true);
    const extId = fs.readFileSync(extIdPath, "utf8").trim();
    expect(extId).toMatch(/^[a-p]{32}$/);
    const digest = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex");
    expect(extId).toBe(digest.slice(0, 32).replace(/./g, (n) => "abcdefghijklmnop"[parseInt(n, 16)]));

    const zipPath = path.join(DIST, "pastracker-browser-ext-v0.1.0.zip");
    expect(fs.existsSync(zipPath)).toBe(true);
    const zipBytes = fs.readFileSync(zipPath);
    // ZIP magic "PK\x03\x04"
    expect(zipBytes.subarray(0, 4).toString("hex")).toBe("504b0304");

    const crxPath = path.join(DIST, "pastracker-browser-ext-v0.1.0.crx");
    expect(fs.existsSync(crxPath)).toBe(true);
    const crxBytes = fs.readFileSync(crxPath);
    // CRX3 magic "Cr24" + version 3 LE
    expect(crxBytes.subarray(0, 4).toString("ascii")).toBe("Cr24");
    expect(crxBytes.readUInt32LE(4)).toBe(3);
  });
});
