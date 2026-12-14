package dev.pastracker.android.ui.components

import android.content.Context
import android.graphics.BitmapFactory
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.pastracker.android.PastrackerApplication
import dev.pastracker.android.collector.UsageCollectWorker
import dev.pastracker.android.core.NativeBridge
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private object AppIconBitmapCache {
    private val cache = LruCache<String, ImageBitmap>(64)
    private val misses = HashSet<String>()

    @Synchronized
    fun get(key: String): ImageBitmap? = cache.get(key)

    @Synchronized
    fun isKnownMiss(key: String): Boolean = misses.contains(key)

    @Synchronized
    fun put(key: String, bitmap: ImageBitmap) {
        misses.remove(key)
        cache.put(key, bitmap)
    }

    @Synchronized
    fun markMiss(key: String) {
        if (misses.size < 256) {
            misses.add(key)
        }
    }

    fun loadOrExtract(context: Context, entityKey: String): ImageBitmap? {
        get(entityKey)?.let { return it }
        if (isKnownMiss(entityKey)) return null
        val dbPath = PastrackerApplication.dbPath(context)
        var png = runCatching { NativeBridge.nativeGetAppIconPng(dbPath, entityKey) }.getOrNull()
        if (png == null && entityKey.startsWith("android:")) {
            val pkg = entityKey.removePrefix("android:")
            png = UsageCollectWorker.extractAppIconPng(context.packageManager, pkg)
            if (png != null) {
                runCatching {
                    NativeBridge.nativeRememberAppIcon(dbPath, entityKey, png, System.currentTimeMillis())
                }
            }
        }
        val decoded = png?.let { bytes ->
            runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap() }.getOrNull()
        }
        if (decoded != null) {
            put(entityKey, decoded)
        } else {
            markMiss(entityKey)
        }
        return decoded
    }
}

@Composable
internal fun AppEntityBadge(
    entityKey: String?,
    brandColor: Color,
    size: Dp = 22.dp,
    fallbackDotSize: Dp = 8.dp,
) {
    val context = LocalContext.current
    val key = entityKey?.takeIf { it.startsWith("android:") || it.startsWith("windows:") }
    var icon by remember(key) { mutableStateOf(key?.let(AppIconBitmapCache::get)) }

    LaunchedEffect(key) {
        if (key != null && icon == null && !AppIconBitmapCache.isKnownMiss(key)) {
            icon = withContext(Dispatchers.IO) {
                AppIconBitmapCache.loadOrExtract(context.applicationContext, key)
            }
        }
    }

    val currentIcon = icon
    if (currentIcon != null) {
        Image(
            bitmap = currentIcon,
            contentDescription = null,
            contentScale = ContentScale.Crop,
            modifier = Modifier
                .size(size)
                .clip(RoundedCornerShape(maxOf(4.dp, size * 0.24f))),
        )
    } else {
        Box(Modifier.size(size), contentAlignment = Alignment.Center) {
            Box(Modifier.size(fallbackDotSize).background(brandColor, CircleShape))
        }
    }
}
