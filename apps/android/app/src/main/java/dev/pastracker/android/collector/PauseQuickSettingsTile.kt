package dev.pastracker.android.collector

import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import dev.pastracker.android.PastrackerApplication
import dev.pastracker.android.core.NativeBridge

/**
 * 1-tap Quick Settings Tile for 1-hour Timed Pause (auto-resume) with zero idle memory overhead.
 */
class PauseQuickSettingsTile : TileService() {

    override fun onStartListening() {
        super.onStartListening()
        refreshTile()
    }

    override fun onClick() {
        super.onClick()
        val prefs = getSharedPreferences("pastracker_ce_prefs", MODE_PRIVATE)
        val currentlyPaused = prefs.getBoolean("qs_paused", false)
        val dbPath = PastrackerApplication.dbPath(this)
        val sourceId = PastrackerApplication.sourceId(this)
        val nowMs = System.currentTimeMillis()

        if (currentlyPaused) {
            NativeBridge.nativeResume(dbPath, sourceId, nowMs)
            prefs.edit().putBoolean("qs_paused", false).apply()
        } else {
            NativeBridge.nativeSetPause(dbPath, nowMs, 60)
            prefs.edit().putBoolean("qs_paused", true).apply()
        }
        refreshTile()
    }

    private fun refreshTile() {
        val tile = qsTile ?: return
        val paused = getSharedPreferences("pastracker_ce_prefs", MODE_PRIVATE)
            .getBoolean("qs_paused", false)
        tile.state = if (paused) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
        tile.subtitle = if (paused) "一時停止中（1時間後に自動再開）" else "記録中"
        tile.updateTile()
    }
}
