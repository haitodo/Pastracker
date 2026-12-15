package dev.pastracker.android.ui.timeline

import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.runtime.withFrameNanos
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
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
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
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
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.ui.components.AppEntityBadge
import dev.pastracker.android.ui.components.CompactAction
import dev.pastracker.android.ui.components.PillShape
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.MonoFont
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.formatDurationCompact
import dev.pastracker.android.ui.theme.formatStepDuration
import dev.pastracker.android.ui.theme.mixColor
import dev.pastracker.android.ui.theme.parseHexColor
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.roundToInt

internal enum class ZoomCommandKind { IN, OUT, RESET }

internal data class ZoomCommand(val id: Int, val kind: ZoomCommandKind)

private val DAY_GUTTER_DP = 52.dp
private val DAY_STAGE_TOP_PAD_DP = 14.dp
private val DAY_STAGE_BOTTOM_PAD_DP = 24.dp

@Composable
internal fun TimelineDayCanvas(
    data: TimelineDayViewModel,
    mutedCategories: Set<String>,
    showIdle: Boolean,
    trimToActive: Boolean,
    isFitMode: Boolean,
    customDpPerHour: Float,
    zoomCommand: ZoomCommand?,
    scrollToNowTick: Int,
    selectedBlockKey: String?,
    selectedSourceKeys: List<String>?,
    onSelectBlock: (DisplayTimelineBlock) -> Unit,
    onResolvedSelectionChange: (DisplayTimelineBlock?) -> Unit,
    onZoomChange: (isFit: Boolean, dpPerHour: Float) -> Unit,
    onEffectiveScaleChange: (Float) -> Unit,
    onResumeCollection: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPastrackerColors.current
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val scrollState = rememberScrollState()

    var viewportHeightPx by remember { mutableFloatStateOf(0f) }
    var isPinching by remember { mutableStateOf(false) }
    var pinchActiveDp by remember { mutableFloatStateOf(DAY_DEFAULT_DP_PER_HOUR) }
    var pinchActiveScrollPx by remember { mutableFloatStateOf(0f) }
    var showZoomBadge by remember { mutableStateOf(false) }
    var handledCommandId by remember { mutableStateOf(0) }
    var pendingAnchorScroll by remember { mutableStateOf<Pair<Int, Int>?>(null) }
    var pendingScrollSeq by remember { mutableStateOf(0) }

    val visibleBlocks = remember(data.blocks, showIdle) {
        data.blocks.filter { showIdle || it.kind == "activity" }
    }

    val hourRange = remember(trimToActive, data.startAt, visibleBlocks, data.isToday, data.asOfMs) {
        if (!trimToActive) {
            VisibleHourRange(0, 24)
        } else {
            TimelineLayout.computeActiveHourRange(
                dayStartMs = data.startAt,
                blocksList = listOf(visibleBlocks),
                nowMs = if (data.isToday) data.asOfMs else null,
            )
        }
    }

    val visibleStartMs = data.startAt + hourRange.startHourOffset * 3_600_000L
    val visibleEndMs = data.startAt + hourRange.endHourOffset * 3_600_000L
    val visibleHours = hourRange.visibleHours

    val viewportHeightDp = if (viewportHeightPx > 0f) viewportHeightPx / density.density else 520f
    val fitDpPerHour = remember(viewportHeightDp, visibleHours) {
        TimelineLayout.computeFitDpPerHour(
            viewportHeightDp = viewportHeightDp,
            visibleHours = visibleHours,
            verticalPaddingDp = DAY_STAGE_TOP_PAD_DP.value + DAY_STAGE_BOTTOM_PAD_DP.value + 4f,
            mode = TimelineMode.DAY,
        )
    }

    val effectiveDpPerHour = remember(isFitMode, fitDpPerHour, customDpPerHour) {
        if (isFitMode) fitDpPerHour else TimelineLayout.clampDpPerHour(customDpPerHour, TimelineMode.DAY)
    }
    val dpPerMin = effectiveDpPerHour / 60f
    val baseStageHeightDp = visibleHours * effectiveDpPerHour

    LaunchedEffect(effectiveDpPerHour) {
        onEffectiveScaleChange(effectiveDpPerHour)
    }

    val displayBlocks = remember(visibleBlocks, effectiveDpPerHour, mutedCategories) {
        TimelineLayout.consolidateTimelineBlocks(
            blocks = visibleBlocks,
            dpPerHour = effectiveDpPerHour,
            mode = TimelineMode.DAY,
            mutedCategories = mutedCategories,
        )
    }

    LaunchedEffect(displayBlocks, selectedBlockKey, selectedSourceKeys) {
        if (selectedBlockKey != null) {
            onResolvedSelectionChange(
                TimelineLayout.findMatchingDisplayBlock(displayBlocks, selectedBlockKey, selectedSourceKeys),
            )
        }
    }

    val minActivityHeightDp = when {
        effectiveDpPerHour < 38f -> 22f
        effectiveDpPerHour < 56f -> 26f
        else -> 30f
    }
    val minBreakHeightDp = if (effectiveDpPerHour < 38f) 14f else 18f

    val positioned = remember(displayBlocks, visibleStartMs, visibleEndMs, effectiveDpPerHour, minActivityHeightDp, minBreakHeightDp) {
        TimelineLayout.layoutTimelineBlocks(
            blocks = displayBlocks,
            visibleStartMs = visibleStartMs,
            visibleEndMs = visibleEndMs,
            dpPerHour = effectiveDpPerHour,
            options = LayoutOptions(
                minActivityHeightDp = minActivityHeightDp,
                minBreakHeightDp = minBreakHeightDp,
                verticalGapDp = if (effectiveDpPerHour < 38f) 2f else 4f,
                maxLanes = 3,
            ),
        )
    }

    val stageHeightDp = remember(baseStageHeightDp, positioned) {
        var maxBottom = baseStageHeightDp
        for (p in positioned) {
            if (p.topDp + p.heightDp + 16f > maxBottom) {
                maxBottom = p.topDp + p.heightDp + 16f
            }
        }
        maxBottom
    }

    val gridMarks = remember(data.dayCutoffHour, hourRange, effectiveDpPerHour) {
        TimelineLayout.computeTimeGridMarks(
            dayCutoffHour = data.dayCutoffHour,
            startHourOffset = hourRange.startHourOffset,
            endHourOffset = hourRange.endHourOffset,
            dpPerHour = effectiveDpPerHour,
        )
    }

    val nowOffsetDp = remember(data.isToday, data.asOfMs, visibleStartMs, visibleEndMs, dpPerMin) {
        if (!data.isToday || data.asOfMs < visibleStartMs || data.asOfMs > visibleEndMs) {
            null
        } else {
            ((data.asOfMs - visibleStartMs) / 60_000.0).toFloat() * dpPerMin
        }
    }
    val nowClockLabel = remember(data.asOfMs, data.timeZone) {
        TimelineLayout.formatTimeClock(data.asOfMs, data.timeZone)
    }

    val topPadPx = with(density) { DAY_STAGE_TOP_PAD_DP.toPx() }
    val bottomPadPx = with(density) { DAY_STAGE_BOTTOM_PAD_DP.toPx() }
    val effectivePxPerHour = effectiveDpPerHour * density.density

    // Apply pending anchored scroll immediately after layout commits the new stage height
    LaunchedEffect(pendingAnchorScroll, stageHeightDp) {
        val target = pendingAnchorScroll?.second ?: return@LaunchedEffect
        pendingAnchorScroll = null
        if (target > scrollState.maxValue) {
            withFrameNanos { }
        }
        scrollState.scrollTo(target.coerceIn(0, scrollState.maxValue))
    }

    // Handle toolbar zoom commands (+, -, 100%) anchored around viewport center
    LaunchedEffect(zoomCommand?.id) {
        val cmd = zoomCommand ?: return@LaunchedEffect
        if (cmd.id == handledCommandId) return@LaunchedEffect
        handledCommandId = cmd.id
        val factor = when (cmd.kind) {
            ZoomCommandKind.IN -> 1.28f
            ZoomCommandKind.OUT -> 1f / 1.28f
            ZoomCommandKind.RESET -> DAY_DEFAULT_DP_PER_HOUR / effectiveDpPerHour
        }
        val res = TimelineLayout.computeAnchoredPinchZoom(
            currentDpPerHour = effectiveDpPerHour,
            zoomFactor = factor,
            currentScrollPx = scrollState.value.toFloat(),
            centroidYInViewportPx = viewportHeightPx / 2f,
            stageTopPadPx = topPadPx,
            density = density.density,
            visibleHours = visibleHours,
            viewportHeightPx = viewportHeightPx,
            stageBottomPadPx = bottomPadPx,
            mode = TimelineMode.DAY,
        )
        pendingScrollSeq += 1
        pendingAnchorScroll = pendingScrollSeq to res.newScrollPx.roundToInt()
        onZoomChange(false, res.newDpPerHour)
        showZoomBadge = true
    }

    // Auto-hide zoom percentage badge shortly after pinch/zoom ends
    LaunchedEffect(isPinching, showZoomBadge, effectiveDpPerHour) {
        if (!isPinching && showZoomBadge) {
            delay(950)
            showZoomBadge = false
        }
    }

    // Initial scroll positioning when date or active/24h range changes
    LaunchedEffect(data.logicalDate, trimToActive, viewportHeightPx > 0f) {
        if (viewportHeightPx <= 0f) return@LaunchedEffect
        if (isFitMode) {
            scrollState.scrollTo(0)
            return@LaunchedEffect
        }
        if (data.isToday && nowOffsetDp != null) {
            val nowPx = with(density) { nowOffsetDp.dp.toPx() } + topPadPx
            scrollState.scrollTo((nowPx - viewportHeightPx * 0.52f).roundToInt().coerceAtLeast(0))
        } else {
            val first = positioned.firstOrNull { it.display.kind == "activity" }
            val firstPx = first?.let { with(density) { (it.topDp - 20f).coerceAtLeast(0f).dp.toPx() } } ?: 0f
            scrollState.scrollTo(firstPx.roundToInt().coerceAtLeast(0))
        }
    }

    LaunchedEffect(isFitMode) {
        if (isFitMode) {
            scrollState.scrollTo(0)
        }
    }

    LaunchedEffect(scrollToNowTick) {
        if (scrollToNowTick <= 0 || nowOffsetDp == null || viewportHeightPx <= 0f) return@LaunchedEffect
        val nowPx = with(density) { nowOffsetDp.dp.toPx() } + topPadPx
        scrollState.animateScrollTo((nowPx - viewportHeightPx * 0.5f).roundToInt().coerceIn(0, scrollState.maxValue))
    }

    // Compute current viewport [startMs, endMs] for the minimap lens
    val totalContentHeightPx = topPadPx + with(density) { stageHeightDp.dp.toPx() } + bottomPadPx
    val isFullView = isFitMode || totalContentHeightPx <= viewportHeightPx + 6f
    val viewportStartMs = if (isFullView) {
        visibleStartMs
    } else {
        val relHours = ((scrollState.value - topPadPx).coerceAtLeast(0f)) / max(1f, effectivePxPerHour)
        (visibleStartMs + (relHours * 3_600_000.0).toLong()).coerceIn(visibleStartMs, visibleEndMs)
    }
    val viewportEndMs = if (isFullView) {
        visibleEndMs
    } else {
        val relHours = ((scrollState.value + viewportHeightPx - topPadPx).coerceAtLeast(0f)) / max(1f, effectivePxPerHour)
        (visibleStartMs + (relHours * 3_600_000.0).toLong()).coerceIn(viewportStartMs + 60_000L, visibleEndMs)
    }

    val latestEffectiveDp by rememberUpdatedState(effectiveDpPerHour)
    val latestVisibleHours by rememberUpdatedState(visibleHours)
    val latestViewportH by rememberUpdatedState(viewportHeightPx)
    val latestOnZoomChange by rememberUpdatedState(onZoomChange)

    val showDetailedSteps = effectiveDpPerHour >= 170f
    val zoomPct = ((effectiveDpPerHour / DAY_DEFAULT_DP_PER_HOUR) * 100f).roundToInt()

    Column(modifier = modifier.fillMaxSize().background(colors.canvas)) {
        if (data.isToday && data.isPaused) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.devAndroidSoft)
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    "記録は一時停止中です（この区間は保存されません）",
                    Modifier.weight(1f),
                    fontFamily = SansFont,
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.Medium,
                    color = colors.devAndroidText,
                )
                CompactAction(
                    label = "再開",
                    highlighted = true,
                    compactTouch = true,
                    onClick = onResumeCollection,
                )
            }
        }

        // Interactive overview minimap & viewport scrubber
        TimelineMinimapBar(
            blocks = visibleBlocks,
            mutedCategories = mutedCategories,
            visibleStartMs = visibleStartMs,
            visibleEndMs = visibleEndMs,
            dayCutoffHour = data.dayCutoffHour,
            hourRange = hourRange,
            timeZone = data.timeZone,
            nowMs = if (data.isToday) data.asOfMs else null,
            viewportStartMs = viewportStartMs,
            viewportEndMs = viewportEndMs,
            isFullView = isFullView,
            onPanToMs = { targetStartMs ->
                val targetY = topPadPx + ((targetStartMs - visibleStartMs) / 3_600_000.0).toFloat() * effectivePxPerHour
                scope.launch {
                    scrollState.scrollTo(targetY.roundToInt().coerceIn(0, scrollState.maxValue))
                }
            },
            onToggleFit = {
                if (isFitMode || isFullView) {
                    onZoomChange(false, DAY_DEFAULT_DP_PER_HOUR)
                } else {
                    onZoomChange(true, fitDpPerHour)
                }
                showZoomBadge = true
            },
        )

        // Interactive scrollable & pinch-zoomable vertical calendar stage
        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .onSizeChanged { viewportHeightPx = it.height.toFloat() }
                .pinchZoomVertical(
                    onPinchStart = {
                        isPinching = true
                        pinchActiveDp = latestEffectiveDp
                        pinchActiveScrollPx = scrollState.value.toFloat()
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
                            mode = TimelineMode.DAY,
                        )
                        val maxNewScroll = (topPadPx + latestVisibleHours * res.newDpPerHour * density.density + bottomPadPx - latestViewportH).coerceAtLeast(0f)
                        val pannedScroll = (res.newScrollPx - panY).coerceIn(0f, maxNewScroll)
                        pinchActiveDp = res.newDpPerHour
                        pinchActiveScrollPx = pannedScroll
                        pendingScrollSeq += 1
                        pendingAnchorScroll = pendingScrollSeq to pannedScroll.roundToInt()
                        latestOnZoomChange(false, res.newDpPerHour)
                    },
                    onPinchEnd = {
                        isPinching = false
                    },
                ),
        ) {
            BoxWithConstraints(
                modifier = Modifier
                    .fillMaxSize()
                    .verticalScroll(scrollState),
            ) {
                val totalStageHeightDp = stageHeightDp.dp + DAY_STAGE_TOP_PAD_DP + DAY_STAGE_BOTTOM_PAD_DP
                val blocksLeftDp = DAY_GUTTER_DP + 8.dp
                val blocksWidthDp = (maxWidth - blocksLeftDp - 10.dp).coerceAtLeast(120.dp)

                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(totalStageHeightDp),
                ) {
                    // Gridlines, gutter divider, and future veil drawn in a single lightweight Canvas
                    Canvas(Modifier.fillMaxSize()) {
                        val gutterX = DAY_GUTTER_DP.toPx()
                        val topPad = DAY_STAGE_TOP_PAD_DP.toPx()

                        // Gutter vertical divider
                        drawLine(
                            color = colors.borderSubtle,
                            start = Offset(gutterX, 0f),
                            end = Offset(gutterX, size.height),
                            strokeWidth = 1.dp.toPx(),
                        )

                        // Subtle future veil below now line
                        if (nowOffsetDp != null && nowOffsetDp < baseStageHeightDp) {
                            val ny = topPad + nowOffsetDp.dp.toPx()
                            val vh = (baseStageHeightDp - nowOffsetDp).dp.toPx()
                            val veilColor = if (colors.isDark) Color(0x06FFFFFF) else Color(0x080F172A)
                            drawRect(veilColor, topLeft = Offset(gutterX, ny), size = Size(size.width - gutterX, vh))
                        }

                        val halfDash = PathEffect.dashPathEffect(floatArrayOf(6f, 6f), 0f)
                        val quarterDash = PathEffect.dashPathEffect(floatArrayOf(2f, 6f), 0f)

                        for (mark in gridMarks) {
                            val y = topPad + mark.offsetDp.dp.toPx()
                            when (mark.level) {
                                TimeGridLevel.HOUR -> {
                                    drawLine(
                                        color = colors.borderHairline,
                                        start = Offset(gutterX, y),
                                        end = Offset(size.width, y),
                                        strokeWidth = 1.dp.toPx(),
                                    )
                                }
                                TimeGridLevel.HALF -> {
                                    drawLine(
                                        color = if (colors.isDark) Color(0x14FFFFFF) else Color(0x160F172A),
                                        start = Offset(gutterX, y),
                                        end = Offset(size.width, y),
                                        strokeWidth = 1f,
                                        pathEffect = halfDash,
                                    )
                                }
                                TimeGridLevel.QUARTER -> {
                                    drawLine(
                                        color = if (colors.isDark) Color(0x0FFFFFFF) else Color(0x110F172A),
                                        start = Offset(gutterX, y),
                                        end = Offset(size.width, y),
                                        strokeWidth = 1f,
                                        pathEffect = quarterDash,
                                    )
                                }
                                TimeGridLevel.FIVE -> {
                                    drawLine(
                                        color = if (colors.isDark) Color(0x08FFFFFF) else Color(0x090F172A),
                                        start = Offset(gutterX, y),
                                        end = Offset(size.width, y),
                                        strokeWidth = 1f,
                                    )
                                }
                            }
                        }
                    }

                    // Hour / sub-hour gutter labels
                    for (mark in gridMarks) {
                        val label = mark.label ?: continue
                        val topY = DAY_STAGE_TOP_PAD_DP + mark.offsetDp.dp - 7.dp
                        Row(
                            modifier = Modifier
                                .offset(x = 0.dp, y = topY)
                                .width(DAY_GUTTER_DP - 6.dp),
                            horizontalArrangement = Arrangement.End,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (mark.level == TimeGridLevel.HOUR && mark.isNextDay) {
                                Text(
                                    text = "翌",
                                    fontFamily = SansFont,
                                    fontSize = 8.sp,
                                    color = colors.textMuted.copy(alpha = 0.75f),
                                    modifier = Modifier.padding(end = 1.dp),
                                )
                            }
                            Text(
                                text = label,
                                fontFamily = MonoFont,
                                fontSize = if (mark.level == TimeGridLevel.HOUR) 10.5.sp else 9.sp,
                                color = if (mark.level == TimeGridLevel.HOUR) colors.textMuted else colors.textMuted.copy(alpha = 0.7f),
                                maxLines = 1,
                            )
                        }
                    }

                    // Empty day message
                    if (positioned.isEmpty()) {
                        Box(
                            modifier = Modifier
                                .offset(x = blocksLeftDp, y = 72.dp)
                                .width(blocksWidthDp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = "この日のアクティビティ記録はまだありません。",
                                fontFamily = SansFont,
                                fontSize = 13.sp,
                                color = colors.textMuted,
                            )
                        }
                    }

                    // Positioned calendar blocks (zero-overlap multi-lane layout)
                    for (pos in positioned) {
                        val display = pos.display
                        val blk = display.block
                        val isSelected = selectedBlockKey == display.blockKey
                        val isMuted = blk.kind == "activity" && mutedCategories.contains(blk.categoryId)

                        val laneWidthRatio = pos.colSpan.toFloat() / pos.totalCols.toFloat()
                        val leftGapDp = if (pos.lane > 0) 4.dp else 0.dp
                        val rightGapDp = if (pos.lane + pos.colSpan < pos.totalCols) 4.dp else 0.dp
                        val xDp = blocksLeftDp + blocksWidthDp * (pos.lane.toFloat() / pos.totalCols.toFloat()) + leftGapDp
                        val wDp = (blocksWidthDp * laneWidthRatio - leftGapDp - rightGapDp).coerceAtLeast(36.dp)
                        val yDp = DAY_STAGE_TOP_PAD_DP + pos.topDp.dp
                        val hDp = pos.heightDp.dp

                        if (pos.isShifted && blk.kind == "activity") {
                            val tickY = DAY_STAGE_TOP_PAD_DP + pos.trueTopDp.dp
                            Box(
                                Modifier
                                    .offset(x = xDp - 5.dp, y = tickY)
                                    .size(width = 3.dp, height = 5.dp)
                                    .background(parseHexColor(blk.categoryColor, colors.stamp), RoundedCornerShape(2.dp)),
                            )
                        }

                        if (blk.kind != "activity") {
                            DayBreakBlockCard(
                                display = display,
                                isSelected = isSelected,
                                heightDp = pos.heightDp,
                                isNarrow = laneWidthRatio < 0.45f,
                                modifier = Modifier
                                    .offset(x = xDp, y = yDp)
                                    .size(width = wDp, height = hDp),
                                onClick = { onSelectBlock(display) },
                            )
                        } else {
                            DayActivityBlockCard(
                                display = display,
                                isSelected = isSelected,
                                isMuted = isMuted,
                                heightDp = pos.heightDp,
                                isNarrow = laneWidthRatio < 0.45f,
                                showDetailedSteps = showDetailedSteps,
                                modifier = Modifier
                                    .offset(x = xDp, y = yDp)
                                    .size(width = wDp, height = hDp),
                                onClick = { onSelectBlock(display) },
                            )
                        }
                    }

                    // Live current-time red line & clock pill
                    if (nowOffsetDp != null) {
                        val nowY = DAY_STAGE_TOP_PAD_DP + nowOffsetDp.dp
                        Row(
                            modifier = Modifier
                                .offset(x = 2.dp, y = nowY - 8.dp)
                                .fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Box(
                                modifier = Modifier
                                    .width(DAY_GUTTER_DP - 4.dp)
                                    .padding(end = 3.dp),
                                contentAlignment = Alignment.CenterEnd,
                            ) {
                                Text(
                                    text = nowClockLabel,
                                    fontFamily = MonoFont,
                                    fontSize = 9.5.sp,
                                    fontWeight = FontWeight.Bold,
                                    color = Color.White,
                                    modifier = Modifier
                                        .background(Color(0xFFEF4444), RoundedCornerShape(4.dp))
                                        .padding(horizontal = 4.dp, vertical = 1.dp),
                                )
                            }
                            Box(Modifier.size(7.dp).background(Color(0xFFEF4444), CircleShape))
                            Box(Modifier.weight(1f).height(1.5.dp).background(Color(0xFFEF4444)))
                        }
                    }
                }
            }

            // Floating zoom feedback pill during pinch / toolbar zoom
            Box(
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(top = 10.dp, end = 12.dp),
            ) {
                androidx.compose.animation.AnimatedVisibility(
                    visible = isPinching || showZoomBadge,
                    enter = fadeIn(),
                    exit = fadeOut(),
                ) {
                    Text(
                        text = if (isFitMode) "全体表示" else "$zoomPct%",
                        fontFamily = MonoFont,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.stampText,
                        modifier = Modifier
                            .background(colors.elevated.copy(alpha = 0.94f), PillShape)
                            .border(1.dp, colors.stamp.copy(alpha = 0.6f), PillShape)
                            .padding(horizontal = 10.dp, vertical = 4.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun DayBreakBlockCard(
    display: DisplayTimelineBlock,
    isSelected: Boolean,
    heightDp: Float,
    isNarrow: Boolean,
    modifier: Modifier,
    onClick: () -> Unit,
) {
    val colors = LocalPastrackerColors.current
    val blk = display.block
    val shape = RoundedCornerShape(7.dp)
    val dashColor = if (isSelected) colors.borderStrong else colors.borderSubtle
    val hatchColor = if (colors.isDark) Color(0x0DFFFFFF) else Color(0x0F0F172A)

    Row(
        modifier = modifier
            .clip(shape)
            .background(if (isSelected) colors.elevated else Color.Transparent)
            .drawBehind {
                // Subtle diagonal hatching matching Windows `.tl-cal-break`
                val step = 9.dp.toPx()
                var x = -size.height
                while (x < size.width + size.height) {
                    drawLine(
                        color = hatchColor,
                        start = Offset(x, size.height),
                        end = Offset(x + size.height, 0f),
                        strokeWidth = 2.dp.toPx(),
                    )
                    x += step
                }
                drawRoundRect(
                    color = dashColor,
                    cornerRadius = CornerRadius(7.dp.toPx(), 7.dp.toPx()),
                    style = Stroke(
                        width = 1.dp.toPx(),
                        pathEffect = PathEffect.dashPathEffect(floatArrayOf(8f, 6f), 0f),
                    ),
                )
            }
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = "${if (blk.kind == "idle") "Ⅱ" else "–"} ${blk.title}",
            fontFamily = SansFont,
            fontSize = 10.5.sp,
            fontWeight = FontWeight.Medium,
            color = if (isSelected) colors.textSecondary else colors.textMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (heightDp >= 16f && !isNarrow) {
            Text(
                text = formatDurationCompact(blk.durationSec),
                fontFamily = MonoFont,
                fontSize = 10.sp,
                color = colors.textMuted,
            )
        }
    }
}

@Composable
private fun DayActivityBlockCard(
    display: DisplayTimelineBlock,
    isSelected: Boolean,
    isMuted: Boolean,
    heightDp: Float,
    isNarrow: Boolean,
    showDetailedSteps: Boolean,
    modifier: Modifier,
    onClick: () -> Unit,
) {
    val colors = LocalPastrackerColors.current
    val blk = display.block
    val catColor = parseHexColor(blk.categoryColor, colors.stamp)
    val isMultiLine = heightDp >= 46f
    val isSpacious = heightDp >= 86f && !isNarrow
    val isMixedCategory = display.categoryBreakdown.size > 1
    val shape = RoundedCornerShape(8.dp)

    val bgTint = when {
        isSelected -> if (colors.isDark) 0.16f else 0.19f
        else -> if (colors.isDark) 0.07f else 0.10f
    }
    val borderTint = when {
        isSelected -> 1.0f
        else -> if (colors.isDark) 0.20f else 0.28f
    }
    val cardBg = mixColor(colors.card, catColor, bgTint)
    val cardBorder = if (isSelected) catColor else mixColor(colors.borderSubtle, catColor, borderTint)

    val iconItems = remember(blk.items, isNarrow) {
        blk.items.take(if (isNarrow) 2 else 5)
    }
    val appsSummary = remember(blk.items, blk.primaryEntityName, blk.categoryName, isNarrow) {
        val limit = if (isNarrow) 2 else 3
        val names = blk.items.take(limit).map { it.displayName }.filter { it.isNotBlank() }
        if (names.isEmpty()) {
            blk.primaryEntityName.ifBlank { blk.categoryName }
        } else {
            val extra = blk.items.size - names.size
            if (extra > 0) "${names.joinToString(" · ")} +$extra" else names.joinToString(" · ")
        }
    }

    val steps = blk.steps
    val stepHeaderOverhead = if (isMixedCategory) 76f else 66f
    val stepRowPitch = 18f
    val availableSlots = if (showDetailedSteps && heightDp >= 86f && !isNarrow && steps.size > 1) {
        floor((heightDp - stepHeaderOverhead + 2f) / stepRowPitch).toInt()
    } else 0
    val visibleStepCount = when {
        availableSlots <= 0 -> 0
        steps.size <= availableSlots -> steps.size
        else -> max(1, availableSlots - 1)
    }
    val visibleSteps = if (visibleStepCount > 0) steps.take(visibleStepCount) else emptyList()
    val extraStepsCount = steps.size - visibleSteps.size

    Box(
        modifier = modifier
            .alpha(if (isMuted) 0.18f else 1f)
            .clip(shape)
            .background(cardBg)
            .border(width = if (isSelected) 1.5.dp else 1.dp, color = cardBorder, shape = shape)
            .drawBehind {
                // Proportional multi-color inset left accent stripe (Windows `.tl-cal-event::before`)
                val stripeW = 3.5.dp.toPx()
                val stripeLeft = 4.5.dp.toPx()
                val vPad = minOf(6.dp.toPx(), size.height * 0.14f)
                val stripeH = (size.height - vPad * 2f).coerceAtLeast(4f)
                val segs = display.categoryBreakdown.take(5)
                if (segs.size <= 1) {
                    drawRoundRect(
                        color = catColor,
                        topLeft = Offset(stripeLeft, vPad),
                        size = Size(stripeW, stripeH),
                        cornerRadius = CornerRadius(stripeW / 2f, stripeW / 2f),
                    )
                } else {
                    val total = segs.sumOf { max(1, it.durationSec) }.toFloat()
                    var yCursor = vPad
                    segs.forEachIndexed { index, seg ->
                        val frac = max(0.06f, max(1, seg.durationSec) / total)
                        val segH = if (index == segs.lastIndex) {
                            (vPad + stripeH - yCursor).coerceAtLeast(2f)
                        } else {
                            (stripeH * frac).coerceAtLeast(2f)
                        }
                        drawRoundRect(
                            color = parseHexColor(seg.categoryColor, catColor),
                            topLeft = Offset(stripeLeft, yCursor),
                            size = Size(stripeW, segH),
                            cornerRadius = CornerRadius(stripeW / 2f, stripeW / 2f),
                        )
                        yCursor += segH
                    }
                }
            }
            .clickable(role = Role.Button, onClick = onClick)
            .padding(
                start = 13.dp,
                end = 9.dp,
                top = if (isMultiLine) 6.dp else 0.dp,
                bottom = if (isMultiLine) 5.dp else 0.dp,
            ),
        contentAlignment = if (isMultiLine) Alignment.TopStart else Alignment.CenterStart,
    ) {
        Column(
            modifier = Modifier.fillMaxSize(),
            verticalArrangement = if (isMultiLine) Arrangement.spacedBy(4.dp) else Arrangement.Center,
        ) {
            // Row 1: Category (+ mix count) + Time range / inline summary + consolidated pill + duration
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                if (!isMultiLine && iconItems.isNotEmpty()) {
                    iconItems.take(if (display.isConsolidated && !isNarrow) 2 else 1).forEach { it ->
                        AppEntityBadge(
                            entityKey = it.entityKey,
                            brandColor = parseHexColor(it.brandColor, catColor),
                            displayName = it.displayName,
                            size = 14.dp,
                        )
                    }
                }

                Text(
                    text = buildString {
                        append(blk.categoryName)
                        if (isMixedCategory) append(" +${display.categoryBreakdown.size - 1}")
                    },
                    fontFamily = SansFont,
                    fontSize = if (isMultiLine) 12.sp else 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )

                if (!isMultiLine && !isNarrow) {
                    Text(
                        text = "· $appsSummary",
                        fontFamily = SansFont,
                        fontSize = 10.5.sp,
                        color = colors.textSecondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                } else if (isMultiLine && !isNarrow) {
                    Text(
                        text = "${blk.startLabel}–${blk.endLabel}",
                        fontFamily = MonoFont,
                        fontSize = 10.5.sp,
                        color = colors.textSecondary,
                        maxLines = 1,
                    )
                    if (display.isConsolidated) {
                        Text(
                            text = "${display.sourceBlocks.size}統合",
                            fontFamily = MonoFont,
                            fontSize = 9.sp,
                            color = colors.textSecondary,
                            modifier = Modifier
                                .background(colors.well, PillShape)
                                .border(0.5.dp, colors.borderSubtle, PillShape)
                                .padding(horizontal = 5.dp, vertical = 1.dp),
                        )
                    }
                    Spacer(Modifier.weight(1f))
                } else {
                    Spacer(Modifier.weight(1f))
                }

                if (blk.isCurrent) {
                    Box(Modifier.size(6.dp).background(colors.statusLive, CircleShape))
                }
                Text(
                    text = formatDurationCompact(blk.durationSec),
                    fontFamily = MonoFont,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.textPrimary,
                    maxLines = 1,
                )
            }

            // Row 2: App icon strip + app names
            if (isMultiLine) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    if (iconItems.isNotEmpty()) {
                        Row(horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                            iconItems.forEach { it ->
                                AppEntityBadge(
                                    entityKey = it.entityKey,
                                    brandColor = parseHexColor(it.brandColor, catColor),
                                    displayName = it.displayName,
                                    size = 15.dp,
                                )
                            }
                        }
                    }
                    if (!isNarrow) {
                        Text(
                            text = appsSummary,
                            fontFamily = SansFont,
                            fontSize = 11.sp,
                            color = colors.textSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            // Proportional Category Mix Ribbon for Consolidated Multi-Category Sessions
            if (isMixedCategory && heightDp >= 66f && !isNarrow) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(3.dp)
                        .clip(PillShape),
                    horizontalArrangement = Arrangement.spacedBy(1.5.dp),
                ) {
                    display.categoryBreakdown.take(5).forEach { seg ->
                        Box(
                            Modifier
                                .weight(max(1, seg.durationSec).toFloat())
                                .fillMaxHeight()
                                .background(parseHexColor(seg.categoryColor, catColor), PillShape),
                        )
                    }
                }
            }

            // High-Zoom Inline Chronological Step Breakdown (reveals automatically on pinch-out!)
            if (visibleSteps.isNotEmpty()) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 2.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Box(Modifier.fillMaxWidth().height(0.5.dp).background(colors.borderHairline))
                    visibleSteps.forEach { st ->
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Text(
                                text = st.startLabel,
                                fontFamily = MonoFont,
                                fontSize = 9.5.sp,
                                color = colors.textMuted,
                            )
                            AppEntityBadge(
                                entityKey = st.entityKey,
                                brandColor = parseHexColor(st.brandColor, catColor),
                                displayName = st.displayName,
                                size = 12.dp,
                            )
                            val label = if (!st.detailTitle.isNullOrBlank() && st.detailTitle != st.displayName) {
                                "${st.displayName} · ${st.detailTitle}"
                            } else {
                                st.displayName
                            }
                            Text(
                                text = label,
                                fontFamily = SansFont,
                                fontSize = 10.sp,
                                color = colors.textPrimary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                text = formatStepDuration(st.durationSec),
                                fontFamily = MonoFont,
                                fontSize = 9.5.sp,
                                color = colors.textMuted,
                            )
                        }
                    }
                    if (extraStepsCount > 0) {
                        Text(
                            text = "ほか ${extraStepsCount} 件の切替",
                            fontFamily = SansFont,
                            fontSize = 9.5.sp,
                            color = colors.textMuted,
                            modifier = Modifier.padding(start = 36.dp),
                        )
                    }
                }
            } else if (isSpacious) {
                Spacer(Modifier.weight(1f))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = "${blk.items.size}アプリ・サイト" +
                            if (blk.switchCount > 0) " · 切替 ${blk.switchCount}回" else "",
                        fontFamily = SansFont,
                        fontSize = 10.sp,
                        color = colors.textMuted,
                        modifier = Modifier.weight(1f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    blk.devices.forEach { dev ->
                        val devColor = if (dev == "android") colors.devAndroid else colors.devPc
                        Box(Modifier.size(6.dp).background(devColor, RoundedCornerShape(2.dp)))
                    }
                }
            }
        }
    }
}
