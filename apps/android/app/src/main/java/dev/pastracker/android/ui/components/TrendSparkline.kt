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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.MonoFont
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.formatDurationCompact
import dev.pastracker.android.ui.theme.formatDurationShort
import kotlin.math.max

/**
 * Compact 14-day sparkline matching Windows `StockSparkline`.
 */
@Composable
internal fun MiniSparkline(
    values: List<Int>,
    modifier: Modifier = Modifier.width(64.dp).height(22.dp),
    accentColor: Color = LocalPastrackerColors.current.stamp,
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
            brush = Brush.verticalGradient(
                colors = listOf(accentColor.copy(alpha = 0.28f), accentColor.copy(alpha = 0.02f)),
                startY = padTop,
                endY = baselineY,
            ),
        )
        drawPath(
            path = linePath,
            color = accentColor,
            style = Stroke(width = 1.5.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round),
        )
        drawCircle(
            color = accentColor,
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
            .background(colors.elevated, ControlShape)
            .border(1.dp, colors.borderSubtle, ControlShape)
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column {
                Text(
                    text = "利用時間の推移（${rangeDays}日間）",
                    fontFamily = SansFont,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.textPrimary,
                )
                Text(
                    text = "合計 ${formatDurationShort(totalSec)} · 稼働 ${activeDays30d}日 · 平均 ${formatDurationCompact(avgDaily30dSec)}/日",
                    fontFamily = MonoFont,
                    fontSize = 10.sp,
                    color = colors.textMuted,
                )
            }
            CompactSegments(
                options = listOf(7 to "7日", 14 to "14日", 30 to "30日"),
                selected = rangeDays,
                onSelect = { rangeDays = it },
                modifier = Modifier.width(126.dp),
                height = 26.dp,
            )
        }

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
                brush = Brush.verticalGradient(
                    colors = listOf(colors.stamp.copy(alpha = 0.28f), colors.stamp.copy(alpha = 0.02f)),
                    startY = padTop,
                    endY = bottomY,
                ),
            )
            drawPath(
                path = linePath,
                color = colors.stamp,
                style = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round),
            )
            drawCircle(color = colors.stamp, radius = 3.2.dp.toPx(), center = Offset(lastX, lastY))
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text("${rangeDays}日前", fontFamily = MonoFont, fontSize = 9.5.sp, color = colors.textMuted)
            Text("最大 ${formatDurationCompact(maxSec)}", fontFamily = MonoFont, fontSize = 9.5.sp, color = colors.textMuted)
            Text("今日", fontFamily = MonoFont, fontSize = 9.5.sp, color = colors.textMuted)
        }
    }
}
