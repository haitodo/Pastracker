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
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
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
import androidx.compose.ui.graphics.drawscope.Stroke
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
import java.util.IdentityHashMap
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.roundToInt

internal enum class ZoomCommandKind { IN, OUT, RESET }

internal data class ZoomCommand(val id: Int, val kind: ZoomCommandKind)

private val DAY_GUTTER_DP = 52.dp
private val DAY_STAGE_TOP_PAD_DP = 14.dp
private val DAY_STAGE_BOTTOM_PAD_DP = 24.dp
private val DAY_PINCH_MIN_SPAN_DP = 24.dp

private fun dayLayoutOptionsFor(dpPerHour: Float): LayoutOptions {
    val t = ((dpPerHour - 32f) / 28f).coerceIn(0f, 1f)
    return LayoutOptions(
        minActivityHeightDp = 22f + t * 8f,
        minBreakHeightDp = 14f + t * 4f,
        verticalGapDp = 2f + t * 2f,
        maxLanes = 3,
    )
}

private data class DayBlockPlacement(
    val placeable: Placeable,
    val x: Int,
    val y: Int,
)

private data class DayShiftedTick(
    val xPx: Float,
    val yPx: Float,
    val colorHex: String,
)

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
    val layoutDirection = LocalLayoutDirection.current
    val scope = rememberCoroutineScope()

    val initialDp = if (isFitMode) DAY_DEFAULT_DP_PER_HOUR else TimelineLayout.clampDpPerHour(customDpPerHour, TimelineMode.DAY)
    val viewport = rememberTimelineViewportState(initialDpPerHour = initialDp, mode = TimelineMode.DAY)

    var committedDpPerHour by remember { mutableFloatStateOf(initialDp) }
    var showZoomBadge by remember { mutableStateOf(false) }
    var zoomBadgeTick by remember { mutableIntStateOf(0) }
    var handledCommandId by remember { mutableIntStateOf(0) }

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

    val viewportHeightPx = viewport.viewportHeightPx
    val hasViewportHeight by remember(viewport) { derivedStateOf { viewport.viewportHeightPx > 0f } }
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

    val topPadPx = with(density) { DAY_STAGE_TOP_PAD_DP.toPx() }
    val bottomPadPx = with(density) { DAY_STAGE_BOTTOM_PAD_DP.toPx() }
    val minPinchSpanPx = with(density) { DAY_PINCH_MIN_SPAN_DP.toPx() }

    // Synchronize external scale changes (fit toggle, initial fit measurement, parent reset)
    // without interfering with active pinch gestures.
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

    // Freeze block consolidation & card presentation density while pinching so active two-finger
    // scaling runs at 60/120fps with zero block-card recomposition, then settles cleanly on release.
    val displayBlocks = remember(visibleBlocks, committedDpPerHour, mutedCategories) {
        TimelineLayout.consolidateTimelineBlocks(
            blocks = visibleBlocks,
            dpPerHour = committedDpPerHour,
            mode = TimelineMode.DAY,
            mutedCategories = mutedCategories,
        )
    }

    val visibleDisplayBlocks = remember(displayBlocks, visibleStartMs, visibleEndMs) {
        displayBlocks
            .filter { it.endAt > visibleStartMs && it.startAt < visibleEndMs }
            .sortedWith(
                compareBy<DisplayTimelineBlock> { it.startAt }
                    .thenByDescending { it.endAt - it.startAt },
            )
    }

    val committedPositioned = remember(visibleDisplayBlocks, visibleStartMs, visibleEndMs, committedDpPerHour) {
        TimelineLayout.layoutTimelineBlocks(
            blocks = visibleDisplayBlocks,
            visibleStartMs = visibleStartMs,
            visibleEndMs = visibleEndMs,
            dpPerHour = committedDpPerHour,
            options = dayLayoutOptionsFor(committedDpPerHour),
        )
    }

    val committedPositionedMap = remember(committedPositioned) {
        IdentityHashMap<DisplayTimelineBlock, PositionedTimelineBlock>(committedPositioned.size).apply {
            for (pos in committedPositioned) {
                put(pos.display, pos)
            }
        }
    }

    LaunchedEffect(displayBlocks, selectedBlockKey, selectedSourceKeys) {
        if (selectedBlockKey != null) {
            onResolvedSelectionChange(
                TimelineLayout.findMatchingDisplayBlock(displayBlocks, selectedBlockKey, selectedSourceKeys),
            )
        }
    }

    val nowClockLabel = remember(data.asOfMs, data.timeZone) {
        TimelineLayout.formatTimeClock(data.asOfMs, data.timeZone)
    }

    // Handle toolbar zoom commands (+, -, 100%) synchronously anchored around viewport center
    LaunchedEffect(zoomCommand?.id) {
        val cmd = zoomCommand ?: return@LaunchedEffect
        if (cmd.id == handledCommandId) return@LaunchedEffect
        handledCommandId = cmd.id
        viewport.cancelActiveScroll()
        val currentDp = viewport.dpPerHour
        val factor = when (cmd.kind) {
            ZoomCommandKind.IN -> 1.28f
            ZoomCommandKind.OUT -> 1f / 1.28f
            ZoomCommandKind.RESET -> DAY_DEFAULT_DP_PER_HOUR / currentDp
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
            mode = TimelineMode.DAY,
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

    // Auto-hide zoom percentage badge shortly after pinch/zoom ends
    LaunchedEffect(viewport.isPinching, showZoomBadge, zoomBadgeTick) {
        if (!viewport.isPinching && showZoomBadge) {
            delay(950)
            showZoomBadge = false
        }
    }

    // Initial scroll positioning when date or active/24h range changes
    LaunchedEffect(data.logicalDate, trimToActive, hasViewportHeight) {
        if (!hasViewportHeight) return@LaunchedEffect
        viewport.cancelActiveScroll()
        if (isFitMode) {
            viewport.snapScrollTo(0f, visibleHours, topPadPx, bottomPadPx, density.density)
            return@LaunchedEffect
        }
        val currentPxPerHour = viewport.dpPerHour * density.density
        if (data.isToday && data.asOfMs in visibleStartMs..visibleEndMs) {
            val nowRelHours = ((data.asOfMs - visibleStartMs) / 3_600_000.0).toFloat()
            val nowPx = topPadPx + nowRelHours * currentPxPerHour
            viewport.snapScrollTo(
                targetPx = (nowPx - viewport.viewportHeightPx * 0.52f).coerceAtLeast(0f),
                visibleHours = visibleHours,
                topPadPx = topPadPx,
                bottomPadPx = bottomPadPx,
                density = density.density,
            )
        } else {
            val first = committedPositioned.firstOrNull { it.display.kind == "activity" }
            val firstPx = first?.let { (it.topDp - 20f).coerceAtLeast(0f) * density.density } ?: 0f
            viewport.snapScrollTo(
                targetPx = firstPx.coerceAtLeast(0f),
                visibleHours = visibleHours,
                topPadPx = topPadPx,
                bottomPadPx = bottomPadPx,
                density = density.density,
            )
        }
    }

    LaunchedEffect(isFitMode) {
        if (isFitMode) {
            viewport.cancelActiveScroll()
            viewport.snapScrollTo(0f, visibleHours, topPadPx, bottomPadPx, density.density)
        }
    }

    LaunchedEffect(scrollToNowTick) {
        if (scrollToNowTick <= 0 || !data.isToday || !hasViewportHeight) return@LaunchedEffect
        if (data.asOfMs !in visibleStartMs..visibleEndMs) return@LaunchedEffect
        val nowRelHours = ((data.asOfMs - visibleStartMs) / 3_600_000.0).toFloat()
        val nowPx = topPadPx + nowRelHours * viewport.dpPerHour * density.density
        viewport.animateScrollTo((nowPx - viewport.viewportHeightPx * 0.5f).coerceAtLeast(0f))
    }

    val latestVisibleHours by rememberUpdatedState(visibleHours)
    val latestOnZoomChange by rememberUpdatedState(onZoomChange)
    val latestOnEffectiveScaleChange by rememberUpdatedState(onEffectiveScaleChange)

    val showDetailedSteps = committedDpPerHour >= 170f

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

        // Interactive overview minimap & viewport scrubber (reads viewport inside draw phase)
        TimelineMinimapBar(
            blocks = visibleBlocks,
            mutedCategories = mutedCategories,
            visibleStartMs = visibleStartMs,
            visibleEndMs = visibleEndMs,
            dayCutoffHour = data.dayCutoffHour,
            hourRange = hourRange,
            timeZone = data.timeZone,
            nowMs = if (data.isToday) data.asOfMs else null,
            viewport = viewport,
            isFitMode = isFitMode,
            stageTopPadPx = topPadPx,
            stageBottomPadPx = bottomPadPx,
            onPanToMs = { targetStartMs ->
                val targetY = topPadPx +
                    ((targetStartMs - visibleStartMs) / 3_600_000.0).toFloat() * viewport.dpPerHour * density.density
                scope.launch { viewport.cancelActiveScroll() }
                viewport.snapScrollTo(targetY, latestVisibleHours, topPadPx, bottomPadPx, density.density)
            },
            onToggleFit = {
                val liveStageHeightPx = topPadPx +
                    (visibleHours * viewport.dpPerHour + viewport.measuredOverflowBottomDp) * density.density +
                    bottomPadPx
                val currentlyFull = isFitMode || liveStageHeightPx <= viewport.viewportHeightPx + 6f
                if (currentlyFull) {
                    onZoomChange(false, DAY_DEFAULT_DP_PER_HOUR)
                } else {
                    onZoomChange(true, fitDpPerHour)
                }
                showZoomBadge = true
                zoomBadgeTick++
            },
        )

        // Interactive scrollable & pinch-zoomable vertical calendar stage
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
            // 1. Viewport-sized background grid, future veil, and gutter time labels (zero recomposition!)
            DayGridBackgroundCanvas(
                dayCutoffHour = data.dayCutoffHour,
                hourRange = hourRange,
                visibleStartMs = visibleStartMs,
                visibleEndMs = visibleEndMs,
                nowMs = if (data.isToday) data.asOfMs else null,
                viewport = viewport,
                modifier = Modifier.fillMaxSize(),
            )

            // 2. Empty day message
            if (visibleDisplayBlocks.isEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = DAY_GUTTER_DP + 8.dp, end = 10.dp, top = 72.dp),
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

            // 3. Viewport-culled synchronous blocks Layout (zero recomposition during pinch/scroll!)
            TimelineDayBlocksLayer(
                visibleDisplayBlocks = visibleDisplayBlocks,
                committedPositionedMap = committedPositionedMap,
                visibleStartMs = visibleStartMs,
                visibleEndMs = visibleEndMs,
                viewport = viewport,
                selectedBlockKey = selectedBlockKey,
                mutedCategories = mutedCategories,
                showDetailedSteps = showDetailedSteps,
                onSelectBlock = onSelectBlock,
                modifier = Modifier.fillMaxSize(),
            )

            // 4. Foreground current-time red line & clock pill (zero recomposition!)
            if (data.isToday && data.asOfMs in visibleStartMs..visibleEndMs) {
                DayNowLineOverlayCanvas(
                    nowMs = data.asOfMs,
                    nowClockLabel = nowClockLabel,
                    visibleStartMs = visibleStartMs,
                    viewport = viewport,
                    modifier = Modifier.fillMaxSize(),
                )
            }

            // 5. Floating zoom feedback pill (isolated recomposition scope)
            DayFloatingZoomBadge(
                viewport = viewport,
                isFitMode = isFitMode,
                showZoomBadge = showZoomBadge,
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(top = 10.dp, end = 12.dp),
            )
        }
    }
}

@Composable
private fun DayGridBackgroundCanvas(
    dayCutoffHour: Int,
    hourRange: VisibleHourRange,
    visibleStartMs: Long,
    visibleEndMs: Long,
    nowMs: Long?,
    viewport: TimelineViewportState,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPastrackerColors.current
    val textMeasurer = rememberTextMeasurer(cacheSize = 128)

    val halfDash = remember { PathEffect.dashPathEffect(floatArrayOf(6f, 6f), 0f) }
    val quarterDash = remember { PathEffect.dashPathEffect(floatArrayOf(2f, 6f), 0f) }
    val hourStyle = remember(colors) {
        TextStyle(fontFamily = MonoFont, fontSize = 10.5.sp, color = colors.textMuted)
    }
    val subHourStyle = remember(colors) {
        TextStyle(fontFamily = MonoFont, fontSize = 9.sp, color = colors.textMuted.copy(alpha = 0.7f))
    }
    val nextDayStyle = remember(colors) {
        TextStyle(fontFamily = SansFont, fontSize = 8.sp, color = colors.textMuted.copy(alpha = 0.75f))
    }
    val veilColor = if (colors.isDark) Color(0x06FFFFFF) else Color(0x080F172A)
    val halfLineColor = if (colors.isDark) Color(0x14FFFFFF) else Color(0x160F172A)
    val quarterLineColor = if (colors.isDark) Color(0x0FFFFFFF) else Color(0x110F172A)
    val fiveLineColor = if (colors.isDark) Color(0x08FFFFFF) else Color(0x090F172A)

    Canvas(modifier = modifier) {
        val liveDp = viewport.dpPerHour
        val scrollY = viewport.scrollYPx
        val pxPerHour = liveDp * density
        val pxPerMin = pxPerHour / 60f
        val gutterX = DAY_GUTTER_DP.toPx()
        val topPad = DAY_STAGE_TOP_PAD_DP.toPx()
        val labelRightX = gutterX - 6.dp.toPx()
        val nextDayGapPx = 1.dp.toPx()
        val lineStrokePx = 1.dp.toPx()
        val cullMarginPx = 24.dp.toPx()
        val baseStagePx = hourRange.visibleHours * pxPerHour

        // Gutter vertical divider
        drawLine(
            color = colors.borderSubtle,
            start = Offset(gutterX, 0f),
            end = Offset(gutterX, size.height),
            strokeWidth = lineStrokePx,
        )

        // Subtle future veil below now line
        if (nowMs != null && nowMs in visibleStartMs..visibleEndMs) {
            val nowPx = ((nowMs - visibleStartMs) / 60_000.0).toFloat() * pxPerMin
            if (nowPx < baseStagePx) {
                val veilTop = (topPad + nowPx - scrollY).coerceIn(0f, size.height)
                val veilBottom = (topPad + baseStagePx - scrollY).coerceIn(0f, size.height)
                if (veilBottom > veilTop) {
                    drawRect(
                        color = veilColor,
                        topLeft = Offset(gutterX, veilTop),
                        size = Size(size.width - gutterX, veilBottom - veilTop),
                    )
                }
            }
        }

        val showHalf = liveDp >= 44f
        val labelHalf = liveDp >= 120f
        val showQuarter = liveDp >= 120f
        val labelQuarter = liveDp >= 240f
        val showFive = liveDp >= 260f
        val sparseHourLabels = liveDp < 30f

        val firstRelHour = floor(((scrollY - topPad - cullMarginPx) / pxPerHour).toDouble()).toInt()
        val lastRelHour = ceil(((scrollY + size.height - topPad + cullMarginPx) / pxPerHour).toDouble()).toInt()
        val startH = max(hourRange.startHourOffset, hourRange.startHourOffset + firstRelHour)
        val endH = minOf(hourRange.endHourOffset, hourRange.startHourOffset + lastRelHour)

        for (h in startH..endH) {
            val relMin = (h - hourRange.startHourOffset) * 60
            val rawHour = dayCutoffHour + h
            val clockHour = rawHour % 24
            val isNextDay = rawHour >= 24
            val y = topPad + relMin * pxPerMin - scrollY

            if (y >= -cullMarginPx && y <= size.height + cullMarginPx) {
                drawLine(
                    color = colors.borderHairline,
                    start = Offset(gutterX, y),
                    end = Offset(size.width, y),
                    strokeWidth = lineStrokePx,
                )

                val shouldLabelHour = !sparseHourLabels ||
                    h == hourRange.startHourOffset ||
                    h == hourRange.endHourOffset ||
                    clockHour % 2 == 0
                if (shouldLabelHour) {
                    val label = "%02d:00".format(clockHour)
                    val measured = textMeasurer.measure(label, hourStyle)
                    val textX = labelRightX - measured.size.width
                    val textY = y - measured.size.height / 2f
                    drawText(measured, topLeft = Offset(textX, textY))
                    if (isNextDay) {
                        val nextMeasured = textMeasurer.measure("翌", nextDayStyle)
                        drawText(
                            nextMeasured,
                            topLeft = Offset(
                                textX - nextDayGapPx - nextMeasured.size.width,
                                y - nextMeasured.size.height / 2f,
                            ),
                        )
                    }
                }
            }

            if (h == hourRange.endHourOffset) continue

            if (showFive) {
                var m = 5
                while (m < 60) {
                    val my = topPad + (relMin + m) * pxPerMin - scrollY
                    if (my >= -cullMarginPx && my <= size.height + cullMarginPx) {
                        val isHalf = m == 30
                        val isQuarter = m == 15 || m == 45
                        when {
                            isHalf -> drawLine(
                                color = halfLineColor,
                                start = Offset(gutterX, my),
                                end = Offset(size.width, my),
                                strokeWidth = 1f,
                                pathEffect = halfDash,
                            )
                            isQuarter -> drawLine(
                                color = quarterLineColor,
                                start = Offset(gutterX, my),
                                end = Offset(size.width, my),
                                strokeWidth = 1f,
                                pathEffect = quarterDash,
                            )
                            else -> drawLine(
                                color = fiveLineColor,
                                start = Offset(gutterX, my),
                                end = Offset(size.width, my),
                                strokeWidth = 1f,
                            )
                        }
                        if (isHalf || (isQuarter && labelQuarter)) {
                            val sub = "%02d:%02d".format(clockHour, m)
                            val measured = textMeasurer.measure(sub, subHourStyle)
                            drawText(
                                measured,
                                topLeft = Offset(labelRightX - measured.size.width, my - measured.size.height / 2f),
                            )
                        }
                    }
                    m += 5
                }
            } else if (showQuarter) {
                for (m in intArrayOf(15, 30, 45)) {
                    val my = topPad + (relMin + m) * pxPerMin - scrollY
                    if (my < -cullMarginPx || my > size.height + cullMarginPx) continue
                    val isHalf = m == 30
                    drawLine(
                        color = if (isHalf) halfLineColor else quarterLineColor,
                        start = Offset(gutterX, my),
                        end = Offset(size.width, my),
                        strokeWidth = 1f,
                        pathEffect = if (isHalf) halfDash else quarterDash,
                    )
                    if ((isHalf && labelHalf) || (!isHalf && labelQuarter)) {
                        val sub = "%02d:%02d".format(clockHour, m)
                        val measured = textMeasurer.measure(sub, subHourStyle)
                        drawText(
                            measured,
                            topLeft = Offset(labelRightX - measured.size.width, my - measured.size.height / 2f),
                        )
                    }
                }
            } else if (showHalf) {
                val my = topPad + (relMin + 30) * pxPerMin - scrollY
                if (my >= -cullMarginPx && my <= size.height + cullMarginPx) {
                    drawLine(
                        color = halfLineColor,
                        start = Offset(gutterX, my),
                        end = Offset(size.width, my),
                        strokeWidth = 1f,
                        pathEffect = halfDash,
                    )
                    if (labelHalf) {
                        val sub = "%02d:30".format(clockHour)
                        val measured = textMeasurer.measure(sub, subHourStyle)
                        drawText(
                            measured,
                            topLeft = Offset(labelRightX - measured.size.width, my - measured.size.height / 2f),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun TimelineDayBlocksLayer(
    visibleDisplayBlocks: List<DisplayTimelineBlock>,
    committedPositionedMap: IdentityHashMap<DisplayTimelineBlock, PositionedTimelineBlock>,
    visibleStartMs: Long,
    visibleEndMs: Long,
    viewport: TimelineViewportState,
    selectedBlockKey: String?,
    mutedCategories: Set<String>,
    showDetailedSteps: Boolean,
    onSelectBlock: (DisplayTimelineBlock) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPastrackerColors.current
    val indexByDisplay = remember(visibleDisplayBlocks) {
        IdentityHashMap<DisplayTimelineBlock, Int>(visibleDisplayBlocks.size).apply {
            visibleDisplayBlocks.forEachIndexed { idx, d -> put(d, idx) }
        }
    }
    val shiftedTicks = remember { ArrayList<DayShiftedTick>(8) }

    Layout(
        modifier = modifier.drawBehind {
            // Read live viewport state so shifted ticks always redraw alongside layout updates.
            val liveDp = viewport.dpPerHour
            val scrollY = viewport.scrollYPx
            if (liveDp > 0f && scrollY >= -1f && shiftedTicks.isNotEmpty()) {
                val tickW = 3.dp.toPx()
                val tickH = 5.dp.toPx()
                val corner = CornerRadius(2.dp.toPx(), 2.dp.toPx())
                for (i in shiftedTicks.indices) {
                    val t = shiftedTicks[i]
                    drawRoundRect(
                        color = parseHexColor(t.colorHex, colors.stamp),
                        topLeft = Offset(t.xPx, t.yPx),
                        size = Size(tickW, tickH),
                        cornerRadius = corner,
                    )
                }
            }
        },
        content = {
            for (display in visibleDisplayBlocks) {
                key(display.blockKey, display.startAt, display.endAt) {
                    val blk = display.block
                    val isSelected = selectedBlockKey == display.blockKey
                    val isMuted = blk.kind == "activity" && mutedCategories.contains(blk.categoryId)
                    val committedPos = committedPositionedMap[display]
                    val cardHeightDp = committedPos?.heightDp ?: 30f
                    val isNarrow = if (committedPos != null) {
                        (committedPos.colSpan.toFloat() / committedPos.totalCols.toFloat()) < 0.45f
                    } else false

                    if (blk.kind != "activity") {
                        DayBreakBlockCard(
                            display = display,
                            isSelected = isSelected,
                            heightDp = cardHeightDp,
                            isNarrow = isNarrow,
                            modifier = Modifier,
                            onClick = { onSelectBlock(display) },
                        )
                    } else {
                        DayActivityBlockCard(
                            display = display,
                            isSelected = isSelected,
                            isMuted = isMuted,
                            heightDp = cardHeightDp,
                            isNarrow = isNarrow,
                            showDetailedSteps = showDetailedSteps,
                            modifier = Modifier,
                            onClick = { onSelectBlock(display) },
                        )
                    }
                }
            }
        },
    ) { measurables, constraints ->
        val widthPx = constraints.maxWidth.coerceAtLeast(0)
        val heightPx = constraints.maxHeight.coerceAtLeast(0)
        val liveDp = viewport.dpPerHour
        val scrollY = viewport.scrollYPx
        val densityVal = density

        val topPadPx = DAY_STAGE_TOP_PAD_DP.toPx()
        val bottomPadPx = DAY_STAGE_BOTTOM_PAD_DP.toPx()
        val blocksLeftPx = (DAY_GUTTER_DP + 8.dp).toPx()
        val blocksRightPadPx = 10.dp.toPx()
        val minBlocksWidthPx = 120.dp.toPx()
        val blocksWidthPx = (widthPx - blocksLeftPx - blocksRightPadPx).coerceAtLeast(minBlocksWidthPx)
        val minCardWPx = 36.dp.toPx()
        val laneGapPx = 4.dp.toPx()
        val tickLeftOffsetPx = 5.dp.toPx()
        val cullBufferPx = 72.dp.toPx()

        val positioned = TimelineLayout.layoutTimelineBlocks(
            blocks = visibleDisplayBlocks,
            visibleStartMs = visibleStartMs,
            visibleEndMs = visibleEndMs,
            dpPerHour = liveDp,
            options = dayLayoutOptionsFor(liveDp),
        )

        val baseStageHeightDp = ((visibleEndMs - visibleStartMs) / 3_600_000.0).toFloat() * liveDp
        var stageHeightDp = baseStageHeightDp
        for (p in positioned) {
            val b = p.topDp + p.heightDp + 16f
            if (b > stageHeightDp) stageHeightDp = b
        }
        viewport.syncMeasuredStageHeight(
            stageHeightDp = stageHeightDp,
            baseStageHeightDp = baseStageHeightDp,
            topPadPx = topPadPx,
            bottomPadPx = bottomPadPx,
            density = densityVal,
        )

        shiftedTicks.clear()
        val placements = ArrayList<DayBlockPlacement>(minOf(positioned.size, 24))

        for (pos in positioned) {
            val yPx = topPadPx + pos.topDp * densityVal - scrollY
            val hPx = (pos.heightDp * densityVal).roundToInt().coerceAtLeast(1)
            if (yPx + hPx < -cullBufferPx || yPx > heightPx + cullBufferPx) continue

            val idx = indexByDisplay[pos.display] ?: continue
            if (idx !in measurables.indices) continue

            val laneFrac = pos.lane.toFloat() / pos.totalCols.toFloat()
            val widthFrac = pos.colSpan.toFloat() / pos.totalCols.toFloat()
            val leftGap = if (pos.lane > 0) laneGapPx else 0f
            val rightGap = if (pos.lane + pos.colSpan < pos.totalCols) laneGapPx else 0f
            val xPx = blocksLeftPx + blocksWidthPx * laneFrac + leftGap
            val wPx = (blocksWidthPx * widthFrac - leftGap - rightGap)
                .coerceAtLeast(minCardWPx)
                .roundToInt()
                .coerceAtLeast(1)

            if (pos.isShifted && pos.display.block.kind == "activity") {
                shiftedTicks.add(
                    DayShiftedTick(
                        xPx = xPx - tickLeftOffsetPx,
                        yPx = topPadPx + pos.trueTopDp * densityVal - scrollY,
                        colorHex = pos.display.block.categoryColor,
                    ),
                )
            }

            val placeable = measurables[idx].measure(Constraints.fixed(wPx, hPx))
            placements.add(DayBlockPlacement(placeable, xPx.roundToInt(), yPx.roundToInt()))
        }

        layout(widthPx, heightPx) {
            for (i in placements.indices) {
                val p = placements[i]
                p.placeable.placeRelative(p.x, p.y)
            }
        }
    }
}

@Composable
private fun DayNowLineOverlayCanvas(
    nowMs: Long,
    nowClockLabel: String,
    visibleStartMs: Long,
    viewport: TimelineViewportState,
    modifier: Modifier = Modifier,
) {
    val textMeasurer = rememberTextMeasurer(cacheSize = 8)
    val badgeTextStyle = remember {
        TextStyle(
            fontFamily = MonoFont,
            fontSize = 9.5.sp,
            fontWeight = FontWeight.Bold,
            color = Color.White,
        )
    }

    Canvas(modifier = modifier) {
        val liveDp = viewport.dpPerHour
        val scrollY = viewport.scrollYPx
        val pxPerMin = (liveDp * density) / 60f
        val topPad = DAY_STAGE_TOP_PAD_DP.toPx()
        val nowY = topPad + ((nowMs - visibleStartMs) / 60_000.0).toFloat() * pxPerMin - scrollY
        val cullMargin = 20.dp.toPx()
        if (nowY < -cullMargin || nowY > size.height + cullMargin) return@Canvas

        val red = Color(0xFFEF4444)
        val gutterX = DAY_GUTTER_DP.toPx()
        val dotRadius = 3.5.dp.toPx()
        val lineStroke = 1.5.dp.toPx()

        drawLine(
            color = red,
            start = Offset(gutterX + dotRadius, nowY),
            end = Offset(size.width, nowY),
            strokeWidth = lineStroke,
        )
        drawCircle(
            color = red,
            radius = dotRadius,
            center = Offset(gutterX, nowY),
        )

        val measured = textMeasurer.measure(nowClockLabel, badgeTextStyle)
        val hPad = 4.dp.toPx()
        val vPad = 1.dp.toPx()
        val pillW = measured.size.width + hPad * 2f
        val pillH = measured.size.height + vPad * 2f
        val pillLeft = (gutterX - dotRadius - 3.dp.toPx() - pillW).coerceAtLeast(2.dp.toPx())
        val pillTop = nowY - pillH / 2f
        drawRoundRect(
            color = red,
            topLeft = Offset(pillLeft, pillTop),
            size = Size(pillW, pillH),
            cornerRadius = CornerRadius(4.dp.toPx(), 4.dp.toPx()),
        )
        drawText(
            textLayoutResult = measured,
            topLeft = Offset(pillLeft + hPad, pillTop + vPad),
        )
    }
}

@Composable
private fun DayFloatingZoomBadge(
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
            val zoomPct = ((viewport.dpPerHour / DAY_DEFAULT_DP_PER_HOUR) * 100f).roundToInt()
            Text(
                text = if (isFitMode && !viewport.isPinching) "全体表示" else "$zoomPct%",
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
    val borderDash = remember { PathEffect.dashPathEffect(floatArrayOf(8f, 6f), 0f) }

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
                        pathEffect = borderDash,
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
