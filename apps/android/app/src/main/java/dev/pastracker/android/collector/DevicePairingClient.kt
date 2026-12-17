package dev.pastracker.android.collector

import android.content.Context
import android.os.Build
import dev.pastracker.android.PastrackerApplication
import dev.pastracker.android.core.KeystoreVault
import dev.pastracker.android.core.NativeBridge
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

internal data class PairingInviteModel(
    val sessionId: String,
    val pairingUri: String,
    val qrWidth: Int,
    val qrModules: String,
    val expiresAt: Long,
)

internal data class PendingInvitePeerModel(
    val deviceId: String,
    val deviceName: String,
    val os: String,
    val osVersion: String?,
    val deviceType: String,
    val sourceId: String,
    val sourceType: String,
    val sourceName: String?,
    val peerPublicKey: String,
    val confirmationCode: String,
)

internal data class PairingSessionStatusModel(
    val sessionId: String,
    val status: String,
    val claimedDeviceName: String?,
    val pendingRequest: PendingInvitePeerModel?,
)

internal data class ActiveInviteJoinWaitModel(
    val baseUrl: String,
    val sessionId: String,
    val pollSecret: String,
    val secretKeyB64: String,
    val confirmationCode: String,
    val deviceName: String,
    val expiresAt: Long,
)

internal data class ParsedApprovalModel(
    val rawUri: String,
    val sessionId: String,
    val peerPublicKey: String,
    val pollHash: String,
    val sourceId: String,
    val os: String,
    val deviceName: String,
    val confirmationCode: String,
)

internal data class PendingApprovalSessionModel(
    val sessionId: String,
    val pollSecret: String,
    val secretKeyB64: String,
    val confirmationCode: String,
    val qrUri: String,
    val qrWidth: Int,
    val qrModules: String,
    val deviceName: String,
)

internal data class PairingApplyOutcome(
    val baseUrl: String,
    val deviceName: String,
    val e2eeKeyId: String,
    val appliedCutoffHour: Int?,
    val appliedCfMonitor: Boolean,
    val syncMessage: String,
)

internal data class ApprovalPollOutcome(
    val status: String,
    val applied: PairingApplyOutcome?,
)

internal data class ApprovalSubmitOutcome(
    val message: String,
    val baseUrl: String,
    val targetDeviceName: String,
)

internal data class RemoteDeviceSourceModel(
    val sourceNo: Long,
    val sourceId: String,
    val sourceType: String,
    val name: String,
    val lastCoveredAt: Long?,
    val archivedAt: Long?,
)

internal data class RemoteDeviceModel(
    val deviceId: String,
    val name: String,
    val os: String,
    val lastSeenAt: Long,
    val isCurrentAuthDevice: Boolean,
    val activeIngestTokens: Int,
    val activeAppSyncTokens: Int,
    val archived: Boolean,
    val canRevoke: Boolean,
    val revokeBlockedReason: String?,
    val sources: List<RemoteDeviceSourceModel>,
)

internal object DevicePairingClient {
    private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .build()
    }

    fun defaultAndroidDeviceName(): String {
        val mfg = Build.MANUFACTURER?.trim().orEmpty()
        val model = Build.MODEL?.trim().orEmpty()
        return when {
            model.isEmpty() -> "Android"
            mfg.isNotEmpty() && !model.startsWith(mfg, ignoreCase = true) ->
                "${mfg.replaceFirstChar { it.uppercase() }} $model".take(48)
            else -> model.take(48)
        }
    }

    private fun formatApiError(code: Int, body: String): String {
        val errCode = runCatching { JSONObject(body).optString("error", "") }.getOrDefault("")
        return when (errCode) {
            "INVALID_PAIRING_SESSION", "INVALID_PAIRING_SECRET", "INVALID_PAIRING_CREDENTIALS" ->
                "ペアリングコードが無効です。新しいコードを発行してください。"
            "PAIRING_ALREADY_CLAIMED" ->
                "このペアリングコードはすでに使用済みです。新しく発行してください。"
            "PAIRING_EXPIRED" ->
                "ペアリングコードの有効期限が切れました。新しく発行してください。"
            "PAIRING_REJECTED" ->
                "登録済み端末側で連携リクエストが拒否されました。"
            "PAIRING_UPGRADE_REQUIRED" ->
                "同期 API が最新の二段階承認方式に更新されています。アプリも最新版に更新してください。"
            "SESSION_ALREADY_EXISTS" ->
                "この承認リクエストはすでに処理済みです。"
            "INVALID_SESSION_STATE" ->
                "このセッションはすでに承認・拒否または完了しています。"
            "CANNOT_REVOKE_CURRENT_DEVICE" ->
                "操作中の端末自身の連携は解除できません。別の登録済み端末から実行してください。"
            "LAST_APP_SYNC_TOKEN" ->
                "有効な同期トークンが 0 件になるため、この端末は解除できません。"
            "UNAUTHORIZED" ->
                "クラウド API の認証に失敗しました（双方向同期トークンを確認してください）。"
            "" -> "クラウド API エラー (HTTP $code)"
            else -> "クラウド API エラー (HTTP $code: $errCode)"
        }
    }

    private fun requireConfiguredAdmin(context: Context): Triple<String, String, String> {
        val prefs = context.getSharedPreferences("pastracker_ce_prefs", Context.MODE_PRIVATE)
        val rawEndpoint = prefs.getString("ingest_endpoint", null)?.trim().orEmpty()
        val baseUrl = NativeBridge.nativeNormalizeCloudBaseUrl(rawEndpoint)
        require(baseUrl.isNotEmpty()) { "クラウド API URL が設定されていません。" }
        val appToken = KeystoreVault.loadSecret(context, "app_sync_token")?.trim().orEmpty()
        require(appToken.isNotEmpty()) { "双方向同期トークン（pst_app_*）が設定されていません。" }
        val dbPath = PastrackerApplication.dbPath(context)
        return Triple(dbPath, baseUrl, appToken)
    }

    private fun buildSecretBundleJson(
        context: Context,
        includeCutoffHour: Boolean,
        includeCfMonitor: Boolean,
        ingestToken: String,
        appSyncToken: String,
    ): String {
        val prefs = context.getSharedPreferences("pastracker_ce_prefs", Context.MODE_PRIVATE)
        val dbPath = PastrackerApplication.dbPath(context)
        val masterKey = CloudSyncWorker.loadOrInitMasterKey(context)
        val obj = JSONObject()
            .put("v", 1)
            .put("e2ee_master_key", masterKey)
            .put("ingest_token", ingestToken.trim())
            .put("app_sync_token", appSyncToken.trim())

        if (includeCutoffHour) {
            val hour = prefs.getInt("day_cutoff_hour", PastrackerApplication.DEFAULT_DAY_CUTOFF_HOUR)
            obj.put("day_cutoff_hour", hour.coerceIn(0, 12))
        }

        if (includeCfMonitor) {
            val cfToken = KeystoreVault.loadSecret(context, CloudSyncWorker.SECRET_CF_ANALYTICS_TOKEN)
                ?.trim()?.takeIf { it.isNotEmpty() }
            val cfg = runCatching {
                JSONObject(NativeBridge.nativeGetCfMonitorConfigJson(dbPath, cfToken != null))
            }.getOrNull()
            val acctId = cfg?.optString("account_id", "")?.trim().orEmpty()
            if (acctId.isNotEmpty()) {
                val cfObj = JSONObject()
                    .put("account_id", acctId)
                    .put("billable_enabled", cfg?.optBoolean("billable_enabled", false) ?: false)
                if (cfToken != null) cfObj.put("api_token", cfToken)
                cfg?.optString("d1_database_id", "")?.takeIf { it.isNotBlank() }
                    ?.let { cfObj.put("d1_database_id", it) }
                cfg?.optString("r2_bucket_name", "")?.takeIf { it.isNotBlank() }
                    ?.let { cfObj.put("r2_bucket_name", it) }
                cfg?.optString("worker_script_name", "")?.takeIf { it.isNotBlank() }
                    ?.let { cfObj.put("worker_script_name", it) }
                obj.put("cf_monitor", cfObj)
            }
        }
        return obj.toString()
    }

    private fun provisionAndEncryptForPeer(
        context: Context,
        baseUrl: String,
        appToken: String,
        sessionId: String,
        peerPublicKey: String,
        deviceId: String,
        deviceName: String,
        os: String,
        osVersion: String?,
        deviceType: String,
        sourceId: String,
        sourceType: String,
        includeCutoffHour: Boolean,
        includeCfMonitor: Boolean,
    ): Triple<Long, String, String> {
        val provBody = JSONObject()
            .put("device_id", deviceId)
            .put("device_name", deviceName)
            .put("os", os)
            .put("device_type", deviceType)
            .put("source_id", sourceId)
            .put("source_type", sourceType)
            .put("source_name", deviceName)
            .put("issue_app_sync_token", true)
            .apply { if (!osVersion.isNullOrBlank()) put("os_version", osVersion) }
            .toString()
        val provReq = Request.Builder()
            .url("$baseUrl/v1/admin/devices/provision")
            .header("Authorization", "Bearer $appToken")
            .post(provBody.toRequestBody(JSON_MEDIA))
            .build()
        val provObj = httpClient.newCall(provReq).execute().use { resp ->
            val respText = resp.body?.string().orEmpty()
            check(resp.isSuccessful) { formatApiError(resp.code, respText) }
            JSONObject(respText)
        }
        val sourceNo = provObj.getLong("source_no")
        val newIngest = provObj.getString("ingest_token")
        val newAppSync = provObj.getString("app_sync_token")

        val bundleJson = buildSecretBundleJson(
            context = context,
            includeCutoffHour = includeCutoffHour,
            includeCfMonitor = includeCfMonitor,
            ingestToken = newIngest,
            appSyncToken = newAppSync,
        )
        val enc = JSONObject(
            NativeBridge.nativeEncryptApprovalBundleJson(sessionId, peerPublicKey, bundleJson),
        )
        check(enc.optBoolean("ok", false)) { enc.optString("error", "承認バンドルの暗号化に失敗しました。") }
        return Triple(sourceNo, enc.getString("peer_public_key"), enc.getString("enc_bundle"))
    }

    private fun applyPairedCredentials(
        context: Context,
        baseUrl: String,
        deviceName: String,
        ingestToken: String,
        appSyncToken: String,
        bundleObj: JSONObject,
    ): PairingApplyOutcome {
        val masterKey = bundleObj.getString("e2ee_master_key").trim()
        val newKeyId = NativeBridge.nativeGetMasterKeyId(masterKey)
        require(newKeyId.isNotEmpty()) { "受信した E2EE マスターキーの形式が不正です。" }

        val prevRawKey = KeystoreVault.loadSecret(context, CloudSyncWorker.SECRET_E2EE_MASTER_KEY)
        val prevKeyId = prevRawKey?.takeIf { it.isNotBlank() }
            ?.let { NativeBridge.nativeGetMasterKeyId(it).takeIf { id -> id.isNotEmpty() } }

        val dbPath = PastrackerApplication.dbPath(context)
        NativeBridge.nativePrepareForPairedCloud(dbPath, baseUrl, newKeyId, prevKeyId)

        KeystoreVault.saveSecret(context, CloudSyncWorker.SECRET_E2EE_MASTER_KEY, masterKey)
        KeystoreVault.saveSecret(context, "ingest_token", ingestToken.trim())
        KeystoreVault.saveSecret(context, "app_sync_token", appSyncToken.trim())

        val prefs = context.getSharedPreferences("pastracker_ce_prefs", Context.MODE_PRIVATE)
        val editor = prefs.edit().putString("ingest_endpoint", baseUrl)
        var appliedCutoff: Int? = null
        if (bundleObj.has("day_cutoff_hour") && !bundleObj.isNull("day_cutoff_hour")) {
            val hr = bundleObj.optInt("day_cutoff_hour", PastrackerApplication.DEFAULT_DAY_CUTOFF_HOUR).coerceIn(0, 12)
            editor.putInt("day_cutoff_hour", hr)
            appliedCutoff = hr
        }
        editor.apply()

        var appliedCf = false
        val cfObj = bundleObj.optJSONObject("cf_monitor")
        if (cfObj != null) {
            val acctId = cfObj.optString("account_id", "").trim()
            if (acctId.isNotEmpty()) {
                val cfTok = cfObj.optString("api_token", "").trim()
                if (cfTok.isNotEmpty()) {
                    KeystoreVault.saveSecret(context, CloudSyncWorker.SECRET_CF_ANALYTICS_TOKEN, cfTok)
                }
                val err = NativeBridge.nativeSaveCfMonitorConfig(
                    dbPath,
                    acctId,
                    cfObj.optString("d1_database_id", "").takeIf { it.isNotBlank() },
                    cfObj.optString("r2_bucket_name", "").takeIf { it.isNotBlank() },
                    cfObj.optString("worker_script_name", "").takeIf { it.isNotBlank() },
                )
                if (err.isEmpty()) appliedCf = true
            }
        }

        UsageCollectWorker.harvestNow(context)
        val syncSummary = CloudSyncWorker.syncNowDetailed(context)
        val syncMsg = if (syncSummary.ok) {
            "初回同期完了（送信 ${syncSummary.pushedRecords}件 / 受信 ${syncSummary.pulledRecords}件）"
        } else {
            "資格情報を保存しました（${syncSummary.message}）"
        }

        return PairingApplyOutcome(
            baseUrl = baseUrl,
            deviceName = deviceName,
            e2eeKeyId = newKeyId,
            appliedCutoffHour = appliedCutoff,
            appliedCfMonitor = appliedCf,
            syncMessage = syncMsg,
        )
    }

    fun parsePairingUri(rawUri: String): JSONObject {
        val raw = NativeBridge.nativeParsePairingUriJson(rawUri.trim())
        val obj = JSONObject(raw)
        if (!obj.optBoolean("ok", false)) {
            error(obj.optString("error", "ペアリングコードの解析に失敗しました。"))
        }
        return obj.getJSONObject("parsed")
    }

    /** Mode A Step 1: Open an empty invite slot (ZERO secrets uploaded before owner confirms). */
    fun createPairingInvite(context: Context): PairingInviteModel {
        val (_, baseUrl, appToken) = requireConfiguredAdmin(context)
        val body = JSONObject().put("ttl_sec", 600).toString()
        val req = Request.Builder()
            .url("$baseUrl/v1/admin/pairing/invites")
            .header("Authorization", "Bearer $appToken")
            .post(body.toRequestBody(JSON_MEDIA))
            .build()

        val respObj = httpClient.newCall(req).execute().use { resp ->
            val respText = resp.body?.string().orEmpty()
            check(resp.isSuccessful) { formatApiError(resp.code, respText) }
            JSONObject(respText)
        }
        val sessionId = respObj.getString("session_id")
        val claimSecret = respObj.getString("claim_secret")
        val expiresAt = respObj.getLong("expires_at")

        val built = JSONObject(
            NativeBridge.nativeBuildInviteUriJson(baseUrl, sessionId, claimSecret),
        )
        check(built.optBoolean("ok", false)) { built.optString("error", "QR コード生成に失敗しました。") }

        return PairingInviteModel(
            sessionId = sessionId,
            pairingUri = built.getString("pairing_uri"),
            qrWidth = built.getInt("qr_width"),
            qrModules = built.getString("qr_modules"),
            expiresAt = expiresAt,
        )
    }

    fun getPairingSessionStatus(context: Context, sessionId: String): PairingSessionStatusModel {
        val (_, baseUrl, appToken) = requireConfiguredAdmin(context)
        val encSid = URLEncoder.encode(sessionId.trim(), "UTF-8")
        val req = Request.Builder()
            .url("$baseUrl/v1/admin/pairing/sessions/$encSid")
            .header("Authorization", "Bearer $appToken")
            .get()
            .build()
        val respObj = httpClient.newCall(req).execute().use { resp ->
            val respText = resp.body?.string().orEmpty()
            check(resp.isSuccessful) { formatApiError(resp.code, respText) }
            JSONObject(respText)
        }
        val sid = respObj.getString("session_id")
        val pendingObj = respObj.optJSONObject("pending_request")
        val pendingReq = if (pendingObj != null) {
            val peerPk = pendingObj.getString("peer_public_key")
            val sas = NativeBridge.nativeComputeConfirmationCode(sid, peerPk)
            PendingInvitePeerModel(
                deviceId = pendingObj.getString("device_id"),
                deviceName = pendingObj.optString("device_name", "新しい端末"),
                os = pendingObj.optString("os", "windows"),
                osVersion = pendingObj.optString("os_version", "").takeIf { it.isNotBlank() },
                deviceType = pendingObj.optString("device_type", "desktop"),
                sourceId = pendingObj.getString("source_id"),
                sourceType = pendingObj.optString("source_type", "windows_os"),
                sourceName = pendingObj.optString("source_name", "").takeIf { it.isNotBlank() },
                peerPublicKey = peerPk,
                confirmationCode = sas,
            )
        } else {
            null
        }
        return PairingSessionStatusModel(
            sessionId = sid,
            status = respObj.getString("status"),
            claimedDeviceName = respObj.optString("claimed_device_name", "").takeIf { it.isNotBlank() },
            pendingRequest = pendingReq,
        )
    }

    /** Mode A Step 3a: Owner approves incoming join request after verifying 6-digit SAS code. */
    fun approveInviteSession(
        context: Context,
        sessionId: String,
        peer: PendingInvitePeerModel,
        includeCutoffHour: Boolean,
        includeCfMonitor: Boolean,
    ): String {
        val (_, baseUrl, appToken) = requireConfiguredAdmin(context)
        val (sourceNo, peerPubB64, encBundleB64) = provisionAndEncryptForPeer(
            context = context,
            baseUrl = baseUrl,
            appToken = appToken,
            sessionId = sessionId,
            peerPublicKey = peer.peerPublicKey,
            deviceId = peer.deviceId,
            deviceName = peer.deviceName,
            os = peer.os,
            osVersion = peer.osVersion,
            deviceType = peer.deviceType,
            sourceId = peer.sourceId,
            sourceType = peer.sourceType,
            includeCutoffHour = includeCutoffHour,
            includeCfMonitor = includeCfMonitor,
        )
        val encSid = URLEncoder.encode(sessionId.trim(), "UTF-8")
        val body = JSONObject()
            .put("peer_public_key", peerPubB64)
            .put("enc_bundle", encBundleB64)
            .put("device_name", peer.deviceName)
            .put("source_no", sourceNo)
            .toString()
        val req = Request.Builder()
            .url("$baseUrl/v1/admin/pairing/sessions/$encSid/approve")
            .header("Authorization", "Bearer $appToken")
            .post(body.toRequestBody(JSON_MEDIA))
            .build()
        httpClient.newCall(req).execute().use { resp ->
            val respText = resp.body?.string().orEmpty()
            check(resp.isSuccessful) { formatApiError(resp.code, respText) }
        }
        return "「${peer.deviceName}」の追加を承認しました。相手端末が暗号化データを受信して同期を開始します。"
    }

    /** Mode A Step 3b: Owner rejects an unexpected/unauthorized join request. */
    fun rejectInviteSession(context: Context, sessionId: String) {
        val (_, baseUrl, appToken) = requireConfiguredAdmin(context)
        val encSid = URLEncoder.encode(sessionId.trim(), "UTF-8")
        val req = Request.Builder()
            .url("$baseUrl/v1/admin/pairing/sessions/$encSid/reject")
            .header("Authorization", "Bearer $appToken")
            .post("".toRequestBody(JSON_MEDIA))
            .build()
        httpClient.newCall(req).execute().use { resp ->
            val respText = resp.body?.string().orEmpty()
            check(resp.isSuccessful) { formatApiError(resp.code, respText) }
        }
    }

    /** Mode A Step 2 (Joining Android): Submit join request and wait for owner's approval on PC/phone. */
    fun submitInviteJoinRequest(
        context: Context,
        rawUri: String,
        deviceNameOverride: String? = null,
    ): ActiveInviteJoinWaitModel {
        val parsed = parsePairingUri(rawUri)
        check(parsed.optString("kind") == "invite") {
            "これは承認待ち端末の QR コードです。登録済み端末の「PC画面のQRをスキャン承認」から読み取ってください。"
        }
        val baseUrl = parsed.getString("base_url")
        val sessionId = parsed.getString("session_id")
        val claimSecret = parsed.getString("claim_secret")

        val join = JSONObject(NativeBridge.nativeCreateInviteJoinSessionJson(sessionId))
        check(join.optBoolean("ok", false)) { join.optString("error", "暗号セッションの生成に失敗しました。") }
        val pollSecret = join.getString("poll_secret")
        val pollHash = join.getString("poll_hash")
        val secretKeyB64 = join.getString("secret_key_b64")
        val publicKeyB64 = join.getString("public_key_b64")
        val confirmationCode = join.getString("confirmation_code")

        val sourceId = PastrackerApplication.sourceId(context)
        val deviceName = deviceNameOverride?.trim()?.takeIf { it.isNotEmpty() } ?: defaultAndroidDeviceName()
        val body = JSONObject()
            .put("session_id", sessionId)
            .put("claim_secret", claimSecret)
            .put("poll_hash", pollHash)
            .put("peer_public_key", publicKeyB64)
            .put("device_id", "android-$sourceId")
            .put("device_name", deviceName)
            .put("os", "android")
            .put("os_version", Build.VERSION.RELEASE ?: "")
            .put("device_type", "mobile")
            .put("source_id", sourceId)
            .put("source_type", "android_usage")
            .put("source_name", deviceName)
            .toString()

        val req = Request.Builder()
            .url("$baseUrl/v1/pairing/request")
            .post(body.toRequestBody(JSON_MEDIA))
            .build()
        val respObj = httpClient.newCall(req).execute().use { resp ->
            val respText = resp.body?.string().orEmpty()
            check(resp.isSuccessful) { formatApiError(resp.code, respText) }
            JSONObject(respText)
        }

        return ActiveInviteJoinWaitModel(
            baseUrl = baseUrl,
            sessionId = sessionId,
            pollSecret = pollSecret,
            secretKeyB64 = secretKeyB64,
            confirmationCode = confirmationCode,
            deviceName = deviceName,
            expiresAt = respObj.optLong("expires_at", System.currentTimeMillis() + 180_000L),
        )
    }

    fun createApprovalWaitSession(
        context: Context,
        deviceNameOverride: String? = null,
    ): PendingApprovalSessionModel {
        val sourceId = PastrackerApplication.sourceId(context)
        val deviceName = deviceNameOverride?.trim()?.takeIf { it.isNotEmpty() } ?: defaultAndroidDeviceName()
        val res = JSONObject(
            NativeBridge.nativeCreateApprovalSessionJson(sourceId, "android", deviceName),
        )
        check(res.optBoolean("ok", false)) { res.optString("error", "待機 QR の生成に失敗しました。") }
        return PendingApprovalSessionModel(
            sessionId = res.getString("session_id"),
            pollSecret = res.getString("poll_secret"),
            secretKeyB64 = res.getString("secret_key_b64"),
            confirmationCode = res.getString("confirmation_code"),
            qrUri = res.getString("qr_uri"),
            qrWidth = res.getInt("qr_width"),
            qrModules = res.getString("qr_modules"),
            deviceName = deviceName,
        )
    }

    /** Unified polling for BOTH Mode A (after scanning invite QR) and Mode B (reverse QR). */
    fun pollForApproval(
        context: Context,
        rawEndpoint: String,
        sessionId: String,
        pollSecret: String,
        secretKeyB64: String,
        deviceName: String,
    ): ApprovalPollOutcome {
        val baseUrl = NativeBridge.nativeNormalizeCloudBaseUrl(rawEndpoint.trim())
        require(baseUrl.isNotEmpty()) { "有効なクラウド API URL（https://...）を入力してください。" }
        val body = JSONObject()
            .put("session_id", sessionId)
            .put("poll_secret", pollSecret)
            .toString()
        val req = Request.Builder()
            .url("$baseUrl/v1/pairing/poll")
            .post(body.toRequestBody(JSON_MEDIA))
            .build()
        val (code, text) = httpClient.newCall(req).execute().use { resp ->
            resp.code to resp.body?.string().orEmpty()
        }
        if (code == 410) return ApprovalPollOutcome("expired", null)
        if (code == 409) return ApprovalPollOutcome("already_claimed", null)
        check(code == 200) { formatApiError(code, text) }

        val obj = JSONObject(text)
        val status = obj.optString("status", "pending")
        if (status != "approved") {
            return ApprovalPollOutcome(status, null)
        }
        val dec = JSONObject(
            NativeBridge.nativeDecryptApprovalBundleJson(
                sessionId,
                secretKeyB64,
                obj.getString("peer_public_key"),
                obj.getString("enc_bundle"),
            ),
        )
        check(dec.optBoolean("ok", false)) { dec.optString("error", "承認バンドルの復号に失敗しました。") }
        val bundleObj = dec.getJSONObject("bundle")
        val ingestToken = bundleObj.optString("ingest_token", "").trim()
        val appSyncToken = bundleObj.optString("app_sync_token", "").trim()
        require(ingestToken.isNotEmpty() && appSyncToken.isNotEmpty()) {
            "承認バンドルに認証トークンが含まれていません。"
        }
        val applied = applyPairedCredentials(
            context = context,
            baseUrl = baseUrl,
            deviceName = deviceName,
            ingestToken = ingestToken,
            appSyncToken = appSyncToken,
            bundleObj = bundleObj,
        )
        return ApprovalPollOutcome("approved", applied)
    }

    /** Mode B Approver: Registered Android scans a camera-less Windows PC's offline QR and approves. */
    fun approvePairingRequest(
        context: Context,
        approval: ParsedApprovalModel,
        includeCutoffHour: Boolean,
        includeCfMonitor: Boolean,
    ): ApprovalSubmitOutcome {
        val (_, baseUrl, appToken) = requireConfiguredAdmin(context)
        val deviceType = if (approval.os == "android") "mobile" else "desktop"
        val sourceType = if (approval.os == "android") "android_usage" else "windows_os"
        val deviceId = "${approval.os}-${approval.sourceId}"

        val (sourceNo, peerPubB64, encBundleB64) = provisionAndEncryptForPeer(
            context = context,
            baseUrl = baseUrl,
            appToken = appToken,
            sessionId = approval.sessionId,
            peerPublicKey = approval.peerPublicKey,
            deviceId = deviceId,
            deviceName = approval.deviceName,
            os = approval.os,
            osVersion = null,
            deviceType = deviceType,
            sourceId = approval.sourceId,
            sourceType = sourceType,
            includeCutoffHour = includeCutoffHour,
            includeCfMonitor = includeCfMonitor,
        )

        val apprBody = JSONObject()
            .put("session_id", approval.sessionId)
            .put("poll_hash", approval.pollHash)
            .put("peer_public_key", peerPubB64)
            .put("enc_bundle", encBundleB64)
            .put("device_name", approval.deviceName)
            .put("source_no", sourceNo)
            .put("ttl_sec", 300)
            .toString()
        val apprReq = Request.Builder()
            .url("$baseUrl/v1/admin/pairing/approvals")
            .header("Authorization", "Bearer $appToken")
            .post(apprBody.toRequestBody(JSON_MEDIA))
            .build()
        httpClient.newCall(apprReq).execute().use { resp ->
            val respText = resp.body?.string().orEmpty()
            check(resp.isSuccessful) { formatApiError(resp.code, respText) }
        }

        return ApprovalSubmitOutcome(
            message = "「${approval.deviceName}」の追加を承認しました。相手端末に API URL が入力されていれば自動で連携が完了します。",
            baseUrl = baseUrl,
            targetDeviceName = approval.deviceName,
        )
    }

    fun selfRegisterIngestToken(
        context: Context,
        endpointOverride: String? = null,
        appTokenOverride: String? = null,
    ): String {
        val prefs = context.getSharedPreferences("pastracker_ce_prefs", Context.MODE_PRIVATE)
        val rawEndpoint = endpointOverride?.trim()?.takeIf { it.isNotEmpty() }
            ?: prefs.getString("ingest_endpoint", null)?.trim().orEmpty()
        val baseUrl = NativeBridge.nativeNormalizeCloudBaseUrl(rawEndpoint)
        require(baseUrl.isNotEmpty()) { "有効なクラウド API URL（https://...）を入力してください。" }
        val appToken = appTokenOverride?.trim()?.takeIf { it.isNotEmpty() }
            ?: KeystoreVault.loadSecret(context, "app_sync_token")?.trim().orEmpty()
        require(appToken.isNotEmpty()) { "双方向同期トークン（pst_app_*）を先に入力してください。" }

        val sourceId = PastrackerApplication.sourceId(context)
        val deviceName = defaultAndroidDeviceName()
        val body = JSONObject()
            .put("device_id", "android-$sourceId")
            .put("device_name", deviceName)
            .put("os", "android")
            .put("os_version", Build.VERSION.RELEASE ?: "")
            .put("device_type", "mobile")
            .put("source_id", sourceId)
            .put("source_type", "android_usage")
            .put("source_name", deviceName)
            .put("issue_app_sync_token", false)
            .toString()
        val req = Request.Builder()
            .url("$baseUrl/v1/admin/devices/provision")
            .header("Authorization", "Bearer $appToken")
            .post(body.toRequestBody(JSON_MEDIA))
            .build()
        val obj = httpClient.newCall(req).execute().use { resp ->
            val respText = resp.body?.string().orEmpty()
            check(resp.isSuccessful) { formatApiError(resp.code, respText) }
            JSONObject(respText)
        }
        prefs.edit().putString("ingest_endpoint", baseUrl).apply()
        KeystoreVault.saveSecret(context, "app_sync_token", appToken)
        KeystoreVault.saveSecret(context, "ingest_token", obj.getString("ingest_token").trim())
        CloudSyncWorker.loadOrInitMasterKey(context)
        return "この端末（$deviceName / Source #${obj.getLong("source_no")}）を登録し、書込トークンを自動保存しました。"
    }

    fun listRemoteDevices(context: Context): List<RemoteDeviceModel> {
        val (_, baseUrl, appToken) = requireConfiguredAdmin(context)
        val req = Request.Builder()
            .url("$baseUrl/v1/admin/devices")
            .header("Authorization", "Bearer $appToken")
            .get()
            .build()
        val obj = httpClient.newCall(req).execute().use { resp ->
            val respText = resp.body?.string().orEmpty()
            check(resp.isSuccessful) { formatApiError(resp.code, respText) }
            JSONObject(respText)
        }
        val arr = obj.optJSONArray("devices") ?: JSONArray()
        return List(arr.length()) { idx ->
            val d = arr.getJSONObject(idx)
            val sArr = d.optJSONArray("sources") ?: JSONArray()
            val sources = List(sArr.length()) { sIdx ->
                val s = sArr.getJSONObject(sIdx)
                RemoteDeviceSourceModel(
                    sourceNo = s.optLong("source_no", 0L),
                    sourceId = s.optString("source_id", ""),
                    sourceType = s.optString("source_type", ""),
                    name = s.optString("name", ""),
                    lastCoveredAt = if (s.isNull("last_covered_at")) null else s.optLong("last_covered_at"),
                    archivedAt = if (s.isNull("archived_at")) null else s.optLong("archived_at"),
                )
            }
            RemoteDeviceModel(
                deviceId = d.getString("device_id"),
                name = d.optString("name", ""),
                os = d.optString("os", ""),
                lastSeenAt = d.optLong("last_seen_at", 0L),
                isCurrentAuthDevice = d.optBoolean("is_current_auth_device", false),
                activeIngestTokens = d.optInt("active_ingest_tokens", 0),
                activeAppSyncTokens = d.optInt("active_app_sync_tokens", 0),
                archived = d.optBoolean("archived", false),
                canRevoke = d.optBoolean("can_revoke", false),
                revokeBlockedReason = d.optString("revoke_blocked_reason", "").takeIf { it.isNotBlank() },
                sources = sources,
            )
        }
    }

    fun revokeRemoteDevice(context: Context, deviceId: String): Int {
        val (_, baseUrl, appToken) = requireConfiguredAdmin(context)
        val encId = URLEncoder.encode(deviceId.trim(), "UTF-8")
        val req = Request.Builder()
            .url("$baseUrl/v1/admin/devices/$encId/revoke")
            .header("Authorization", "Bearer $appToken")
            .post("".toRequestBody(JSON_MEDIA))
            .build()
        val obj = httpClient.newCall(req).execute().use { resp ->
            val respText = resp.body?.string().orEmpty()
            check(resp.isSuccessful) { formatApiError(resp.code, respText) }
            JSONObject(respText)
        }
        return obj.optInt("revoked_token_count", 0)
    }
}
