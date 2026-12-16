package dev.pastracker.android.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HistoryInspectItemTest {
    private val app = HistoryInspectItem(
        isApp = true,
        title = "メモ帳",
        subtitle = "メモ帳",
        url = null,
        logicalDate = "2026-12-16",
        timeLabel = "12:11–12:18",
        activeSec = 60,
        gapSec = 360,
        originKind = 1,
        pageCount = 0,
    )

    @Test
    fun onlyInterruptedUseShowsTheExcludedTime() {
        assertEquals("利用計", app.durationLabel)
        assertTrue(app.timingNote.orEmpty().contains("6分"))
        val continuous = app.copy(activeSec = 420, gapSec = 0)
        assertEquals("利用", continuous.durationLabel)
        assertNull(continuous.timingNote)
        assertEquals("1分15秒", preciseHistoryDuration(75))
        assertEquals("30秒", preciseHistoryDuration(30))
    }

    @Test
    fun webRangeDescribesVisitsInsteadOfAnAppGap() {
        val pages = app.copy(isApp = false, gapSec = 0, pageCount = 2)
        assertEquals("閲覧計", pages.durationLabel)
        assertTrue(pages.timingNote.orEmpty().contains("最初と最後の訪問"))
        assertNull(pages.copy(pageCount = 0).timingNote)
    }
}
