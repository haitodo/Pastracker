// pnpm --filter @pastracker/api cpu:watch [seconds]
// Wrangler emits sensitive request data. Keep only the known route name,
// event time, outcome and CPU counter. Never forward URLs or raw log lines.
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const seconds = Number(process.argv[2] ?? 300);
if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw Error("Use 1–3600 seconds");
const worker = spawn(process.execPath, [createRequire(import.meta.url).resolve("wrangler"),
  "tail", "--format", "json"], {
  stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
  env: {...process.env, WRANGLER_SEND_METRICS:"false"},
});
const routes = new Set(["/health","/v1/ingest","/v2/ingest","/v1/ingest/check","/v1/sync/pull",
  "/v1/sync/push-meta","/v1/admin/archive/status","/v1/admin/archive/run","/v1/history/search"]);
const timer = setTimeout(() => worker.kill(), seconds * 1000);
process.on("SIGINT", () => worker.kill());
worker.once("exit", code => {
  clearTimeout(timer);
  if (code && !worker.killed) {
    console.error("Wrangler tail failed. Verify the Worker name and tail permission.");
    process.exitCode = 1;
  }
});
let buffer = "";
for await (const line of createInterface({input: worker.stdout})) {
  if (line.startsWith("{")) buffer = "";
  if (!buffer && !line.startsWith("{")) continue;
  buffer += line + "\n";
  if (buffer.length > 1024 * 1024) { buffer = ""; continue; }
  if (!line.startsWith("}") && !(line.startsWith("{") && line.endsWith("}"))) continue;
  try {
    const trace = JSON.parse(buffer);
    const path = trace.event?.cron ? "cron" : new URL(trace.event.request.url).pathname;
    if (path !== "cron" && !routes.has(path)) continue;
    const at = new Date(trace.eventTimestamp).toISOString();
    const cpu = Number.isFinite(trace.cpuTime) ? trace.cpuTime + " ms" : "n/a";
    const outcome = trace.outcome === "ok" ? "ok" : trace.outcome === "exceededCpu" ? "exceededCpu" : "other";
    console.log(at, path, outcome, cpu);
  } catch {
    // Ignore banners and malformed events, including the error's source text.
  } finally { buffer = ""; }
}
