package dev.pastracker.android.ui.timeline

import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.ScrollableDefaults
import androidx.compose.foundation.gestures.scrollable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Placeable
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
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
import kotlinx.coroutines.launch
import java.util.IdentityHashMap
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.roundToInt

private val WEEK_GUTTER_DP = 44.dp
private val WEEK_STAGE_TOP_PAD_DP = 10.dp
private val WEEK_STAGE_BOTTOM_PAD_DP = 20.dp
private val WEEK_MIN_COL_DP = 52.dp
private val WEEK_PINCH_MIN_SPAN_DP = 24.dp

private fun weekLayoutOptionsFor(dpPerHour: Float): LayoutOptions {
    val t = ((dpPerHour - 30f) / 20f).coerceIn(0f, 1f)
    return LayoutOptions(
        minActivityHeightDp = 16f + t * 4f,
        minBreakHeightDp = 9f + t * 2f,
        verticalGapDp = 2f + t * 1f,
        maxLanes = 2,
        preferExactHeightBeforeSplit = true,
    )
}

private data class WeekDayVisibleBlocks(
    val dayIndex: Int,
    val visibleStartMs: Long,
    val visibleEndMs: Long,
    val blocks: List<DisplayTimelineBlock>,
)

private data class WeekFlatBlockItem(
    val dayIndex: Int,
    val display: DisplayTimelineBlock,
)

private data class WeekBlockPlacement(
    val placeable: Placeable,
    val x: Int,
    val y: Int,
)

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
    val layoutDirection = LocalLayoutDirection.current
    val scope = rememberCoroutineScope()
    val horizontalScroll = rememberScrollState()

    val initialDp = if (isFitMode) WEEK_DEFAULT_DP_PER_HOUR else TimelineLayout.clampDpPerHour(customDpPerHour, TimelineMode.WEEK)
    val viewport = rememberTimelineViewportState(initialDpPerHour = initialDp, mode = TimelineMode.WEEK)

    var containerWidthPx by remember { mutableIntStateOf(0) }
    var committedDpPerHour by remember { mutableFloatStateOf(initialDp) }
    var showZoomBadge by remember { mutableStateOf(false) }
    var zoomBadgeTick by remember { mutableIntStateOf(0) }
    var handledCommandId by remember { mutableIntStateOf(0) }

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

    val viewportHeightPx = viewport.viewportHeightPx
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

    val topPadPx = with(density) { WEEK_STAGE_TOP_PAD_DP.toPx() }
    val bottomPadPx = with(density) { WEEK_STAGE_BOTTOM_PAD_DP.toPx() }
    val minPinchSpanPx = with(density) { WEEK_PINCH_MIN_SPAN_DP.toPx() }

    LaunchedEffect(effectiveDpPerHour, visibleHours) {
        if (!viewport.isPinching) {
            if (abs(viewport.dpPerHour - effectiveDpPerHour) > 0.01f) {
                viewport.syncExternalScale(
                    newDpPerHour = effectiveDpPerHour,
                    visibleHours = visibleHours,
                    topPadPx = topPadPx,
                    bottomPadPx = bottomPadPx,
                    density = density.density,
                )
            }
            committedDpPerHour = effectiveDpPerHour
            onEffectiveScaleChange(effectiveDpPerHour)
        }
    }

    val dayHeaderApps = remember(data.days) {
        data.days.map { day -> TimelineLayout.computeDayTopApps(day.blocks, limit = 3) }
    }

    // Freeze block consolidation & card density while pinching so all 7 day columns scale at
    // 60/120fps with zero card recomposition, then refine once fingers lift.
    val weekDayBlocks = remember(data.days, visibleStartRelMs, visibleEndRelMs, showIdle, committedDpPerHour, mutedCategories) {
        data.days.mapIndexed { idx, day ->
            val visStart = day.startAt + visibleStartRelMs
            val visEnd = day.startAt + visibleEndRelMs
            val rawBlocks = day.blocks.filter { showIdle || it.kind == "activity" }
            val consolidated = TimelineLayout.consolidateTimelineBlocks(
                blocks = rawBlocks,
                dpPerHour = committedDpPerHour,
                mode = TimelineMode.WEEK,
                mutedCategories = mutedCategories,
            )
            val visible = consolidated
                .filter { it.endAt > visStart && it.startAt < visEnd }
                .sortedWith(
                    compareBy<DisplayTimelineBlock> { it.startAt }
                        .thenByDescending { it.endAt - it.startAt },
                )
            WeekDayVisibleBlocks(
                dayIndex = idx,
                visibleStartMs = visStart,
                visibleEndMs = visEnd,
                blocks = visible,
            )
        }
    }

    val allDisplayBlocks = remember(weekDayBlocks) {
        weekDayBlocks.flatMap { it.blocks }
    }

    val committedPositionedMap = remember(weekDayBlocks, committedDpPerHour) {
        val opts = weekLayoutOptionsFor(committedDpPerHour)
        val map = IdentityHashMap<DisplayTimelineBlock, PositionedTimelineBlock>(allDisplayBlocks.size)
        for (dayEntry in weekDayBlocks) {
            val positioned = TimelineLayout.layoutTimelineBlocks(
                blocks = dayEntry.blocks,
                visibleStartMs = dayEntry.visibleStartMs,
                visibleEndMs = dayEntry.visibleEndMs,
                dpPerHour = committedDpPerHour,
                options = opts,
            )
            for (pos in positioned) {
                map[pos.display] = pos
            }
        }
        map
    }

    LaunchedEffect(allDisplayBlocks, selectedBlockKey, selectedSourceKeys) {
        if (selectedBlockKey != null) {
            onResolvedSelectionChange(
                TimelineLayout.findMatchingDisplayBlock(allDisplayBlocks, selectedBlockKey, selectedSourceKeys),
            )
        }
    }

    LaunchedEffect(zoomCommand?.id) {
        val cmd = zoomCommand ?: return@LaunchedEffect
        if (cmd.id == handledCommandId) return@LaunchedEffect
        handledCommandId = cmd.id
        viewport.cancelActiveScroll()
        val currentDp = viewport.dpPerHour
        val factor = when (cmd.kind) {
            ZoomCommandKind.IN -> 1.28f
            ZoomCommandKind.OUT -> 1f / 1.28f
            ZoomCommandKind.RESET -> WEEK_DEFAULT_DP_PER_HOUR / currentDp
        }
        val res = TimelineLayout.computeAnchoredPinchZoom(
            currentDpPerHour = currentDp,
            zoomFactor = factor,
            currentScrollPx = viewport.scrollYPx,
            centroidYInViewportPx = viewport.viewportHeightPx / 2f,
            stageTopPadPx = topPadPx,
            density = density.density,
            visibleHours = visibleHours,
            viewportHeightPx = viewport.viewportHeightPx,
            stageBottomPadPx = bottomPadPx,
            mode = TimelineMode.WEEK,
        )
        viewport.setScaleAndScroll(
            newDpPerHour = res.newDpPerHour,
            newScrollYPx = res.newScrollPx,
            visibleHours = visibleHours,
            topPadPx = topPadPx,
            bottomPadPx = bottomPadPx,
            density = density.density,
        )
        committedDpPerHour = res.newDpPerHour
        onZoomChange(false, res.newDpPerHour)
        onEffectiveScaleChange(res.newDpPerHour)
        showZoomBadge = true
        zoomBadgeTick++
    }

    LaunchedEffect(viewport.isPinching, showZoomBadge, zoomBadgeTick) {
        if (!viewport.isPinching && showZoomBadge) {
            delay(950)
            showZoomBadge = false
        }
    }

    LaunchedEffect(data.weekStartDate, trimToActive) {
        viewport.cancelActiveScroll()
        viewport.snapScrollTo(0f, visibleHours, topPadPx, bottomPadPx, density.density)
    }

    LaunchedEffect(isFitMode) {
        if (isFitMode) {
            viewport.cancelActiveScroll()
            viewport.snapScrollTo(0f, visibleHours, topPadPx, bottomPadPx, density.density)
        }
    }

    val latestVisibleHours by rememberUpdatedState(visibleHours)
    val latestOnZoomChange by rememberUpdatedState(onZoomChange)
    val latestOnEffectiveScaleChange by rememberUpdatedState(onEffectiveScaleChange)

    val dayCount = max(1, data.days.size)
    val maxWidthDp = if (containerWidthPx > 0) with(density) { containerWidthPx.toDp() } else 360.dp
    val availableColsWidth = (maxWidthDp - WEEK_GUTTER_DP).coerceAtLeast(WEEK_MIN_COL_DP * dayCount)
    val colWidthDp = maxOf(WEEK_MIN_COL_DP, availableColsWidth / dayCount)
    val colsTotalWidthDp = colWidthDp * dayCount

    val todayIndex = remember(data.days) { data.days.indexOfFirst { it.isToday } }
    val todayDay = data.days.getOrNull(todayIndex)

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvas)
            .onSizeChanged { containerWidthPx = it.width },
    ) {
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
                    .horizontalScroll(horizontalScroll, enabled = !viewport.isPinching),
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
                .onSizeChanged { viewport.updateViewportHeight(it.height.toFloat()) }
                .pinchZoomVertical(
                    onPinchStart = { spanPx, centroidY ->
                        scope.launch { viewport.cancelActiveScroll() }
                        viewport.beginPinch(
                            spanPx = spanPx,
                            centroidYPx = centroidY,
                            minSpanPx = minPinchSpanPx,
                            topPadPx = topPadPx,
                            density = density.density,
                        )
                        showZoomBadge = true
                    },
                    onPinchReanchor = { spanPx, centroidY ->
                        viewport.reanchorPinch(
                            spanPx = spanPx,
                            centroidYPx = centroidY,
                            minSpanPx = minPinchSpanPx,
                            topPadPx = topPadPx,
                            density = density.density,
                        )
                    },
                    onPinchMove = { spanPx, centroidY ->
                        viewport.movePinch(
                            spanPx = spanPx,
                            centroidYPx = centroidY,
                            minSpanPx = minPinchSpanPx,
                            topPadPx = topPadPx,
                            bottomPadPx = bottomPadPx,
                            visibleHours = latestVisibleHours,
                            density = density.density,
                        )
                    },
                    onPinchEnd = {
                        val finalDp = viewport.endPinch()
                        committedDpPerHour = finalDp
                        latestOnZoomChange(false, finalDp)
                        latestOnEffectiveScaleChange(finalDp)
                        zoomBadgeTick++
                    },
                )
                .scrollable(
                    state = viewport.scrollableState,
                    orientation = Orientation.Vertical,
                    enabled = !viewport.isPinching,
                    reverseDirection = ScrollableDefaults.reverseDirection(
                        layoutDirection,
                        Orientation.Vertical,
                        reverseScrolling = false,
                    ),
                    flingBehavior = ScrollableDefaults.flingBehavior(),
                )
                .clipToBounds(),
        ) {
            Row(modifier = Modifier.fillMaxSize()) {
                // Sticky left time gutter (drawn directly in Canvas with zero recomposition!)
                WeekGutterCanvas(
                    dayCutoffHour = data.dayCutoffHour,
                    hourRange = hourRange,
                    viewport = viewport,
                    modifier = Modifier
                        .width(WEEK_GUTTER_DP)
                        .fillMaxHeight()
                        .background(colors.canvas),
                )

                // 7-day columns area (horizontally synced with header)
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .horizontalScroll(horizontalScroll, enabled = !viewport.isPinching),
                ) {
                    Box(
                        modifier = Modifier
                            .width(colsTotalWidthDp)
                            .fillMaxHeight(),
                    ) {
                        // 1. Gridlines + column separators + today column tint
                        WeekGridBackgroundCanvas(
                            dayCount = dayCount,
                            todayIndex = todayIndex,
                            colWidthDp = colWidthDp,
                            hourRange = hourRange,
                            viewport = viewport,
                            modifier = Modifier.fillMaxSize(),
                        )

                        // 2. Viewport-culled synchronous 7-day blocks Layout
                        TimelineWeekBlocksLayer(
                            weekDayBlocks = weekDayBlocks,
                            committedPositionedMap = committedPositionedMap,
                            colWidthDp = colWidthDp,
                            visibleHours = visibleHours,
                            viewport = viewport,
                            selectedBlockKey = selectedBlockKey,
                            mutedCategories = mutedCategories,
                            onSelectBlock = onSelectBlock,
                            modifier = Modifier.fillMaxSize(),
                        )

                        // 3. Today's current-time red line overlay
                        if (todayDay != null && todayIndex >= 0) {
                            val visStart = todayDay.startAt + visibleStartRelMs
                            val visEnd = todayDay.startAt + visibleEndRelMs
                            if (data.asOfMs in visStart..visEnd) {
                                WeekNowLineOverlayCanvas(
                                    todayIndex = todayIndex,
                                    colWidthDp = colWidthDp,
                                    nowMs = data.asOfMs,
                                    visibleStartMs = visStart,
                                    viewport = viewport,
                                    modifier = Modifier.fillMaxSize(),
                                )
                            }
                        }
                    }
                }
            }

            // Floating zoom badge during pinch/zoom (isolated recomposition scope)
            WeekFloatingZoomBadge(
                viewport = viewport,
                isFitMode = isFitMode,
                showZoomBadge = showZoomBadge,
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(top = 8.dp, end = 10.dp),
            )
        }
    }
}

@Composable
private fun WeekGutterCanvas(
    dayCutoffHour: Int,
    hourRange: VisibleHourRange,
    viewport: TimelineViewportState,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPastrackerColors.current
    val textMeasurer = rememberTextMeasurer(cacheSize = 128)
    val hourStyle = remember(colors) {
        TextStyle(fontFamily = MonoFont, fontSize = 9.5.sp, color = colors.textMuted)
    }
    val subHourStyle = remember(colors) {
        TextStyle(fontFamily = MonoFont, fontSize = 8.5.sp, color = colors.textMuted)
    }

    Canvas(modifier = modifier) {
        val liveDp = viewport.dpPerHour
        val scrollY = viewport.scrollYPx
        val pxPerHour = liveDp * density
        val pxPerMin = pxPerHour / 60f
        val topPad = WEEK_STAGE_TOP_PAD_DP.toPx()
        val rightX = size.width - 6.dp.toPx()
        val cullMargin = 20.dp.toPx()

        val labelHalf = liveDp >= 120f
        val showQuarter = liveDp >= 120f
        val labelQuarter = liveDp >= 240f
        val sparseHourLabels = liveDp < 30f

        val firstRelHour = floor(((scrollY - topPad - cullMargin) / pxPerHour).toDouble()).toInt()
        val lastRelHour = ceil(((scrollY + size.height - topPad + cullMargin) / pxPerHour).toDouble()).toInt()
        val startH = max(hourRange.startHourOffset, hourRange.startHourOffset + firstRelHour)
        val endH = minOf(hourRange.endHourOffset, hourRange.startHourOffset + lastRelHour)

        for (h in startH..endH) {
            val relMin = (h - hourRange.startHourOffset) * 60
            val rawHour = dayCutoffHour + h
            val clockHour = rawHour % 24
            val isNextDay = rawHour >= 24
            val y = topPad + relMin * pxPerMin - scrollY

            val shouldLabelHour = !sparseHourLabels ||
                h == hourRange.startHourOffset ||
                h == hourRange.endHourOffset ||
                clockHour % 2 == 0
            if (shouldLabelHour && y >= -cullMargin && y <= size.height + cullMargin) {
                val base = "%02d:00".format(clockHour)
                val text = if (isNextDay) "翌$base" else base
                val measured = textMeasurer.measure(text, hourStyle)
                drawText(
                    measured,
                    topLeft = Offset(rightX - measured.size.width, y - measured.size.height / 2f),
                )
            }

            if (h == hourRange.endHourOffset) continue

            if (showQuarter) {
                for (m in intArrayOf(15, 30, 45)) {
                    val isHalf = m == 30
                    if ((isHalf && labelHalf) || (!isHalf && labelQuarter)) {
                        val my = topPad + (relMin + m) * pxPerMin - scrollY
                        if (my >= -cullMargin && my <= size.height + cullMargin) {
                            val measured = textMeasurer.measure("%02d:%02d".format(clockHour, m), subHourStyle)
                            drawText(
                                measured,
                                topLeft = Offset(rightX - measured.size.width, my - measured.size.height / 2f),
                            )
                        }
                    }
                }
            } else if (labelHalf) {
                val my = topPad + (relMin + 30) * pxPerMin - scrollY
                if (my >= -cullMargin && my <= size.height + cullMargin) {
                    val measured = textMeasurer.measure("%02d:30".format(clockHour), subHourStyle)
                    drawText(
                        measured,
                        topLeft = Offset(rightX - measured.size.width, my - measured.size.height / 2f),
                    )
                }
            }
        }
    }
}

@Composable
private fun WeekGridBackgroundCanvas(
    dayCount: Int,
    todayIndex: Int,
    colWidthDp: Dp,
    hourRange: VisibleHourRange,
    viewport: TimelineViewportState,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPastrackerColors.current
    val halfDash = remember { PathEffect.dashPathEffect(floatArrayOf(5f, 5f), 0f) }
    val todayTint = colors.stamp.copy(alpha = if (colors.isDark) 0.04f else 0.05f)
    val halfLineColor = if (colors.isDark) Color(0x12FFFFFF) else Color(0x140F172A)
    val minorLineColor = if (colors.isDark) Color(0x0AFFFFFF) else Color(0x0C0F172A)

    Canvas(modifier = modifier) {
        val liveDp = viewport.dpPerHour
        val scrollY = viewport.scrollYPx
        val pxPerHour = liveDp * density
        val pxPerMin = pxPerHour / 60f
        val topPad = WEEK_STAGE_TOP_PAD_DP.toPx()
        val colW = colWidthDp.toPx()
        val sepStroke = 0.8.dp.toPx()
        val cullMargin = 16.dp.toPx()

        for (c in 0..dayCount) {
            val x = c * colW
            drawLine(
                color = colors.borderSubtle,
                start = Offset(x, 0f),
                end = Offset(x, size.height),
                strokeWidth = sepStroke,
            )
        }

        if (todayIndex in 0 until dayCount) {
            drawRect(
                color = todayTint,
                topLeft = Offset(todayIndex * colW, 0f),
                size = Size(colW, size.height),
            )
        }

        val showHalf = liveDp >= 44f
        val showQuarter = liveDp >= 120f
        val showFive = liveDp >= 260f

        val firstRelHour = floor(((scrollY - topPad - cullMargin) / pxPerHour).toDouble()).toInt()
        val lastRelHour = ceil(((scrollY + size.height - topPad + cullMargin) / pxPerHour).toDouble()).toInt()
        val startH = max(hourRange.startHourOffset, hourRange.startHourOffset + firstRelHour)
        val endH = minOf(hourRange.endHourOffset, hourRange.startHourOffset + lastRelHour)

        for (h in startH..endH) {
            val relMin = (h - hourRange.startHourOffset) * 60
            val y = topPad + relMin * pxPerMin - scrollY
            if (y >= -cullMargin && y <= size.height + cullMargin) {
                drawLine(
                    color = colors.borderHairline,
                    start = Offset(0f, y),
                    end = Offset(size.width, y),
                    strokeWidth = sepStroke,
                )
            }
            if (h == hourRange.endHourOffset) continue

            if (showFive) {
                var m = 5
                while (m < 60) {
                    val my = topPad + (relMin + m) * pxPerMin - scrollY
                    if (my >= -cullMargin && my <= size.height + cullMargin) {
                        if (m == 30) {
                            drawLine(halfLineColor, Offset(0f, my), Offset(size.width, my), strokeWidth = 1f, pathEffect = halfDash)
                        } else {
                            drawLine(minorLineColor, Offset(0f, my), Offset(size.width, my), strokeWidth = 0.8f)
                        }
                    }
                    m += 5
                }
            } else if (showQuarter) {
                for (m in intArrayOf(15, 30, 45)) {
                    val my = topPad + (relMin + m) * pxPerMin - scrollY
                    if (my < -cullMargin || my > size.height + cullMargin) continue
                    if (m == 30) {
                        drawLine(halfLineColor, Offset(0f, my), Offset(size.width, my), strokeWidth = 1f, pathEffect = halfDash)
                    } else {
                        drawLine(minorLineColor, Offset(0f, my), Offset(size.width, my), strokeWidth = 0.8f)
                    }
                }
            } else if (showHalf) {
                val my = topPad + (relMin + 30) * pxPerMin - scrollY
                if (my >= -cullMargin && my <= size.height + cullMargin) {
                    drawLine(halfLineColor, Offset(0f, my), Offset(size.width, my), strokeWidth = 1f, pathEffect = halfDash)
                }
            }
        }
    }
}

@Composable
private fun TimelineWeekBlocksLayer(
    weekDayBlocks: List<WeekDayVisibleBlocks>,
    committedPositionedMap: IdentityHashMap<DisplayTimelineBlock, PositionedTimelineBlock>,
    colWidthDp: Dp,
    visibleHours: Int,
    viewport: TimelineViewportState,
    selectedBlockKey: String?,
    mutedCategories: Set<String>,
    onSelectBlock: (DisplayTimelineBlock) -> Unit,
    modifier: Modifier = Modifier,
) {
    val flatItems = remember(weekDayBlocks) {
        val list = ArrayList<WeekFlatBlockItem>()
        for (dayEntry in weekDayBlocks) {
            for (d in dayEntry.blocks) {
                list.add(WeekFlatBlockItem(dayEntry.dayIndex, d))
            }
        }
        list
    }

    val indexByDisplay = remember(flatItems) {
        IdentityHashMap<DisplayTimelineBlock, Int>(flatItems.size).apply {
            flatItems.forEachIndexed { idx, item -> put(item.display, idx) }
        }
    }

    Layout(
        modifier = modifier,
        content = {
            for (item in flatItems) {
                val display = item.display
                key(item.dayIndex, display.blockKey, display.startAt, display.endAt) {
                    val blk = display.block
                    val isActivity = blk.kind == "activity"
                    val isSelected = selectedBlockKey == display.blockKey
                    val isMuted = isActivity && mutedCategories.contains(blk.categoryId)
                    val committedPos = committedPositionedMap[display]
                    val cardHeightDp = committedPos?.heightDp ?: 20f
                    val widthFrac = if (committedPos != null) {
                        committedPos.colSpan.toFloat() / committedPos.totalCols.toFloat()
                    } else 1f

                    WeekBlockCell(
                        display = display,
                        isSelected = isSelected,
                        isMuted = isMuted,
                        heightDp = cardHeightDp,
                        widthRatio = widthFrac,
                        modifier = Modifier,
                        onClick = { onSelectBlock(display) },
                    )
                }
            }
        },
    ) { measurables, constraints ->
        val widthPx = constraints.maxWidth.coerceAtLeast(0)
        val heightPx = constraints.maxHeight.coerceAtLeast(0)
        val liveDp = viewport.dpPerHour
        val scrollY = viewport.scrollYPx
        val densityVal = density

        val topPadPx = WEEK_STAGE_TOP_PAD_DP.toPx()
        val bottomPadPx = WEEK_STAGE_BOTTOM_PAD_DP.toPx()
        val colWPx = colWidthDp.toPx()
        val cellPadPx = 2.dp.toPx()
        val minCellWPx = 16.dp.toPx()
        val cullBufferPx = 64.dp.toPx()
        val opts = weekLayoutOptionsFor(liveDp)

        val baseStageHeightDp = max(1, visibleHours) * liveDp
        var maxStageHeightDp = baseStageHeightDp
        val placements = ArrayList<WeekBlockPlacement>(minOf(flatItems.size, 64))

        for (dayEntry in weekDayBlocks) {
            if (dayEntry.blocks.isEmpty()) continue
            val positioned = TimelineLayout.layoutTimelineBlocks(
                blocks = dayEntry.blocks,
                visibleStartMs = dayEntry.visibleStartMs,
                visibleEndMs = dayEntry.visibleEndMs,
                dpPerHour = liveDp,
                options = opts,
            )
            val colLeftPx = colWPx * dayEntry.dayIndex

            for (pos in positioned) {
                val b = pos.topDp + pos.heightDp + 14f
                if (b > maxStageHeightDp) maxStageHeightDp = b

                val yPx = topPadPx + pos.topDp * densityVal - scrollY
                val hPx = (pos.heightDp * densityVal).roundToInt().coerceAtLeast(1)
                if (yPx + hPx < -cullBufferPx || yPx > heightPx + cullBufferPx) continue

                val idx = indexByDisplay[pos.display] ?: continue
                if (idx !in measurables.indices) continue

                val laneFrac = pos.lane.toFloat() / pos.totalCols.toFloat()
                val widthFrac = pos.colSpan.toFloat() / pos.totalCols.toFloat()
                val xPx = colLeftPx + colWPx * laneFrac + cellPadPx
                val wPx = (colWPx * widthFrac - cellPadPx * 2f)
                    .coerceAtLeast(minCellWPx)
                    .roundToInt()
                    .coerceAtLeast(1)

                val placeable = measurables[idx].measure(Constraints.fixed(wPx, hPx))
                placements.add(WeekBlockPlacement(placeable, xPx.roundToInt(), yPx.roundToInt()))
            }
        }

        viewport.syncMeasuredStageHeight(
            stageHeightDp = maxStageHeightDp,
            baseStageHeightDp = baseStageHeightDp,
            topPadPx = topPadPx,
            bottomPadPx = bottomPadPx,
            density = densityVal,
        )

        layout(widthPx, heightPx) {
            for (i in placements.indices) {
                val p = placements[i]
                p.placeable.placeRelative(p.x, p.y)
            }
        }
    }
}

@Composable
private fun WeekNowLineOverlayCanvas(
    todayIndex: Int,
    colWidthDp: Dp,
    nowMs: Long,
    visibleStartMs: Long,
    viewport: TimelineViewportState,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier = modifier) {
        val liveDp = viewport.dpPerHour
        val scrollY = viewport.scrollYPx
        val pxPerMin = (liveDp * density) / 60f
        val topPad = WEEK_STAGE_TOP_PAD_DP.toPx()
        val nowY = topPad + ((nowMs - visibleStartMs) / 60_000.0).toFloat() * pxPerMin - scrollY
        if (nowY < -8.dp.toPx() || nowY > size.height + 8.dp.toPx()) return@Canvas

        val colW = colWidthDp.toPx()
        val leftX = todayIndex * colW
        drawLine(
            color = Color(0xFFEF4444),
            start = Offset(leftX, nowY),
            end = Offset(leftX + colW, nowY),
            strokeWidth = 1.5.dp.toPx(),
        )
    }
}

@Composable
private fun WeekFloatingZoomBadge(
    viewport: TimelineViewportState,
    isFitMode: Boolean,
    showZoomBadge: Boolean,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPastrackerColors.current
    val visible = viewport.isPinching || showZoomBadge
    Box(modifier = modifier) {
        androidx.compose.animation.AnimatedVisibility(
            visible = visible,
            enter = fadeIn(),
            exit = fadeOut(),
        ) {
            val zoomPct = ((viewport.dpPerHour / WEEK_DEFAULT_DP_PER_HOUR) * 100f).roundToInt()
            Text(
                text = if (isFitMode && !viewport.isPinching) "全体表示" else "$zoomPct%",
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
