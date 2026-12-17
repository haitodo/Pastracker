package dev.pastracker.android.collector

internal enum class AutoSyncDecision { RUN, FRESH, RETRY_LATER }

// Compare wall times so the cooldown survives process death. A clock correction
// must not leave the device waiting for a timestamp in the future.
internal fun autoSyncDecision(now: Long, success: Long, failure: Long): AutoSyncDecision {
    fun recent(at: Long, duration: Long) = at > 0 && at <= now && now - at < duration
    return when {
        recent(failure, 60_000) -> AutoSyncDecision.RETRY_LATER
        recent(success, 300_000) -> AutoSyncDecision.FRESH
        else -> AutoSyncDecision.RUN
    }
}
