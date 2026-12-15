package dev.pastracker.android.ui.timeline

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import kotlin.math.abs

/**
 * Multi-touch-only pinch zoom modifier designed for vertical calendar timelines (Google Calendar UX).
 *
 * - Single-finger drags and taps are NEVER consumed so native `verticalScroll` flinging and block
 *   clicks work with zero latency or interference.
 * - As soon as 2+ pointers touch the viewport, pointer events are intercepted in the `Initial` pass,
 *   emitting continuous `(zoomFactor, centroidYInViewportPx, panYPx)` deltas so the timeline smoothly
 *   expands/contracts around the exact timestamp under the user's fingers.
 */
internal fun Modifier.pinchZoomVertical(
    enabled: Boolean = true,
    onPinchStart: () -> Unit = {},
    onPinchDelta: (zoomFactor: Float, centroidYPx: Float, panYPx: Float) -> Unit,
    onPinchEnd: () -> Unit = {},
): Modifier = composed {
    val currentEnabled by rememberUpdatedState(enabled)
    val currentOnStart by rememberUpdatedState(onPinchStart)
    val currentOnDelta by rememberUpdatedState(onPinchDelta)
    val currentOnEnd by rememberUpdatedState(onPinchEnd)

    pointerInput(Unit) {
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            var isPinching = false

            while (true) {
                val event = awaitPointerEvent(pass = PointerEventPass.Initial)
                val pressed = event.changes.filter { it.pressed }
                if (pressed.isEmpty()) break

                if (currentEnabled && pressed.size >= 2) {
                    if (!isPinching) {
                        isPinching = true
                        currentOnStart()
                    }
                    val zoom = event.calculateZoom()
                    val centroid = event.calculateCentroid(useCurrent = true)
                    val pan = event.calculatePan()

                    if (zoom.isFinite() && zoom > 0f && centroid.y.isFinite()) {
                        if (abs(zoom - 1f) > 0.0015f || abs(pan.y) > 0.5f) {
                            currentOnDelta(zoom, centroid.y, pan.y)
                        }
                    }

                    // Consume multi-touch moves so parent/child verticalScroll does not fight the pinch
                    event.changes.forEach { change ->
                        if (change.positionChanged()) {
                            change.consume()
                        }
                    }
                } else if (isPinching) {
                    // Once one finger lifts during a pinch, consume remaining movement until all
                    // fingers lift so the calendar doesn't abruptly jump-scroll on release.
                    event.changes.forEach { change ->
                        if (change.positionChanged()) {
                            change.consume()
                        }
                    }
                }
            }

            if (isPinching) {
                currentOnEnd()
            }
        }
    }
}
