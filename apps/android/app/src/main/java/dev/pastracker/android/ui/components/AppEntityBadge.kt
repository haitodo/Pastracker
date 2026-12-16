package dev.pastracker.android.ui.components

import android.content.Context
import android.graphics.BitmapFactory
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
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
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.pastracker.android.PastrackerApplication
import dev.pastracker.android.collector.UsageCollectWorker
import dev.pastracker.android.core.NativeBridge
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.initialsFor
import dev.pastracker.android.ui.theme.mixColor
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private object AppIconBitmapCache {
    private val cache = LruCache<String, ImageBitmap>(96)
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
        if (misses.size < 384) {
            misses.add(key)
        }
    }

    @Synchronized
    fun clearMisses() {
        misses.clear()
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

internal fun refreshCachedAppIcons() {
    AppIconBitmapCache.clearMisses()
}

@Composable
internal fun AppEntityBadge(
    entityKey: String?,
    brandColor: Color,
    displayName: String = "",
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

    val radius = maxOf(4.dp, size * 0.24f)
    val shape = RoundedCornerShape(radius)
    val currentIcon = icon
    if (currentIcon != null) {
        Image(
            bitmap = currentIcon,
            contentDescription = null,
            contentScale = ContentScale.Crop,
            modifier = Modifier
                .size(size)
                .clip(shape),
        )
    } else {
        val label = displayName.ifBlank { entityKey.orEmpty().substringAfterLast(':').removePrefix("www.") }
        val small = size < 18.dp
        val initials = initialsFor(label)
        val monogram = if (small) initials.take(initials.offsetByCodePoints(0, 1)) else initials
        val badgeBg = mixColor(Color(0xFF161616), brandColor, 0.84f)
        // The monogram is part of the fixed-size icon, independent of the label's font scale.
        val fontSp = with(LocalDensity.current) { (size * if (small) 0.62f else 0.42f).toSp() }
        Box(
            Modifier
                .size(size)
                .clip(shape)
                .background(badgeBg),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = monogram,
                color = Color.White,
                fontFamily = SansFont,
                fontSize = fontSp,
                lineHeight = fontSp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
            )
        }
    }
}
