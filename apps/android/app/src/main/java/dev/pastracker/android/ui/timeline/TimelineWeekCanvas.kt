package dev.pastracker.android.ui.timeline

import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.runtime.withFrameNanos
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.ui.components.AppEntityBadge
import dev.pastracker.android.ui.components.PillShape
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.MonoFont
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.formatDurationCompact
import dev.pastracker.android.ui.theme.mixColor
import dev.pastracker.android.ui.theme.parseHexColor
import kotlinx.coroutines.delay
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.roundToInt

private val WEEK_GUTTER_DP = 44.dp
private val WEEK_STAGE_TOP_PAD_DP = 10.dp
private val WEEK_STAGE_BOTTOM_PAD_DP = 20.dp
private val WEEK_MIN_COL_DP = 52.dp

@Composable
internal fun TimelineWeekCanvas(
    data: WeekTimelineViewModel,
    mutedCategories: Set<String>,
    showIdle: Boolean,
    trimToActive: Boolean,
    isFitMode: Boolean,
    customDpPerHour: Float,
    zoomCommand: ZoomCommand?,
    selectedBlockKey: String?,
    selectedSourceKeys: List<String>?,
    onSelectBlock: (DisplayTimelineBlock) -> Unit,
    onResolvedSelectionChange: (DisplayTimelineBlock?) -> Unit,
    onZoomChange: (isFit: Boolean, dpPerHour: Float) -> Unit,
    onEffectiveScaleChange: (Float) -> Unit,
    onJumpToDay: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPastrackerColors.current
    val density = LocalDensity.current
    val verticalScroll = rememberScrollState()
    val horizontalScroll = rememberScrollState()

    var viewportHeightPx by remember { mutableFloatStateOf(0f) }
    var isPinching by remember { mutableStateOf(false) }
    var pinchActiveDp by remember { mutableFloatStateOf(WEEK_DEFAULT_DP_PER_HOUR) }
    var pinchActiveScrollPx by remember { mutableFloatStateOf(0f) }
    var showZoomBadge by remember { mutableStateOf(false) }
    var handledCommandId by remember { mutableStateOf(0) }
    var pendingAnchorScroll by remember { mutableStateOf<Pair<Int, Int>?>(null) }
    var pendingScrollSeq by remember { mutableStateOf(0) }

    val hourRange = remember(trimToActive, data.days, data.asOfMs, showIdle) {
        if (!trimToActive) {
            VisibleHourRange(0, 24)
        } else {
            val normalized = data.days.map { day ->
                day.blocks
                    .filter { showIdle || it.kind == "activity" }
                    .map { b -> b.copy(startAt = b.startAt - day.startAt, endAt = b.endAt - day.startAt) }
            }
            val todayCol = data.days.firstOrNull { it.isToday }
            val relNow = todayCol?.let { data.asOfMs - it.startAt }
            TimelineLayout.computeActiveHourRange(0L, normalized, relNow)
        }
    }

    val visibleHours = hourRange.visibleHours
    val visibleStartRelMs = hourRange.startHourOffset * 3_600_000L
    val visibleEndRelMs = hourRange.endHourOffset * 3_600_000L

    val viewportHeightDp = if (viewportHeightPx > 0f) viewportHeightPx / density.density else 480f
    val fitDpPerHour = remember(viewportHeightDp, visibleHours) {
        TimelineLayout.computeFitDpPerHour(
            viewportHeightDp = viewportHeightDp,
            visibleHours = visibleHours,
            verticalPaddingDp = WEEK_STAGE_TOP_PAD_DP.value + WEEK_STAGE_BOTTOM_PAD_DP.value + 4f,
            mode = TimelineMode.WEEK,
        )
    }

    val effectiveDpPerHour = remember(isFitMode, fitDpPerHour, customDpPerHour) {
        if (isFitMode) fitDpPerHour else TimelineLayout.clampDpPerHour(customDpPerHour, TimelineMode.WEEK)
    }
    val dpPerMin = effectiveDpPerHour / 60f
    val baseStageHeightDp = visibleHours * effectiveDpPerHour

    LaunchedEffect(effectiveDpPerHour) {
        onEffectiveScaleChange(effectiveDpPerHour)
    }

    val dayHeaderApps = remember(data.days) {
        data.days.map { day -> TimelineLayout.computeDayTopApps(day.blocks, limit = 3) }
    }

    val dayColumns = remember(data.days, data.asOfMs, visibleStartRelMs, visibleEndRelMs, showIdle, effectiveDpPerHour, mutedCategories) {
        val minActH = if (effectiveDpPerHour < 38f) 16f else 20f
        val minBrkH = if (effectiveDpPerHour < 38f) 9f else 11f
        data.days.map { day ->
            val visStart = day.startAt + visibleStartRelMs
            val visEnd = day.startAt + visibleEndRelMs
            val rawBlocks = day.blocks.filter { showIdle || it.kind == "activity" }
            val displayBlocks = TimelineLayout.consolidateTimelineBlocks(
                blocks = rawBlocks,
                dpPerHour = effectiveDpPerHour,
                mode = TimelineMode.WEEK,
                mutedCategories = mutedCategories,
            )
            val positioned = TimelineLayout.layoutTimelineBlocks(
                blocks = displayBlocks,
                visibleStartMs = visStart,
                visibleEndMs = visEnd,
                dpPerHour = effectiveDpPerHour,
                options = LayoutOptions(
                    minActivityHeightDp = minActH,
                    minBreakHeightDp = minBrkH,
                    verticalGapDp = if (effectiveDpPerHour < 38f) 2f else 3f,
                    maxLanes = 2,
                    preferExactHeightBeforeSplit = true,
                ),
            )
            val nowTop = if (day.isToday && data.asOfMs in visStart..visEnd) {
                ((data.asOfMs - visStart) / 60_000.0).toFloat() * dpPerMin
            } else null
            Triple(day, displayBlocks, positioned to nowTop)
        }
    }

    val allDisplayBlocks = remember(dayColumns) { dayColumns.flatMap { it.second } }

    LaunchedEffect(allDisplayBlocks, selectedBlockKey, selectedSourceKeys) {
        if (selectedBlockKey != null) {
            onResolvedSelectionChange(
                TimelineLayout.findMatchingDisplayBlock(allDisplayBlocks, selectedBlockKey, selectedSourceKeys),
            )
        }
    }

    val stageHeightDp = remember(baseStageHeightDp, dayColumns) {
        var maxH = baseStageHeightDp
        for (col in dayColumns) {
            for (p in col.third.first) {
                if (p.topDp + p.heightDp + 14f > maxH) maxH = p.topDp + p.heightDp + 14f
            }
        }
        maxH
    }

    val gridMarks = remember(data.dayCutoffHour, hourRange, effectiveDpPerHour) {
        TimelineLayout.computeTimeGridMarks(
            dayCutoffHour = data.dayCutoffHour,
            startHourOffset = hourRange.startHourOffset,
            endHourOffset = hourRange.endHourOffset,
            dpPerHour = effectiveDpPerHour,
        )
    }

    val topPadPx = with(density) { WEEK_STAGE_TOP_PAD_DP.toPx() }
    val bottomPadPx = with(density) { WEEK_STAGE_BOTTOM_PAD_DP.toPx() }

    LaunchedEffect(pendingAnchorScroll, stageHeightDp) {
        val target = pendingAnchorScroll?.second ?: return@LaunchedEffect
        pendingAnchorScroll = null
        if (target > verticalScroll.maxValue) {
            withFrameNanos { }
        }
        verticalScroll.scrollTo(target.coerceIn(0, verticalScroll.maxValue))
    }

    LaunchedEffect(zoomCommand?.id) {
        val cmd = zoomCommand ?: return@LaunchedEffect
        if (cmd.id == handledCommandId) return@LaunchedEffect
        handledCommandId = cmd.id
        val factor = when (cmd.kind) {
            ZoomCommandKind.IN -> 1.28f
            ZoomCommandKind.OUT -> 1f / 1.28f
            ZoomCommandKind.RESET -> WEEK_DEFAULT_DP_PER_HOUR / effectiveDpPerHour
        }
        val res = TimelineLayout.computeAnchoredPinchZoom(
            currentDpPerHour = effectiveDpPerHour,
            zoomFactor = factor,
            currentScrollPx = verticalScroll.value.toFloat(),
            centroidYInViewportPx = viewportHeightPx / 2f,
            stageTopPadPx = topPadPx,
            density = density.density,
            visibleHours = visibleHours,
            viewportHeightPx = viewportHeightPx,
            stageBottomPadPx = bottomPadPx,
            mode = TimelineMode.WEEK,
        )
        pendingScrollSeq += 1
        pendingAnchorScroll = pendingScrollSeq to res.newScrollPx.roundToInt()
        onZoomChange(false, res.newDpPerHour)
        showZoomBadge = true
    }

    LaunchedEffect(isPinching, showZoomBadge, effectiveDpPerHour) {
        if (!isPinching && showZoomBadge) {
            delay(950)
            showZoomBadge = false
        }
    }

    LaunchedEffect(data.weekStartDate, trimToActive, isFitMode) {
        verticalScroll.scrollTo(0)
    }

    val latestEffectiveDp by rememberUpdatedState(effectiveDpPerHour)
    val latestVisibleHours by rememberUpdatedState(visibleHours)
    val latestViewportH by rememberUpdatedState(viewportHeightPx)
    val latestOnZoomChange by rememberUpdatedState(onZoomChange)

    val zoomPct = ((effectiveDpPerHour / WEEK_DEFAULT_DP_PER_HOUR) * 100f).roundToInt()

    BoxWithConstraints(modifier = modifier.fillMaxSize().background(colors.canvas)) {
        val dayCount = max(1, data.days.size)
        val availableColsWidth = (maxWidth - WEEK_GUTTER_DP).coerceAtLeast(WEEK_MIN_COL_DP * dayCount)
        val colWidthDp = maxOf(WEEK_MIN_COL_DP, availableColsWidth / dayCount)
        val colsTotalWidthDp = colWidthDp * dayCount

        Column(Modifier.fillMaxSize()) {
            // Fixed weekday header row synced horizontally with the 7-day grid
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.navigation),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(Modifier.width(WEEK_GUTTER_DP))
                Row(
                    modifier = Modifier
                        .weight(1f)
                        .horizontalScroll(horizontalScroll),
                ) {
                    data.days.forEachIndexed { idx, day ->
                        val topApps = dayHeaderApps.getOrNull(idx).orEmpty()
                        Column(
                            modifier = Modifier
                                .width(colWidthDp)
                                .background(if (day.isToday) colors.stampSoft.copy(alpha = 0.35f) else Color.Transparent)
                                .clickable(role = Role.Button) { onJumpToDay(day.logicalDate) }
                                .padding(vertical = 5.dp, horizontal = 2.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = day.dayShort,
                                    fontFamily = SansFont,
                                    fontSize = 10.sp,
                                    color = if (day.isToday) colors.stampText else colors.textSecondary,
                                )
                                Box(
                                    modifier = Modifier
                                        .size(18.dp)
                                        .background(if (day.isToday) colors.stamp else Color.Transparent, CircleShape),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        text = "${day.dayNumber}",
                                        fontFamily = MonoFont,
                                        fontSize = 10.5.sp,
                                        fontWeight = if (day.isToday) FontWeight.Bold else FontWeight.Medium,
                                        color = if (day.isToday) Color.White else colors.textPrimary,
                                    )
                                }
                            }
                            Text(
                                text = if (day.activeSec > 0) formatDurationCompact(day.activeSec) else "—",
                                fontFamily = MonoFont,
                                fontSize = 9.sp,
                                color = if (day.activeSec > 0) colors.textSecondary else colors.textMuted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(2.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier.height(13.dp),
                            ) {
                                if (topApps.isEmpty()) {
                                    Text("·", fontSize = 9.sp, color = colors.textMuted)
                                } else {
                                    topApps.take(3).forEach { app ->
                                        AppEntityBadge(
                                            entityKey = app.entityKey,
                                            brandColor = parseHexColor(app.brandColor, colors.stamp),
                                            displayName = app.displayName,
                                            size = 12.dp,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
            HorizontalDivider(color = colors.borderSubtle)

            // Pinch-zoomable & vertically scrollable 7-column grid
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .onSizeChanged { viewportHeightPx = it.height.toFloat() }
                    .pinchZoomVertical(
                        onPinchStart = {
                            isPinching = true
                            pinchActiveDp = latestEffectiveDp
                            pinchActiveScrollPx = verticalScroll.value.toFloat()
                            showZoomBadge = true
                        },
                        onPinchDelta = { zoomFactor, centroidY, panY ->
                            val res = TimelineLayout.computeAnchoredPinchZoom(
                                currentDpPerHour = pinchActiveDp,
                                zoomFactor = zoomFactor,
                                currentScrollPx = pinchActiveScrollPx,
                                centroidYInViewportPx = centroidY,
                                stageTopPadPx = topPadPx,
                                density = density.density,
                                visibleHours = latestVisibleHours,
                                viewportHeightPx = latestViewportH,
                                stageBottomPadPx = bottomPadPx,
                                mode = TimelineMode.WEEK,
                            )
                            val maxNewScroll = (topPadPx + latestVisibleHours * res.newDpPerHour * density.density + bottomPadPx - latestViewportH).coerceAtLeast(0f)
                            val pannedScroll = (res.newScrollPx - panY).coerceIn(0f, maxNewScroll)
                            pinchActiveDp = res.newDpPerHour
                            pinchActiveScrollPx = pannedScroll
                            pendingScrollSeq += 1
                            pendingAnchorScroll = pendingScrollSeq to pannedScroll.roundToInt()
                            latestOnZoomChange(false, res.newDpPerHour)
                        },
                        onPinchEnd = { isPinching = false },
                    ),
            ) {
                val totalHeightDp = stageHeightDp.dp + WEEK_STAGE_TOP_PAD_DP + WEEK_STAGE_BOTTOM_PAD_DP

                Row(
                    modifier = Modifier
                        .fillMaxSize()
                        .verticalScroll(verticalScroll),
                ) {
                    // Sticky left time gutter
                    Box(
                        modifier = Modifier
                            .width(WEEK_GUTTER_DP)
                            .height(totalHeightDp)
                            .background(colors.canvas),
                    ) {
                        for (mark in gridMarks) {
                            val label = mark.label ?: continue
                            val topY = WEEK_STAGE_TOP_PAD_DP + mark.offsetDp.dp - 6.dp
                            Text(
                                text = if (mark.level == TimeGridLevel.HOUR && mark.isNextDay) "翌$label" else label,
                                fontFamily = MonoFont,
                                fontSize = if (mark.level == TimeGridLevel.HOUR) 9.5.sp else 8.5.sp,
                                color = colors.textMuted,
                                maxLines = 1,
                                modifier = Modifier
                                    .offset(x = 0.dp, y = topY)
                                    .width(WEEK_GUTTER_DP - 4.dp)
                                    .padding(end = 2.dp),
                                textAlign = androidx.compose.ui.text.style.TextAlign.End,
                            )
                        }
                    }

                    // 7-day columns area (horizontally synced with header)
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .horizontalScroll(horizontalScroll),
                    ) {
                        Box(
                            modifier = Modifier
                                .width(colsTotalWidthDp)
                                .height(totalHeightDp),
                        ) {
                            // Gridlines + column vertical separators
                            Canvas(Modifier.fillMaxSize()) {
                                val topPad = WEEK_STAGE_TOP_PAD_DP.toPx()
                                val colW = colWidthDp.toPx()
                                val halfDash = PathEffect.dashPathEffect(floatArrayOf(5f, 5f), 0f)

                                for (c in 0..dayCount) {
                                    val x = c * colW
                                    drawLine(
                                        color = colors.borderSubtle,
                                        start = Offset(x, 0f),
                                        end = Offset(x, size.height),
                                        strokeWidth = 0.8.dp.toPx(),
                                    )
                                }

                                // Today subtle column tint
                                data.days.forEachIndexed { idx, day ->
                                    if (day.isToday) {
                                        drawRect(
                                            color = colors.stamp.copy(alpha = if (colors.isDark) 0.04f else 0.05f),
                                            topLeft = Offset(idx * colW, 0f),
                                            size = Size(colW, size.height),
                                        )
                                    }
                                }

                                for (mark in gridMarks) {
                                    val y = topPad + mark.offsetDp.dp.toPx()
                                    when (mark.level) {
                                        TimeGridLevel.HOUR -> drawLine(
                                            color = colors.borderHairline,
                                            start = Offset(0f, y),
                                            end = Offset(size.width, y),
                                            strokeWidth = 0.8.dp.toPx(),
                                        )
                                        TimeGridLevel.HALF -> drawLine(
                                            color = if (colors.isDark) Color(0x12FFFFFF) else Color(0x140F172A),
                                            start = Offset(0f, y),
                                            end = Offset(size.width, y),
                                            strokeWidth = 1f,
                                            pathEffect = halfDash,
                                        )
                                        else -> drawLine(
                                            color = if (colors.isDark) Color(0x0AFFFFFF) else Color(0x0C0F172A),
                                            start = Offset(0f, y),
                                            end = Offset(size.width, y),
                                            strokeWidth = 0.8f,
                                        )
                                    }
                                }
                            }

                            // Blocks per day column
                            dayColumns.forEachIndexed { dayIdx, (_, _, posAndNow) ->
                                val (positioned, nowTop) = posAndNow
                                val colLeftDp = colWidthDp * dayIdx

                                for (pos in positioned) {
                                    val display = pos.display
                                    val blk = display.block
                                    val isActivity = blk.kind == "activity"
                                    val isSelected = selectedBlockKey == display.blockKey
                                    val isMuted = isActivity && mutedCategories.contains(blk.categoryId)

                                    val laneFrac = pos.lane.toFloat() / pos.totalCols.toFloat()
                                    val widthFrac = pos.colSpan.toFloat() / pos.totalCols.toFloat()
                                    val innerLeft = colLeftDp + colWidthDp * laneFrac + 2.dp
                                    val innerWidth = (colWidthDp * widthFrac - 4.dp).coerceAtLeast(16.dp)
                                    val topY = WEEK_STAGE_TOP_PAD_DP + pos.topDp.dp
                                    val hDp = pos.heightDp.dp

                                    WeekBlockCell(
                                        display = display,
                                        isSelected = isSelected,
                                        isMuted = isMuted,
                                        heightDp = pos.heightDp,
                                        widthRatio = widthFrac,
                                        modifier = Modifier
                                            .offset(x = innerLeft, y = topY)
                                            .size(width = innerWidth, height = hDp),
                                        onClick = { onSelectBlock(display) },
                                    )
                                }

                                if (nowTop != null) {
                                    Box(
                                        modifier = Modifier
                                            .offset(x = colLeftDp, y = WEEK_STAGE_TOP_PAD_DP + nowTop.dp)
                                            .size(width = colWidthDp, height = 1.5.dp)
                                            .background(Color(0xFFEF4444)),
                                    )
                                }
                            }
                        }
                    }
                }

                // Floating zoom badge during pinch/zoom
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(top = 8.dp, end = 10.dp),
                ) {
                    androidx.compose.animation.AnimatedVisibility(
                        visible = isPinching || showZoomBadge,
                        enter = fadeIn(),
                        exit = fadeOut(),
                    ) {
                        Text(
                            text = if (isFitMode) "全体表示" else "$zoomPct%",
                            fontFamily = MonoFont,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.stampText,
                            modifier = Modifier
                                .background(colors.elevated.copy(alpha = 0.94f), PillShape)
                                .border(1.dp, colors.stamp.copy(alpha = 0.6f), PillShape)
                                .padding(horizontal = 9.dp, vertical = 3.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun WeekBlockCell(
    display: DisplayTimelineBlock,
    isSelected: Boolean,
    isMuted: Boolean,
    heightDp: Float,
    widthRatio: Float,
    modifier: Modifier,
    onClick: () -> Unit,
) {
    val colors = LocalPastrackerColors.current
    val blk = display.block
    val isActivity = blk.kind == "activity"
    val catColor = if (isActivity) parseHexColor(blk.categoryColor, colors.stamp) else colors.textMuted
    val shape = RoundedCornerShape(5.dp)

    if (!isActivity) {
        Box(
            modifier = modifier
                .clip(shape)
                .background(if (isSelected) colors.elevated else colors.well.copy(alpha = 0.55f))
                .border(0.6.dp, if (isSelected) colors.borderStrong else colors.borderSubtle, shape)
                .clickable(role = Role.Button, onClick = onClick)
                .padding(horizontal = 3.dp),
            contentAlignment = Alignment.CenterStart,
        ) {
            if (heightDp >= 14f) {
                Text(
                    text = if (blk.kind == "idle") "離席" else "中断",
                    fontFamily = SansFont,
                    fontSize = 8.5.sp,
                    color = colors.textMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        return
    }

    val bg = mixColor(colors.card, catColor, if (isSelected) 0.22f else if (colors.isDark) 0.11f else 0.13f)
    val border = if (isSelected) catColor else mixColor(colors.borderSubtle, catColor, 0.32f)
    val primaryItem = blk.items.firstOrNull()
    val secondaryItems = if (blk.items.size > 1) blk.items.drop(1) else emptyList()
    val headline = primaryItem?.displayName?.ifBlank { blk.categoryName } ?: blk.primaryEntityName.ifBlank { blk.categoryName }
    val showSecondRow = heightDp >= 32f && widthRatio >= 0.65f
    val showExpandedApps = heightDp >= 64f && widthRatio >= 0.7f && secondaryItems.isNotEmpty()
    val maxExtraRows = if (showExpandedApps) max(1, floor((heightDp - 44f) / 14f).toInt()) else 0

    Column(
        modifier = modifier
            .alpha(if (isMuted) 0.18f else 1f)
            .clip(shape)
            .background(bg)
            .border(if (isSelected) 1.5.dp else 0.8.dp, border, shape)
            .drawBehind {
                val stripeW = 2.5.dp.toPx()
                val stripeLeft = 2.5.dp.toPx()
                val vPad = minOf(3.dp.toPx(), size.height * 0.12f)
                val stripeH = (size.height - vPad * 2f).coerceAtLeast(3f)
                val segs = display.categoryBreakdown.take(4)
                if (segs.size <= 1) {
                    drawRoundRect(
                        color = catColor,
                        topLeft = Offset(stripeLeft, vPad),
                        size = Size(stripeW, stripeH),
                        cornerRadius = CornerRadius(stripeW / 2f, stripeW / 2f),
                    )
                } else {
                    val total = segs.sumOf { max(1, it.durationSec) }.toFloat()
                    var yCur = vPad
                    segs.forEachIndexed { idx, seg ->
                        val frac = max(0.08f, max(1, seg.durationSec) / total)
                        val segH = if (idx == segs.lastIndex) (vPad + stripeH - yCur).coerceAtLeast(2f) else (stripeH * frac).coerceAtLeast(2f)
                        drawRoundRect(
                            color = parseHexColor(seg.categoryColor, catColor),
                            topLeft = Offset(stripeLeft, yCur),
                            size = Size(stripeW, segH),
                            cornerRadius = CornerRadius(stripeW / 2f, stripeW / 2f),
                        )
                        yCur += segH
                    }
                }
            }
            .clickable(role = Role.Button, onClick = onClick)
            .padding(start = 7.dp, end = 3.dp, top = 2.dp, bottom = 2.dp),
        verticalArrangement = Arrangement.spacedBy(1.5.dp),
    ) {
        if (heightDp >= 14f) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                if (primaryItem != null && widthRatio >= 0.7f && heightDp >= 18f) {
                    AppEntityBadge(
                        entityKey = primaryItem.entityKey,
                        brandColor = parseHexColor(primaryItem.brandColor, catColor),
                        displayName = primaryItem.displayName,
                        size = 11.dp,
                    )
                }
                Text(
                    text = headline,
                    fontFamily = SansFont,
                    fontSize = 9.sp,
                    lineHeight = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
            }
        }
        if (showSecondRow) {
            Text(
                text = formatDurationCompact(blk.durationSec),
                fontFamily = MonoFont,
                fontSize = 8.5.sp,
                lineHeight = 10.sp,
                color = colors.textSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (showExpandedApps) {
            secondaryItems.take(maxExtraRows).forEach { it ->
                Text(
                    text = it.displayName,
                    fontFamily = SansFont,
                    fontSize = 8.sp,
                    lineHeight = 10.sp,
                    color = colors.textMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}
