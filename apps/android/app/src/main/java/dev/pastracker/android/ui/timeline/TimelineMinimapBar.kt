package dev.pastracker.android.ui.timeline

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.MonoFont
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.formatDurationCompact
import dev.pastracker.android.ui.theme.parseHexColor
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Compact interactive full-day overview minimap bar mirroring Windows `TimelineMinimapBar`:
 * - Displays all activity blocks as a colored time ribbon with the current-time indicator
 * - Highlights the current scroll viewport window as an interactive lens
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
    viewportStartMs: Long,
    viewportEndMs: Long,
    isFullView: Boolean,
    onPanToMs: (Long) -> Unit,
    onToggleFit: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPastrackerColors.current
    val totalSpanMs = max(60_000L, visibleEndMs - visibleStartMs)
    val visibleHours = hourRange.visibleHours

    var trackWidthPx by remember { mutableFloatStateOf(1f) }
    var isDragging by remember { mutableStateOf(false) }

    val latestVisStart by rememberUpdatedState(visibleStartMs)
    val latestVisEnd by rememberUpdatedState(visibleEndMs)
    val latestVpStart by rememberUpdatedState(viewportStartMs)
    val latestVpEnd by rememberUpdatedState(viewportEndMs)
    val latestOnPan by rememberUpdatedState(onPanToMs)
    val latestOnToggleFit by rememberUpdatedState(onToggleFit)

    val readout = remember(viewportStartMs, viewportEndMs, timeZone) {
        val durSec = max(60, ((viewportEndMs - viewportStartMs) / 1000L).toInt())
        "${TimelineLayout.formatTimeClock(viewportStartMs, timeZone)}–${TimelineLayout.formatTimeClock(viewportEndMs, timeZone)} · ${formatDurationCompact(durSec)}"
    }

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

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.navigation)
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
            Text(
                text = readout,
                fontFamily = MonoFont,
                fontSize = 10.sp,
                color = if (!isFullView || isDragging) colors.stampText else colors.textSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(24.dp)
                .background(colors.canvas)
                .border(0.5.dp, colors.borderSubtle)
                .onSizeChanged { trackWidthPx = max(1f, it.width.toFloat()) }
                .pointerInput(Unit) {
                    detectTapGestures(
                        onDoubleTap = { latestOnToggleFit() },
                        onTap = { offset ->
                            val ratio = (offset.x / trackWidthPx).coerceIn(0f, 1f)
                            val span = max(60_000L, latestVisEnd - latestVisStart)
                            val targetMid = latestVisStart + (ratio * span).toLong()
                            val vpSpan = (latestVpEnd - latestVpStart).coerceAtLeast(60_000L)
                            val nextStart = (targetMid - vpSpan / 2L)
                                .coerceIn(latestVisStart, max(latestVisStart, latestVisEnd - vpSpan))
                            latestOnPan(nextStart)
                        },
                    )
                }
                .pointerInput(Unit) {
                    detectHorizontalDragGestures(
                        onDragStart = { offset ->
                            isDragging = true
                            val ratio = (offset.x / trackWidthPx).coerceIn(0f, 1f)
                            val span = max(60_000L, latestVisEnd - latestVisStart)
                            val targetMid = latestVisStart + (ratio * span).toLong()
                            val vpSpan = (latestVpEnd - latestVpStart).coerceAtLeast(60_000L)
                            val nextStart = (targetMid - vpSpan / 2L)
                                .coerceIn(latestVisStart, max(latestVisStart, latestVisEnd - vpSpan))
                            latestOnPan(nextStart)
                        },
                        onDragEnd = { isDragging = false },
                        onDragCancel = { isDragging = false },
                        onHorizontalDrag = { change, _ ->
                            change.consume()
                            val ratio = (change.position.x / trackWidthPx).coerceIn(0f, 1f)
                            val span = max(60_000L, latestVisEnd - latestVisStart)
                            val targetMid = latestVisStart + (ratio * span).toLong()
                            val vpSpan = (latestVpEnd - latestVpStart).coerceAtLeast(60_000L)
                            val nextStart = (targetMid - vpSpan / 2L)
                                .coerceIn(latestVisStart, max(latestVisStart, latestVisEnd - vpSpan))
                            latestOnPan(nextStart)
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
                val ribbonTop = 4.dp.toPx()
                val ribbonHeight = h - 8.dp.toPx()
                for (blk in blocks) {
                    if (blk.endAt <= visibleStartMs || blk.startAt >= visibleEndMs) continue
                    val cs = max(visibleStartMs, blk.startAt)
                    val ce = minOf(visibleEndMs, blk.endAt)
                    val left = ((cs - visibleStartMs).toFloat() / totalSpanMs.toFloat()) * w
                    val segW = max(1.5.dp.toPx(), ((ce - cs).toFloat() / totalSpanMs.toFloat()) * w)
                    val isActivity = blk.kind == "activity"
                    val isMuted = isActivity && mutedCategories.contains(blk.categoryId)
                    val segColor = if (isActivity) {
                        parseHexColor(blk.categoryColor, colors.stamp)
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
                        cornerRadius = CornerRadius(1.5.dp.toPx(), 1.5.dp.toPx()),
                    )
                }

                // Current-time red indicator
                if (nowMs != null && nowMs in visibleStartMs..visibleEndMs) {
                    val nx = ((nowMs - visibleStartMs).toFloat() / totalSpanMs.toFloat()) * w
                    drawLine(
                        color = Color(0xFFEF4444),
                        start = Offset(nx, 0f),
                        end = Offset(nx, h),
                        strokeWidth = 1.5.dp.toPx(),
                    )
                }

                // Dim veils + interactive viewport lens
                val lensLeft = (((viewportStartMs - visibleStartMs).toFloat() / totalSpanMs.toFloat()) * w)
                    .coerceIn(0f, w)
                val lensRight = (((viewportEndMs - visibleStartMs).toFloat() / totalSpanMs.toFloat()) * w)
                    .coerceIn(lensLeft + 8.dp.toPx(), w)
                val lensW = (lensRight - lensLeft).coerceAtLeast(8.dp.toPx())

                if (!isFullView) {
                    val veilColor = if (colors.isDark) Color(0x88000000) else Color(0xAAEEF2F6)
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
                        cornerRadius = CornerRadius(3.dp.toPx(), 3.dp.toPx()),
                    )
                }

                drawRoundRect(
                    color = if (isFullView) colors.stamp.copy(alpha = 0.45f) else colors.stamp,
                    topLeft = Offset(lensLeft + 0.75f, 1f),
                    size = Size((lensW - 1.5f).coerceAtLeast(4f), h - 2f),
                    cornerRadius = CornerRadius(3.dp.toPx(), 3.dp.toPx()),
                    style = Stroke(width = 1.5.dp.toPx()),
                )
            }

            // Hour labels pinned to exact tick positions
            BoxWithConstraints(Modifier.fillMaxSize()) {
                val trackW = maxWidth
                hourLabels.forEach { (frac, text) ->
                    if (frac <= 0.94f) {
                        Text(
                            text = text,
                            fontFamily = MonoFont,
                            fontSize = 8.sp,
                            lineHeight = 9.sp,
                            color = colors.textMuted.copy(alpha = 0.78f),
                            modifier = Modifier.offset(x = trackW * frac + 2.dp, y = 1.dp),
                        )
                    }
                }
            }
        }
    }
}
