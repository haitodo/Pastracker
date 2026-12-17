package dev.pastracker.android.ui.timeline

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs

class TimelineLayoutTest {
    private val dayStartMs = 1_700_000_000_000L

    private fun block(
        id: String,
        startMin: Int,
        endMin: Int,
        kind: String = "activity",
        categoryId: String = "work",
        categoryName: String = "仕事・開発",
        categoryColor: String = "#0284C7",
        entityKey: String = "android:com.example.app",
        entityName: String = "Example",
    ): TimelineBlock {
        val s = dayStartMs + startMin * 60_000L
        val e = dayStartMs + endMin * 60_000L
        val dur = ((e - s) / 1000L).toInt().coerceAtLeast(1)
        return TimelineBlock(
            id = id,
            blockKey = id,
            logicalDate = "2026-12-15",
            kind = kind,
            startAt = s,
            endAt = e,
            durationSec = dur,
            startLabel = "%02d:%02d".format(startMin / 60, startMin % 60),
            endLabel = "%02d:%02d".format(endMin / 60, endMin % 60),
            categoryId = categoryId,
            categoryName = categoryName,
            categoryColor = categoryColor,
            title = entityName,
            primaryEntityKey = entityKey,
            primaryEntityName = entityName,
            items = if (kind == "activity") {
                listOf(
                    TimelineBlockEntityItem(
                        entityKey = entityKey,
                        displayName = entityName,
                        categoryId = categoryId,
                        categoryName = categoryName,
                        categoryColor = categoryColor,
                        durationSec = dur,
                        sharePct = 100,
                    ),
                )
            } else {
                emptyList()
            },
        )
    }

    @Test
    fun consolidateAtStandardZoomAndUnpackWhenZoomedIn() {
        val raw = listOf(
            block("b1", 60, 68, categoryId = "work", categoryName = "仕事", categoryColor = "#0284C7", entityKey = "code", entityName = "VS Code"),
            block("b2", 69, 74, categoryId = "social", categoryName = "連絡", categoryColor = "#7C3AED", entityKey = "slack", entityName = "Slack"),
            block("b3", 75, 83, categoryId = "work", categoryName = "仕事", categoryColor = "#0284C7", entityKey = "code", entityName = "VS Code"),
        )

        val consolidated = TimelineLayout.consolidateTimelineBlocks(raw, dpPerHour = 60f, mode = TimelineMode.DAY)
        assertEquals(1, consolidated.size)
        assertTrue(consolidated[0].isConsolidated)
        assertEquals(3, consolidated[0].sourceBlocks.size)
        assertEquals(2, consolidated[0].categoryBreakdown.size)

        val unpacked = TimelineLayout.consolidateTimelineBlocks(raw, dpPerHour = 300f, mode = TimelineMode.DAY)
        assertEquals(3, unpacked.size)
        assertFalse(unpacked[0].isConsolidated)
    }

    @Test
    fun idleBlockActsAsHardConsolidationBoundary() {
        val raw = listOf(
            block("b1", 60, 70),
            block("idle1", 70, 80, kind = "idle", categoryId = "away", categoryName = "離席", entityName = "離席"),
            block("b2", 80, 90),
        )
        val out = TimelineLayout.consolidateTimelineBlocks(raw, dpPerHour = 48f, mode = TimelineMode.DAY)
        assertEquals(3, out.size)
        assertEquals("idle", out[1].kind)
    }

    @Test
    fun zeroOverlapLayoutSeparatesShortAdjacentBurstIntoLanes() {
        val raw = listOf(
            block("b1", 60, 62),
            block("b2", 62, 64),
            block("b3", 64, 66),
        ).map { TimelineLayout.consolidateTimelineBlocks(listOf(it), 300f, TimelineMode.DAY).first() }

        val positioned = TimelineLayout.layoutTimelineBlocks(
            blocks = raw,
            visibleStartMs = dayStartMs,
            visibleEndMs = dayStartMs + 4 * 3_600_000L,
            dpPerHour = 60f,
            options = LayoutOptions(
                minActivityHeightDp = 28f,
                minBreakHeightDp = 14f,
                verticalGapDp = 3f,
                maxLanes = 4,
            ),
        )
        assertEquals(3, positioned.size)
        // Verify zero bounding-box overlap among any pair sharing a lane
        for (i in positioned.indices) {
            for (j in i + 1 until positioned.size) {
                val a = positioned[i]
                val b = positioned[j]
                val horizontalOverlap = a.lane < b.lane + b.colSpan && b.lane < a.lane + a.colSpan
                val verticalOverlap = a.topDp < b.topDp + b.heightDp - 0.1f && b.topDp < a.topDp + a.heightDp - 0.1f
                assertFalse("Blocks ${a.display.id} and ${b.display.id} overlap visually", horizontalOverlap && verticalOverlap)
            }
        }
    }

    @Test
    fun anchoredPinchZoomKeepsCentroidTimestampStationary() {
        val density = 3f
        val topPad = 42f
        val bottomPad = 48f
        val viewportH = 1800f
        val oldDpPerHour = 76f
        val oldScrollPx = 600f
        val centroidY = 900f

        val anchorHoursBefore = (oldScrollPx + centroidY - topPad) / (oldDpPerHour * density)

        val result = TimelineLayout.computeAnchoredPinchZoom(
            currentDpPerHour = oldDpPerHour,
            zoomFactor = 1.5f,
            currentScrollPx = oldScrollPx,
            centroidYInViewportPx = centroidY,
            stageTopPadPx = topPad,
            density = density,
            visibleHours = 16,
            viewportHeightPx = viewportH,
            stageBottomPadPx = bottomPad,
            mode = TimelineMode.DAY,
        )

        assertEquals(114f, result.newDpPerHour, 0.05f)
        val anchorHoursAfter = (result.newScrollPx + centroidY - topPad) / (result.newDpPerHour * density)
        assertTrue(
            "Anchor hour drifted: before=$anchorHoursBefore after=$anchorHoursAfter",
            abs(anchorHoursBefore - anchorHoursAfter) < 0.01f,
        )
    }

    @Test
    fun timeGridMarksRevealSubdivisionsOnZoomIn() {
        val overview = TimelineLayout.computeTimeGridMarks(4, 0, 12, dpPerHour = 26f)
        assertTrue(overview.all { it.level == TimeGridLevel.HOUR })

        val detail = TimelineLayout.computeTimeGridMarks(4, 0, 2, dpPerHour = 280f)
        assertTrue(detail.any { it.level == TimeGridLevel.FIVE })
        assertTrue(detail.any { it.level == TimeGridLevel.QUARTER && it.label != null })
        assertTrue(detail.any { it.level == TimeGridLevel.HALF && it.label != null })
    }

    @Test
    fun emptyTimelineKeepsTheSameClockHoursAcrossCutoffs() {
        assertEquals(VisibleHourRange(8, 21), TimelineLayout.computeActiveHourRange(dayStartMs, emptyList()))
        assertEquals(VisibleHourRange(4, 17), TimelineLayout.computeActiveHourRange(dayStartMs, emptyList(), dayCutoffHour = 4))
    }

    @Test
    fun activeHourRangeTrimsEmptySleepHoursAndKeepsMinimum8Hours() {
        val raw = listOf(block("b1", 6 * 60, 7 * 60 + 30))
        val range = TimelineLayout.computeActiveHourRange(dayStartMs, listOf(raw), nowMs = null)
        assertTrue(range.visibleHours >= 8)
        assertTrue(range.startHourOffset <= 5)
        assertTrue(range.endHourOffset >= 9)
    }

    @Test
    fun findMatchingDisplayBlockTracksSelectionAcrossConsolidation() {
        val raw = listOf(
            block("b1", 60, 68),
            block("b2", 69, 75),
        )
        val consolidated = TimelineLayout.consolidateTimelineBlocks(raw, dpPerHour = 60f, mode = TimelineMode.DAY)
        val unpacked = TimelineLayout.consolidateTimelineBlocks(raw, dpPerHour = 320f, mode = TimelineMode.DAY)

        val matchedConsolidated = TimelineLayout.findMatchingDisplayBlock(consolidated, selectedKey = "b2")
        assertNotNull(matchedConsolidated)
        assertEquals(consolidated[0].blockKey, matchedConsolidated?.blockKey)

        val matchedUnpacked = TimelineLayout.findMatchingDisplayBlock(
            unpacked,
            selectedKey = consolidated[0].blockKey,
            selectedSourceKeys = consolidated[0].sourceBlocks.map { it.blockKey },
        )
        assertNotNull(matchedUnpacked)
        assertEquals("b1", matchedUnpacked?.blockKey)
    }

    @Test
    fun pinchAnchorControllerHandlesSlowContinuousZoomWithoutDriftOrLoss() {
        val controller = PinchAnchorController(TimelineMode.DAY)
        val density = 3f
        val topPad = 42f
        val bottomPad = 72f
        val viewportH = 1800f
        val minSpan = 72f
        var dp = 76f
        var scroll = 600f
        val startSpan = 240f
        val centroidY = 900f
        val expectedAnchorHour = (scroll + centroidY - topPad) / (dp * density)

        controller.beginOrReanchor(
            currentDpPerHour = dp,
            currentScrollYPx = scroll,
            spanPx = startSpan,
            centroidYPx = centroidY,
            minSpanPx = minSpan,
            stageTopPadPx = topPad,
            density = density,
        )

        // 200 tiny 0.3px increments (each delta ~0.00125, smaller than the old 0.0015 deadzone!)
        var span = startSpan
        repeat(200) {
            span += 0.3f
            val snap = controller.update(
                currentDpPerHour = dp,
                currentScrollYPx = scroll,
                spanPx = span,
                centroidYPx = centroidY,
                minSpanPx = minSpan,
                stageTopPadPx = topPad,
                stageBottomPadPx = bottomPad,
                visibleHours = 16,
                viewportHeightPx = viewportH,
                density = density,
            )
            dp = snap.dpPerHour
            scroll = snap.scrollYPx
        }

        val expectedDp = 76f * (span / startSpan) // 76 * (300 / 240) = 95f
        assertEquals(expectedDp, dp, 0.05f)
        val actualAnchorHour = (scroll + centroidY - topPad) / (dp * density)
        assertTrue(
            "Anchor hour drifted after 200 tiny pinch updates: expected=$expectedAnchorHour actual=$actualAnchorHour",
            abs(expectedAnchorHour - actualAnchorHour) < 0.002f,
        )
    }

    @Test
    fun pinchAnchorControllerSimultaneousZoomAndPanKeepsAnchorUnderMovingCentroid() {
        val controller = PinchAnchorController(TimelineMode.DAY)
        val density = 3f
        val topPad = 42f
        val bottomPad = 72f
        val viewportH = 1800f
        val minSpan = 72f
        var dp = 80f
        var scroll = 700f
        val startCentroidY = 850f
        val expectedAnchorHour = (scroll + startCentroidY - topPad) / (dp * density)

        controller.beginOrReanchor(dp, scroll, spanPx = 200f, centroidYPx = startCentroidY, minSpanPx = minSpan, stageTopPadPx = topPad, density = density)

        val snap = controller.update(
            currentDpPerHour = dp,
            currentScrollYPx = scroll,
            spanPx = 350f,
            centroidYPx = 970f, // Fingers moved 120px downward while spreading 1.75x
            minSpanPx = minSpan,
            stageTopPadPx = topPad,
            stageBottomPadPx = bottomPad,
            visibleHours = 16,
            viewportHeightPx = viewportH,
            density = density,
        )

        assertEquals(140f, snap.dpPerHour, 0.05f)
        val anchorScreenY = topPad + expectedAnchorHour * (snap.dpPerHour * density) - snap.scrollYPx
        assertEquals(970f, anchorScreenY, 0.25f)
    }

    @Test
    fun pinchAnchorControllerReanchorsAtMaxBoundForImmediateReversal() {
        val controller = PinchAnchorController(TimelineMode.DAY)
        val density = 3f
        val topPad = 42f
        val bottomPad = 72f
        val viewportH = 1800f
        val minSpan = 72f
        var dp = 360f
        var scroll = 2000f

        controller.beginOrReanchor(dp, scroll, spanPx = 200f, centroidYPx = 900f, minSpanPx = minSpan, stageTopPadPx = topPad, density = density)

        // Over-spread well past DAY_MAX_DP_PER_HOUR (420f)
        val clamped = controller.update(dp, scroll, spanPx = 400f, centroidYPx = 900f, minSpanPx = minSpan, stageTopPadPx = topPad, stageBottomPadPx = bottomPad, visibleHours = 16, viewportHeightPx = viewportH, density = density)
        assertEquals(DAY_MAX_DP_PER_HOUR, clamped.dpPerHour, 0.01f)
        dp = clamped.dpPerHour
        scroll = clamped.scrollYPx

        // Immediately pinch back by 5% (400 -> 380): must respond on the very first reverse frame
        val reversed = controller.update(dp, scroll, spanPx = 380f, centroidYPx = 900f, minSpanPx = minSpan, stageTopPadPx = topPad, stageBottomPadPx = bottomPad, visibleHours = 16, viewportHeightPx = viewportH, density = density)
        assertEquals(DAY_MAX_DP_PER_HOUR * (380f / 400f), reversed.dpPerHour, 0.1f)
    }

    @Test
    fun pinchAnchorControllerGuardsTinySpanAndTopPaddingWithoutJump() {
        val controller = PinchAnchorController(TimelineMode.DAY)
        val density = 3f
        val topPad = 42f
        val bottomPad = 72f
        val viewportH = 1800f
        val minSpan = 72f

        // Start with fingers very close (< minSpan) inside the top padding area
        controller.beginOrReanchor(currentDpPerHour = 76f, currentScrollYPx = 0f, spanPx = 20f, centroidYPx = 20f, minSpanPx = minSpan, stageTopPadPx = topPad, density = density)

        // Jitter while still < minSpan must NOT cause scale explosion or scroll jump
        val tinyJitter = controller.update(76f, 0f, spanPx = 40f, centroidYPx = 20f, minSpanPx = minSpan, stageTopPadPx = topPad, stageBottomPadPx = bottomPad, visibleHours = 16, viewportHeightPx = viewportH, density = density)
        assertEquals(76f, tinyJitter.dpPerHour, 0.01f)
        assertEquals(0f, tinyJitter.scrollYPx, 0.01f)

        // Crossing minSpan establishes zoom cleanly without jumping
        val crossed = controller.update(tinyJitter.dpPerHour, tinyJitter.scrollYPx, spanPx = 80f, centroidYPx = 20f, minSpanPx = minSpan, stageTopPadPx = topPad, stageBottomPadPx = bottomPad, visibleHours = 16, viewportHeightPx = viewportH, density = density)
        assertEquals(76f, crossed.dpPerHour, 0.01f)

        // Subsequent spread scales smoothly from the 80px anchor
        val spread = controller.update(crossed.dpPerHour, crossed.scrollYPx, spanPx = 160f, centroidYPx = 20f, minSpanPx = minSpan, stageTopPadPx = topPad, stageBottomPadPx = bottomPad, visibleHours = 16, viewportHeightPx = viewportH, density = density)
        assertEquals(152f, spread.dpPerHour, 0.05f)
    }
}
