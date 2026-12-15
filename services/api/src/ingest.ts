import { type AuthContext, noteCredentialTouchInCache } from "./auth";
import {
  type Bloom256,
  type EncryptedAppIconPayload,
  type EncryptedIngestRecordPayload,
  type Env,
  LAZY_DICT_TOUCH_DAYS,
  MAX_ENC_ICON_META_BYTES,
  MAX_FUTURE_SKEW_MS,
  MAX_INTERVAL_MS,
  allocateMetaSequenceBlock,
  base64UrlToBytes,
  blobToBytes,
  bytesEqual,
  bytesToHex,
  chunkArray,
  encodeIdBlob,
  epochDayUtc,
  extractMaxD1SizeAfter,
  hexToBytes,
  jsonResponse,
  mergePbitsBlobs,
  normalizeBloom256,
  orBloom256,
  sha256Hex,
} from "./types";

const TOUCH_THROTTLE_MS = 3_600_000; // Only rewrite last_seen_at / last_used_at once per hour
const MAX_APP_ICONS_PER_BATCH = 24;

export interface SingleBatchItem {
  sync_mode?: "normal" | "backfill";
  batch_id: string;
  source_id: string;
  source_type?: "windows_os" | "browser_ext" | "android_usage";
  source_name?: string;
  browser_tag?: string | null;
  records: EncryptedIngestRecordPayload[];
  coverage?: Array<{ stream_kind: string; through_at: number; status: string }>;
  app_icons?: EncryptedAppIconPayload[];
}

interface EncryptedBatchEnvelope {
  schema_version: number;
  sync_mode?: "normal" | "backfill";
  // Single-source shape (/v1/ingest)
  batch_id?: string;
  source_id?: string;
  source_type?: "windows_os" | "browser_ext" | "android_usage";
  source_name?: string;
  browser_tag?: string | null;
  records?: EncryptedIngestRecordPayload[];
  coverage?: Array<{ stream_kind: string; through_at: number; status: string }>;
  app_icons?: EncryptedAppIconPayload[];
  // Multi-source coalesced shape (/v2/ingest)
  batches?: SingleBatchItem[];
}

interface ValidatedAppSession {
  record_id: string;
  record_id_blob: Uint8Array;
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
  record_id_blob: Uint8Array;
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
  record_id_blob: Uint8Array;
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

interface ValidatedAppIcon {
  app_tag_hex: string;
  app_tag_blob: Uint8Array;
  enc_icon_blob: Uint8Array;
  icon_updated_at: number;
}

interface BatchCommitResult {
  batch_id: string;
  status: "committed" | "already_committed";
  committed_at: number;
  accepted_count: number;
  icons_accepted_count: number;
  rejected: Array<{ record_id: string; code: string; message: string }>;
  next_sync_after_ms: number;
}

function validateAppIcons(
  raw: readonly EncryptedAppIconPayload[] | undefined,
  sourceType: string,
): ValidatedAppIcon[] {
  if (!Array.isArray(raw) || raw.length === 0 || sourceType === "browser_ext") {
    return [];
  }
  const byTag = new Map<string, ValidatedAppIcon>();
  for (const item of raw.slice(0, MAX_APP_ICONS_PER_BATCH)) {
    const tagBlob = typeof item.app_tag === "string" ? hexToBytes(item.app_tag, 16) : null;
    const encBlob =
      typeof item.enc_icon_meta === "string" ? base64UrlToBytes(item.enc_icon_meta) : null;
    const updatedAt = item.icon_updated_at;
    if (
      !tagBlob ||
      !encBlob ||
      encBlob.length < 17 ||
      encBlob.length > MAX_ENC_ICON_META_BYTES ||
      typeof updatedAt !== "number" ||
      !Number.isSafeInteger(updatedAt) ||
      updatedAt <= 0
    ) {
      continue;
    }
    const hex = bytesToHex(tagBlob);
    const prev = byTag.get(hex);
    if (!prev || updatedAt >= prev.icon_updated_at) {
      byTag.set(hex, {
        app_tag_hex: hex,
        app_tag_blob: tagBlob,
        enc_icon_blob: encBlob,
        icon_updated_at: updatedAt,
      });
    }
  }
  return Array.from(byTag.values());
}

export async function handleIngest(req: Request, env: Env, auth: AuthContext): Promise<Response> {
  const rawBody = await req.text();
  let body: EncryptedBatchEnvelope;
  try {
    body = JSON.parse(rawBody) as EncryptedBatchEnvelope;
  } catch {
    return jsonResponse({ error: "INVALID_JSON" }, 400);
  }

  if (body.schema_version !== 3) {
    return jsonResponse({ error: "UNSUPPORTED_SCHEMA_VERSION", expected: 3 }, 400);
  }
  if (auth.sourceNo === null || auth.deviceId === null) {
    return jsonResponse({ error: "SOURCE_MISMATCH" }, 403);
  }

  // Multi-source coalesced batch path (`POST /v2/ingest` with `batches: [...]`)
  if (Array.isArray(body.batches)) {
    if (body.batches.length === 0 || body.batches.length > 8) {
      return jsonResponse({ error: "INVALID_BATCH_LIST", max_batches: 8 }, 400);
    }
    const results: BatchCommitResult[] = [];
    for (let i = 0; i < body.batches.length; i++) {
      const sub = body.batches[i]!;
      if (!sub.batch_id || !sub.source_id || !Array.isArray(sub.records)) {
        return jsonResponse({ error: "INVALID_CONTRACT", index: i }, 400);
      }
      if (sub.records.length > 500) {
        return jsonResponse({ error: "BATCH_TOO_LARGE", max: 500, index: i }, 400);
      }
      const res = await processSingleSourceBatch(
        env,
        auth,
        {
          ...sub,
          sync_mode: sub.sync_mode ?? body.sync_mode,
        },
        () => JSON.stringify(sub),
        i === body.batches.length - 1,
      );
      if (res instanceof Response) return res;
      results.push(res);
    }
    const nextSyncAfterMs = results.reduce((m, r) => Math.max(m, r.next_sync_after_ms), 0);
    return jsonResponse({
      results,
      next_sync_after_ms: nextSyncAfterMs,
    });
  }

  // Single-source batch path (`POST /v1/ingest`)
  if (!body.batch_id || !body.source_id || !Array.isArray(body.records)) {
    return jsonResponse({ error: "INVALID_CONTRACT" }, 400);
  }
  if (body.records.length > 500) {
    return jsonResponse({ error: "BATCH_TOO_LARGE", max: 500 }, 400);
  }

  const res = await processSingleSourceBatch(
    env,
    auth,
    {
      sync_mode: body.sync_mode,
      batch_id: body.batch_id,
      source_id: body.source_id,
      source_type: body.source_type,
      source_name: body.source_name,
      browser_tag: body.browser_tag,
      records: body.records,
      coverage: body.coverage,
      app_icons: body.app_icons,
    },
    () => rawBody,
    true,
  );
  if (res instanceof Response) return res;
  return jsonResponse(res);
}

async function processSingleSourceBatch(
  env: Env,
  auth: AuthContext,
  body: SingleBatchItem,
  legacyPayload: () => string,
  allowCredentialTouch: boolean,
): Promise<BatchCommitResult | Response> {
  const nowMs = Date.now();
  const isDelegated = auth.sourceId !== body.source_id;
  const reqBrowserTagBlob =
    typeof body.browser_tag === "string" && body.browser_tag.trim()
      ? hexToBytes(body.browser_tag, 8)
      : null;

  let targetSourceNo = auth.sourceNo!;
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

  const batchIdBlob = encodeIdBlob(body.batch_id);
  const [sourceRes, existingBatchRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT s.source_no, s.device_id, s.source_type, s.browser_tag, s.created_at, s.archived_at,
              d.os, d.last_seen_at AS device_last_seen_at,
              EXISTS(SELECT 1 FROM health_alerts ha WHERE ha.source_no = s.source_no AND ha.resolved_at IS NULL) AS has_open_alert,
              EXISTS(
                SELECT 1 FROM health_alerts ha
                JOIN sources peer ON peer.source_no = ha.source_no
                WHERE ha.resolved_at IS NULL
                  AND ha.alert_key LIKE 'browser_cross_mismatch:%'
                  AND s.source_type = 'browser_ext'
                  AND peer.device_id = s.device_id
                  AND peer.source_type = 'browser_ext'
                  AND peer.browser_tag = COALESCE(s.browser_tag, ?2)
              ) AS has_open_browser_alert
       FROM sources s JOIN devices d ON d.device_id = s.device_id
       WHERE s.source_no = ?1`,
    ).bind(targetSourceNo, reqBrowserTagBlob),
    env.DB.prepare(
      `SELECT payload_hash, committed_at, accepted_count, rejected_count
       FROM ingest_batches WHERE batch_id = ?1`,
    ).bind(batchIdBlob),
  ]);

  const sourceMeta = sourceRes.results[0] as
    | {
        source_no: number;
        device_id: string;
        source_type: string;
        browser_tag: unknown;
        created_at: number;
        archived_at: number | null;
        os: string;
        device_last_seen_at: number;
        has_open_alert: number;
        has_open_browser_alert: number;
      }
    | undefined;
  if (!sourceMeta) {
    return jsonResponse({ error: "UNKNOWN_SOURCE" }, 404);
  }

  const validAppIcons = validateAppIcons(body.app_icons, sourceMeta.source_type);

  // A v2 request commits each source separately. On a lost ACK or a later
  // source failing, both clients rebuild coverage and may change sync_mode.
  // Bind retries to the original source and encrypted content, not those hints.
  const payloadHash = await sha256Hex(JSON.stringify({
    batch_id: body.batch_id,
    source_id: body.source_id,
    source_type: body.source_type,
    source_name: body.source_name,
    browser_tag: body.browser_tag,
    records: body.records,
    app_icons: body.app_icons,
  }));
  const existingBatch = existingBatchRes.results[0] as
    | { payload_hash: string; committed_at: number; accepted_count: number; rejected_count: number }
    | undefined;
  if (existingBatch) {
    if (existingBatch.payload_hash !== payloadHash &&
        existingBatch.payload_hash !== await sha256Hex(legacyPayload())) {
      return jsonResponse({ error: "BATCH_HASH_MISMATCH" }, 409);
    }
  }

  // A replay must include the same rejected IDs: clients verify the total
  // before clearing their queue. Revalidate only mixed/failed batches.
  const validationTime = existingBatch?.committed_at ?? nowMs;
  // Step 1: Validate zero-knowledge ciphertext/tag shapes and pre-coalesce intra-batch checkpoints
  const rejected: Array<{ record_id: string; code: string; message: string }> = [];
  const validAppMap = new Map<string, ValidatedAppSession>();
  const validWebSessMap = new Map<string, ValidatedWebSession>();
  const validWebVisitMap = new Map<string, ValidatedWebVisit>();
  const validStateMap = new Map<
    string,
    {
      record_id: string;
      record_id_blob: Uint8Array;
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
      record_id_blob: Uint8Array;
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

  const batchAppMetaByTag = new Map<string, { blob: Uint8Array; priority: number }>();
  const batchTitleCipherByTag = new Map<string, Uint8Array>();
  const batchUrlCipherByTag = new Map<string, Uint8Array>();

  for (const r of existingBatch?.rejected_count === 0 ? [] : body.records) {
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
        r.start_at > validationTime + MAX_FUTURE_SKEW_MS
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
        record_id_blob: prev?.record_id_blob ?? encodeIdBlob(r.record_id),
        app_tag_hex: appTagHex,
        app_tag_blob: appTagBlob,
        browser_tag_blob: btagBlob ?? prev?.browser_tag_blob ?? null,
        enc_app_meta_blob: keepName ? prev.enc_app_meta_blob : (encAppMetaBlob ?? prev?.enc_app_meta_blob ?? null),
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
        r.start_at > validationTime + MAX_FUTURE_SKEW_MS
      ) {
        rejected.push({
          record_id: r.record_id,
          code: "INVALID_WEB_SESSION",
          message: "invalid encrypted web_session payload or interval bounds",
        });
        continue;
      }

      batchUrlCipherByTag.set(urlTagHexPre, encUrlBlob);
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
        record_id_blob: prev?.record_id_blob ?? encodeIdBlob(r.record_id),
        url_tag_hex: urlTagHexPre,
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
        r.visited_at > validationTime + MAX_FUTURE_SKEW_MS
      ) {
        rejected.push({
          record_id: r.record_id,
          code: "INVALID_VISIT",
          message: "invalid encrypted web_visit",
        });
        continue;
      }

      batchUrlCipherByTag.set(urlTagHexPre, encUrlBlob);
      minTs = Math.min(minTs, r.visited_at);
      maxTs = Math.max(maxTs, r.visited_at);
      acceptedCount++;

      const bf = r.bf ? normalizeBloom256(r.bf) : null;
      const pbitsBlob = typeof r.pbits_b64 === "string" ? base64UrlToBytes(r.pbits_b64) : null;
      const browserVisitId = sourceMeta.source_type === "browser_ext" &&
        typeof r.origin_visit_id === "string" && /^\d+$/.test(r.origin_visit_id);
      const pk = browserVisitId
        ? `${r.visited_at}|${r.origin_visit_id}|${r.origin_kind ?? 0}|${urlTagHexPre}`
        : `${r.visited_at}|${r.record_id}`;
      const prev = validWebVisitMap.get(pk);
      validWebVisitMap.set(pk, {
        record_id: r.record_id,
        record_id_blob: prev?.record_id_blob ?? encodeIdBlob(r.record_id),
        url_tag_hex: urlTagHexPre,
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
        record_id_blob: prev?.record_id_blob ?? encodeIdBlob(r.record_id),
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
        record_id_blob: prev?.record_id_blob ?? encodeIdBlob(r.record_id),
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

  if (existingBatch) {
    return {
      batch_id: body.batch_id,
      status: "already_committed",
      committed_at: existingBatch.committed_at,
      accepted_count: existingBatch.accepted_count,
      icons_accepted_count: validAppIcons.length,
      rejected,
      next_sync_after_ms: 0,
    };
  }

  if (minTs === Number.MAX_SAFE_INTEGER) {
    minTs = nowMs;
    maxTs = nowMs;
  }

  const validAppSessions = Array.from(validAppMap.values());
  const validWebSessions = Array.from(validWebSessMap.values());
  const browserTag = sourceMeta.source_type === "browser_ext"
    ? blobToBytes(sourceMeta.browser_tag) ?? detectedBrowserTagBlob : null;
  const validWebVisits = Array.from(validWebVisitMap.values());
  if (browserTag && validWebVisits.length) {
    // Old hosts could upload the last 24 h under a fresh source ID. Discard
    // confirmed replays before they can overwrite newer dictionary titles.
    const times = new Set(validWebVisits.filter(v => v.visited_at <= sourceMeta.created_at &&
      v.origin_visit_id && /^\d+$/.test(v.origin_visit_id)).map(v => v.visited_at));
    if (times.size) {
      const queries = chunkArray([...times], 96).map(chunk => env.DB.prepare(
        `SELECT v.visited_at, v.origin_visit_id, v.origin_kind, hex(p.url_tag) AS tag
         FROM sources s JOIN web_visits v ON v.source_no=s.source_no
         JOIN web_pages p ON p.page_id=v.page_id
         WHERE s.device_id=?1 AND s.browser_tag=?2 AND s.source_type='browser_ext'
           AND s.source_no<>?3 AND v.visited_at IN (${chunk.map((_, i) => `?${i + 4}`).join(",")})`,
      ).bind(sourceMeta.device_id, browserTag, sourceMeta.source_no, ...chunk));
      type StoredVisit = { visited_at: number; origin_visit_id: string | null; origin_kind: number; tag: string };
      for (const result of await env.DB.batch<StoredVisit>(queries)) {
        for (const r of result.results) {
          if (typeof r.origin_visit_id === "string" && /^\d+$/.test(r.origin_visit_id)) {
            validWebVisitMap.delete(`${r.visited_at}|${r.origin_visit_id}|${r.origin_kind}|${String(r.tag).toLowerCase()}`);
          }
        }
      }
      validWebVisits.splice(0, validWebVisits.length, ...validWebVisitMap.values());
    }
  }
  const validDeviceStates = Array.from(validStateMap.values());
  const validGaps = Array.from(validGapMap.values());

  // Step 2: Zero-knowledge dictionary resolution with 7-day lazy `last_seen_day` touch
  const appIdMap = await resolveAppIds(env.DB, validAppSessions, nowMs);
  const titleIdMap = await resolveAppTitleIds(env.DB, validAppSessions, appIdMap);
  const pageInfoMap = await resolvePageIds(env.DB, validWebSessions, validWebVisits);
  const iconStartSeq =
    validAppIcons.length > 0 ? await allocateMetaSequenceBlock(env.DB, validAppIcons.length) : 0;

  // Step 3: Single atomic db.batch() commit respecting 100-bind-parameter limit
  const batchStmts: D1PreparedStatement[] = [];

  for (let i = 0; i < validAppIcons.length; i++) {
    const ic = validAppIcons[i]!;
    batchStmts.push(
      env.DB.prepare(
        `INSERT INTO apps (app_tag, enc_icon_meta, icon_updated_at, updated_at, meta_seq)
         VALUES (?1, ?2, ?3, 0, ?4)
         ON CONFLICT(app_tag) DO UPDATE SET
           enc_icon_meta = excluded.enc_icon_meta,
           icon_updated_at = excluded.icon_updated_at,
           meta_seq = excluded.meta_seq
         WHERE apps.icon_updated_at IS NULL
            OR excluded.icon_updated_at >= apps.icon_updated_at`,
      ).bind(ic.app_tag_blob, ic.enc_icon_blob, ic.icon_updated_at, iconStartSeq + i),
    );
  }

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
      batchIdBlob,
      sourceMeta.source_no,
      minTs,
      maxTs,
      payloadHash,
      nowMs,
      acceptedCount,
      rejected.length,
    ),
  );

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
        r.record_id_blob,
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
        r.record_id_blob,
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

  const visitStart = batchStmts.length;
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
        r.record_id_blob,
        pageInfo.id,
        dedupEncTitle,
        r.origin_kind,
        r.origin_visit_id,
      );
    }
    // Recheck in the write transaction in case another source committed
    // concurrently. idx_web_visits_page_time seeks the exact page and ms.
    const incoming = browserTag
      ? `SELECT * FROM (VALUES ${placeholders}) AS incoming
         WHERE NOT EXISTS (
           SELECT 1 FROM web_visits old
           JOIN sources prior ON prior.source_no=old.source_no
           JOIN sources current ON current.source_no=incoming.column1
           WHERE old.page_id=incoming.column4 AND old.visited_at=incoming.column2
             AND old.origin_kind=incoming.column6 AND old.origin_visit_id=incoming.column7
             AND incoming.column7<>'' AND incoming.column7 NOT GLOB '*[^0-9]*'
             AND prior.source_type='browser_ext' AND prior.device_id=current.device_id
             AND prior.browser_tag=current.browser_tag
             AND (old.source_no<>incoming.column1 OR old.record_id<>incoming.column3)
         )`
      : `VALUES ${placeholders}`;
    batchStmts.push(
      env.DB.prepare(
        `INSERT INTO web_visits
           (source_no, visited_at, record_id, page_id, enc_title, origin_kind, origin_visit_id)
         ${incoming}
         ON CONFLICT(source_no, visited_at, record_id) DO UPDATE SET
           enc_title = COALESCE(excluded.enc_title, web_visits.enc_title)
         WHERE web_visits.enc_title IS NULL AND excluded.enc_title IS NOT NULL`,
      ).bind(...vals),
    );
  }
  const visitEnd = batchStmts.length;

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
        r.record_id_blob,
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
        r.record_id_blob,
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
        `UPDATE sources
         SET last_covered_at = MAX(COALESCE(last_covered_at, 0), ?2),
             archived_at = NULL
         WHERE source_no = ?1`,
      ).bind(sourceMeta.source_no, maxCovered),
    );
    if (sourceMeta.has_open_alert) {
      batchStmts.push(
        env.DB.prepare(
          `UPDATE health_alerts SET resolved_at = ?2 WHERE source_no = ?1 AND resolved_at IS NULL`,
        ).bind(sourceMeta.source_no, nowMs),
      );
    }
    if (
      browserTag &&
      (sourceMeta.has_open_browser_alert ||
        (!blobToBytes(sourceMeta.browser_tag) && !reqBrowserTagBlob))
    ) {
      batchStmts.push(
        env.DB.prepare(
          `UPDATE health_alerts
           SET resolved_at = ?3
           WHERE resolved_at IS NULL
             AND alert_key LIKE 'browser_cross_mismatch:%'
             AND source_no IN (
               SELECT source_no FROM sources
               WHERE device_id = ?1
                 AND source_type = 'browser_ext'
                 AND browser_tag = ?2
             )`,
        ).bind(sourceMeta.device_id, browserTag, nowMs),
      );
    }
  }

  if (nowMs - (sourceMeta.device_last_seen_at ?? 0) >= TOUCH_THROTTLE_MS) {
    batchStmts.push(
      env.DB.prepare(
        `UPDATE devices SET last_seen_at = MAX(last_seen_at, ?2) WHERE device_id = ?1`,
      ).bind(sourceMeta.device_id, nowMs),
    );
  }

  if (
    allowCredentialTouch &&
    (auth.lastUsedAt === null || nowMs - auth.lastUsedAt >= TOUCH_THROTTLE_MS)
  ) {
    batchStmts.push(
      env.DB.prepare(`UPDATE api_credentials SET last_used_at = ?2 WHERE token_id = ?1`).bind(
        auth.tokenId,
        nowMs,
      ),
    );
    noteCredentialTouchInCache(env.DB, auth.tokenId, nowMs);
  }

  if (acceptedCount > 0) {
    batchStmts.push(
      env.DB.prepare(
        `UPDATE cloud_storage_state SET
           hot_app_sessions = hot_app_sessions + ?1,
           hot_web_sessions = hot_web_sessions + ?2,
           hot_web_visits = hot_web_visits + ?3,
           hot_device_states = hot_device_states + ?4,
           hot_collection_gaps = hot_collection_gaps + ?5,
           updated_at = ?6
         WHERE id = 1`,
      ).bind(
        validAppSessions.length,
        validWebSessions.length,
        validWebVisits.length,
        validDeviceStates.length,
        validGaps.length,
        nowMs,
      ),
    );
  }

  const commitResults = await env.DB.batch(batchStmts);
  const sizeAfter = extractMaxD1SizeAfter(commitResults);
  const written = commitResults.slice(visitStart, visitEnd)
    .reduce((n, res) => n + res.meta.changes, 0);
  const skipped = Math.max(0, validWebVisits.length - written);
  if (sizeAfter > 0 || skipped > 0) {
    await env.DB.prepare(
      `UPDATE cloud_storage_state SET d1_size_bytes = COALESCE(NULLIF(?1,0), d1_size_bytes),
       hot_web_visits=MAX(0,hot_web_visits-?2) WHERE id = 1`,
    )
      .bind(sizeAfter, skipped)
      .run();
  }

  const nextSyncAfterMs =
    body.sync_mode === "backfill" ? Number(env.BACKFILL_PACE_MS ?? "10000") : 0;

  return {
    batch_id: body.batch_id,
    status: "committed",
    committed_at: nowMs,
    accepted_count: acceptedCount,
    icons_accepted_count: validAppIcons.length,
    rejected,
    next_sync_after_ms: nextSyncAfterMs,
  };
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
      maxDay: number;
    }
  >();

  for (const s of sessions) {
    if (!s.title_tag_hex || !s.title_tag_blob || !s.enc_window_title_blob) continue;
    const appId = appIdMap.get(s.app_tag_hex);
    if (!appId) continue;
    const prev = unique.get(s.title_tag_hex);
    const bf = s.title_bf ?? [0, 0, 0, 0, 0, 0, 0, 0];
    const hasBf = Boolean(s.title_bf && s.title_bf.some((w) => w !== 0));
    const sDay = epochDayUtc(s.start_at);
    unique.set(s.title_tag_hex, {
      tagBlob: s.title_tag_blob,
      appId,
      encTitleBlob: s.enc_window_title_blob,
      bf: prev ? orBloom256(prev.bf, bf) : bf,
      hasNewBf: Boolean(prev?.hasNewBf || hasBf),
      pbitsBlob: mergePbitsBlobs(prev?.pbitsBlob ?? null, s.title_pbits_blob),
      maxDay: prev ? Math.max(prev.maxDay, sDay) : sDay,
    });
  }
  if (unique.size === 0) return map;

  const entries = Array.from(unique.entries());
  const selectStmts = chunkArray(entries, 90).map((chunk) => {
    const ph = chunk.map((_, i) => `?${i + 1}`).join(",");
    return db
      .prepare(
        `SELECT title_id, title_tag, bf0, bf1, bf2, bf3, bf4, bf5, bf6, bf7, pbits, last_seen_day
         FROM app_titles WHERE title_tag IN (${ph})`,
      )
      .bind(...chunk.map(([, v]) => v.tagBlob));
  });
  const selectRes = await db.batch(selectStmts);
  const existing = new Map<
    string,
    { id: number; hasBf: boolean; pbits: Uint8Array | null; lastSeenDay: number }
  >();
  for (const res of selectRes) {
    for (const row of res.results as Array<{
      title_id: number;
      title_tag: unknown;
      bf0: number;
      bf1: number;
      bf2: number;
      bf3: number;
      bf4: number;
      bf5: number;
      bf6: number;
      bf7: number;
      pbits?: unknown;
      last_seen_day?: number;
    }>) {
      const tb = blobToBytes(row.title_tag);
      if (!tb) continue;
      const hex = bytesToHex(tb);
      map.set(hex, row.title_id);
      const anyBf =
        ((row.bf0 ?? 0) |
          (row.bf1 ?? 0) |
          (row.bf2 ?? 0) |
          (row.bf3 ?? 0) |
          (row.bf4 ?? 0) |
          (row.bf5 ?? 0) |
          (row.bf6 ?? 0) |
          (row.bf7 ?? 0)) !==
        0;
      existing.set(hex, {
        id: row.title_id,
        hasBf: anyBf,
        pbits: blobToBytes(row.pbits),
        lastSeenDay: Number(row.last_seen_day ?? 0),
      });
    }
  }

  const upsertStmts: D1PreparedStatement[] = [];
  const needResolve: Uint8Array[] = [];
  for (const [hex, info] of entries) {
    const ex = existing.get(hex);
    const dayStale = ex ? info.maxDay - ex.lastSeenDay >= LAZY_DICT_TOUCH_DAYS : true;
    if (!ex || (!ex.hasBf && info.hasNewBf) || (!ex.pbits && info.pbitsBlob) || dayStale) {
      const mergedPbits = mergePbitsBlobs(ex?.pbits ?? null, info.pbitsBlob);
      upsertStmts.push(
        db
          .prepare(
            `INSERT INTO app_titles
               (title_tag, app_id, enc_title, bf0, bf1, bf2, bf3, bf4, bf5, bf6, bf7, pbits, last_seen_day)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(title_tag) DO UPDATE SET
               bf0 = (app_titles.bf0 | excluded.bf0),
               bf1 = (app_titles.bf1 | excluded.bf1),
               bf2 = (app_titles.bf2 | excluded.bf2),
               bf3 = (app_titles.bf3 | excluded.bf3),
               bf4 = (app_titles.bf4 | excluded.bf4),
               bf5 = (app_titles.bf5 | excluded.bf5),
               bf6 = (app_titles.bf6 | excluded.bf6),
               bf7 = (app_titles.bf7 | excluded.bf7),
               pbits = COALESCE(excluded.pbits, app_titles.pbits),
               last_seen_day = MAX(app_titles.last_seen_day, excluded.last_seen_day)`,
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
            info.maxDay,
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
      maxDay: number;
    }
  >();

  const accumulate = (
    item: {
      url_tag_hex: string;
      url_tag_blob: Uint8Array;
      domain_tag_blob: Uint8Array;
      enc_url_blob: Uint8Array;
      enc_title_blob: Uint8Array | null;
      bf: Bloom256 | null;
      pbits_blob: Uint8Array | null;
    },
    tsMs: number,
  ) => {
    const prev = unique.get(item.url_tag_hex);
    const bf = item.bf ?? [0, 0, 0, 0, 0, 0, 0, 0];
    const hasBf = Boolean(item.bf && item.bf.some((w) => w !== 0));
    const itemDay = epochDayUtc(tsMs);
    unique.set(item.url_tag_hex, {
      urlTagBlob: item.url_tag_blob,
      domainTagBlob: item.domain_tag_blob,
      encUrlBlob: item.enc_url_blob,
      encTitleBlob: item.enc_title_blob ?? prev?.encTitleBlob ?? null,
      bf: prev ? orBloom256(prev.bf, bf) : bf,
      hasBf: Boolean(prev?.hasBf || hasBf),
      pbitsBlob: mergePbitsBlobs(prev?.pbitsBlob ?? null, item.pbits_blob),
      maxDay: prev ? Math.max(prev.maxDay, itemDay) : itemDay,
    });
  };

  for (const s of sessions) accumulate(s, s.start_at);
  for (const v of visits) accumulate(v, v.visited_at);
  if (unique.size === 0) return map;

  const entries = Array.from(unique.entries());
  const selectStmts = chunkArray(entries, 90).map((chunk) => {
    const ph = chunk.map((_, i) => `?${i + 1}`).join(",");
    return db
      .prepare(
        `SELECT page_id, url_tag, enc_title, bf0, bf1, bf2, bf3, bf4, bf5, bf6, bf7, pbits, last_seen_day
         FROM web_pages WHERE url_tag IN (${ph})`,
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
      lastSeenDay: number;
    }
  >();

  for (const res of selectRes) {
    for (const row of res.results as Array<{
      page_id: number;
      url_tag: unknown;
      enc_title: unknown;
      bf0: number;
      bf1: number;
      bf2: number;
      bf3: number;
      bf4: number;
      bf5: number;
      bf6: number;
      bf7: number;
      pbits: unknown;
      last_seen_day?: number;
    }>) {
      const tb = blobToBytes(row.url_tag);
      if (!tb) continue;
      const hex = bytesToHex(tb);
      const encTitle = blobToBytes(row.enc_title);
      map.set(hex, { id: row.page_id, encTitle });
      const anyBf =
        ((row.bf0 ?? 0) |
          (row.bf1 ?? 0) |
          (row.bf2 ?? 0) |
          (row.bf3 ?? 0) |
          (row.bf4 ?? 0) |
          (row.bf5 ?? 0) |
          (row.bf6 ?? 0) |
          (row.bf7 ?? 0)) !==
        0;
      existing.set(hex, {
        id: row.page_id,
        encTitle,
        hasBf: anyBf,
        pbits: blobToBytes(row.pbits),
        lastSeenDay: Number(row.last_seen_day ?? 0),
      });
    }
  }

  const upsertStmts: D1PreparedStatement[] = [];
  const needResolve: Uint8Array[] = [];
  for (const [hex, info] of entries) {
    const ex = existing.get(hex);
    const titleChanged =
      info.encTitleBlob !== null && !bytesEqual(info.encTitleBlob, ex?.encTitle ?? null);
    const dayStale = ex ? info.maxDay - ex.lastSeenDay >= LAZY_DICT_TOUCH_DAYS : true;
    const shouldUpsert = !ex || titleChanged || (!ex.hasBf && info.hasBf) || dayStale;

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
               (url_tag, domain_tag, enc_url, enc_title, bf0, bf1, bf2, bf3, bf4, bf5, bf6, bf7, pbits, last_seen_day)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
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
               pbits = COALESCE(excluded.pbits, web_pages.pbits),
               last_seen_day = MAX(web_pages.last_seen_day, excluded.last_seen_day)`,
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
            info.maxDay,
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
