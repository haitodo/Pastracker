import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Resolve Cargo's target directory before changing cwd, including relative overrides.
const { target_directory: target } = JSON.parse(
  execFileSync("cargo", ["metadata", "--locked", "--no-deps", "--format-version", "1"], {
    encoding: "utf8",
  }),
);
const host = "pastracker-nmhost.exe";
const extension = fileURLToPath(new URL("../../browser-extension/dist/", import.meta.url));
const extensionId = readFileSync(join(extension, "extension-id.txt"), "utf8").trim();
if (!/^[a-p]{32}$/.test(extensionId)) throw new Error("Invalid browser extension ID");

// Compile the ID from the paired extension build into the Windows app. Only
// the unpacked public files are shipped, never the signing key.
execFileSync("cargo", [
  "build", "--locked", "--release", "-p", "pastracker-windows-tauri", "-p", "pastracker-nmhost",
], { stdio: "inherit", env: { ...process.env, PASTRACKER_EXTENSION_ID: extensionId } });

// Use the UI package's CLI with the Rust project's working directory.
process.chdir(fileURLToPath(new URL("../src-tauri", import.meta.url)));
process.env.CARGO_TARGET_DIR = target;
const { run } = createRequire(new URL("../ui/package.json", import.meta.url))("@tauri-apps/cli");

// Add the host at packaging time so a clean Cargo build needs no prebuilt files.
const config = {
  bundle: {
    resources: {
      [join(target, "release", host)]: host,
      [join(extension, "unpacked")]: "browser-extension",
    },
  },
};
await run(["bundle", "--config", JSON.stringify(config)]);
