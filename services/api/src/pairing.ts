import { type AuthContext } from "./auth";
import {
  type Env,
  base64UrlToBytes,
  blobToBytes,
  bytesToBase64Url,
  hmacSha256Hex,
  jsonResponse,
  randomBase64Url,
  randomTokenSecret,
  sha256Bytes,
  timingSafeEqualHex,
} from "./types";

const SESSION_ID_RE = /^[A-Za-z0-9_-]{12,48}$/;
const PAIRING_SECRET_RE = /^[A-Za-z0-9_-]{24,64}$/;
const POLL_HASH_RE = /^[A-Za-z0-9_-]{16,44}$/;
const MAX_ENC_BUNDLE_BYTES = 4096;
const MIN_ENC_BUNDLE_BYTES = 17;
const DEFAULT_INVITE_TTL_SEC = 600;
const DEFAULT_APPROVAL_TTL_SEC = 300;
const MIN_TTL_SEC = 60;
const MAX_TTL_SEC = 900;

export interface ProvisionDeviceInput {
  device_id: string;
  device_name: string;
  os: "windows" | "android";
  os_version?: string | null;
  device_type: "desktop" | "mobile";
  source_id: string;
  source_type: "windows_os" | "android_usage";
  source_name?: string | null;
  issue_app_sync_token?: boolean;
}

export interface ProvisionedDeviceResult {
  device_id: string;
  source_id: string;
  source_no: number;
  ingest_token: string;
  app_sync_token: string | null;
}

function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validateIdField(raw: unknown, minLen = 6, maxLen = 128): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen || hasControlChars(trimmed)) {
    return null;
  }
  return trimmed;
}

function validateDisplayName(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) return fallback;
  return trimmed.slice(0, 120);
}

function validateProvisionPayload(body: Record<string, unknown>): ProvisionDeviceInput | string {
  const os = body.os;
  if (os !== "windows" && os !== "android") {
    return "INVALID_OS";
  }
  const expectedSourceType = os === "windows" ? "windows_os" : "android_usage";
  const sourceType =
    typeof body.source_type === "string" ? body.source_type : expectedSourceType;
  if (sourceType !== expectedSourceType) {
    return "INVALID_SOURCE_TYPE";
  }
  const expectedDeviceType = os === "windows" ? "desktop" : "mobile";
  const deviceType =
    typeof body.device_type === "string" ? body.device_type : expectedDeviceType;
  if (deviceType !== "desktop" && deviceType !== "mobile") {
    return "INVALID_DEVICE_TYPE";
  }
  const sourceId = validateIdField(body.source_id, 6, 128);
  if (!sourceId) {
    return "INVALID_SOURCE_ID";
  }
  const deviceId =
    validateIdField(body.device_id, 6, 128) ?? `${os}-${sourceId}`;
  const defaultName = os === "windows" ? "Windows PC" : "Android";
  const deviceName = validateDisplayName(body.device_name, defaultName);
  const sourceName = validateDisplayName(body.source_name, deviceName);
  const osVersion =
    typeof body.os_version === "string" && body.os_version.trim() && !hasControlChars(body.os_version)
      ? body.os_version.trim().slice(0, 64)
      : null;

  return {
    device_id: deviceId,
    device_name: deviceName,
    os,
    os_version: osVersion,
    device_type: deviceType,
    source_id: sourceId,
    source_type: sourceType,
    source_name: sourceName,
    issue_app_sync_token: body.issue_app_sync_token !== false,
  };
}

export async function provisionDeviceAndMintTokens(
  env: Env,
  input: ProvisionDeviceInput,
  nowMs: number,
): Promise<ProvisionedDeviceResult> {
  const ingTokenId = randomTokenSecret(6);
  const ingRawSecret = randomTokenSecret(24);
  const ingHash = await hmacSha256Hex(env.TOKEN_PEPPER, ingRawSecret);

  const issueApp = input.issue_app_sync_token !== false;
  const appTokenId = issueApp ? randomTokenSecret(6) : null;
  const appRawSecret = issueApp ? randomTokenSecret(24) : null;
  const appHash = appRawSecret ? await hmacSha256Hex(env.TOKEN_PEPPER, appRawSecret) : null;

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO devices (device_id, name, os, os_version, device_type, registered_at, last_seen_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
       ON CONFLICT(device_id) DO UPDATE SET
         name = excluded.name,
         os_version = COALESCE(excluded.os_version, devices.os_version),
         last_seen_at = excluded.last_seen_at`,
    ).bind(
      input.device_id,
      input.device_name,
      input.os,
      input.os_version ?? null,
      input.device_type,
      nowMs,
    ),
    env.DB.prepare(
      `INSERT INTO sources (source_id, device_id, source_type, name, profile_id, browser_tag, archived_at, created_at)
       VALUES (?1, ?2, ?3, ?4, NULL, NULL, NULL, ?5)
       ON CONFLICT(source_id) DO UPDATE SET
         device_id = excluded.device_id,
         name = excluded.name,
         archived_at = NULL`,
    ).bind(
      input.source_id,
      input.device_id,
      input.source_type,
      input.source_name ?? input.device_name,
      nowMs,
    ),
  ]);

  const src = await env.DB.prepare(`SELECT source_no FROM sources WHERE source_id = ?1`)
    .bind(input.source_id)
    .first<{ source_no: number }>();
  if (!src) {
    throw new Error("FAILED_TO_RESOLVE_SOURCE_NO");
  }

  const credStmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO api_credentials (token_id, scope, source_no, secret_hash, created_at)
       VALUES (?1, 'ingest', ?2, ?3, ?4)`,
    ).bind(ingTokenId, src.source_no, ingHash, nowMs),
  ];
  if (appTokenId && appHash) {
    credStmts.push(
      env.DB.prepare(
        `INSERT INTO api_credentials (token_id, scope, source_no, secret_hash, created_at)
         VALUES (?1, 'app_sync', ?2, ?3, ?4)`,
      ).bind(appTokenId, src.source_no, appHash, nowMs),
    );
  }
  await env.DB.batch(credStmts);

  return {
    device_id: input.device_id,
    source_id: input.source_id,
    source_no: src.source_no,
    ingest_token: `pst_ing_${ingTokenId}.${ingRawSecret}`,
    app_sync_token: appTokenId && appRawSecret ? `pst_app_${appTokenId}.${appRawSecret}` : null,
  };
}

/**
 * Mode A (Invite) Step 1: Registered device creates a short-lived single-use invite session
 * storing ONLY an end-to-end encrypted bundle (`enc_bundle`, encrypted under a client-only 256-bit `k_pair`).
 */
export async function handleCreatePairingInvite(
  req: Request,
  env: Env,
  auth: AuthContext,
): Promise<Response> {
  let body: { enc_bundle?: unknown; ttl_sec?: unknown };
  try {
    body = (await req.json()) as { enc_bundle?: unknown; ttl_sec?: unknown };
  } catch {
    return jsonResponse({ error: "INVALID_JSON" }, 400);
  }

  const encBytes =
    typeof body.enc_bundle === "string" ? base64UrlToBytes(body.enc_bundle) : null;
  if (
    !encBytes ||
    encBytes.byteLength < MIN_ENC_BUNDLE_BYTES ||
    encBytes.byteLength > MAX_ENC_BUNDLE_BYTES
  ) {
    return jsonResponse({ error: "INVALID_ENCRYPTED_BUNDLE" }, 400);
  }

  const rawTtl =
    typeof body.ttl_sec === "number" && Number.isFinite(body.ttl_sec)
      ? Math.round(body.ttl_sec)
      : DEFAULT_INVITE_TTL_SEC;
  const ttlSec = Math.min(MAX_TTL_SEC, Math.max(MIN_TTL_SEC, rawTtl));

  const nowMs = Date.now();
  const expiresAt = nowMs + ttlSec * 1000;
  const sessionId = randomBase64Url(12); // 16 chars base64url
  const claimSecret = randomBase64Url(24); // 32 chars base64url
  const secretHash = await hmacSha256Hex(env.TOKEN_PEPPER, claimSecret);

  await env.DB.batch([
    env.DB.prepare(`DELETE FROM pairing_sessions WHERE expires_at <= ?1`).bind(nowMs),
    env.DB.prepare(
      `INSERT INTO pairing_sessions
         (session_id, mode, secret_hash, enc_bundle, peer_public_key, created_by_token_id, created_at, expires_at)
       VALUES (?1, 'invite', ?2, ?3, NULL, ?4, ?5, ?6)`,
    ).bind(sessionId, secretHash, encBytes, auth.tokenId, nowMs, expiresAt),
  ]);

  return jsonResponse(
    {
      session_id: sessionId,
      claim_secret: claimSecret,
      expires_at: expiresAt,
    },
    201,
  );
}

/**
 * Poll pairing session completion status from the registered device (`GET /v1/admin/pairing/sessions/:id`).
 */
export async function handleGetPairingSessionStatus(
  sessionId: string,
  env: Env,
): Promise<Response> {
  if (!SESSION_ID_RE.test(sessionId)) {
    return jsonResponse({ error: "INVALID_SESSION_ID" }, 400);
  }
  const row = await env.DB.prepare(
    `SELECT session_id, mode, expires_at, claimed_at, claimed_device_name, claimed_source_no
     FROM pairing_sessions WHERE session_id = ?1`,
  )
    .bind(sessionId)
    .first<{
      session_id: string;
      mode: "invite" | "approval";
      expires_at: number;
      claimed_at: number | null;
      claimed_device_name: string | null;
      claimed_source_no: number | null;
    }>();

  if (!row) {
    return jsonResponse({ error: "SESSION_NOT_FOUND" }, 404);
  }
  const nowMs = Date.now();
  const status =
    row.claimed_at !== null
      ? "claimed"
      : row.expires_at <= nowMs
        ? "expired"
        : "pending";
  return jsonResponse({
    session_id: row.session_id,
    mode: row.mode,
    status,
    expires_at: row.expires_at,
    claimed_at: row.claimed_at,
    claimed_device_name: row.claimed_device_name,
    claimed_source_no: row.claimed_source_no,
  });
}

/**
 * Mode A (Invite) Step 2: New device claims the invite with its own existing `source_id`,
 * receives freshly minted per-device `pst_ing_*` + `pst_app_*` and the opaque `enc_bundle`.
 * Pre-validates all fields BEFORE touching D1 (0 D1 reads on random scanner traffic).
 */
export async function handleClaimPairingInvite(req: Request, env: Env): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "INVALID_JSON" }, 400);
  }

  const sessionId = typeof body.session_id === "string" ? body.session_id.trim() : "";
  const claimSecret = typeof body.claim_secret === "string" ? body.claim_secret.trim() : "";
  if (!SESSION_ID_RE.test(sessionId) || !PAIRING_SECRET_RE.test(claimSecret)) {
    return jsonResponse({ error: "INVALID_PAIRING_CREDENTIALS" }, 401);
  }

  const validated = validateProvisionPayload(body);
  if (typeof validated === "string") {
    return jsonResponse({ error: validated }, 400);
  }

  const nowMs = Date.now();
  const row = await env.DB.prepare(
    `SELECT session_id, secret_hash, enc_bundle, expires_at, claimed_at
     FROM pairing_sessions WHERE session_id = ?1 AND mode = 'invite'`,
  )
    .bind(sessionId)
    .first<{
      session_id: string;
      secret_hash: string;
      enc_bundle: unknown;
      expires_at: number;
      claimed_at: number | null;
    }>();

  if (!row) {
    return jsonResponse({ error: "INVALID_PAIRING_SESSION" }, 401);
  }

  const computedHash = await hmacSha256Hex(env.TOKEN_PEPPER, claimSecret);
  if (!timingSafeEqualHex(computedHash, row.secret_hash)) {
    return jsonResponse({ error: "INVALID_PAIRING_SECRET" }, 401);
  }
  if (row.claimed_at !== null) {
    return jsonResponse({ error: "PAIRING_ALREADY_CLAIMED" }, 409);
  }
  if (row.expires_at <= nowMs) {
    return jsonResponse({ error: "PAIRING_EXPIRED" }, 410);
  }

  const encBundleBytes = blobToBytes(row.enc_bundle);
  if (!encBundleBytes || encBundleBytes.byteLength < MIN_ENC_BUNDLE_BYTES) {
    return jsonResponse({ error: "PAIRING_ALREADY_CLAIMED" }, 409);
  }

  // Atomic single-use claim & immediate wipe of `enc_bundle` from D1
  const claimRes = await env.DB.prepare(
    `UPDATE pairing_sessions
     SET claimed_at = ?2, enc_bundle = NULL, claimed_device_name = ?3
     WHERE session_id = ?1 AND mode = 'invite' AND claimed_at IS NULL AND expires_at > ?2`,
  )
    .bind(sessionId, nowMs, validated.device_name)
    .run();

  const changed = Number((claimRes.meta as { changes?: number } | undefined)?.changes ?? 0);
  if (changed !== 1) {
    return jsonResponse({ error: "PAIRING_ALREADY_CLAIMED" }, 409);
  }

  const provisioned = await provisionDeviceAndMintTokens(
    env,
    { ...validated, issue_app_sync_token: true },
    nowMs,
  );

  await env.DB.prepare(
    `UPDATE pairing_sessions SET claimed_source_no = ?2 WHERE session_id = ?1`,
  )
    .bind(sessionId, provisioned.source_no)
    .run();

  return jsonResponse({
    device_id: provisioned.device_id,
    source_id: provisioned.source_id,
    source_no: provisioned.source_no,
    ingest_token: provisioned.ingest_token,
    app_sync_token: provisioned.app_sync_token,
    enc_bundle: bytesToBase64Url(encBundleBytes),
  });
}

/**
 * Provision a device/source and mint per-device credentials (`POST /v1/admin/devices/provision`).
 * Used both by Mode B (registered smartphone provisioning a camera-less PC) and
 * 1st-device self-registration (`issue_app_sync_token: false` to auto-issue `pst_ing_*`).
 */
export async function handleProvisionDevice(req: Request, env: Env): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: "INVALID_JSON" }, 400);
  }

  const validated = validateProvisionPayload(body);
  if (typeof validated === "string") {
    return jsonResponse({ error: validated }, 400);
  }

  const provisioned = await provisionDeviceAndMintTokens(env, validated, Date.now());
  return jsonResponse(provisioned, 201);
}

/**
 * Mode B (Reverse QR Approval) Step 1: Registered device (e.g. Android phone) scans a new device's
 * offline QR code, provisions its tokens, encrypts `{ ingest_token, app_sync_token, e2ee_master_key, ... }`
 * under X25519(sk_reg, pk_new), and stores ONLY the ciphertext + `pk_reg` for one-time polling.
 */
export async function handleCreatePairingApproval(
  req: Request,
  env: Env,
  auth: AuthContext,
): Promise<Response> {
  let body: {
    session_id?: unknown;
    poll_hash?: unknown;
    peer_public_key?: unknown;
    enc_bundle?: unknown;
    device_name?: unknown;
    source_no?: unknown;
    ttl_sec?: unknown;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonResponse({ error: "INVALID_JSON" }, 400);
  }

  const sessionId = typeof body.session_id === "string" ? body.session_id.trim() : "";
  const pollHash = typeof body.poll_hash === "string" ? body.poll_hash.trim() : "";
  const peerPub =
    typeof body.peer_public_key === "string" ? base64UrlToBytes(body.peer_public_key) : null;
  const encBytes =
    typeof body.enc_bundle === "string" ? base64UrlToBytes(body.enc_bundle) : null;

  if (!SESSION_ID_RE.test(sessionId) || !POLL_HASH_RE.test(pollHash)) {
    return jsonResponse({ error: "INVALID_SESSION_OR_POLL_HASH" }, 400);
  }
  if (!peerPub || peerPub.byteLength !== 32) {
    return jsonResponse({ error: "INVALID_PEER_PUBLIC_KEY" }, 400);
  }
  if (
    !encBytes ||
    encBytes.byteLength < MIN_ENC_BUNDLE_BYTES ||
    encBytes.byteLength > MAX_ENC_BUNDLE_BYTES
  ) {
    return jsonResponse({ error: "INVALID_ENCRYPTED_BUNDLE" }, 400);
  }

  const rawTtl =
    typeof body.ttl_sec === "number" && Number.isFinite(body.ttl_sec)
      ? Math.round(body.ttl_sec)
      : DEFAULT_APPROVAL_TTL_SEC;
  const ttlSec = Math.min(MAX_TTL_SEC, Math.max(MIN_TTL_SEC, rawTtl));

  const nowMs = Date.now();
  const expiresAt = nowMs + ttlSec * 1000;
  const secretHash = await hmacSha256Hex(env.TOKEN_PEPPER, pollHash);
  const deviceName =
    typeof body.device_name === "string" && body.device_name.trim() && !hasControlChars(body.device_name)
      ? body.device_name.trim().slice(0, 120)
      : null;
  const sourceNo =
    typeof body.source_no === "number" && Number.isSafeInteger(body.source_no) && body.source_no > 0
      ? body.source_no
      : null;

  const [, insertRes] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM pairing_sessions WHERE expires_at <= ?1`).bind(nowMs),
    env.DB.prepare(
      `INSERT INTO pairing_sessions
         (session_id, mode, secret_hash, enc_bundle, peer_public_key, created_by_token_id,
          claimed_source_no, claimed_device_name, created_at, expires_at)
       VALUES (?1, 'approval', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT(session_id) DO NOTHING`,
    ).bind(
      sessionId,
      secretHash,
      encBytes,
      peerPub,
      auth.tokenId,
      sourceNo,
      deviceName,
      nowMs,
      expiresAt,
    ),
  ]);

  const inserted = Number((insertRes?.meta as { changes?: number } | undefined)?.changes ?? 0);
  if (inserted !== 1) {
    return jsonResponse({ error: "SESSION_ALREADY_EXISTS" }, 409);
  }

  return jsonResponse({ ok: true, session_id: sessionId, expires_at: expiresAt }, 201);
}

/**
 * Mode B (Reverse QR Approval) Step 2: New device polls with `{ session_id, poll_secret }`.
 * `poll_secret` was NEVER embedded in the QR code (only its truncated SHA-256 `poll_hash` was).
 * Pre-validates syntax BEFORE touching D1 (0 D1 reads on random scanner traffic).
 */
export async function handlePollPairingApproval(req: Request, env: Env): Promise<Response> {
  let body: { session_id?: unknown; poll_secret?: unknown };
  try {
    body = (await req.json()) as { session_id?: unknown; poll_secret?: unknown };
  } catch {
    return jsonResponse({ error: "INVALID_JSON" }, 400);
  }

  const sessionId = typeof body.session_id === "string" ? body.session_id.trim() : "";
  const pollSecret = typeof body.poll_secret === "string" ? body.poll_secret.trim() : "";
  if (!SESSION_ID_RE.test(sessionId) || !PAIRING_SECRET_RE.test(pollSecret)) {
    return jsonResponse({ error: "INVALID_PAIRING_CREDENTIALS" }, 401);
  }

  const row = await env.DB.prepare(
    `SELECT session_id, secret_hash, enc_bundle, peer_public_key, expires_at, claimed_at
     FROM pairing_sessions WHERE session_id = ?1 AND mode = 'approval'`,
  )
    .bind(sessionId)
    .first<{
      session_id: string;
      secret_hash: string;
      enc_bundle: unknown;
      peer_public_key: unknown;
      expires_at: number;
      claimed_at: number | null;
    }>();

  if (!row) {
    return jsonResponse({ status: "pending" });
  }

  const digest = await sha256Bytes(pollSecret);
  const pollHash = bytesToBase64Url(digest.subarray(0, 16));
  const expectedHash = await hmacSha256Hex(env.TOKEN_PEPPER, pollHash);
  if (!timingSafeEqualHex(expectedHash, row.secret_hash)) {
    return jsonResponse({ error: "INVALID_PAIRING_SECRET" }, 401);
  }

  const nowMs = Date.now();
  if (row.claimed_at !== null) {
    return jsonResponse({ error: "PAIRING_ALREADY_CLAIMED" }, 409);
  }
  if (row.expires_at <= nowMs) {
    return jsonResponse({ error: "PAIRING_EXPIRED" }, 410);
  }

  const encBundleBytes = blobToBytes(row.enc_bundle);
  const peerPubBytes = blobToBytes(row.peer_public_key);
  if (!encBundleBytes || !peerPubBytes || peerPubBytes.byteLength !== 32) {
    return jsonResponse({ error: "PAIRING_ALREADY_CLAIMED" }, 409);
  }

  // Atomic single-use claim & immediate wipe of ciphertext from D1
  const claimRes = await env.DB.prepare(
    `UPDATE pairing_sessions
     SET claimed_at = ?2, enc_bundle = NULL, peer_public_key = NULL
     WHERE session_id = ?1 AND mode = 'approval' AND claimed_at IS NULL AND expires_at > ?2`,
  )
    .bind(sessionId, nowMs)
    .run();

  const changed = Number((claimRes.meta as { changes?: number } | undefined)?.changes ?? 0);
  if (changed !== 1) {
    return jsonResponse({ error: "PAIRING_ALREADY_CLAIMED" }, 409);
  }

  return jsonResponse({
    status: "approved",
    session_id: sessionId,
    peer_public_key: bytesToBase64Url(peerPubBytes),
    enc_bundle: bytesToBase64Url(encBundleBytes),
  });
}
