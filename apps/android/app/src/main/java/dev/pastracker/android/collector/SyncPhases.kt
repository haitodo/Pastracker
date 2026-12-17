package dev.pastracker.android.collector

import java.util.concurrent.CancellationException

internal class WriteDeferred : IllegalStateException("D1の書き込み保護中です。未送信分は端末に保持して再送します")

internal class SyncProgress {
    var pushedRecords = 0
    var rejectedRecords = 0
    var pushedMeta = 0
    var pulledRecords = 0
    var latestBatchSeq: Long? = null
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
