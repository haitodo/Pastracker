package dev.pastracker.android.ui.timeline

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.input.pointer.PointerEvent
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import kotlin.math.hypot
import kotlin.math.max

internal data class PinchAnchorSnapshot(
    val dpPerHour: Float,
    val scrollYPx: Float,
    val maxScrollPx: Float,
)

/**
 * Stateful anchor-based vertical pinch-zoom controller.
 *
 * Anchors the exact timeline hour under the initial two-finger centroid and computes each frame's
 * `(dpPerHour, scrollYPx)` directly from that anchor instead of accumulating quantized per-event
 * deltas. Automatically re-anchors when hitting zoom/scroll limits or changing pointer sets so
 * reversing direction responds immediately with zero dead-zone or drift.
 */
internal class PinchAnchorController(
    private val mode: TimelineMode,
) {
    private var anchorDpPerHour: Float = TimelineLayout.defaultDpPerHour(mode)
    private var anchorHours: Float = 0f
    private var anchorSpanPx: Float = 0f
    private var anchorZoomReady: Boolean = false

    fun beginOrReanchor(
        currentDpPerHour: Float,
        currentScrollYPx: Float,
        spanPx: Float,
        centroidYPx: Float,
        minSpanPx: Float,
        stageTopPadPx: Float,
        density: Float,
    ) {
        val safeDensity = if (density > 0f) density else 1f
        val safeDp = clampDpRaw(currentDpPerHour)
        val pxPerHour = safeDp * safeDensity
        anchorDpPerHour = safeDp
        anchorHours = if (centroidYPx.isFinite()) {
            (currentScrollYPx + centroidYPx - stageTopPadPx) / pxPerHour
        } else {
            (currentScrollYPx - stageTopPadPx) / pxPerHour
        }
        val safeMinSpan = max(1f, minSpanPx)
        if (spanPx.isFinite() && spanPx >= safeMinSpan) {
            anchorSpanPx = spanPx
            anchorZoomReady = true
        } else {
            anchorSpanPx = 0f
            anchorZoomReady = false
        }
    }

    fun update(
        currentDpPerHour: Float,
        currentScrollYPx: Float,
        spanPx: Float,
        centroidYPx: Float,
        minSpanPx: Float,
        stageTopPadPx: Float,
        stageBottomPadPx: Float,
        visibleHours: Int,
        viewportHeightPx: Float,
        density: Float,
        extraBottomOverflowDp: Float = 0f,
    ): PinchAnchorSnapshot {
        val safeDensity = if (density > 0f) density else 1f
        val safeMinSpan = max(1f, minSpanPx)
        val minDp = if (mode == TimelineMode.DAY) DAY_MIN_DP_PER_HOUR else WEEK_MIN_DP_PER_HOUR
        val maxDp = if (mode == TimelineMode.DAY) DAY_MAX_DP_PER_HOUR else WEEK_MAX_DP_PER_HOUR

        if (!anchorZoomReady && spanPx.isFinite() && spanPx >= safeMinSpan) {
            beginOrReanchor(
                currentDpPerHour = currentDpPerHour,
                currentScrollYPx = currentScrollYPx,
                spanPx = spanPx,
                centroidYPx = centroidYPx,
                minSpanPx = safeMinSpan,
                stageTopPadPx = stageTopPadPx,
                density = safeDensity,
            )
        }

        val rawTargetDp = if (anchorZoomReady && anchorSpanPx >= safeMinSpan && spanPx.isFinite()) {
            val effectiveSpan = max(spanPx, safeMinSpan)
            anchorDpPerHour * (effectiveSpan / anchorSpanPx)
        } else {
            clampDpRaw(currentDpPerHour)
        }

        val clampedDp = rawTargetDp.coerceIn(minDp, maxDp)
        val newPxPerHour = clampedDp * safeDensity
        val stageBodyDp = max(1, visibleHours) * clampedDp + extraBottomOverflowDp.coerceAtLeast(0f)
        val newMaxScroll = (stageTopPadPx + stageBodyDp * safeDensity + stageBottomPadPx - viewportHeightPx)
            .coerceAtLeast(0f)

        val rawScroll = if (centroidYPx.isFinite()) {
            stageTopPadPx + anchorHours * newPxPerHour - centroidYPx
        } else {
            currentScrollYPx
        }
        val clampedScroll = rawScroll.coerceIn(0f, newMaxScroll)

        val hitScaleBound = rawTargetDp < minDp || rawTargetDp > maxDp
        val hitScrollBound = rawScroll < 0f || rawScroll > newMaxScroll
        val hitSpanFloor = anchorZoomReady && spanPx.isFinite() && spanPx < safeMinSpan
        if (hitScaleBound || hitScrollBound || hitSpanFloor) {
            beginOrReanchor(
                currentDpPerHour = clampedDp,
                currentScrollYPx = clampedScroll,
                spanPx = spanPx,
                centroidYPx = centroidYPx,
                minSpanPx = safeMinSpan,
                stageTopPadPx = stageTopPadPx,
                density = safeDensity,
            )
        }

        return PinchAnchorSnapshot(
            dpPerHour = clampedDp,
            scrollYPx = clampedScroll,
            maxScrollPx = newMaxScroll,
        )
    }

    private fun clampDpRaw(dp: Float): Float {
        val minDp = if (mode == TimelineMode.DAY) DAY_MIN_DP_PER_HOUR else WEEK_MIN_DP_PER_HOUR
        val maxDp = if (mode == TimelineMode.DAY) DAY_MAX_DP_PER_HOUR else WEEK_MAX_DP_PER_HOUR
        return if (dp.isFinite()) dp.coerceIn(minDp, maxDp) else TimelineLayout.defaultDpPerHour(mode)
    }
}

/**
 * Multi-touch-only pinch zoom modifier designed for vertical calendar timelines (Google Calendar UX).
 *
 * - Single-finger drags and taps are NEVER consumed so native vertical/horizontal scrolling,
 *   flinging, and block clicks work with zero latency or interference.
 * - As soon as 2+ pointers touch the viewport, ALL pointer changes (down, move, up) are consumed
 *   in the `Initial` pass so child scrollables and clickables cannot fight the pinch or misfire a
 *   click on release.
 * - Emits continuous `(spanPx, centroidYPx)` positions with zero deadzone loss and re-anchors
 *   whenever the active pointer set changes (e.g. a 3rd finger touches or lifts).
 */
internal fun Modifier.pinchZoomVertical(
    enabled: Boolean = true,
    onPinchStart: (spanPx: Float, centroidYPx: Float) -> Unit = { _, _ -> },
    onPinchReanchor: (spanPx: Float, centroidYPx: Float) -> Unit = { _, _ -> },
    onPinchMove: (spanPx: Float, centroidYPx: Float) -> Unit,
    onPinchEnd: () -> Unit = {},
): Modifier = composed {
    val currentEnabled by rememberUpdatedState(enabled)
    val currentOnStart by rememberUpdatedState(onPinchStart)
    val currentOnReanchor by rememberUpdatedState(onPinchReanchor)
    val currentOnMove by rememberUpdatedState(onPinchMove)
    val currentOnEnd by rememberUpdatedState(onPinchEnd)

    pointerInput(Unit) {
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            var isPinching = false
            var activePointerIds = LongArray(0)
            var pendingInitialEvent: PointerEvent? = currentEvent

            try {
                while (true) {
                    val event = pendingInitialEvent ?: awaitPointerEvent(pass = PointerEventPass.Initial)
                    pendingInitialEvent = null

                    val changes = event.changes
                    var pressedCount = 0
                    for (i in changes.indices) {
                        if (changes[i].pressed) pressedCount++
                    }

                    if (pressedCount == 0) {
                        if (isPinching) {
                            for (i in changes.indices) {
                                changes[i].consume()
                            }
                        }
                        break
                    }

                    if (currentEnabled && pressedCount >= 2) {
                        var sumX = 0f
                        var sumY = 0f
                        val ids = LongArray(pressedCount)
                        var idx = 0
                        for (i in changes.indices) {
                            val ch = changes[i]
                            if (ch.pressed) {
                                sumX += ch.position.x
                                sumY += ch.position.y
                                ids[idx++] = ch.id.value
                            }
                        }
                        ids.sort()
                        val cx = sumX / pressedCount
                        val cy = sumY / pressedCount

                        var sumDist = 0f
                        for (i in changes.indices) {
                            val ch = changes[i]
                            if (ch.pressed) {
                                sumDist += hypot(ch.position.x - cx, ch.position.y - cy)
                            }
                        }
                        val spanPx = (sumDist / pressedCount) * 2f

                        val samePointers = ids.contentEquals(activePointerIds)
                        if (!isPinching) {
                            isPinching = true
                            activePointerIds = ids
                            if (spanPx.isFinite() && cy.isFinite()) {
                                currentOnStart(spanPx, cy)
                            }
                        } else if (!samePointers) {
                            activePointerIds = ids
                            if (spanPx.isFinite() && cy.isFinite()) {
                                currentOnReanchor(spanPx, cy)
                            }
                        } else {
                            if (spanPx.isFinite() && cy.isFinite()) {
                                currentOnMove(spanPx, cy)
                            }
                        }

                        // Consume all pointer events during multi-touch so child scroll/click
                        // handlers never fight the pinch or misfire a click when fingers lift.
                        for (i in changes.indices) {
                            changes[i].consume()
                        }
                    } else if (isPinching) {
                        // Once one finger lifts during a pinch, consume all remaining movement
                        // and release events until all fingers lift so the calendar never jumps.
                        activePointerIds = LongArray(0)
                        for (i in changes.indices) {
                            changes[i].consume()
                        }
                    }
                }
            } finally {
                if (isPinching) {
                    currentOnEnd()
                }
            }
        }
    }
}
