package dev.pastracker.android.ui.timeline

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.unit.dp
import dev.pastracker.android.ui.components.ControlShape
import dev.pastracker.android.ui.theme.PastrackerColors
import dev.pastracker.android.ui.theme.parseHexColor

internal fun Modifier.activityBlock(
    colors: PastrackerColors,
    category: Color,
    breakdown: List<CategorySegment>,
    selected: Boolean,
    week: Boolean,
): Modifier {
    val background = category.copy(alpha = 0.07f).compositeOver(colors.canvas)
    val border = if (selected) colors.textSecondary else category.copy(alpha = 0.14f).compositeOver(colors.borderSubtle)
    return clip(ControlShape)
        .background(background)
        .border(if (selected) 2.dp else 1.dp, border, ControlShape)
        .drawWithCache {
            val width = if (week) 3.dp.toPx() else 4.dp.toPx()
            val x = if (week) 3.dp.toPx() else 5.dp.toPx()
            val y = minOf(6.dp.toPx(), size.height * 0.15f)
            val visible = breakdown.take(5)
            val stripe = if (visible.size < 2) {
                val single = visible.firstOrNull()?.categoryColor?.let { parseHexColor(it, category) }
                SolidColor(colors.categoryAccent(single ?: category))
            } else {
                // Adjacent color stops keep the stripe continuous, including on very short blocks.
                val total = visible.sumOf { it.durationSec.coerceAtLeast(1) }.toFloat()
                var end = 0f
                val stops = visible.flatMapIndexed { index, segment ->
                    val color = colors.categoryAccent(parseHexColor(segment.categoryColor, category))
                    val start = end
                    val share = (segment.durationSec / total).coerceAtLeast(0.05f)
                    end = if (index == visible.lastIndex) 1f else (start + share).coerceAtMost(1f)
                    listOf(start to color, end to color)
                }
                Brush.verticalGradient(*stops.toTypedArray(), startY = y, endY = size.height - y)
            }
            onDrawBehind {
                drawRoundRect(
                    brush = stripe,
                    topLeft = Offset(x, y),
                    size = Size(width, size.height - 2 * y),
                    cornerRadius = CornerRadius(width / 2, width / 2),
                )
            }
        }
}
