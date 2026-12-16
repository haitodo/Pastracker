package dev.pastracker.android.ui.components

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.PastrackerColors
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.formatDurationCompact
import dev.pastracker.android.ui.theme.formatDurationShort
import kotlin.math.max

private fun PastrackerColors.chartFill(top: Float, bottom: Float) = Brush.verticalGradient(
    0f to chartLine.copy(alpha = if (isDark) 0.30f else 0.20f),
    0.55f to chartLine.copy(alpha = if (isDark) 0.09f else 0.055f),
    1f to chartLine.copy(alpha = 0f),
    startY = top,
    endY = bottom,
)

/**
 * Compact 14-day sparkline matching Windows `StockSparkline`.
 */
@Composable
internal fun MiniSparkline(
    values: List<Int>,
    modifier: Modifier = Modifier.width(64.dp).height(22.dp),
) {
    val colors = LocalPastrackerColors.current
    Canvas(modifier) {
        val w = size.width
        val h = size.height
        val padTop = 3.dp.toPx()
        val padBottom = 3.dp.toPx()
        val plotH = (h - padTop - padBottom).coerceAtLeast(4f)
        val baselineY = h - padBottom

        drawLine(
            color = colors.borderSubtle,
            start = Offset(0f, baselineY),
            end = Offset(w, baselineY),
            strokeWidth = 1f,
        )

        if (values.size < 2) return@Canvas
        val maxVal = values.maxOrNull() ?: 0
        if (maxVal <= 0) return@Canvas

        val stepX = w / (values.size - 1).toFloat()
        val linePath = Path()
        val areaPath = Path()
        var lastX = 0f
        var lastY = baselineY

        values.forEachIndexed { idx, v ->
            val x = idx * stepX
            val frac = (v.toFloat() / maxVal.toFloat()).coerceIn(0f, 1f)
            val y = baselineY - frac * plotH
            if (idx == 0) {
                linePath.moveTo(x, y)
                areaPath.moveTo(x, baselineY)
                areaPath.lineTo(x, y)
            } else {
                linePath.lineTo(x, y)
                areaPath.lineTo(x, y)
            }
            lastX = x
            lastY = y
        }
        areaPath.lineTo(lastX, baselineY)
        areaPath.close()

        drawPath(
            path = areaPath,
            brush = colors.chartFill(padTop, baselineY),
        )
        drawPath(
            path = linePath,
            color = colors.chartLine,
            style = Stroke(width = 1.5.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round),
        )
        drawCircle(
            color = colors.chartBright,
            radius = 2.2.dp.toPx(),
            center = Offset(lastX, lastY),
        )
    }
}

/**
 * 7d / 14d / 30d trend area chart matching Windows `StockTrendChart`.
 */
@Composable
internal fun EntityTrendChart(
    values30d: List<Int>,
    activeDays30d: Int,
    avgDaily30dSec: Int,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPastrackerColors.current
    var rangeDays by remember { mutableIntStateOf(30) }
    val slice = remember(values30d, rangeDays) {
        if (values30d.size <= rangeDays) values30d else values30d.takeLast(rangeDays)
    }
    val maxSec = remember(slice) { max(60, slice.maxOrNull() ?: 0) }
    val totalSec = remember(slice) { slice.sum() }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.canvas, ControlShape)
            .border(1.dp, colors.borderSubtle, ControlShape)
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = "利用時間の推移",
                modifier = Modifier.weight(1f),
                fontSize = 12.5.sp,
                fontWeight = FontWeight.Medium,
                color = colors.textPrimary,
            )
            CompactSegments(
                options = listOf(7 to "7日", 14 to "14日", 30 to "30日"),
                selected = rangeDays,
                onSelect = { rangeDays = it },
                modifier = Modifier.width(126.dp),
                height = 26.dp,
            )
        }

        Text(
            text = "合計 ${formatDurationShort(totalSec)} · 稼働 ${activeDays30d}日 · 平均 ${formatDurationCompact(avgDaily30dSec)}/日",
            fontSize = 11.sp,
            color = colors.textSecondary,
        )

        Canvas(
            modifier = Modifier
                .fillMaxWidth()
                .height(92.dp),
        ) {
            val w = size.width
            val h = size.height
            val padTop = 8.dp.toPx()
            val padBottom = 8.dp.toPx()
            val plotH = (h - padTop - padBottom).coerceAtLeast(10f)
            val bottomY = h - padBottom

            // Horizontal reference lines (0%, 50%, 100%)
            listOf(padTop, padTop + plotH / 2f, bottomY).forEach { gy ->
                drawLine(
                    color = colors.borderSubtle,
                    start = Offset(0f, gy),
                    end = Offset(w, gy),
                    strokeWidth = 1f,
                )
            }

            if (slice.size < 2 || totalSec <= 0) return@Canvas
            val stepX = w / (slice.size - 1).toFloat()
            val linePath = Path()
            val areaPath = Path()
            var lastX = 0f
            var lastY = bottomY

            slice.forEachIndexed { idx, v ->
                val x = idx * stepX
                val y = bottomY - (v.toFloat() / maxSec.toFloat()).coerceIn(0f, 1f) * plotH
                if (idx == 0) {
                    linePath.moveTo(x, y)
                    areaPath.moveTo(x, bottomY)
                    areaPath.lineTo(x, y)
                } else {
                    linePath.lineTo(x, y)
                    areaPath.lineTo(x, y)
                }
                lastX = x
                lastY = y
            }
            areaPath.lineTo(lastX, bottomY)
            areaPath.close()

            drawPath(
                path = areaPath,
                brush = colors.chartFill(padTop, bottomY),
            )
            drawPath(
                path = linePath,
                color = colors.chartLine,
                style = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round),
            )
            drawCircle(color = colors.chartBright, radius = 3.2.dp.toPx(), center = Offset(lastX, lastY))
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text("${rangeDays}日前", fontFamily = SansFont, fontSize = 9.5.sp, color = colors.textMuted)
            Text("最大 ${formatDurationCompact(maxSec)}", fontFamily = SansFont, fontSize = 9.5.sp, color = colors.textMuted)
            Text("今日", fontFamily = SansFont, fontSize = 9.5.sp, color = colors.textMuted)
        }
    }
}
