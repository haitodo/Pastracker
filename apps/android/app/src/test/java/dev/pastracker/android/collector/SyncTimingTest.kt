package dev.pastracker.android.collector

import org.junit.Assert.assertEquals
import org.junit.Test

class SyncTimingTest {
    @Test
    fun repeatedOpensDoNotExtendCooldown() {
        val success = 1_000_000L
        for (elapsed in listOf(0, 1, 60_000, 299_999)) {
            assertEquals(AutoSyncDecision.FRESH, autoSyncDecision(success + elapsed, success, 0))
        }
        assertEquals(AutoSyncDecision.RUN, autoSyncDecision(success + 300_000, success, 0))
    }

    @Test
    fun failureUsesShortBackoffAndClockChangesDoNotBlockSync() {
        val failure = 1_000_000L
        assertEquals(AutoSyncDecision.RETRY_LATER, autoSyncDecision(failure + 59_999, 0, failure))
        assertEquals(AutoSyncDecision.RUN, autoSyncDecision(failure + 60_000, 0, failure))
        assertEquals(AutoSyncDecision.RUN, autoSyncDecision(10, 0, 0))
        assertEquals(AutoSyncDecision.RUN, autoSyncDecision(10, failure, failure))
    }
}
