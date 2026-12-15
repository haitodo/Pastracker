package dev.pastracker.android.ui.timeline

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.PastrackerApplication
import dev.pastracker.android.core.NativeBridge
import dev.pastracker.android.ui.components.AppIcon
import dev.pastracker.android.ui.components.CompactAction
import dev.pastracker.android.ui.components.ControlShape
import dev.pastracker.android.ui.components.PillShape
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.MonoFont
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.parseHexColor
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray

private val CATEGORY_SWATCH_PALETTE = listOf(
    "#4154B3",
    "#0D9488",
    "#7C5CFA",
    "#E85D3F",
    "#D97706",
    "#16A34A",
    "#DB2777",
    "#64748B",
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun CategoryManagerSheet(
    categories: List<CategoryDef>,
    onDismiss: () -> Unit,
    onUpdated: (List<CategoryDef>) -> Unit,
) {
    val context = LocalContext.current
    val colors = LocalPastrackerColors.current
    val scope = rememberCoroutineScope()
    val dbPath = remember { PastrackerApplication.dbPath(context) }
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var list by remember(categories) { mutableStateOf(categories) }
    var editingId by remember { mutableStateOf<String?>(null) }
    var editingRole by remember { mutableStateOf<String?>(null) }
    var name by remember { mutableStateOf("") }
    var subtitle by remember { mutableStateOf("") }
    var colorHex by remember { mutableStateOf(CATEGORY_SWATCH_PALETTE[0]) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    fun startNew() {
        editingId = null
        editingRole = null
        name = ""
        subtitle = ""
        colorHex = CATEGORY_SWATCH_PALETTE[0]
        error = null
    }

    fun startEdit(cat: CategoryDef) {
        editingId = cat.id
        editingRole = cat.role
        name = cat.name
        subtitle = cat.subtitle
        colorHex = cat.colorHex
        error = null
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = colors.card,
        contentColor = colors.textPrimary,
    ) {
        LazyColumn(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 640.dp),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            item(key = "header") {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = "カテゴリの管理",
                        fontFamily = SansFont,
                        fontSize = 17.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.textPrimary,
                    )
                    Text(
                        text = "タイムラインと集計に使うカテゴリ名・カラー・表示順を編集できます（同期で PC にも反映されます）。",
                        fontFamily = SansFont,
                        fontSize = 12.sp,
                        color = colors.textSecondary,
                    )
                }
            }

            itemsIndexed(list, key = { _, c -> c.id }) { idx, cat ->
                val isEditing = editingId == cat.id
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(ControlShape)
                        .background(if (isEditing) colors.stampSoft.copy(alpha = 0.5f) else colors.elevated)
                        .border(1.dp, if (isEditing) colors.stamp else colors.borderSubtle, ControlShape)
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(
                        Modifier
                            .size(12.dp)
                            .background(parseHexColor(cat.colorHex, colors.stamp), RoundedCornerShape(3.dp)),
                    )
                    Column(Modifier.weight(1f)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Text(
                                text = cat.name,
                                fontFamily = SansFont,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.textPrimary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (cat.isSystem) {
                                Text(
                                    text = "既定",
                                    fontFamily = SansFont,
                                    fontSize = 9.5.sp,
                                    color = colors.textMuted,
                                    modifier = Modifier
                                        .background(colors.well, PillShape)
                                        .padding(horizontal = 5.dp, vertical = 1.dp),
                                )
                            }
                        }
                        if (cat.subtitle.isNotBlank()) {
                            Text(
                                text = cat.subtitle,
                                fontFamily = SansFont,
                                fontSize = 11.sp,
                                color = colors.textSecondary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }

                    CompactAction(
                        icon = AppIcon.ArrowUp,
                        description = "上へ移動",
                        enabled = !busy && idx > 0,
                        compactTouch = true,
                    ) {
                        val ids = list.map { it.id }.toMutableList()
                        val moved = ids.removeAt(idx)
                        ids.add(idx - 1, moved)
                        busy = true
                        scope.launch {
                            val next = withContext(Dispatchers.IO) {
                                val raw = NativeBridge.nativeReorderCategoriesJson(
                                    dbPath,
                                    JSONArray(ids).toString(),
                                    System.currentTimeMillis(),
                                )
                                TimelineJsonParser.parseCategoriesJson(raw)
                            }
                            if (next.isNotEmpty()) {
                                list = next
                                onUpdated(next)
                            }
                            busy = false
                        }
                    }
                    CompactAction(
                        icon = AppIcon.ArrowDown,
                        description = "下へ移動",
                        enabled = !busy && idx < list.lastIndex,
                        compactTouch = true,
                    ) {
                        val ids = list.map { it.id }.toMutableList()
                        val moved = ids.removeAt(idx)
                        ids.add(idx + 1, moved)
                        busy = true
                        scope.launch {
                            val next = withContext(Dispatchers.IO) {
                                val raw = NativeBridge.nativeReorderCategoriesJson(
                                    dbPath,
                                    JSONArray(ids).toString(),
                                    System.currentTimeMillis(),
                                )
                                TimelineJsonParser.parseCategoriesJson(raw)
                            }
                            if (next.isNotEmpty()) {
                                list = next
                                onUpdated(next)
                            }
                            busy = false
                        }
                    }
                    CompactAction(
                        label = "編集",
                        outlined = true,
                        enabled = !busy,
                        compactTouch = true,
                    ) {
                        startEdit(cat)
                    }
                    if (!cat.isSystem) {
                        CompactAction(
                            label = "削除",
                            danger = true,
                            enabled = !busy,
                            compactTouch = true,
                        ) {
                            busy = true
                            scope.launch {
                                val next = withContext(Dispatchers.IO) {
                                    val raw = NativeBridge.nativeDeleteCategoryJson(
                                        dbPath,
                                        cat.id,
                                        System.currentTimeMillis(),
                                    )
                                    TimelineJsonParser.parseCategoriesJson(raw)
                                }
                                if (next.isNotEmpty()) {
                                    list = next
                                    onUpdated(next)
                                    if (editingId == cat.id) startNew()
                                }
                                busy = false
                            }
                        }
                    }
                }
            }

            // Add / Edit Form
            item(key = "form") {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(ControlShape)
                        .background(colors.elevated)
                        .border(1.dp, colors.borderSubtle, ControlShape)
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = if (editingId != null) "カテゴリを編集" else "新しいカテゴリを追加",
                            fontFamily = SansFont,
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textPrimary,
                        )
                        if (editingId != null) {
                            Text(
                                text = "新規追加へ",
                                fontFamily = SansFont,
                                fontSize = 11.5.sp,
                                color = colors.stampText,
                                modifier = Modifier.clickable { startNew() },
                            )
                        }
                    }

                    OutlinedTextField(
                        value = name,
                        onValueChange = { if (it.length <= 32) name = it },
                        label = { Text("カテゴリ名") },
                        placeholder = { Text("例：設計・執筆、ミーティング") },
                        modifier = Modifier.fillMaxWidth(),
                        shape = ControlShape,
                        singleLine = true,
                    )
                    OutlinedTextField(
                        value = subtitle,
                        onValueChange = { if (it.length <= 64) subtitle = it },
                        label = { Text("説明（任意）") },
                        placeholder = { Text("例：仕様書・ドキュメント作成") },
                        modifier = Modifier.fillMaxWidth(),
                        shape = ControlShape,
                        singleLine = true,
                    )

                    Text("カラー", fontFamily = SansFont, fontSize = 11.5.sp, color = colors.textSecondary)
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CATEGORY_SWATCH_PALETTE.forEach { hex ->
                            val selected = colorHex.equals(hex, ignoreCase = true)
                            Box(
                                modifier = Modifier
                                    .size(26.dp)
                                    .clip(CircleShape)
                                    .background(parseHexColor(hex, colors.stamp))
                                    .border(
                                        width = if (selected) 2.5.dp else 1.dp,
                                        color = if (selected) colors.textPrimary else Color.Transparent,
                                        shape = CircleShape,
                                    )
                                    .clickable(role = Role.RadioButton) { colorHex = hex },
                            )
                        }
                    }
                    OutlinedTextField(
                        value = colorHex,
                        onValueChange = { if (it.length <= 7) colorHex = it },
                        label = { Text("HEX カラー (#RRGGBB)") },
                        modifier = Modifier.fillMaxWidth(),
                        shape = ControlShape,
                        singleLine = true,
                    )

                    error?.let {
                        Text(it, fontFamily = SansFont, fontSize = 11.5.sp, color = colors.statusDanger)
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.End,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CompactAction("閉じる", outlined = true, onClick = onDismiss)
                        CompactAction(
                            label = if (editingId != null) "変更を保存" else "カテゴリを追加",
                            highlighted = true,
                            enabled = !busy,
                        ) {
                            val trimmed = name.trim()
                            if (trimmed.isEmpty()) {
                                error = "カテゴリ名を入力してください。"
                                return@CompactAction
                            }
                            val cleanHex = colorHex.trim().let { if (it.startsWith("#")) it else "#$it" }
                            if (!Regex("^#[0-9A-Fa-f]{6}$").matches(cleanHex)) {
                                error = "カラーは #RRGGBB 形式で指定してください。"
                                return@CompactAction
                            }
                            busy = true
                            error = null
                            scope.launch {
                                val next = withContext(Dispatchers.IO) {
                                    val raw = NativeBridge.nativeUpsertCategoryJson(
                                        dbPath,
                                        editingId,
                                        trimmed,
                                        subtitle.trim(),
                                        cleanHex,
                                        editingRole,
                                        -1,
                                        System.currentTimeMillis(),
                                    )
                                    TimelineJsonParser.parseCategoriesJson(raw)
                                }
                                if (next.isNotEmpty()) {
                                    list = next
                                    onUpdated(next)
                                    startNew()
                                } else {
                                    error = "カテゴリの保存に失敗しました。"
                                }
                                busy = false
                            }
                        }
                    }
                }
            }
        }
    }
}
