package dev.pastracker.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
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
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.ui.components.AppEntityBadge
import dev.pastracker.android.ui.components.AppIcon
import dev.pastracker.android.ui.components.CompactAction
import dev.pastracker.android.ui.components.CompactFilterChip
import dev.pastracker.android.ui.components.CompactPanel
import dev.pastracker.android.ui.components.CompactSearch
import dev.pastracker.android.ui.components.CompactSegments
import dev.pastracker.android.ui.components.ControlShape
import dev.pastracker.android.ui.components.MiniSparkline
import dev.pastracker.android.ui.components.PillShape
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.formatCategoryLabel
import dev.pastracker.android.ui.theme.formatDurationCompact
import dev.pastracker.android.ui.theme.formatDurationShort
import dev.pastracker.android.ui.theme.formatEntityTypeLabel
import dev.pastracker.android.ui.theme.parseHexColor
import org.json.JSONObject
import kotlin.math.max
import kotlin.math.roundToInt

private data class AppsCatChip(
    val id: String,
    val label: String,
    val sec: Int,
    val colorHex: String?,
)

@Composable
internal fun AndroidAppsScreen(
    json: JSONObject?,
    period: String,
    onChangePeriod: (String) -> Unit,
    onSelectEntity: (entityKey: String) -> Unit,
    onOpenCategoryManager: () -> Unit,
    onSummaryText: (String) -> Unit,
) {
    val colors = LocalPastrackerColors.current
    var search by rememberSaveable { mutableStateOf("") }
    var catFilter by rememberSaveable { mutableStateOf("all") }
    var groupMode by rememberSaveable { mutableStateOf("app") }

    val hasGrouped = remember(json) {
        val arr = json?.optJSONArray("app_grouped_items")
        arr != null && arr.length() > 0
    }
    val sourceItems = remember(json, groupMode, hasGrouped) {
        val arr = if (groupMode == "app" && hasGrouped) {
            json?.optJSONArray("app_grouped_items")
        } else {
            json?.optJSONArray("items")
        }
        if (arr == null) emptyList() else List(arr.length()) { arr.getJSONObject(it) }
    }

    val filtered = remember(sourceItems, catFilter, search) {
        val q = search.trim().lowercase()
        sourceItems.filter { it ->
            if (catFilter != "all") {
                val itemCat = it.optString("category_id").ifBlank { it.optString("category") }
                if (itemCat != catFilter && it.optString("category") != catFilter) return@filter false
            }
            if (q.isNotEmpty()) {
                val topSites = it.optJSONArray("grouped_top_sites")
                var siteMatch = false
                if (topSites != null) {
                    for (i in 0 until topSites.length()) {
                        if (topSites.optString(i).lowercase().contains(q)) {
                            siteMatch = true
                            break
                        }
                    }
                }
                if (!it.optString("display_name").lowercase().contains(q) &&
                    !it.optString("key").lowercase().contains(q) &&
                    !siteMatch
                ) {
                    return@filter false
                }
            }
            true
        }
    }

    val hasActiveFilter = catFilter != "all" || search.isNotBlank()
    val visibleSec = remember(filtered) { filtered.sumOf { it.optInt("duration_sec", 0) } }
    val totalSec = json?.optInt("total_sec", 0) ?: 0

    LaunchedEffect(json, filtered.size, sourceItems.size, visibleSec, totalSec, hasActiveFilter) {
        if (json == null) {
            onSummaryText("")
        } else if (hasActiveFilter) {
            onSummaryText("${filtered.size}/${sourceItems.size}件 · ${formatDurationCompact(visibleSec)}")
        } else {
            onSummaryText("${sourceItems.size}件 · ${formatDurationCompact(totalSec)}")
        }
    }

    val categoryChips = remember(json) {
        if (json == null) return@remember emptyList()
        val totals = json.optJSONArray("category_totals")
        if (totals != null && totals.length() > 0) {
            buildList {
                add(AppsCatChip("all", "すべて", json.optInt("total_sec", 0), null))
                for (i in 0 until totals.length()) {
                    val c = totals.getJSONObject(i)
                    add(
                        AppsCatChip(
                            id = c.optString("category_id"),
                            label = c.optString("name"),
                            sec = c.optInt("duration_sec", 0),
                            colorHex = c.optString("color_hex").takeIf { it.isNotBlank() },
                        ),
                    )
                }
            }
        } else {
            listOf(
                AppsCatChip("all", "すべて", json.optInt("total_sec", 0), null),
                AppsCatChip("productivity", "仕事・開発", json.optInt("productivity_sec", 0), "#0284C7"),
                AppsCatChip("social", "コミュニケーション", json.optInt("social_sec", 0), "#7C3AED"),
                AppsCatChip("entertainment", "エンタメ", json.optInt("entertainment_sec", 0), "#EA580C"),
            )
        }
    }

    val maxSec = remember(filtered) { max(1, filtered.firstOrNull()?.optInt("duration_sec", 1) ?: 1) }

    Column(Modifier.fillMaxSize().background(colors.canvas)) {
        // Row 1: Search + Group Mode + Period
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.chrome)
                .padding(start = 10.dp, end = 10.dp, top = 6.dp),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            CompactSearch(
                value = search,
                onValueChange = { search = it },
                placeholder = "アプリやサイトを検索…",
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                CompactSegments(
                    options = listOf("app" to "アプリ単位", "flat" to "サイト別"),
                    selected = groupMode,
                    onSelect = { groupMode = it },
                    modifier = Modifier.weight(1f),
                    height = 30.dp,
                )
                CompactSegments(
                    options = listOf("today" to "今日", "week" to "今週", "all" to "30日間"),
                    selected = period,
                    onSelect = onChangePeriod,
                    modifier = Modifier.weight(1.2f),
                    height = 30.dp,
                )
            }
        }

        // Row 2: Category Filter Chips + Category Editor
        if (categoryChips.isNotEmpty()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.chrome)
                    .horizontalScroll(rememberScrollState())
                    .padding(start = 10.dp, end = 10.dp, bottom = 3.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                categoryChips.forEach { chip ->
                    val active = catFilter == chip.id
                    CompactFilterChip(
                        label = chip.label,
                        active = active,
                        dot = chip.colorHex?.let { parseHexColor(it, colors.catOther) },
                        detail = if (chip.sec > 0) formatDurationCompact(chip.sec) else null,
                    ) {
                        catFilter = if (active) "all" else chip.id
                    }
                }
                if (hasActiveFilter) {
                    CompactAction("リセット", compactTouch = true) {
                        catFilter = "all"
                        search = ""
                    }
                }
                CompactAction("カテゴリ編集", icon = AppIcon.Sliders, outlined = true, compactTouch = true, onClick = onOpenCategoryManager)
            }
        }
        HorizontalDivider(color = colors.borderSubtle)

        if (filtered.isEmpty()) {
            Box(Modifier.fillMaxWidth().padding(14.dp)) {
                CompactPanel {
                    Text(
                        text = when {
                            json == null -> "アプリ・サイトを読み込んでいます…"
                            sourceItems.isEmpty() -> "この期間に利用したアプリ・サイトはありません。"
                            else -> "条件に一致するアプリ・サイトはありません。"
                        },
                        fontFamily = SansFont,
                        fontSize = 13.sp,
                        color = colors.textSecondary,
                    )
                    if (hasActiveFilter) {
                        CompactAction("絞り込みをリセット", outlined = true, compactTouch = true) {
                            catFilter = "all"
                            search = ""
                        }
                    }
                }
            }
            return
        }

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(bottom = 12.dp),
        ) {
            items(filtered, key = { it.optString("key") }) { entity ->
                val key = entity.optString("key")
                val rank = entity.optInt("rank", 0)
                val name = entity.optString("display_name", key)
                val entityType = entity.optString("entity_type", "app")
                val isBrowser = entity.optBoolean("is_browser", false)
                val groupedSiteCount = entity.optInt("grouped_site_count", 0)
                val topSitesArr = entity.optJSONArray("grouped_top_sites")
                val topSites = if (topSitesArr == null) emptyList() else List(topSitesArr.length()) { topSitesArr.optString(it) }
                val catLabel = entity.optString("category_name").ifBlank { formatCategoryLabel(entity.optString("category")) }
                val brandColor = parseHexColor(entity.optString("brand_color"), colors.stamp)
                val durSec = entity.optInt("duration_sec", 0)
                val sharePct = entity.optDouble("share_pct", 0.0).roundToInt()
                val visits = entity.optInt("visits", 0)
                val devicesArr = entity.optJSONArray("devices")
                val hasAndroid = devicesArr != null && (0 until devicesArr.length()).any { devicesArr.optString(it) == "android" }
                val sparkArr = entity.optJSONArray("sparkline_14d")
                val sparkValues = if (sparkArr == null) emptyList() else List(sparkArr.length()) { sparkArr.optInt(it, 0) }
                val barFrac = (durSec.toFloat() / maxSec.toFloat()).coerceIn(0.04f, 1f)

                val metaText = if (isBrowser && groupedSiteCount > 0) {
                    "${groupedSiteCount}サイト · ${topSites.joinToString("、")}"
                } else {
                    "$catLabel · ${formatEntityTypeLabel(entityType)}"
                }

                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(colors.canvas)
                        .clickable(role = Role.Button) { onSelectEntity(key) },
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 10.dp, vertical = 7.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = if (rank > 0) "$rank" else "·",
                            fontFamily = SansFont,
                            fontSize = 11.sp,
                            color = colors.textMuted,
                            modifier = Modifier.width(20.dp),
                        )
                        AppEntityBadge(
                            entityKey = key,
                            brandColor = brandColor,
                            displayName = name,
                            size = 24.dp,
                        )
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Text(
                                    text = name,
                                    fontFamily = SansFont,
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = colors.textPrimary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                if (hasAndroid) {
                                    SmallTag("Android", colors.devAndroidSoft, colors.statusWarn)
                                }
                            }
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                if (isBrowser && groupedSiteCount > 0) {
                                    SmallTag("ブラウザ", colors.stampSoft, colors.textPrimary)
                                }
                                Text(
                                    text = metaText,
                                    fontSize = 11.sp,
                                    color = colors.textSecondary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            UsageMeter(barFrac, sharePct, durSec)
                        }

                        Column(
                            horizontalAlignment = Alignment.End,
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            if (sparkValues.size >= 2) {
                                MiniSparkline(values = sparkValues)
                            }
                            Text("${visits}回", fontSize = 11.sp, color = colors.textSecondary)
                        }
                    }
                    HorizontalDivider(color = colors.borderHairline)
                }
            }
        }
    }
}

@Composable
private fun UsageMeter(fraction: Float, sharePct: Int, durationSec: Int) {
    val colors = LocalPastrackerColors.current
    val ink = if (colors.isDark) Color.White else Color(0xFF171717)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 23.dp)
            .clip(ControlShape)
            .background(ink.copy(alpha = if (colors.isDark) 0.03f else 0.024f))
            .border(1.dp, ink.copy(alpha = 0.07f), ControlShape)
            .drawWithCache {
                val fillWidth = size.width * fraction
                val gradient = Brush.horizontalGradient(
                    listOf(
                        ink.copy(alpha = if (colors.isDark) 0.075f else 0.055f),
                        ink.copy(alpha = if (colors.isDark) 0.145f else 0.115f),
                    ),
                    endX = fillWidth,
                )
                onDrawBehind {
                    drawRect(gradient, size = Size(fillWidth, size.height))
                    drawLine(ink.copy(alpha = 0.23f), Offset(fillWidth, 0f), Offset(fillWidth, size.height), 1.dp.toPx())
                }
            }
            .padding(horizontal = 8.dp, vertical = 2.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("$sharePct%", fontSize = 10.5.sp, color = colors.textSecondary)
        Text(
            formatDurationShort(durationSec),
            fontSize = 12.sp,
            fontWeight = FontWeight.Medium,
            color = colors.textPrimary,
        )
    }
}

@Composable
private fun SmallTag(text: String, bg: Color, fg: Color) {
    Text(
        text = text,
        fontFamily = SansFont,
        fontSize = 9.5.sp,
        fontWeight = FontWeight.Medium,
        color = fg,
        modifier = Modifier
            .background(bg, PillShape)
            .padding(horizontal = 5.dp, vertical = 1.dp),
    )
}
