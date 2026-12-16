import {
  handleArchiveRun,
  handleArchiveStatus,
  handleCreateSource,
  handleExport,
  handleGetArchiveBlob,
  handleListArchiveManifests,
  handleListDevices,
  handleListSources,
  handlePatchMeta,
  handlePatchSource,
  handleRevokeDevice,
} from "./admin";
import { authenticateBearer } from "./auth";
import { runHealthCheckCron } from "./cron";
import { handleIngest } from "./ingest";
import {
  handleApproveInviteSession,
  handleCreatePairingApproval,
  handleCreatePairingInvite,
  handleGetPairingSessionStatus,
  handleLegacyClaimRetired,
  handlePollPairingApproval,
  handleProvisionDevice,
  handleRejectInviteSession,
  handleSubmitPairingRequest,
} from "./pairing";
import { handleSearchHistory, handleSyncPull, handleSyncPushMeta } from "./sync";
import { type Env, jsonResponse } from "./types";

function normalizeApiPath(pathname: string): string {
  if (pathname.startsWith("/v2/")) {
    return "/v1/" + pathname.slice(4);
  }
  return pathname;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const u = new URL(req.url);
    const path = normalizeApiPath(u.pathname);
    const method = req.method;

    if (method === "GET" && path === "/health") {
      return jsonResponse({
        ok: true,
        service: "pastracker-api",
        version: "3.3",
        e2ee: true,
        pairing: true,
        pairing_two_step: true,
        archive_format: "psta_v1",
        r2_enabled: Boolean(env.ARCHIVE_BUCKET),
      });
    }

    // ---- One-Time Zero-Knowledge Device Pairing Request / Poll Plane (Pre-D1 Syntax Guard) ----
    if (method === "POST" && path === "/v1/pairing/request") {
      return handleSubmitPairingRequest(req, env);
    }
    if (method === "POST" && path === "/v1/pairing/claim") {
      return handleLegacyClaimRetired();
    }
    if (method === "POST" && path === "/v1/pairing/poll") {
      return handlePollPairingApproval(req, env);
    }

    // ---- Write-only Zero-Knowledge Collector Ingest Plane (pst_ing_*) ----
    if (method === "POST" && path === "/v1/ingest") {
      const auth = await authenticateBearer(req, env, "ingest");
      if (!auth) return jsonResponse({ error: "UNAUTHORIZED" }, 401);
      return handleIngest(req, env, auth);
    }

    // ---- Native App Sync, Keyed Bloom Filter Search & Admin Plane (CF Access + pst_app_*) ----
    const appAuth = await authenticateBearer(req, env, "app_sync");
    if (!appAuth) {
      return jsonResponse({ error: "UNAUTHORIZED" }, 401);
    }

    if (method === "GET" && path === "/v1/sync/pull") return handleSyncPull(req, env);
    if (method === "POST" && path === "/v1/sync/push-meta") return handleSyncPushMeta(req, env);
    if (method === "GET" && path === "/v1/history/search") return handleSearchHistory(req, env);
    if (method === "GET" && path === "/v1/sources") return handleListSources(env);
    if (method === "POST" && path === "/v1/admin/sources") return handleCreateSource(req, env);
    if (method === "GET" && path === "/v1/admin/devices") return handleListDevices(env, appAuth);
    if (method === "POST" && path === "/v1/admin/devices/provision") {
      return handleProvisionDevice(req, env);
    }
    if (
      method === "POST" &&
      path.startsWith("/v1/admin/devices/") &&
      path.endsWith("/revoke")
    ) {
      const deviceId = decodeURIComponent(
        path.slice("/v1/admin/devices/".length, path.length - "/revoke".length),
      );
      if (!deviceId) return jsonResponse({ error: "MISSING_DEVICE_ID" }, 400);
      return handleRevokeDevice(deviceId, env, appAuth);
    }
    if (method === "POST" && path === "/v1/admin/pairing/invites") {
      return handleCreatePairingInvite(req, env, appAuth);
    }
    if (method === "POST" && path === "/v1/admin/pairing/approvals") {
      return handleCreatePairingApproval(req, env, appAuth);
    }
    if (
      method === "POST" &&
      path.startsWith("/v1/admin/pairing/sessions/") &&
      path.endsWith("/approve")
    ) {
      const sessionId = decodeURIComponent(
        path.slice("/v1/admin/pairing/sessions/".length, path.length - "/approve".length),
      );
      if (!sessionId) return jsonResponse({ error: "MISSING_SESSION_ID" }, 400);
      return handleApproveInviteSession(sessionId, req, env);
    }
    if (
      method === "POST" &&
      path.startsWith("/v1/admin/pairing/sessions/") &&
      path.endsWith("/reject")
    ) {
      const sessionId = decodeURIComponent(
        path.slice("/v1/admin/pairing/sessions/".length, path.length - "/reject".length),
      );
      if (!sessionId) return jsonResponse({ error: "MISSING_SESSION_ID" }, 400);
      return handleRejectInviteSession(sessionId, env);
    }
    if (method === "GET" && path.startsWith("/v1/admin/pairing/sessions/")) {
      const sessionId = decodeURIComponent(path.slice("/v1/admin/pairing/sessions/".length));
      if (!sessionId) return jsonResponse({ error: "MISSING_SESSION_ID" }, 400);
      return handleGetPairingSessionStatus(sessionId, env);
    }
    if (method === "PATCH" && path.startsWith("/v1/admin/sources/")) {
      const sourceId = decodeURIComponent(path.slice("/v1/admin/sources/".length));
      if (!sourceId) return jsonResponse({ error: "MISSING_SOURCE_ID" }, 400);
      return handlePatchSource(sourceId, req, env);
    }
    if (method === "PATCH" && path === "/v1/meta/app") return handlePatchMeta(req, env, "app");
    if (method === "PATCH" && path === "/v1/meta/domain") return handlePatchMeta(req, env, "domain");
    if (method === "POST" && path === "/v1/export") return handleExport(req, env);
    if (method === "GET" && path === "/v1/archive/manifests") {
      return handleListArchiveManifests(req, env);
    }
    if (method === "GET" && path.startsWith("/v1/archive/blob/")) {
      const manifestId = decodeURIComponent(path.slice("/v1/archive/blob/".length));
      if (!manifestId) return jsonResponse({ error: "MISSING_MANIFEST_ID" }, 400);
      return handleGetArchiveBlob(manifestId, env);
    }
    if (method === "GET" && path === "/v1/admin/archive/status") return handleArchiveStatus(env);
    if (method === "POST" && path === "/v1/admin/archive/run") return handleArchiveRun(req, env);

    return jsonResponse({ error: "NOT_FOUND" }, 404);
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await runHealthCheckCron(env, Date.now());
  },
};
