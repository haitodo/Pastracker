package dev.pastracker.android.collector

import android.app.ActivityManager
import android.app.AppOpsManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.AdaptiveIconDrawable
import android.graphics.drawable.Drawable
import android.os.Process
import android.os.UserManager
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import dev.pastracker.android.PastrackerApplication
import dev.pastracker.android.core.NativeBridge
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.json.JSONArray
import org.json.JSONObject

/**
 * Android 17 (API 37) Zero-GC Streaming UsageEvents Collector:
 * - Direct Boot guard (UserManager.isUserUnlocked)
 * - Detects Android 17 MemoryLimiter kills via ApplicationExitInfo and shrinks time slices
 * - Single reusable UsageEvents.Event + 64KB Direct ByteBuffer -> Rust JNI state machine
 * - Restores & persists open foreground app checkpoint across 64KB chunks and 3h WorkManager slices
 * - Loads ZERO Jetpack Compose UI classes
 */
class UsageCollectWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val um = applicationContext.getSystemService(UserManager::class.java)
        if (um != null && !um.isUserUnlocked) {
            return Result.retry()
        }
        if (!hasUsageStatsPermission(applicationContext)) {
            return Result.success()
        }
        harvestNow(applicationContext)
        return Result.success()
    }

    companion object {
        private const val PREF_CURSOR = "pastracker_usage_cursor"
        private const val MAX_INITIAL_BACKFILL_MS = 10L * 86_400_000L
        private const val DIRECT_BUF_CAPACITY = 65_536
        private const val MAX_ICON_PNG_BYTES = 16_384
        private const val MAX_ICONS_PER_HARVEST = 40

        fun hasUsageStatsPermission(context: Context): Boolean {
            val appOps = context.getSystemService(AppOpsManager::class.java) ?: return false
            val mode = appOps.unsafeCheckOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS,
                Process.myUid(),
                context.packageName,
            )
            return mode == AppOpsManager.MODE_ALLOWED
        }

        /**
         * Detect prior Android 17 MemoryLimiter kills ("MemoryLimiter:AnonSwap" / reason 17)
         * and adaptively shrink time-window slice size (12h -> 2h -> 30m).
         */
        private fun computeSafeSliceWindowMs(context: Context): Long {
            val am = context.getSystemService(ActivityManager::class.java) ?: return 12L * 3_600_000L
            val exits = runCatching {
                am.getHistoricalProcessExitReasons(context.packageName, 0, 5)
            }.getOrDefault(emptyList())
            val memoryLimitedCount = exits.count { info ->
                info.reason == 17 || (info.description?.contains("MemoryLimiter", ignoreCase = true) == true)
            }
            return when {
                memoryLimitedCount >= 2 -> 30L * 60_000L
                memoryLimitedCount >= 1 -> 2L * 3_600_000L
                else -> 12L * 3_600_000L
            }
        }

        /**
         * Runs zero-GC streaming collection from last persisted cursor up to `nowMs`.
         * Called both by 3h WorkManager and instantaneously (~5-15ms) when opening MainActivity.
         */
        @Synchronized
        fun harvestNow(context: Context): Int {
            val um = context.getSystemService(UserManager::class.java)
            if (um != null && !um.isUserUnlocked) return 0
            if (!hasUsageStatsPermission(context)) return 0

            val usm = context.getSystemService(UsageStatsManager::class.java) ?: return 0
            val prefs = context.getSharedPreferences(PREF_CURSOR, Context.MODE_PRIVATE)
            val nowMs = System.currentTimeMillis()
            val lastCursor = prefs.getLong("cursor_ms", 0L)
            var windowStart = if (lastCursor > 0L) lastCursor else (nowMs - MAX_INITIAL_BACKFILL_MS)
            val dbPath = PastrackerApplication.dbPath(context)
            val sourceId = PastrackerApplication.sourceId(context)
            if (windowStart >= nowMs) {
                NativeBridge.nativeInitDb(dbPath, false, nowMs)
                harvestAppIconsIfDue(context, dbPath, sourceId, nowMs)
                return 0
            }

            val sliceMs = computeSafeSliceWindowMs(context)
            NativeBridge.nativeInitDb(dbPath, false, nowMs)

            // Single 64KB Direct ByteBuffer + single reusable UsageEvents.Event instance (0 GC churn)
            val directBuf = ByteBuffer.allocateDirect(DIRECT_BUF_CAPACITY).order(ByteOrder.BIG_ENDIAN)
            val reusableEvent = UsageEvents.Event()
            var totalEmitted = 0

            while (windowStart < nowMs) {
                val windowEnd = minOf(windowStart + sliceMs, nowMs)
                val events = usm.queryEvents(windowStart, windowEnd)
                directBuf.clear()

                while (events != null && events.hasNextEvent()) {
                    events.getNextEvent(reusableEvent)
                    val pkgBytes = (reusableEvent.packageName ?: "").toByteArray(Charsets.UTF_8)
                    val clsBytes = (reusableEvent.className ?: "").toByteArray(Charsets.UTF_8)
                    val recordLen = 16 + pkgBytes.size + clsBytes.size
                    if (recordLen > DIRECT_BUF_CAPACITY) continue

                    if (directBuf.remaining() < recordLen) {
                        val written = NativeBridge.nativeIngestUsageChunk(
                            dbPath,
                            sourceId,
                            directBuf,
                            directBuf.position(),
                            reusableEvent.timeStamp,
                        )
                        if (written > 0) totalEmitted += written
                        directBuf.clear()
                    }
                    directBuf.putLong(reusableEvent.timeStamp)
                    directBuf.putInt(reusableEvent.eventType)
                    directBuf.putShort(pkgBytes.size.toShort())
                    directBuf.putShort(clsBytes.size.toShort())
                    directBuf.put(pkgBytes)
                    directBuf.put(clsBytes)
                }

                // Always flush slice end (even when position == 0) so an already-open foreground app
                // checkpoint smoothly advances its Upsert-Supersede progress up to `windowEnd`.
                val written = NativeBridge.nativeIngestUsageChunk(
                    dbPath,
                    sourceId,
                    directBuf,
                    directBuf.position(),
                    windowEnd,
                )
                if (written > 0) totalEmitted += written

                // Advance cursor atomically after each committed slice
                prefs.edit().putLong("cursor_ms", windowEnd).apply()
                windowStart = windowEnd
            }
            // Resolve only recorded packages visible under the manifest's scoped queries.
            // Missing or uninstalled packages keep their last successful label.
            val lastNames = prefs.getLong("name_check_ms", 0L)
            if (lastNames == 0L || nowMs - lastNames >= 3_600_000L) {
                val keys = JSONArray(NativeBridge.nativeAppNamesDue(dbPath, sourceId, nowMs))
                val labels = JSONObject()
                val pm = context.packageManager
                for (i in 0 until keys.length()) {
                    val key = keys.getString(i)
                    val name = runCatching {
                        val info = pm.getApplicationInfo(key.removePrefix("android:"), PackageManager.ApplicationInfoFlags.of(0L))
                        pm.getApplicationLabel(info).toString()
                    }.getOrNull()
                    if (!name.isNullOrBlank()) labels.put(key, name)
                }
                if (labels.length() > 0) NativeBridge.nativeRememberAppNames(dbPath, labels.toString(), nowMs)
                prefs.edit().putLong("name_check_ms", nowMs).apply()
            }
            harvestAppIconsIfDue(context, dbPath, sourceId, nowMs)
            return totalEmitted
        }

        /**
         * Extract bounded full-bleed PNG icons (<= 16 KB) for recorded Android apps visible
         * under `<queries>` without loading any Jetpack Compose classes.
         */
        private fun harvestAppIconsIfDue(
            context: Context,
            dbPath: String,
            sourceId: String,
            nowMs: Long,
            limit: Int = MAX_ICONS_PER_HARVEST,
        ) {
            // SQLite schedules each app independently (including failures). A
            // newly observed app need not wait for a global hourly timer.
            val keys = runCatching {
                JSONArray(NativeBridge.nativeAppIconsDue(dbPath, sourceId, nowMs))
            }.getOrNull() ?: return
            val pm = context.packageManager
            for (i in 0 until minOf(keys.length(), limit)) {
                val key = keys.optString(i)
                captureAppIcon(pm, dbPath, key, nowMs)
            }
            if (keys.length() > 0) AppIconUpdates.invalidate()
        }

        @Synchronized
        internal fun backfillIcons(context: Context, dbPath: String, sourceId: String) {
            if (hasUsageStatsPermission(context)) {
                harvestAppIconsIfDue(context, dbPath, sourceId, System.currentTimeMillis(), limit = 120)
            }
        }

        internal fun captureAppIcon(
            pm: PackageManager,
            dbPath: String,
            key: String,
            nowMs: Long = System.currentTimeMillis(),
        ): ByteArray? {
            if (!key.startsWith("android:")) return null
            val packageName = key.removePrefix("android:")
            if (packageName.isBlank()) return null
            // Activity aliases can have their own icon. Isolate lookup AND
            // rendering failures so the application resource still gets a turn.
            val result = firstUsableIcon<Drawable>(
                load = listOf(
                    {
                        pm.getLaunchIntentForPackage(packageName)?.component?.let { component ->
                            val info = pm.getActivityInfo(component, PackageManager.ComponentInfoFlags.of(0L))
                            if (info.iconResource != 0) pm.getActivityIcon(component) else null
                        }
                    },
                    {
                        val info = pm.getApplicationInfo(
                            packageName,
                            PackageManager.ApplicationInfoFlags.of(0L),
                        )
                        if (info.icon != 0) pm.getApplicationIcon(info) else null
                    },
                    {
                        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                            .setPackage(packageName)
                        pm.queryIntentActivities(intent, PackageManager.ResolveInfoFlags.of(0L))
                            .firstOrNull { it.iconResource != 0 }?.loadIcon(pm)
                    },
                ),
                render = ::renderDrawableToPng,
            )
            val png = result.bytes
            if (png != null && NativeBridge.nativeRememberAppIcon(dbPath, key, png, nowMs)) return png
            NativeBridge.nativeRecordIconFailure(dbPath, key, result.failure ?: "storage", nowMs)
            return null
        }

        private fun renderDrawableToPng(drawable: Drawable): ByteArray? {
            for (dim in intArrayOf(64, 48, 32)) {
                val bitmap = Bitmap.createBitmap(dim, dim, Bitmap.Config.ARGB_8888)
                try {
                    val canvas = Canvas(bitmap)
                    drawIconToCanvas(drawable, canvas, dim)
                    if (!hasVisiblePixels(bitmap, dim)) continue
                    val baos = ByteArrayOutputStream(4096)
                    if (bitmap.compress(Bitmap.CompressFormat.PNG, 100, baos)) {
                        val bytes = baos.toByteArray()
                        if (bytes.size in 32..MAX_ICON_PNG_BYTES) {
                            return bytes
                        }
                    }
                } finally {
                    bitmap.recycle()
                }
            }
            return null
        }

        private fun drawIconToCanvas(drawable: Drawable, canvas: Canvas, dim: Int) {
            if (drawable is AdaptiveIconDrawable) {
                val bg = drawable.background?.let { it.constantState?.newDrawable()?.mutate() ?: it }
                val fg = drawable.foreground?.let { it.constantState?.newDrawable()?.mutate() ?: it }
                if (bg != null || fg != null) {
                    // Map the 72dp safe viewport inside the 108dp adaptive layers cleanly to [0, dim].
                    val inset = dim / 4
                    bg?.setBounds(-inset, -inset, dim + inset, dim + inset)
                    bg?.draw(canvas)
                    fg?.setBounds(-inset, -inset, dim + inset, dim + inset)
                    fg?.draw(canvas)
                    return
                }
            }
            val copy = drawable.constantState?.newDrawable()?.mutate() ?: drawable
            val iw = copy.intrinsicWidth
            val ih = copy.intrinsicHeight
            if (iw > 0 && ih > 0 && iw != ih) {
                val scale = minOf(dim.toFloat() / iw, dim.toFloat() / ih)
                val w = maxOf(1, (iw * scale).toInt())
                val h = maxOf(1, (ih * scale).toInt())
                val left = (dim - w) / 2
                val top = (dim - h) / 2
                copy.setBounds(left, top, left + w, top + h)
            } else {
                copy.setBounds(0, 0, dim, dim)
            }
            copy.draw(canvas)
        }

        private fun hasVisiblePixels(bitmap: Bitmap, dim: Int): Boolean {
            val pixels = IntArray(dim * dim)
            bitmap.getPixels(pixels, 0, dim, 0, 0, dim, dim)
            for (px in pixels) {
                if ((px ushr 24) >= 16) return true
            }
            return false
        }
    }
}
