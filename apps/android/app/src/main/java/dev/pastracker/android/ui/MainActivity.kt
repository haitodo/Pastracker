package dev.pastracker.android.ui

import android.content.Context
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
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
import androidx.compose.runtime.rememberCoroutineScope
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
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import dev.pastracker.android.PastrackerApplication
import dev.pastracker.android.collector.CloudSyncWorker
import dev.pastracker.android.collector.UsageCollectWorker
import dev.pastracker.android.core.NativeBridge
import dev.pastracker.android.ui.components.AppIcon
import dev.pastracker.android.ui.components.CompactAction
import dev.pastracker.android.ui.components.CompactSegments
import dev.pastracker.android.ui.components.ControlShape
import dev.pastracker.android.ui.components.OutlineIcon
import dev.pastracker.android.ui.components.PillShape
import dev.pastracker.android.ui.components.refreshCachedAppIcons
import dev.pastracker.android.ui.theme.DarkPastrackerColors
import dev.pastracker.android.ui.theme.LightPastrackerColors
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.MonoFont
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.formatDurationCompact
import dev.pastracker.android.ui.theme.formatDurationShort
import dev.pastracker.android.ui.timeline.CategoryDef
import dev.pastracker.android.ui.timeline.CategoryManagerSheet
import dev.pastracker.android.ui.timeline.TimelineJsonParser
import dev.pastracker.android.ui.timeline.TimelineMode
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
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

private enum class MainTab(val title: String, val label: String, val icon: AppIcon) {
    Timeline("タイムライン", "タイムライン", AppIcon.Timeline),
    Apps("アプリ・サイト", "アプリ", AppIcon.Apps),
    History("履歴検索", "検索", AppIcon.Web),
}

private val deviceScopes = listOf("all" to "すべて", "windows" to "Win", "android" to "Android")

@Composable
private fun PastrackerAndroidApp() {
    val context = LocalContext.current
    val coroutineScope = rememberCoroutineScope()
    val uiPrefs = remember { context.getSharedPreferences("pastracker_ce_prefs", Context.MODE_PRIVATE) }

    var darkMode by rememberSaveable { mutableStateOf(uiPrefs.getBoolean("dark_mode", true)) }
    var tab by rememberSaveable { mutableStateOf(MainTab.Timeline) }
    var showSettings by rememberSaveable { mutableStateOf(false) }
    var scope by rememberSaveable { mutableStateOf("all") }
    var cutoffHour by rememberSaveable { mutableIntStateOf(uiPrefs.getInt("day_cutoff_hour", 4)) }

    var headerActiveSec by remember { mutableIntStateOf(0) }
    var isPaused by remember { mutableStateOf(false) }
    var todayStartLabel by remember { mutableStateOf<String?>(null) }
    var timelineSummary by remember { mutableStateOf<TimelineHeaderSummary?>(null) }
    var appsSummaryText by remember { mutableStateOf("") }
    var historySummaryText by remember { mutableStateOf("") }

    var categories by remember { mutableStateOf<List<CategoryDef>>(emptyList()) }
    var appsPeriod by rememberSaveable { mutableStateOf("week") }
    var appsJson by remember { mutableStateOf<JSONObject?>(null) }
    var historyJson by remember { mutableStateOf<JSONObject?>(null) }
    var historyLoading by remember { mutableStateOf(false) }
    var webQuery by rememberSaveable { mutableStateOf("") }
    var historyKind by rememberSaveable { mutableStateOf("all") }
    var historyDomain by rememberSaveable { mutableStateOf<String?>(null) }
    var historyDays by rememberSaveable { mutableIntStateOf(30) }

    var reloadTick by remember { mutableIntStateOf(0) }
    var quickSyncing by remember { mutableStateOf(false) }
    var syncNotice by remember { mutableStateOf<Pair<String, Boolean>?>(null) }
    var showPauseSheet by remember { mutableStateOf(false) }
    var showCategorySheet by remember { mutableStateOf(false) }
    var activeDetailRequest by remember { mutableStateOf<EntityDetailRequest?>(null) }

    BackHandler(enabled = showSettings || tab != MainTab.Timeline) {
        if (showSettings) {
            showSettings = false
        } else {
            tab = MainTab.Timeline
        }
    }

    fun performTimedPause(minutes: Int?) {
        coroutineScope.launch {
            withContext(Dispatchers.IO) {
                val dbPath = PastrackerApplication.dbPath(context)
                NativeBridge.nativeSetPause(dbPath, System.currentTimeMillis(), minutes ?: 0)
            }
            showPauseSheet = false
            reloadTick++
        }
    }

    fun performResume() {
        coroutineScope.launch {
            withContext(Dispatchers.IO) {
                val dbPath = PastrackerApplication.dbPath(context)
                NativeBridge.nativeResume(dbPath, PastrackerApplication.sourceId(context), System.currentTimeMillis())
            }
            showPauseSheet = false
            reloadTick++
        }
    }

    fun performQuickSync() {
        if (quickSyncing) return
        quickSyncing = true
        syncNotice = null
        coroutineScope.launch {
            val res = withContext(Dispatchers.IO) {
                UsageCollectWorker.harvestNow(context)
                CloudSyncWorker.syncNowDetailed(context)
            }
            refreshCachedAppIcons()
            quickSyncing = false
            syncNotice = res.message to (!res.ok && !res.skipped)
            reloadTick++
        }
    }

    // Search the freshly collected sessions and package labels, even on the first tab visit.
    var historyReady by remember(tab, showSettings, scope, cutoffHour, reloadTick) { mutableStateOf(false) }
    LaunchedEffect(tab, showSettings, scope, cutoffHour, appsPeriod, reloadTick) {
        withContext(Dispatchers.IO) {
            val nowMs = System.currentTimeMillis()
            val dbPath = PastrackerApplication.dbPath(context)
            NativeBridge.nativeInitDb(dbPath, false, nowMs)
            if (showSettings || tab != MainTab.Timeline) {
                UsageCollectWorker.harvestNow(context)
                if (!showSettings && tab == MainTab.History) historyReady = true
            }

            runCatching {
                TimelineJsonParser.parseCategoriesJson(NativeBridge.nativeListCategoriesJson(dbPath))
            }.onSuccess { cats ->
                if (cats.isNotEmpty()) categories = cats
            }

            if (showSettings || tab != MainTab.Timeline) {
                runCatching {
                    JSONObject(NativeBridge.nativeGetTimelineDayViewJson(dbPath, null, cutoffHour, scope, nowMs))
                }.onSuccess { summary ->
                    headerActiveSec = summary.optInt("active_sec", 0)
                    isPaused = summary.optJSONObject("pause_state")?.optBoolean("is_paused", false) ?: false
                    val sumObj = summary.optJSONObject("summary")
                    todayStartLabel = if (sumObj == null || sumObj.isNull("start_label")) null
                        else sumObj.optString("start_label").takeIf { it.isNotBlank() }
                }
            }

            if (!showSettings && tab == MainTab.Apps) {
                appsJson = runCatching {
                    JSONObject(
                        NativeBridge.nativeGetAppsSitesViewJson(
                            dbPath,
                            null,
                            appsPeriod,
                            cutoffHour,
                            scope,
                            nowMs,
                        ),
                    )
                }.getOrNull()
            }
        }
    }

    val historyOriginKind = when (scope) {
        "windows" -> 0
        "android" -> 1
        else -> -1
    }

    LaunchedEffect(historyReady, cutoffHour, webQuery, historyKind, historyDomain, historyDays, historyOriginKind, reloadTick) {
        if (!historyReady) return@LaunchedEffect
        val isCloudSearch = historyDays <= 0 || historyDays > 30
        if (isCloudSearch && webQuery.isNotEmpty()) {
            delay(700)
        } else if (webQuery.isNotEmpty()) {
            delay(120)
        }
        historyLoading = true
        val res = withContext(Dispatchers.IO) {
            CloudSyncWorker.searchHistory(
                context = context,
                query = webQuery,
                kind = historyKind,
                days = historyDays,
                dayCutoffHour = cutoffHour,
                domain = historyDomain,
                originKind = historyOriginKind,
            )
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
    MaterialTheme(
        colorScheme = baseScheme.copy(
            primary = colors.stampText,
            onSurface = colors.textPrimary,
            onSurfaceVariant = colors.textSecondary,
            background = colors.canvas,
            surface = colors.card,
            outline = colors.borderStrong,
        ),
    ) {
        CompositionLocalProvider(LocalPastrackerColors provides colors) {
            Column(Modifier.fillMaxSize().background(colors.navigation).safeDrawingPadding()) {
                Column(
                    Modifier.weight(1f).fillMaxWidth().background(colors.canvas),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    // Unified Top Bar (Windows TitleBar parity: title + live status + quick sync + settings icon)
                    if (showSettings) {
                        Row(
                            modifier = Modifier
                                .widthIn(max = 760.dp)
                                .fillMaxWidth()
                                .heightIn(min = 50.dp)
                                .background(colors.navigation)
                                .padding(horizontal = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            CompactAction(
                                icon = AppIcon.Back,
                                description = "戻る",
                                compactTouch = true,
                            ) {
                                showSettings = false
                            }
                            Text(
                                text = "設定",
                                modifier = Modifier.weight(1f),
                                color = colors.textPrimary,
                                fontFamily = SansFont,
                                fontSize = 18.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            CompactAction(
                                icon = if (darkMode) AppIcon.Sun else AppIcon.Moon,
                                description = if (darkMode) "ライトモードに切替" else "ダークモードに切替",
                                compactTouch = true,
                            ) {
                                darkMode = !darkMode
                                uiPrefs.edit().putBoolean("dark_mode", darkMode).apply()
                            }
                        }
                    } else {
                        Row(
                            modifier = Modifier
                                .widthIn(max = 760.dp)
                                .fillMaxWidth()
                                .heightIn(min = 50.dp)
                                .background(colors.navigation)
                                .padding(start = 12.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text(
                                    text = tab.title,
                                    color = colors.textPrimary,
                                    fontFamily = SansFont,
                                    fontSize = 17.sp,
                                    lineHeight = 20.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                HeaderContextSubtitle(
                                    tab = tab,
                                    timelineSummary = timelineSummary,
                                    appsSummaryText = appsSummaryText,
                                    historySummaryText = historySummaryText,
                                )
                            }

                            // Live status / timed pause trigger pill
                            Row(
                                modifier = Modifier
                                    .clip(PillShape)
                                    .background(if (isPaused) colors.devAndroidSoft else colors.stampSoft)
                                    .border(
                                        width = 1.dp,
                                        color = if (isPaused) colors.devAndroid.copy(alpha = 0.5f) else colors.stamp.copy(alpha = 0.35f),
                                        shape = PillShape,
                                    )
                                    .clickable(role = Role.Button) { showPauseSheet = true }
                                    .padding(horizontal = 9.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Box(
                                    Modifier
                                        .size(6.dp)
                                        .background(if (isPaused) colors.devAndroid else colors.statusLive, CircleShape),
                                )
                                Text(
                                    text = if (isPaused) "一時停止" else formatDurationCompact(headerActiveSec),
                                    fontFamily = MonoFont,
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = if (isPaused) colors.devAndroidText else colors.stampText,
                                    maxLines = 1,
                                )
                            }

                            // Quick Sync button
                            CompactAction(
                                icon = AppIcon.Refresh,
                                description = if (quickSyncing) "同期中" else "今すぐ同期",
                                highlighted = quickSyncing,
                                enabled = !quickSyncing,
                                compactTouch = true,
                                onClick = ::performQuickSync,
                            )

                            // Settings button (top-right, outside bottom tabs)
                            CompactAction(
                                icon = AppIcon.Settings,
                                description = "設定を開く",
                                compactTouch = true,
                                onClick = { showSettings = true },
                            )
                        }

                        // Global device scope selector shared across Timeline, Apps, and History
                        Box(
                            modifier = Modifier
                                .widthIn(max = 760.dp)
                                .fillMaxWidth()
                                .background(colors.navigation)
                                .padding(horizontal = 10.dp, vertical = 2.dp),
                        ) {
                            CompactSegments(
                                options = deviceScopes,
                                selected = scope,
                                onSelect = { scope = it },
                                height = 28.dp,
                                dotColor = { key ->
                                    when (key) {
                                        "windows" -> colors.devPc
                                        "android" -> colors.devAndroid
                                        else -> null
                                    }
                                },
                            )
                        }
                    }

                    HorizontalDivider(color = colors.borderSubtle)

                    // Optional sync status banner
                    syncNotice?.let { (msg, failed) ->
                        Row(
                            modifier = Modifier
                                .widthIn(max = 760.dp)
                                .fillMaxWidth()
                                .background(if (failed) colors.statusDanger.copy(alpha = 0.14f) else colors.stampSoft)
                                .padding(horizontal = 12.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = msg,
                                modifier = Modifier.weight(1f),
                                fontFamily = SansFont,
                                fontSize = 11.5.sp,
                                color = if (failed) colors.statusDanger else colors.stampText,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = "閉じる",
                                fontFamily = SansFont,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = if (failed) colors.statusDanger else colors.stampText,
                                modifier = Modifier.clickable { syncNotice = null },
                            )
                        }
                        HorizontalDivider(color = colors.borderSubtle)
                    }

                    // Main Content Body
                    Box(Modifier.widthIn(max = 760.dp).weight(1f).fillMaxWidth()) {
                        if (showSettings) {
                            AndroidSettingsScreen(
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
                                onOpenCategoryManager = { showCategorySheet = true },
                                onSynced = {
                                    refreshCachedAppIcons()
                                    reloadTick++
                                },
                            )
                        } else {
                            when (tab) {
                                MainTab.Timeline -> AndroidTimelineScreen(
                                    scope = scope,
                                    cutoffHour = cutoffHour,
                                    reloadTick = reloadTick,
                                    darkMode = darkMode,
                                    onTodayStatus = { activeSec, paused, startLabel ->
                                        headerActiveSec = activeSec
                                        isPaused = paused
                                        todayStartLabel = startLabel
                                    },
                                    onHeaderSummary = { timelineSummary = it },
                                    onCategoriesLoaded = { cats ->
                                        if (cats.isNotEmpty()) categories = cats
                                    },
                                    onResumeCollection = ::performResume,
                                    onOpenCategoryManager = { showCategorySheet = true },
                                    onInspectEntity = { entityKey, backLabel ->
                                        activeDetailRequest = EntityDetailRequest(
                                            key = entityKey,
                                            period = "week",
                                            scope = scope,
                                            backLabel = backLabel,
                                        )
                                    },
                                )
                                MainTab.Apps -> AndroidAppsScreen(
                                    json = appsJson,
                                    period = appsPeriod,
                                    onChangePeriod = { appsPeriod = it },
                                    onSelectEntity = { key ->
                                        activeDetailRequest = EntityDetailRequest(
                                            key = key,
                                            period = appsPeriod,
                                            scope = scope,
                                        )
                                    },
                                    onOpenCategoryManager = { showCategorySheet = true },
                                    onSummaryText = { appsSummaryText = it },
                                )
                                MainTab.History -> AndroidHistoryScreen(
                                    context = context,
                                    scope = scope,
                                    query = webQuery,
                                    onQueryChange = { webQuery = it },
                                    kind = historyKind,
                                    onKindChange = { historyKind = it },
                                    domainFilter = historyDomain,
                                    onDomainFilterChange = { historyDomain = it },
                                    days = historyDays,
                                    onDaysChange = { historyDays = it },
                                    loading = !historyReady || historyLoading,
                                    response = historyJson,
                                    onRefresh = { reloadTick++ },
                                    onInspectItem = { entityKey, inspectItem ->
                                        activeDetailRequest = EntityDetailRequest(
                                            key = entityKey,
                                            period = "all",
                                            scope = "all",
                                            historySummary = inspectItem,
                                        )
                                    },
                                    onSummaryText = { historySummaryText = it },
                                )
                            }
                        }
                    }
                }

                // 3-tab bottom navigation (Settings moved out to top-right header icon)
                if (!showSettings) {
                    BottomTabBar(selected = tab, onSelect = { tab = it })
                }
            }

            // Timed pause / resume menu bottom sheet (Windows TitleBar pause menu parity)
            if (showPauseSheet) {
                PauseMenuSheet(
                    activeSec = headerActiveSec,
                    isPaused = isPaused,
                    startLabel = todayStartLabel,
                    cutoffHour = cutoffHour,
                    onTimedPause = ::performTimedPause,
                    onResume = ::performResume,
                    onDismiss = { showPauseSheet = false },
                )
            }

            // Category manager bottom sheet
            if (showCategorySheet) {
                CategoryManagerSheet(
                    categories = categories,
                    onDismiss = { showCategorySheet = false },
                    onUpdated = { next ->
                        categories = next
                        reloadTick++
                    },
                )
            }

            // Entity detail bottom sheet
            activeDetailRequest?.let { req ->
                EntityDetailSheet(
                    request = req,
                    cutoffHour = cutoffHour,
                    categories = categories,
                    onDismiss = { activeDetailRequest = null },
                    onNavigate = { nextReq -> activeDetailRequest = nextReq },
                    onMutated = { reloadTick++ },
                )
            }
        }
    }
}

@Composable
private fun HeaderContextSubtitle(
    tab: MainTab,
    timelineSummary: TimelineHeaderSummary?,
    appsSummaryText: String,
    historySummaryText: String,
) {
    val colors = LocalPastrackerColors.current
    when (tab) {
        MainTab.Timeline -> {
            val s = timelineSummary ?: return
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = "${if (s.mode == TimelineMode.WEEK) "週間 " else "稼働 "}${formatDurationCompact(s.totalSec)}",
                    fontFamily = MonoFont,
                    fontSize = 11.sp,
                    color = colors.textSecondary,
                )
                if (s.mode == TimelineMode.DAY && s.windowsSec > 0) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                        Box(Modifier.size(5.dp).background(colors.devPc, CircleShape))
                        Text(formatDurationCompact(s.windowsSec), fontFamily = MonoFont, fontSize = 10.5.sp, color = colors.textMuted)
                    }
                }
                if (s.mode == TimelineMode.DAY && s.androidSec > 0) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                        Box(Modifier.size(5.dp).background(colors.devAndroid, CircleShape))
                        Text(formatDurationCompact(s.androidSec), fontFamily = MonoFont, fontSize = 10.5.sp, color = colors.textMuted)
                    }
                }
            }
        }
        MainTab.Apps -> {
            if (appsSummaryText.isNotEmpty()) {
                Text(appsSummaryText, fontFamily = MonoFont, fontSize = 11.sp, color = colors.textSecondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        MainTab.History -> {
            if (historySummaryText.isNotEmpty()) {
                Text(historySummaryText, fontFamily = MonoFont, fontSize = 11.sp, color = colors.textSecondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

@Composable
private fun BottomTabBar(selected: MainTab, onSelect: (MainTab) -> Unit) {
    val colors = LocalPastrackerColors.current
    HorizontalDivider(color = colors.borderSubtle)
    Box(Modifier.fillMaxWidth().background(colors.navigation), contentAlignment = Alignment.Center) {
        Row(Modifier.widthIn(max = 760.dp).fillMaxWidth().height(IntrinsicSize.Min).selectableGroup()) {
            MainTab.entries.forEach { tab ->
                val active = tab == selected
                val tint = if (active) colors.stampText else colors.textSecondary
                Column(
                    Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .heightIn(min = 52.dp)
                        .semantics { contentDescription = tab.title }
                        .selectable(active, role = Role.Tab) { onSelect(tab) }
                        .padding(vertical = 4.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterVertically),
                ) {
                    Box(
                        Modifier
                            .size(width = 40.dp, height = 24.dp)
                            .background(if (active) colors.stampSoft else Color.Transparent, ControlShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        OutlineIcon(tab.icon, tint)
                    }
                    Text(
                        tab.label,
                        Modifier.clearAndSetSemantics {},
                        color = tint,
                        fontFamily = SansFont,
                        fontSize = 10.5.sp,
                        lineHeight = 13.sp,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PauseMenuSheet(
    activeSec: Int,
    isPaused: Boolean,
    startLabel: String?,
    cutoffHour: Int,
    onTimedPause: (Int?) -> Unit,
    onResume: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = LocalPastrackerColors.current
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.card,
        contentColor = colors.textPrimary,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 16.dp, bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(Modifier.size(8.dp).background(if (isPaused) colors.devAndroid else colors.statusLive, CircleShape))
                    Text(
                        text = if (isPaused) "記録を一時停止中" else "記録中",
                        fontFamily = SansFont,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.textPrimary,
                    )
                }
                Text(
                    text = formatDurationShort(activeSec),
                    fontFamily = MonoFont,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.textPrimary,
                )
            }

            if (isPaused) {
                PauseOptionRow(
                    label = "▶ 今すぐ記録を再開",
                    tag = null,
                    highlighted = true,
                    onClick = onResume,
                )
            } else {
                Text("時間指定の一時停止", fontFamily = SansFont, fontSize = 11.5.sp, color = colors.textMuted)
                PauseOptionRow("15分間 一時停止", null, false) { onTimedPause(15) }
                PauseOptionRow("1時間 一時停止（自動再開）", "標準", true) { onTimedPause(60) }
                PauseOptionRow("3時間 一時停止", null, false) { onTimedPause(180) }
                PauseOptionRow("無期限で一時停止", null, false) { onTimedPause(null) }
            }

            HorizontalDivider(color = colors.borderSubtle, modifier = Modifier.padding(top = 4.dp))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text("開始 ${startLabel ?: "--:--"}", fontFamily = MonoFont, fontSize = 11.sp, color = colors.textMuted)
                Text("${"%02d".format(cutoffHour)}:00区切り", fontFamily = MonoFont, fontSize = 11.sp, color = colors.textMuted)
            }
        }
    }
}

@Composable
private fun PauseOptionRow(
    label: String,
    tag: String?,
    highlighted: Boolean,
    onClick: () -> Unit,
) {
    val colors = LocalPastrackerColors.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(ControlShape)
            .background(if (highlighted) colors.stampSoft else colors.elevated)
            .border(1.dp, if (highlighted) colors.stamp else colors.borderSubtle, ControlShape)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 12.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = label,
            fontFamily = SansFont,
            fontSize = 13.5.sp,
            fontWeight = if (highlighted) FontWeight.SemiBold else FontWeight.Medium,
            color = if (highlighted) colors.stampText else colors.textPrimary,
        )
        if (tag != null) {
            Text(
                text = tag,
                fontFamily = SansFont,
                fontSize = 10.sp,
                fontWeight = FontWeight.SemiBold,
                color = colors.stampText,
                modifier = Modifier
                    .background(colors.card, PillShape)
                    .padding(horizontal = 7.dp, vertical = 2.dp),
            )
        }
    }
}
