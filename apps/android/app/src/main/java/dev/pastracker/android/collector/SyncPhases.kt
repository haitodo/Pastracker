package dev.pastracker.android.collector

import java.io.IOException
import java.util.concurrent.CancellationException

internal class WriteDeferred : IllegalStateException("D1の書き込み保護中です。未送信分は端末に保持して再送します")

internal data class PullHttpResponse(
    val code: Int,
    val body: String,
)

internal data class PullPageOutcome(
    val recordsApplied: Int,
    val latestBatchSeq: Long,
    val latestMetaSeq: Long,
    val pullCursor: String,
    val hasMore: Boolean,
)

internal const val MAX_PULL_PAGES = 500
private const val MAX_PULL_TRANSIENT_RETRIES = 2

internal class SyncProgress {
    var pushedRecords = 0
    var rejectedRecords = 0
    var pushedMeta = 0
    var pulledRecords = 0
    var latestBatchSeq: Long? = null
}

// Drain paginated pulls until complete, backing off once on Worker CPU 1102
// and retrying brief network/gateway glitches on idempotent GETs.
internal fun SyncProgress.drainPullPages(
    maxPages: Int = MAX_PULL_PAGES,
    sleepMs: (Long) -> Unit = { Thread.sleep(it) },
    onCpuLimit: () -> Unit,
    fetchPage: (page: Int, includeStorage: Boolean) -> PullHttpResponse,
    applyPage: (body: String) -> PullPageOutcome,
) {
    var retriedCpu = false
    var lastProgress: Triple<Long, Long, String>? = null
    var page = 0
    while (page < maxPages) {
        val includeStorage = page == 0 && !retriedCpu
        var resp: PullHttpResponse? = null
        var attempt = 0
        while (true) {
            try {
                val got = fetchPage(page, includeStorage)
                if (!retriedCpu && got.code >= 500 && got.body.contains("1102")) {
                    retriedCpu = true
                    onCpuLimit()
                    resp = null
                    break
                }
                if ((got.code == 502 || got.code == 503 || got.code == 504) && attempt < MAX_PULL_TRANSIENT_RETRIES) {
                    attempt++
                    sleepMs(attempt * 500L)
                    continue
                }
                resp = got
                break
            } catch (e: IOException) {
                if (attempt < MAX_PULL_TRANSIENT_RETRIES) {
                    attempt++
                    sleepMs(attempt * 500L)
                    continue
                }
                throw e
            }
        }
        if (resp == null) continue
        check(resp.code in 200..299) { "HTTP ${resp.code}" }
        check(resp.body.isNotEmpty()) { "受信データが空です" }
        val outcome = applyPage(resp.body)
        pulledRecords += outcome.recordsApplied
        latestBatchSeq = outcome.latestBatchSeq
        if (!outcome.hasMore) return
        val progress = Triple(outcome.latestBatchSeq, outcome.latestMetaSeq, outcome.pullCursor)
        check(progress != lastProgress) { "受信が進まないため中断しました。時間をおいて再試行してください" }
        lastProgress = progress
        page++
    }
    error("未受信のログがあります。次の同期で続きを受信します")
}

// Each phase commits its own acknowledgement. Collect errors for WorkManager
// without blocking an independent pull or discarding earlier progress.
internal fun runSyncPhases(
    ingestToken: String?,
    appSyncToken: String?,
    pushLogs: SyncProgress.(String) -> Unit,
    pushSettings: SyncProgress.(String) -> Unit,
    pull: SyncProgress.(String) -> Unit,
): CloudSyncWorker.SyncSummary {
    val progress = SyncProgress()
    val errors = mutableListOf<String>()
    var deferred = false
    fun attempt(label: String, token: String, phase: SyncProgress.(String) -> Unit) {
        try {
            progress.phase(token)
        } catch (e: CancellationException) {
            throw e
        } catch (e: WriteDeferred) {
            deferred = true
        } catch (e: Exception) {
            // Network errors can include a URL or actual request data.
            val reason = if (e is IllegalStateException) e.message else "通信またはデータ処理に失敗しました"
            errors.add("${label}エラー（$reason）")
        }
    }

    if (ingestToken != null) attempt("ログ送信", ingestToken, pushLogs)
    if (appSyncToken != null) {
        attempt("設定送信", appSyncToken, pushSettings)
        attempt("受信", appSyncToken, pull)
    }
    if (progress.rejectedRecords > 0) {
        errors.add("${progress.rejectedRecords}件が拒否され、端末に隔離されました")
    }
    val message = buildList {
        addAll(errors)
        if (deferred) add(WriteDeferred().message.orEmpty())
        add(if (ingestToken != null) "送信 ${progress.pushedRecords}件" else "ログ送信なし（書込専用トークン未設定）")
        if (progress.pushedMeta > 0) add("設定 ${progress.pushedMeta}件")
        if (appSyncToken != null) {
            add("受信 ${progress.pulledRecords}件" + (progress.latestBatchSeq?.let { " (seq #$it)" } ?: ""))
        } else {
            add("受信なし（アプリ同期トークン未設定）")
        }
    }.joinToString(" / ")
    return CloudSyncWorker.SyncSummary(
        ok = errors.isEmpty() && !deferred,
        deferred = deferred && errors.isEmpty(),
        pushedRecords = progress.pushedRecords,
        pushedMeta = progress.pushedMeta,
        pulledRecords = progress.pulledRecords,
        message = message,
    )
}
