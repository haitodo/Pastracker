import { type AuthContext, clearAuthCache } from "./auth";
import {
  archiveColdPartitions,
  findMatchingColdManifests,
  getArchiveStatus,
  readArchivedRecordsForExport,
  streamArchiveBlobById,
} from "./r2_archive";
import {
  type Env,
  MAX_INTERVAL_MS,
  allocateMetaSequenceBlock,
  base64UrlToBytes,
  blobToBytes,
  bytesToBase64Url,
  bytesToHex,
  decodeIdBlob,
  hexToBytes,
  hmacSha256Hex,
  jsonResponse,
  randomTokenSecret,
  sha256Hex,
} from "./types";

export async function handleListSources(env: Env): Promise<Response> {
  const [sourcesRes, alertsRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT s.source_no, s.source_id, s.device_id, d.name AS device_name, d.os,
              s.source_type, s.name, s.browser_tag, s.last_covered_at, s.snoozed_until, s.archived_at
       FROM sources s
       JOIN devices d ON d.device_id = s.device_id
       ORDER BY s.source_no ASC`,
    ),
    env.DB.prepare(
      `SELECT alert_key, source_no, severity, first_fired_at, last_notified_at
       FROM health_alerts WHERE resolved_at IS NULL`,
    ),
  ]);
  const sources = (sourcesRes.results as Record<string, unknown>[]).map((r) => {
    const btag = blobToBytes(r.browser_tag);
    return {
      ...r,
      browser_tag: btag ? bytesToHex(btag) : null,
    };
  });
  return jsonResponse({
    sources,
    active_alerts: alertsRes.results,
  });
}

export async function handleCreateSource(req: Request, env: Env): Promise<Response> {
  const body = (await req.json()) as {
    device_id: string;
    device_name: string;
    os: "windows" | "android";
    os_version?: string;
    device_type: "desktop" | "mobile";
    source_id: string;
    source_type: "windows_os" | "browser_ext" | "android_usage";
    name: string;
    profile_id?: string;
    browser_tag?: string | null;
  };
  const nowMs = Date.now();
  const tokenId = randomTokenSecret(6);
  const rawSecret = randomTokenSecret(24);
  const secretHash = await hmacSha256Hex(env.TOKEN_PEPPER, rawSecret);
  const browserTagBlob =
    typeof body.browser_tag === "string" && body.browser_tag.trim()
      ? hexToBytes(body.browser_tag, 8)
      : null;

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO devices (device_id, name, os, os_version, device_type, registered_at, last_seen_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
       ON CONFLICT(device_id) DO UPDATE SET name = excluded.name, last_seen_at = excluded.last_seen_at`,
    ).bind(
      body.device_id,
      body.device_name,
      body.os,
      body.os_version ?? null,
      body.device_type,
      nowMs,
    ),
    env.DB.prepare(
      `INSERT INTO sources (source_id, device_id, source_type, name, profile_id, browser_tag, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(source_id) DO UPDATE SET
         name = excluded.name,
         browser_tag = COALESCE(excluded.browser_tag, sources.browser_tag)`,
    ).bind(
      body.source_id,
      body.device_id,
      body.source_type,
      body.name,
      body.profile_id ?? null,
      browserTagBlob,
      nowMs,
    ),
  ]);

  const src = await env.DB.prepare(`SELECT source_no FROM sources WHERE source_id = ?1`)
    .bind(body.source_id)
    .first<{ source_no: number }>();

  await env.DB.prepare(
    `INSERT INTO api_credentials (token_id, scope, source_no, secret_hash, created_at)
     VALUES (?1, 'ingest', ?2, ?3, ?4)`,
  )
    .bind(tokenId, src!.source_no, secretHash, nowMs)
    .run();

  return jsonResponse(
    {
      source_id: body.source_id,
      source_no: src!.source_no,
      token_once: `pst_ing_${tokenId}.${rawSecret}`,
    },
    201,
  );
}

export async function handlePatchSource(
  sourceId: string,
  req: Request,
  env: Env,
): Promise<Response> {
  let body: { archived?: boolean; snoozed_until?: number | null };
  try {
    body = (await req.json()) as { archived?: boolean; snoozed_until?: number | null };
  } catch {
    return jsonResponse({ error: "INVALID_JSON" }, 400);
  }

  const existing = await env.DB.prepare(
    `SELECT source_no, source_id, archived_at, snoozed_until FROM sources WHERE source_id = ?1`,
  )
    .bind(sourceId)
    .first<{
      source_no: number;
      source_id: string;
      archived_at: number | null;
      snoozed_until: number | null;
    }>();
  if (!existing) {
    return jsonResponse({ error: "UNKNOWN_SOURCE" }, 404);
  }

  const nowMs = Date.now();
  let nextArchivedAt = existing.archived_at;
  let nextSnoozedUntil = existing.snoozed_until;

  if (body.archived !== undefined) {
    if (typeof body.archived !== "boolean") {
      return jsonResponse({ error: "INVALID_ARCHIVED_FLAG" }, 400);
    }
    nextArchivedAt = body.archived ? (existing.archived_at ?? nowMs) : null;
  }

  if (body.snoozed_until !== undefined) {
    if (
      body.snoozed_until !== null &&
      (typeof body.snoozed_until !== "number" ||
        !Number.isSafeInteger(body.snoozed_until) ||
        body.snoozed_until < 0)
    ) {
      return jsonResponse({ error: "INVALID_SNOOZED_UNTIL" }, 400);
    }
    nextSnoozedUntil = body.snoozed_until;
  }

  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE sources SET archived_at = ?2, snoozed_until = ?3 WHERE source_no = ?1`,
    ).bind(existing.source_no, nextArchivedAt, nextSnoozedUntil),
  ];

  if (nextArchivedAt !== null || (nextSnoozedUntil !== null && nextSnoozedUntil > nowMs)) {
    stmts.push(
      env.DB.prepare(
        `UPDATE health_alerts SET resolved_at = ?2 WHERE source_no = ?1 AND resolved_at IS NULL`,
      ).bind(existing.source_no, nowMs),
    );
  }

  await env.DB.batch(stmts);
  return jsonResponse({
    ok: true,
    source_no: existing.source_no,
    source_id: existing.source_id,
    archived_at: nextArchivedAt,
    snoozed_until: nextSnoozedUntil,
  });
}

export async function handlePatchMeta(
  req: Request,
  env: Env,
  target: "app" | "domain",
): Promise<Response> {
  const nowMs = Date.now();
  const seq = await allocateMetaSequenceBlock(env.DB);

  if (target === "domain") {
    const b = (await req.json()) as {
      domain_tag: string;
      enc_user_meta: string;
      category_source?: number;
      updated_at?: number;
    };
    const dtag = typeof b.domain_tag === "string" ? hexToBytes(b.domain_tag, 16) : null;
    const enc = typeof b.enc_user_meta === "string" ? base64UrlToBytes(b.enc_user_meta) : null;
    if (!dtag || !enc || enc.length < 17) {
      return jsonResponse({ error: "INVALID_ENCRYPTED_META" }, 400);
    }
    const ts = b.updated_at ?? nowMs;
    const catSrc = b.category_source ?? 1;
    await env.DB.prepare(
      `INSERT INTO domains (domain_tag, enc_user_meta, category_source, updated_at, meta_seq)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(domain_tag) DO UPDATE SET
         enc_user_meta = excluded.enc_user_meta,
         category_source = MAX(domains.category_source, excluded.category_source),
         updated_at = excluded.updated_at,
         meta_seq = excluded.meta_seq
       WHERE excluded.updated_at >= domains.updated_at`,
    )
      .bind(dtag, enc, catSrc, ts, seq)
      .run();
    return jsonResponse({ ok: true, updated_at: ts, meta_seq: seq });
  }

  const b = (await req.json()) as {
    app_tag: string;
    browser_tag?: string | null;
    enc_user_meta: string;
    category_source?: number;
    updated_at?: number;
  };
  const atag = typeof b.app_tag === "string" ? hexToBytes(b.app_tag, 16) : null;
  const enc = typeof b.enc_user_meta === "string" ? base64UrlToBytes(b.enc_user_meta) : null;
  if (!atag || !enc || enc.length < 17) {
    return jsonResponse({ error: "INVALID_ENCRYPTED_META" }, 400);
  }
  const btag = typeof b.browser_tag === "string" ? hexToBytes(b.browser_tag, 8) : null;
  const ts = b.updated_at ?? nowMs;
  const catSrc = b.category_source ?? 1;
  await env.DB.prepare(
    `INSERT INTO apps (app_tag, browser_tag, enc_user_meta, enc_name_meta, name_updated_at, category_source, updated_at, meta_seq)
     VALUES (?1, ?2, ?3, ?3, ?5, ?4, ?5, ?6)
     ON CONFLICT(app_tag) DO UPDATE SET
       browser_tag = COALESCE(excluded.browser_tag, apps.browser_tag),
       enc_user_meta = excluded.enc_user_meta,
       enc_name_meta = COALESCE(apps.enc_name_meta, excluded.enc_name_meta),
       name_updated_at = COALESCE(apps.name_updated_at, excluded.name_updated_at),
       category_source = MAX(apps.category_source, excluded.category_source),
       updated_at = excluded.updated_at,
       meta_seq = excluded.meta_seq
     WHERE excluded.updated_at >= apps.updated_at`,
  )
    .bind(atag, btag, enc, catSrc, ts, seq)
    .run();
  return jsonResponse({ ok: true, updated_at: ts, meta_seq: seq });
}

/**
 * Self-contained zero-knowledge hybrid D1 + R2 export (`POST /v1/export` & `POST /v2/export`):
 * Uses `source_no IN (...)` clustered PK seek on D1 (0 full-table scans!).
 * Pass `hot_only: true` when streaming cold R2 `PSTA v1` manifests client-side in Rust.
 */
export async function handleExport(req: Request, env: Env): Promise<Response> {
  const b = (await req.json().catch(() => ({}))) as {
    from?: number;
    to?: number;
    hot_only?: boolean;
  };
  const fromMs = b.from ?? 0;
  const toMs = b.to ?? Date.now() + 60_000;
  const lookbackStart = fromMs - MAX_INTERVAL_MS;

  const sourcesRes = await env.DB.prepare(`SELECT source_no FROM sources`).all<{
    source_no: number;
  }>();
  const sourceNos = sourcesRes.results.map((s) => s.source_no);

  const r2Records = b.hot_only ? [] : await readArchivedRecordsForExport(env, fromMs, toMs);

  const seenIds = new Set<string>();
  const lines: string[] = [];
  const pushUnique = (obj: Record<string, unknown>) => {
    const key = `${String(obj.kind)}|${String(obj.source_id)}|${String(obj.record_id)}`;
    if (seenIds.has(key)) return;
    seenIds.add(key);
    lines.push(JSON.stringify(obj));
  };

  for (const r of r2Records) pushUnique(r);

  if (sourceNos.length > 0) {
    const intervalSrcPh = sourceNos.map((_, idx) => `?${idx + 4}`).join(",");
    const visitSrcPh = sourceNos.map((_, idx) => `?${idx + 3}`).join(",");
    const intervalBinds: unknown[] = [lookbackStart, toMs, fromMs, ...sourceNos];
    const visitBinds: unknown[] = [fromMs, toMs, ...sourceNos];

    const [apps, webSess, webVis, devStates, gaps] = await env.DB.batch([
      env.DB.prepare(
        `SELECT a.record_id, s.source_id, d.os, ap.app_tag, ap.browser_tag, ap.enc_ingest_meta, ap.name_priority,
                at.title_tag, at.enc_title AS enc_window_title,
                a.start_at, a.end_at, a.quality, a.is_continued
         FROM app_sessions a
         JOIN sources s ON s.source_no = a.source_no
         JOIN devices d ON d.device_id = s.device_id
         JOIN apps ap ON ap.app_id = a.app_id
         LEFT JOIN app_titles at ON at.title_id = a.title_id
         WHERE a.source_no IN (${intervalSrcPh}) AND a.start_at > ?1 AND a.start_at < ?2 AND a.end_at > ?3`,
      ).bind(...intervalBinds),
      env.DB.prepare(
        `SELECT ws.record_id, s.source_id, d.os, s.browser_tag, wp.url_tag, wp.domain_tag, wp.enc_url,
                COALESCE(ws.enc_title, wp.enc_title) AS enc_title,
                ws.start_at, ws.end_at, ws.quality, ws.is_continued
         FROM web_sessions ws
         JOIN sources s ON s.source_no = ws.source_no
         JOIN devices d ON d.device_id = s.device_id
         JOIN web_pages wp ON wp.page_id = ws.page_id
         WHERE ws.source_no IN (${intervalSrcPh}) AND ws.start_at > ?1 AND ws.start_at < ?2 AND ws.end_at > ?3`,
      ).bind(...intervalBinds),
      env.DB.prepare(
        `SELECT wv.record_id, s.source_id, d.os, wp.url_tag, wp.domain_tag, wp.enc_url,
                COALESCE(wv.enc_title, wp.enc_title) AS enc_title,
                wv.visited_at, wv.origin_kind, wv.origin_visit_id
         FROM web_visits wv
         JOIN sources s ON s.source_no = wv.source_no
         JOIN devices d ON d.device_id = s.device_id
         JOIN web_pages wp ON wp.page_id = wv.page_id
         WHERE wv.source_no IN (${visitSrcPh}) AND wv.visited_at >= ?1 AND wv.visited_at < ?2`,
      ).bind(...visitBinds),
      env.DB.prepare(
        `SELECT ds.record_id, s.source_id, d.os, ds.state_kind, ds.state, ds.start_at, ds.end_at, ds.quality, ds.is_continued
         FROM device_states ds
         JOIN sources s ON s.source_no = ds.source_no
         JOIN devices d ON d.device_id = s.device_id
         WHERE ds.source_no IN (${intervalSrcPh}) AND ds.start_at > ?1 AND ds.start_at < ?2 AND ds.end_at > ?3`,
      ).bind(...intervalBinds),
      env.DB.prepare(
        `SELECT cg.record_id, s.source_id, d.os, cg.stream_kind, cg.reason, cg.start_at, cg.end_at, cg.quality, cg.is_continued
         FROM collection_gaps cg
         JOIN sources s ON s.source_no = cg.source_no
         JOIN devices d ON d.device_id = s.device_id
         WHERE cg.source_no IN (${intervalSrcPh}) AND cg.start_at > ?1 AND cg.start_at < ?2 AND cg.end_at > ?3`,
      ).bind(...intervalBinds),
    ]);

    for (const r of apps.results as Record<string, unknown>[]) {
      const atag = blobToBytes(r.app_tag);
      if (!atag) continue;
      const btag = blobToBytes(r.browser_tag);
      const encIng = blobToBytes(r.enc_ingest_meta);
      const ttag = blobToBytes(r.title_tag);
      const encWt = blobToBytes(r.enc_window_title);
      pushUnique({
        kind: "app_session",
        record_id: decodeIdBlob(r.record_id),
        source_id: String(r.source_id),
        os: String(r.os),
        app_tag: bytesToHex(atag),
        browser_tag: btag ? bytesToHex(btag) : undefined,
        enc_app_meta: encIng ? bytesToBase64Url(encIng) : undefined,
        name_priority: Number(r.name_priority ?? 0),
        title_tag: ttag ? bytesToHex(ttag) : undefined,
        enc_window_title: encWt ? bytesToBase64Url(encWt) : undefined,
        start_at: Number(r.start_at),
        end_at: Number(r.end_at),
        quality: Number(r.quality ?? 0),
        is_continued: Number(r.is_continued ?? 0),
      });
    }

    for (const r of webSess.results as Record<string, unknown>[]) {
      const utag = blobToBytes(r.url_tag);
      const dtag = blobToBytes(r.domain_tag);
      const encUrl = blobToBytes(r.enc_url);
      if (!utag || !dtag || !encUrl) continue;
      const btag = blobToBytes(r.browser_tag);
      const encTitle = blobToBytes(r.enc_title);
      pushUnique({
        kind: "web_session",
        record_id: decodeIdBlob(r.record_id),
        source_id: String(r.source_id),
        os: String(r.os),
        browser_tag: btag ? bytesToHex(btag) : undefined,
        url_tag: bytesToHex(utag),
        domain_tag: bytesToHex(dtag),
        enc_url: bytesToBase64Url(encUrl),
        enc_title: encTitle ? bytesToBase64Url(encTitle) : undefined,
        start_at: Number(r.start_at),
        end_at: Number(r.end_at),
        quality: Number(r.quality ?? 0),
        is_continued: Number(r.is_continued ?? 0),
      });
    }

    for (const r of webVis.results as Record<string, unknown>[]) {
      const utag = blobToBytes(r.url_tag);
      const dtag = blobToBytes(r.domain_tag);
      const encUrl = blobToBytes(r.enc_url);
      if (!utag || !dtag || !encUrl) continue;
      const encTitle = blobToBytes(r.enc_title);
      pushUnique({
        kind: "web_visit",
        record_id: decodeIdBlob(r.record_id),
        source_id: String(r.source_id),
        os: String(r.os),
        url_tag: bytesToHex(utag),
        domain_tag: bytesToHex(dtag),
        enc_url: bytesToBase64Url(encUrl),
        enc_title: encTitle ? bytesToBase64Url(encTitle) : undefined,
        visited_at: Number(r.visited_at),
        origin_kind: Number(r.origin_kind ?? 0),
        origin_visit_id: (r.origin_visit_id as string | null) ?? undefined,
      });
    }

    for (const r of devStates.results as Record<string, unknown>[]) {
      pushUnique({ kind: "device_state", ...r, record_id: decodeIdBlob(r.record_id) });
    }
    for (const r of gaps.results as Record<string, unknown>[]) {
      pushUnique({ kind: "collection_gap", ...r, record_id: decodeIdBlob(r.record_id) });
    }
  }

  const ndjson = lines.join("\n");
  const checksum = await sha256Hex(ndjson);

  return jsonResponse({
    manifest: {
      exported_at: Date.now(),
      from_ms: fromMs,
      to_ms: toMs,
      record_count: lines.length,
      r2_record_count: r2Records.length,
      sha256_hex: checksum,
    },
    ndjson,
  });
}

export async function handleListArchiveManifests(req: Request, env: Env): Promise<Response> {
  const u = new URL(req.url);
  const fromMs = Number(u.searchParams.get("from") ?? "0");
  const toMs = Number(u.searchParams.get("to") ?? String(Date.now() + 60_000));
  const matched = await findMatchingColdManifests(env, fromMs, toMs, []);
  return jsonResponse({
    manifests: matched.map(({ r2_object_key: _k, ...desc }) => desc),
  });
}

export async function handleGetArchiveBlob(manifestId: string, env: Env): Promise<Response> {
  return streamArchiveBlobById(env, manifestId);
}

export async function handleArchiveStatus(env: Env): Promise<Response> {
  const status = await getArchiveStatus(env);
  return jsonResponse(status);
}

export async function handleArchiveRun(req: Request, env: Env): Promise<Response> {
  const body = (await req.json().catch(() => ({}))) as {
    hot_retention_days?: number;
    now_ms?: number;
    max_days?: number;
  };
  const summary = await archiveColdPartitions(
    env,
    Date.now(),
    typeof body.hot_retention_days === "number" ? body.hot_retention_days : undefined,
    body.max_days ?? 2,
    typeof body.now_ms === "number" ? body.now_ms : undefined,
  );
  return jsonResponse(summary);
}

interface DeviceRow {
  device_id: string;
  name: string;
  os: "windows" | "android";
  os_version: string | null;
  device_type: "desktop" | "mobile";
  registered_at: number;
  last_seen_at: number;
}

interface DeviceSourceRow {
  source_no: number;
  source_id: string;
  device_id: string;
  source_type: string;
  name: string;
  last_covered_at: number | null;
  archived_at: number | null;
}

interface ActiveCredentialRow {
  token_id: string;
  scope: "ingest" | "app_sync";
  source_no: number | null;
  last_used_at: number | null;
}

export async function handleListDevices(env: Env, auth: AuthContext): Promise<Response> {
  const [devicesRes, sourcesRes, credsRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT device_id, name, os, os_version, device_type, registered_at, last_seen_at
       FROM devices
       ORDER BY last_seen_at DESC, registered_at DESC`,
    ),
    env.DB.prepare(
      `SELECT source_no, source_id, device_id, source_type, name, last_covered_at, archived_at
       FROM sources
       ORDER BY source_no ASC`,
    ),
    env.DB.prepare(
      `SELECT token_id, scope, source_no, last_used_at
       FROM api_credentials
       WHERE revoked_at IS NULL`,
    ),
  ]);

  const deviceRows = devicesRes.results as DeviceRow[];
  const sourceRows = sourcesRes.results as DeviceSourceRow[];
  const credRows = credsRes.results as ActiveCredentialRow[];

  const sourcesByDevice = new Map<string, DeviceSourceRow[]>();
  const deviceBySourceNo = new Map<number, string>();
  for (const s of sourceRows) {
    deviceBySourceNo.set(s.source_no, s.device_id);
    const list = sourcesByDevice.get(s.device_id);
    if (list) list.push(s);
    else sourcesByDevice.set(s.device_id, [s]);
  }

  let totalActiveAppSyncTokens = 0;
  const credStatsByDevice = new Map<
    string,
    { ingest: number; appSync: number; lastUsed: number | null; hasCurrentToken: boolean }
  >();
  for (const c of credRows) {
    if (c.scope === "app_sync") {
      totalActiveAppSyncTokens++;
    }
    if (c.source_no === null) continue;
    const devId = deviceBySourceNo.get(c.source_no);
    if (!devId) continue;
    let st = credStatsByDevice.get(devId);
    if (!st) {
      st = { ingest: 0, appSync: 0, lastUsed: null, hasCurrentToken: false };
      credStatsByDevice.set(devId, st);
    }
    if (c.scope === "ingest") st.ingest++;
    if (c.scope === "app_sync") st.appSync++;
    if (c.last_used_at !== null && (st.lastUsed === null || c.last_used_at > st.lastUsed)) {
      st.lastUsed = c.last_used_at;
    }
    if (c.token_id === auth.tokenId) {
      st.hasCurrentToken = true;
    }
  }

  const devices = deviceRows.map((d) => {
    const sources = sourcesByDevice.get(d.device_id) ?? [];
    const st = credStatsByDevice.get(d.device_id) ?? {
      ingest: 0,
      appSync: 0,
      lastUsed: null,
      hasCurrentToken: false,
    };
    const isCurrentAuthDevice =
      st.hasCurrentToken || (auth.deviceId !== null && auth.deviceId === d.device_id);
    const archived =
      st.ingest === 0 &&
      st.appSync === 0 &&
      sources.length > 0 &&
      sources.every((s) => s.archived_at !== null);

    let canRevoke = true;
    let revokeBlockedReason: string | null = null;
    if (isCurrentAuthDevice) {
      canRevoke = false;
      revokeBlockedReason = "CURRENT_DEVICE";
    } else if (st.appSync > 0 && totalActiveAppSyncTokens - st.appSync <= 0) {
      canRevoke = false;
      revokeBlockedReason = "LAST_APP_SYNC_TOKEN";
    }

    return {
      device_id: d.device_id,
      name: d.name,
      os: d.os,
      os_version: d.os_version,
      device_type: d.device_type,
      registered_at: d.registered_at,
      last_seen_at: d.last_seen_at,
      is_current_auth_device: isCurrentAuthDevice,
      active_ingest_tokens: st.ingest,
      active_app_sync_tokens: st.appSync,
      last_credential_used_at: st.lastUsed,
      archived,
      can_revoke: canRevoke,
      revoke_blocked_reason: revokeBlockedReason,
      sources: sources.map((s) => ({
        source_no: s.source_no,
        source_id: s.source_id,
        source_type: s.source_type,
        name: s.name,
        last_covered_at: s.last_covered_at,
        archived_at: s.archived_at,
      })),
    };
  });

  return jsonResponse({
    current_token_id: auth.tokenId,
    current_device_id: auth.deviceId,
    total_active_app_sync_tokens: totalActiveAppSyncTokens,
    devices,
  });
}

export async function handleRevokeDevice(
  deviceId: string,
  env: Env,
  auth: AuthContext,
): Promise<Response> {
  const existing = await env.DB.prepare(
    `SELECT device_id FROM devices WHERE device_id = ?1`,
  )
    .bind(deviceId)
    .first<{ device_id: string }>();
  if (!existing) {
    return jsonResponse({ error: "UNKNOWN_DEVICE" }, 404);
  }

  const sourcesRes = await env.DB.prepare(
    `SELECT source_no FROM sources WHERE device_id = ?1`,
  )
    .bind(deviceId)
    .all<{ source_no: number }>();
  const sourceNos = sourcesRes.results.map((r) => r.source_no);

  if (auth.deviceId === deviceId) {
    return jsonResponse({ error: "CANNOT_REVOKE_CURRENT_DEVICE" }, 409);
  }

  let targetCreds: Array<{ token_id: string; scope: "ingest" | "app_sync" }> = [];
  if (sourceNos.length > 0) {
    const ph = sourceNos.map((_, idx) => `?${idx + 1}`).join(",");
    const targetCredsRes = await env.DB.prepare(
      `SELECT token_id, scope FROM api_credentials WHERE revoked_at IS NULL AND source_no IN (${ph})`,
    )
      .bind(...sourceNos)
      .all<{ token_id: string; scope: "ingest" | "app_sync" }>();
    targetCreds = targetCredsRes.results;
  }

  if (targetCreds.some((c) => c.token_id === auth.tokenId)) {
    return jsonResponse({ error: "CANNOT_REVOKE_CURRENT_DEVICE" }, 409);
  }

  const targetAppSyncCount = targetCreds.filter((c) => c.scope === "app_sync").length;
  if (targetAppSyncCount > 0) {
    const totalRow = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM api_credentials WHERE scope = 'app_sync' AND revoked_at IS NULL`,
    ).first<{ cnt: number }>();
    const totalAppSync = Number(totalRow?.cnt ?? 0);
    if (totalAppSync - targetAppSyncCount <= 0) {
      return jsonResponse({ error: "LAST_APP_SYNC_TOKEN" }, 409);
    }
  }

  const nowMs = Date.now();
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE sources SET archived_at = COALESCE(archived_at, ?1) WHERE device_id = ?2`,
    ).bind(nowMs, deviceId),
  ];
  if (sourceNos.length > 0) {
    const ph = sourceNos.map((_, idx) => `?${idx + 2}`).join(",");
    stmts.push(
      env.DB.prepare(
        `UPDATE api_credentials SET revoked_at = ?1 WHERE revoked_at IS NULL AND source_no IN (${ph})`,
      ).bind(nowMs, ...sourceNos),
      env.DB.prepare(
        `UPDATE health_alerts SET resolved_at = ?1 WHERE resolved_at IS NULL AND source_no IN (${ph})`,
      ).bind(nowMs, ...sourceNos),
    );
  }

  await env.DB.batch(stmts);
  clearAuthCache();

  return jsonResponse({
    ok: true,
    device_id: deviceId,
    revoked_token_count: targetCreds.length,
    archived_source_count: sourceNos.length,
  });
}
