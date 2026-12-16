package dev.pastracker.android.ui.theme

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.colorspace.ColorSpaces
import androidx.compose.ui.graphics.luminance
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PastrackerThemeTest {
    @Test
    fun primaryActionsAndSecondaryLabelsStayLegibleInBothThemes() {
        for (theme in listOf(LightPastrackerColors, DarkPastrackerColors)) {
            assertEquals(theme.stamp.red, theme.stamp.green)
            assertEquals(theme.stamp.red, theme.stamp.blue)
            assertContrast(theme.stampOn, theme.stamp)
            assertContrast(theme.textPrimary, theme.canvas)
            assertContrast(theme.textSecondary, theme.panel)
            assertContrast(theme.textMuted, theme.well)
            assertContrast(theme.textMuted, theme.chrome)
        }
    }

    @Test
    fun categoryMarksClampLightnessAndKeepAlreadyVisibleColors() {
        val dark = DarkPastrackerColors
        val light = LightPastrackerColors
        val bright = Color(0xFFFB923C)
        val deep = Color(0xFF4154B3)
        assertEquals(bright, dark.categoryAccent(bright))
        assertEquals(deep, light.categoryAccent(deep))
        assertEquals(0.64f, dark.categoryAccent(Color.Black).convert(ColorSpaces.Oklab).red, 0.005f)
        assertEquals(0.54f, light.categoryAccent(Color.White).convert(ColorSpaces.Oklab).red, 0.005f)
    }

    private fun assertContrast(text: Color, background: Color) {
        val first = text.luminance()
        val second = background.luminance()
        val contrast = (maxOf(first, second) + 0.05f) / (minOf(first, second) + 0.05f)
        assertTrue("Contrast of $text against $background was $contrast", contrast >= 4.5f)
    }
}
