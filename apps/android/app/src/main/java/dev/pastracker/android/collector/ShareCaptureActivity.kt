package dev.pastracker.android.collector

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.widget.Toast
import dev.pastracker.android.PastrackerApplication
import dev.pastracker.android.core.NativeBridge

/**
 * F10: Zero-network Android Share Intent URL capture.
 * Sanitizes URL via Rust pastracker-core, writes 1 row to local SQLite pending_logs, and finishes immediately.
 */
class ShareCaptureActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (intent?.action == Intent.ACTION_SEND && intent.type == "text/plain") {
            val sharedText = intent.getStringExtra(Intent.EXTRA_TEXT) ?: ""
            val title = intent.getStringExtra(Intent.EXTRA_SUBJECT)
            val urlMatch = Regex("""https?://\S+""").find(sharedText)?.value
            if (urlMatch != null) {
                val nowMs = System.currentTimeMillis()
                val dbPath = PastrackerApplication.dbPath(this)
                NativeBridge.nativeInitDb(dbPath, false, nowMs)
                val savedDomain = NativeBridge.nativeRecordSharedUrl(
                    dbPath,
                    PastrackerApplication.sourceId(this),
                    urlMatch,
                    title,
                    nowMs,
                )
                val msg = if (savedDomain.isNotEmpty()) {
                    "${savedDomain} を Web履歴に保存しました（同期待ち）"
                } else {
                    "プライバシールールにより記録をスキップしました"
                }
                Toast.makeText(applicationContext, msg, Toast.LENGTH_SHORT).show()
            }
        }
        finish()
    }
}
