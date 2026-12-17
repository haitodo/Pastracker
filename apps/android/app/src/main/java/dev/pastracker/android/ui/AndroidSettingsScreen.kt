package dev.pastracker.android.ui

import android.app.ActivityManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.PastrackerApplication
import dev.pastracker.android.collector.CloudSyncWorker
import dev.pastracker.android.collector.DevicePairingClient
import dev.pastracker.android.collector.UsageCollectWorker
import dev.pastracker.android.core.KeystoreVault
import dev.pastracker.android.core.NativeBridge
import dev.pastracker.android.ui.components.AppIcon
import dev.pastracker.android.ui.components.CompactAction
import dev.pastracker.android.ui.components.CompactField
import dev.pastracker.android.ui.components.CompactPanel
import dev.pastracker.android.ui.components.CompactSegments
import dev.pastracker.android.ui.components.ControlShape
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.formatTimestampShortJa
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AndroidSettingsScreen(
    context: Context,
    darkMode: Boolean,
    cutoffHour: Int,
    onToggleDark: (Boolean) -> Unit,
    onChangeCutoff: (Int) -> Unit,
    onOpenCategoryManager: () -> Unit,
    onSynced: () -> Unit,
) {
    val colors = LocalPastrackerColors.current
    val scope = rememberCoroutineScope()
    val prefs = remember { context.getSharedPreferences("pastracker_ce_prefs", Context.MODE_PRIVATE) }
    val dbPath = remember { PastrackerApplication.dbPath(context) }
    val sourceId = remember { PastrackerApplication.sourceId(context) }
    var endpoint by remember { mutableStateOf(prefs.getString("ingest_endpoint", "") ?: "") }
    var ingestToken by remember { mutableStateOf("") }
    var appSyncToken by remember { mutableStateOf("") }
    var e2eeMasterKeyInput by remember { mutableStateOf("") }
    var hasIngestToken by remember { mutableStateOf(!KeystoreVault.loadSecret(context, "ingest_token").isNullOrBlank()) }
    var hasAppSyncToken by remember { mutableStateOf(!KeystoreVault.loadSecret(context, "app_sync_token").isNullOrBlank()) }
    var e2eeKeyId by remember { mutableStateOf("") }
    var syncStatusJson by remember { mutableStateOf<JSONObject?>(null) }
    var cfUsageJson by remember { mutableStateOf<JSONObject?>(null) }
    var cfAccountId by remember { mutableStateOf("") }
    var cfApiTokenInput by remember { mutableStateOf("") }
    var hasCfToken by remember {
        mutableStateOf(!KeystoreVault.loadSecret(context, CloudSyncWorker.SECRET_CF_ANALYTICS_TOKEN).isNullOrBlank())
    }
    var showCfConfig by remember { mutableStateOf(false) }
    var isRefreshingCf by remember { mutableStateOf(false) }
    var feedbackMsg by remember { mutableStateOf<String?>(null) }
    var isSyncing by remember { mutableStateOf(false) }
    var isSelfRegistering by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        withContext(Dispatchers.IO) {
            val mk = CloudSyncWorker.loadOrInitMasterKey(context)
            e2eeKeyId = NativeBridge.nativeGetMasterKeyId(mk)
            syncStatusJson = runCatching { JSONObject(NativeBridge.nativeGetSyncStatusJson(dbPath)) }.getOrNull()
            val cfg = runCatching {
                JSONObject(NativeBridge.nativeGetCfMonitorConfigJson(dbPath, hasCfToken))
            }.getOrNull()
            cfAccountId = cfg?.optString("account_id", "") ?: ""
            cfUsageJson = CloudSyncWorker.getCachedCloudflareUsageReport(context)
            if (hasCfToken && cfAccountId.isNotBlank()) {
                cfUsageJson = CloudSyncWorker.fetchCloudflareUsageReport(context, forceRefresh = false)
            }
        }
    }

    // Android 17 4項目ヘルスチェック
    val hasUsage = UsageCollectWorker.hasUsageStatsPermission(context)
    val pm = context.getSystemService(PowerManager::class.java)
    val unrestrictedBattery = pm?.isIgnoringBatteryOptimizations(context.packageName) == true
    val am = context.getSystemService(ActivityManager::class.java)
    val bgNotRestricted = am?.isBackgroundRestricted != true
    val autoRevokeExempt = runCatching { context.packageManager.isAutoRevokeWhitelisted }.getOrDefault(false)

    LazyColumn(
        modifier = Modifier.fillMaxSize().background(colors.canvas),
        verticalArrangement = Arrangement.spacedBy(10.dp),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
    ) {
        item {
            CompactPanel("外観・基本設定") {
                Text("外観テーマ", fontFamily = SansFont, fontSize = 11.5.sp, color = colors.textSecondary)
                CompactSegments(listOf(true to "ダーク（Obsidian）", false to "ライト（Daylight）"), darkMode, onToggleDark)

                Text(
                    "1日の区切り時刻",
                    fontFamily = SansFont,
                    fontSize = 11.5.sp,
                    color = colors.textSecondary,
                    modifier = Modifier.padding(top = 4.dp),
                )
                CompactSegments(listOf(0, 2, 3, 4, 5, 6).map { it to "0$it:00" }, cutoffHour, onChangeCutoff)

                HorizontalDivider(color = colors.borderSubtle, modifier = Modifier.padding(vertical = 4.dp))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text("カテゴリ管理", fontFamily = SansFont, fontSize = 13.sp, fontWeight = FontWeight.Medium, color = colors.textPrimary)
                        Text("タイムライン・集計カテゴリの追加・色・並び順", fontFamily = SansFont, fontSize = 11.sp, color = colors.textMuted)
                    }
                    CompactAction("開く", icon = AppIcon.Sliders, outlined = true, compactTouch = true, onClick = onOpenCategoryManager)
                }
            }
        }

        item {
            CompactPanel("記録の動作状況（Android 17）") {
                Column {
                    HealthRow("使用状況へのアクセス", hasUsage) {
                        context.startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    }
                    HorizontalDivider(color = colors.borderSubtle)
                    HealthRow("未使用アプリの自動休止から除外", autoRevokeExempt, onFix = { openAppSettings(context) })
                    HorizontalDivider(color = colors.borderSubtle)
                    HealthRow("バッテリー使用量の制限なし", unrestrictedBattery, onFix = { openAppSettings(context) })
                    HorizontalDivider(color = colors.borderSubtle)
                    HealthRow("バックグラウンド実行の許可", bgNotRestricted, onFix = { openAppSettings(context) })
                }
            }
        }

        item {
            DevicePairingSection(
                context = context,
                sourceId = sourceId,
                isConfigured = hasAppSyncToken && endpoint.isNotBlank(),
                hasCfMonitorConfig = cfAccountId.isNotBlank(),
                cutoffHour = cutoffHour,
                endpointDraft = endpoint,
                onEndpointChanged = { endpoint = it },
                onCutoffAdopted = onChangeCutoff,
                onPairingCompleted = { outcome ->
                    endpoint = outcome.baseUrl
                    hasIngestToken = true
                    hasAppSyncToken = true
                    e2eeKeyId = outcome.e2eeKeyId
                    feedbackMsg = outcome.syncMessage
                    scope.launch {
                        withContext(Dispatchers.IO) {
                            syncStatusJson = runCatching {
                                JSONObject(NativeBridge.nativeGetSyncStatusJson(dbPath))
                            }.getOrNull()
                            if (outcome.appliedCfMonitor) {
                                hasCfToken = !KeystoreVault.loadSecret(
                                    context,
                                    CloudSyncWorker.SECRET_CF_ANALYTICS_TOKEN,
                                ).isNullOrBlank()
                                val cfg = runCatching {
                                    JSONObject(NativeBridge.nativeGetCfMonitorConfigJson(dbPath, hasCfToken))
                                }.getOrNull()
                                cfAccountId = cfg?.optString("account_id", "") ?: ""
                                cfUsageJson = CloudSyncWorker.fetchCloudflareUsageReport(context, forceRefresh = false)
                            }
                        }
                        onSynced()
                    }
                },
            )
        }

        item {
            CompactPanel("クラウド双方向同期（手動設定・同期操作）") {
                val pending = syncStatusJson?.optInt("pending_count", 0) ?: 0
                val lastPush = syncStatusJson?.optLong("last_push_at", 0L) ?: 0L
                val lastPull = syncStatusJson?.optLong("last_pull_at", 0L) ?: 0L
                val batchSeq = syncStatusJson?.optLong("last_pull_batch_seq", 0L) ?: 0L

                Text(
                    "送信待ち: ${pending}件 · 送信: ${formatTimestampShortJa(lastPush)} · 受信: ${if (lastPull > 0L) "#$batchSeq (${formatTimestampShortJa(lastPull)})" else "未受信"}",
                    fontFamily = SansFont,
                    fontSize = 11.sp,
                    color = colors.textSecondary,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            "この端末の Source ID",
                            fontFamily = SansFont,
                            fontSize = 11.sp,
                            color = colors.textMuted,
                        )
                        Text(
                            sourceId,
                            fontFamily = SansFont,
                            fontSize = 11.sp,
                            color = colors.textSecondary,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    CompactAction(
                        label = "コピー",
                        description = "この端末の Source ID をクリップボードにコピー",
                        outlined = true,
                    ) {
                        val cm = context.getSystemService(ClipboardManager::class.java)
                        cm?.setPrimaryClip(ClipData.newPlainText("Pastracker Source ID", sourceId))
                        feedbackMsg = "この端末の Source ID をクリップボードにコピーしました。"
                    }
                }
                CompactField(
                    value = endpoint,
                    onValueChange = { endpoint = it },
                    label = { Text("Cloudflare Workers API URL") },
                )
                CompactField(
                    value = ingestToken,
                    onValueChange = { ingestToken = it },
                    label = { Text(if (hasIngestToken) "書込専用トークン pst_ing_*（Keystore 保管済）" else "書込専用トークン (pst_ing_*)") },
                    visualTransformation = PasswordVisualTransformation(),
                )
                CompactField(
                    value = appSyncToken,
                    onValueChange = { appSyncToken = it },
                    label = { Text(if (hasAppSyncToken) "双方向同期トークン pst_app_*（Keystore 保管済）" else "双方向同期トークン (pst_app_* · PC履歴受信)") },
                    visualTransformation = PasswordVisualTransformation(),
                )
                CompactField(
                    value = e2eeMasterKeyInput,
                    onValueChange = { e2eeMasterKeyInput = it },
                    label = {
                        Text(
                            if (e2eeKeyId.isNotEmpty()) "E2EE マスターキー（Key ID: $e2eeKeyId）"
                            else "E2EE マスターキー (pst_e2ee_* · PCと共通鍵)",
                        )
                    },
                    visualTransformation = PasswordVisualTransformation(),
                )
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    CompactAction("保存", highlighted = true) {
                        val trimmedKey = e2eeMasterKeyInput.trim()
                        if (trimmedKey.isNotEmpty()) {
                            val nextId = NativeBridge.nativeGetMasterKeyId(trimmedKey)
                            if (nextId.isEmpty()) {
                                feedbackMsg = "E2EE マスターキーは pst_e2ee_ 形式または8文字以上で指定してください。"
                                return@CompactAction
                            }
                            KeystoreVault.saveSecret(context, CloudSyncWorker.SECRET_E2EE_MASTER_KEY, trimmedKey)
                            e2eeKeyId = nextId
                            e2eeMasterKeyInput = ""
                        }
                        prefs.edit().putString("ingest_endpoint", endpoint.trim()).apply()
                        if (ingestToken.isNotBlank()) {
                            KeystoreVault.saveSecret(context, "ingest_token", ingestToken.trim())
                            hasIngestToken = true
                            ingestToken = ""
                        }
                        if (appSyncToken.isNotBlank()) {
                            KeystoreVault.saveSecret(context, "app_sync_token", appSyncToken.trim())
                            hasAppSyncToken = true
                            appSyncToken = ""
                        }
                        feedbackMsg = "Android Keystore (AES-256-GCM) に保存しました。"
                    }
                    if (!hasIngestToken && endpoint.isNotBlank() && (hasAppSyncToken || appSyncToken.isNotBlank())) {
                        CompactAction(
                            label = if (isSelfRegistering) "発行中…" else "書込トークン自動発行",
                            outlined = true,
                            enabled = !isSelfRegistering,
                        ) {
                            isSelfRegistering = true
                            scope.launch {
                                val res = withContext(Dispatchers.IO) {
                                    runCatching {
                                        DevicePairingClient.selfRegisterIngestToken(
                                            context = context,
                                            endpointOverride = endpoint.trim(),
                                            appTokenOverride = appSyncToken.trim().takeIf { it.isNotEmpty() },
                                        )
                                    }
                                }
                                isSelfRegistering = false
                                res.onSuccess { msg ->
                                    hasIngestToken = true
                                    hasAppSyncToken = true
                                    appSyncToken = ""
                                    feedbackMsg = msg
                                }.onFailure {
                                    feedbackMsg = it.message ?: "書込トークン自動発行エラー"
                                }
                            }
                        }
                    }
                    CompactAction("E2EEキーをコピー", outlined = true) {
                        val mk = CloudSyncWorker.loadOrInitMasterKey(context)
                        val cm = context.getSystemService(ClipboardManager::class.java)
                        cm?.setPrimaryClip(ClipData.newPlainText("Pastracker E2EE Master Key", mk))
                        feedbackMsg = "E2EE マスターキーをクリップボードにコピーしました。"
                    }
                    CompactAction(if (isSyncing) "同期中…" else "今すぐ同期", icon = AppIcon.Refresh, outlined = true) {
                        if (!isSyncing) {
                            isSyncing = true
                            feedbackMsg = "同期を実行しています…"
                            scope.launch {
                                val summary = withContext(Dispatchers.IO) {
                                    UsageCollectWorker.harvestNow(context)
                                    val res = CloudSyncWorker.syncNowDetailed(context)
                                    syncStatusJson = runCatching { JSONObject(NativeBridge.nativeGetSyncStatusJson(dbPath)) }.getOrNull()
                                    res
                                }
                                isSyncing = false
                                feedbackMsg = summary.message
                                onSynced()
                            }
                        }
                    }
                }
                feedbackMsg?.let { msg ->
                    Text(msg, fontFamily = SansFont, fontSize = 11.5.sp, color = colors.textPrimary)
                }
            }
        }

        item {
            CompactPanel("Cloudflare 無料枠モニター (D1 / R2)") {
                val metrics = remember(cfUsageJson) { cfUsageJson?.optJSONArray("metrics").toObjList() }
                val alerts = remember(cfUsageJson) { cfUsageJson?.optJSONArray("alerts").toObjList() }
                val cpuObj = remember(cfUsageJson) { cfUsageJson?.optJSONObject("workers_cpu") }
                val src = cfUsageJson?.optString("source", "unconfigured") ?: "unconfigured"

                Text(
                    when (src) {
                        "graphql" -> "公式 GraphQL Analytics API 監視中（無料枠消費ゼロ）"
                        "worker_ledger_only" -> "Worker 同期台帳キャッシュ表示中（GraphQL トークンを設定すると全7項目を監視できます）"
                        else -> "Cloudflare Account ID と Analytics Read トークンを設定すると D1 / R2 無料枠使用率を確認できます。"
                    },
                    fontFamily = SansFont,
                    fontSize = 11.5.sp,
                    color = colors.textSecondary,
                )

                alerts.forEach { al ->
                    val lvl = al.optString("level", "notice")
                    val alColor = if (lvl == "critical") colors.statusDanger else colors.statusWarn
                    Text(
                        "⚠ ${al.optString("title")}",
                        fontFamily = SansFont,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = alColor,
                    )
                }

                metrics.forEach { m ->
                    val pct = m.optDouble("usage_pct", 0.0)
                    val status = m.optString("status", "ok")
                    val barColor = when (status) {
                        "critical" -> colors.statusDanger
                        "warning", "notice" -> colors.statusWarn
                        else -> colors.stamp
                    }
                    val unit = m.optString("unit", "rows")
                    val used = m.optLong("account_used", 0L)
                    val lim = m.optLong("free_limit", 1L)
                    val valText = if (unit == "bytes") {
                        "${formatDecimalBytesShort(used)} / ${formatDecimalBytesShort(lim)}"
                    } else {
                        "${"%,d".format(used)} / ${"%,d".format(lim)}"
                    }
                    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                "${m.optString("service")} ${m.optString("label")}",
                                fontFamily = SansFont,
                                fontSize = 12.sp,
                                color = colors.textPrimary,
                                modifier = Modifier.weight(1f),
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                "$valText (${"%.1f".format(pct)}%)",
                                fontFamily = SansFont,
                                fontSize = 11.sp,
                                color = barColor,
                            )
                        }
                        Box(
                            Modifier.fillMaxWidth().height(5.dp).background(colors.well, ControlShape),
                        ) {
                            val frac = (pct.toFloat() / 100f).coerceIn(0f, 1f)
                            Box(
                                Modifier.fillMaxWidth(frac).height(5.dp).background(barColor, ControlShape),
                            )
                        }
                    }
                }

                val storage = cfUsageJson?.optJSONObject("cloud_storage")
                val profile = cpuObj?.optJSONObject("profile") ?: storage?.optJSONObject("cpu_profile")
                if (profile != null) {
                    Text("Workers CPU・直近24時間（上限10 ms/回）", fontSize = 12.sp, color = colors.textPrimary)
                    for (kind in listOf("http", "cron")) {
                        val window = profile.optJSONObject(kind) ?: continue
                        val label = if (kind == "http") "HTTP" else "定期実行"
                        val times = listOf("50", "95", "99").joinToString(" / ") {
                            "P$it ${"%.1f".format(window.optDouble("p${it}_ms"))}"
                        }
                        Text("$label ${window.optLong("requests")}回・超過エラー ${window.optLong("exceeded")}件\n$times ms",
                            fontFamily = SansFont, fontSize = 11.sp, color = colors.textMuted)
                    }
                    storage?.optInt("batch_records")?.takeIf { it > 0 }?.let {
                        Text("履歴送信の目安　最大${it}件/回", fontSize = 11.sp, color = colors.textMuted)
                    }
                } else if (cpuObj != null) {
                    Text(
                        "Workers CPU: P50 ${"%.2f".format(cpuObj.optDouble("cpu_p50_ms", 0.0))} ms / P99 ${"%.2f".format(cpuObj.optDouble("cpu_p99_ms", 0.0))} ms (上限 10.0 ms)",
                        fontFamily = SansFont,
                        fontSize = 11.sp,
                        color = colors.textMuted,
                    )
                }

                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (hasCfToken && cfAccountId.isNotBlank()) {
                        CompactAction(
                            if (isRefreshingCf) "取得中…" else "使用量を更新",
                            icon = AppIcon.Refresh,
                            outlined = true,
                        ) {
                            if (!isRefreshingCf) {
                                isRefreshingCf = true
                                scope.launch {
                                    val fresh = withContext(Dispatchers.IO) {
                                        CloudSyncWorker.fetchCloudflareUsageReport(context, forceRefresh = true)
                                    }
                                    cfUsageJson = fresh
                                    isRefreshingCf = false
                                }
                            }
                        }
                    }
                    CompactAction(
                        if (showCfConfig) "監視設定を閉じる" else "GraphQL 監視設定",
                        outlined = true,
                    ) {
                        showCfConfig = !showCfConfig
                    }
                }

                if (showCfConfig) {
                    CompactField(
                        value = cfAccountId,
                        onValueChange = { cfAccountId = it },
                        label = { Text("Cloudflare Account ID (32桁 hex)") },
                    )
                    CompactField(
                        value = cfApiTokenInput,
                        onValueChange = { cfApiTokenInput = it },
                        label = {
                            Text(
                                if (hasCfToken) "Analytics Read トークン（Keystore 保管済）"
                                else "Account Analytics: Read API Token",
                            )
                        },
                        visualTransformation = PasswordVisualTransformation(),
                    )
                    CompactAction("監視設定を保存して取得", highlighted = true) {
                        val err = NativeBridge.nativeSaveCfMonitorConfig(dbPath, cfAccountId.trim(), null, null, null)
                        if (err.isNotEmpty()) {
                            feedbackMsg = err
                            return@CompactAction
                        }
                        if (cfApiTokenInput.isNotBlank()) {
                            KeystoreVault.saveSecret(context, CloudSyncWorker.SECRET_CF_ANALYTICS_TOKEN, cfApiTokenInput.trim())
                            hasCfToken = true
                            cfApiTokenInput = ""
                        }
                        isRefreshingCf = true
                        scope.launch {
                            val fresh = withContext(Dispatchers.IO) {
                                CloudSyncWorker.fetchCloudflareUsageReport(context, forceRefresh = true)
                            }
                            cfUsageJson = fresh
                            isRefreshingCf = false
                            showCfConfig = false
                            feedbackMsg = "Cloudflare 無料枠モニター設定を更新しました。"
                        }
                    }
                }
            }
        }
    }
}

private fun JSONArray?.toObjList(): List<JSONObject> =
    if (this == null) emptyList() else List(length()) { getJSONObject(it) }

private fun formatDecimalBytesShort(bytes: Long): String = when {
    bytes < 1_000L -> "${bytes}B"
    bytes < 1_000_000L -> "${"%.1f".format(bytes / 1_000.0)}KB"
    bytes < 1_000_000_000L -> "${"%.1f".format(bytes / 1_000_000.0)}MB"
    else -> "${"%.2f".format(bytes / 1_000_000_000.0)}GB"
}

private fun openAppSettings(context: Context) {
    context.startActivity(
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
    )
}

@Composable
private fun HealthRow(label: String, ok: Boolean, onFix: () -> Unit) {
    val colors = LocalPastrackerColors.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clickable(role = Role.Button, onClick = onFix)
            .padding(vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, fontFamily = SansFont, fontSize = 13.sp, color = colors.textPrimary, modifier = Modifier.weight(1f))
        Text(
            if (ok) "許可済み" else "設定する ›",
            fontFamily = SansFont,
            fontSize = 11.sp,
            fontWeight = FontWeight.Medium,
            color = if (ok) colors.textSecondary else colors.statusWarn,
        )
    }
}
