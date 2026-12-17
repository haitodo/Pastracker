package dev.pastracker.android.ui.timeline

import dev.pastracker.android.PastrackerApplication
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

enum class TimelineMode { DAY, WEEK }

enum class TimeGridLevel { HOUR, HALF, QUARTER, FIVE }

const val DAY_DEFAULT_DP_PER_HOUR = 76f
const val DAY_MIN_DP_PER_HOUR = 24f
const val DAY_MAX_DP_PER_HOUR = 420f

const val WEEK_DEFAULT_DP_PER_HOUR = 60f
const val WEEK_MIN_DP_PER_HOUR = 24f
const val WEEK_MAX_DP_PER_HOUR = 240f

data class CategorySegment(
    val categoryId: String,
    val categoryName: String,
    val categoryColor: String,
    val durationSec: Int,
    val sharePct: Int,
)

data class ChronologicalRibbonSegment(
    val startAt: Long,
    val endAt: Long,
    val color: String,
    val categoryId: String,
    val label: String,
)

data class DisplayTimelineBlock(
    val block: TimelineBlock,
    val sourceBlocks: List<TimelineBlock>,
    val isConsolidated: Boolean,
    val categoryBreakdown: List<CategorySegment>,
    val chronologicalSegments: List<ChronologicalRibbonSegment>,
) {
    val id: String get() = block.id
    val blockKey: String get() = block.blockKey
    val kind: String get() = block.kind
    val startAt: Long get() = block.startAt
    val endAt: Long get() = block.endAt
    val durationSec: Int get() = block.durationSec
}

data class PositionedTimelineBlock(
    val display: DisplayTimelineBlock,
    val trueTopDp: Float,
    val topDp: Float,
    val heightDp: Float,
    val lane: Int,
    val colSpan: Int,
    val totalCols: Int,
    val isShort: Boolean,
    val isShifted: Boolean,
)

data class VisibleHourRange(
    val startHourOffset: Int, // 0..23 relative to dayCutoffHour
    val endHourOffset: Int,   // 1..24 relative to dayCutoffHour
) {
    val visibleHours: Int get() = max(1, endHourOffset - startHourOffset)
}

data class TimeGridMark(
    val key: String,
    val offsetMin: Int,
    val offsetDp: Float,
    val label: String?,
    val isNextDay: Boolean,
    val level: TimeGridLevel,
)

data class LayoutOptions(
    val minActivityHeightDp: Float,
    val minBreakHeightDp: Float,
    val verticalGapDp: Float,
    val maxLanes: Int,
    val preferExactHeightBeforeSplit: Boolean = false,
)

data class DayTopAppSummary(
    val entityKey: String,
    val displayName: String,
    val entityType: String,
    val browserFamily: String?,
    val brandColor: String,
    val categoryColor: String,
    val durationSec: Int,
    val sharePct: Int,
)

data class PinchZoomResult(
    val newDpPerHour: Float,
    val newScrollPx: Float,
    val anchorRelMs: Long,
)

data class ChronologicalEntry(
    val id: String,
    val timestamp: Long,
    val timeLabel: String,
    val durationSec: Int?, // null => instant visit
    val entityKey: String,
    val displayName: String,
    val entityType: String,
    val browserFamily: String?,
    val brandColor: String,
    val detailTitle: String?,
    val url: String?,
    val device: String?,
    val isVisit: Boolean,
)

object TimelineLayout {
    private val clockFormatter = DateTimeFormatter.ofPattern("HH:mm", Locale.JAPAN)

    fun clampDpPerHour(dpPerHour: Float, mode: TimelineMode): Float {
        val minVal = if (mode == TimelineMode.DAY) DAY_MIN_DP_PER_HOUR else WEEK_MIN_DP_PER_HOUR
        val maxVal = if (mode == TimelineMode.DAY) DAY_MAX_DP_PER_HOUR else WEEK_MAX_DP_PER_HOUR
        val rounded = (dpPerHour * 100f).roundToInt() / 100f
        return rounded.coerceIn(minVal, maxVal)
    }

    fun defaultDpPerHour(mode: TimelineMode): Float =
        if (mode == TimelineMode.DAY) DAY_DEFAULT_DP_PER_HOUR else WEEK_DEFAULT_DP_PER_HOUR

    fun computeFitDpPerHour(
        viewportHeightDp: Float,
        visibleHours: Int,
        verticalPaddingDp: Float,
        mode: TimelineMode,
    ): Float {
        val fallback = if (mode == TimelineMode.DAY) 36f else 34f
        if (!viewportHeightDp.isFinite() || viewportHeightDp <= verticalPaddingDp + 40f) {
            return fallback
        }
        val usable = max(120f, viewportHeightDp - verticalPaddingDp)
        val raw = usable / max(1, visibleHours)
        return clampDpPerHour(raw, mode)
    }

    /**
     * Google Calendar-style vertical pinch zoom calculation keeping the exact timestamp under the
     * user's pinch centroid stationary in the viewport while scaling `dpPerHour`.
     */
    fun computeAnchoredPinchZoom(
        currentDpPerHour: Float,
        zoomFactor: Float,
        currentScrollPx: Float,
        centroidYInViewportPx: Float,
        stageTopPadPx: Float,
        density: Float,
        visibleHours: Int,
        viewportHeightPx: Float,
        stageBottomPadPx: Float,
        mode: TimelineMode,
    ): PinchZoomResult {
        val safeDensity = if (density > 0f) density else 1f
        val safeCurrent = clampDpPerHour(currentDpPerHour, mode)
        val clampedFactor = zoomFactor.coerceIn(0.5f, 2.0f)
        val nextDpPerHour = clampDpPerHour(safeCurrent * clampedFactor, mode)

        val oldPxPerHour = safeCurrent * safeDensity
        val newPxPerHour = nextDpPerHour * safeDensity

        val contentYPx = (currentScrollPx + centroidYInViewportPx - stageTopPadPx).coerceAtLeast(0f)
        val anchorHours = contentYPx / oldPxPerHour
        val anchorRelMs = (anchorHours * 3_600_000.0).toLong()

        val newAnchorYPx = stageTopPadPx + anchorHours * newPxPerHour
        val newStageHeightPx = stageTopPadPx + visibleHours * newPxPerHour + stageBottomPadPx
        val maxScrollPx = (newStageHeightPx - viewportHeightPx).coerceAtLeast(0f)
        val newScrollPx = (newAnchorYPx - centroidYInViewportPx).coerceIn(0f, maxScrollPx)

        return PinchZoomResult(
            newDpPerHour = nextDpPerHour,
            newScrollPx = newScrollPx,
            anchorRelMs = anchorRelMs,
        )
    }

    fun computeTimeGridMarks(
        dayCutoffHour: Int,
        startHourOffset: Int,
        endHourOffset: Int,
        dpPerHour: Float,
    ): List<TimeGridMark> {
        val marks = ArrayList<TimeGridMark>()
        val dpPerMin = dpPerHour / 60f
        val showHalf = dpPerHour >= 44f
        val labelHalf = dpPerHour >= 120f
        val showQuarter = dpPerHour >= 120f
        val labelQuarter = dpPerHour >= 240f
        val showFive = dpPerHour >= 260f
        val sparseHourLabels = dpPerHour < 30f

        for (h in startHourOffset..endHourOffset) {
            val relMin = (h - startHourOffset) * 60
            val rawHour = dayCutoffHour + h
            val clockHour = rawHour % 24
            val isNextDay = rawHour >= 24
            val shouldLabelHour =
                !sparseHourLabels || h == startHourOffset || h == endHourOffset || clockHour % 2 == 0

            marks.add(
                TimeGridMark(
                    key = "h:$h",
                    offsetMin = relMin,
                    offsetDp = relMin * dpPerMin,
                    label = if (shouldLabelHour) "%02d:00".format(clockHour) else null,
                    isNextDay = isNextDay,
                    level = TimeGridLevel.HOUR,
                ),
            )

            if (h == endHourOffset) continue

            when {
                showFive -> {
                    var m = 5
                    while (m < 60) {
                        val isHalf = m == 30
                        val isQuarter = m == 15 || m == 45
                        val level = when {
                            isHalf -> TimeGridLevel.HALF
                            isQuarter -> TimeGridLevel.QUARTER
                            else -> TimeGridLevel.FIVE
                        }
                        val label = if (isHalf || (isQuarter && labelQuarter)) {
                            "%02d:%02d".format(clockHour, m)
                        } else null
                        marks.add(
                            TimeGridMark(
                                key = "m:$h:$m",
                                offsetMin = relMin + m,
                                offsetDp = (relMin + m) * dpPerMin,
                                label = label,
                                isNextDay = isNextDay,
                                level = level,
                            ),
                        )
                        m += 5
                    }
                }
                showQuarter -> {
                    for (m in intArrayOf(15, 30, 45)) {
                        val isHalf = m == 30
                        val label = if ((isHalf && labelHalf) || (!isHalf && labelQuarter)) {
                            "%02d:%02d".format(clockHour, m)
                        } else null
                        marks.add(
                            TimeGridMark(
                                key = "m:$h:$m",
                                offsetMin = relMin + m,
                                offsetDp = (relMin + m) * dpPerMin,
                                label = label,
                                isNextDay = isNextDay,
                                level = if (isHalf) TimeGridLevel.HALF else TimeGridLevel.QUARTER,
                            ),
                        )
                    }
                }
                showHalf -> {
                    marks.add(
                        TimeGridMark(
                            key = "m:$h:30",
                            offsetMin = relMin + 30,
                            offsetDp = (relMin + 30) * dpPerMin,
                            label = if (labelHalf) "%02d:30".format(clockHour) else null,
                            isNextDay = isNextDay,
                            level = TimeGridLevel.HALF,
                        ),
                    )
                }
            }
        }
        return marks
    }

    fun formatTimeClock(ms: Long, timeZone: String): String {
        return runCatching {
            val zone = ZoneId.of(timeZone)
            Instant.ofEpochMilli(ms).atZone(zone).format(clockFormatter)
        }.getOrElse {
            Instant.ofEpochMilli(ms).atZone(ZoneId.of("Asia/Tokyo")).format(clockFormatter)
        }
    }

    fun computeActiveHourRange(
        dayStartMs: Long,
        blocksList: List<List<TimelineBlock>>,
        nowMs: Long? = null,
        dayCutoffHour: Int = PastrackerApplication.DEFAULT_DAY_CUTOFF_HOUR,
    ): VisibleHourRange {
        var minMin = Double.POSITIVE_INFINITY
        var maxMin = Double.NEGATIVE_INFINITY

        for (blocks in blocksList) {
            for (b in blocks) {
                if (b.kind != "activity") continue
                val sm = (b.startAt - dayStartMs) / 60_000.0
                val em = (b.endAt - dayStartMs) / 60_000.0
                if (em > sm) {
                    if (sm < minMin) minMin = sm
                    if (em > maxMin) maxMin = em
                }
            }
        }

        if (nowMs != null) {
            val nowRel = (nowMs - dayStartMs) / 60_000.0
            if (nowRel in 0.0..1440.0) {
                if (!minMin.isFinite()) {
                    minMin = max(0.0, nowRel - 360.0)
                    maxMin = min(1440.0, nowRel + 120.0)
                } else {
                    maxMin = max(maxMin, nowRel + 30.0)
                }
            }
        }

        if (!minMin.isFinite() || !maxMin.isFinite()) {
            // Keep the empty timeline at 08:00–21:00 in local time.
            return VisibleHourRange(max(0, 8 - dayCutoffHour), 21 - dayCutoffHour)
        }

        var startHour = max(0, floor(minMin / 60.0).toInt() - 1)
        var endHour = min(24, ceil(maxMin / 60.0).toInt() + 1)
        if (endHour - startHour < 8) {
            val deficit = 8 - (endHour - startHour)
            startHour = max(0, startHour - deficit / 2)
            endHour = min(24, startHour + 8)
            startHour = max(0, endHour - 8)
        }
        return VisibleHourRange(startHourOffset = startHour, endHourOffset = endHour)
    }

    private fun consolidationThresholdDp(dpPerHour: Float, mode: TimelineMode): Float {
        if (mode == TimelineMode.WEEK) {
            return when {
                dpPerHour >= 190f -> 0f
                dpPerHour >= 120f -> 18f
                dpPerHour >= 48f -> 24f
                else -> 28f
            }
        }
        return when {
            dpPerHour >= 280f -> 0f
            dpPerHour >= 180f -> 14f
            dpPerHour >= 110f -> 18f
            dpPerHour >= 52f -> 22f
            else -> 26f
        }
    }

    private fun buildCategoryBreakdown(sourceBlocks: List<TimelineBlock>): List<CategorySegment> {
        data class Acc(val name: String, val color: String, var durationSec: Int)
        val map = LinkedHashMap<String, Acc>()
        var total = 0

        for (blk in sourceBlocks) {
            if (blk.items.isNotEmpty()) {
                for (it in blk.items) {
                    val dur = max(1, it.durationSec)
                    total += dur
                    val catId = it.categoryId.ifBlank { blk.categoryId }
                    val catName = it.categoryName.ifBlank { blk.categoryName }
                    val catColor = it.categoryColor.ifBlank { blk.categoryColor }
                    val cur = map[catId]
                    if (cur != null) {
                        cur.durationSec += dur
                    } else {
                        map[catId] = Acc(catName, catColor, dur)
                    }
                }
            } else {
                val dur = max(1, blk.durationSec)
                total += dur
                val cur = map[blk.categoryId]
                if (cur != null) {
                    cur.durationSec += dur
                } else {
                    map[blk.categoryId] = Acc(blk.categoryName, blk.categoryColor, dur)
                }
            }
        }

        val denom = max(1, total).toDouble()
        return map.entries
            .map { (catId, acc) ->
                CategorySegment(
                    categoryId = catId,
                    categoryName = acc.name,
                    categoryColor = acc.color,
                    durationSec = acc.durationSec,
                    sharePct = max(1, ((acc.durationSec / denom) * 100.0).roundToInt()),
                )
            }
            .sortedByDescending { it.durationSec }
    }

    private fun wrapSingleBlock(block: TimelineBlock): DisplayTimelineBlock {
        val breakdown = if (block.kind == "activity") {
            buildCategoryBreakdown(listOf(block))
        } else {
            listOf(
                CategorySegment(
                    categoryId = block.categoryId,
                    categoryName = block.categoryName,
                    categoryColor = block.categoryColor,
                    durationSec = block.durationSec,
                    sharePct = 100,
                ),
            )
        }
        return DisplayTimelineBlock(
            block = block,
            sourceBlocks = listOf(block),
            isConsolidated = false,
            categoryBreakdown = breakdown,
            chronologicalSegments = listOf(
                ChronologicalRibbonSegment(
                    startAt = block.startAt,
                    endAt = block.endAt,
                    color = block.categoryColor,
                    categoryId = block.categoryId,
                    label = block.primaryEntityName.ifBlank { block.categoryName },
                ),
            ),
        )
    }

    private fun mergeSourceBlocks(sourceBlocks: List<TimelineBlock>): DisplayTimelineBlock {
        if (sourceBlocks.size == 1) return wrapSingleBlock(sourceBlocks[0])

        val ordered = sourceBlocks.sortedWith(compareBy<TimelineBlock> { it.startAt }.thenBy { it.endAt })
        val first = ordered[0]
        var endBlock = first
        var maxEnd = first.endAt
        var totalDurSec = 0
        var switchCount = 0
        var isCurrent = false

        val deviceSet = LinkedHashSet<String>()
        data class ItemAcc(
            var item: TimelineBlockEntityItem,
            var durationSec: Int,
            var sessionCount: Int,
            val devices: LinkedHashSet<String>,
        )
        val itemMap = LinkedHashMap<String, ItemAcc>()
        val allSteps = ArrayList<TimelineBlockStep>()
        val visitMap = LinkedHashMap<String, WebVisitItem>()
        val chronoSegments = ArrayList<ChronologicalRibbonSegment>(ordered.size)
        var prevLastEntity: String? = null

        for (blk in ordered) {
            if (blk.endAt >= maxEnd) {
                maxEnd = blk.endAt
                endBlock = blk
            }
            totalDurSec += blk.durationSec
            switchCount += blk.switchCount
            isCurrent = isCurrent || blk.isCurrent
            deviceSet.addAll(blk.devices)

            if (blk.steps.isNotEmpty()) {
                if (prevLastEntity != null && prevLastEntity != blk.steps[0].entityKey) {
                    switchCount += 1
                }
                prevLastEntity = blk.steps.last().entityKey
                allSteps.addAll(blk.steps)
            } else if (!blk.primaryEntityKey.isNullOrBlank()) {
                if (prevLastEntity != null && prevLastEntity != blk.primaryEntityKey) {
                    switchCount += 1
                }
                prevLastEntity = blk.primaryEntityKey
            }

            for (v in blk.visits) {
                if (!visitMap.containsKey(v.recordId)) {
                    visitMap[v.recordId] = v
                }
            }

            for (it in blk.items) {
                val existing = itemMap[it.entityKey]
                if (existing != null) {
                    existing.durationSec += it.durationSec
                    existing.sessionCount += max(1, it.sessionCount)
                    existing.devices.addAll(it.devices)
                    if (existing.item.detailTitle == null && it.detailTitle != null) {
                        existing.item = existing.item.copy(detailTitle = it.detailTitle)
                    }
                    if (existing.item.url == null && it.url != null) {
                        existing.item = existing.item.copy(url = it.url)
                    }
                } else {
                    itemMap[it.entityKey] = ItemAcc(
                        item = it,
                        durationSec = it.durationSec,
                        sessionCount = max(1, it.sessionCount),
                        devices = LinkedHashSet(it.devices),
                    )
                }
            }

            chronoSegments.add(
                ChronologicalRibbonSegment(
                    startAt = blk.startAt,
                    endAt = blk.endAt,
                    color = blk.categoryColor,
                    categoryId = blk.categoryId,
                    label = blk.primaryEntityName.ifBlank { blk.categoryName },
                ),
            )
        }

        val totalItemSec = max(1, itemMap.values.sumOf { it.durationSec }).toDouble()
        val mergedItems = itemMap.values
            .map { acc ->
                acc.item.copy(
                    durationSec = acc.durationSec,
                    sharePct = ((acc.durationSec / totalItemSec) * 100.0).roundToInt(),
                    sessionCount = acc.sessionCount,
                    devices = acc.devices.sorted(),
                )
            }
            .sortedByDescending { it.durationSec }

        allSteps.sortWith(compareBy<TimelineBlockStep> { it.startAt }.thenBy { it.endAt })
        val mergedVisits = visitMap.values.sortedBy { it.visitedAt }

        val breakdown = buildCategoryBreakdown(ordered)
        val dominantCat = breakdown.firstOrNull() ?: CategorySegment(
            categoryId = first.categoryId,
            categoryName = first.categoryName,
            categoryColor = first.categoryColor,
            durationSec = totalDurSec,
            sharePct = 100,
        )

        val primary = mergedItems.getOrNull(0)
        val secondary = mergedItems.getOrNull(1)
        val consolidatedKey = "consolidated:${first.blockKey}..${endBlock.blockKey}"

        val mergedBlock = TimelineBlock(
            id = consolidatedKey,
            blockKey = consolidatedKey,
            logicalDate = first.logicalDate,
            kind = "activity",
            startAt = first.startAt,
            endAt = maxEnd,
            durationSec = max(1, totalDurSec),
            startLabel = first.startLabel,
            endLabel = endBlock.endLabel,
            categoryId = dominantCat.categoryId,
            categoryName = dominantCat.categoryName,
            categoryColor = dominantCat.categoryColor,
            title = when {
                primary != null && secondary != null -> "${primary.displayName}・${secondary.displayName}"
                primary != null -> primary.displayName
                else -> dominantCat.categoryName
            },
            primaryEntityKey = primary?.entityKey ?: first.primaryEntityKey,
            primaryEntityName = primary?.displayName ?: first.primaryEntityName,
            primaryBrandColor = primary?.brandColor ?: dominantCat.categoryColor,
            secondaryEntityName = secondary?.displayName,
            devices = deviceSet.sorted(),
            isCurrent = isCurrent,
            switchCount = switchCount,
            items = mergedItems,
            visits = mergedVisits,
            steps = allSteps,
        )

        return DisplayTimelineBlock(
            block = mergedBlock,
            sourceBlocks = ordered,
            isConsolidated = true,
            categoryBreakdown = breakdown,
            chronologicalSegments = chronoSegments,
        )
    }

    private fun dominantCategoryOf(group: List<TimelineBlock>): String {
        if (group.size == 1) return group[0].categoryId
        val totals = HashMap<String, Int>()
        var bestId = group[0].categoryId
        var bestSec = -1
        for (blk in group) {
            val next = (totals[blk.categoryId] ?: 0) + blk.durationSec
            totals[blk.categoryId] = next
            if (next > bestSec) {
                bestSec = next
                bestId = blk.categoryId
            }
        }
        return bestId
    }

    /**
     * Zoom-Linked Adaptive Visual Consolidation — mirrors Windows `consolidateTimelineBlocks`.
     */
    fun consolidateTimelineBlocks(
        blocks: List<TimelineBlock>,
        dpPerHour: Float,
        mode: TimelineMode,
        mutedCategories: Set<String> = emptySet(),
    ): List<DisplayTimelineBlock> {
        if (blocks.isEmpty()) return emptyList()

        val thresholdDp = consolidationThresholdDp(dpPerHour, mode)
        if (thresholdDp <= 0f) {
            return blocks.map(::wrapSingleBlock)
        }

        val maxGapMs = when {
            dpPerHour < 45f -> 6L * 60_000L
            dpPerHour >= 160f -> 90_000L
            else -> 3L * 60_000L
        }
        val softMaxSpanMs = when (mode) {
            TimelineMode.WEEK -> if (dpPerHour < 42f) 210L * 60_000L else 180L * 60_000L
            TimelineMode.DAY -> if (dpPerHour < 42f) 210L * 60_000L else 150L * 60_000L
        }
        val crossCatAbsorbMaxMs = if (mode == TimelineMode.WEEK) 25L * 60_000L else 20L * 60_000L

        val sorted = blocks.sortedWith(compareBy<TimelineBlock> { it.startAt }.thenBy { it.endAt })
        val result = ArrayList<DisplayTimelineBlock>()
        var acc = ArrayList<TimelineBlock>()
        var accStart = 0L
        var accEnd = 0L

        fun flushAcc() {
            if (acc.isEmpty()) return
            result.add(mergeSourceBlocks(acc))
            acc = ArrayList()
        }

        for (i in sorted.indices) {
            val cur = sorted[i]
            if (cur.kind != "activity") {
                flushAcc()
                result.add(wrapSingleBlock(cur))
                continue
            }

            if (acc.isEmpty()) {
                acc.add(cur)
                accStart = cur.startAt
                accEnd = cur.endAt
                continue
            }

            val accMuted = mutedCategories.contains(dominantCategoryOf(acc))
            val curMuted = mutedCategories.contains(cur.categoryId)
            val gap = cur.startAt - accEnd
            val overlaps = cur.startAt < accEnd
            val combinedSpan = max(accEnd, cur.endAt) - accStart
            val accDurMs = max(0L, accEnd - accStart)
            val curDurMs = max(0L, cur.endAt - cur.startAt)
            val accRawH = (accDurMs / 3_600_000.0).toFloat() * dpPerHour
            val curRawH = (curDurMs / 3_600_000.0).toFloat() * dpPerHour
            val sameDominantCat = dominantCategoryOf(acc) == cur.categoryId

            var shouldMerge = false
            if (accMuted == curMuted && gap <= maxGapMs && combinedSpan <= softMaxSpanMs) {
                if (overlaps || sameDominantCat) {
                    shouldMerge = true
                } else if (accRawH < thresholdDp && accDurMs <= crossCatAbsorbMaxMs && curDurMs <= crossCatAbsorbMaxMs) {
                    shouldMerge = true
                } else if (accRawH < thresholdDp && accDurMs <= crossCatAbsorbMaxMs && curRawH >= thresholdDp) {
                    shouldMerge = gap <= 60_000L
                } else if (curRawH < thresholdDp && curDurMs <= crossCatAbsorbMaxMs) {
                    val next = sorted.getOrNull(i + 1)
                    val belongsToNext = next != null &&
                        next.kind == "activity" &&
                        next.categoryId == cur.categoryId &&
                        next.startAt - cur.endAt <= maxGapMs &&
                        ((next.endAt - next.startAt) / 3_600_000.0).toFloat() * dpPerHour >= thresholdDp
                    if (!belongsToNext) {
                        shouldMerge = true
                    }
                }
            }

            if (shouldMerge) {
                acc.add(cur)
                accEnd = max(accEnd, cur.endAt)
            } else {
                flushAcc()
                acc.add(cur)
                accStart = cur.startAt
                accEnd = cur.endAt
            }
        }

        flushAcc()
        return result
    }

    /**
     * Deterministic Zero-Overlap Layout Solver — mirrors Windows `layoutTimelineBlocks`.
     */
    fun layoutTimelineBlocks(
        blocks: List<DisplayTimelineBlock>,
        visibleStartMs: Long,
        visibleEndMs: Long,
        dpPerHour: Float,
        options: LayoutOptions,
    ): List<PositionedTimelineBlock> {
        val dpPerMin = dpPerHour / 60f
        val stageHeight = ((visibleEndMs - visibleStartMs) / 60_000.0).toFloat() * dpPerMin

        val visible = blocks
            .filter { it.endAt > visibleStartMs && it.startAt < visibleEndMs }
            .sortedWith(
                compareBy<DisplayTimelineBlock> { it.startAt }
                    .thenByDescending { it.endAt - it.startAt },
            )

        if (visible.isEmpty()) return emptyList()

        data class RawItem(val display: DisplayTimelineBlock, val trueTop: Float, val rawH: Float)
        val rawItems = visible.map { d ->
            val cs = max(visibleStartMs, d.startAt)
            val ce = min(visibleEndMs, d.endAt)
            val trueTop = ((cs - visibleStartMs) / 60_000.0).toFloat() * dpPerMin
            val rawH = ((ce - cs) / 60_000.0).toFloat() * dpPerMin
            RawItem(d, trueTop, rawH)
        }

        data class Placed(
            val display: DisplayTimelineBlock,
            val trueTop: Float,
            val top: Float,
            val height: Float,
            val bottom: Float,
            val lane: Int,
            val isShort: Boolean,
            val isShifted: Boolean,
        )

        val laneBottoms = ArrayList<Float>()
        val placed = ArrayList<Placed>(rawItems.size)
        val gap = options.verticalGapDp

        for (i in rawItems.indices) {
            val (display, trueTop, rawH) = rawItems[i]
            val isBreak = display.kind != "activity"
            val nextTrueTop = if (i + 1 < rawItems.size) rawItems[i + 1].trueTop else stageHeight
            val headroom = max(0f, nextTrueTop - trueTop - gap)

            var height = when {
                isBreak -> {
                    val target = max(options.minBreakHeightDp, rawH - gap)
                    max(6f, min(target, max(rawH - gap, headroom)))
                }
                options.preferExactHeightBeforeSplit -> {
                    val desired = max(options.minActivityHeightDp, rawH - gap)
                    if (headroom >= options.minActivityHeightDp) {
                        desired
                    } else {
                        max(14f, min(desired, max(rawH - gap, 15f)))
                    }
                }
                else -> {
                    val desired = max(options.minActivityHeightDp, rawH - gap)
                    if (headroom >= 20f && headroom < desired) {
                        max(20f, headroom)
                    } else {
                        desired
                    }
                }
            }

            if (trueTop + height > stageHeight) {
                height = max(10f, stageHeight - trueTop)
            }

            var chosenLane = -1
            for (c in laneBottoms.indices) {
                if (laneBottoms[c] <= trueTop + 0.25f) {
                    chosenLane = c
                    break
                }
            }

            var placedTop = trueTop
            var isShifted = false

            if (chosenLane != -1) {
                laneBottoms[chosenLane] = placedTop + height + gap
            } else if (laneBottoms.size < options.maxLanes) {
                chosenLane = laneBottoms.size
                laneBottoms.add(placedTop + height + gap)
            } else {
                var bestLane = 0
                var minBottom = laneBottoms[0]
                for (c in 1 until laneBottoms.size) {
                    if (laneBottoms[c] < minBottom) {
                        minBottom = laneBottoms[c]
                        bestLane = c
                    }
                }
                chosenLane = bestLane
                placedTop = max(trueTop, minBottom)
                isShifted = placedTop - trueTop > 1f
                if (isShifted && !isBreak && rawH >= options.minActivityHeightDp + 12f) {
                    val trueBottom = trueTop + max(options.minActivityHeightDp, rawH - gap)
                    height = max(options.minActivityHeightDp, trueBottom - placedTop)
                }
                laneBottoms[chosenLane] = placedTop + height + gap
            }

            placed.add(
                Placed(
                    display = display,
                    trueTop = trueTop,
                    top = placedTop,
                    height = height,
                    bottom = placedTop + height + gap,
                    lane = chosenLane,
                    isShort = height < 34f || rawH < 24f,
                    isShifted = isShifted,
                ),
            )
        }

        val visited = BooleanArray(placed.size)
        val result = ArrayList<PositionedTimelineBlock>(placed.size)

        for (i in placed.indices) {
            if (visited[i]) continue
            val cluster = ArrayList<Placed>()
            cluster.add(placed[i])
            visited[i] = true

            var expanded = true
            while (expanded) {
                expanded = false
                for (j in placed.indices) {
                    if (visited[j]) continue
                    val cand = placed[j]
                    if (cluster.any { m -> cand.top < m.bottom - 0.25f && cand.bottom > m.top + 0.25f }) {
                        cluster.add(cand)
                        visited[j] = true
                        expanded = true
                    }
                }
            }

            val totalCols = (cluster.maxOfOrNull { it.lane } ?: 0) + 1
            for (item in cluster) {
                var colSpan = 1
                for (nextLane in (item.lane + 1) until totalCols) {
                    val blocked = cluster.any { other ->
                        other !== item &&
                            other.lane == nextLane &&
                            other.top < item.bottom - 0.5f &&
                            other.bottom > item.top + 0.5f
                    }
                    if (blocked) break
                    colSpan += 1
                }
                result.add(
                    PositionedTimelineBlock(
                        display = item.display,
                        trueTopDp = item.trueTop,
                        topDp = item.top,
                        heightDp = item.height,
                        lane = item.lane,
                        colSpan = colSpan,
                        totalCols = totalCols,
                        isShort = item.isShort,
                        isShifted = item.isShifted,
                    ),
                )
            }
        }

        result.sortWith(compareBy<PositionedTimelineBlock> { it.topDp }.thenBy { it.lane })
        return result
    }

    fun computeDayTopApps(blocks: List<TimelineBlock>, limit: Int = 3): List<DayTopAppSummary> {
        val map = LinkedHashMap<String, DayTopAppSummary>()
        var totalSec = 0
        for (blk in blocks) {
            if (blk.kind != "activity") continue
            for (it in blk.items) {
                val dur = max(1, it.durationSec)
                totalSec += dur
                val cur = map[it.entityKey]
                if (cur != null) {
                    map[it.entityKey] = cur.copy(durationSec = cur.durationSec + dur)
                } else {
                    map[it.entityKey] = DayTopAppSummary(
                        entityKey = it.entityKey,
                        displayName = it.displayName,
                        entityType = it.entityType,
                        browserFamily = it.browserFamily,
                        brandColor = it.brandColor,
                        categoryColor = it.categoryColor.ifBlank { blk.categoryColor },
                        durationSec = dur,
                        sharePct = 0,
                    )
                }
            }
        }
        val denom = max(1, totalSec).toDouble()
        return map.values
            .sortedByDescending { it.durationSec }
            .take(limit)
            .map { it.copy(sharePct = max(1, ((it.durationSec / denom) * 100.0).roundToInt())) }
    }

    fun findMatchingDisplayBlock(
        displayBlocks: List<DisplayTimelineBlock>,
        selectedKey: String?,
        selectedSourceKeys: List<String>? = null,
    ): DisplayTimelineBlock? {
        if (selectedKey.isNullOrBlank()) return null
        displayBlocks.firstOrNull { it.blockKey == selectedKey }?.let { return it }
        displayBlocks.firstOrNull { d -> d.sourceBlocks.any { it.blockKey == selectedKey } }?.let { return it }

        if (!selectedSourceKeys.isNullOrEmpty()) {
            val keySet = selectedSourceKeys.toHashSet()
            var best: DisplayTimelineBlock? = null
            for (cand in displayBlocks) {
                if (cand.sourceBlocks.any { keySet.contains(it.blockKey) }) {
                    if (best == null || cand.durationSec > best.durationSec) {
                        best = cand
                    }
                }
            }
            if (best != null) return best
        }
        return null
    }

    fun buildChronologicalEntries(
        steps: List<TimelineBlockStep>,
        visits: List<WebVisitItem>,
    ): List<ChronologicalEntry> {
        val out = ArrayList<ChronologicalEntry>(steps.size + visits.size)
        for (s in steps) {
            out.add(
                ChronologicalEntry(
                    id = s.id,
                    timestamp = s.startAt,
                    timeLabel = s.startLabel,
                    durationSec = s.durationSec,
                    entityKey = s.entityKey,
                    displayName = s.displayName,
                    entityType = s.entityType,
                    browserFamily = s.browserFamily,
                    brandColor = s.brandColor,
                    detailTitle = s.detailTitle,
                    url = s.url,
                    device = s.device.takeIf { it.isNotBlank() },
                    isVisit = false,
                ),
            )
        }
        for (v in visits) {
            val duplicate = steps.any { s ->
                if (s.entityType != "website") return@any false
                val near = v.visitedAt >= s.startAt - 15_000L && v.visitedAt <= s.endAt + 15_000L
                if (!near) return@any false
                if (s.url != null && s.url == v.url) return@any true
                if (s.detailTitle != null && v.title != null && s.detailTitle.trim() == v.title.trim()) return@any true
                false
            }
            if (duplicate) continue
            out.add(
                ChronologicalEntry(
                    id = "visit:${v.recordId}",
                    timestamp = v.visitedAt,
                    timeLabel = v.timeLabel,
                    durationSec = if (v.activeSec > 0) v.activeSec else null,
                    entityKey = v.domain,
                    displayName = v.domain,
                    entityType = "website",
                    browserFamily = null,
                    brandColor = v.brandColor,
                    detailTitle = v.title,
                    url = v.url,
                    device = if (v.originKind == 1) "android" else null,
                    isVisit = true,
                ),
            )
        }
        out.sortBy { it.timestamp }
        return out
    }
}
