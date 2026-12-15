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
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.ui.components.AppEntityBadge
import dev.pastracker.android.ui.components.AppIcon
import dev.pastracker.android.ui.components.CompactAction
import dev.pastracker.android.ui.components.CompactPanel
import dev.pastracker.android.ui.components.CompactSegments
import dev.pastracker.android.ui.components.ControlShape
import dev.pastracker.android.ui.components.MiniSparkline
import dev.pastracker.android.ui.components.OutlineIcon
import dev.pastracker.android.ui.components.PanelShape
import dev.pastracker.android.ui.components.PillShape
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.MonoFont
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.formatCategoryLabel
import dev.pastracker.android.ui.theme.formatDurationCompact
import dev.pastracker.android.ui.theme.formatDurationShort
import dev.pastracker.android.ui.theme.formatEntityTypeLabel
import dev.pastracker.android.ui.theme.parseHexColor
import org.json.JSONArray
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
                .background(colors.navigation)
                .padding(horizontal = 10.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            OutlinedTextField(
                value = search,
                onValueChange = { search = it },
                modifier = Modifier.fillMaxWidth(),
                placeholder = { Text("アプリやサイトを検索…", fontSize = 13.sp) },
                leadingIcon = { OutlineIcon(AppIcon.Search, colors.textMuted, Modifier.size(16.dp)) },
                trailingIcon = if (search.isNotEmpty()) {
                    {
                        CompactAction(icon = AppIcon.Close, description = "クリア", compactTouch = true) {
                            search = ""
                        }
                    }
                } else null,
                shape = ControlShape,
                singleLine = true,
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
                    .background(colors.navigation)
                    .horizontalScroll(rememberScrollState())
                    .padding(start = 10.dp, end = 10.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                categoryChips.forEach { chip ->
                    val active = catFilter == chip.id
                    val dotColor = chip.colorHex?.let { parseHexColor(it, colors.stamp) }
                    Row(
                        modifier = Modifier
                            .clip(PillShape)
                            .background(if (active) colors.stampSoft else colors.card)
                            .border(1.dp, if (active) colors.stamp else colors.borderSubtle, PillShape)
                            .clickable(role = Role.RadioButton) {
                                catFilter = if (chip.id != "all" && catFilter == chip.id) "all" else chip.id
                            }
                            .padding(horizontal = 9.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        if (dotColor != null) {
                            Box(Modifier.size(7.dp).background(dotColor, CircleShape))
                        }
                        Text(
                            text = chip.label,
                            fontFamily = SansFont,
                            fontSize = 11.sp,
                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                            color = if (active) colors.stampText else colors.textPrimary,
                        )
                        if (chip.sec > 0) {
                            Text(
                                text = formatDurationCompact(chip.sec),
                                fontFamily = MonoFont,
                                fontSize = 10.sp,
                                color = if (active) colors.stampText else colors.textMuted,
                            )
                        }
                    }
                }
                if (hasActiveFilter) {
                    Text(
                        text = "リセット",
                        fontFamily = SansFont,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.stampText,
                        modifier = Modifier
                            .clip(PillShape)
                            .clickable {
                                catFilter = "all"
                                search = ""
                            }
                            .padding(horizontal = 7.dp, vertical = 4.dp),
                    )
                }
                Row(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(colors.well)
                        .border(1.dp, colors.borderSubtle, PillShape)
                        .clickable(role = Role.Button, onClick = onOpenCategoryManager)
                        .padding(horizontal = 9.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    OutlineIcon(AppIcon.Sliders, colors.textSecondary, Modifier.size(12.dp))
                    Text("カテゴリ編集", fontFamily = SansFont, fontSize = 11.sp, color = colors.textSecondary)
                }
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
            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 8.dp),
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
                        .background(colors.card)
                        .clickable(role = Role.Button) { onSelectEntity(key) },
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 10.dp, vertical = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = if (rank > 0) "$rank" else "·",
                            fontFamily = MonoFont,
                            fontSize = 11.sp,
                            color = colors.textMuted,
                            modifier = Modifier.width(20.dp),
                        )
                        AppEntityBadge(
                            entityKey = key,
                            brandColor = brandColor,
                            displayName = name,
                            size = 26.dp,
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
                                if (isBrowser && groupedSiteCount > 0) {
                                    SmallTag("ブラウザ", colors.stampSoft, colors.stampText)
                                }
                                if (hasAndroid) {
                                    SmallTag("Android", colors.devAndroidSoft, colors.devAndroidText)
                                }
                            }
                            Text(
                                text = metaText,
                                fontFamily = SansFont,
                                fontSize = 11.sp,
                                color = colors.textSecondary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(top = 2.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Box(
                                    Modifier
                                        .weight(1f)
                                        .height(4.dp)
                                        .clip(PillShape)
                                        .background(colors.well),
                                ) {
                                    Box(
                                        Modifier
                                            .fillMaxWidth(barFrac)
                                            .fillMaxHeight()
                                            .background(colors.stamp, PillShape),
                                    )
                                }
                                Text(
                                    text = "${sharePct}% · ${visits}回",
                                    fontFamily = MonoFont,
                                    fontSize = 10.sp,
                                    color = colors.textMuted,
                                )
                            }
                        }

                        Column(
                            horizontalAlignment = Alignment.End,
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = formatDurationShort(durSec),
                                fontFamily = MonoFont,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.textPrimary,
                            )
                            if (sparkValues.size >= 2) {
                                MiniSparkline(values = sparkValues)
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
private fun SmallTag(text: String, bg: androidx.compose.ui.graphics.Color, fg: androidx.compose.ui.graphics.Color) {
    Text(
        text = text,
        fontFamily = SansFont,
        fontSize = 9.5.sp,
        fontWeight = FontWeight.SemiBold,
        color = fg,
        modifier = Modifier
            .background(bg, PillShape)
            .padding(horizontal = 5.dp, vertical = 1.dp),
    )
}
