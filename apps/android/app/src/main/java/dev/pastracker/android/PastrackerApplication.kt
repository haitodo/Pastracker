package dev.pastracker.android

import android.app.Application
import android.content.Context
import android.os.UserManager
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import dev.pastracker.android.collector.CloudSyncWorker
import dev.pastracker.android.collector.UsageCollectWorker
import java.io.File
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * Intentionally initializes ZERO Jetpack Compose / UI classes on Application creation so
 * WorkManager background runs stay strictly under 4-8MB heap delta (Android 17 MemoryLimiter safe).
 */
class PastrackerApplication : Application() {

    override fun onCreate() {
        super.onCreate()
        val um = getSystemService(UserManager::class.java)
        if (um != null && !um.isUserUnlocked) {
            return // Direct Boot guard: never touch CE storage before first unlock
        }
        ensurePeriodicWork(this)
    }

    companion object {
        const val WORK_USAGE_COLLECT = "pastracker_usage_collect_3h"
        const val WORK_CLOUD_SYNC = "pastracker_cloud_sync_6h"
        const val DEFAULT_DAY_CUTOFF_HOUR = 0
        private const val PREF_NAME = "pastracker_ce_prefs"

        fun dbPath(context: Context): String =
            File(context.filesDir, "pastracker.db").absolutePath

        @Synchronized
        fun sourceId(context: Context): String {
            val prefs = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
            return prefs.getString("android_source_id", null) ?: UUID.randomUUID().toString().also {
                prefs.edit().putString("android_source_id", it).apply()
            }
        }

        fun ensurePeriodicWork(context: Context) {
            val wm = WorkManager.getInstance(context)

            // 3h local OS UsageEvents harvest: NO network constraint, runs even on low battery
            // so Android's rolling ~7-day UsageEvents window never expires.
            val collectReq = PeriodicWorkRequestBuilder<UsageCollectWorker>(
                3, TimeUnit.HOURS,
                45, TimeUnit.MINUTES,
            )
                .setConstraints(
                    Constraints.Builder()
                        .setRequiresBatteryNotLow(false)
                        .build()
                )
                .build()

            wm.enqueueUniquePeriodicWork(
                WORK_USAGE_COLLECT,
                ExistingPeriodicWorkPolicy.KEEP,
                collectReq,
            )

            // 6h HTTPS batch upload + delta pull: separated to minimize cellular/Wi-Fi radio tail power.
            val syncReq = PeriodicWorkRequestBuilder<CloudSyncWorker>(
                6, TimeUnit.HOURS,
                1, TimeUnit.HOURS,
            )
                .setConstraints(
                    Constraints.Builder()
                        .setRequiredNetworkType(NetworkType.CONNECTED)
                        .setRequiresBatteryNotLow(true)
                        .build()
                )
                .build()

            wm.enqueueUniquePeriodicWork(
                WORK_CLOUD_SYNC,
                ExistingPeriodicWorkPolicy.KEEP,
                syncReq,
            )
        }
    }
}
