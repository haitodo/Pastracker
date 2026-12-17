package dev.pastracker.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.PastrackerApplication
import dev.pastracker.android.collector.AppIconUpdates
import dev.pastracker.android.collector.CloudSyncWorker
import dev.pastracker.android.collector.UsageCollectWorker
import dev.pastracker.android.core.NativeBridge
import dev.pastracker.android.ui.components.AppEntityBadge
import dev.pastracker.android.ui.components.AppIcon
import dev.pastracker.android.ui.components.CompactAction
import dev.pastracker.android.ui.components.CompactField
import dev.pastracker.android.ui.components.CompactSegments
import dev.pastracker.android.ui.components.ControlShape
import dev.pastracker.android.ui.components.EntityTrendChart
import dev.pastracker.android.ui.components.OutlineIcon
import dev.pastracker.android.ui.components.PillShape
import dev.pastracker.android.ui.components.SheetShape
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.formatCategoryLabel
import dev.pastracker.android.ui.theme.formatDurationCompact
import dev.pastracker.android.ui.theme.formatDurationShort
import dev.pastracker.android.ui.theme.formatEntityTypeLabel
import dev.pastracker.android.ui.theme.parseHexColor
import dev.pastracker.android.ui.timeline.CategoryDef
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.max

@Composable
private fun AppIconControls(appKey: String, dbPath: String) {
    val local = appKey.startsWith("android:")
    if (!local && !appKey.startsWith("windows:")) return
    val context = LocalContext.current.applicationContext
    val scope = rememberCoroutineScope()
    val colors = LocalPastrackerColors.current
    val revision by AppIconUpdates.revision.collectAsState()
    var status by remember(appKey) { mutableStateOf("") }
    var busy by remember(appKey) { mutableStateOf(false) }
    var notice by remember(appKey) { mutableStateOf<String?>(null) }
    LaunchedEffect(appKey, revision) {
        status = withContext(Dispatchers.IO) { NativeBridge.nativeAppIconStatus(dbPath, appKey) }
    }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            CompactAction(
                label = if (busy) "更新中…" else if (local) "アイコンを再取得" else "アイコンを再同期",
                icon = AppIcon.Refresh,
                outlined = true,
                compactTouch = true,
                enabled = !busy,
            ) {
                busy = true
                notice = null
                scope.launch {
                    try {
                        notice = withContext(Dispatchers.IO) {
                            if (local) {
                                val png = UsageCollectWorker.captureAppIcon(context.packageManager, dbPath, appKey)
                                AppIconUpdates.invalidate()
                                if (png != null) "再取得しました" else "再取得できませんでした"
                            } else {
                                val result = CloudSyncWorker.syncNowDetailed(context, replayIcons = true)
                                when {
                                    !result.ok -> result.message
                                    NativeBridge.nativeGetAppIconPng(dbPath, appKey) == null ->
                                        "Windows 側でアイコンを再取得して同期してください"
                                    else -> "同期画像を読み込みました"
                                }
                            }
                        }
                    } finally {
                        busy = false
                    }
                }
            }
            Text(status, fontFamily = SansFont, fontSize = 11.sp, color = colors.textSecondary, modifier = Modifier.weight(1f))
        }
        notice?.let { Text(it, fontFamily = SansFont, fontSize = 11.sp, color = colors.textSecondary) }
    }
}

internal data class EntityDetailRequest(
    val key: String,
    val period: String = "week",
    val scope: String = "all",
    val backLabel: String? = null,
    val backTargetKey: String? = null,
    val historySummary: HistoryInspectItem? = null,
)

internal data class HistoryInspectItem(
    val isApp: Boolean,
    val title: String,
    val subtitle: String,
    val url: String?,
    val logicalDate: String,
    val timeLabel: String,
    val activeSec: Int,
    val gapSec: Int,
    val originKind: Int,
    val pageCount: Int,
) {
    val durationLabel: String
        get() = when {
            !isApp && pageCount > 1 -> "閲覧計"
            !isApp -> "閲覧"
            gapSec > 0 -> "利用計"
            else -> "利用"
        }

    val timingNote: String?
        get() = when {
            isApp && gapSec > 0 -> "複数回の利用をまとめています。間の${preciseHistoryDuration(gapSec)}は合計に含みません。"
            !isApp && pageCount > 1 -> "時刻は最初と最後の訪問を示します。閲覧時間は各ページの合計です。"
            else -> null
        }
}

internal fun preciseHistoryDuration(sec: Int): String {
    val remainder = if (sec >= 60 && sec % 60 != 0) "${sec % 60}秒" else ""
    return formatDurationShort(sec) + remainder
}

/**
 * Full entity detail bottom sheet mirroring Windows `DetailPanel` + `DetailInspector` + `SiteGroupedBreakdown`:
 * - KPI grid (today / week / 30d / visits)
 * - 7d / 14d / 30d trend chart
 * - Browser domain breakdown accordion (with drill-down), site page breakdown, or window title breakdown
 * - Live category picker & app display-name editor (persisted to SQLite & queued for E2EE sync)
 * - Recent visited pages with open & copy actions
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun EntityDetailSheet(
    request: EntityDetailRequest,
    cutoffHour: Int,
    categories: List<CategoryDef>,
    onDismiss: () -> Unit,
    onNavigate: (EntityDetailRequest) -> Unit,
    onMutated: () -> Unit,
) {
    val context = LocalContext.current
    val colors = LocalPastrackerColors.current
    val coroutineScope = rememberCoroutineScope()
    val dbPath = remember { PastrackerApplication.dbPath(context) }
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var period by remember(request.key, request.period) { mutableStateOf(request.period) }
    var detailJson by remember(request.key, period, request.scope) { mutableStateOf<JSONObject?>(null) }
    var loading by remember(request.key, period, request.scope) { mutableStateOf(true) }
    var reloadSeq by remember { mutableStateOf(0) }

    var editingName by remember(request.key) { mutableStateOf<String?>(null) }
    var nameError by remember(request.key) { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var openDomains by remember(request.key, period) { mutableStateOf(setOf<String>()) }
    var copiedKey by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(request.key, period, request.scope, cutoffHour, reloadSeq) {
        loading = true
        val parsed = withContext(Dispatchers.IO) {
            runCatching {
                val raw = NativeBridge.nativeGetEntityDetailForPeriodJson(
                    dbPath,
                    request.key,
                    null,
                    period,
                    cutoffHour,
                    request.scope,
                    System.currentTimeMillis(),
                )
                if (raw.isBlank() || raw == "null") null else JSONObject(raw)
            }.getOrNull()
        }
        detailJson = parsed
        loading = false
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        shape = SheetShape,
        containerColor = colors.popover,
        contentColor = colors.textPrimary,
    ) {
        LazyColumn(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 660.dp),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Optional back breadcrumb (from browser parent domain or timeline block)
            if (request.backTargetKey != null && request.backLabel != null) {
                item(key = "breadcrumb") {
                    Row(
                        modifier = Modifier
                            .clip(ControlShape)
                            .clickable {
                                onNavigate(
                                    EntityDetailRequest(
                                        key = request.backTargetKey,
                                        period = period,
                                        scope = request.scope,
                                    ),
                                )
                            }
                            .padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        OutlineIcon(AppIcon.Back, colors.textPrimary, Modifier.size(14.dp))
                        Text(
                            text = "${request.backLabel} に戻る",
                            fontFamily = SansFont,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            color = colors.textPrimary,
                        )
                    }
                }
            }

            // Optional history visit summary card
            request.historySummary?.let { h ->
                item(key = "history-card") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(ControlShape)
                            .background(colors.panel)
                            .border(1.dp, colors.borderSubtle, ControlShape)
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = when {
                                !h.isApp -> "訪問ページ"
                                h.originKind == 1 -> "Android アプリ"
                                else -> "アプリタイトル"
                            },
                            fontFamily = SansFont,
                            fontSize = 10.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textMuted,
                        )
                        Text(
                            text = h.title,
                            fontFamily = SansFont,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textPrimary,
                        )
                        if (!h.isApp || h.title != h.subtitle) {
                            Text(
                                text = h.url ?: h.subtitle,
                                fontFamily = SansFont,
                                fontSize = 11.sp,
                                color = colors.textSecondary,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        val durPart = if (h.activeSec > 0) " · ${h.durationLabel} ${preciseHistoryDuration(h.activeSec)}" else ""
                        val originPart = if (!h.isApp) (if (h.originKind == 1) " · 同期モバイル" else " · PCブラウザ") else ""
                        Text(
                            text = "${h.logicalDate} ${h.timeLabel}$originPart$durPart",
                            fontFamily = SansFont,
                            fontSize = 11.sp,
                            color = colors.textMuted,
                        )
                        h.timingNote?.let { note ->
                            Text(
                                text = note,
                                fontFamily = SansFont,
                                fontSize = 12.sp,
                                color = colors.textSecondary,
                            )
                        }
                        val openUrl = h.url
                        if (!h.isApp && !openUrl.isNullOrBlank() && (openUrl.startsWith("https://") || openUrl.startsWith("http://"))) {
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.padding(top = 4.dp)) {
                                CompactAction("ブラウザで開く", icon = AppIcon.ExternalLink, highlighted = true, compactTouch = true) {
                                    openExternalBrowser(context, openUrl)
                                }
                                CompactAction(
                                    label = if (copiedKey == "hist-url") "コピー済" else "URLコピー",
                                    icon = AppIcon.Copy,
                                    outlined = true,
                                    compactTouch = true,
                                ) {
                                    copyToClipboard(context, openUrl)
                                    copiedKey = "hist-url"
                                }
                            }
                        }
                    }
                }
            }

            val d = detailJson
            if (loading && d == null) {
                item(key = "loading") {
                    Text("利用状況を読み込んでいます…", fontFamily = SansFont, fontSize = 13.sp, color = colors.textMuted)
                }
            } else if (d == null) {
                item(key = "empty") {
                    Text(
                        "過去30日間に集計対象の利用記録がありません。",
                        fontFamily = SansFont,
                        fontSize = 13.sp,
                        color = colors.textSecondary,
                    )
                }
                item(key = "archived-icon") { AppIconControls(request.key, dbPath) }
            } else {
                val key = d.optString("key", request.key)
                val displayName = d.optString("display_name", key)
                val customName = if (d.isNull("custom_name")) null else d.optString("custom_name").takeIf { it.isNotBlank() }
                val entityType = d.optString("entity_type", "app")
                val isBrowser = d.optBoolean("is_browser", false)
                val brandColor = parseHexColor(d.optString("brand_color"), colors.stamp)
                val catLegacy = d.optString("category", "other")
                val catId = if (d.isNull("category_id")) "" else d.optString("category_id")
                val catName = d.optString("category_name").ifBlank { formatCategoryLabel(catLegacy) }

                // Entity header + rename
                item(key = "entity-head") {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            AppEntityBadge(
                                entityKey = key,
                                brandColor = brandColor,
                                displayName = displayName,
                                size = 32.dp,
                            )
                            Column(Modifier.weight(1f)) {
                                Text(
                                    text = displayName,
                                    fontFamily = SansFont,
                                    fontSize = 16.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = colors.textPrimary,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = if (isBrowser) "ブラウザ · ドメイン別集計対応"
                                    else "$catName · ${formatEntityTypeLabel(entityType)}",
                                    fontFamily = SansFont,
                                    fontSize = 11.5.sp,
                                    color = colors.textSecondary,
                                )
                            }
                            if (entityType == "app" && editingName == null) {
                                CompactAction("名前変更", outlined = true, compactTouch = true) {
                                    editingName = displayName
                                    nameError = null
                                }
                            }
                        }

                        if (entityType == "app" && editingName == null) {
                            AppIconControls(key, dbPath)
                        }
                        if (entityType == "app" && editingName != null) {
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                CompactField(
                                    value = editingName!!,
                                    onValueChange = { editingName = it },
                                    label = { Text("アプリの表示名") },
                                )
                                nameError?.let {
                                    Text(it, fontFamily = SansFont, fontSize = 11.sp, color = colors.statusDanger)
                                }
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    CompactAction("保存", highlighted = true, enabled = !busy, compactTouch = true) {
                                        val nextName = editingName?.trim().orEmpty()
                                        if (nextName.isEmpty()) return@CompactAction
                                        busy = true
                                        coroutineScope.launch {
                                            val err = withContext(Dispatchers.IO) {
                                                NativeBridge.nativeSetAppName(dbPath, key, nextName, System.currentTimeMillis())
                                            }
                                            busy = false
                                            if (err.isEmpty()) {
                                                editingName = null
                                                reloadSeq++
                                                onMutated()
                                            } else {
                                                nameError = err
                                            }
                                        }
                                    }
                                    CompactAction("キャンセル", outlined = true, enabled = !busy, compactTouch = true) {
                                        editingName = null
                                    }
                                    if (customName != null) {
                                        CompactAction("自動に戻す", outlined = true, enabled = !busy, compactTouch = true) {
                                            busy = true
                                            coroutineScope.launch {
                                                val err = withContext(Dispatchers.IO) {
                                                    NativeBridge.nativeSetAppName(dbPath, key, null, System.currentTimeMillis())
                                                }
                                                busy = false
                                                if (err.isEmpty()) {
                                                    editingName = null
                                                    reloadSeq++
                                                    onMutated()
                                                } else {
                                                    nameError = err
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                // 2x2 KPIs
                item(key = "kpis") {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            KpiTile("今日", formatDurationShort(d.optInt("today_sec")), Modifier.weight(1f))
                            KpiTile("今週", formatDurationShort(d.optInt("week_sec")), Modifier.weight(1f))
                        }
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            KpiTile("過去30日間", formatDurationShort(d.optInt("all_time_sec")), Modifier.weight(1f))
                            KpiTile("利用回数", "${d.optInt("visits_total")}回", Modifier.weight(1f))
                        }
                    }
                }

                // 30-day Trend Chart
                item(key = "trend") {
                    val arr = d.optJSONArray("last_30d_sec") ?: JSONArray()
                    val values30d = List(arr.length()) { arr.optInt(it, 0) }
                    EntityTrendChart(
                        values30d = values30d,
                        activeDays30d = d.optInt("active_days_30d", 0),
                        avgDaily30dSec = d.optInt("avg_daily_30d_sec", 0),
                    )
                }

                // Period-scoped Breakdown (Browser sites / Website pages / App window titles)
                item(key = "breakdown") {
                    val sectionTitle = when {
                        isBrowser -> "サイト別内訳"
                        entityType == "website" -> "ページ別滞在時間"
                        else -> "ウィンドウ別内訳"
                    }
                    val breakdownTotal = d.optInt("breakdown_total_sec", 0)
                    val siteGroups = d.optJSONArray("site_groups").toJsonList()
                    val pageUsages = d.optJSONArray("page_usages").toJsonList()
                    val windowTitles = d.optJSONArray("window_titles").toJsonList()

                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(ControlShape)
                            .background(colors.panel)
                            .border(1.dp, colors.borderSubtle, ControlShape)
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column {
                                Text(sectionTitle, fontFamily = SansFont, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = colors.textPrimary)
                                if (breakdownTotal > 0) {
                                    Text(formatDurationShort(breakdownTotal), fontFamily = SansFont, fontSize = 10.5.sp, color = colors.textMuted)
                                }
                            }
                            CompactSegments(
                                options = listOf("today" to "今日", "week" to "今週", "all" to "30日"),
                                selected = period,
                                onSelect = { period = it },
                                modifier = Modifier.width(136.dp),
                            )
                        }

                        if (isBrowser) {
                            if (siteGroups.isEmpty()) {
                                Text("この期間のサイト記録はありません。", fontFamily = SansFont, fontSize = 12.sp, color = colors.textMuted)
                            } else {
                                val maxSec = max(1, siteGroups.maxOfOrNull { it.optInt("duration_sec", 1) } ?: 1)
                                siteGroups.take(10).forEach { grp ->
                                    val domain = if (grp.isNull("domain")) null else grp.optString("domain").takeIf { it.isNotBlank() }
                                    val grpKey = domain ?: "__unknown__"
                                    val grpName = grp.optString("display_name", domain ?: "未識別・ブラウザ内部")
                                    val grpDur = grp.optInt("duration_sec", 0)
                                    val grpColor = parseHexColor(grp.optString("brand_color"), colors.stamp)
                                    val pages = grp.optJSONArray("pages").toJsonList()
                                    val isOpen = openDomains.contains(grpKey)
                                    val frac = (grpDur.toFloat() / maxSec.toFloat()).coerceIn(0.04f, 1f)

                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clip(ControlShape)
                                            .background(colors.card)
                                            .border(0.5.dp, colors.borderSubtle, ControlShape)
                                            .padding(horizontal = 8.dp, vertical = 6.dp),
                                        verticalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(7.dp),
                                        ) {
                                            Row(
                                                modifier = Modifier
                                                    .weight(1f)
                                                    .clickable(enabled = pages.isNotEmpty()) {
                                                        openDomains = if (isOpen) openDomains - grpKey else openDomains + grpKey
                                                    },
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(7.dp),
                                            ) {
                                                AppEntityBadge(entityKey = domain, brandColor = grpColor, displayName = grpName, size = 18.dp)
                                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                                        Text(
                                                            grpName,
                                                            fontFamily = SansFont,
                                                            fontSize = 12.sp,
                                                            fontWeight = FontWeight.Medium,
                                                            color = colors.textPrimary,
                                                            maxLines = 1,
                                                            overflow = TextOverflow.Ellipsis,
                                                            modifier = Modifier.weight(1f),
                                                        )
                                                        Text(
                                                            formatDurationCompact(grpDur),
                                                            fontFamily = SansFont,
                                                            fontSize = 11.sp,
                                                            color = colors.textSecondary,
                                                        )
                                                    }
                                                    Box(Modifier.fillMaxWidth().height(3.dp).clip(PillShape).background(colors.well)) {
                                                        Box(Modifier.fillMaxWidth(frac).fillMaxHeight().background(colors.categoryAccent(grpColor), PillShape))
                                                    }
                                                }
                                            }
                                            if (domain != null) {
                                                CompactAction(icon = AppIcon.Next, description = "$grpName の詳細", compactTouch = true) {
                                                    onNavigate(
                                                        EntityDetailRequest(
                                                            key = domain,
                                                            period = period,
                                                            scope = request.scope,
                                                            backLabel = displayName,
                                                            backTargetKey = key,
                                                        ),
                                                    )
                                                }
                                            }
                                        }
                                        if (isOpen && pages.isNotEmpty()) {
                                            HorizontalDivider(color = colors.borderHairline)
                                            pages.take(6).forEach { pg ->
                                                val pTitle = pg.optString("title").ifBlank { pg.optString("url") }
                                                val pUrl = if (pg.isNull("url")) null else pg.optString("url").takeIf { it.isNotBlank() }
                                                Row(
                                                    modifier = Modifier
                                                        .fillMaxWidth()
                                                        .clickable(enabled = pUrl != null) {
                                                            if (pUrl != null) openExternalBrowser(context, pUrl)
                                                        }
                                                        .padding(vertical = 2.dp),
                                                    horizontalArrangement = Arrangement.SpaceBetween,
                                                    verticalAlignment = Alignment.CenterVertically,
                                                ) {
                                                    Text(
                                                        text = pTitle,
                                                        fontFamily = SansFont,
                                                        fontSize = 11.sp,
                                                        color = colors.textSecondary,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                        modifier = Modifier.weight(1f).padding(end = 6.dp),
                                                    )
                                                    Text(
                                                        text = formatDurationCompact(pg.optInt("duration_sec", 0)),
                                                        fontFamily = SansFont,
                                                        fontSize = 10.sp,
                                                        color = colors.textMuted,
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        } else {
                            val flatList = if (entityType == "website") pageUsages else windowTitles
                            if (flatList.isEmpty()) {
                                Text("この期間の詳細記録はありません。", fontFamily = SansFont, fontSize = 12.sp, color = colors.textMuted)
                            } else {
                                val maxSec = max(1, flatList.maxOfOrNull { it.optInt("duration_sec", 1) } ?: 1)
                                flatList.take(8).forEach { row ->
                                    val rTitle = row.optString("title").ifBlank { row.optString("url") }
                                    val rUrl = if (row.isNull("url")) null else row.optString("url").takeIf { it.isNotBlank() }
                                    val dur = row.optInt("duration_sec", 0)
                                    val frac = (dur.toFloat() / maxSec.toFloat()).coerceIn(0.04f, 1f)
                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable(enabled = rUrl != null) {
                                                if (rUrl != null) openExternalBrowser(context, rUrl)
                                            }
                                            .padding(vertical = 2.dp),
                                        verticalArrangement = Arrangement.spacedBy(3.dp),
                                    ) {
                                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                            Text(
                                                rTitle,
                                                fontFamily = SansFont,
                                                fontSize = 11.5.sp,
                                                color = colors.textPrimary,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f).padding(end = 8.dp),
                                            )
                                            Text(formatDurationCompact(dur), fontFamily = SansFont, fontSize = 11.sp, color = colors.textSecondary)
                                        }
                                        Box(Modifier.fillMaxWidth().height(3.dp).clip(PillShape).background(colors.well)) {
                                            Box(Modifier.fillMaxWidth(frac).fillMaxHeight().background(colors.categoryAccent(brandColor), PillShape))
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                // Category Picker (syncs back to PC!)
                item(key = "category-picker") {
                    val activeCatId = catId.ifBlank {
                        when (catLegacy) {
                            "productivity" -> "work"
                            "social" -> "social"
                            "entertainment" -> "entertainment"
                            else -> "other"
                        }
                    }
                    val catOptions = if (categories.isNotEmpty()) {
                        categories
                    } else {
                        listOf(
                            CategoryDef("work", "仕事・開発", "", "#0284C7", "focus"),
                            CategoryDef("social", "コミュニケーション", "", "#7C3AED", "communication"),
                            CategoryDef("entertainment", "エンタメ・SNS", "", "#EA580C", "distraction"),
                            CategoryDef("other", "その他", "", "#64748B", "neutral"),
                        )
                    }

                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(ControlShape)
                            .background(colors.panel)
                            .border(1.dp, colors.borderSubtle, ControlShape)
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(7.dp),
                    ) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("カテゴリ", fontFamily = SansFont, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = colors.textPrimary)
                            Text("タップで切替", fontFamily = SansFont, fontSize = 10.5.sp, color = colors.textMuted)
                        }
                        if (isBrowser) {
                            Text(
                                "未識別・ブラウザ内部の時間に適用されます。各 Web サイトは上のドメイン横の › から変更できます。",
                                fontFamily = SansFont,
                                fontSize = 11.sp,
                                color = colors.textMuted,
                            )
                        }
                        FlowRow(
                            modifier = Modifier.selectableGroup(),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            catOptions.forEach { opt ->
                                val active = activeCatId == opt.id
                                val dotColor = colors.categoryAccent(parseHexColor(opt.colorHex, colors.catOther))
                                Row(
                                    modifier = Modifier
                                        .clip(PillShape)
                                        .background(if (active) colors.stampSoft else colors.canvas)
                                        .border(1.dp, if (active) colors.selectedEdge else colors.borderSubtle, PillShape)
                                        .selectable(active, enabled = !busy, role = Role.RadioButton) {
                                            busy = true
                                            coroutineScope.launch {
                                                withContext(Dispatchers.IO) {
                                                    NativeBridge.nativeUpdateEntityMeta(
                                                        dbPath,
                                                        entityType,
                                                        key,
                                                        null,
                                                        opt.legacyCategoryInt(),
                                                        opt.id,
                                                        null,
                                                        System.currentTimeMillis(),
                                                    )
                                                }
                                                busy = false
                                                reloadSeq++
                                                onMutated()
                                            }
                                        }
                                        .padding(horizontal = 10.dp, vertical = 6.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    Box(Modifier.size(8.dp).background(dotColor, CircleShape))
                                    Text(
                                        text = opt.name,
                                        fontFamily = SansFont,
                                        fontSize = 11.5.sp,
                                        fontWeight = if (active) FontWeight.Medium else FontWeight.Normal,
                                        color = if (active) colors.textPrimary else colors.textSecondary,
                                    )
                                    if (active) {
                                        OutlineIcon(AppIcon.Check, colors.stamp, Modifier.size(12.dp))
                                    }
                                }
                            }
                        }
                    }
                }

                // Recent visited pages
                val recentPages = d.optJSONArray("recent_pages").toJsonList()
                if (recentPages.isNotEmpty()) {
                    item(key = "recent-pages") {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text("最近の訪問ページ", fontFamily = SansFont, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = colors.textPrimary)
                            recentPages.take(5).forEach { pg ->
                                val pUrl = if (pg.isNull("url")) "" else pg.optString("url")
                                val pTitle = (if (pg.isNull("title")) "" else pg.optString("title")).ifBlank { pUrl }
                                val pDur = pg.optInt("active_sec", 0)
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(ControlShape)
                                        .background(colors.panel)
                                        .border(0.5.dp, colors.borderSubtle, ControlShape)
                                        .clickable { openExternalBrowser(context, pUrl) }
                                        .padding(horizontal = 10.dp, vertical = 7.dp),
                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Text(pTitle, fontFamily = SansFont, fontSize = 12.sp, fontWeight = FontWeight.Medium, color = colors.textPrimary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    Text(
                                        text = "${pg.optString("logical_date")} ${pg.optString("time_label")}" +
                                            (if (pDur > 0) " · ${formatDurationShort(pDur)}" else "") +
                                            " · $pUrl",
                                        fontFamily = SansFont,
                                        fontSize = 10.sp,
                                        color = colors.textMuted,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun KpiTile(label: String, value: String, modifier: Modifier = Modifier) {
    val colors = LocalPastrackerColors.current
    Column(
        modifier = modifier
            .clip(ControlShape)
            .background(colors.panel)
            .border(1.dp, colors.borderSubtle, ControlShape)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(label, fontFamily = SansFont, fontSize = 10.5.sp, color = colors.textMuted)
        Text(value, fontFamily = SansFont, fontSize = 14.5.sp, fontWeight = FontWeight.SemiBold, color = colors.textPrimary)
    }
}

private fun JSONArray?.toJsonList(): List<JSONObject> =
    if (this == null) emptyList() else List(length()) { getJSONObject(it) }

internal fun openExternalBrowser(context: Context, url: String) {
    if (!url.startsWith("https://") && !url.startsWith("http://")) return
    runCatching {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }
}

internal fun copyToClipboard(context: Context, text: String) {
    val cm = context.getSystemService(ClipboardManager::class.java)
    cm?.setPrimaryClip(ClipData.newPlainText("pastracker", text))
}
