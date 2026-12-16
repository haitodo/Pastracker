package dev.pastracker.android.ui.timeline

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.TabularStyle
import dev.pastracker.android.ui.theme.formatDurationCompact
import dev.pastracker.android.ui.theme.parseHexColor
import kotlin.math.max

private data class MinimapViewportWindow(
    val startMs: Long,
    val endMs: Long,
    val isFullView: Boolean,
)

private fun computeMinimapViewportWindow(
    viewport: TimelineViewportState,
    visibleStartMs: Long,
    visibleEndMs: Long,
    visibleHours: Int,
    stageTopPadPx: Float,
    stageBottomPadPx: Float,
    density: Float,
    isFitMode: Boolean,
): MinimapViewportWindow {
    val safeDensity = if (density > 0f) density else 1f
    val liveDp = viewport.dpPerHour
    val pxPerHour = max(1f, liveDp * safeDensity)
    val stageBodyDp = max(1, visibleHours) * liveDp + viewport.measuredOverflowBottomDp
    val totalContentHeightPx = stageTopPadPx + stageBodyDp * safeDensity + stageBottomPadPx
    val vpHeightPx = viewport.viewportHeightPx
    val isFullView = (isFitMode && !viewport.isPinching) ||
        vpHeightPx <= 0f ||
        totalContentHeightPx <= vpHeightPx + 6f

    if (isFullView) {
        return MinimapViewportWindow(visibleStartMs, visibleEndMs, isFullView = true)
    }

    val scrollY = viewport.scrollYPx
    val startRelHours = (scrollY - stageTopPadPx).coerceAtLeast(0f) / pxPerHour
    val vpStartMs = (visibleStartMs + (startRelHours * 3_600_000.0).toLong())
        .coerceIn(visibleStartMs, visibleEndMs)
    val endRelHours = (scrollY + vpHeightPx - stageTopPadPx).coerceAtLeast(0f) / pxPerHour
    val vpEndMs = (visibleStartMs + (endRelHours * 3_600_000.0).toLong())
        .coerceIn(minOf(visibleEndMs, vpStartMs + 60_000L), visibleEndMs)

    return MinimapViewportWindow(vpStartMs, vpEndMs, isFullView = false)
}

/**
 * Compact interactive full-day overview minimap bar mirroring Windows `TimelineMinimapBar`:
 * - Displays all activity blocks as a colored time ribbon with the current-time indicator
 * - Highlights the current scroll viewport window as an interactive lens in the draw phase
 *   (reads `TimelineViewportState` inside `Canvas` so scrolling & pinching trigger zero parent
 *   recomposition)
 * - Tap or horizontal drag scrubs the calendar viewport smoothly to that time
 * - Double tap toggles between fit-to-screen overview and standard zoom
 */
@Composable
internal fun TimelineMinimapBar(
    blocks: List<TimelineBlock>,
    mutedCategories: Set<String>,
    visibleStartMs: Long,
    visibleEndMs: Long,
    dayCutoffHour: Int,
    hourRange: VisibleHourRange,
    timeZone: String,
    nowMs: Long?,
    viewport: TimelineViewportState,
    isFitMode: Boolean,
    stageTopPadPx: Float,
    stageBottomPadPx: Float,
    onPanToMs: (Long) -> Unit,
    onToggleFit: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPastrackerColors.current
    val density = LocalDensity.current
    val textMeasurer = rememberTextMeasurer(cacheSize = 32)
    val totalSpanMs = max(60_000L, visibleEndMs - visibleStartMs)
    val visibleHours = hourRange.visibleHours

    var trackWidthPx by remember { mutableFloatStateOf(1f) }
    var isDragging by remember { mutableStateOf(false) }

    val latestVisStart by rememberUpdatedState(visibleStartMs)
    val latestVisEnd by rememberUpdatedState(visibleEndMs)
    val latestVisibleHours by rememberUpdatedState(visibleHours)
    val latestFitMode by rememberUpdatedState(isFitMode)
    val latestOnPan by rememberUpdatedState(onPanToMs)
    val latestOnToggleFit by rememberUpdatedState(onToggleFit)

    val hourLabels = remember(dayCutoffHour, hourRange) {
        val step = when {
            visibleHours >= 18 -> 4
            visibleHours >= 10 -> 3
            else -> 2
        }
        val list = ArrayList<Pair<Float, String>>()
        for (h in hourRange.startHourOffset..hourRange.endHourOffset) {
            val rel = h - hourRange.startHourOffset
            val isMajor = h == hourRange.startHourOffset || h == hourRange.endHourOffset || rel % step == 0
            if (isMajor) {
                val frac = rel.toFloat() / visibleHours.toFloat()
                val clockH = (dayCutoffHour + h) % 24
                list.add(frac to "%02d".format(clockH))
            }
        }
        list
    }

    val accents = remember(blocks, colors) {
        blocks.map { it.categoryColor }.distinct().associateWith {
            colors.categoryAccent(parseHexColor(it, colors.catOther))
        }
    }
    val hourLabelStyle = remember(colors) {
        TabularStyle.copy(
            fontSize = 9.sp,
            lineHeight = 10.sp,
            color = colors.textMuted,
        )
    }

    fun scrubAtX(xPx: Float) {
        val ratio = (xPx / trackWidthPx).coerceIn(0f, 1f)
        val span = max(60_000L, latestVisEnd - latestVisStart)
        val targetMid = latestVisStart + (ratio * span).toLong()
        val win = computeMinimapViewportWindow(
            viewport = viewport,
            visibleStartMs = latestVisStart,
            visibleEndMs = latestVisEnd,
            visibleHours = latestVisibleHours,
            stageTopPadPx = stageTopPadPx,
            stageBottomPadPx = stageBottomPadPx,
            density = density.density,
            isFitMode = latestFitMode,
        )
        val vpSpan = (win.endMs - win.startMs).coerceAtLeast(60_000L)
        val nextStart = (targetMid - vpSpan / 2L)
            .coerceIn(latestVisStart, max(latestVisStart, latestVisEnd - vpSpan))
        latestOnPan(nextStart)
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.chrome)
            .border(width = 0.5.dp, color = colors.borderSubtle)
            .padding(horizontal = 10.dp, vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = "全体ミニマップ",
                fontFamily = SansFont,
                fontSize = 10.sp,
                fontWeight = FontWeight.SemiBold,
                color = colors.textMuted,
            )
            MinimapReadoutText(
                viewport = viewport,
                visibleStartMs = visibleStartMs,
                visibleEndMs = visibleEndMs,
                visibleHours = visibleHours,
                stageTopPadPx = stageTopPadPx,
                stageBottomPadPx = stageBottomPadPx,
                density = density.density,
                isFitMode = isFitMode,
                isDragging = isDragging,
                timeZone = timeZone,
            )
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(18.dp + with(density) { 10.sp.toDp() })
                .background(colors.canvas)
                .border(0.5.dp, colors.borderSubtle)
                .onSizeChanged { trackWidthPx = max(1f, it.width.toFloat()) }
                .pointerInput(Unit) {
                    detectTapGestures(
                        onDoubleTap = { latestOnToggleFit() },
                        onTap = { offset -> scrubAtX(offset.x) },
                    )
                }
                .pointerInput(Unit) {
                    detectHorizontalDragGestures(
                        onDragStart = { offset ->
                            isDragging = true
                            scrubAtX(offset.x)
                        },
                        onDragEnd = { isDragging = false },
                        onDragCancel = { isDragging = false },
                        onHorizontalDrag = { change, _ ->
                            change.consume()
                            scrubAtX(change.position.x)
                        },
                    )
                },
        ) {
            Canvas(Modifier.fillMaxSize()) {
                val w = size.width
                val h = size.height

                // Hour ticks
                for (hr in hourRange.startHourOffset..hourRange.endHourOffset) {
                    val x = ((hr - hourRange.startHourOffset).toFloat() / visibleHours.toFloat()) * w
                    drawLine(
                        color = colors.borderHairline,
                        start = Offset(x, 0f),
                        end = Offset(x, h),
                        strokeWidth = 1f,
                    )
                }

                // Activity ribbon
                val ribbonHeight = 9.dp.toPx()
                val ribbonTop = h - ribbonHeight - 4.dp.toPx()
                val minSegW = 1.5.dp.toPx()
                val segCorner = CornerRadius(1.5.dp.toPx(), 1.5.dp.toPx())
                for (blk in blocks) {
                    if (blk.endAt <= visibleStartMs || blk.startAt >= visibleEndMs) continue
                    val cs = max(visibleStartMs, blk.startAt)
                    val ce = minOf(visibleEndMs, blk.endAt)
                    val left = ((cs - visibleStartMs).toFloat() / totalSpanMs.toFloat()) * w
                    val segW = max(minSegW, ((ce - cs).toFloat() / totalSpanMs.toFloat()) * w)
                    val isActivity = blk.kind == "activity"
                    val isMuted = isActivity && mutedCategories.contains(blk.categoryId)
                    val segColor = if (isActivity) {
                        accents.getValue(blk.categoryColor)
                            .copy(alpha = if (isMuted) 0.16f else 0.88f)
                    } else {
                        colors.textMuted.copy(alpha = 0.28f)
                    }
                    val top = if (isActivity) ribbonTop else ribbonTop + ribbonHeight * 0.25f
                    val segH = if (isActivity) ribbonHeight else ribbonHeight * 0.5f
                    drawRoundRect(
                        color = segColor,
                        topLeft = Offset(left, top),
                        size = Size(segW, segH),
                        cornerRadius = segCorner,
                    )
                }

                // Current-time indicator
                if (nowMs != null && nowMs in visibleStartMs..visibleEndMs) {
                    val nx = ((nowMs - visibleStartMs).toFloat() / totalSpanMs.toFloat()) * w
                    drawLine(
                        color = colors.stamp,
                        start = Offset(nx, ribbonTop - 2.dp.toPx()),
                        end = Offset(nx, h - 2.dp.toPx()),
                        strokeWidth = 1.5.dp.toPx(),
                    )
                }

                // Dim veils + interactive viewport lens (read synchronously in draw phase)
                val win = computeMinimapViewportWindow(
                    viewport = viewport,
                    visibleStartMs = visibleStartMs,
                    visibleEndMs = visibleEndMs,
                    visibleHours = visibleHours,
                    stageTopPadPx = stageTopPadPx,
                    stageBottomPadPx = stageBottomPadPx,
                    density = this.density,
                    isFitMode = isFitMode,
                )
                val minLensW = minOf(8.dp.toPx(), w)
                val lensLeft = (((win.startMs - visibleStartMs).toFloat() / totalSpanMs.toFloat()) * w)
                    .coerceIn(0f, w - minLensW)
                val lensRight = (((win.endMs - visibleStartMs).toFloat() / totalSpanMs.toFloat()) * w)
                    .coerceIn(lensLeft + minLensW, w)
                val lensW = (lensRight - lensLeft).coerceAtLeast(minLensW)
                val lensCorner = CornerRadius(3.dp.toPx(), 3.dp.toPx())

                if (!win.isFullView) {
                    val veilColor = if (colors.isDark) Color(0x8F000000) else Color(0xB8F6F6F6)
                    if (lensLeft > 0f) {
                        drawRect(veilColor, topLeft = Offset.Zero, size = Size(lensLeft, h))
                    }
                    if (lensRight < w) {
                        drawRect(veilColor, topLeft = Offset(lensRight, 0f), size = Size(w - lensRight, h))
                    }
                    drawRoundRect(
                        color = colors.stamp.copy(alpha = 0.12f),
                        topLeft = Offset(lensLeft, 1f),
                        size = Size(lensW, h - 2f),
                        cornerRadius = lensCorner,
                    )
                }

                drawRoundRect(
                    color = if (win.isFullView) colors.stamp.copy(alpha = 0.45f) else colors.stamp,
                    topLeft = Offset(lensLeft + 0.75f, 1f),
                    size = Size((lensW - 1.5f).coerceAtLeast(4f), h - 2f),
                    cornerRadius = lensCorner,
                    style = Stroke(width = 1.5.dp.toPx()),
                )

                // Hour labels pinned to tick positions directly inside Canvas
                val labelOffsetX = 2.dp.toPx()
                val labelOffsetY = 2.dp.toPx()
                for ((frac, text) in hourLabels) {
                    if (frac <= 0.94f) {
                        val layoutResult = textMeasurer.measure(text, hourLabelStyle)
                        drawText(
                            textLayoutResult = layoutResult,
                            topLeft = Offset(w * frac + labelOffsetX, labelOffsetY),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MinimapReadoutText(
    viewport: TimelineViewportState,
    visibleStartMs: Long,
    visibleEndMs: Long,
    visibleHours: Int,
    stageTopPadPx: Float,
    stageBottomPadPx: Float,
    density: Float,
    isFitMode: Boolean,
    isDragging: Boolean,
    timeZone: String,
) {
    val colors = LocalPastrackerColors.current
    // Quantize to minute boundaries inside derivedStateOf so pixel-by-pixel scrolling & pinching
    // only recomposes this tiny Text when the displayed HH:mm–HH:mm string actually changes.
    val state by remember(
        viewport,
        visibleStartMs,
        visibleEndMs,
        visibleHours,
        stageTopPadPx,
        stageBottomPadPx,
        density,
        isFitMode,
    ) {
        derivedStateOf {
            val win = computeMinimapViewportWindow(
                viewport = viewport,
                visibleStartMs = visibleStartMs,
                visibleEndMs = visibleEndMs,
                visibleHours = visibleHours,
                stageTopPadPx = stageTopPadPx,
                stageBottomPadPx = stageBottomPadPx,
                density = density,
                isFitMode = isFitMode,
            )
            Triple(win.startMs / 60_000L, win.endMs / 60_000L, win.isFullView)
        }
    }
    val (startMin, endMin, isFullView) = state
    val readout = remember(startMin, endMin, timeZone) {
        val sMs = startMin * 60_000L
        val eMs = endMin * 60_000L
        val durSec = max(60, ((eMs - sMs) / 1000L).toInt())
        "${TimelineLayout.formatTimeClock(sMs, timeZone)}–${TimelineLayout.formatTimeClock(eMs, timeZone)} · ${formatDurationCompact(durSec)}"
    }
    Text(
        text = readout,
        fontFamily = SansFont,
        fontSize = 10.sp,
        color = if (!isFullView || isDragging) colors.textPrimary else colors.textSecondary,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
}
