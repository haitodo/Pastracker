package dev.pastracker.android.ui.timeline

import dev.pastracker.android.PastrackerApplication
import org.json.JSONArray
import org.json.JSONObject

data class CategoryDef(
    val id: String,
    val name: String,
    val subtitle: String = "",
    val colorHex: String,
    val role: String = "neutral",
    val sortOrder: Int = 0,
    val isSystem: Boolean = false,
) {
    fun legacyCategoryInt(): Int = when (role) {
        "focus" -> 1
        "communication" -> 2
        "distraction" -> 3
        else -> 0
    }
}

data class CategoryDurationSlice(
    val categoryId: String,
    val name: String,
    val colorHex: String,
    val role: String,
    val durationSec: Int,
    val sharePct: Double,
)

data class TimelineBlockEntityItem(
    val entityKey: String,
    val displayName: String,
    val entityType: String = "app",
    val browserFamily: String? = null,
    val categoryId: String = "other",
    val categoryName: String = "その他",
    val categoryColor: String = "#64748B",
    val brandColor: String = "#4154B3",
    val durationSec: Int,
    val sharePct: Int = 0,
    val sessionCount: Int = 1,
    val detailTitle: String? = null,
    val url: String? = null,
    val devices: List<String> = emptyList(),
)

data class TimelineBlockStep(
    val id: String,
    val startAt: Long,
    val endAt: Long,
    val startLabel: String,
    val endLabel: String,
    val durationSec: Int,
    val entityKey: String,
    val displayName: String,
    val entityType: String = "app",
    val browserFamily: String? = null,
    val brandColor: String = "#4154B3",
    val detailTitle: String? = null,
    val url: String? = null,
    val device: String = "",
)

data class WebVisitItem(
    val recordId: String,
    val logicalDate: String,
    val visitedAt: Long,
    val timeLabel: String,
    val url: String,
    val domain: String,
    val title: String?,
    val originKind: Int,
    val activeSec: Int,
    val brandColor: String,
)

data class TimelineBlock(
    val id: String,
    val blockKey: String,
    val logicalDate: String,
    val kind: String, // "activity" | "idle" | "gap"
    val startAt: Long,
    val endAt: Long,
    val durationSec: Int,
    val startLabel: String,
    val endLabel: String,
    val categoryId: String,
    val categoryName: String,
    val categoryColor: String,
    val title: String,
    val primaryEntityKey: String? = null,
    val primaryEntityName: String = "",
    val primaryBrandColor: String = "#4154B3",
    val secondaryEntityName: String? = null,
    val devices: List<String> = emptyList(),
    val isCurrent: Boolean = false,
    val switchCount: Int = 0,
    val items: List<TimelineBlockEntityItem> = emptyList(),
    val visits: List<WebVisitItem> = emptyList(),
    val steps: List<TimelineBlockStep> = emptyList(),
)

data class TimelineDaySummary(
    val totalTrackedSec: Int,
    val totalIdleSec: Int,
    val activeBlockCount: Int,
    val startLabel: String?,
    val endLabel: String?,
    val categoryDonut: List<CategoryDurationSlice>,
)

data class TimelineDayViewModel(
    val logicalDate: String,
    val dateSubtitle: String,
    val timeZone: String,
    val dayCutoffHour: Int,
    val startAt: Long,
    val endAt: Long,
    val asOfMs: Long,
    val isToday: Boolean,
    val activeSec: Int,
    val windowsSec: Int,
    val androidSec: Int,
    val isPaused: Boolean,
    val categories: List<CategoryDef>,
    val blocks: List<TimelineBlock>,
    val summary: TimelineDaySummary,
)

data class WeekTimelineDayColumn(
    val logicalDate: String,
    val dayShort: String,
    val dayNumber: Int,
    val isToday: Boolean,
    val startAt: Long,
    val endAt: Long,
    val activeSec: Int,
    val blocks: List<TimelineBlock>,
)

data class WeekTimelineViewModel(
    val weekRangeLabel: String,
    val weekStartDate: String,
    val weekEndDate: String,
    val timeZone: String,
    val dayCutoffHour: Int,
    val asOfMs: Long,
    val weekTotalSec: Int,
    val categories: List<CategoryDef>,
    val days: List<WeekTimelineDayColumn>,
)

object TimelineJsonParser {
    private fun JSONObject.optNonBlank(key: String): String? =
        if (isNull(key)) null else optString(key).takeIf { it.isNotBlank() }

    private fun JSONArray?.toStringList(): List<String> =
        if (this == null) emptyList() else List(length()) { optString(it) }.filter { it.isNotBlank() }

    fun parseCategories(arr: JSONArray?): List<CategoryDef> {
        if (arr == null) return emptyList()
        return List(arr.length()) { idx ->
            val c = arr.getJSONObject(idx)
            CategoryDef(
                id = c.optString("id"),
                name = c.optString("name"),
                subtitle = c.optString("subtitle"),
                colorHex = c.optString("color_hex", "#4154B3"),
                role = c.optString("role", "neutral"),
                sortOrder = c.optInt("sort_order", idx),
                isSystem = c.optBoolean("is_system", false),
            )
        }
    }

    fun parseCategoriesJson(raw: String): List<CategoryDef> =
        runCatching { parseCategories(JSONArray(raw)) }.getOrDefault(emptyList())

    fun parseWebVisit(v: JSONObject): WebVisitItem = WebVisitItem(
        recordId = v.optString("record_id"),
        logicalDate = v.optString("logical_date"),
        visitedAt = v.optLong("visited_at"),
        timeLabel = v.optString("time_label"),
        url = v.optString("url"),
        domain = v.optString("domain"),
        title = v.optNonBlank("title"),
        originKind = v.optInt("origin_kind", 0),
        activeSec = v.optInt("active_sec", 0),
        brandColor = v.optString("brand_color", "#4154B3"),
    )

    private fun parseBlock(b: JSONObject): TimelineBlock {
        val itemsArr = b.optJSONArray("items")
        val items = if (itemsArr == null) emptyList() else List(itemsArr.length()) { j ->
            val it = itemsArr.getJSONObject(j)
            TimelineBlockEntityItem(
                entityKey = it.optString("entity_key"),
                displayName = it.optString("display_name"),
                entityType = it.optString("entity_type", "app"),
                browserFamily = it.optNonBlank("browser_family"),
                categoryId = it.optString("category_id", b.optString("category_id", "other")),
                categoryName = it.optString("category_name", b.optString("category_name", "その他")),
                categoryColor = it.optString("category_color", b.optString("category_color", "#4154B3")),
                brandColor = it.optString("brand_color", "#4154B3"),
                durationSec = it.optInt("duration_sec"),
                sharePct = it.optInt("share_pct"),
                sessionCount = maxOf(1, it.optInt("session_count", 1)),
                detailTitle = it.optNonBlank("detail_title"),
                url = it.optNonBlank("url"),
                devices = it.optJSONArray("devices").toStringList(),
            )
        }
        val visitsArr = b.optJSONArray("visits")
        val visits = if (visitsArr == null) emptyList() else List(visitsArr.length()) { j ->
            parseWebVisit(visitsArr.getJSONObject(j))
        }
        val stepsArr = b.optJSONArray("steps")
        val steps = if (stepsArr == null) emptyList() else List(stepsArr.length()) { j ->
            val s = stepsArr.getJSONObject(j)
            TimelineBlockStep(
                id = s.optString("id"),
                startAt = s.optLong("start_at"),
                endAt = s.optLong("end_at"),
                startLabel = s.optString("start_label"),
                endLabel = s.optString("end_label"),
                durationSec = s.optInt("duration_sec"),
                entityKey = s.optString("entity_key"),
                displayName = s.optString("display_name"),
                entityType = s.optString("entity_type", "app"),
                browserFamily = s.optNonBlank("browser_family"),
                brandColor = s.optString("brand_color", "#4154B3"),
                detailTitle = s.optNonBlank("detail_title"),
                url = s.optNonBlank("url"),
                device = s.optString("device"),
            )
        }
        val id = b.optString("id")
        return TimelineBlock(
            id = id,
            blockKey = b.optString("block_key").ifBlank { id },
            logicalDate = b.optString("logical_date"),
            kind = b.optString("kind", "activity"),
            startAt = b.optLong("start_at"),
            endAt = b.optLong("end_at"),
            durationSec = b.optInt("duration_sec"),
            startLabel = b.optString("start_label"),
            endLabel = b.optString("end_label"),
            categoryId = b.optString("category_id"),
            categoryName = b.optString("category_name"),
            categoryColor = b.optString("category_color", "#4154B3"),
            title = b.optString("title"),
            primaryEntityKey = b.optNonBlank("primary_entity_key"),
            primaryEntityName = b.optString("primary_entity_name"),
            primaryBrandColor = b.optString("primary_brand_color", "#4154B3"),
            secondaryEntityName = b.optNonBlank("secondary_entity_name"),
            devices = b.optJSONArray("devices").toStringList(),
            isCurrent = b.optBoolean("is_current"),
            switchCount = b.optInt("switch_count"),
            items = items,
            visits = visits,
            steps = steps,
        )
    }

    fun parseDayView(json: JSONObject): TimelineDayViewModel {
        val summaryObj = json.optJSONObject("summary") ?: JSONObject()
        val donutArr = summaryObj.optJSONArray("category_donut")
        val donut = if (donutArr == null) emptyList() else List(donutArr.length()) { idx ->
            val d = donutArr.getJSONObject(idx)
            CategoryDurationSlice(
                categoryId = d.optString("category_id"),
                name = d.optString("name"),
                colorHex = d.optString("color_hex", "#4154B3"),
                role = d.optString("role", "neutral"),
                durationSec = d.optInt("duration_sec"),
                sharePct = d.optDouble("share_pct", 0.0),
            )
        }
        val blocksArr = json.optJSONArray("blocks")
        val blocks = if (blocksArr == null) emptyList() else List(blocksArr.length()) { idx ->
            parseBlock(blocksArr.getJSONObject(idx))
        }
        return TimelineDayViewModel(
            logicalDate = json.optString("logical_date"),
            dateSubtitle = json.optString("date_subtitle"),
            timeZone = json.optString("time_zone", "Asia/Tokyo"),
            dayCutoffHour = json.optInt("day_cutoff_hour", PastrackerApplication.DEFAULT_DAY_CUTOFF_HOUR),
            startAt = json.optLong("start_at"),
            endAt = json.optLong("end_at"),
            asOfMs = json.optLong("as_of_ms"),
            isToday = json.optBoolean("is_today"),
            activeSec = json.optInt("active_sec"),
            windowsSec = json.optInt("windows_sec"),
            androidSec = json.optInt("android_sec"),
            isPaused = json.optJSONObject("pause_state")?.optBoolean("is_paused", false) ?: false,
            categories = parseCategories(json.optJSONArray("categories")),
            blocks = blocks,
            summary = TimelineDaySummary(
                totalTrackedSec = summaryObj.optInt("total_tracked_sec"),
                totalIdleSec = summaryObj.optInt("total_idle_sec"),
                activeBlockCount = summaryObj.optInt("active_block_count"),
                startLabel = summaryObj.optNonBlank("start_label"),
                endLabel = summaryObj.optNonBlank("end_label"),
                categoryDonut = donut,
            ),
        )
    }

    fun parseWeekView(json: JSONObject): WeekTimelineViewModel {
        val daysArr = json.optJSONArray("days")
        val days = if (daysArr == null) emptyList() else List(daysArr.length()) { idx ->
            val col = daysArr.getJSONObject(idx)
            val blocksArr = col.optJSONArray("blocks")
            val blocks = if (blocksArr == null) emptyList() else List(blocksArr.length()) { bIdx ->
                parseBlock(blocksArr.getJSONObject(bIdx))
            }
            WeekTimelineDayColumn(
                logicalDate = col.optString("logical_date"),
                dayShort = col.optString("day_short"),
                dayNumber = col.optInt("day_number"),
                isToday = col.optBoolean("is_today"),
                startAt = col.optLong("start_at"),
                endAt = col.optLong("end_at"),
                activeSec = col.optInt("active_sec"),
                blocks = blocks,
            )
        }
        return WeekTimelineViewModel(
            weekRangeLabel = json.optString("week_range_label"),
            weekStartDate = json.optString("week_start_date"),
            weekEndDate = json.optString("week_end_date"),
            timeZone = json.optString("time_zone", "Asia/Tokyo"),
            dayCutoffHour = json.optInt("day_cutoff_hour", PastrackerApplication.DEFAULT_DAY_CUTOFF_HOUR),
            asOfMs = json.optLong("as_of_ms"),
            weekTotalSec = json.optInt("week_total_sec"),
            categories = parseCategories(json.optJSONArray("categories")),
            days = days,
        )
    }
}
