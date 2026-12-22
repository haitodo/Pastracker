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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.PastrackerColors
import dev.pastracker.android.ui.theme.SansFont

internal val PanelShape = RoundedCornerShape(10.dp)
internal val ControlShape = RoundedCornerShape(7.dp)
internal val PillShape = RoundedCornerShape(50)
internal val SheetShape = RoundedCornerShape(topStart = 14.dp, topEnd = 14.dp)

private val CompactTouchSize = 40.dp
private val ControlHeight = 34.dp

internal fun Modifier.raisedPill(colors: PastrackerColors, selected: Boolean = false): Modifier =
    shadow(if (colors.isDark) 2.dp else 1.dp, PillShape)
        .background(if (selected && colors.isDark) colors.selectedFace else colors.controlFace, PillShape)
        .border(1.dp, if (selected) colors.selectedEdge else colors.buttonEdge, PillShape)

internal fun Modifier.segmentTrack(colors: PastrackerColors): Modifier =
    background(colors.well, PillShape).border(1.dp, colors.borderSubtle, PillShape)

@Composable
internal fun CompactPanel(
    title: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = LocalPastrackerColors.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.panel, PanelShape)
            .border(1.dp, colors.borderSubtle, PanelShape)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (title != null) {
            Text(
                title,
                fontFamily = SansFont,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                color = colors.textPrimary,
            )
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
    danger: Boolean = false,
    compactTouch: Boolean = false,
    onClick: () -> Unit,
) {
    val colors = LocalPastrackerColors.current
    val foreground = when {
        danger -> colors.statusDanger
        warning -> colors.statusWarn
        highlighted -> colors.stampOn
        outlined -> colors.textPrimary
        else -> colors.textSecondary
    }
    val face = when {
        danger -> Modifier
            .background(colors.statusDanger.copy(alpha = 0.08f), PillShape)
            .border(1.dp, colors.statusDanger.copy(alpha = 0.45f), PillShape)
        warning -> Modifier
            .background(colors.devAndroidSoft, PillShape)
            .border(1.dp, colors.devAndroid.copy(alpha = 0.5f), PillShape)
        highlighted -> Modifier.background(colors.stamp, PillShape)
        outlined -> Modifier.raisedPill(colors)
        else -> Modifier
    }
    val minTouch = if (compactTouch) CompactTouchSize else 48.dp
    Box(
        modifier
            .defaultMinSize(minWidth = minTouch, minHeight = minTouch)
            .alpha(if (enabled) 1f else 0.45f)
            .clip(PillShape)
            .semantics { if (label == null && description != null) contentDescription = description }
            .clickable(enabled = enabled, onClickLabel = description, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            Modifier
                .defaultMinSize(minWidth = ControlHeight, minHeight = ControlHeight)
                .then(face)
                .padding(horizontal = if (label != null) 10.dp else 5.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterHorizontally),
        ) {
            if (icon != null) OutlineIcon(icon, foreground)
            if (label != null) {
                Text(
                    label,
                    fontFamily = SansFont,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium,
                    color = foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
internal fun <T> CompactSegments(
    options: List<Pair<T, String>>,
    selected: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
    dotColor: ((T) -> Color?)? = null,
) {
    val colors = LocalPastrackerColors.current
    val inset = (CompactTouchSize - ControlHeight) / 2
    Box(modifier, contentAlignment = Alignment.Center) {
        Box(
            Modifier.matchParentSize()
                .padding(vertical = inset)
                .segmentTrack(colors),
        )
        Row(Modifier.fillMaxWidth().selectableGroup()) {
            options.forEach { (value, label) ->
                val active = value == selected
                Box(
                    Modifier
                        .weight(1f)
                        .clip(PillShape)
                        .selectable(active, role = Role.Tab) { onSelect(value) }
                        .padding(horizontal = 2.dp, vertical = inset + 2.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(min = ControlHeight - 4.dp)
                            .then(if (active) Modifier.raisedPill(colors, selected = true) else Modifier)
                            .padding(horizontal = 2.dp, vertical = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterHorizontally),
                    ) {
                        dotColor?.invoke(value)?.let { dot ->
                            Box(Modifier.size(6.dp).background(dot, CircleShape))
                        }
                        Text(
                            label,
                            fontFamily = SansFont,
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.Medium,
                            color = if (active) colors.textPrimary else colors.textMuted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun CompactFilterChip(
    label: String,
    active: Boolean,
    dot: Color? = null,
    detail: String? = null,
    multiSelect: Boolean = false,
    onClick: () -> Unit,
) {
    val colors = LocalPastrackerColors.current
    val muted = multiSelect && !active
    val selection = if (multiSelect) {
        Modifier.toggleable(active, role = Role.Checkbox) { onClick() }
    } else {
        Modifier.selectable(active, role = Role.RadioButton, onClick = onClick)
    }
    Box(
        modifier = Modifier.clip(PillShape).then(selection).heightIn(min = CompactTouchSize),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .heightIn(min = 32.dp)
                .then(
                    if (active) Modifier.background(colors.selectedFace, PillShape)
                    else Modifier.background(colors.well, PillShape),
                )
                .border(
                    1.dp,
                    when {
                        active && !multiSelect -> colors.selectedEdge
                        active -> colors.buttonEdge
                        else -> colors.borderSubtle
                    },
                    PillShape,
                )
                .padding(horizontal = 9.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            if (dot != null) {
                val accent = colors.categoryAccent(dot)
                Box(
                    Modifier.size(8.dp).then(
                        if (muted) Modifier.border(1.dp, accent, CircleShape)
                        else Modifier.background(accent, CircleShape),
                    ),
                )
            }
            Text(
                label,
                color = when {
                    active -> colors.textPrimary
                    muted -> colors.textMuted
                    else -> colors.textSecondary
                },
                fontSize = 12.5.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
            )
            if (detail != null) {
                Text(detail, color = if (muted) colors.textMuted else colors.textSecondary, fontSize = 11.5.sp)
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
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 46.dp)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        leading?.invoke()
        Column(Modifier.weight(1f)) {
            Text(
                title,
                color = colors.textPrimary,
                fontFamily = SansFont,
                fontSize = 13.sp,
                fontWeight = FontWeight.Medium,
                maxLines = if (expanded) Int.MAX_VALUE else 2,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                subtitle,
                color = colors.textSecondary,
                fontFamily = SansFont,
                fontSize = 11.sp,
                maxLines = if (expanded) Int.MAX_VALUE else 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (value != null) {
            Text(
                value,
                color = colors.textPrimary,
                fontFamily = SansFont,
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
            )
        }
    }
}

internal enum class AppIcon {
    Timeline,
    Apps,
    Web,
    Settings,
    Previous,
    Next,
    Back,
    Close,
    Refresh,
    Pause,
    Play,
    Search,
    ZoomIn,
    ZoomOut,
    Sliders,
    Check,
    Copy,
    ExternalLink,
    Sun,
    Moon,
    ArrowUp,
    ArrowDown,
    Fit,
    Cloud,
}

private val CloudIconPath: Path by lazy {
    PathParser()
        .parsePathString("M5.2 13.5h8.1a3.2 3.2 0 0 0 .55-6.35A4.6 4.6 0 0 0 4.9 6.2a3.3 3.3 0 0 0 .3 7.3z")
        .toPath()
}

@Composable
internal fun OutlineIcon(icon: AppIcon, tint: Color, modifier: Modifier = Modifier.size(18.dp)) {
    Canvas(modifier) {
        val unit = size.minDimension / 24f
        val stroke = 1.75f * unit
        fun pt(x: Float, y: Float) = Offset(x * unit, y * unit)
        fun line(x1: Float, y1: Float, x2: Float, y2: Float) =
            drawLine(tint, pt(x1, y1), pt(x2, y2), stroke, StrokeCap.Round)
        fun ring(x: Float, y: Float, radius: Float) =
            drawCircle(tint, radius * unit, pt(x, y), style = Stroke(stroke))
        fun box(x: Float, y: Float, width: Float, height: Float) = drawRoundRect(
            tint,
            pt(x, y),
            Size(width * unit, height * unit),
            CornerRadius(2.2f * unit),
            style = Stroke(stroke),
        )

        when (icon) {
            AppIcon.Timeline -> {
                box(3f, 4f, 18f, 16f)
                line(3f, 9f, 21f, 9f)
                line(8f, 2.5f, 8f, 5.5f)
                line(16f, 2.5f, 16f, 5.5f)
            }
            AppIcon.Apps -> {
                box(3f, 3f, 7f, 7f)
                box(14f, 3f, 7f, 7f)
                box(3f, 14f, 7f, 7f)
                box(14f, 14f, 7f, 7f)
            }
            AppIcon.Web -> {
                ring(12f, 12f, 9f)
                line(3f, 12f, 21f, 12f)
                drawOval(tint, pt(8f, 3f), Size(8 * unit, 18 * unit), style = Stroke(stroke))
            }
            AppIcon.Settings -> {
                // Gear / cog outline matching desktop settings icon
                ring(12f, 12f, 3.2f)
                ring(12f, 12f, 7.2f)
                line(12f, 2.5f, 12f, 4.8f)
                line(12f, 19.2f, 12f, 21.5f)
                line(2.5f, 12f, 4.8f, 12f)
                line(19.2f, 12f, 21.5f, 12f)
                line(5.3f, 5.3f, 6.9f, 6.9f)
                line(17.1f, 17.1f, 18.7f, 18.7f)
                line(18.7f, 5.3f, 17.1f, 6.9f)
                line(6.9f, 17.1f, 5.3f, 18.7f)
            }
            AppIcon.Sliders -> {
                line(4f, 6f, 8f, 6f)
                ring(10f, 6f, 2f)
                line(12f, 6f, 20f, 6f)
                line(4f, 12f, 14f, 12f)
                ring(16f, 12f, 2f)
                line(18f, 12f, 20f, 12f)
                line(4f, 18f, 6f, 18f)
                ring(8f, 18f, 2f)
                line(10f, 18f, 20f, 18f)
            }
            AppIcon.Previous -> {
                line(14f, 6f, 8f, 12f)
                line(8f, 12f, 14f, 18f)
            }
            AppIcon.Next -> {
                line(10f, 6f, 16f, 12f)
                line(16f, 12f, 10f, 18f)
            }
            AppIcon.Back -> {
                line(19f, 12f, 5f, 12f)
                line(11f, 6f, 5f, 12f)
                line(5f, 12f, 11f, 18f)
            }
            AppIcon.Close -> {
                line(6f, 6f, 18f, 18f)
                line(18f, 6f, 6f, 18f)
            }
            AppIcon.Refresh -> {
                repeat(2) { index ->
                    rotate(index * 180f) {
                        drawArc(
                            tint, startAngle = 210f, sweepAngle = 135f, useCenter = false,
                            topLeft = pt(4f, 4f), size = Size(16 * unit, 16 * unit),
                            style = Stroke(stroke, cap = StrokeCap.Round),
                        )
                        line(4f, 4f, 4f, 9f)
                        line(4f, 9f, 9f, 9f)
                    }
                }
            }
            AppIcon.Pause -> {
                line(9f, 6f, 9f, 18f)
                line(15f, 6f, 15f, 18f)
            }
            AppIcon.Play -> {
                line(8f, 5f, 18f, 12f)
                line(18f, 12f, 8f, 19f)
                line(8f, 19f, 8f, 5f)
            }
            AppIcon.Search -> {
                ring(10.5f, 10.5f, 6f)
                line(15.2f, 15.2f, 20f, 20f)
            }
            AppIcon.ZoomIn -> {
                ring(10.5f, 10.5f, 6.2f)
                line(15.3f, 15.3f, 20f, 20f)
                line(8f, 10.5f, 13f, 10.5f)
                line(10.5f, 8f, 10.5f, 13f)
            }
            AppIcon.ZoomOut -> {
                ring(10.5f, 10.5f, 6.2f)
                line(15.3f, 15.3f, 20f, 20f)
                line(8f, 10.5f, 13f, 10.5f)
            }
            AppIcon.Check -> {
                line(5f, 12.5f, 9.5f, 17f)
                line(9.5f, 17f, 19f, 7f)
            }
            AppIcon.Copy -> {
                box(9f, 9f, 11f, 11f)
                line(5f, 15f, 5f, 5f)
                line(5f, 5f, 15f, 5f)
            }
            AppIcon.ExternalLink -> {
                line(14f, 4f, 20f, 4f)
                line(20f, 4f, 20f, 10f)
                line(10f, 14f, 20f, 4f)
                line(19f, 14f, 19f, 19f)
                line(19f, 19f, 5f, 19f)
                line(5f, 19f, 5f, 5f)
                line(5f, 5f, 10f, 5f)
            }
            AppIcon.Sun -> {
                ring(12f, 12f, 4f)
                line(12f, 2.5f, 12f, 4.5f)
                line(12f, 19.5f, 12f, 21.5f)
                line(2.5f, 12f, 4.5f, 12f)
                line(19.5f, 12f, 21.5f, 12f)
                line(5.2f, 5.2f, 6.8f, 6.8f)
                line(17.2f, 17.2f, 18.8f, 18.8f)
                line(18.8f, 5.2f, 17.2f, 6.8f)
                line(6.8f, 17.2f, 5.2f, 18.8f)
            }
            AppIcon.Moon -> {
                drawArc(
                    tint,
                    startAngle = 30f,
                    sweepAngle = 250f,
                    useCenter = false,
                    topLeft = pt(4.5f, 4.5f),
                    size = Size(15 * unit, 15 * unit),
                    style = Stroke(stroke, cap = StrokeCap.Round),
                )
                line(16.5f, 17.2f, 11.5f, 12f)
                line(11.5f, 12f, 14.5f, 5.5f)
            }
            AppIcon.ArrowUp -> {
                line(12f, 18f, 12f, 6f)
                line(7f, 11f, 12f, 6f)
                line(17f, 11f, 12f, 6f)
            }
            AppIcon.ArrowDown -> {
                line(12f, 6f, 12f, 18f)
                line(7f, 13f, 12f, 18f)
                line(17f, 13f, 12f, 18f)
            }
            AppIcon.Fit -> {
                line(4f, 9f, 4f, 4f)
                line(4f, 4f, 9f, 4f)
                line(20f, 9f, 20f, 4f)
                line(20f, 4f, 15f, 4f)
                line(4f, 15f, 4f, 20f)
                line(4f, 20f, 9f, 20f)
                line(20f, 15f, 20f, 20f)
                line(20f, 20f, 15f, 20f)
            }
            AppIcon.Cloud -> {
                val scale = size.minDimension / 18f
                withTransform({
                    translate(
                        left = (size.width - size.minDimension) / 2f,
                        top = (size.height - size.minDimension) / 2f + 0.75f * scale,
                    )
                    scale(scale, scale, Offset.Zero)
                }) {
                    drawPath(
                        path = CloudIconPath,
                        color = tint,
                        style = Stroke(width = 1.5f, cap = StrokeCap.Round, join = StrokeJoin.Round),
                    )
                }
            }
        }
    }
}
