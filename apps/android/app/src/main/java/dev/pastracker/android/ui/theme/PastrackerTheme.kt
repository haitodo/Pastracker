package dev.pastracker.android.ui.theme

import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Immutable
data class PastrackerColors(
    val canvas: Color,
    val navigation: Color,
    val card: Color,
    val well: Color,
    val borderSubtle: Color,
    val borderStrong: Color,
    val textPrimary: Color,
    val textSecondary: Color,
    val textMuted: Color,
    val stamp: Color,
    val stampSoft: Color,
    val stampText: Color,
    val catWork: Color,
    val catSocial: Color,
    val catFun: Color,
    val catOther: Color,
    val catAway: Color,
    val devPc: Color,
    val devAndroid: Color,
    val devAndroidSoft: Color,
    val devAndroidText: Color,
)

// Daylight Light Palette — unified with Windows Tauri `[data-theme="light"]`
val LightPastrackerColors = PastrackerColors(
    canvas = Color(0xFFF6F7F9),
    navigation = Color(0xFFF1F3F6),
    card = Color(0xFFFFFFFF),
    well = Color(0xFFECEEF2),
    borderSubtle = Color(0xFFE5E7EC),
    borderStrong = Color(0xFFCFD4DE),
    textPrimary = Color(0xFF141417),
    textSecondary = Color(0xFF52525B),
    textMuted = Color(0xFF767682),
    stamp = Color(0xFF0284C7),
    stampSoft = Color(0xFFE0F2FE),
    stampText = Color(0xFF0369A1),
    catWork = Color(0xFF0284C7),
    catSocial = Color(0xFF7C3AED),
    catFun = Color(0xFFEA580C),
    catOther = Color(0xFF64748B),
    catAway = Color(0xFF9CA3AF),
    devPc = Color(0xFF0284C7),
    devAndroid = Color(0xFFD97706),
    devAndroidSoft = Color(0xFFFEF3C7),
    devAndroidText = Color(0xFF92400E),
)

// Obsidian Carbon Dark Palette — unified with Windows Tauri `[data-theme="dark"]`
val DarkPastrackerColors = PastrackerColors(
    canvas = Color(0xFF0B0B0D),
    navigation = Color(0xFF0D0D10),
    card = Color(0xFF121216),
    well = Color(0xFF1B1B22),
    borderSubtle = Color(0xFF1E1E24),
    borderStrong = Color(0xFF2D2D36),
    textPrimary = Color(0xFFF4F4F6),
    textSecondary = Color(0xFFA1A1AA),
    textMuted = Color(0xFF71717A),
    stamp = Color(0xFF29B6F6),
    stampSoft = Color(0xFF142938),
    stampText = Color(0xFF7DD3FC),
    catWork = Color(0xFF29B6F6),
    catSocial = Color(0xFFA78BFA),
    catFun = Color(0xFFFB923C),
    catOther = Color(0xFF64748B),
    catAway = Color(0xFF52525B),
    devPc = Color(0xFF29B6F6),
    devAndroid = Color(0xFFF59E0B),
    devAndroidSoft = Color(0xFF2E210D),
    devAndroidText = Color(0xFFFCD34D),
)

val LocalPastrackerColors = staticCompositionLocalOf { DarkPastrackerColors }

// システム標準の Noto Sans JP / Monospace を利用（外部通信ゼロ）
val MonoFont: FontFamily = FontFamily.Monospace
val SansFont: FontFamily = FontFamily.SansSerif

fun parseHexColor(hex: String, fallback: Color = Color(0xFF29B6F6)): Color {
    val clean = hex.removePrefix("#")
    return if (clean.length == 6) {
        runCatching { Color(0xFF000000L or clean.toLong(16)) }.getOrDefault(fallback)
    } else {
        fallback
    }
}

fun formatDurationShort(sec: Int): String {
    val s = maxOf(0, sec)
    val h = s / 3600
    val m = (s % 3600) / 60
    return when {
        h > 0 && m > 0 -> "${h}時間${m}分"
        h > 0 -> "${h}時間"
        m > 0 -> "${m}分"
        else -> if (s > 0) "${s}秒" else "0分"
    }
}

fun formatTimestampShortJa(epochMs: Long): String {
    if (epochMs <= 0L) return "未実行"
    return runCatching {
        SimpleDateFormat("M/d HH:mm", Locale.JAPAN).format(Date(epochMs))
    }.getOrDefault("—")
}

fun formatCategoryLabel(category: String): String = when (category) {
    "productivity", "work" -> "仕事・開発"
    "research" -> "調査・学習"
    "social", "communication" -> "コミュニケーション"
    "entertainment", "distraction" -> "エンタメ・SNS"
    "away" -> "離席・休憩"
    else -> "その他"
}
