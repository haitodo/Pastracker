package dev.pastracker.android.collector

import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SyncPhasesTest {
    @Test
    fun quotaHoldKeepsPullAvailableWithoutRetryingTheWholeJob() {
        val result = runSyncPhases("write", "read", { throw WriteDeferred() },
            { throw WriteDeferred() }, { pulledRecords = 3 })
        assertTrue(result.deferred)
        assertFalse(result.ok)
        assertEquals(3, result.pulledRecords)
        assertTrue(result.message.contains("書き込み保護"))
    }

    @Test
    fun failedUploadsDoNotBlockWindowsActivity() {
        val result = runSyncPhases(
            "write", "read",
            pushLogs = { token ->
                assertEquals("write", token)
                pushedRecords += 8
                error("HTTP 401")
            },
            pushSettings = { throw IOException("sensitive request data") },
            pull = { token ->
                assertEquals("read", token)
                pulledRecords += 42
                latestBatchSeq = 51
            },
        )
        assertFalse(result.ok)
        assertEquals(8, result.pushedRecords)
        assertEquals(42, result.pulledRecords)
        assertTrue(result.message.contains("HTTP 401"))
        assertTrue(result.message.contains("設定送信エラー"))
        assertTrue(result.message.contains("受信 42件 (seq #51)"))
        assertFalse(result.message.contains("sensitive"))
    }

    @Test
    fun failedPullKeepsAcknowledgedUploadsAndIsRetried() {
        val result = runSyncPhases(
            "write", "read",
            pushLogs = { pushedRecords = 4 },
            pushSettings = { pushedMeta = 1 },
            pull = { error("HTTP 503") },
        )
        assertFalse(result.ok)
        assertEquals(4, result.pushedRecords)
        assertEquals(1, result.pushedMeta)
        assertTrue(result.message.contains("受信エラー"))
    }

    @Test
    fun missingTokenIsDistinctFromAnEmptySuccessfulPull() {
        val sendOnly = runSyncPhases(
            "write", null, { pushedRecords++ }, { throw AssertionError() }, { throw AssertionError() },
        )
        assertTrue(sendOnly.message.contains("受信なし"))
        val receiveOnly = runSyncPhases(
            null, "read", { throw AssertionError() }, {}, { latestBatchSeq = 52 },
        )
        assertTrue(receiveOnly.ok)
        assertTrue(receiveOnly.message.contains("受信 0件 (seq #52)"))
        assertTrue(receiveOnly.message.contains("ログ送信なし"))
    }

    @Test
    fun drainPullPagesCompletesLargeBacklogAndRecoversFromCpu1102AndTransientGlitches() {
        var cpuBackoffs = 0
        var page = 0
        var failed1102 = false
        var failedIo = false
        var failed503 = false
        val summary = runSyncPhases(
            null, "read",
            pushLogs = { throw AssertionError() },
            pushSettings = {},
            pull = {
                drainPullPages(
                    sleepMs = {},
                    onCpuLimit = { cpuBackoffs++ },
                    fetchPage = { p, includeStorage ->
                        if (p == 0 && !failed1102) {
                            assertTrue(includeStorage)
                            failed1102 = true
                            return@drainPullPages PullHttpResponse(503, """{"code":1102}""")
                        }
                        if (p == 0 && failed1102) {
                            assertFalse(includeStorage)
                        }
                        if (p == 10 && !failedIo) {
                            failedIo = true
                            throw IOException("reset")
                        }
                        if (p == 50 && !failed503) {
                            failed503 = true
                            return@drainPullPages PullHttpResponse(503, """{"error":"temporary"}""")
                        }
                        PullHttpResponse(200, "page-$p")
                    },
                    applyPage = {
                        page++
                        PullPageOutcome(
                            recordsApplied = 2,
                            latestBatchSeq = page.toLong(),
                            latestMetaSeq = 0L,
                            pullCursor = "",
                            hasMore = page < 120,
                        )
                    },
                )
            },
        )
        assertTrue(summary.ok)
        assertEquals(1, cpuBackoffs)
        assertEquals(240, summary.pulledRecords)
        assertTrue(summary.message.contains("seq #120"))
    }

    @Test
    fun drainPullPagesAbortsImmediatelyWhenProgressStalls() {
        var calls = 0
        val summary = runSyncPhases(
            null, "read",
            pushLogs = { throw AssertionError() },
            pushSettings = {},
            pull = {
                drainPullPages(
                    sleepMs = {},
                    onCpuLimit = {},
                    fetchPage = { _, _ ->
                        calls++
                        PullHttpResponse(200, "stalled")
                    },
                    applyPage = {
                        PullPageOutcome(
                            recordsApplied = 0,
                            latestBatchSeq = 10L,
                            latestMetaSeq = 2L,
                            pullCursor = "11-1-0-1000-abcd",
                            hasMore = true,
                        )
                    },
                )
            },
        )
        assertFalse(summary.ok)
        assertEquals(2, calls)
        assertTrue(summary.message.contains("受信が進まない"))
    }
}
