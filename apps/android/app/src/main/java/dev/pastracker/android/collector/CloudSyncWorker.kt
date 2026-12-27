package dev.pastracker.android.collector

import android.app.KeyguardManager
import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.UserManager
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import dev.pastracker.android.PastrackerApplication
import dev.pastracker.android.core.KeystoreVault
import dev.pastracker.android.core.NativeBridge
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock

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
        // KeystoreVault requires an unlocked device; retry after unlock instead
        // of mistaking locked-screen decryption failure for unconfigured tokens.
        val km = applicationContext.getSystemService(KeyguardManager::class.java)
        if (km != null && km.isDeviceLocked) return Result.retry()

        val res = withContext(Dispatchers.IO) { syncAutomatically(applicationContext) }
        return if (res.ok || res.skipped || res.deferred) Result.success() else Result.retry()
    }

    data class SyncSummary(
        val ok: Boolean,
        val skipped: Boolean = false,
        val deferred: Boolean = false,
        val pushedRecords: Int = 0,
        val pushedMeta: Int = 0,
        val pulledRecords: Int = 0,
        val message: String = "",
    )

    companion object {
        private val syncLock = ReentrantLock()
        private val autoRevision = MutableStateFlow(0)
        internal val automaticUpdates = autoRevision.asStateFlow()
        private val quotaRevision = MutableStateFlow(0)
        internal val quotaUpdates = quotaRevision.asStateFlow()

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

        @Synchronized
        fun loadOrInitMasterKey(context: Context): String {
            val existing = KeystoreVault.loadSecret(context, SECRET_E2EE_MASTER_KEY)?.takeIf { it.isNotBlank() }
            if (existing != null) return existing
            val generated = NativeBridge.nativeGenerateMasterKey()
            KeystoreVault.saveSecret(context, SECRET_E2EE_MASTER_KEY, generated)
            return generated
        }

        fun syncNow(context: Context): Boolean = syncNowDetailed(context).ok

        fun syncNowDetailed(context: Context, replayIcons: Boolean = false): SyncSummary =
            runSync(context, automatic = false, replayIcons = replayIcons)

        internal fun syncAutomatically(context: Context): SyncSummary =
            runSync(context, automatic = true, replayIcons = false)

        private fun runSync(context: Context, automatic: Boolean, replayIcons: Boolean): SyncSummary {
            // All entry points use the same lock. Never queue a second foreground
            // request behind a running manual sync or WorkManager job.
            if (automatic) {
                if (!syncLock.tryLock()) return SyncSummary(false, message = "同期中")
            } else {
                syncLock.lock()
            }
            return try {
                syncLocked(context, automatic, replayIcons)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                SyncSummary(false, message = "同期の準備または保存に失敗しました")
            } finally {
                syncLock.unlock()
            }
        }

        private fun syncLocked(context: Context, automatic: Boolean, replayIcons: Boolean): SyncSummary {
            val prefs = context.getSharedPreferences("pastracker_ce_prefs", Context.MODE_PRIVATE)
            val rawEndpoint = prefs.getString("ingest_endpoint", null)?.takeIf { it.isNotBlank() }
                ?: return SyncSummary(ok = false, skipped = true, message = "同期先 URL 未設定")

            val baseUrl = NativeBridge.nativeNormalizeCloudBaseUrl(rawEndpoint)
            if (baseUrl.isEmpty()) {
                return SyncSummary(ok = false, message = "同期先 URL の形式が正しくありません")
            }

            val ingestToken = KeystoreVault.loadSecret(context, "ingest_token")?.takeIf { it.isNotBlank() }
            val appSyncToken = KeystoreVault.loadSecret(context, "app_sync_token")?.takeIf { it.isNotBlank() }
            if (replayIcons && appSyncToken == null) {
                return SyncSummary(ok = false, message = "画像の受信にはアプリ同期トークンが必要です")
            }
            if (ingestToken == null && appSyncToken == null) {
                return SyncSummary(ok = false, skipped = true, message = "トークン未設定")
            }

            // A successful write-only sync cannot suppress a newly enabled pull.
            val target = "$baseUrl|${ingestToken != null}|${appSyncToken != null}"
            val timing = context.getSharedPreferences("pastracker_sync_timing", Context.MODE_PRIVATE)
            val sameTarget = timing.getString("target", null) == target
            if (automatic) {
                if (sameTarget) {
                    val decision = autoSyncDecision(
                        System.currentTimeMillis(),
                        timing.getLong("success", 0),
                        timing.getLong("failure", 0),
                    )
                    when (decision) {
                        AutoSyncDecision.FRESH -> return SyncSummary(false, skipped = true, message = "同期済み")
                        AutoSyncDecision.RETRY_LATER -> return SyncSummary(false, message = "再試行待ち")
                        AutoSyncDecision.RUN -> Unit
                    }
                }
                val cm = context.getSystemService(ConnectivityManager::class.java)
                val caps = cm?.getNetworkCapabilities(cm.activeNetwork)
                if (caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) != true) {
                    return SyncSummary(false, message = "ネットワーク未接続")
                }
            }

            var success = false
            val summary = try {
                if (automatic) UsageCollectWorker.harvestNow(context)
                syncConfigured(context, baseUrl, ingestToken, appSyncToken, replayIcons).also {
                    success = it.ok
                }
            } finally {
                val editor = timing.edit()
                if (!sameTarget) editor.clear()
                if (success) editor.remove("failure")
                editor.putString("target", target)
                    .putLong(if (success) "success" else "failure", System.currentTimeMillis())
                    .apply()
            }
            // Even a partial pull can commit new rows. Don't wait for diagnostics
            // before notifying visible screens. Budget holds still need up-to-date diagnostics.
            if (automatic) autoRevision.update { it + 1 }
            if (summary.ok || !automatic || summary.deferred) runCatching {
                fetchCloudflareUsageReport(context, forceRefresh = false)
                quotaRevision.update { it + 1 }
            }
            return summary
        }

        private fun syncConfigured(
            context: Context,
            baseUrl: String,
            ingestToken: String?,
            appSyncToken: String?,
            replayIcons: Boolean,
        ): SyncSummary {
            val masterKey = loadOrInitMasterKey(context)
            if (NativeBridge.nativeGetMasterKeyId(masterKey).isEmpty()) {
                return SyncSummary(ok = false, message = "E2EE マスターキーの形式が不正です")
            }

            val dbPath = PastrackerApplication.dbPath(context)
            val sourceId = PastrackerApplication.sourceId(context)
            UsageCollectWorker.backfillIcons(context, dbPath, sourceId)
            val holds = context.getSharedPreferences("pastracker_quota", Context.MODE_PRIVATE)
            // Read an existing sample only. Do not contact Analytics before a sync.
            val usage = runCatching { getCachedCloudflareUsageReport(context) }.getOrNull()
            val dailyReset = usage?.optLong("next_daily_reset_at") ?: 0L
            val metrics = usage?.optJSONArray("metrics")
            val writes = (0 until (metrics?.length() ?: 0)).asSequence()
                .mapNotNull { metrics?.optJSONObject(it) }
                .firstOrNull { it.optString("id") == "d1_rows_written" }
                ?.optLong("account_used") ?: 0L
            fun checkWrite(kind: String, response: Response? = null) {
                if (response?.isSuccessful == true) return
                val now = System.currentTimeMillis()
                if (response?.code == 429) {
                    val reply = runCatching { JSONObject(response.body?.string().orEmpty()) }.getOrNull()
                    val until = reply?.optLong("retry_at") ?: 0L
                    if (reply?.optString("error") == "D1_WRITE_BUDGET" &&
                        until in (now + 1)..(now + 86_400_000L)
                    ) {
                        holds.edit().putString(kind, baseUrl).putLong("${kind}_until", until).apply()
                    }
                }
                val retryAt = if (holds.getString(kind, null) == baseUrl) holds.getLong("${kind}_until", 0) else 0
                if (holdUpload(now, retryAt, dailyReset, writes, kind == "logs")) throw WriteDeferred()
            }
            val summary = runSyncPhases(
                ingestToken, appSyncToken,
                pushLogs = { token ->
                    var retriedCpu = false
                    for (page in 0 until 80) {
                        val nowMs = System.currentTimeMillis()
                        val preparedJson = NativeBridge.nativePrepareSyncBatchJson(dbPath, sourceId, masterKey, nowMs)
                            ?: error("ログの送信準備に失敗しました")
                        if (preparedJson.isEmpty()) break

                        val prepared = JSONObject(preparedJson)
                        val batchId = prepared.getString("batch_id")
                        val recordCount = prepared.getInt("record_count")
                        val bodyJson = prepared.getString("body_json")

                        checkWrite("logs")
                        val req = Request.Builder()
                            .url("$baseUrl/v1/ingest")
                            .header("Authorization", "Bearer $token")
                            .post(bodyJson.toRequestBody(JSON_MEDIA))
                            .build()

                        httpClient.newCall(req).execute().use { resp ->
                            checkWrite("logs", resp)
                            if (!retriedCpu && resp.code >= 500 && resp.peekBody(65536L).string().contains("1102")) {
                                retriedCpu = true
                                val probe = req.newBuilder().url("$baseUrl/v1/ingest/check")
                                    .post(JSONObject().put("batch_id", batchId).toString().toRequestBody(JSON_MEDIA))
                                    .build()
                                val result = runCatching {
                                    httpClient.newCall(probe).execute().use { reply ->
                                        if (reply.isSuccessful) reply.body?.string().orEmpty() else ""
                                    }
                                }.getOrDefault("")
                                NativeBridge.nativeCpuRetry(dbPath, batchId, result)
                                return@use
                            }
                            check(resp.isSuccessful) { "HTTP ${resp.code}" }
                            val respText = resp.body?.string() ?: error("応答が空です")
                            val ackOk = NativeBridge.nativeApplySyncAck(
                                dbPath,
                                batchId,
                                recordCount,
                                respText,
                                System.currentTimeMillis(),
                            )
                            check(ackOk) { "バッチ ACK 検証失敗" }
                            val ack = JSONObject(respText)
                            pushedRecords += ack.getInt("accepted_count")
                            val rejected = ack.getJSONArray("rejected").length()
                            rejectedRecords += rejected
                        }
                        if (writes >= 95_000 && System.currentTimeMillis() < dailyReset) break
                        if (page == 79) {
                            val status = JSONObject(NativeBridge.nativeGetSyncStatusJson(dbPath))
                            val remaining = status.getInt("pending_log_count")
                            check(remaining == 0) { "送信待ちが残っています。残り ${remaining}件" }
                        }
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
                            .header("Authorization", "Bearer $token")
                            .post(iconBodyJson.toRequestBody(JSON_MEDIA))
                            .build()

                        val marked = runCatching {
                            checkWrite("meta")
                            httpClient.newCall(iconReq).execute().use { resp ->
                                checkWrite("meta", resp)
                                if (!resp.isSuccessful) return@use 0
                                val respText = resp.body?.string().orEmpty()
                                NativeBridge.nativeApplyIconIngestAck(
                                    dbPath,
                                    iconBatchId,
                                    syncedIconsJson,
                                    respText,
                                )
                            }
                        }.getOrElse { if (it is WriteDeferred) throw it else 0 }
                        if (marked <= 0) break
                    }
                },
                pushSettings = { token ->
                    for (metaPage in 0 until 10) {
                        val metaPrepRaw = NativeBridge.nativePrepareMetaPushJson(dbPath, masterKey)
                            ?: error("設定の送信準備に失敗しました")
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
                            .header("Authorization", "Bearer $token")
                            .post(bodyJson.toRequestBody(JSON_MEDIA))
                            .build()

                        checkWrite("meta")
                        val applied = httpClient.newCall(metaReq).execute().use { resp ->
                            checkWrite("meta", resp)
                            check(resp.isSuccessful) { "HTTP ${resp.code}" }
                            val respText = resp.body?.string().orEmpty()
                            NativeBridge.nativeApplyMetaPushAckWithIcons(dbPath, keysJson, iconsJson, respText)
                        }
                        check(applied >= 0) { "設定の ACK 検証失敗" }
                        if (applied == 0) break
                        pushedMeta += count
                        if (iconsArr.length() == 0 && count < 20) break
                    }
                },
                pull = { token ->
                    drainPullPages(
                        onCpuLimit = { NativeBridge.nativeCpuRetry(dbPath, "", "") },
                        fetchPage = { page, includeStorage ->
                            val pullUrl = NativeBridge.nativeBuildPullUrl(
                                dbPath, baseUrl, sourceId,
                                replayIcons = replayIcons && page == 0,
                                includeStorage = includeStorage,
                            )
                            check(pullUrl.isNotEmpty()) { "受信の準備に失敗しました" }
                            val pullReq = Request.Builder()
                                .url(pullUrl)
                                .header("Authorization", "Bearer $token")
                                .get()
                                .build()
                            httpClient.newCall(pullReq).execute().use { resp ->
                                PullHttpResponse(resp.code, resp.body?.string().orEmpty())
                            }
                        },
                        applyPage = { deltaText ->
                            val summaryRaw = NativeBridge.nativeApplyPullDeltaJson(
                                dbPath,
                                masterKey,
                                deltaText,
                                System.currentTimeMillis(),
                            )
                            check(summaryRaw.isNotEmpty()) {
                                "復号または保存に失敗しました。PC と共通のマスターキーを確認してください"
                            }
                            val summary = JSONObject(summaryRaw)
                            PullPageOutcome(
                                recordsApplied = summary.getInt("records_applied"),
                                latestBatchSeq = summary.getLong("latest_batch_seq"),
                                latestMetaSeq = summary.optLong("latest_meta_seq", 0L),
                                pullCursor = if (summary.isNull("pull_cursor")) "" else summary.optString("pull_cursor", ""),
                                hasMore = summary.getBoolean("has_more_batches"),
                            )
                        },
                    )
                },
            )

            AppIconUpdates.invalidate()
            return summary
        }

        /**
         * Hybrid history search for web pages, Windows titles and Android app usage:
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
            domain: String? = null,
            originKind: Int = -1,
        ): JSONObject {
            val nowMs = System.currentTimeMillis()
            val dbPath = PastrackerApplication.dbPath(context)
            val useCloud = days <= 0 || days > 30
            fun searchLocal(): JSONObject = runCatching {
                JSONObject(
                    NativeBridge.nativeSearchUnifiedHistoryLocalV2Json(
                        dbPath,
                        query,
                        kind,
                        domain,
                        days,
                        originKind,
                        dayCutoffHour,
                        nowMs,
                    ),
                )
            }.getOrElse { JSONObject().put("items", org.json.JSONArray()).put("r2_partitions_scanned", 0) }

            if (!useCloud) {
                return searchLocal()
            }

            val prefs = context.getSharedPreferences("pastracker_ce_prefs", Context.MODE_PRIVATE)
            val rawEndpoint = prefs.getString("ingest_endpoint", null)?.takeIf { it.isNotBlank() }
            val appSyncToken = KeystoreVault.loadSecret(context, "app_sync_token")?.takeIf { it.isNotBlank() }
            if (rawEndpoint == null || appSyncToken == null) {
                return searchLocal()
            }

            val baseUrl = NativeBridge.nativeNormalizeCloudBaseUrl(rawEndpoint)
            val masterKey = loadOrInitMasterKey(context)
            val (fromMs, toMs) = NativeBridge.nativeHistoryBoundsMs(nowMs, days, dayCutoffHour)
                ?: return searchLocal()
            val searchUrl = NativeBridge.nativeBuildCloudHistorySearchUrlV2(
                dbPath,
                masterKey,
                rawEndpoint,
                fromMs,
                toMs,
                kind,
                query,
                domain,
                originKind,
                200,
            )
            if (baseUrl.isEmpty() || searchUrl.isEmpty()) {
                return searchLocal()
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
                    searchLocal()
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
                        NativeBridge.nativeMergeCloudHistoryWithCachedPstaV2Json(
                            dbPath,
                            masterKey,
                            respBody,
                            fromMs,
                            toMs,
                            kind,
                            query,
                            domain,
                            originKind,
                            dayCutoffHour,
                            200,
                            nowMs,
                        ),
                    )
                }
            }.getOrElse { searchLocal() }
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
