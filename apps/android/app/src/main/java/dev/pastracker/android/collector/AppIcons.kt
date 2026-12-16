package dev.pastracker.android.collector

import android.content.pm.PackageManager
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

// WorkManager and the foreground UI run in the same process. No Compose classes
// need to be loaded by the worker when the application is in the background.
internal object AppIconUpdates {
    private val generation = MutableStateFlow(0L)
    val revision = generation.asStateFlow()

    fun invalidate() = generation.update { it + 1 }
}

internal data class IconAttempt(val bytes: ByteArray?, val failure: String?)

internal fun <T : Any> firstUsableIcon(load: List<() -> T?>, render: (T) -> ByteArray?): IconAttempt {
    var failure = "extract"
    for (candidate in load) {
        val drawable = try {
            candidate() ?: continue
        } catch (_: SecurityException) {
            failure = "permission"
            continue
        } catch (_: PackageManager.NameNotFoundException) {
            if (failure == "extract") failure = "package"
            continue
        } catch (_: Exception) {
            continue
        }
        try {
            render(drawable)?.let { return IconAttempt(it, null) }
        } catch (_: Exception) {
            // Some drawable implementations fail when drawn onto a software bitmap.
        }
        failure = "render"
    }
    return IconAttempt(null, failure)
}
