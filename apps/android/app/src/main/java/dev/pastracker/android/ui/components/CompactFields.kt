package dev.pastracker.android.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.TabularStyle

@Composable
internal fun CompactSearch(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
) {
    val colors = LocalPastrackerColors.current
    val interaction = remember { MutableInteractionSource() }
    val focused by interaction.collectIsFocusedAsState()
    BasicTextField(
        value = value,
        onValueChange = onValueChange,
        modifier = Modifier
            .fillMaxWidth()
            .background(if (focused) colors.card else colors.canvas, PillShape)
            .border(1.dp, if (focused) colors.stamp else colors.borderSubtle, PillShape)
            .semantics { contentDescription = placeholder },
        textStyle = TabularStyle.copy(fontSize = 14.sp, color = colors.textPrimary),
        interactionSource = interaction,
        cursorBrush = SolidColor(colors.stamp),
        singleLine = true,
    ) { field ->
        Row(
            modifier = Modifier.heightIn(min = 42.dp).padding(start = 12.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            OutlineIcon(AppIcon.Search, colors.textMuted)
            Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                if (value.isEmpty()) {
                    Text(placeholder, color = colors.textMuted, fontSize = 13.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                field()
            }
            if (value.isNotEmpty()) {
                CompactAction(icon = AppIcon.Close, description = "検索をクリア", compactTouch = true) {
                    onValueChange("")
                }
            }
        }
    }
}

@Composable
internal fun CompactField(
    value: String,
    onValueChange: (String) -> Unit,
    label: @Composable () -> Unit,
    placeholder: @Composable (() -> Unit)? = null,
    visualTransformation: VisualTransformation = VisualTransformation.None,
) {
    val colors = LocalPastrackerColors.current
    OutlinedTextField(
        value = value,
        onValueChange = onValueChange,
        label = label,
        placeholder = placeholder,
        visualTransformation = visualTransformation,
        modifier = Modifier.fillMaxWidth(),
        singleLine = true,
        textStyle = TabularStyle.copy(fontSize = 13.sp),
        shape = ControlShape,
        colors = OutlinedTextFieldDefaults.colors(
            focusedContainerColor = colors.canvas,
            unfocusedContainerColor = colors.canvas,
            focusedBorderColor = colors.stamp,
            unfocusedBorderColor = colors.borderStrong,
            focusedLabelColor = colors.textPrimary,
            unfocusedLabelColor = colors.textSecondary,
            unfocusedPlaceholderColor = colors.textMuted,
        ),
    )
}
