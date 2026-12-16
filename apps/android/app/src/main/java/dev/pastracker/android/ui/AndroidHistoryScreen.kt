package dev.pastracker.android.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.collector.UsageCollectWorker
import dev.pastracker.android.ui.components.AppEntityBadge
import dev.pastracker.android.ui.components.AppIcon
import dev.pastracker.android.ui.components.CompactAction
import dev.pastracker.android.ui.components.CompactFilterChip
import dev.pastracker.android.ui.components.CompactPanel
import dev.pastracker.android.ui.components.CompactSearch
import dev.pastracker.android.ui.components.CompactSegments
import dev.pastracker.android.ui.components.ControlShape
import dev.pastracker.android.ui.components.PillShape
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.TabularStyle
import dev.pastracker.android.ui.theme.formatDurationShort
import dev.pastracker.android.ui.theme.parseHexColor
import org.json.JSONObject
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.util.Locale

private val historyKindOptions = listOf("all" to "すべて", "web" to "Web", "app" to "アプリ")
private val historyPeriodOptions = listOf(
    1 to "今日",
    7 to "7日",
    30 to "30日",
    90 to "90日",
    0 to "全期間",
)
private val historyDayHeaderFormat = DateTimeFormatter.ofPattern("yyyy年M月d日(E)", Locale.JAPAN)
private val historyTimeStyle = TabularStyle.copy(fontSize = 11.5.sp, lineHeight = 15.sp)

@Composable
internal fun AndroidHistoryScreen(
    context: Context,
    scope: String,
    query: String,
    onQueryChange: (String) -> Unit,
    kind: String,
    onKindChange: (String) -> Unit,
    domainFilter: String?,
    onDomainFilterChange: (String?) -> Unit,
    days: Int,
    onDaysChange: (Int) -> Unit,
    loading: Boolean,
    response: JSONObject?,
    onRefresh: () -> Unit,
    onInspectItem: (entityKey: String, inspectItem: HistoryInspectItem) -> Unit,
    onSummaryText: (String) -> Unit,
) {
    val colors = LocalPastrackerColors.current
    val usageSettings = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        onRefresh()
    }
    val rows = remember(response) {
        val arr = response?.optJSONArray("items")
        if (arr == null) emptyList() else List(arr.length()) { arr.getJSONObject(it) }
    }
    val r2Scanned = remember(response) { response?.optInt("r2_partitions_scanned", 0) ?: 0 }
    val useCloud = days <= 0 || days > 30
    var expandedPagesId by remember(query, kind, domainFilter, days, scope) { mutableStateOf<String?>(null) }
    var copiedId by remember { mutableStateOf<String?>(null) }

    val hasActiveFilters = query.isNotBlank() || kind != "all" || domainFilter != null || days != 30

    LaunchedEffect(rows.size, loading, useCloud) {
        onSummaryText(
            if (loading) "検索中…" else "${rows.size}件" + if (useCloud) " · クラウド横断" else "",
        )
    }

    val groupedByDate = remember(rows) {
        val map = LinkedHashMap<String, MutableList<JSONObject>>()
        for (item in rows) {
            val d = item.optString("logical_date", "")
            map.getOrPut(d) { ArrayList() }.add(item)
        }
        map.entries.toList()
    }

    Column(Modifier.fillMaxSize().background(colors.canvas)) {
        // Row 1: Search + Period selector (1d / 7d / 30d / 90d / All)
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.chrome)
                .padding(start = 10.dp, end = 10.dp, top = 6.dp),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            CompactSearch(
                value = query,
                onValueChange = onQueryChange,
                placeholder = "タイトル・URL・アプリ名を検索…",
            )

            CompactSegments(
                options = historyPeriodOptions,
                selected = days,
                onSelect = onDaysChange,
            )
        }

        // Row 2: Kind chips + Domain filter pill + Reset + R2/Local badge
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.chrome)
                .horizontalScroll(rememberScrollState())
                .padding(start = 10.dp, end = 10.dp, bottom = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            historyKindOptions.forEach { (k, label) ->
                CompactFilterChip(label, active = kind == k) {
                    onKindChange(k)
                    if (k == "app") onDomainFilterChange(null)
                }
            }

            if (domainFilter != null) {
                Row(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(colors.stampSoft)
                        .border(1.dp, colors.borderActive, PillShape)
                        .clickable { onDomainFilterChange(null) }
                        .padding(horizontal = 9.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(domainFilter, fontFamily = SansFont, fontSize = 11.sp, color = colors.textPrimary)
                    Text("×", fontSize = 11.sp, color = colors.textPrimary)
                }
            }

            if (hasActiveFilters) {
                CompactAction("リセット", compactTouch = true) {
                    onQueryChange("")
                    onKindChange("all")
                    onDomainFilterChange(null)
                    onDaysChange(30)
                }
            }

            Text(
                text = when {
                    r2Scanned > 0 -> "R2 ${r2Scanned}区分走査"
                    useCloud -> "クラウド横断"
                    else -> "ローカル30日"
                },
                fontFamily = SansFont,
                fontSize = 10.sp,
                color = colors.textMuted,
                modifier = Modifier
                    .background(colors.well, PillShape)
                    .padding(horizontal = 8.dp, vertical = 4.dp),
            )
        }
        HorizontalDivider(color = colors.borderSubtle)

        if (rows.isEmpty()) {
            val needsUsageAccess = !loading && response != null && scope != "windows" &&
                kind != "web" && domainFilter == null && query.isBlank() &&
                !UsageCollectWorker.hasUsageStatsPermission(context)
            Box(Modifier.fillMaxWidth().padding(14.dp)) {
                CompactPanel {
                    val emptyText = when {
                        loading || response == null -> "履歴を検索しています…"
                        needsUsageAccess ->
                            "この端末のアプリ利用履歴を記録するには、Pastracker に「使用状況へのアクセス」を許可してください。"
                        useCloud -> "一致する履歴はありません（全期間検索には設定画面でアプリ同期トークンと共通マスターキーを設定してください）。"
                        else -> "直近キャッシュに一致する履歴はありません。「全期間」に切り替えるとクラウド保管分も横断検索できます。"
                    }
                    Text(emptyText, fontFamily = SansFont, fontSize = 13.sp, color = colors.textSecondary)
                    if (needsUsageAccess) {
                        CompactAction("使用状況へのアクセスを設定", highlighted = true, compactTouch = true) {
                            val intent = Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS, Uri.parse("package:${context.packageName}"))
                            if (intent.resolveActivity(context.packageManager) == null) intent.data = null
                            usageSettings.launch(intent)
                        }
                    }
                    if (!loading && hasActiveFilters) {
                        CompactAction("絞り込みをリセット", outlined = true, compactTouch = true) {
                            onQueryChange("")
                            onKindChange("all")
                            onDomainFilterChange(null)
                            onDaysChange(30)
                        }
                    }
                }
            }
            return
        }

        // Reserve the same width for single visits and the two lines of a range, at any font scale.
        val measurer = rememberTextMeasurer()
        val timeWidth = with(LocalDensity.current) {
            measurer.measure("–00:00", historyTimeStyle).size.width.toDp()
        }
        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(bottom = 16.dp),
        ) {
            groupedByDate.forEach { (logicalDate, dayRows) ->
                item(key = "day-header-$logicalDate") {
                    val dateTitle = runCatching {
                        LocalDate.parse(logicalDate).format(historyDayHeaderFormat)
                    }.getOrDefault(logicalDate)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(colors.chrome)
                            .padding(horizontal = 12.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = dateTitle,
                            fontFamily = SansFont,
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textSecondary,
                        )
                        Text(
                            text = "${dayRows.size}件",
                            fontFamily = SansFont,
                            fontSize = 10.5.sp,
                            color = colors.textMuted,
                        )
                    }
                    HorizontalDivider(color = colors.borderSubtle)
                }

                items(dayRows, key = { "${it.optString("item_kind", "web")}:${it.optString("record_id")}" }) { item ->
                    val id = item.optString("record_id")
                    val itemKind = item.optString("item_kind", "web")
                    val isApp = itemKind == "app"
                    val url = if (item.isNull("url")) "" else item.optString("url")
                    val domain = if (item.isNull("domain")) "" else item.optString("domain")
                    val rawAppName = if (item.isNull("app_name")) "" else item.optString("app_name")
                    val rawAppKey = if (item.isNull("app_key")) "" else item.optString("app_key")
                    val rawSubtitle = if (item.isNull("subtitle")) "" else item.optString("subtitle")
                    val rawTitle = if (item.isNull("title")) "" else item.optString("title")
                    val subtitle = rawSubtitle.ifBlank { if (isApp) rawAppName else url }
                    val appKey = rawAppKey.ifBlank { subtitle }
                    val appName = rawAppName.ifBlank { subtitle }
                    val title = rawTitle.ifBlank { if (isApp) appName else domain.ifBlank { url } }
                    val pages = item.optJSONArray("pages")
                    val summary = HistoryInspectItem(
                        isApp = isApp,
                        title = title,
                        subtitle = if (isApp) appName else domain.ifBlank { subtitle },
                        url = url.takeIf { it.isNotBlank() },
                        logicalDate = logicalDate,
                        timeLabel = item.optString("time_label"),
                        activeSec = item.optInt("active_sec", 0),
                        gapSec = item.optInt("gap_sec", 0),
                        originKind = item.optInt("origin_kind", 0),
                        pageCount = pages?.length() ?: 0,
                    )
                    val brandColor = parseHexColor(item.optString("brand_color"), colors.stamp)
                    val rowKey = "$itemKind:$id"
                    val pagesOpen = expandedPagesId == rowKey
                    val inspectEntityKey = if (isApp) appKey else domain.ifBlank { subtitle }.lowercase()

                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(colors.canvas)
                            .clickable(role = Role.Button) { onInspectItem(inspectEntityKey, summary) }
                            .padding(start = 8.dp, end = 4.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = summary.timeLabel.replace("–", "\n–"),
                                style = historyTimeStyle,
                                color = colors.textMuted,
                                textAlign = TextAlign.End,
                                softWrap = false,
                                modifier = Modifier.width(timeWidth),
                            )
                            val filter = if (!isApp && domain.isNotBlank()) {
                                Modifier.clickable(role = Role.Button, onClickLabel = "$domain で絞り込む") {
                                    onDomainFilterChange(if (domainFilter == domain) null else domain)
                                }
                            } else Modifier
                            Box(
                                modifier = Modifier.size(width = 42.dp, height = 48.dp).then(filter),
                                contentAlignment = Alignment.Center,
                            ) {
                                AppEntityBadge(
                                    entityKey = if (isApp) appKey else domain,
                                    brandColor = brandColor,
                                    displayName = if (isApp) appName else domain.ifBlank { title },
                                    size = 26.dp,
                                )
                            }
                            Column(
                                modifier = Modifier.weight(1f).padding(vertical = 5.dp),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                if (!isApp || title != appName) {
                                    Text(
                                        text = title,
                                        fontFamily = SansFont,
                                        fontSize = 13.5.sp,
                                        fontWeight = FontWeight.Medium,
                                        color = colors.textPrimary,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                if (isApp) {
                                    HistoryAppLine(summary)
                                } else {
                                    HistoryWebInfo(summary, pagesOpen) {
                                        expandedPagesId = if (pagesOpen) null else rowKey
                                    }
                                }
                            }
                            if (!isApp && (url.startsWith("https://") || url.startsWith("http://"))) {
                                CompactAction(icon = AppIcon.ExternalLink, description = "ブラウザで開く") {
                                    openExternalBrowser(context, url)
                                }
                            }
                            val copyTarget = if (isApp) title else url
                            if (copyTarget.isNotBlank()) {
                                CompactAction(
                                    icon = if (copiedId == rowKey) AppIcon.Check else AppIcon.Copy,
                                    description = if (copiedId == rowKey) "コピー済み" else "コピー",
                                ) {
                                    copyToClipboard(context, copyTarget)
                                    copiedId = rowKey
                                }
                            }
                        }

                        // Expanded pagination pages
                        if (pagesOpen && pages != null && summary.pageCount > 1) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(start = timeWidth + 8.dp, end = 6.dp, bottom = 6.dp)
                                    .clip(ControlShape)
                                    .background(colors.panel)
                                    .border(0.5.dp, colors.borderSubtle, ControlShape)
                                    .padding(8.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                repeat(summary.pageCount) { index ->
                                    val pg = pages.getJSONObject(index)
                                    val pUrl = pg.optString("url")
                                    val pId = pg.optString("record_id")
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Text(
                                            text = "${pg.optString("time_label")} · ${formatPageUrlLabel(pUrl)}",
                                            fontFamily = SansFont,
                                            fontSize = 10.5.sp,
                                            color = colors.textSecondary,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f).clickable { openExternalBrowser(context, pUrl) },
                                        )
                                        Text(
                                            text = if (copiedId == pId) "済" else "コピー",
                                            fontFamily = SansFont,
                                            fontSize = 10.sp,
                                            color = if (copiedId == pId) colors.statusLive else colors.textPrimary,
                                            modifier = Modifier.clickable {
                                                copyToClipboard(context, pUrl)
                                                copiedId = pId
                                            },
                                        )
                                    }
                                }
                            }
                        }
                    }
                    HorizontalDivider(color = colors.borderHairline)
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun HistoryWebInfo(item: HistoryInspectItem, pagesOpen: Boolean, onTogglePages: () -> Unit) {
    val colors = LocalPastrackerColors.current
    Text(
        text = item.url ?: item.subtitle,
        fontFamily = SansFont,
        fontSize = 11.sp,
        color = colors.textSecondary,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
    if (item.originKind != 1 && item.activeSec <= 0 && item.pageCount <= 1) return
    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(5.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        if (item.originKind == 1) {
            HistoryBadge("同期モバイル", colors.devAndroidSoft, colors.statusWarn)
        }
        if (item.activeSec > 0) {
            HistoryBadge("${item.durationLabel} ${formatDurationShort(item.activeSec)}", colors.well, colors.textSecondary)
        }
        if (item.pageCount > 1) {
            Text(
                text = "${item.pageCount}ページ ${if (pagesOpen) "▴" else "▾"}",
                fontSize = 11.sp,
                lineHeight = 16.sp,
                fontWeight = FontWeight.Medium,
                color = colors.textPrimary,
                modifier = Modifier
                    .clip(PillShape)
                    .background(colors.stampSoft)
                    .clickable(role = Role.Button, onClick = onTogglePages)
                    .padding(horizontal = 7.dp, vertical = 2.dp),
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun HistoryAppLine(item: HistoryInspectItem) {
    val colors = LocalPastrackerColors.current
    val primary = item.title == item.subtitle
    // Keep the name readable and wrap the badges together only when they won't fit.
    FlowRow(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = item.subtitle,
            modifier = Modifier.align(Alignment.CenterVertically).padding(end = 5.dp),
            fontFamily = SansFont,
            fontSize = if (primary) 13.5.sp else 11.5.sp,
            fontWeight = if (primary) FontWeight.Medium else FontWeight.Normal,
            color = if (primary) colors.textPrimary else colors.textSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        FlowRow(
            modifier = Modifier.align(Alignment.CenterVertically),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            if (item.originKind == 1) {
                HistoryBadge("Android", colors.devAndroidSoft, colors.statusWarn)
            } else {
                HistoryBadge("Win", colors.well, colors.textSecondary)
            }
            if (item.activeSec > 0) {
                HistoryBadge("${item.durationLabel} ${formatDurationShort(item.activeSec)}", colors.well, colors.textSecondary)
            }
        }
    }
}

@Composable
private fun HistoryBadge(text: String, bg: androidx.compose.ui.graphics.Color, fg: androidx.compose.ui.graphics.Color) {
    Text(
        text = text,
        fontFamily = SansFont,
        fontSize = 11.sp,
        lineHeight = 16.sp,
        fontWeight = FontWeight.Medium,
        color = fg,
        modifier = Modifier
            .background(bg, PillShape)
            .padding(horizontal = 6.dp, vertical = 2.dp),
    )
}

private fun formatPageUrlLabel(pageUrl: String): String {
    val uri = runCatching { Uri.parse(pageUrl) }.getOrNull() ?: return pageUrl
    val pageNum = listOf("page", "paged", "pg", "p")
        .firstNotNullOfOrNull { uri.getQueryParameter(it)?.toIntOrNull() }
        ?: Regex("/page/(\\d{1,9})(?:/|$)").find(uri.path.orEmpty())
            ?.groupValues?.getOrNull(1)?.toIntOrNull()
    if (pageNum != null) return "${pageNum}ページ目 · $pageUrl"
    val offsetPair = listOf("offset", "start", "first", "b").firstNotNullOfOrNull { key ->
        uri.getQueryParameter(key)?.toIntOrNull()?.let { "$key=$it" }
    }
    return if (offsetPair != null) "$offsetPair · $pageUrl" else pageUrl
}
