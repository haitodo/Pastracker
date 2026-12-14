import { Env, hmacSha256Hex, timingSafeEqualHex } from "./types";

export interface AuthContext {
  tokenId: string;
  scope: "ingest" | "app_sync";
  sourceNo: number | null;
  sourceId: string | null;
  deviceId: string | null;
}

/**
 * Verify Bearer credential formatted as:
 *   pst_ing_<token_id>.<secret>  (write-only, strictly bound to a single source_no)
 *   pst_app_<token_id>.<secret>  (native app delta sync + admin endpoints)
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
  if (tokenId.length < 6 || secret.length < 16) return null;

  const row = await env.DB.prepare(
    `SELECT c.token_id, c.scope, c.source_no, c.secret_hash, c.revoked_at,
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
      revoked_at: number | null;
      source_id: string | null;
      device_id: string | null;
    }>();

  if (!row || row.revoked_at !== null || row.scope !== requiredScope) {
    return null;
  }

  const computedHash = await hmacSha256Hex(env.TOKEN_PEPPER, secret);
  if (!timingSafeEqualHex(computedHash, row.secret_hash)) {
    return null;
  }

  return {
    tokenId: row.token_id,
    scope: row.scope,
    sourceNo: row.source_no,
    sourceId: row.source_id,
    deviceId: row.device_id,
  };
}
