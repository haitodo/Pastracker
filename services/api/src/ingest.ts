import { type AuthContext } from "./auth";
import {
  type Bloom256,
  type EncryptedIngestRecordPayload,
  type Env,
  MAX_FUTURE_SKEW_MS,
  MAX_INTERVAL_MS,
  base64UrlToBytes,
  blobToBytes,
  bytesEqual,
  bytesToHex,
  chunkArray,
  hexToBytes,
  jsonResponse,
  mergePbitsBlobs,
  normalizeBloom256,
  orBloom256,
  sha256Hex,
} from "./types";

interface EncryptedBatchBody {
  schema_version: number;
  sync_mode?: "normal" | "backfill";
  batch_id: string;
  source_id: string;
  source_type?: "windows_os" | "browser_ext" | "android_usage";
  source_name?: string;
  browser_tag?: string | null;
  records: EncryptedIngestRecordPayload[];
  coverage?: Array<{ stream_kind: string; through_at: number; status: string }>;
}

interface ValidatedAppSession {
  record_id: string;
  app_tag_hex: string;
  app_tag_blob: Uint8Array;
  browser_tag_blob: Uint8Array | null;
  enc_app_meta_blob: Uint8Array | null;
  name_priority: number;
  title_tag_hex: string | null;
  title_tag_blob: Uint8Array | null;
  enc_window_title_blob: Uint8Array | null;
  title_bf: Bloom256 | null;
  title_pbits_blob: Uint8Array | null;
  start_at: number;
  end_at: number;
  quality: number;
  is_continued: number;
}

interface ValidatedWebSession {
  record_id: string;
  url_tag_hex: string;
  url_tag_blob: Uint8Array;
  domain_tag_blob: Uint8Array;
  enc_url_blob: Uint8Array;
  enc_title_blob: Uint8Array | null;
  bf: Bloom256 | null;
  pbits_blob: Uint8Array | null;
  start_at: number;
  end_at: number;
  quality: number;
  is_continued: number;
}

interface ValidatedWebVisit {
  record_id: string;
  url_tag_hex: string;
  url_tag_blob: Uint8Array;
  domain_tag_blob: Uint8Array;
  enc_url_blob: Uint8Array;
  enc_title_blob: Uint8Array | null;
  bf: Bloom256 | null;
  pbits_blob: Uint8Array | null;
  visited_at: number;
  origin_kind: number;
  origin_visit_id: string | null;
}

export async function handleIngest(req: Request, env: Env, auth: AuthContext): Promise<Response> {
  const rawBody = await req.text();
  let body: EncryptedBatchBody;
  try {
    body = JSON.parse(rawBody) as EncryptedBatchBody;
  } catch {
    return jsonResponse({ error: "INVALID_JSON" }, 400);
  }

  if (!body.batch_id || !body.source_id || !Array.isArray(body.records)) {
    return jsonResponse({ error: "INVALID_CONTRACT" }, 400);
  }
  if (body.schema_version !== 3) {
    return jsonResponse({ error: "UNSUPPORTED_SCHEMA_VERSION", expected: 3 }, 400);
  }
  if (body.records.length > 500) {
    return jsonResponse({ error: "BATCH_TOO_LARGE", max: 500 }, 400);
  }
  if (auth.sourceNo === null || auth.deviceId === null) {
    return jsonResponse({ error: "SOURCE_MISMATCH" }, 403);
  }

  const nowMs = Date.now();
  const payloadHash = await sha256Hex(rawBody);
  const isDelegated = auth.sourceId !== body.source_id;
  const reqBrowserTagBlob =
    typeof body.browser_tag === "string" && body.browser_tag.trim()
      ? hexToBytes(body.browser_tag, 8)
      : null;

  // Step 0: Resolve target source (direct fast-path OR same-device windows_os -> browser_ext delegation)
  let targetSourceNo = auth.sourceNo;
  if (isDelegated) {
    if (body.source_id.length < 8 || (body.source_type && body.source_type !== "browser_ext")) {
      return jsonResponse({ error: "SOURCE_MISMATCH" }, 403);
    }
    const authSrc = await env.DB.prepare(
      `SELECT s.source_no, s.device_id, s.source_type, d.os
       FROM sources s JOIN devices d ON d.device_id = s.device_id
       WHERE s.source_no = ?1`,
    )
      .bind(auth.sourceNo)
      .first<{ source_no: number; device_id: string; source_type: string; os: string }>();

    if (!authSrc || authSrc.source_type !== "windows_os") {
      return jsonResponse({ error: "SOURCE_MISMATCH" }, 403);
    }

    const reqName =
      typeof body.source_name === "string" && body.source_name.trim()
        ? body.source_name.trim().slice(0, 120)
        : "browser_ext";

    let childSrc = await env.DB.prepare(
      `SELECT source_no, device_id, source_type FROM sources WHERE source_id = ?1`,
    )
      .bind(body.source_id)
      .first<{ source_no: number; device_id: string; source_type: string }>();

    if (!childSrc) {
      await env.DB.prepare(
        `INSERT INTO sources (source_id, device_id, source_type, name, browser_tag, created_at)
         VALUES (?1, ?2, 'browser_ext', ?3, ?4, ?5)
         ON CONFLICT(source_id) DO NOTHING`,
      )
        .bind(body.source_id, authSrc.device_id, reqName, reqBrowserTagBlob, nowMs)
        .run();

      childSrc = await env.DB.prepare(
        `SELECT source_no, device_id, source_type FROM sources WHERE source_id = ?1`,
      )
        .bind(body.source_id)
        .first<{ source_no: number; device_id: string; source_type: string }>();
    }

    if (
      !childSrc ||
      childSrc.device_id !== authSrc.device_id ||
      childSrc.source_type !== "browser_ext"
    ) {
      return jsonResponse({ error: "SOURCE_MISMATCH" }, 403);
    }
    targetSourceNo = childSrc.source_no;
  }

  // Load target source metadata and batch idempotency row in 1 RTT
  const [sourceRes, existingBatchRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT s.source_no, s.device_id, s.source_type, s.browser_tag, d.os
       FROM sources s JOIN devices d ON d.device_id = s.device_id
       WHERE s.source_no = ?1`,
    ).bind(targetSourceNo),
    env.DB.prepare(
      `SELECT payload_hash, committed_at, accepted_count, rejected_count
       FROM ingest_batches WHERE batch_id = ?1`,
    ).bind(body.batch_id),
  ]);

  const sourceMeta = sourceRes.results[0] as
    | {
        source_no: number;
        device_id: string;
        source_type: string;
        browser_tag: unknown;
        os: string;
      }
    | undefined;
  if (!sourceMeta) {
    return jsonResponse({ error: "UNKNOWN_SOURCE" }, 404);
  }

  const existingBatch = existingBatchRes.results[0] as
    | { payload_hash: string; committed_at: number; accepted_count: number; rejected_count: number }
    | undefined;
  if (existingBatch) {
    if (existingBatch.payload_hash !== payloadHash) {
      return jsonResponse({ error: "BATCH_HASH_MISMATCH" }, 409);
    }
    return jsonResponse({
      batch_id: body.batch_id,
      status: "already_committed",
      committed_at: existingBatch.committed_at,
      accepted_count: existingBatch.accepted_count,
      rejected: [],
      next_sync_after_ms: 0,
    });
  }

  // Step 1: Validate zero-knowledge ciphertext/tag shapes and pre-coalesce intra-batch checkpoints
  const rejected: Array<{ record_id: string; code: string; message: string }> = [];
  const validAppMap = new Map<string, ValidatedAppSession>();
  const validWebSessMap = new Map<string, ValidatedWebSession>();
  const validWebVisitMap = new Map<string, ValidatedWebVisit>();
  const validStateMap = new Map<
    string,
    {
      record_id: string;
      state_kind: string;
      state: string;
      start_at: number;
      end_at: number;
      quality: number;
      is_continued: number;
    }
  >();
  const validGapMap = new Map<
    string,
    {
      record_id: string;
      stream_kind: string;
      reason: string;
      start_at: number;
      end_at: number;
      quality: number;
      is_continued: number;
    }
  >();

  let minTs = Number.MAX_SAFE_INTEGER;
  let maxTs = 0;
  let acceptedCount = 0;
  let detectedBrowserTagBlob: Uint8Array | null = reqBrowserTagBlob;

  // Intra-batch ciphertext deduplication tables: subsequent records in the same batch
  // sharing an app_tag / title_tag / url_tag can omit repeated ciphertext blobs on the wire.
  const batchAppMetaByTag = new Map<string, { blob: Uint8Array; priority: number }>();
  const batchTitleCipherByTag = new Map<string, Uint8Array>();
  const batchUrlCipherByTag = new Map<string, Uint8Array>();

  for (const r of body.records) {
    if (!r.record_id || r.record_id.length < 4) {
      rejected.push({
        record_id: r.record_id ?? "missing",
        code: "BAD_ID",
        message: "invalid record_id",
      });
      continue;
    }

    if (
      sourceMeta.source_type === "browser_ext" &&
      (r.kind === "app_session" || r.kind === "device_state")
    ) {
      rejected.push({
        record_id: r.record_id,
        code: "UNSUPPORTED_KIND",
        message: "browser_ext source cannot ingest OS app/device records",
      });
      continue;
    }

    if (r.kind === "app_session") {
      const appTagBlob = typeof r.app_tag === "string" ? hexToBytes(r.app_tag, 16) : null;
      const rawEncAppMeta =
        typeof r.enc_app_meta === "string" && r.enc_app_meta.length > 0
          ? base64UrlToBytes(r.enc_app_meta)
          : null;
      if (
        !appTagBlob ||
        (typeof r.enc_app_meta === "string" &&
          r.enc_app_meta.length > 0 &&
          (!rawEncAppMeta || rawEncAppMeta.length < 17)) ||
        typeof r.start_at !== "number" ||
        typeof r.end_at !== "number" ||
        r.end_at <= r.start_at ||
        r.end_at - r.start_at > MAX_INTERVAL_MS ||
        r.start_at > nowMs + MAX_FUTURE_SKEW_MS
      ) {
        rejected.push({
          record_id: r.record_id,
          code: "INVALID_APP_SESSION",
          message: "invalid encrypted app_session payload or interval bounds",
        });
        continue;
      }

      const appTagHex = bytesToHex(appTagBlob);
      let encAppMetaBlob = rawEncAppMeta;
      let priority = encAppMetaBlob && r.name_priority === 1 ? 1 : 0;
      if (encAppMetaBlob) {
        const cached = batchAppMetaByTag.get(appTagHex);
        if (!cached || priority >= cached.priority) {
          batchAppMetaByTag.set(appTagHex, { blob: encAppMetaBlob, priority });
        }
      } else {
        const cached = batchAppMetaByTag.get(appTagHex);
        if (cached) {
          encAppMetaBlob = cached.blob;
          priority = cached.priority;
        }
      }

      const btagBlob = typeof r.browser_tag === "string" ? hexToBytes(r.browser_tag, 8) : null;
      let titleTagHex: string | null = null;
      let titleTagBlob: Uint8Array | null = null;
      let encTitleBlob: Uint8Array | null = null;
      let titleBf: Bloom256 | null = null;
      let titlePbitsBlob: Uint8Array | null = null;

      if (r.title_tag) {
        const tt = hexToBytes(r.title_tag, 16);
        const ttHex = tt ? bytesToHex(tt) : null;
        const ct =
          typeof r.enc_window_title === "string" && r.enc_window_title.length > 0
            ? base64UrlToBytes(r.enc_window_title)
            : ttHex
              ? (batchTitleCipherByTag.get(ttHex) ?? null)
              : null;
        if (!tt || !ttHex || !ct || ct.length < 17) {
          rejected.push({
            record_id: r.record_id,
            code: "INVALID_TITLE_CIPHERTEXT",
            message: "invalid title_tag or enc_window_title",
          });
          continue;
        }
        batchTitleCipherByTag.set(ttHex, ct);
        titleTagBlob = tt;
        titleTagHex = ttHex;
        encTitleBlob = ct;
        titleBf = r.title_bf ? normalizeBloom256(r.title_bf) : null;
        titlePbitsBlob =
          typeof r.title_pbits_b64 === "string" ? base64UrlToBytes(r.title_pbits_b64) : null;
      }

      minTs = Math.min(minTs, r.start_at);
      maxTs = Math.max(maxTs, r.start_at);
      acceptedCount++;

      const pk = `${r.start_at}|${r.record_id}`;
      const q = clampQuality(r.quality);
      const cont = r.is_continued ? 1 : 0;
      const prev = validAppMap.get(pk);
      const keepName = prev?.enc_app_meta_blob && prev.name_priority > priority;
      validAppMap.set(pk, {
        record_id: r.record_id,
        app_tag_hex: appTagHex,
        app_tag_blob: appTagBlob,
        browser_tag_blob: btagBlob ?? prev?.browser_tag_blob ?? null,
        enc_app_meta_blob: keepName ? prev.enc_app_meta_blob : encAppMetaBlob ?? prev?.enc_app_meta_blob ?? null,
        name_priority: keepName ? prev.name_priority : priority,
        title_tag_hex: titleTagHex ?? prev?.title_tag_hex ?? null,
        title_tag_blob: titleTagBlob ?? prev?.title_tag_blob ?? null,
        enc_window_title_blob: encTitleBlob ?? prev?.enc_window_title_blob ?? null,
        title_bf:
          titleBf && prev?.title_bf
            ? orBloom256(prev.title_bf, titleBf)
            : (titleBf ?? prev?.title_bf ?? null),
        title_pbits_blob: mergePbitsBlobs(prev?.title_pbits_blob ?? null, titlePbitsBlob),
        start_at: r.start_at,
        end_at: prev ? Math.max(prev.end_at, r.end_at) : r.end_at,
        quality: prev ? Math.min(prev.quality, q) : q,
        is_continued: prev ? Math.min(prev.is_continued, cont) : cont,
      });
    } else if (r.kind === "web_session") {
      const urlTagBlob = typeof r.url_tag === "string" ? hexToBytes(r.url_tag, 16) : null;
      const urlTagHexPre = urlTagBlob ? bytesToHex(urlTagBlob) : null;
      const domainTagBlob = typeof r.domain_tag === "string" ? hexToBytes(r.domain_tag, 16) : null;
      const encUrlBlob =
        typeof r.enc_url === "string" && r.enc_url.length > 0
          ? base64UrlToBytes(r.enc_url)
          : urlTagHexPre
            ? (batchUrlCipherByTag.get(urlTagHexPre) ?? null)
            : null;
      const encTitleBlob =
        typeof r.enc_title === "string" && r.enc_title.length > 0
          ? base64UrlToBytes(r.enc_title)
          : null;

      if (
        !urlTagBlob ||
        !urlTagHexPre ||
        !domainTagBlob ||
        !encUrlBlob ||
        encUrlBlob.length < 17 ||
        (typeof r.enc_title === "string" && r.enc_title.length > 0 && (!encTitleBlob || encTitleBlob.length < 17)) ||
        typeof r.start_at !== "number" ||
        typeof r.end_at !== "number" ||
        r.end_at <= r.start_at ||
        r.end_at - r.start_at > MAX_INTERVAL_MS ||
        r.start_at > nowMs + MAX_FUTURE_SKEW_MS
      ) {
        rejected.push({
          record_id: r.record_id,
          code: "INVALID_WEB_SESSION",
          message: "invalid encrypted web_session payload or interval bounds",
        });
        continue;
      }

      const urlTagHex = urlTagHexPre;
      batchUrlCipherByTag.set(urlTagHex, encUrlBlob);

      if (!detectedBrowserTagBlob && typeof r.browser_tag === "string") {
        detectedBrowserTagBlob = hexToBytes(r.browser_tag, 8);
      }

      minTs = Math.min(minTs, r.start_at);
      maxTs = Math.max(maxTs, r.start_at);
      acceptedCount++;

      const bf = r.bf ? normalizeBloom256(r.bf) : null;
      const pbitsBlob = typeof r.pbits_b64 === "string" ? base64UrlToBytes(r.pbits_b64) : null;
      const pk = `${r.start_at}|${r.record_id}`;
      const q = clampQuality(r.quality);
      const cont = r.is_continued ? 1 : 0;
      const prev = validWebSessMap.get(pk);
      validWebSessMap.set(pk, {
        record_id: r.record_id,
        url_tag_hex: urlTagHex,
        url_tag_blob: urlTagBlob,
        domain_tag_blob: domainTagBlob,
        enc_url_blob: encUrlBlob,
        enc_title_blob: encTitleBlob ?? prev?.enc_title_blob ?? null,
        bf: bf && prev?.bf ? orBloom256(prev.bf, bf) : (bf ?? prev?.bf ?? null),
        pbits_blob: mergePbitsBlobs(prev?.pbits_blob ?? null, pbitsBlob),
        start_at: r.start_at,
        end_at: prev ? Math.max(prev.end_at, r.end_at) : r.end_at,
        quality: prev ? Math.min(prev.quality, q) : q,
        is_continued: prev ? Math.min(prev.is_continued, cont) : cont,
      });
    } else if (r.kind === "web_visit") {
      const urlTagBlob = typeof r.url_tag === "string" ? hexToBytes(r.url_tag, 16) : null;
      const urlTagHexPre = urlTagBlob ? bytesToHex(urlTagBlob) : null;
      const domainTagBlob = typeof r.domain_tag === "string" ? hexToBytes(r.domain_tag, 16) : null;
      const encUrlBlob =
        typeof r.enc_url === "string" && r.enc_url.length > 0
          ? base64UrlToBytes(r.enc_url)
          : urlTagHexPre
            ? (batchUrlCipherByTag.get(urlTagHexPre) ?? null)
            : null;
      const encTitleBlob =
        typeof r.enc_title === "string" && r.enc_title.length > 0
          ? base64UrlToBytes(r.enc_title)
          : null;

      if (
        !urlTagBlob ||
        !urlTagHexPre ||
        !domainTagBlob ||
        !encUrlBlob ||
        encUrlBlob.length < 17 ||
        (typeof r.enc_title === "string" && r.enc_title.length > 0 && (!encTitleBlob || encTitleBlob.length < 17)) ||
        typeof r.visited_at !== "number" ||
        r.visited_at > nowMs + MAX_FUTURE_SKEW_MS
      ) {
        rejected.push({
          record_id: r.record_id,
          code: "INVALID_VISIT",
          message: "invalid encrypted web_visit",
        });
        continue;
      }

      const urlTagHex = urlTagHexPre;
      batchUrlCipherByTag.set(urlTagHex, encUrlBlob);

      minTs = Math.min(minTs, r.visited_at);
      maxTs = Math.max(maxTs, r.visited_at);
      acceptedCount++;

      const bf = r.bf ? normalizeBloom256(r.bf) : null;
      const pbitsBlob = typeof r.pbits_b64 === "string" ? base64UrlToBytes(r.pbits_b64) : null;
      const pk = `${r.visited_at}|${r.record_id}`;
      const prev = validWebVisitMap.get(pk);
      validWebVisitMap.set(pk, {
        record_id: r.record_id,
        url_tag_hex: urlTagHex,
        url_tag_blob: urlTagBlob,
        domain_tag_blob: domainTagBlob,
        enc_url_blob: encUrlBlob,
        enc_title_blob: encTitleBlob ?? prev?.enc_title_blob ?? null,
        bf: bf && prev?.bf ? orBloom256(prev.bf, bf) : (bf ?? prev?.bf ?? null),
        pbits_blob: mergePbitsBlobs(prev?.pbits_blob ?? null, pbitsBlob),
        visited_at: r.visited_at,
        origin_kind: r.origin_kind === 1 ? 1 : r.origin_kind === 2 ? 2 : 0,
        origin_visit_id: r.origin_visit_id ?? prev?.origin_visit_id ?? null,
      });
    } else if (r.kind === "device_state") {
      if (
        !r.state_kind ||
        !r.state ||
        typeof r.start_at !== "number" ||
        typeof r.end_at !== "number" ||
        r.end_at <= r.start_at ||
        r.end_at - r.start_at > MAX_INTERVAL_MS
      ) {
        rejected.push({
          record_id: r.record_id,
          code: "INVALID_STATE",
          message: "invalid device_state",
        });
        continue;
      }
      minTs = Math.min(minTs, r.start_at);
      maxTs = Math.max(maxTs, r.start_at);
      acceptedCount++;
      const pk = `${r.start_at}|${r.record_id}`;
      const q = clampQuality(r.quality);
      const cont = r.is_continued ? 1 : 0;
      const prev = validStateMap.get(pk);
      validStateMap.set(pk, {
        record_id: r.record_id,
        state_kind: r.state_kind,
        state: r.state,
        start_at: r.start_at,
        end_at: prev ? Math.max(prev.end_at, r.end_at) : r.end_at,
        quality: prev ? Math.min(prev.quality, q) : q,
        is_continued: prev ? Math.min(prev.is_continued, cont) : cont,
      });
    } else if (r.kind === "collection_gap") {
      if (
        !r.stream_kind ||
        !r.reason ||
        typeof r.start_at !== "number" ||
        typeof r.end_at !== "number" ||
        r.end_at <= r.start_at ||
        r.end_at - r.start_at > MAX_INTERVAL_MS
      ) {
        rejected.push({
          record_id: r.record_id,
          code: "INVALID_GAP",
          message: "invalid collection_gap",
        });
        continue;
      }
      minTs = Math.min(minTs, r.start_at);
      maxTs = Math.max(maxTs, r.start_at);
      acceptedCount++;
      const pk = `${r.start_at}|${r.record_id}`;
      const q = clampQuality(r.quality);
      const cont = r.is_continued ? 1 : 0;
      const prev = validGapMap.get(pk);
      validGapMap.set(pk, {
        record_id: r.record_id,
        stream_kind: r.stream_kind,
        reason: r.reason,
        start_at: r.start_at,
        end_at: prev ? Math.max(prev.end_at, r.end_at) : r.end_at,
        quality: prev ? Math.min(prev.quality, q) : q,
        is_continued: prev ? Math.min(prev.is_continued, cont) : cont,
      });
    } else {
      rejected.push({
        record_id: r.record_id,
        code: "UNKNOWN_KIND",
        message: "unknown record kind",
      });
    }
  }

  if (minTs === Number.MAX_SAFE_INTEGER) {
    minTs = nowMs;
    maxTs = nowMs;
  }

  const validAppSessions = Array.from(validAppMap.values());
  const validWebSessions = Array.from(validWebSessMap.values());
  const validWebVisits = Array.from(validWebVisitMap.values());
  const validDeviceStates = Array.from(validStateMap.values());
  const validGaps = Array.from(validGapMap.values());

  // Step 2: Zero-knowledge dictionary resolution (apps, app_titles, web_pages)
  const appIdMap = await resolveAppIds(env.DB, validAppSessions, nowMs);
  const titleIdMap = await resolveAppTitleIds(env.DB, validAppSessions, appIdMap);
  const pageInfoMap = await resolvePageIds(env.DB, validWebSessions, validWebVisits);

  // Step 3: Single atomic db.batch() commit respecting 100-bind-parameter limit with Upsert-Supersede
  const batchStmts: D1PreparedStatement[] = [];

  if (!blobToBytes(sourceMeta.browser_tag) && detectedBrowserTagBlob) {
    batchStmts.push(
      env.DB.prepare(
        `UPDATE sources SET browser_tag = ?1 WHERE source_no = ?2 AND browser_tag IS NULL`,
      ).bind(detectedBrowserTagBlob, sourceMeta.source_no),
    );
  }

  batchStmts.push(
    env.DB.prepare(
      `INSERT INTO ingest_batches
         (batch_id, source_no, min_ts, max_ts, payload_hash, committed_at, accepted_count, rejected_count)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    ).bind(
      body.batch_id,
      sourceMeta.source_no,
      minTs,
      maxTs,
      payloadHash,
      nowMs,
      acceptedCount,
      rejected.length,
    ),
  );

  // app_sessions: 8 cols * 12 rows = 96 bind params
  for (const chunk of chunkArray(validAppSessions, 12)) {
    const placeholders = chunk
      .map(
        (_, i) =>
          `(?${i * 8 + 1}, ?${i * 8 + 2}, ?${i * 8 + 3}, ?${i * 8 + 4}, ?${i * 8 + 5}, ?${i * 8 + 6}, ?${i * 8 + 7}, ?${i * 8 + 8})`,
      )
      .join(",");
    const vals: unknown[] = [];
    for (const r of chunk) {
      const titleId = r.title_tag_hex ? (titleIdMap.get(r.title_tag_hex) ?? null) : null;
      vals.push(
        sourceMeta.source_no,
        r.start_at,
        r.record_id,
        r.end_at,
        appIdMap.get(r.app_tag_hex)!,
        titleId,
        r.quality,
        r.is_continued,
      );
    }
    batchStmts.push(
      env.DB.prepare(
        `INSERT INTO app_sessions
           (source_no, start_at, record_id, end_at, app_id, title_id, quality, is_continued)
         VALUES ${placeholders}
         ON CONFLICT(source_no, start_at, record_id) DO UPDATE SET
           end_at = MAX(app_sessions.end_at, excluded.end_at),
           app_id = excluded.app_id,
           title_id = COALESCE(excluded.title_id, app_sessions.title_id),
           quality = MIN(app_sessions.quality, excluded.quality),
           is_continued = MIN(app_sessions.is_continued, excluded.is_continued)
         WHERE excluded.end_at > app_sessions.end_at
            OR excluded.quality < app_sessions.quality
            OR (app_sessions.title_id IS NULL AND excluded.title_id IS NOT NULL)`,
      ).bind(...vals),
    );
  }

  // web_sessions: 8 cols * 12 rows = 96 bind params
  // Deduplicate session enc_title to NULL whenever equal to web_pages.enc_title!
  for (const chunk of chunkArray(validWebSessions, 12)) {
    const placeholders = chunk
      .map(
        (_, i) =>
          `(?${i * 8 + 1}, ?${i * 8 + 2}, ?${i * 8 + 3}, ?${i * 8 + 4}, ?${i * 8 + 5}, ?${i * 8 + 6}, ?${i * 8 + 7}, ?${i * 8 + 8})`,
      )
      .join(",");
    const vals: unknown[] = [];
    for (const r of chunk) {
      const pageInfo = pageInfoMap.get(r.url_tag_hex)!;
      const dedupEncTitle =
        r.enc_title_blob && bytesEqual(r.enc_title_blob, pageInfo.encTitle)
          ? null
          : r.enc_title_blob;
      vals.push(
        sourceMeta.source_no,
        r.start_at,
        r.record_id,
        r.end_at,
        pageInfo.id,
        dedupEncTitle,
        r.quality,
        r.is_continued,
      );
    }
    batchStmts.push(
      env.DB.prepare(
        `INSERT INTO web_sessions
           (source_no, start_at, record_id, end_at, page_id, enc_title, quality, is_continued)
         VALUES ${placeholders}
         ON CONFLICT(source_no, start_at, record_id) DO UPDATE SET
           end_at = MAX(web_sessions.end_at, excluded.end_at),
           page_id = excluded.page_id,
           enc_title = COALESCE(excluded.enc_title, web_sessions.enc_title),
           quality = MIN(web_sessions.quality, excluded.quality),
           is_continued = MIN(web_sessions.is_continued, excluded.is_continued)
         WHERE excluded.end_at > web_sessions.end_at
            OR excluded.quality < web_sessions.quality
            OR (web_sessions.enc_title IS NULL AND excluded.enc_title IS NOT NULL)`,
      ).bind(...vals),
    );
  }

  // web_visits: 7 cols * 14 rows = 98 bind params
  for (const chunk of chunkArray(validWebVisits, 14)) {
    const placeholders = chunk
      .map(
        (_, i) =>
          `(?${i * 7 + 1}, ?${i * 7 + 2}, ?${i * 7 + 3}, ?${i * 7 + 4}, ?${i * 7 + 5}, ?${i * 7 + 6}, ?${i * 7 + 7})`,
      )
      .join(",");
    const vals: unknown[] = [];
    for (const r of chunk) {
      const pageInfo = pageInfoMap.get(r.url_tag_hex)!;
      const dedupEncTitle =
        r.enc_title_blob && bytesEqual(r.enc_title_blob, pageInfo.encTitle)
          ? null
          : r.enc_title_blob;
      vals.push(
        sourceMeta.source_no,
        r.visited_at,
        r.record_id,
        pageInfo.id,
        dedupEncTitle,
        r.origin_kind,
        r.origin_visit_id,
      );
    }
    batchStmts.push(
      env.DB.prepare(
        `INSERT INTO web_visits
           (source_no, visited_at, record_id, page_id, enc_title, origin_kind, origin_visit_id)
         VALUES ${placeholders}
         ON CONFLICT(source_no, visited_at, record_id) DO UPDATE SET
           enc_title = COALESCE(excluded.enc_title, web_visits.enc_title)
         WHERE web_visits.enc_title IS NULL AND excluded.enc_title IS NOT NULL`,
      ).bind(...vals),
    );
  }

  // device_states: 8 cols * 12 rows = 96 bind params
  for (const chunk of chunkArray(validDeviceStates, 12)) {
    const placeholders = chunk
      .map(
        (_, i) =>
          `(?${i * 8 + 1}, ?${i * 8 + 2}, ?${i * 8 + 3}, ?${i * 8 + 4}, ?${i * 8 + 5}, ?${i * 8 + 6}, ?${i * 8 + 7}, ?${i * 8 + 8})`,
      )
      .join(",");
    const vals: unknown[] = [];
    for (const r of chunk) {
      vals.push(
        sourceMeta.source_no,
        r.start_at,
        r.record_id,
        r.end_at,
        r.state_kind,
        r.state,
        r.quality,
        r.is_continued,
      );
    }
    batchStmts.push(
      env.DB.prepare(
        `INSERT INTO device_states
           (source_no, start_at, record_id, end_at, state_kind, state, quality, is_continued)
         VALUES ${placeholders}
         ON CONFLICT(source_no, start_at, record_id) DO UPDATE SET
           end_at = MAX(device_states.end_at, excluded.end_at),
           quality = MIN(device_states.quality, excluded.quality)
         WHERE excluded.end_at > device_states.end_at OR excluded.quality < device_states.quality`,
      ).bind(...vals),
    );
  }

  // collection_gaps: 8 cols * 12 rows = 96 bind params
  for (const chunk of chunkArray(validGaps, 12)) {
    const placeholders = chunk
      .map(
        (_, i) =>
          `(?${i * 8 + 1}, ?${i * 8 + 2}, ?${i * 8 + 3}, ?${i * 8 + 4}, ?${i * 8 + 5}, ?${i * 8 + 6}, ?${i * 8 + 7}, ?${i * 8 + 8})`,
      )
      .join(",");
    const vals: unknown[] = [];
    for (const r of chunk) {
      vals.push(
        sourceMeta.source_no,
        r.start_at,
        r.record_id,
        r.end_at,
        r.stream_kind,
        r.reason,
        r.quality,
        r.is_continued,
      );
    }
    batchStmts.push(
      env.DB.prepare(
        `INSERT INTO collection_gaps
           (source_no, start_at, record_id, end_at, stream_kind, reason, quality, is_continued)
         VALUES ${placeholders}
         ON CONFLICT(source_no, start_at, record_id) DO UPDATE SET
           end_at = MAX(collection_gaps.end_at, excluded.end_at),
           quality = MIN(collection_gaps.quality, excluded.quality)
         WHERE excluded.end_at > collection_gaps.end_at OR excluded.quality < collection_gaps.quality`,
      ).bind(...vals),
    );
  }

  // Monotonic source_coverage updates + auto-resolve any active staleness health alerts for this source
  let maxCovered = 0;
  for (const cov of body.coverage ?? []) {
    maxCovered = Math.max(maxCovered, cov.through_at);
    batchStmts.push(
      env.DB.prepare(
        `INSERT INTO source_coverage (source_no, stream_kind, through_at, updated_at, status)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(source_no, stream_kind) DO UPDATE SET
           through_at = MAX(source_coverage.through_at, excluded.through_at),
           updated_at = excluded.updated_at,
           status = CASE WHEN excluded.through_at >= source_coverage.through_at THEN excluded.status ELSE source_coverage.status END
         WHERE excluded.through_at > source_coverage.through_at OR excluded.status != source_coverage.status`,
      ).bind(sourceMeta.source_no, cov.stream_kind, cov.through_at, nowMs, cov.status),
    );
  }

  if (maxCovered > 0) {
    batchStmts.push(
      env.DB.prepare(
        `UPDATE sources SET last_covered_at = MAX(COALESCE(last_covered_at, 0), ?2) WHERE source_no = ?1`,
      ).bind(sourceMeta.source_no, maxCovered),
      env.DB.prepare(
        `UPDATE health_alerts SET resolved_at = ?2 WHERE source_no = ?1 AND resolved_at IS NULL`,
      ).bind(sourceMeta.source_no, nowMs),
    );
  }
  batchStmts.push(
    env.DB.prepare(
      `UPDATE devices SET last_seen_at = MAX(last_seen_at, ?2) WHERE device_id = ?1`,
    ).bind(sourceMeta.device_id, nowMs),
    env.DB.prepare(`UPDATE api_credentials SET last_used_at = ?2 WHERE token_id = ?1`).bind(
      auth.tokenId,
      nowMs,
    ),
  );

  await env.DB.batch(batchStmts);

  const nextSyncAfterMs =
    body.sync_mode === "backfill" ? Number(env.BACKFILL_PACE_MS ?? "10000") : 0;

  return jsonResponse({
    batch_id: body.batch_id,
    status: "committed",
    committed_at: nowMs,
    accepted_count: acceptedCount,
    rejected,
    next_sync_after_ms: nextSyncAfterMs,
  });
}

async function resolveAppIds(
  db: D1Database,
  sessions: ValidatedAppSession[],
  nowMs: number,
): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (sessions.length === 0) return map;

  const unique = new Map<
    string,
    {
      tagBlob: Uint8Array;
      browserTagBlob: Uint8Array | null;
      encMetaBlob: Uint8Array | null;
      priority: number;
    }
  >();
  for (const s of sessions) {
    const prev = unique.get(s.app_tag_hex);
    if (!prev || s.name_priority > prev.priority || (!prev.encMetaBlob && s.enc_app_meta_blob)) {
      unique.set(s.app_tag_hex, {
        tagBlob: s.app_tag_blob,
        browserTagBlob: s.browser_tag_blob ?? prev?.browserTagBlob ?? null,
        encMetaBlob: s.enc_app_meta_blob ?? prev?.encMetaBlob ?? null,
        priority: prev ? Math.max(prev.priority, s.name_priority) : s.name_priority,
      });
    }
  }
  const entries = Array.from(unique.entries());

  const selectStmts = chunkArray(entries, 90).map((chunk) => {
    const ph = chunk.map((_, i) => `?${i + 1}`).join(",");
    return db
      .prepare(
        `SELECT app_id, app_tag, enc_ingest_meta, name_priority, browser_tag
         FROM apps WHERE app_tag IN (${ph})`,
      )
      .bind(...chunk.map(([, v]) => v.tagBlob));
  });
  const selectResults = await db.batch(selectStmts);
  const existingInfo = new Map<
    string,
    {
      id: number;
      encMeta: Uint8Array | null;
      priority: number;
      hasBrowserTag: boolean;
    }
  >();

  for (const res of selectResults) {
    for (const row of res.results as Array<{
      app_id: number;
      app_tag: unknown;
      enc_ingest_meta: unknown;
      name_priority: number;
      browser_tag: unknown;
    }>) {
      const tagBytes = blobToBytes(row.app_tag);
      if (!tagBytes) continue;
      const hex = bytesToHex(tagBytes);
      map.set(hex, row.app_id);
      existingInfo.set(hex, {
        id: row.app_id,
        encMeta: blobToBytes(row.enc_ingest_meta),
        priority: row.name_priority,
        hasBrowserTag: Boolean(blobToBytes(row.browser_tag)),
      });
    }
  }

  // Conditional UPSERT: never touches `updated_at` when `enc_user_meta IS NOT NULL` (preserves AEAD AAD binding!)
  const upsertStmts: D1PreparedStatement[] = [];
  const needResolve: Uint8Array[] = [];
  for (const [hex, info] of entries) {
    const ex = existingInfo.get(hex);
    const shouldUpsert =
      !ex ||
      (!ex.encMeta && info.encMetaBlob !== null) ||
      (!ex.hasBrowserTag && info.browserTagBlob !== null) ||
      info.priority > ex.priority ||
      (info.priority === ex.priority &&
        ex.priority < 2 &&
        info.encMetaBlob !== null &&
        !bytesEqual(info.encMetaBlob, ex.encMeta));

    if (shouldUpsert) {
      upsertStmts.push(
        db
          .prepare(
            `INSERT INTO apps (app_tag, browser_tag, enc_ingest_meta, name_priority, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(app_tag) DO UPDATE SET
               enc_ingest_meta = CASE
                 WHEN apps.enc_ingest_meta IS NULL OR excluded.name_priority >= apps.name_priority
                 THEN COALESCE(excluded.enc_ingest_meta, apps.enc_ingest_meta)
                 ELSE apps.enc_ingest_meta
               END,
               name_priority = MAX(apps.name_priority, excluded.name_priority),
               browser_tag = COALESCE(excluded.browser_tag, apps.browser_tag),
               updated_at = CASE
                 WHEN apps.enc_user_meta IS NULL THEN MAX(apps.updated_at, excluded.updated_at)
                 ELSE apps.updated_at
               END`,
          )
          .bind(info.tagBlob, info.browserTagBlob, info.encMetaBlob, info.priority, nowMs),
      );
      if (!ex) needResolve.push(info.tagBlob);
    }
  }

  if (upsertStmts.length > 0) {
    for (const chunk of chunkArray(needResolve, 90)) {
      const ph = chunk.map((_, i) => `?${i + 1}`).join(",");
      upsertStmts.push(
        db.prepare(`SELECT app_id, app_tag FROM apps WHERE app_tag IN (${ph})`).bind(...chunk),
      );
    }
    const resList = await db.batch(upsertStmts);
    for (const res of resList) {
      for (const row of res.results as Array<{ app_id?: number; app_tag?: unknown }>) {
        const tb = blobToBytes(row.app_tag);
        if (row.app_id && tb) {
          map.set(bytesToHex(tb), row.app_id);
        }
      }
    }
  }

  return map;
}

async function resolveAppTitleIds(
  db: D1Database,
  sessions: ValidatedAppSession[],
  appIdMap: Map<string, number>,
): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  const unique = new Map<
    string,
    {
      tagBlob: Uint8Array;
      appId: number;
      encTitleBlob: Uint8Array;
      bf: Bloom256;
      hasNewBf: boolean;
      pbitsBlob: Uint8Array | null;
    }
  >();

  for (const s of sessions) {
    if (!s.title_tag_hex || !s.title_tag_blob || !s.enc_window_title_blob) continue;
    const appId = appIdMap.get(s.app_tag_hex);
    if (!appId) continue;
    const prev = unique.get(s.title_tag_hex);
    const bf = s.title_bf ?? [0, 0, 0, 0, 0, 0, 0, 0];
    const hasBf = Boolean(s.title_bf && s.title_bf.some((w) => w !== 0));
    unique.set(s.title_tag_hex, {
      tagBlob: s.title_tag_blob,
      appId,
      encTitleBlob: s.enc_window_title_blob,
      bf: prev ? orBloom256(prev.bf, bf) : bf,
      hasNewBf: Boolean(prev?.hasNewBf || hasBf),
      pbitsBlob: mergePbitsBlobs(prev?.pbitsBlob ?? null, s.title_pbits_blob),
    });
  }
  if (unique.size === 0) return map;

  const entries = Array.from(unique.entries());
  const selectStmts = chunkArray(entries, 90).map((chunk) => {
    const ph = chunk.map((_, i) => `?${i + 1}`).join(",");
    return db
      .prepare(`SELECT title_id, title_tag, bf0, pbits FROM app_titles WHERE title_tag IN (${ph})`)
      .bind(...chunk.map(([, v]) => v.tagBlob));
  });
  const selectRes = await db.batch(selectStmts);
  const existing = new Map<string, { id: number; hasBf: boolean; pbits: Uint8Array | null }>();
  for (const res of selectRes) {
    for (const row of res.results as Array<{
      title_id: number;
      title_tag: unknown;
      bf0: number;
      pbits?: unknown;
    }>) {
      const tb = blobToBytes(row.title_tag);
      if (!tb) continue;
      const hex = bytesToHex(tb);
      map.set(hex, row.title_id);
      existing.set(hex, {
        id: row.title_id,
        hasBf: (row.bf0 ?? 0) !== 0,
        pbits: blobToBytes(row.pbits),
      });
    }
  }

  const upsertStmts: D1PreparedStatement[] = [];
  const needResolve: Uint8Array[] = [];
  for (const [hex, info] of entries) {
    const ex = existing.get(hex);
    if (!ex || (!ex.hasBf && info.hasNewBf) || (!ex.pbits && info.pbitsBlob)) {
      const mergedPbits = mergePbitsBlobs(ex?.pbits ?? null, info.pbitsBlob);
      upsertStmts.push(
        db
          .prepare(
            `INSERT INTO app_titles
               (title_tag, app_id, enc_title, bf0, bf1, bf2, bf3, bf4, bf5, bf6, bf7, pbits)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(title_tag) DO UPDATE SET
               bf0 = (app_titles.bf0 | excluded.bf0),
               bf1 = (app_titles.bf1 | excluded.bf1),
               bf2 = (app_titles.bf2 | excluded.bf2),
               bf3 = (app_titles.bf3 | excluded.bf3),
               bf4 = (app_titles.bf4 | excluded.bf4),
               bf5 = (app_titles.bf5 | excluded.bf5),
               bf6 = (app_titles.bf6 | excluded.bf6),
               bf7 = (app_titles.bf7 | excluded.bf7),
               pbits = COALESCE(excluded.pbits, app_titles.pbits)`,
          )
          .bind(
            info.tagBlob,
            info.appId,
            info.encTitleBlob,
            info.bf[0],
            info.bf[1],
            info.bf[2],
            info.bf[3],
            info.bf[4],
            info.bf[5],
            info.bf[6],
            info.bf[7],
            mergedPbits,
          ),
      );
      if (!ex) needResolve.push(info.tagBlob);
    }
  }

  if (upsertStmts.length > 0) {
    for (const chunk of chunkArray(needResolve, 90)) {
      const ph = chunk.map((_, i) => `?${i + 1}`).join(",");
      upsertStmts.push(
        db
          .prepare(`SELECT title_id, title_tag FROM app_titles WHERE title_tag IN (${ph})`)
          .bind(...chunk),
      );
    }
    const resList = await db.batch(upsertStmts);
    for (const res of resList) {
      for (const row of res.results as Array<{ title_id?: number; title_tag?: unknown }>) {
        const tb = blobToBytes(row.title_tag);
        if (row.title_id && tb) map.set(bytesToHex(tb), row.title_id);
      }
    }
  }

  return map;
}

async function resolvePageIds(
  db: D1Database,
  sessions: ValidatedWebSession[],
  visits: ValidatedWebVisit[],
): Promise<Map<string, { id: number; encTitle: Uint8Array | null }>> {
  const map = new Map<string, { id: number; encTitle: Uint8Array | null }>();
  const unique = new Map<
    string,
    {
      urlTagBlob: Uint8Array;
      domainTagBlob: Uint8Array;
      encUrlBlob: Uint8Array;
      encTitleBlob: Uint8Array | null;
      bf: Bloom256;
      hasBf: boolean;
      pbitsBlob: Uint8Array | null;
    }
  >();

  const accumulate = (item: {
    url_tag_hex: string;
    url_tag_blob: Uint8Array;
    domain_tag_blob: Uint8Array;
    enc_url_blob: Uint8Array;
    enc_title_blob: Uint8Array | null;
    bf: Bloom256 | null;
    pbits_blob: Uint8Array | null;
  }) => {
    const prev = unique.get(item.url_tag_hex);
    const bf = item.bf ?? [0, 0, 0, 0, 0, 0, 0, 0];
    const hasBf = Boolean(item.bf && item.bf.some((w) => w !== 0));
    unique.set(item.url_tag_hex, {
      urlTagBlob: item.url_tag_blob,
      domainTagBlob: item.domain_tag_blob,
      encUrlBlob: item.enc_url_blob,
      encTitleBlob: item.enc_title_blob ?? prev?.encTitleBlob ?? null,
      bf: prev ? orBloom256(prev.bf, bf) : bf,
      hasBf: Boolean(prev?.hasBf || hasBf),
      pbitsBlob: mergePbitsBlobs(prev?.pbitsBlob ?? null, item.pbits_blob),
    });
  };

  for (const s of sessions) accumulate(s);
  for (const v of visits) accumulate(v);
  if (unique.size === 0) return map;

  const entries = Array.from(unique.entries());
  const selectStmts = chunkArray(entries, 90).map((chunk) => {
    const ph = chunk.map((_, i) => `?${i + 1}`).join(",");
    return db
      .prepare(
        `SELECT page_id, url_tag, enc_title, bf0, pbits FROM web_pages WHERE url_tag IN (${ph})`,
      )
      .bind(...chunk.map(([, v]) => v.urlTagBlob));
  });
  const selectRes = await db.batch(selectStmts);
  const existing = new Map<
    string,
    {
      id: number;
      encTitle: Uint8Array | null;
      hasBf: boolean;
      pbits: Uint8Array | null;
    }
  >();

  for (const res of selectRes) {
    for (const row of res.results as Array<{
      page_id: number;
      url_tag: unknown;
      enc_title: unknown;
      bf0: number;
      pbits: unknown;
    }>) {
      const tb = blobToBytes(row.url_tag);
      if (!tb) continue;
      const hex = bytesToHex(tb);
      const encTitle = blobToBytes(row.enc_title);
      map.set(hex, { id: row.page_id, encTitle });
      existing.set(hex, {
        id: row.page_id,
        encTitle,
        hasBf: (row.bf0 ?? 0) !== 0,
        pbits: blobToBytes(row.pbits),
      });
    }
  }

  const upsertStmts: D1PreparedStatement[] = [];
  const needResolve: Uint8Array[] = [];
  for (const [hex, info] of entries) {
    const ex = existing.get(hex);
    const titleChanged =
      info.encTitleBlob !== null && !bytesEqual(info.encTitleBlob, ex?.encTitle ?? null);
    const shouldUpsert = !ex || titleChanged || (!ex.hasBf && info.hasBf);

    if (shouldUpsert) {
      const mergedPbits = mergePbitsBlobs(ex?.pbits ?? null, info.pbitsBlob);
      const nextEncTitle = info.encTitleBlob ?? ex?.encTitle ?? null;
      if (ex) {
        map.set(hex, { id: ex.id, encTitle: nextEncTitle });
      }
      upsertStmts.push(
        db
          .prepare(
            `INSERT INTO web_pages
               (url_tag, domain_tag, enc_url, enc_title, bf0, bf1, bf2, bf3, bf4, bf5, bf6, bf7, pbits)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(url_tag) DO UPDATE SET
               enc_title = COALESCE(excluded.enc_title, web_pages.enc_title),
               bf0 = (web_pages.bf0 | excluded.bf0),
               bf1 = (web_pages.bf1 | excluded.bf1),
               bf2 = (web_pages.bf2 | excluded.bf2),
               bf3 = (web_pages.bf3 | excluded.bf3),
               bf4 = (web_pages.bf4 | excluded.bf4),
               bf5 = (web_pages.bf5 | excluded.bf5),
               bf6 = (web_pages.bf6 | excluded.bf6),
               bf7 = (web_pages.bf7 | excluded.bf7),
               pbits = COALESCE(excluded.pbits, web_pages.pbits)`,
          )
          .bind(
            info.urlTagBlob,
            info.domainTagBlob,
            info.encUrlBlob,
            info.encTitleBlob,
            info.bf[0],
            info.bf[1],
            info.bf[2],
            info.bf[3],
            info.bf[4],
            info.bf[5],
            info.bf[6],
            info.bf[7],
            mergedPbits,
          ),
      );
      if (!ex) needResolve.push(info.urlTagBlob);
    }
  }

  if (upsertStmts.length > 0) {
    for (const chunk of chunkArray(needResolve, 90)) {
      const ph = chunk.map((_, i) => `?${i + 1}`).join(",");
      upsertStmts.push(
        db
          .prepare(`SELECT page_id, url_tag, enc_title FROM web_pages WHERE url_tag IN (${ph})`)
          .bind(...chunk),
      );
    }
    const resList = await db.batch(upsertStmts);
    for (const res of resList) {
      for (const row of res.results as Array<{
        page_id?: number;
        url_tag?: unknown;
        enc_title?: unknown;
      }>) {
        const tb = blobToBytes(row.url_tag);
        if (row.page_id && tb) {
          map.set(bytesToHex(tb), {
            id: row.page_id,
            encTitle: blobToBytes(row.enc_title),
          });
        }
      }
    }
  }
  return map;
}

function clampQuality(q: number | undefined): number {
  return q === 1 ? 1 : q === 2 ? 2 : 0;
}
