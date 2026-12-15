package dev.pastracker.android.ui

import android.app.ActivityManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import dev.pastracker.android.PastrackerApplication
import dev.pastracker.android.collector.CloudSyncWorker
import dev.pastracker.android.collector.UsageCollectWorker
import dev.pastracker.android.core.KeystoreVault
import dev.pastracker.android.core.NativeBridge
import dev.pastracker.android.ui.components.AppEntityBadge
import dev.pastracker.android.ui.components.AppIcon
import dev.pastracker.android.ui.components.CompactAction
import dev.pastracker.android.ui.components.CompactListRow
import dev.pastracker.android.ui.components.CompactPanel
import dev.pastracker.android.ui.components.CompactSegments
import dev.pastracker.android.ui.components.ControlShape
import dev.pastracker.android.ui.components.OutlineIcon
import dev.pastracker.android.ui.components.PanelShape
import dev.pastracker.android.ui.theme.DarkPastrackerColors
import dev.pastracker.android.ui.theme.LightPastrackerColors
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.MonoFont
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.formatCategoryLabel
import dev.pastracker.android.ui.theme.formatDurationShort
import dev.pastracker.android.ui.theme.formatTimestampShortJa
import dev.pastracker.android.ui.theme.parseHexColor
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.compose.runtime.rememberCoroutineScope
import org.json.JSONArray
import org.json.JSONObject

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        setContent {
            PastrackerAndroidApp()
        }
    }
}

private enum class Screen(val title: String, val label: String, val icon: AppIcon) {
    Timeline("タイムライン", "タイムライン", AppIcon.Timeline),
    Apps("アプリ・サイト", "アプリ", AppIcon.Apps),
    Web("履歴検索", "検索", AppIcon.Web),
    Settings("設定", "設定", AppIcon.Settings),
}

private val deviceScopes = listOf("all" to "すべて", "windows" to "Windows", "android" to "Android")
private val historyKindOptions = listOf("all" to "すべて", "web" to "Web", "app" to "アプリ")
private val historyPeriodOptions = listOf(30 to "30日", 90 to "90日", 0 to "全期間")

@Composable
private fun PastrackerAndroidApp() {
    val context = LocalContext.current
    val uiPrefs = remember { context.getSharedPreferences("pastracker_ce_prefs", Context.MODE_PRIVATE) }
    var darkMode by rememberSaveable { mutableStateOf(uiPrefs.getBoolean("dark_mode", true)) }
    var screen by rememberSaveable { mutableStateOf(Screen.Timeline) }
    var scope by rememberSaveable { mutableStateOf("all") }
    var cutoffHour by rememberSaveable { mutableIntStateOf(uiPrefs.getInt("day_cutoff_hour", 4)) }
    var headerActiveSec by remember { mutableIntStateOf(0) }
    var isPaused by remember { mutableStateOf(false) }
    var appsJson by remember { mutableStateOf<JSONObject?>(null) }
    var historyJson by remember { mutableStateOf<JSONObject?>(null) }
    var historyLoading by remember { mutableStateOf(false) }
    var webQuery by rememberSaveable { mutableStateOf("") }
    var historyKind by rememberSaveable { mutableStateOf("all") }
    var historyDays by rememberSaveable { mutableIntStateOf(30) }
    var reloadTick by remember { mutableIntStateOf(0) }

    BackHandler(enabled = screen != Screen.Timeline) { screen = Screen.Timeline }

    LaunchedEffect(screen, scope, cutoffHour, reloadTick) {
        withContext(Dispatchers.IO) {
            val nowMs = System.currentTimeMillis()
            val dbPath = PastrackerApplication.dbPath(context)
            NativeBridge.nativeInitDb(dbPath, false, nowMs)
            // 起動時に即時差分回収（15ms 未満）を実行し、集計を最新化
            if (screen != Screen.Timeline) UsageCollectWorker.harvestNow(context)

            runCatching {
                JSONObject(NativeBridge.nativeGetTimelineDayViewJson(dbPath, null, cutoffHour, scope, nowMs))
            }.onSuccess { summary ->
                headerActiveSec = summary.optInt("active_sec", 0)
                isPaused = summary.optJSONObject("pause_state")?.optBoolean("is_paused", false) ?: false
            }

            if (screen == Screen.Apps) {
                appsJson = runCatching {
                    JSONObject(NativeBridge.nativeGetAppsSitesViewJson(dbPath, null, "week", cutoffHour, scope, nowMs))
                }.getOrNull()
            }
        }
    }

    LaunchedEffect(screen, cutoffHour, webQuery, historyKind, historyDays, reloadTick) {
        if (screen != Screen.Web) return@LaunchedEffect
        val isCloudSearch = historyDays <= 0 || historyDays > 30
        if (isCloudSearch && webQuery.isNotEmpty()) {
            delay(700)
        }
        historyLoading = true
        val res = withContext(Dispatchers.IO) {
            CloudSyncWorker.searchHistory(context, webQuery, historyKind, historyDays, cutoffHour)
        }
        historyJson = res
        historyLoading = false
    }

    val colors = if (darkMode) DarkPastrackerColors else LightPastrackerColors

    SideEffect {
        (context as? MainActivity)?.window?.let { window ->
            val controller = WindowCompat.getInsetsController(window, window.decorView)
            controller.isAppearanceLightStatusBars = !darkMode
            controller.isAppearanceLightNavigationBars = !darkMode
        }
    }
    val baseScheme = if (darkMode) darkColorScheme() else lightColorScheme()
    MaterialTheme(colorScheme = baseScheme.copy(
        primary = colors.stampText, onSurface = colors.textPrimary, onSurfaceVariant = colors.textSecondary,
        background = colors.canvas, surface = colors.card, outline = colors.borderStrong,
    )) {
        CompositionLocalProvider(LocalPastrackerColors provides colors) {
            Column(Modifier.fillMaxSize().background(colors.navigation).safeDrawingPadding()) {
                Column(
                    Modifier.weight(1f).fillMaxWidth().background(colors.canvas),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Row(
                        Modifier.widthIn(max = 680.dp).fillMaxWidth().heightIn(min = 52.dp)
                            .padding(horizontal = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(screen.title, Modifier.weight(1f), color = colors.textPrimary,
                            fontFamily = SansFont, fontSize = 22.sp, lineHeight = 29.sp,
                            fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        CompactAction(
                            label = if (isPaused) "一時停止中" else formatDurationShort(headerActiveSec),
                            icon = if (isPaused) AppIcon.Play else AppIcon.Pause,
                            description = if (isPaused) "記録を再開" else "記録を1時間一時停止",
                            highlighted = !isPaused,
                            warning = isPaused,
                        ) {
                            val dbPath = PastrackerApplication.dbPath(context)
                            val nowMs = System.currentTimeMillis()
                            if (isPaused) {
                                NativeBridge.nativeResume(dbPath, PastrackerApplication.sourceId(context), nowMs)
                            } else {
                                NativeBridge.nativeSetPause(dbPath, nowMs, 60)
                            }
                            reloadTick++
                        }
                    }
                    HorizontalDivider(color = colors.borderSubtle)
                    Column(Modifier.widthIn(max = 680.dp).fillMaxSize().padding(horizontal = 14.dp)) {
                        if (screen != Screen.Web && screen != Screen.Settings) {
                            CompactSegments(deviceScopes, scope, { scope = it })
                        } else {
                            Spacer(Modifier.height(10.dp))
                        }
                        when (screen) {
                            Screen.Timeline -> AndroidTimelineScreen(
                                scope = scope,
                                cutoffHour = cutoffHour,
                                reloadTick = reloadTick,
                                darkMode = darkMode,
                                onTodayStatus = { activeSec, paused ->
                                    headerActiveSec = activeSec
                                    isPaused = paused
                                },
                            )
                            Screen.Apps -> AndroidAppsScreen(appsJson)
                            Screen.Web -> AndroidWebHistoryScreen(
                                context = context,
                                query = webQuery,
                                onQueryChange = { webQuery = it },
                                kind = historyKind,
                                onKindChange = { historyKind = it },
                                days = historyDays,
                                onDaysChange = { historyDays = it },
                                loading = historyLoading,
                                response = historyJson,
                            )
                            Screen.Settings -> AndroidSettingsScreen(
                                context = context,
                                darkMode = darkMode,
                                cutoffHour = cutoffHour,
                                onToggleDark = {
                                    darkMode = it
                                    uiPrefs.edit().putBoolean("dark_mode", it).apply()
                                },
                                onChangeCutoff = {
                                    cutoffHour = it
                                    uiPrefs.edit().putInt("day_cutoff_hour", it).apply()
                                },
                                onSynced = { reloadTick++ },
                            )
                        }
                    }
                }
                ScreenNavigation(screen) { screen = it }
            }
        }
    }
}

@Composable
private fun ScreenNavigation(selected: Screen, onSelect: (Screen) -> Unit) {
    val colors = LocalPastrackerColors.current
    HorizontalDivider(color = colors.borderSubtle)
    Box(Modifier.fillMaxWidth().background(colors.navigation), contentAlignment = Alignment.Center) {
        Row(Modifier.widthIn(max = 680.dp).fillMaxWidth().height(IntrinsicSize.Min).selectableGroup()) {
            Screen.entries.forEach { screen ->
                val active = screen == selected
                val tint = if (active) colors.stampText else colors.textSecondary
                Column(
                    Modifier.weight(1f).fillMaxHeight().heightIn(min = 53.dp)
                        .semantics { contentDescription = screen.title }
                        .selectable(active, role = Role.Tab) { onSelect(screen) }
                        .padding(vertical = 4.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterVertically),
                ) {
                    Box(Modifier.size(width = 35.dp, height = 23.dp)
                        .background(if (active) colors.stampSoft else Color.Transparent, ControlShape),
                        contentAlignment = Alignment.Center) {
                        OutlineIcon(screen.icon, tint)
                    }
                    Text(screen.label, Modifier.clearAndSetSemantics {}, color = tint,
                        fontFamily = SansFont, fontSize = 10.sp, lineHeight = 13.sp,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                        maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

@Composable
private fun AndroidAppsScreen(json: JSONObject?) {
    val colors = LocalPastrackerColors.current
    val rows = remember(json) { json?.optJSONArray("items").toObjectList() }
    if (rows.isEmpty()) {
        ScreenMessage(if (json == null) "アプリ・サイトを読み込んでいます…" else "この期間に利用したアプリ・サイトはありません。")
        return
    }
    LazyColumn(Modifier.clip(PanelShape), contentPadding = PaddingValues(bottom = 14.dp)) {
        items(rows) { entity ->
            Column(Modifier.background(colors.card)) {
                EntityListRow(entity)
                HorizontalDivider(color = colors.borderSubtle)
            }
        }
    }
}

private fun JSONArray?.toObjectList(): List<JSONObject> =
    if (this == null) emptyList() else List(length()) { getJSONObject(it) }

@Composable
private fun EntityListRow(entity: JSONObject) {
    val colors = LocalPastrackerColors.current
    val catLabel = entity.optString("category_name").ifBlank { formatCategoryLabel(entity.optString("category")) }
    val entityKey = entity.optString("key")
    CompactListRow(
        title = entity.optString("display_name"),
        subtitle = "$catLabel · ${entity.optInt("visits")}回",
        value = formatDurationShort(entity.optInt("duration_sec")),
        leading = {
            val swatch = parseHexColor(entity.optString("brand_color"), colors.stamp)
            AppEntityBadge(entityKey = entityKey, brandColor = swatch, size = 24.dp)
        },
    )
}

@Composable
private fun AndroidWebHistoryScreen(
    context: Context,
    query: String,
    onQueryChange: (String) -> Unit,
    kind: String,
    onKindChange: (String) -> Unit,
    days: Int,
    onDaysChange: (Int) -> Unit,
    loading: Boolean,
    response: JSONObject?,
) {
    val colors = LocalPastrackerColors.current
    val itemsArr = remember(response) { response?.optJSONArray("items") }
    val r2Scanned = remember(response) { response?.optInt("r2_partitions_scanned", 0) ?: 0 }
    val rows = remember(itemsArr) { itemsArr.toObjectList() }
    var expandedId by remember(query, kind, days) { mutableStateOf<String?>(null) }
    var copiedId by remember { mutableStateOf<String?>(null) }

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
            value = query,
            onValueChange = onQueryChange,
            modifier = Modifier.fillMaxWidth(),
            placeholder = { Text("タイトル・URL・アプリ名を検索", fontSize = 13.sp) },
            leadingIcon = { OutlineIcon(AppIcon.Search, colors.textMuted) },
            shape = ControlShape,
            singleLine = true,
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            CompactSegments(
                options = historyKindOptions,
                selected = kind,
                onSelect = onKindChange,
                modifier = Modifier.weight(1.1f),
            )
            CompactSegments(
                options = historyPeriodOptions,
                selected = days,
                onSelect = onDaysChange,
                modifier = Modifier.weight(1f),
            )
        }
        if (r2Scanned > 0) {
            Text(
                "R2 保管庫 ${r2Scanned}区分を走査して統合表示中",
                fontFamily = SansFont,
                fontSize = 11.sp,
                color = colors.textMuted,
            )
        }
        LazyColumn(Modifier.clip(PanelShape), contentPadding = PaddingValues(bottom = 14.dp)) {
            if (rows.isEmpty()) item {
                val emptyText = when {
                    loading || response == null -> "履歴を検索しています…"
                    days <= 0 || days > 30 -> "一致する履歴はありません（全期間検索には設定画面でアプリ同期トークンと共通マスターキーを設定してください）。"
                    else -> "直近キャッシュに一致する履歴はありません。「全期間」に切り替えるとクラウド保管分も検索できます。"
                }
                ScreenMessage(emptyText)
            }
            items(rows, key = { "${it.optString("item_kind", "web")}:${it.getString("record_id")}" }) { v ->
                val id = v.getString("record_id")
                val itemKind = v.optString("item_kind", "web")
                val isApp = itemKind == "app"
                val rowKey = "$itemKind:$id"
                val expanded = expandedId == rowKey
                val url = if (v.isNull("url")) "" else v.optString("url")
                val subtitle = v.optString("subtitle").ifBlank { url }
                val title = v.optString("title").ifBlank { subtitle }
                val activeSec = v.optInt("active_sec", 0)
                val durPart = if (activeSec > 0) {
                    val prefix = if (isApp) "利用 " else "閲覧 "
                    " · $prefix${formatDurationShort(activeSec)}"
                } else ""
                val pages = v.optJSONArray("pages")
                val pageCount = pages?.length() ?: 0
                val countPart = if (pageCount > 1) " · ${pageCount}ページ" else ""
                val metaLine = "${v.optString("logical_date")} ${v.optString("time_label")}$countPart$durPart · $subtitle"

                Column(Modifier.background(colors.card)) {
                    Column(
                        Modifier.heightIn(min = 48.dp).clickable(
                            role = Role.Button,
                            onClickLabel = if (expanded) "詳細を閉じる" else "詳細を開く",
                            onClick = { expandedId = if (expanded) null else rowKey },
                        ),
                    ) {
                        CompactListRow(title, metaLine, expanded = expanded)
                    }
                    if (expanded) {
                        val details = pages.toObjectList()
                        if (details.isEmpty()) {
                            HistoryActions(context, if (isApp) title else url, isApp, copiedId == rowKey) {
                                copiedId = rowKey
                            }
                        } else {
                            details.forEach { page ->
                                val pageUrl = page.optString("url")
                                val pageKey = page.getString("record_id")
                                val uri = Uri.parse(pageUrl)
                                val pageNum = listOf("page", "paged", "pg", "p")
                                    .firstNotNullOfOrNull { uri.getQueryParameter(it)?.toIntOrNull() }
                                    ?: Regex("/page/(\\d{1,9})(?:/|$)").find(uri.path.orEmpty())
                                        ?.groupValues?.getOrNull(1)?.toIntOrNull()
                                val offsetPair = if (pageNum == null) {
                                    listOf("offset", "start", "first", "b").firstNotNullOfOrNull { key ->
                                        uri.getQueryParameter(key)?.toIntOrNull()?.let { "$key=$it" }
                                    }
                                } else null
                                val label = when {
                                    pageNum != null -> "${pageNum}ページ目 · "
                                    offsetPair != null -> "$offsetPair · "
                                    else -> ""
                                }
                                Text(
                                    "${page.optString("time_label")} · $label$pageUrl",
                                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                                    color = colors.textMuted,
                                    fontSize = 12.sp,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                HistoryActions(context, pageUrl, false, copiedId == pageKey) {
                                    copiedId = pageKey
                                }
                            }
                        }
                    }
                    HorizontalDivider(color = colors.borderSubtle)
                }
            }
        }
    }
}

@Composable
private fun HistoryActions(
    context: Context,
    target: String,
    isApp: Boolean,
    copied: Boolean,
    onCopied: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, bottom = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (!isApp && (target.startsWith("https://") || target.startsWith("http://"))) {
            CompactAction(
                label = "ブラウザで開く",
                description = "既定のブラウザでURLを開く",
                highlighted = true,
                outlined = true,
            ) {
                runCatching {
                    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(target)).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    context.startActivity(intent)
                }
            }
        }
        if (target.isNotEmpty()) {
            CompactAction(
                label = if (copied) "コピー済" else if (isApp) "タイトルをコピー" else "URLをコピー",
                description = "クリップボードにコピー",
                outlined = true,
            ) {
                val cm = context.getSystemService(ClipboardManager::class.java)
                cm?.setPrimaryClip(ClipData.newPlainText("pastracker", target))
                onCopied()
            }
        }
    }
}

@Composable
private fun AndroidSettingsScreen(
    context: Context,
    darkMode: Boolean,
    cutoffHour: Int,
    onToggleDark: (Boolean) -> Unit,
    onChangeCutoff: (Int) -> Unit,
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

    LazyColumn(verticalArrangement = Arrangement.spacedBy(10.dp), contentPadding = PaddingValues(bottom = 14.dp)) {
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
            CompactPanel("1日の区切り時刻") {
                CompactSegments(listOf(0, 2, 3, 4, 5, 6).map { it to "0$it:00" }, cutoffHour, onChangeCutoff)
            }
        }
        item {
            CompactPanel("外観テーマ") {
                CompactSegments(listOf(true to "ダーク（Obsidian）", false to "ライト（Daylight）"), darkMode, onToggleDark)
            }
        }
        item {
            CompactPanel("クラウド双方向同期（Cloudflare D1 + R2）") {
                val pending = syncStatusJson?.optInt("pending_count", 0) ?: 0
                val lastPush = syncStatusJson?.optLong("last_push_at", 0L) ?: 0L
                val lastPull = syncStatusJson?.optLong("last_pull_at", 0L) ?: 0L
                val batchSeq = syncStatusJson?.optLong("last_pull_batch_seq", 0L) ?: 0L

                Text(
                    "送信待ち: ${pending}件 · 送信: ${formatTimestampShortJa(lastPush)} · 受信: ${if (lastPull > 0L) "#$batchSeq (${formatTimestampShortJa(lastPull)})" else "未受信"}",
                    fontFamily = MonoFont,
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
                            fontFamily = MonoFont,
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
                OutlinedTextField(
                    value = endpoint,
                    onValueChange = { endpoint = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("Cloudflare Workers API URL") },
                    shape = ControlShape,
                    singleLine = true,
                )
                OutlinedTextField(
                    value = ingestToken,
                    onValueChange = { ingestToken = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text(if (hasIngestToken) "書込専用トークン pst_ing_*（Keystore 保管済）" else "書込専用トークン (pst_ing_*)") },
                    visualTransformation = PasswordVisualTransformation(),
                    shape = ControlShape,
                    singleLine = true,
                )
                OutlinedTextField(
                    value = appSyncToken,
                    onValueChange = { appSyncToken = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text(if (hasAppSyncToken) "双方向同期トークン pst_app_*（Keystore 保管済）" else "双方向同期トークン (pst_app_* · PC履歴受信)") },
                    visualTransformation = PasswordVisualTransformation(),
                    shape = ControlShape,
                    singleLine = true,
                )
                OutlinedTextField(
                    value = e2eeMasterKeyInput,
                    onValueChange = { e2eeMasterKeyInput = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = {
                        Text(
                            if (e2eeKeyId.isNotEmpty()) "E2EE マスターキー（Key ID: $e2eeKeyId）"
                            else "E2EE マスターキー (pst_e2ee_* · PCと共通鍵)",
                        )
                    },
                    visualTransformation = PasswordVisualTransformation(),
                    shape = ControlShape,
                    singleLine = true,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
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
                    Text(msg, fontFamily = SansFont, fontSize = 11.5.sp, color = colors.stampText)
                }
            }
        }
        item {
            CompactPanel("Cloudflare 無料枠モニター (D1 / R2)") {
                val metrics = remember(cfUsageJson) { cfUsageJson?.optJSONArray("metrics").toObjectList() }
                val alerts = remember(cfUsageJson) { cfUsageJson?.optJSONArray("alerts").toObjectList() }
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
                    val alColor = if (lvl == "critical") Color(0xFFF87171) else colors.devAndroidText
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
                        "critical" -> Color(0xFFF87171)
                        "warning", "notice" -> colors.devAndroidText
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
                                fontFamily = MonoFont,
                                fontSize = 11.sp,
                                color = barColor,
                            )
                        }
                        Box(
                            Modifier.fillMaxWidth().height(5.dp).background(colors.navigation, ControlShape),
                        ) {
                            val frac = (pct.toFloat() / 100f).coerceIn(0f, 1f)
                            Box(
                                Modifier.fillMaxWidth(frac).height(5.dp).background(barColor, ControlShape),
                            )
                        }
                    }
                }

                if (cpuObj != null) {
                    Text(
                        "Workers CPU: P50 ${"%.2f".format(cpuObj.optDouble("cpu_p50_ms", 0.0))} ms / P99 ${"%.2f".format(cpuObj.optDouble("cpu_p99_ms", 0.0))} ms (上限 10.0 ms)",
                        fontFamily = MonoFont,
                        fontSize = 11.sp,
                        color = colors.textMuted,
                    )
                }

                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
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
                    OutlinedTextField(
                        value = cfAccountId,
                        onValueChange = { cfAccountId = it },
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text("Cloudflare Account ID (32桁 hex)") },
                        shape = ControlShape,
                        singleLine = true,
                    )
                    OutlinedTextField(
                        value = cfApiTokenInput,
                        onValueChange = { cfApiTokenInput = it },
                        modifier = Modifier.fillMaxWidth(),
                        label = {
                            Text(
                                if (hasCfToken) "Analytics Read トークン（Keystore 保管済）"
                                else "Account Analytics: Read API Token",
                            )
                        },
                        visualTransformation = PasswordVisualTransformation(),
                        shape = ControlShape,
                        singleLine = true,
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
            fontWeight = FontWeight.Bold,
            color = if (ok) colors.stampText else colors.devAndroidText,
        )
    }
}

@Composable
private fun ScreenMessage(message: String) {
    val colors = LocalPastrackerColors.current
    CompactPanel {
        Text(message, color = colors.textSecondary, fontSize = 13.sp, fontFamily = SansFont)
    }
}
