package dev.pastracker.android.ui.components

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.MonoFont
import dev.pastracker.android.ui.theme.SansFont

internal val PanelShape = RoundedCornerShape(8.dp)
internal val ControlShape = RoundedCornerShape(6.dp)

@Composable
internal fun CompactPanel(
    title: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = LocalPastrackerColors.current
    Column(
        modifier = Modifier.fillMaxWidth().background(colors.card, PanelShape)
            .border(1.dp, colors.borderSubtle, PanelShape).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (title != null) {
            Text(title, fontFamily = SansFont, fontSize = 14.sp, fontWeight = FontWeight.SemiBold,
                color = colors.textPrimary)
        }
        content()
    }
}

@Composable
internal fun CompactAction(
    label: String? = null,
    modifier: Modifier = Modifier,
    icon: AppIcon? = null,
    description: String? = null,
    enabled: Boolean = true,
    outlined: Boolean = false,
    highlighted: Boolean = false,
    warning: Boolean = false,
    onClick: () -> Unit,
) {
    val colors = LocalPastrackerColors.current
    val foreground = when {
        !enabled -> colors.textMuted.copy(alpha = 0.65f)
        warning -> colors.devAndroidText
        highlighted -> colors.stampText
        else -> colors.textSecondary
    }
    val background = when {
        warning -> colors.devAndroidSoft
        highlighted -> colors.stampSoft
        outlined -> colors.card
        else -> Color.Transparent
    }
    val outline = if (outlined) Modifier.border(1.dp, colors.borderStrong, ControlShape) else Modifier
    Box(
        modifier.defaultMinSize(minWidth = 48.dp, minHeight = 48.dp).clip(ControlShape)
            .semantics { if (label == null && description != null) contentDescription = description }
            .clickable(enabled = enabled, onClickLabel = description, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            Modifier.defaultMinSize(minWidth = 32.dp, minHeight = 32.dp)
                .background(background, ControlShape).then(outline)
                .padding(horizontal = if (label != null) 9.dp else 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally),
        ) {
            if (icon != null) OutlineIcon(icon, foreground)
            if (label != null) Text(label, fontFamily = SansFont, fontSize = 12.sp, fontWeight = FontWeight.Medium,
                color = foreground, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
internal fun <T> CompactSegments(
    options: List<Pair<T, String>>,
    selected: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPastrackerColors.current
    Box(modifier.heightIn(min = 48.dp), contentAlignment = Alignment.Center) {
        Box(Modifier.fillMaxWidth().height(32.dp).background(colors.well, ControlShape)
            .border(1.dp, colors.borderSubtle, ControlShape))
        Row(Modifier.fillMaxWidth().selectableGroup()) {
            options.forEach { (value, label) ->
                val active = value == selected
                Box(
                    Modifier.weight(1f).heightIn(min = 48.dp).clip(ControlShape)
                        .selectable(active, role = Role.Tab) { onSelect(value) }
                        .padding(horizontal = 3.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Box(
                        Modifier.fillMaxWidth().heightIn(min = 26.dp)
                            .background(if (active) colors.stampSoft else Color.Transparent, ControlShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(label, fontFamily = SansFont, fontSize = 12.sp, fontWeight = FontWeight.Medium,
                            color = if (active) colors.stampText else colors.textSecondary,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }
    }
}

@Composable
internal fun CompactListRow(
    title: String,
    subtitle: String,
    value: String? = null,
    expanded: Boolean = false,
    leading: @Composable (() -> Unit)? = null,
) {
    val colors = LocalPastrackerColors.current
    Row(
        modifier = Modifier.fillMaxWidth().heightIn(min = 46.dp).padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        leading?.invoke()
        Column(Modifier.weight(1f)) {
            Text(title, color = colors.textPrimary, fontFamily = SansFont, fontSize = 13.sp,
                fontWeight = FontWeight.Medium, maxLines = if (expanded) Int.MAX_VALUE else 2,
                overflow = TextOverflow.Ellipsis)
            Text(subtitle, color = colors.textSecondary, fontFamily = SansFont, fontSize = 11.sp,
                maxLines = if (expanded) Int.MAX_VALUE else 1, overflow = TextOverflow.Ellipsis)
        }
        if (value != null) Text(value, color = colors.textPrimary, fontFamily = MonoFont,
            fontSize = 12.sp, fontWeight = FontWeight.Medium, maxLines = 1)
    }
}

internal enum class AppIcon { Timeline, Apps, Web, Settings, Previous, Next, Refresh, Pause, Play, Search }

@Composable
internal fun OutlineIcon(icon: AppIcon, tint: Color, modifier: Modifier = Modifier.size(16.dp)) {
    Canvas(modifier) {
        val unit = size.minDimension / 24f
        val stroke = 1.7f * unit
        fun point(x: Int, y: Int) = Offset(x * unit, y * unit)
        fun line(x1: Int, y1: Int, x2: Int, y2: Int) =
            drawLine(tint, point(x1, y1), point(x2, y2), stroke, StrokeCap.Round)
        fun ring(x: Int, y: Int, radius: Int) =
            drawCircle(tint, radius * unit, point(x, y), style = Stroke(stroke))
        fun box(x: Int, y: Int, width: Int, height: Int) = drawRoundRect(
            tint, point(x, y), Size(width * unit, height * unit), CornerRadius(2 * unit), style = Stroke(stroke),
        )

        when (icon) {
            AppIcon.Timeline -> {
                ring(12, 12, 9)
                line(12, 7, 12, 12)
                line(12, 12, 16, 14)
            }
            AppIcon.Apps -> {
                box(3, 3, 7, 7)
                box(14, 3, 7, 7)
                box(3, 14, 7, 7)
                box(14, 14, 7, 7)
            }
            AppIcon.Web -> {
                box(3, 4, 18, 16)
                line(3, 9, 21, 9)
                line(7, 14, 16, 14)
                line(7, 17, 12, 17)
            }
            AppIcon.Settings -> {
                line(4, 6, 8, 6)
                ring(10, 6, 2)
                line(12, 6, 20, 6)
                line(4, 12, 14, 12)
                ring(16, 12, 2)
                line(18, 12, 20, 12)
                line(4, 18, 6, 18)
                ring(8, 18, 2)
                line(10, 18, 20, 18)
            }
            AppIcon.Previous -> {
                line(14, 6, 8, 12)
                line(8, 12, 14, 18)
            }
            AppIcon.Next -> {
                line(10, 6, 16, 12)
                line(16, 12, 10, 18)
            }
            AppIcon.Refresh -> {
                drawArc(tint, 0f, 310f, false, point(4, 4), Size(16 * unit, 16 * unit), style = Stroke(stroke))
                line(20, 4, 20, 10)
                line(14, 10, 20, 10)
            }
            AppIcon.Pause -> {
                line(9, 6, 9, 18)
                line(15, 6, 15, 18)
            }
            AppIcon.Play -> {
                line(8, 5, 18, 12)
                line(18, 12, 8, 19)
                line(8, 19, 8, 5)
            }
            AppIcon.Search -> {
                ring(10, 10, 6)
                line(15, 15, 20, 20)
            }
        }
    }
}
