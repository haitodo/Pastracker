package dev.pastracker.android.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.colorspace.ColorSpaces
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.sp
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Immutable
data class PastrackerColors(
    val isDark: Boolean,
    val canvas: Color,
    val navigation: Color,
    val chrome: Color,
    val panel: Color,
    val popover: Color,
    val card: Color,
    val elevated: Color,
    val well: Color,
    val borderHairline: Color,
    val borderSubtle: Color,
    val borderStrong: Color,
    val borderActive: Color,
    val textPrimary: Color,
    val textSecondary: Color,
    val textMuted: Color,
    val stamp: Color,
    val stampSoft: Color,
    val stampOn: Color,
    val chartLine: Color,
    val chartBright: Color,
    val statusLive: Color,
    val statusDanger: Color,
    val catWork: Color,
    val catSocial: Color,
    val catFun: Color,
    val catOther: Color,
    val catAway: Color,
    val devPc: Color,
    val devAndroid: Color,
    val devAndroidSoft: Color,
    val statusWarn: Color,
) {
    val buttonEdge = if (isDark) Color(0xFF302F35) else borderStrong
    val selectedEdge = if (isDark) Color(0xFF3B3A41) else borderActive
    val selectedSurface = if (isDark) Color(0xFF2E2D33) else elevated
    val selectedFace = Brush.verticalGradient(
        if (isDark) listOf(Color(0xFF343339), Color(0xFF28272D))
        else listOf(Color.White, Color(0xFFF4F4F4)),
    )
    val controlFace = Brush.verticalGradient(
        if (isDark) listOf(Color(0xFF26252A), Color(0xFF1D1C21))
        else listOf(Color.White, Color(0xFFF2F2F2)),
    )
    val chipFace = Brush.verticalGradient(
        if (isDark) listOf(Color(0xFF26252A), Color(0xFF1D1C21))
        else listOf(Color.White, Color(0xFFF4F4F4)),
    )

    // Match categoryAccent.ts. Only small marks use the clamped OKLab lightness.
    fun categoryAccent(color: Color): Color {
        val lab = color.convert(ColorSpaces.Oklab)
        val lightness = if (isDark) lab.red.coerceAtLeast(0.64f) else lab.red.coerceAtMost(0.54f)
        if (lightness == lab.red) return color
        return lab.copy(red = lightness).convert(ColorSpaces.Srgb)
    }
}

// Daylight Light Palette — unified with Windows Tauri `[data-theme="light"]`
val LightPastrackerColors = PastrackerColors(
    isDark = false,
    canvas = Color.White,
    navigation = Color(0xFFF0F0F0),
    chrome = Color(0xFFFAFAFA),
    panel = Color(0xFFFAFAFA),
    popover = Color.White,
    card = Color.White,
    elevated = Color(0xFFEDEDED),
    well = Color(0xFFEBEBEB),
    borderHairline = Color(0x0F171717),
    borderSubtle = Color(0xFFE5E5E5),
    borderStrong = Color(0xFFCECECE),
    borderActive = Color(0xFF828282),
    textPrimary = Color(0xFF161616),
    textSecondary = Color(0xFF545454),
    textMuted = Color(0xFF656565),
    stamp = Color(0xFF323232),
    stampSoft = Color(0x12000000),
    stampOn = Color.White,
    chartLine = Color(0xFF0D9488),
    chartBright = Color(0xFF0F766E),
    statusLive = Color(0xFF16A34A),
    statusDanger = Color(0xFFDC2626),
    catWork = Color(0xFF0284C7),
    catSocial = Color(0xFF7C3AED),
    catFun = Color(0xFFEA580C),
    catOther = Color(0xFF64748B),
    catAway = Color(0xFFA3A3A3),
    devPc = Color(0xFF0284C7),
    devAndroid = Color(0xFFD97706),
    devAndroidSoft = Color(0xFFFEF3C7),
    statusWarn = Color(0xFFB45309),
)

// Obsidian Carbon Dark Palette — unified with Windows Tauri `[data-theme="dark"]`
val DarkPastrackerColors = PastrackerColors(
    isDark = true,
    canvas = Color(0xFF101010),
    navigation = Color(0xFF090909),
    chrome = Color(0xFF161616),
    panel = Color(0xFF1E1E1E),
    popover = Color(0xFF1D1D1D),
    card = Color(0xFF1A1A1A),
    elevated = Color(0xFF252525),
    well = Color(0xFF111111),
    borderHairline = Color(0x17FFFFFF),
    borderSubtle = Color(0xFF2C2C2C),
    borderStrong = Color(0xFF454545),
    borderActive = Color(0xFF747474),
    textPrimary = Color(0xFFF4F4F4),
    textSecondary = Color(0xFFC4C4C4),
    textMuted = Color(0xFFA3A3A3),
    stamp = Color(0xFFDEDEDE),
    stampSoft = Color(0x17FFFFFF),
    stampOn = Color(0xFF141414),
    chartLine = Color(0xFF20B8A0),
    chartBright = Color(0xFF2DD4BF),
    statusLive = Color(0xFF22C55E),
    statusDanger = Color(0xFFF87171),
    catWork = Color(0xFF29B6F6),
    catSocial = Color(0xFFA78BFA),
    catFun = Color(0xFFFB923C),
    catOther = Color(0xFF64748B),
    catAway = Color(0xFF545454),
    devPc = Color(0xFF29B6F6),
    devAndroid = Color(0xFFF59E0B),
    devAndroidSoft = Color(0x24F59E0B),
    statusWarn = Color(0xFFFBBF24),
)

val LocalPastrackerColors = staticCompositionLocalOf { DarkPastrackerColors }

val SansFont: FontFamily = FontFamily.SansSerif
val TabularStyle = TextStyle(fontFamily = SansFont, fontFeatureSettings = "tnum, zero")
private val AppTypography = Typography(
    bodyLarge = TabularStyle.copy(fontSize = 13.sp, letterSpacing = 0.sp),
    bodySmall = TabularStyle.copy(fontSize = 12.sp, letterSpacing = 0.sp),
)

@Composable
internal fun PastrackerTheme(colors: PastrackerColors, content: @Composable () -> Unit) {
    val base = if (colors.isDark) darkColorScheme() else lightColorScheme()
    MaterialTheme(
        typography = AppTypography,
        colorScheme = base.copy(
            primary = colors.stamp,
            onPrimary = colors.stampOn,
            primaryContainer = colors.elevated,
            onPrimaryContainer = colors.textPrimary,
            secondary = colors.textSecondary,
            onSecondary = colors.canvas,
            background = colors.canvas,
            onBackground = colors.textPrimary,
            surface = colors.card,
            surfaceTint = Color.Transparent,
            onSurface = colors.textPrimary,
            onSurfaceVariant = colors.textSecondary,
            outline = colors.borderStrong,
            outlineVariant = colors.borderActive,
            error = colors.statusDanger,
        ),
    ) {
        CompositionLocalProvider(LocalPastrackerColors provides colors, content = content)
    }
}

fun parseHexColor(hex: String, fallback: Color = Color(0xFF29B6F6)): Color {
    val clean = hex.trim().removePrefix("#")
    return if (clean.length == 6) {
        runCatching { Color(0xFF000000L or clean.toLong(16)) }.getOrDefault(fallback)
    } else {
        fallback
    }
}

fun mixColor(base: Color, accent: Color, accentWeight: Float): Color =
    lerp(base, accent, accentWeight.coerceIn(0f, 1f))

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

fun formatDurationCompact(sec: Int): String {
    val s = maxOf(0, sec)
    val h = s / 3600
    val m = (s % 3600) / 60
    return when {
        h > 0 && m > 0 -> "${h}h ${m}m"
        h > 0 -> "${h}h"
        m > 0 -> "${m}m"
        s > 0 -> "${s}s"
        else -> "0m"
    }
}

fun formatStepDuration(sec: Int): String {
    val s = maxOf(0, sec)
    return if (s < 60) "${s}s" else formatDurationCompact(s)
}

fun initialsFor(name: String): String {
    val trimmed = name.trim()
    if (trimmed.isEmpty()) return "?"
    val parts = trimmed.split(Regex("[\\s._-]+")).filter { it.isNotEmpty() }
    if (parts.size >= 2) {
        val a = parts[0].first()
        val b = parts[1].first()
        if (a.code < 128 && b.code < 128) {
            return "${a.uppercaseChar()}${b.uppercaseChar()}"
        }
    }
    return trimmed.take(2).uppercase(Locale.US)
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

fun formatEntityTypeLabel(entityType: String): String = when (entityType) {
    "website" -> "Webサイト"
    "app" -> "アプリ"
    else -> entityType
}
