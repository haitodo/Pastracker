package dev.pastracker.android.collector

import android.content.Context
import android.os.UserManager
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import dev.pastracker.android.PastrackerApplication
import dev.pastracker.android.core.KeystoreVault
import dev.pastracker.android.core.NativeBridge
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * 6h Sans-I/O Zero-Knowledge E2EE Bidirectional Cloud Sync Worker using Android 17 platform TLS via OkHttp:
 * 1. Encrypts & pushes Android 17 UsageEvents batches (`POST /v1/ingest` with `pst_ing_*` & `AES-256-GCM-SIV`)
 * 2. Encrypts & pushes local metadata (`POST /v1/sync/push-meta` with `pst_app_*`)
 * 3. Pulls & decrypts Windows PC + PC Browser records, categories & metadata (`GET /v1/sync/pull`)
 */
class CloudSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val um = applicationContext.getSystemService(UserManager::class.java)
        if (um != null && !um.isUserUnlocked) return Result.retry()

        UsageCollectWorker.harvestNow(applicationContext)
        val res = syncNowDetailed(applicationContext)
        return if (res.ok) Result.success() else Result.retry()
    }

    data class SyncSummary(
        val ok: Boolean,
        val pushedRecords: Int = 0,
        val pushedMeta: Int = 0,
        val pulledRecords: Int = 0,
        val message: String = "",
    )

    companion object {
        const val SECRET_E2EE_MASTER_KEY = "e2ee_master_key"
        const val SECRET_CF_ANALYTICS_TOKEN = "cf_analytics_token"
        private const val CF_GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql"
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
        private val httpClient: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .connectTimeout(20, TimeUnit.SECONDS)
                .readTimeout(30, TimeUnit.SECONDS)
                .writeTimeout(30, TimeUnit.SECONDS)
                .build()
        }

        fun loadOrInitMasterKey(context: Context): String {
            val existing = KeystoreVault.loadSecret(context, SECRET_E2EE_MASTER_KEY)?.takeIf { it.isNotBlank() }
            if (existing != null) return existing
            val generated = NativeBridge.nativeGenerateMasterKey()
            KeystoreVault.saveSecret(context, SECRET_E2EE_MASTER_KEY, generated)
            return generated
        }

        fun syncNow(context: Context): Boolean = syncNowDetailed(context).ok

        @Synchronized
        fun syncNowDetailed(context: Context): SyncSummary {
            val prefs = context.getSharedPreferences("pastracker_ce_prefs", Context.MODE_PRIVATE)
            val rawEndpoint = prefs.getString("ingest_endpoint", null)?.takeIf { it.isNotBlank() }
                ?: return SyncSummary(ok = true, message = "同期先 URL 未設定")

            val baseUrl = NativeBridge.nativeNormalizeCloudBaseUrl(rawEndpoint)
            if (baseUrl.isEmpty()) {
                return SyncSummary(ok = false, message = "同期先 URL の形式が正しくありません")
            }

            val ingestToken = KeystoreVault.loadSecret(context, "ingest_token")?.takeIf { it.isNotBlank() }
            val appSyncToken = KeystoreVault.loadSecret(context, "app_sync_token")?.takeIf { it.isNotBlank() }
            if (ingestToken == null && appSyncToken == null) {
                return SyncSummary(ok = true, message = "トークン未設定")
            }

            val masterKey = loadOrInitMasterKey(context)
            if (NativeBridge.nativeGetMasterKeyId(masterKey).isEmpty()) {
                return SyncSummary(ok = false, message = "E2EE マスターキーの形式が不正です")
            }

            val dbPath = PastrackerApplication.dbPath(context)
            val sourceId = PastrackerApplication.sourceId(context)
            var pushedRecords = 0
            var pushedMeta = 0
            var pulledRecords = 0

            return runCatching {
                // 1. Encrypt & push pending Android usage batches (`POST /v1/ingest`)
                if (ingestToken != null) {
                    for (page in 0 until 15) {
                        val nowMs = System.currentTimeMillis()
                        val preparedJson = NativeBridge.nativePrepareSyncBatchJson(dbPath, sourceId, masterKey, nowMs)
                        if (preparedJson.isEmpty()) break

                        val prepared = JSONObject(preparedJson)
                        val batchId = prepared.getString("batch_id")
                        val recordCount = prepared.getInt("record_count")
                        val bodyJson = prepared.getString("body_json")

                        val req = Request.Builder()
                            .url("$baseUrl/v1/ingest")
                            .header("Authorization", "Bearer $ingestToken")
                            .post(bodyJson.toRequestBody(JSON_MEDIA))
                            .build()

                        val ackOk = httpClient.newCall(req).execute().use { resp ->
                            if (!resp.isSuccessful) return SyncSummary(ok = false, message = "送信エラー HTTP ${resp.code}")
                            val respText = resp.body?.string() ?: return SyncSummary(ok = false, message = "応答が空です")
                            val ackObj = runCatching { JSONObject(respText) }.getOrNull()
                            if (ackObj != null) {
                                pushedRecords += ackObj.optInt("accepted_count", 0)
                            }
                            NativeBridge.nativeApplySyncAck(
                                dbPath,
                                batchId,
                                recordCount,
                                respText,
                                System.currentTimeMillis(),
                            )
                        }
                        if (!ackOk) return SyncSummary(ok = false, message = "バッチ ACK 検証失敗")
                    }

                    // 1b. Push any unsynced encrypted Android app icons via the same write-only endpoint
                    for (iconPage in 0 until 10) {
                        val iconPrepRaw = NativeBridge.nativePrepareIconIngestBatchJson(dbPath, sourceId, masterKey)
                        if (iconPrepRaw.isEmpty()) break
                        val iconPrep = JSONObject(iconPrepRaw)
                        val iconBatchId = iconPrep.getString("batch_id")
                        val syncedIconsJson = iconPrep.getJSONArray("synced_icons").toString()
                        val iconBodyJson = iconPrep.getString("body_json")

                        val iconReq = Request.Builder()
                            .url("$baseUrl/v1/ingest")
                            .header("Authorization", "Bearer $ingestToken")
                            .post(iconBodyJson.toRequestBody(JSON_MEDIA))
                            .build()

                        val marked = runCatching {
                            httpClient.newCall(iconReq).execute().use { resp ->
                                if (!resp.isSuccessful) return@use 0
                                val respText = resp.body?.string().orEmpty()
                                NativeBridge.nativeApplyIconIngestAck(
                                    dbPath,
                                    iconBatchId,
                                    syncedIconsJson,
                                    respText,
                                )
                            }
                        }.getOrDefault(0)
                        if (marked <= 0) break
                    }
                }

                // 2. Zero-knowledge metadata push & multi-device pull (`pst_app_*`)
                if (appSyncToken != null) {
                    for (metaPage in 0 until 10) {
                        val metaPrepRaw = NativeBridge.nativePrepareMetaPushJson(dbPath, masterKey)
                        if (metaPrepRaw.isEmpty()) break
                        val metaPrep = JSONObject(metaPrepRaw)
                        val keysArr = metaPrep.getJSONArray("mutation_keys")
                        val iconsArr = metaPrep.optJSONArray("synced_icons") ?: org.json.JSONArray()
                        val keysJson = keysArr.toString()
                        val iconsJson = iconsArr.toString()
                        val count = keysArr.length()
                        val bodyJson = metaPrep.getString("body_json")

                        val metaReq = Request.Builder()
                            .url("$baseUrl/v1/sync/push-meta")
                            .header("Authorization", "Bearer $appSyncToken")
                            .post(bodyJson.toRequestBody(JSON_MEDIA))
                            .build()

                        val applied = httpClient.newCall(metaReq).execute().use { resp ->
                            if (!resp.isSuccessful) return SyncSummary(ok = false, message = "設定同期 HTTP ${resp.code}")
                            val respText = resp.body?.string().orEmpty()
                            NativeBridge.nativeApplyMetaPushAckWithIcons(dbPath, keysJson, iconsJson, respText)
                        }
                        if (applied <= 0) break
                        pushedMeta += count
                        if (iconsArr.length() == 0) break
                    }

                    for (page in 0 until 10) {
                        val pullUrl = NativeBridge.nativeBuildPullUrl(dbPath, baseUrl, sourceId)
                        if (pullUrl.isEmpty()) break
                        val pullReq = Request.Builder()
                            .url(pullUrl)
                            .header("Authorization", "Bearer $appSyncToken")
                            .get()
                            .build()

                        val hasMore = httpClient.newCall(pullReq).execute().use { resp ->
                            if (!resp.isSuccessful) return SyncSummary(ok = false, message = "受信エラー HTTP ${resp.code}")
                            val deltaText = resp.body?.string() ?: return SyncSummary(ok = false, message = "受信データが空です")
                            val summaryRaw = NativeBridge.nativeApplyPullDeltaJson(
                                dbPath,
                                masterKey,
                                deltaText,
                                System.currentTimeMillis(),
                            )
                            if (summaryRaw.isEmpty()) {
                                return SyncSummary(ok = false, message = "E2EE 復号失敗（PC と共通のマスターキーを確認してください）")
                            }
                            val summary = JSONObject(summaryRaw)
                            pulledRecords += summary.optInt("records_applied", 0)
                            summary.optBoolean("has_more_batches", false)
                        }
                        if (!hasMore) break
                    }
                }

                // Piggyback zero-cost Cloudflare GraphQL Analytics refresh if configured
                runCatching { fetchCloudflareUsageReport(context, forceRefresh = false) }

                val msg = buildList {
                    add("送信 ${pushedRecords}件")
                    if (pushedMeta > 0) add("設定 ${pushedMeta}件")
                    if (appSyncToken != null) add("受信 ${pulledRecords}件")
                }.joinToString(" / ")

                SyncSummary(
                    ok = true,
                    pushedRecords = pushedRecords,
                    pushedMeta = pushedMeta,
                    pulledRecords = pulledRecords,
                    message = "E2EE 同期完了: $msg",
                )
            }.getOrElse { err ->
                SyncSummary(ok = false, message = "通信失敗: ${err.message ?: "ネットワークエラー"}")
            }
        }

        /**
         * Hybrid Zero-Knowledge History Search (Web pages + PC App window titles):
         * - 30-day range: instant <2ms local SQLite search with 0 network bytes.
         * - 90-day / All-time (`days <= 0` or `days > 30`): queries `GET /v1/history/search` using
         *   2-tier Keyed Bloom Filter via Android 17 OkHttp (ECH/CT) and merges with local unsynced cache.
         */
        fun searchHistory(
            context: Context,
            query: String,
            kind: String,
            days: Int,
            dayCutoffHour: Int,
        ): JSONObject {
            val nowMs = System.currentTimeMillis()
            val dbPath = PastrackerApplication.dbPath(context)
            val useCloud = days <= 0 || days > 30
            if (!useCloud) {
                return runCatching {
                    JSONObject(
                        NativeBridge.nativeSearchUnifiedHistoryLocalJson(
                            dbPath,
                            query,
                            kind,
                            days,
                            dayCutoffHour,
                            nowMs,
                        ),
                    )
                }.getOrElse { JSONObject().put("items", org.json.JSONArray()).put("r2_partitions_scanned", 0) }
            }

            val prefs = context.getSharedPreferences("pastracker_ce_prefs", Context.MODE_PRIVATE)
            val rawEndpoint = prefs.getString("ingest_endpoint", null)?.takeIf { it.isNotBlank() }
            val appSyncToken = KeystoreVault.loadSecret(context, "app_sync_token")?.takeIf { it.isNotBlank() }
            if (rawEndpoint == null || appSyncToken == null) {
                return runCatching {
                    JSONObject(
                        NativeBridge.nativeSearchUnifiedHistoryLocalJson(
                            dbPath,
                            query,
                            kind,
                            days,
                            dayCutoffHour,
                            nowMs,
                        ),
                    )
                }.getOrElse { JSONObject().put("items", org.json.JSONArray()).put("r2_partitions_scanned", 0) }
            }

            val baseUrl = NativeBridge.nativeNormalizeCloudBaseUrl(rawEndpoint)
            val masterKey = loadOrInitMasterKey(context)
            val fromMs = if (days <= 0) 0L else nowMs - days.coerceIn(1, 3650).toLong() * 86_400_000L
            val toMs = nowMs + 60_000L
            val searchUrl = NativeBridge.nativeBuildCloudHistorySearchUrl(
                masterKey,
                rawEndpoint,
                fromMs,
                toMs,
                kind,
                query,
                160,
            )
            if (baseUrl.isEmpty() || searchUrl.isEmpty()) {
                return runCatching {
                    JSONObject(
                        NativeBridge.nativeSearchUnifiedHistoryLocalJson(
                            dbPath,
                            query,
                            kind,
                            days,
                            dayCutoffHour,
                            nowMs,
                        ),
                    )
                }.getOrElse { JSONObject().put("items", org.json.JSONArray()).put("r2_partitions_scanned", 0) }
            }

            return runCatching {
                val req = Request.Builder()
                    .url(searchUrl)
                    .header("Authorization", "Bearer $appSyncToken")
                    .get()
                    .build()
                val respBody = httpClient.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) null else resp.body?.string()
                }
                if (respBody.isNullOrEmpty()) {
                    JSONObject(
                        NativeBridge.nativeSearchUnifiedHistoryLocalJson(
                            dbPath,
                            query,
                            kind,
                            days,
                            dayCutoffHour,
                            nowMs,
                        ),
                    )
                } else {
                    // Stream & cache cold PSTA v1 blobs into 32 MB local SQLite LRU cache (0 ms Worker CPU!)
                    val manifestsArr = runCatching { JSONObject(respBody).optJSONArray("matched_manifests") }.getOrNull()
                    if (manifestsArr != null) {
                        for (i in 0 until manifestsArr.length()) {
                            val m = manifestsArr.optJSONObject(i) ?: continue
                            val mid = m.optString("manifest_id", "")
                            val sha = m.optString("sha256_hex", "")
                            if (mid.isEmpty()) continue
                            if (!NativeBridge.nativeHasCachedPstaBlob(dbPath, mid, sha, nowMs)) {
                                val encMid = java.net.URLEncoder.encode(mid, "UTF-8")
                                val blobReq = Request.Builder()
                                    .url("$baseUrl/v1/archive/blob/$encMid")
                                    .header("Authorization", "Bearer $appSyncToken")
                                    .get()
                                    .build()
                                httpClient.newCall(blobReq).execute().use { bResp ->
                                    if (bResp.isSuccessful) {
                                        val bytes = bResp.body?.bytes()
                                        if (bytes != null && bytes.isNotEmpty()) {
                                            NativeBridge.nativePutCachedPstaBlob(dbPath, mid, sha, bytes, nowMs)
                                        }
                                    }
                                }
                            }
                        }
                    }

                    JSONObject(
                        NativeBridge.nativeMergeCloudHistoryWithCachedPstaJson(
                            dbPath,
                            masterKey,
                            respBody,
                            fromMs,
                            toMs,
                            kind,
                            query,
                            dayCutoffHour,
                            160,
                            nowMs,
                        ),
                    )
                }
            }.getOrElse {
                runCatching {
                    JSONObject(
                        NativeBridge.nativeSearchUnifiedHistoryLocalJson(
                            dbPath,
                            query,
                            kind,
                            days,
                            dayCutoffHour,
                            nowMs,
                        ),
                    )
                }.getOrElse { JSONObject().put("items", org.json.JSONArray()).put("r2_partitions_scanned", 0) }
            }
        }

        fun getCachedCloudflareUsageReport(context: Context): JSONObject {
            val dbPath = PastrackerApplication.dbPath(context)
            val hasTok = !KeystoreVault.loadSecret(context, SECRET_CF_ANALYTICS_TOKEN).isNullOrBlank()
            val nowMs = System.currentTimeMillis()
            return runCatching {
                JSONObject(NativeBridge.nativeGetCachedCfUsageReportJson(dbPath, hasTok, nowMs))
            }.getOrElse { JSONObject() }
        }

        fun fetchCloudflareUsageReport(context: Context, forceRefresh: Boolean): JSONObject {
            val dbPath = PastrackerApplication.dbPath(context)
            val nowMs = System.currentTimeMillis()
            val token = KeystoreVault.loadSecret(context, SECRET_CF_ANALYTICS_TOKEN)?.trim()?.takeIf { it.isNotEmpty() }
            val cfg = runCatching {
                JSONObject(NativeBridge.nativeGetCfMonitorConfigJson(dbPath, token != null))
            }.getOrNull()
            val accountId = cfg?.optString("account_id", "")?.trim().orEmpty()

            if (token == null || accountId.isEmpty()) {
                return getCachedCloudflareUsageReport(context)
            }
            if (!forceRefresh && !NativeBridge.nativeShouldRefreshCfUsage(dbPath, nowMs)) {
                return getCachedCloudflareUsageReport(context)
            }

            val gqlReqBody = NativeBridge.nativeBuildCfGraphqlRequestJson(accountId, nowMs)
            if (gqlReqBody.isEmpty()) {
                return getCachedCloudflareUsageReport(context)
            }

            return runCatching {
                val req = Request.Builder()
                    .url(CF_GRAPHQL_ENDPOINT)
                    .header("Authorization", "Bearer $token")
                    .post(gqlReqBody.toRequestBody(JSON_MEDIA))
                    .build()
                httpClient.newCall(req).execute().use { resp ->
                    val body = resp.body?.string().orEmpty()
                    if (resp.isSuccessful && body.isNotEmpty()) {
                        val applied = NativeBridge.nativeApplyCfGraphqlResponseJson(dbPath, body, true, nowMs)
                        if (applied.isNotEmpty()) JSONObject(applied) else getCachedCloudflareUsageReport(context)
                    } else {
                        getCachedCloudflareUsageReport(context)
                    }
                }
            }.getOrElse { getCachedCloudflareUsageReport(context) }
        }
    }
}
