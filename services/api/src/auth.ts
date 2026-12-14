import { Env, hmacSha256Hex, timingSafeEqualHex } from "./types";

export interface AuthContext {
  tokenId: string;
  scope: "ingest" | "app_sync";
  sourceNo: number | null;
  sourceId: string | null;
  deviceId: string | null;
  lastUsedAt: number | null;
}

interface CachedCredentialEntry {
  tokenId: string;
  scope: "ingest" | "app_sync";
  sourceNo: number | null;
  sourceId: string | null;
  deviceId: string | null;
  secretHash: string;
  lastUsedAt: number | null;
  pepperFingerprint: string;
  expiresAt: number;
}

const AUTH_CACHE_TTL_MS = 5 * 60_000;
const AUTH_CACHE_MAX_ENTRIES = 32;
const TOKEN_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const TOKEN_SECRET_RE = /^[A-Za-z0-9_-]{16,128}$/;

// Per-isolate credential cache keyed by `(dbRef)` WeakMap so isolated unit-test D1 instances never collide
let authCacheByDb = new WeakMap<object, Map<string, CachedCredentialEntry>>();

export function clearAuthCache(): void {
  authCacheByDb = new WeakMap<object, Map<string, CachedCredentialEntry>>();
}

function getDbAuthCache(db: D1Database): Map<string, CachedCredentialEntry> {
  const key = db as unknown as object;
  let map = authCacheByDb.get(key);
  if (!map) {
    map = new Map<string, CachedCredentialEntry>();
    authCacheByDb.set(key, map);
  }
  return map;
}

export function noteCredentialTouchInCache(
  db: D1Database,
  tokenId: string,
  touchedAt: number,
): void {
  const entry = getDbAuthCache(db).get(tokenId);
  if (entry) {
    entry.lastUsedAt = touchedAt;
  }
}

/**
 * Verify Bearer credential formatted as:
 *   pst_ing_<token_id>.<secret>  (write-only, strictly bound to a single source_no)
 *   pst_app_<token_id>.<secret>  (native app delta sync + admin endpoints)
 *
 * Strictly validates token syntax BEFORE touching D1 (0 D1 reads on 401 scanner traffic)
 * and caches verified credential hashes in isolate memory for 5 minutes.
 */
export async function authenticateBearer(
  req: Request,
  env: Env,
  requiredScope: "ingest" | "app_sync",
): Promise<AuthContext | null> {
  if (requiredScope === "app_sync" && env.CF_ACCESS_SERVICE_CLIENT_ID) {
    const cfClient = req.headers.get("cf-access-client-id");
    const cfJwt = req.headers.get("cf-access-jwt-assertion");
    if (!cfJwt && cfClient !== env.CF_ACCESS_SERVICE_CLIENT_ID) {
      return null;
    }
  }

  const authHeader = req.headers.get("authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return null;
  }
  const raw = authHeader.slice(7).trim();
  const expectedPrefix = requiredScope === "ingest" ? "pst_ing_" : "pst_app_";
  if (!raw.startsWith(expectedPrefix)) {
    return null;
  }
  const body = raw.slice(expectedPrefix.length);
  const dot = body.indexOf(".");
  if (dot <= 0) return null;
  const tokenId = body.slice(0, dot);
  const secret = body.slice(dot + 1);
  if (!TOKEN_ID_RE.test(tokenId) || !TOKEN_SECRET_RE.test(secret)) {
    return null;
  }

  const nowMs = Date.now();
  const cache = getDbAuthCache(env.DB);
  let cached = cache.get(tokenId);
  const pepperFp = env.TOKEN_PEPPER.slice(0, 8) + ":" + env.TOKEN_PEPPER.length;

  if (!cached || cached.expiresAt <= nowMs || cached.pepperFingerprint !== pepperFp) {
    cache.delete(tokenId);
    const row = await env.DB.prepare(
      `SELECT c.token_id, c.scope, c.source_no, c.secret_hash, c.last_used_at, c.revoked_at,
              s.source_id, s.device_id
       FROM api_credentials c
       LEFT JOIN sources s ON s.source_no = c.source_no
       WHERE c.token_id = ?1`,
    )
      .bind(tokenId)
      .first<{
        token_id: string;
        scope: "ingest" | "app_sync";
        source_no: number | null;
        secret_hash: string;
        last_used_at: number | null;
        revoked_at: number | null;
        source_id: string | null;
        device_id: string | null;
      }>();

    if (!row || row.revoked_at !== null || row.scope !== requiredScope) {
      return null;
    }

    if (cache.size >= AUTH_CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cached = {
      tokenId: row.token_id,
      scope: row.scope,
      sourceNo: row.source_no,
      sourceId: row.source_id,
      deviceId: row.device_id,
      secretHash: row.secret_hash,
      lastUsedAt: row.last_used_at,
      pepperFingerprint: pepperFp,
      expiresAt: nowMs + AUTH_CACHE_TTL_MS,
    };
    cache.set(tokenId, cached);
  }

  if (cached.scope !== requiredScope) {
    return null;
  }

  const computedHash = await hmacSha256Hex(env.TOKEN_PEPPER, secret);
  if (!timingSafeEqualHex(computedHash, cached.secretHash)) {
    return null;
  }

  return {
    tokenId: cached.tokenId,
    scope: cached.scope,
    sourceNo: cached.sourceNo,
    sourceId: cached.sourceId,
    deviceId: cached.deviceId,
    lastUsedAt: cached.lastUsedAt,
  };
}
