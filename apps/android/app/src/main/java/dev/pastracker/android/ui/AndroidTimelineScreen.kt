package dev.pastracker.android.ui

import android.app.DatePickerDialog
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.PastrackerApplication
import dev.pastracker.android.collector.UsageCollectWorker
import dev.pastracker.android.core.NativeBridge
import dev.pastracker.android.ui.components.AppIcon
import dev.pastracker.android.ui.components.CompactAction
import dev.pastracker.android.ui.components.CompactPanel
import dev.pastracker.android.ui.components.CompactSegments
import dev.pastracker.android.ui.components.ControlShape
import dev.pastracker.android.ui.components.OutlineIcon
import dev.pastracker.android.ui.components.PillShape
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.MonoFont
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.formatDurationCompact
import dev.pastracker.android.ui.theme.parseHexColor
import dev.pastracker.android.ui.timeline.CategoryDef
import dev.pastracker.android.ui.timeline.DAY_DEFAULT_DP_PER_HOUR
import dev.pastracker.android.ui.timeline.DAY_MAX_DP_PER_HOUR
import dev.pastracker.android.ui.timeline.DAY_MIN_DP_PER_HOUR
import dev.pastracker.android.ui.timeline.DisplayTimelineBlock
import dev.pastracker.android.ui.timeline.TimelineBlockSheet
import dev.pastracker.android.ui.timeline.TimelineDayCanvas
import dev.pastracker.android.ui.timeline.TimelineDayViewModel
import dev.pastracker.android.ui.timeline.TimelineJsonParser
import dev.pastracker.android.ui.timeline.TimelineMode
import dev.pastracker.android.ui.timeline.TimelineWeekCanvas
import dev.pastracker.android.ui.timeline.WEEK_DEFAULT_DP_PER_HOUR
import dev.pastracker.android.ui.timeline.WEEK_MAX_DP_PER_HOUR
import dev.pastracker.android.ui.timeline.WEEK_MIN_DP_PER_HOUR
import dev.pastracker.android.ui.timeline.WeekTimelineViewModel
import dev.pastracker.android.ui.timeline.ZoomCommand
import dev.pastracker.android.ui.timeline.ZoomCommandKind
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.roundToInt

private val timelineZone = ZoneId.of("Asia/Tokyo")
private val shortDateLabelFormat = DateTimeFormatter.ofPattern("M/d(E)", Locale.JAPAN)

internal data class TimelineHeaderSummary(
    val mode: TimelineMode,
    val totalSec: Int,
    val windowsSec: Int,
    val androidSec: Int,
)

@Composable
internal fun AndroidTimelineScreen(
    scope: String,
    cutoffHour: Int,
    reloadTick: Int,
    darkMode: Boolean,
    onTodayStatus: (activeSec: Int, isPaused: Boolean, startLabel: String?) -> Unit,
    onHeaderSummary: (TimelineHeaderSummary) -> Unit,
    onCategoriesLoaded: (List<CategoryDef>) -> Unit,
    onResumeCollection: () -> Unit,
    onOpenCategoryManager: () -> Unit,
    onInspectEntity: (entityKey: String, backLabel: String?) -> Unit,
) {
    val context = LocalContext.current
    val colors = LocalPastrackerColors.current

    var selectedDate by rememberSaveable { mutableStateOf<String?>(null) }
    var modeName by rememberSaveable { mutableStateOf(TimelineMode.DAY.name) }
    val mode = if (modeName == TimelineMode.WEEK.name) TimelineMode.WEEK else TimelineMode.DAY
    var trimToActive by rememberSaveable { mutableStateOf(true) }

    var dayFitMode by rememberSaveable { mutableStateOf(false) }
    var dayCustomDp by rememberSaveable { mutableFloatStateOf(DAY_DEFAULT_DP_PER_HOUR) }
    var weekFitMode by rememberSaveable { mutableStateOf(false) }
    var weekCustomDp by rememberSaveable { mutableFloatStateOf(WEEK_DEFAULT_DP_PER_HOUR) }
    var effectiveDayDp by remember { mutableFloatStateOf(DAY_DEFAULT_DP_PER_HOUR) }
    var effectiveWeekDp by remember { mutableFloatStateOf(WEEK_DEFAULT_DP_PER_HOUR) }

    var zoomCmdSeq by remember { mutableIntStateOf(0) }
    var zoomCommand by remember { mutableStateOf<ZoomCommand?>(null) }
    var scrollToNowTick by remember { mutableIntStateOf(0) }
    var refreshTick by remember { mutableIntStateOf(0) }

    var dayVm by remember { mutableStateOf<TimelineDayViewModel?>(null) }
    var weekVm by remember { mutableStateOf<WeekTimelineViewModel?>(null) }
    var failed by remember { mutableStateOf(false) }

    var mutedCategories by remember { mutableStateOf(setOf<String>()) }
    var showIdle by rememberSaveable { mutableStateOf(true) }
    var inspectedBlock by remember { mutableStateOf<DisplayTimelineBlock?>(null) }

    val today = ZonedDateTime.now(timelineZone).minusHours(cutoffHour.coerceIn(0, 12).toLong()).toLocalDate()
    val date = selectedDate?.let { runCatching { LocalDate.parse(it) }.getOrNull() } ?: today
    val chooseDate: (LocalDate) -> Unit = { newDate ->
        val clamped = if (newDate > today) today else newDate
        selectedDate = clamped.takeUnless { it == today }?.toString()
        inspectedBlock = null
    }

    fun issueZoom(kind: ZoomCommandKind) {
        val next = zoomCmdSeq + 1
        zoomCmdSeq = next
        zoomCommand = ZoomCommand(next, kind)
    }

    LaunchedEffect(selectedDate, scope, cutoffHour, reloadTick, refreshTick, mode) {
        val queryDate = selectedDate
        val result = withContext(Dispatchers.IO) {
            runCatching {
                if (queryDate == null) UsageCollectWorker.harvestNow(context)
                val dbPath = PastrackerApplication.dbPath(context)
                val nowMs = System.currentTimeMillis()
                if (mode == TimelineMode.WEEK) {
                    val raw = NativeBridge.nativeGetWeekTimelineViewJson(dbPath, queryDate, cutoffHour, scope, nowMs)
                    null to TimelineJsonParser.parseWeekView(JSONObject(raw))
                } else {
                    val raw = NativeBridge.nativeGetTimelineDayViewJson(dbPath, queryDate, cutoffHour, scope, nowMs)
                    TimelineJsonParser.parseDayView(JSONObject(raw)) to null
                }
            }
        }
        failed = result.isFailure
        result.onSuccess { (dVm, wVm) ->
            if (dVm != null) {
                dayVm = dVm
                if (dVm.categories.isNotEmpty()) onCategoriesLoaded(dVm.categories)
                if (queryDate == null && dVm.isToday) {
                    onTodayStatus(dVm.activeSec, dVm.isPaused, dVm.summary.startLabel)
                }
                onHeaderSummary(
                    TimelineHeaderSummary(
                        mode = TimelineMode.DAY,
                        totalSec = dVm.activeSec,
                        windowsSec = dVm.windowsSec,
                        androidSec = dVm.androidSec,
                    ),
                )
            }
            if (wVm != null) {
                weekVm = wVm
                if (wVm.categories.isNotEmpty()) onCategoriesLoaded(wVm.categories)
                val todayCol = wVm.days.firstOrNull { it.isToday }
                if (todayCol != null) {
                    onTodayStatus(todayCol.activeSec, dayVm?.isPaused ?: false, dayVm?.summary?.startLabel)
                }
                onHeaderSummary(
                    TimelineHeaderSummary(
                        mode = TimelineMode.WEEK,
                        totalSec = wVm.weekTotalSec,
                        windowsSec = 0,
                        androidSec = 0,
                    ),
                )
            }
        }
    }

    val categories = remember(mode, dayVm, weekVm) {
        if (mode == TimelineMode.WEEK) weekVm?.categories.orEmpty() else dayVm?.categories.orEmpty()
    }

    val categoryDurations = remember(mode, dayVm, weekVm) {
        val map = LinkedHashMap<String, Int>()
        if (mode == TimelineMode.DAY && dayVm != null) {
            for (slice in dayVm!!.summary.categoryDonut) {
                map[slice.categoryId] = slice.durationSec
            }
        } else if (mode == TimelineMode.WEEK && weekVm != null) {
            for (col in weekVm!!.days) {
                for (b in col.blocks) {
                    if (b.kind == "activity") {
                        map[b.categoryId] = (map[b.categoryId] ?: 0) + b.durationSec
                    }
                }
            }
        }
        map
    }

    val isFitMode = if (mode == TimelineMode.DAY) dayFitMode else weekFitMode
    val activeEffectiveDp = if (mode == TimelineMode.DAY) effectiveDayDp else effectiveWeekDp
    val activeDefaultDp = if (mode == TimelineMode.DAY) DAY_DEFAULT_DP_PER_HOUR else WEEK_DEFAULT_DP_PER_HOUR
    val activeMinDp = if (mode == TimelineMode.DAY) DAY_MIN_DP_PER_HOUR else WEEK_MIN_DP_PER_HOUR
    val activeMaxDp = if (mode == TimelineMode.DAY) DAY_MAX_DP_PER_HOUR else WEEK_MAX_DP_PER_HOUR
    val zoomPct = ((activeEffectiveDp / activeDefaultDp) * 100f).roundToInt()
    val hasActiveFilter = mutedCategories.isNotEmpty() || !showIdle

    val dateButtonLabel = when {
        mode == TimelineMode.WEEK && !weekVm?.weekRangeLabel.isNullOrBlank() -> weekVm!!.weekRangeLabel
        else -> date.format(shortDateLabelFormat)
    }

    Column(Modifier.fillMaxSize().background(colors.canvas)) {
        // Row 1: Date navigation (left cluster) + Day/Week switcher (right)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.navigation)
                .padding(horizontal = 8.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            CompactAction(
                icon = AppIcon.Previous,
                description = if (mode == TimelineMode.WEEK) "前の週" else "前の日",
                compactTouch = true,
            ) {
                chooseDate(date.minusDays(if (mode == TimelineMode.WEEK) 7 else 1))
            }
            CompactAction(
                label = dateButtonLabel,
                description = "日付を選択",
                outlined = true,
                compactTouch = true,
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
                description = if (mode == TimelineMode.WEEK) "次の週" else "次の日",
                enabled = date < today,
                compactTouch = true,
            ) {
                chooseDate(date.plusDays(if (mode == TimelineMode.WEEK) 7 else 1))
            }
            CompactAction(
                label = if (mode == TimelineMode.WEEK) "今週" else "今日",
                highlighted = selectedDate == null,
                outlined = selectedDate != null,
                compactTouch = true,
            ) {
                selectedDate = null
                inspectedBlock = null
            }
            Spacer(Modifier.weight(1f))
            CompactSegments(
                options = listOf(TimelineMode.DAY to "日", TimelineMode.WEEK to "週"),
                selected = mode,
                onSelect = {
                    modeName = it.name
                    inspectedBlock = null
                },
                modifier = Modifier.width(82.dp),
                height = 28.dp,
            )
        }

        // Row 2: Interactive Zoom (Fit / - / 100% / +) + Active/24h range + Now jump
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.navigation)
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 10.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            // Zoom cluster
            Row(
                modifier = Modifier
                    .clip(ControlShape)
                    .background(colors.well)
                    .border(1.dp, colors.borderSubtle, ControlShape)
                    .padding(2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(1.dp),
            ) {
                ZoomPillSegment(
                    label = "全体",
                    active = isFitMode,
                    onClick = {
                        if (mode == TimelineMode.DAY) {
                            dayFitMode = !dayFitMode
                            if (!dayFitMode) dayCustomDp = DAY_DEFAULT_DP_PER_HOUR
                        } else {
                            weekFitMode = !weekFitMode
                            if (!weekFitMode) weekCustomDp = WEEK_DEFAULT_DP_PER_HOUR
                        }
                    },
                )
                ZoomIconSegment(
                    icon = AppIcon.ZoomOut,
                    description = "縮小",
                    enabled = isFitMode || activeEffectiveDp > activeMinDp + 0.5f,
                    onClick = { issueZoom(ZoomCommandKind.OUT) },
                )
                ZoomPillSegment(
                    label = "$zoomPct%",
                    active = !isFitMode && zoomPct == 100,
                    mono = true,
                    onClick = { issueZoom(ZoomCommandKind.RESET) },
                )
                ZoomIconSegment(
                    icon = AppIcon.ZoomIn,
                    description = "拡大",
                    enabled = isFitMode || activeEffectiveDp < activeMaxDp - 0.5f,
                    onClick = { issueZoom(ZoomCommandKind.IN) },
                )
            }

            // Active hours vs 24h toggle
            CompactSegments(
                options = listOf(true to "稼働帯", false to "24h"),
                selected = trimToActive,
                onSelect = { trimToActive = it },
                modifier = Modifier.width(106.dp),
                height = 28.dp,
            )

            if (mode == TimelineMode.DAY && dayVm?.isToday == true) {
                Box(
                    modifier = Modifier
                        .clip(ControlShape)
                        .background(colors.card)
                        .border(1.dp, colors.borderSubtle, ControlShape)
                        .clickable(role = Role.Button) { scrollToNowTick++ }
                        .padding(horizontal = 9.dp, vertical = 5.dp),
                ) {
                    Text(
                        text = "現在時刻",
                        fontFamily = SansFont,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                        color = colors.stampText,
                    )
                }
            }
        }

        // Row 3: Unified Category Filter Strip + Category Manager shortcut
        if (categories.isNotEmpty()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.navigation)
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 10.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                categories.forEach { cat ->
                    val muted = mutedCategories.contains(cat.id)
                    val dur = categoryDurations[cat.id] ?: 0
                    val chipColor = parseHexColor(cat.colorHex, colors.stamp)
                    Row(
                        modifier = Modifier
                            .alpha(if (muted) 0.38f else 1f)
                            .clip(PillShape)
                            .background(colors.card)
                            .border(1.dp, colors.borderSubtle, PillShape)
                            .clickable(role = Role.Checkbox) {
                                mutedCategories = if (muted) mutedCategories - cat.id else mutedCategories + cat.id
                            }
                            .padding(horizontal = 9.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Box(Modifier.size(7.dp).background(chipColor, CircleShape))
                        Text(
                            text = cat.name,
                            fontFamily = SansFont,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium,
                            color = colors.textPrimary,
                            maxLines = 1,
                        )
                        if (dur > 0) {
                            Text(
                                text = formatDurationCompact(dur),
                                fontFamily = MonoFont,
                                fontSize = 10.sp,
                                color = colors.textMuted,
                            )
                        }
                    }
                }
                Row(
                    modifier = Modifier
                        .alpha(if (showIdle) 1f else 0.38f)
                        .clip(PillShape)
                        .background(colors.card)
                        .border(1.dp, colors.borderSubtle, PillShape)
                        .clickable(role = Role.Checkbox) { showIdle = !showIdle }
                        .padding(horizontal = 9.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("離席・中断", fontFamily = SansFont, fontSize = 11.sp, color = colors.textSecondary)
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
                                mutedCategories = emptySet()
                                showIdle = true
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

        if (failed) {
            Box(Modifier.fillMaxWidth().padding(12.dp)) {
                CompactPanel {
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            "タイムラインを読み込めませんでした。",
                            fontFamily = SansFont,
                            fontSize = 12.5.sp,
                            color = colors.textSecondary,
                        )
                        CompactAction("再読込", outlined = true, compactTouch = true) { refreshTick++ }
                    }
                }
            }
        }

        // Main Calendar Canvas (Full-bleed vertical day / 7-day week grid with pinch-to-zoom)
        Box(Modifier.weight(1f).fillMaxWidth()) {
            when {
                mode == TimelineMode.DAY && dayVm != null -> {
                    TimelineDayCanvas(
                        data = dayVm!!,
                        mutedCategories = mutedCategories,
                        showIdle = showIdle,
                        trimToActive = trimToActive,
                        isFitMode = dayFitMode,
                        customDpPerHour = dayCustomDp,
                        zoomCommand = zoomCommand,
                        scrollToNowTick = scrollToNowTick,
                        selectedBlockKey = inspectedBlock?.blockKey,
                        selectedSourceKeys = inspectedBlock?.sourceBlocks?.map { it.blockKey },
                        onSelectBlock = { blk -> inspectedBlock = blk },
                        onResolvedSelectionChange = { resolved ->
                            if (inspectedBlock != null && resolved != null) {
                                inspectedBlock = resolved
                            }
                        },
                        onZoomChange = { fit, dp ->
                            dayFitMode = fit
                            dayCustomDp = dp
                        },
                        onEffectiveScaleChange = { effectiveDayDp = it },
                        onResumeCollection = onResumeCollection,
                    )
                }
                mode == TimelineMode.WEEK && weekVm != null -> {
                    TimelineWeekCanvas(
                        data = weekVm!!,
                        mutedCategories = mutedCategories,
                        showIdle = showIdle,
                        trimToActive = trimToActive,
                        isFitMode = weekFitMode,
                        customDpPerHour = weekCustomDp,
                        zoomCommand = zoomCommand,
                        selectedBlockKey = inspectedBlock?.blockKey,
                        selectedSourceKeys = inspectedBlock?.sourceBlocks?.map { it.blockKey },
                        onSelectBlock = { blk -> inspectedBlock = blk },
                        onResolvedSelectionChange = { resolved ->
                            if (inspectedBlock != null && resolved != null) {
                                inspectedBlock = resolved
                            }
                        },
                        onZoomChange = { fit, dp ->
                            weekFitMode = fit
                            weekCustomDp = dp
                        },
                        onEffectiveScaleChange = { effectiveWeekDp = it },
                        onJumpToDay = { logicalDate ->
                            runCatching { LocalDate.parse(logicalDate) }.onSuccess { chooseDate(it) }
                            modeName = TimelineMode.DAY.name
                        },
                    )
                }
                !failed -> {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Text("タイムラインを読み込んでいます…", fontFamily = SansFont, fontSize = 13.sp, color = colors.textMuted)
                    }
                }
            }
        }
    }

    // Block detail bottom sheet
    inspectedBlock?.let { activeDisplay ->
        TimelineBlockSheet(
            display = activeDisplay,
            onDismiss = { inspectedBlock = null },
            onInspectEntity = { entityKey ->
                val blk = activeDisplay.block
                val backLabel = "${if (blk.kind == "activity") blk.categoryName else blk.title} (${blk.startLabel}–${blk.endLabel})"
                inspectedBlock = null
                onInspectEntity(entityKey, backLabel)
            },
        )
    }
}

@Composable
private fun ZoomPillSegment(
    label: String,
    active: Boolean,
    mono: Boolean = false,
    onClick: () -> Unit,
) {
    val colors = LocalPastrackerColors.current
    Box(
        modifier = Modifier
            .clip(ControlShape)
            .background(if (active) colors.stampSoft else androidx.compose.ui.graphics.Color.Transparent)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 7.dp, vertical = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            fontFamily = if (mono) MonoFont else SansFont,
            fontSize = 11.sp,
            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
            color = if (active) colors.stampText else colors.textSecondary,
            maxLines = 1,
        )
    }
}

@Composable
private fun ZoomIconSegment(
    icon: AppIcon,
    description: String,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val colors = LocalPastrackerColors.current
    Box(
        modifier = Modifier
            .clip(ControlShape)
            .clickable(enabled = enabled, role = Role.Button, onClickLabel = description, onClick = onClick)
            .padding(horizontal = 6.dp, vertical = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        OutlineIcon(
            icon = icon,
            tint = if (enabled) colors.textSecondary else colors.textMuted.copy(alpha = 0.4f),
            modifier = Modifier.size(14.dp),
        )
    }
}
