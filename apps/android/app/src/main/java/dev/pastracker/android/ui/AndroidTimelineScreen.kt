package dev.pastracker.android.ui

import android.app.DatePickerDialog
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
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.PastrackerApplication
import dev.pastracker.android.collector.UsageCollectWorker
import dev.pastracker.android.core.NativeBridge
import dev.pastracker.android.ui.components.AppEntityBadge
import dev.pastracker.android.ui.components.AppIcon
import dev.pastracker.android.ui.components.CompactAction
import dev.pastracker.android.ui.components.CompactPanel
import dev.pastracker.android.ui.components.CompactSegments
import dev.pastracker.android.ui.components.PanelShape
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.MonoFont
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.formatDurationShort
import dev.pastracker.android.ui.theme.parseHexColor
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

private val timelineZone = ZoneId.of("Asia/Tokyo")
private val timelineDateFormat = DateTimeFormatter.ofPattern("yyyy年M月d日(E)", Locale.JAPAN)
private val timelineControlDateFormat = DateTimeFormatter.ofPattern("yyyy/MM/dd", Locale.JAPAN)
private val timelineTimeFormat = DateTimeFormatter.ofPattern("HH:mm", Locale.JAPAN)
    .withZone(timelineZone)
private val timelineDetailTimeFormat = DateTimeFormatter.ofPattern("M/d HH:mm:ss", Locale.JAPAN)
    .withZone(timelineZone)

private data class ActivityRow(
    val id: String,
    val kind: String,
    val start: Instant,
    val end: Instant,
    val device: String,
    val entityKey: String?,
    val name: String,
    val detail: String?,
    val url: String?,
    val color: String,
    val current: Boolean,
)

private data class ActivityDay(val activeSeconds: Int, val isPaused: Boolean, val rows: List<ActivityRow>) {
    companion object {
        fun fromJson(json: JSONObject): ActivityDay {
            val entries = json.getJSONArray("entries")
            val isPaused = json.optJSONObject("pause_state")?.optBoolean("is_paused", false) ?: false
            return ActivityDay(json.getInt("active_sec"), isPaused, List(entries.length()) { index ->
                val row = entries.getJSONObject(index)
                ActivityRow(
                    id = row.getString("id"),
                    kind = row.getString("kind"),
                    start = Instant.ofEpochMilli(row.getLong("start_at")),
                    end = Instant.ofEpochMilli(row.getLong("end_at")),
                    device = when (row.optString("device")) {
                        "windows" -> "Windows"
                        "android" -> "Android"
                        else -> ""
                    },
                    entityKey = row.optionalString("entity_key"),
                    name = row.getString("display_name"),
                    detail = row.optionalString("detail_title"),
                    url = row.optionalString("url"),
                    color = row.optString("brand_color"),
                    current = row.optBoolean("is_current"),
                )
            })
        }
    }
}

private data class MobileCategoryChip(
    val id: String,
    val name: String,
    val colorHex: String,
)

private data class MobileBlockEntity(
    val entityKey: String,
    val name: String,
    val durationSec: Int,
    val brandColor: String,
    val detail: String?,
)

private data class MobileTimelineBlock(
    val id: String,
    val kind: String,
    val durationSec: Int,
    val startLabel: String,
    val endLabel: String,
    val categoryId: String,
    val categoryName: String,
    val categoryColor: String,
    val title: String,
    val isCurrent: Boolean,
    val items: List<MobileBlockEntity>,
)

private data class MobileTimelineDay(
    val logicalDate: String,
    val activeSec: Int,
    val isPaused: Boolean,
    val idleSec: Int,
    val blockCount: Int,
    val startLabel: String?,
    val endLabel: String?,
    val categories: List<MobileCategoryChip>,
    val blocks: List<MobileTimelineBlock>,
) {
    companion object {
        fun fromJson(json: JSONObject): MobileTimelineDay {
            val summary = json.optJSONObject("summary") ?: JSONObject()
            val catsArr = json.optJSONArray("categories") ?: JSONArray()
            val categories = List(catsArr.length()) { idx ->
                val c = catsArr.getJSONObject(idx)
                MobileCategoryChip(
                    id = c.optString("id"),
                    name = c.optString("name"),
                    colorHex = c.optString("color_hex", "#4154B3"),
                )
            }
            val blocksArr = json.optJSONArray("blocks") ?: JSONArray()
            val blocks = List(blocksArr.length()) { idx ->
                val b = blocksArr.getJSONObject(idx)
                val itemsArr = b.optJSONArray("items") ?: JSONArray()
                val items = List(itemsArr.length()) { j ->
                    val it = itemsArr.getJSONObject(j)
                    MobileBlockEntity(
                        entityKey = it.optString("entity_key"),
                        name = it.optString("display_name"),
                        durationSec = it.optInt("duration_sec"),
                        brandColor = it.optString("brand_color", "#4154B3"),
                        detail = it.optionalString("detail_title"),
                    )
                }
                MobileTimelineBlock(
                    id = b.optString("id"),
                    kind = b.optString("kind", "activity"),
                    durationSec = b.optInt("duration_sec"),
                    startLabel = b.optString("start_label"),
                    endLabel = b.optString("end_label"),
                    categoryId = b.optString("category_id"),
                    categoryName = b.optString("category_name"),
                    categoryColor = b.optString("category_color", "#4154B3"),
                    title = b.optString("title"),
                    isCurrent = b.optBoolean("is_current"),
                    items = items,
                )
            }
            return MobileTimelineDay(
                logicalDate = json.optString("logical_date"),
                activeSec = json.optInt("active_sec"),
                isPaused = json.optJSONObject("pause_state")?.optBoolean("is_paused", false) ?: false,
                idleSec = summary.optInt("total_idle_sec"),
                blockCount = summary.optInt("active_block_count"),
                startLabel = summary.optionalString("start_label"),
                endLabel = summary.optionalString("end_label"),
                categories = categories,
                blocks = blocks,
            )
        }
    }
}

private fun JSONObject.optionalString(key: String) =
    if (isNull(key)) null else optString(key).takeIf { it.isNotBlank() }

@Composable
internal fun AndroidTimelineScreen(
    scope: String,
    cutoffHour: Int,
    reloadTick: Int,
    darkMode: Boolean,
    onTodayStatus: (activeSec: Int, isPaused: Boolean) -> Unit = { _, _ -> },
) {
    val context = LocalContext.current
    val colors = LocalPastrackerColors.current

    var selectedDate by rememberSaveable { mutableStateOf<String?>(null) }
    var viewMode by rememberSaveable { mutableStateOf("blocks") }
    var refresh by remember { mutableIntStateOf(0) }
    var blockDay by remember(selectedDate, scope, cutoffHour) { mutableStateOf<MobileTimelineDay?>(null) }
    var rawDay by remember(selectedDate, scope, cutoffHour) { mutableStateOf<ActivityDay?>(null) }
    var failed by remember(selectedDate, scope, cutoffHour) { mutableStateOf(false) }
    var expandedId by remember(selectedDate, scope, cutoffHour, viewMode) { mutableStateOf<String?>(null) }
    var mutedCategories by remember { mutableStateOf(setOf<String>()) }
    var showIdle by rememberSaveable { mutableStateOf(true) }

    val today = ZonedDateTime.now(timelineZone).minusHours(cutoffHour.coerceIn(0, 12).toLong()).toLocalDate()
    val date = selectedDate?.let(LocalDate::parse) ?: today
    val chooseDate: (LocalDate) -> Unit = { newDate ->
        selectedDate = newDate.takeUnless { it == today }?.toString()
    }

    LaunchedEffect(selectedDate, scope, cutoffHour, reloadTick, refresh, viewMode) {
        val queryDate = selectedDate
        val result = withContext(Dispatchers.IO) {
            runCatching {
                if (queryDate == null) UsageCollectWorker.harvestNow(context)
                val dbPath = PastrackerApplication.dbPath(context)
                val nowMs = System.currentTimeMillis()
                if (viewMode == "blocks") {
                    val raw = NativeBridge.nativeGetTimelineDayViewJson(dbPath, queryDate, cutoffHour, scope, nowMs)
                    MobileTimelineDay.fromJson(JSONObject(raw)) to null
                } else {
                    val raw = NativeBridge.nativeGetActivityTimelineJson(dbPath, queryDate, cutoffHour, scope, nowMs)
                    null to ActivityDay.fromJson(JSONObject(raw))
                }
            }
        }
        failed = result.isFailure
        result.onSuccess { (bDay, rDay) ->
            if (bDay != null) {
                blockDay = bDay
                if (queryDate == null) onTodayStatus(bDay.activeSec, bDay.isPaused)
            }
            if (rDay != null) {
                rawDay = rDay
                if (queryDate == null) onTodayStatus(rDay.activeSeconds, rDay.isPaused)
            }
        }
    }

    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            CompactAction(
                icon = AppIcon.Previous,
                description = "前の日",
                enabled = date.year >= 1 && date != LocalDate.of(1, 1, 1),
            ) { chooseDate(date.minusDays(1)) }
            CompactAction(
                label = date.format(timelineControlDateFormat),
                modifier = Modifier.weight(1f),
                description = "日付を選択",
                outlined = true,
            ) {
                DatePickerDialog(
                    context,
                    if (darkMode) android.R.style.Theme_Material_Dialog_Alert
                    else android.R.style.Theme_Material_Light_Dialog_Alert,
                    { _, year, month, dayOfMonth -> chooseDate(LocalDate.of(year, month + 1, dayOfMonth)) },
                    date.year,
                    date.monthValue - 1,
                    date.dayOfMonth,
                ).apply {
                    datePicker.maxDate = today.atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli()
                    show()
                }
            }
            CompactAction(
                icon = AppIcon.Next,
                description = "次の日",
                enabled = date < today,
            ) { chooseDate(date.plusDays(1)) }
            CompactAction("今日", enabled = selectedDate != null) { selectedDate = null }
        }

        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            CompactSegments(
                options = listOf("blocks" to "ブロック", "raw" to "詳細履歴"),
                selected = viewMode,
                onSelect = { viewMode = it },
                modifier = Modifier.weight(1f),
            )
            CompactAction(icon = AppIcon.Refresh, description = "タイムラインを更新") { refresh++ }
        }

        if (viewMode == "blocks") {
            val visible = blockDay
            LazyColumn(
                Modifier.weight(1f),
                contentPadding = PaddingValues(top = 6.dp, bottom = 14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (failed || visible == null) {
                    item {
                        CompactPanel {
                            Text(
                                if (failed) "タイムラインを読み込めませんでした。" else "読み込み中…",
                                fontFamily = SansFont,
                                fontSize = 13.sp,
                                color = colors.textSecondary,
                            )
                        }
                    }
                } else {
                    // 1日の稼働サマリーカード（事実ベース）
                    item(key = "day-summary") {
                        CompactPanel {
                            Row(
                                Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.Bottom,
                            ) {
                                Column {
                                    Text("合計利用時間", fontFamily = SansFont, fontSize = 11.sp, color = colors.textSecondary)
                                    Text(
                                        formatActivityDuration(visible.activeSec),
                                        fontFamily = MonoFont,
                                        fontSize = 18.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        color = colors.textPrimary,
                                    )
                                }
                                Column(horizontalAlignment = Alignment.End) {
                                    if (visible.startLabel != null && visible.endLabel != null) {
                                        Text(
                                            "${visible.startLabel} 〜 ${visible.endLabel}",
                                            fontFamily = MonoFont,
                                            fontSize = 11.5.sp,
                                            color = colors.textPrimary,
                                        )
                                    }
                                    Text(
                                        "離席 ${formatDurationShort(visible.idleSec)} · ${visible.blockCount}ブロック",
                                        fontFamily = SansFont,
                                        fontSize = 11.sp,
                                        color = colors.textMuted,
                                    )
                                }
                            }
                        }
                    }

                    // カテゴリフィルタチップ
                    if (visible.categories.isNotEmpty()) {
                        item(key = "category-chips") {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                visible.categories.forEach { cat ->
                                    val muted = mutedCategories.contains(cat.id)
                                    val chipColor = parseHexColor(cat.colorHex, colors.stamp)
                                    Row(
                                        Modifier
                                            .alpha(if (muted) 0.4f else 1f)
                                            .clip(RoundedCornerShape(99.dp))
                                            .background(colors.card)
                                            .border(1.dp, colors.borderSubtle, RoundedCornerShape(99.dp))
                                            .clickable {
                                                mutedCategories = if (muted) mutedCategories - cat.id else mutedCategories + cat.id
                                            }
                                            .padding(horizontal = 10.dp, vertical = 5.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                                    ) {
                                        Box(Modifier.size(8.dp).background(chipColor, CircleShape))
                                        Text(cat.name, fontFamily = SansFont, fontSize = 11.5.sp, color = colors.textPrimary)
                                    }
                                }
                                Row(
                                    Modifier
                                        .alpha(if (showIdle) 1f else 0.4f)
                                        .clip(RoundedCornerShape(99.dp))
                                        .background(colors.card)
                                        .border(1.dp, colors.borderSubtle, RoundedCornerShape(99.dp))
                                        .clickable { showIdle = !showIdle }
                                        .padding(horizontal = 10.dp, vertical = 5.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text("離席・中断", fontFamily = SansFont, fontSize = 11.5.sp, color = colors.textSecondary)
                                }
                            }
                        }
                    }

                    val filteredBlocks = visible.blocks.filter { showIdle || it.kind == "activity" }
                    if (filteredBlocks.isEmpty()) {
                        item {
                            CompactPanel {
                                Text("この日の記録はありません。", fontFamily = SansFont, fontSize = 13.sp, color = colors.textSecondary)
                            }
                        }
                    } else {
                        items(filteredBlocks, key = { "blk-${it.id}" }) { block ->
                            val isMuted = block.kind == "activity" && mutedCategories.contains(block.categoryId)
                            TimelineBlockCard(
                                block = block,
                                expanded = expandedId == block.id,
                                muted = isMuted,
                                onToggle = { expandedId = if (expandedId == block.id) null else block.id },
                            )
                        }
                    }
                }
            }
        } else {
            val visibleDay = rawDay
            val groups = remember(visibleDay) { visibleDay?.rows.orEmpty().groupBy { it.start.atZone(timelineZone).toLocalDate() } }
            LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(top = 6.dp, bottom = 14.dp)) {
                if (failed || visibleDay == null || visibleDay.rows.isEmpty()) {
                    item {
                        CompactPanel {
                            val message = when {
                                failed -> "タイムラインを読み込めませんでした。"
                                visibleDay == null -> "読み込み中…"
                                else -> "この日の記録はありません。"
                            }
                            Text(message, fontFamily = SansFont, fontSize = 13.sp, color = colors.textSecondary)
                        }
                    }
                }
                groups.forEach { (rowDate, rows) ->
                    item(key = "date-$rowDate") {
                        Text(
                            rowDate.format(timelineDateFormat),
                            Modifier.padding(start = 10.dp, top = 8.dp, bottom = 5.dp),
                            fontFamily = SansFont,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textSecondary,
                        )
                    }
                    items(rows, key = { "activity-${it.id}" }) { row ->
                        ActivityTimelineRow(row, expandedId == row.id) {
                            expandedId = if (expandedId == row.id) null else row.id
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TimelineBlockCard(
    block: MobileTimelineBlock,
    expanded: Boolean,
    muted: Boolean,
    onToggle: () -> Unit,
) {
    val colors = LocalPastrackerColors.current
    val isActivity = block.kind == "activity"
    val accent = if (isActivity) parseHexColor(block.categoryColor, colors.stamp) else colors.textMuted

    Column(
        Modifier
            .fillMaxWidth()
            .alpha(if (muted) 0.28f else 1f)
            .clip(PanelShape)
            .background(if (expanded) colors.stampSoft else colors.card)
            .border(1.dp, if (expanded) accent else colors.borderSubtle, PanelShape)
            .clickable(role = Role.Button, onClick = onToggle),
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .drawBehind {
                    drawRect(color = accent, size = androidx.compose.ui.geometry.Size(4.dp.toPx(), size.height))
                }
                .padding(start = 12.dp, end = 10.dp, top = 9.dp, bottom = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        "${block.startLabel} 〜 ${block.endLabel}",
                        fontFamily = MonoFont,
                        fontSize = 11.sp,
                        color = colors.textSecondary,
                    )
                    Text(
                        block.categoryName,
                        fontFamily = SansFont,
                        fontSize = 10.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = accent,
                    )
                    if (block.isCurrent) {
                        Text("継続中", fontFamily = SansFont, fontSize = 10.sp, fontWeight = FontWeight.Bold, color = Color(0xFF15803D))
                    }
                }
                Text(
                    block.title,
                    fontFamily = SansFont,
                    fontSize = 13.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.textPrimary,
                    maxLines = if (expanded) Int.MAX_VALUE else 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Text(
                formatDurationShort(block.durationSec),
                fontFamily = MonoFont,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.SemiBold,
                color = colors.textPrimary,
            )
        }

        if (expanded && isActivity && block.items.isNotEmpty()) {
            HorizontalDivider(color = colors.borderSubtle)
            Column(
                Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                // 構成アプリ・サイト内訳
                block.items.take(6).forEach { item ->
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(7.dp),
                    ) {
                        AppEntityBadge(
                            entityKey = item.entityKey,
                            brandColor = parseHexColor(item.brandColor, colors.stamp),
                            size = 18.dp,
                            fallbackDotSize = 8.dp,
                        )
                        Text(
                            item.name,
                            Modifier.weight(1f),
                            fontFamily = SansFont,
                            fontSize = 12.sp,
                            color = colors.textPrimary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            formatDurationShort(item.durationSec),
                            fontFamily = MonoFont,
                            fontSize = 11.sp,
                            color = colors.textSecondary,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ActivityTimelineRow(row: ActivityRow, expanded: Boolean, onClick: () -> Unit) {
    val colors = LocalPastrackerColors.current
    val dot = if (row.kind == "idle" || row.kind == "gap") colors.textMuted else parseHexColor(row.color, colors.stamp)
    val kindLabel = when (row.kind) {
        "website" -> "Webサイト"
        "visit" -> "Web訪問"
        "idle" -> "離席"
        "gap" -> "記録中断"
        else -> "アプリ"
    }
    val currentLabel = when {
        !row.current -> ""
        row.kind == "gap" || row.kind == "idle" -> "継続中"
        else -> "記録中"
    }
    val title = row.detail ?: row.name
    val subtitle = listOf(if (row.detail != null) row.name else kindLabel, row.device, currentLabel)
        .filter(String::isNotEmpty).joinToString(" · ")
    val milliseconds = (row.end.toEpochMilli() - row.start.toEpochMilli()).coerceAtLeast(0)
    val timeLabel = when {
        row.kind == "visit" -> "訪問"
        milliseconds in 1..999 -> "1秒未満"
        else -> formatActivityDuration((milliseconds / 1000).toInt())
    }
    Column(Modifier.background(if (expanded) colors.stampSoft else colors.card)) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 48.dp).drawBehind {
                val x = 69.dp.toPx()
                drawLine(colors.borderSubtle, Offset(x, 0f), Offset(x, size.height), strokeWidth = 1.dp.toPx())
            }.clickable(
                role = Role.Button,
                onClickLabel = if (expanded) "詳細を閉じる" else "詳細を開く",
                onClick = onClick,
            ).padding(end = 9.dp),
        ) {
            Column(Modifier.width(60.dp).padding(top = 8.dp, end = 3.dp), horizontalAlignment = Alignment.End) {
                Text(
                    timelineTimeFormat.format(row.start),
                    fontFamily = MonoFont,
                    fontSize = 12.sp,
                    color = colors.textPrimary,
                    maxLines = 1,
                )
                Text(timeLabel, fontFamily = SansFont, fontSize = 10.sp, color = colors.textSecondary)
            }
            Box(Modifier.width(18.dp).padding(top = 13.dp), contentAlignment = Alignment.Center) {
                Box(Modifier.size(7.dp).background(dot, CircleShape))
            }
            Column(
                Modifier.weight(1f).padding(vertical = 7.dp, horizontal = 5.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (row.kind == "app" && row.entityKey?.startsWith("android:") == true) {
                        AppEntityBadge(
                            entityKey = row.entityKey,
                            brandColor = dot,
                            size = 16.dp,
                            fallbackDotSize = 7.dp,
                        )
                    }
                    Text(
                        title,
                        fontFamily = SansFont,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.textPrimary,
                        maxLines = if (expanded) Int.MAX_VALUE else 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Text(
                    subtitle,
                    fontFamily = SansFont,
                    fontSize = 11.sp,
                    color = colors.textSecondary,
                    maxLines = if (expanded) Int.MAX_VALUE else 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (expanded) {
                    val start = timelineDetailTimeFormat.format(row.start)
                    val end = timelineDetailTimeFormat.format(row.end)
                    Text(
                        if (row.kind == "visit") start else "$start – $end",
                        fontFamily = MonoFont,
                        fontSize = 11.sp,
                        color = colors.textSecondary,
                    )
                    row.url?.let { Text(it, fontFamily = SansFont, fontSize = 12.sp, color = colors.textSecondary) }
                }
            }
        }
        HorizontalDivider(Modifier.padding(start = 83.dp), color = colors.borderSubtle)
    }
}

private fun formatActivityDuration(seconds: Int): String = when (seconds) {
    0 -> "0秒"
    in 1..59 -> "${seconds}秒"
    else -> formatDurationShort(seconds)
}
