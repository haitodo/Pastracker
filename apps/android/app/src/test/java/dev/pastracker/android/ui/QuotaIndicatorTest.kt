package dev.pastracker.android.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class QuotaIndicatorTest {
    @Test
    fun extractsPercentFromMetricCompactLabels() {
        assertEquals("<1%", formatQuotaChipLabel("容量 <1%"))
        assertEquals("0%", formatQuotaChipLabel("容量 0%"))
        assertEquals("42%", formatQuotaChipLabel("容量 42%"))
        assertEquals("53%", formatQuotaChipLabel("書込 53%"))
        assertEquals("80%", formatQuotaChipLabel("R2 A 80%"))
    }

    @Test
    fun rendersDashWhenQuotaIsUnavailable() {
        assertEquals("—", formatQuotaChipLabel(null))
        assertEquals("—", formatQuotaChipLabel(""))
        assertEquals("—", formatQuotaChipLabel("無料枠 —"))
        assertEquals("—", formatQuotaChipLabel("—"))
    }

    @Test
    fun preservesNonPercentAlertStatuses() {
        assertEquals("退避停止", formatQuotaChipLabel("退避停止"))
        assertEquals("送信待ち", formatQuotaChipLabel("送信待ち"))
        assertEquals("CPU 超過", formatQuotaChipLabel("CPU 超過"))
        assertEquals("R2 未設定", formatQuotaChipLabel("R2 未設定"))
    }
}
