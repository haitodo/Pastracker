package dev.pastracker.android.ui.timeline

import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.tween
import androidx.compose.foundation.MutatePriority
import androidx.compose.foundation.gestures.ScrollableState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import kotlin.math.max

/**
 * Unified, frame-synchronous vertical scale (`dpPerHour`) and float scroll (`scrollYPx`) state
 * shared by `TimelineDayCanvas` and `TimelineWeekCanvas`.
 *
 * Unlike `ScrollState` + `LaunchedEffect(scrollTo)`, mutations to `dpPerHour` and `scrollYPx`
 * commit atomically inside the same Compose snapshot so the custom blocks `Layout`, grid `Canvas`,
 * and minimap `Canvas` all read matching `(dpPerHour, scrollYPx)` values on the very same frame
 * with zero async lag, zero `maxValue` clamping races, and zero parent recomposition during pinch.
 */
@Stable
internal class TimelineViewportState(
    initialDpPerHour: Float,
    val mode: TimelineMode,
) {
    private val pinchController = PinchAnchorController(mode)

    var dpPerHour by mutableFloatStateOf(TimelineLayout.clampDpPerHour(initialDpPerHour, mode))
        private set

    var scrollYPx by mutableFloatStateOf(0f)
        private set

    var isPinching by mutableStateOf(false)
        private set

    var viewportHeightPx by mutableFloatStateOf(0f)
        private set

    // Non-snapshot field updated synchronously during pinch and layout passes so writing it inside
    // MeasurePolicy never triggers a redundant snapshot invalidation.
    var maxScrollPx: Float = 0f
        private set

    // Extra stage height beyond `visibleHours * dpPerHour` (only > 0 when shifted blocks overflow).
    var measuredOverflowBottomDp: Float = 0f
        private set

    val scrollableState: ScrollableState = ScrollableState { delta ->
        if (isPinching || !delta.isFinite()) return@ScrollableState 0f
        val prev = scrollYPx
        val next = (prev + delta).coerceIn(0f, maxScrollPx)
        scrollYPx = next
        next - prev
    }

    fun updateViewportHeight(heightPx: Float) {
        val safeH = heightPx.coerceAtLeast(0f)
        if (safeH != viewportHeightPx) {
            viewportHeightPx = safeH
        }
    }

    fun computeMaxScrollPx(
        dpPerHour: Float,
        visibleHours: Int,
        topPadPx: Float,
        bottomPadPx: Float,
        density: Float,
        extraBottomOverflowDp: Float = measuredOverflowBottomDp,
    ): Float {
        val safeDensity = if (density > 0f) density else 1f
        val stageBodyDp = max(1, visibleHours) * dpPerHour + extraBottomOverflowDp.coerceAtLeast(0f)
        return (topPadPx + stageBodyDp * safeDensity + bottomPadPx - viewportHeightPx)
            .coerceAtLeast(0f)
    }

    /**
     * Called from the custom blocks `Layout` measure pass once exact shifted block extents are known.
     */
    fun syncMeasuredStageHeight(
        stageHeightDp: Float,
        baseStageHeightDp: Float,
        topPadPx: Float,
        bottomPadPx: Float,
        density: Float,
    ) {
        val safeDensity = if (density > 0f) density else 1f
        measuredOverflowBottomDp = (stageHeightDp - baseStageHeightDp).coerceAtLeast(0f)
        val computedMax = (topPadPx + stageHeightDp * safeDensity + bottomPadPx - viewportHeightPx)
            .coerceAtLeast(0f)
        maxScrollPx = computedMax
        if (!isPinching && scrollYPx > computedMax + 0.5f) {
            scrollYPx = computedMax
        }
    }

    fun beginPinch(
        spanPx: Float,
        centroidYPx: Float,
        minSpanPx: Float,
        topPadPx: Float,
        density: Float,
    ) {
        isPinching = true
        pinchController.beginOrReanchor(
            currentDpPerHour = dpPerHour,
            currentScrollYPx = scrollYPx,
            spanPx = spanPx,
            centroidYPx = centroidYPx,
            minSpanPx = minSpanPx,
            stageTopPadPx = topPadPx,
            density = density,
        )
    }

    fun reanchorPinch(
        spanPx: Float,
        centroidYPx: Float,
        minSpanPx: Float,
        topPadPx: Float,
        density: Float,
    ) {
        pinchController.beginOrReanchor(
            currentDpPerHour = dpPerHour,
            currentScrollYPx = scrollYPx,
            spanPx = spanPx,
            centroidYPx = centroidYPx,
            minSpanPx = minSpanPx,
            stageTopPadPx = topPadPx,
            density = density,
        )
    }

    fun movePinch(
        spanPx: Float,
        centroidYPx: Float,
        minSpanPx: Float,
        topPadPx: Float,
        bottomPadPx: Float,
        visibleHours: Int,
        density: Float,
    ) {
        val snap = pinchController.update(
            currentDpPerHour = dpPerHour,
            currentScrollYPx = scrollYPx,
            spanPx = spanPx,
            centroidYPx = centroidYPx,
            minSpanPx = minSpanPx,
            stageTopPadPx = topPadPx,
            stageBottomPadPx = bottomPadPx,
            visibleHours = visibleHours,
            viewportHeightPx = viewportHeightPx,
            density = density,
            extraBottomOverflowDp = measuredOverflowBottomDp,
        )
        maxScrollPx = snap.maxScrollPx
        Snapshot.withMutableSnapshot {
            dpPerHour = snap.dpPerHour
            scrollYPx = snap.scrollYPx
        }
    }

    fun endPinch(): Float {
        val finalDp = TimelineLayout.clampDpPerHour(dpPerHour, mode)
        Snapshot.withMutableSnapshot {
            dpPerHour = finalDp
            isPinching = false
        }
        return finalDp
    }

    fun setScaleAndScroll(
        newDpPerHour: Float,
        newScrollYPx: Float,
        visibleHours: Int,
        topPadPx: Float,
        bottomPadPx: Float,
        density: Float,
    ) {
        val clampedDp = TimelineLayout.clampDpPerHour(newDpPerHour, mode)
        measuredOverflowBottomDp = 0f
        val nextMax = computeMaxScrollPx(
            dpPerHour = clampedDp,
            visibleHours = visibleHours,
            topPadPx = topPadPx,
            bottomPadPx = bottomPadPx,
            density = density,
            extraBottomOverflowDp = 0f,
        )
        maxScrollPx = nextMax
        Snapshot.withMutableSnapshot {
            dpPerHour = clampedDp
            scrollYPx = newScrollYPx.coerceIn(0f, nextMax)
        }
    }

    fun syncExternalScale(
        newDpPerHour: Float,
        visibleHours: Int,
        topPadPx: Float,
        bottomPadPx: Float,
        density: Float,
    ) {
        val clampedDp = TimelineLayout.clampDpPerHour(newDpPerHour, mode)
        measuredOverflowBottomDp = 0f
        val nextMax = computeMaxScrollPx(
            dpPerHour = clampedDp,
            visibleHours = visibleHours,
            topPadPx = topPadPx,
            bottomPadPx = bottomPadPx,
            density = density,
            extraBottomOverflowDp = 0f,
        )
        maxScrollPx = nextMax
        Snapshot.withMutableSnapshot {
            dpPerHour = clampedDp
            scrollYPx = scrollYPx.coerceIn(0f, nextMax)
        }
    }

    fun snapScrollTo(
        targetPx: Float,
        visibleHours: Int,
        topPadPx: Float,
        bottomPadPx: Float,
        density: Float,
    ) {
        val nextMax = max(
            maxScrollPx,
            computeMaxScrollPx(
                dpPerHour = dpPerHour,
                visibleHours = visibleHours,
                topPadPx = topPadPx,
                bottomPadPx = bottomPadPx,
                density = density,
            ),
        )
        maxScrollPx = nextMax
        scrollYPx = targetPx.coerceIn(0f, nextMax)
    }

    suspend fun cancelActiveScroll() {
        scrollableState.scroll(MutatePriority.PreventUserInput) {
            // Acquiring PreventUserInput immediately cancels any in-progress fling or scroll animation.
        }
    }

    suspend fun animateScrollTo(
        targetPx: Float,
        durationMs: Int = 260,
    ) {
        scrollableState.scroll(MutatePriority.Default) {
            val start = scrollYPx
            val target = targetPx.coerceIn(0f, maxScrollPx)
            var prev = start
            animate(
                initialValue = start,
                targetValue = target,
                animationSpec = tween(durationMillis = durationMs, easing = FastOutSlowInEasing),
            ) { value, _ ->
                val delta = value - prev
                prev = value
                scrollBy(delta)
            }
        }
    }
}

@Composable
internal fun rememberTimelineViewportState(
    initialDpPerHour: Float,
    mode: TimelineMode,
): TimelineViewportState = remember(mode) {
    TimelineViewportState(initialDpPerHour = initialDpPerHour, mode = mode)
}
