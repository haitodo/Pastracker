package dev.pastracker.android.ui.timeline

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.ui.components.AppEntityBadge
import dev.pastracker.android.ui.components.AppIcon
import dev.pastracker.android.ui.components.CompactAction
import dev.pastracker.android.ui.components.ControlShape
import dev.pastracker.android.ui.components.OutlineIcon
import dev.pastracker.android.ui.components.PanelShape
import dev.pastracker.android.ui.components.PillShape
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.MonoFont
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.formatDurationCompact
import dev.pastracker.android.ui.theme.formatStepDuration
import dev.pastracker.android.ui.theme.parseHexColor
import kotlin.math.max

/**
 * Interactive block inspector bottom sheet mirroring Windows `TimelineBlockInspector`:
 * - Multi-color category swatch & breakdown bar
 * - Constituent apps/sites list with tap-to-filter chronological timeline & drill-down to EntityDetail
 * - Unified chronological steps + web visits log with URL open & copy actions
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun TimelineBlockSheet(
    display: DisplayTimelineBlock,
    onDismiss: () -> Unit,
    onInspectEntity: (entityKey: String) -> Unit,
) {
    val context = LocalContext.current
    val colors = LocalPastrackerColors.current
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = false)
    val blk = display.block
    val isActivity = blk.kind == "activity"
    val catColor = if (isActivity) parseHexColor(blk.categoryColor, colors.stamp) else colors.textMuted
    val isMixedCategory = isActivity && display.categoryBreakdown.size > 1

    var filterEntityKey by remember(blk.blockKey) { mutableStateOf<String?>(null) }
    var copiedId by remember(blk.blockKey) { mutableStateOf<String?>(null) }

    val maxItemSec = remember(blk.items) { max(1, blk.items.maxOfOrNull { it.durationSec } ?: 1) }
    val allEntries = remember(blk.steps, blk.visits) {
        TimelineLayout.buildChronologicalEntries(blk.steps, blk.visits)
    }
    val filteredEntries = remember(allEntries, filterEntityKey, blk.items) {
        val key = filterEntityKey ?: return@remember allEntries
        val targetItem = blk.items.firstOrNull { it.entityKey == key }
        val keyLower = key.lowercase()
        allEntries.filter { entry ->
            if (entry.entityKey.lowercase() == keyLower) return@filter true
            if (targetItem != null &&
                targetItem.entityType == "app" &&
                !targetItem.browserFamily.isNullOrBlank() &&
                entry.browserFamily == targetItem.browserFamily
            ) {
                return@filter true
            }
            false
        }
    }
    val activeFilterItem = filterEntityKey?.let { key -> blk.items.firstOrNull { it.entityKey == key } }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = colors.card,
        contentColor = colors.textPrimary,
    ) {
        LazyColumn(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 620.dp),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Header
            item(key = "header") {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        // Proportional vertical category swatch
                        Box(
                            Modifier
                                .size(width = 5.dp, height = 22.dp)
                                .drawBehind {
                                    val segs = display.categoryBreakdown.take(5)
                                    if (!isActivity || segs.size <= 1) {
                                        drawRoundRect(
                                            color = catColor,
                                            cornerRadius = CornerRadius(size.width / 2f, size.width / 2f),
                                        )
                                    } else {
                                        val total = segs.sumOf { max(1, it.durationSec) }.toFloat()
                                        var y = 0f
                                        segs.forEachIndexed { idx, seg ->
                                            val h = if (idx == segs.lastIndex) (size.height - y).coerceAtLeast(2f)
                                            else (size.height * (max(1, seg.durationSec) / total)).coerceAtLeast(2f)
                                            drawRoundRect(
                                                color = parseHexColor(seg.categoryColor, catColor),
                                                topLeft = Offset(0f, y),
                                                size = Size(size.width, h),
                                                cornerRadius = CornerRadius(size.width / 2f, size.width / 2f),
                                            )
                                            y += h
                                        }
                                    }
                                },
                        )
                        Text(
                            text = if (isActivity) blk.categoryName else blk.title,
                            fontFamily = SansFont,
                            fontSize = 17.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textPrimary,
                            modifier = Modifier.weight(1f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (display.isConsolidated) {
                            Text(
                                text = "${display.sourceBlocks.size}統合",
                                fontFamily = MonoFont,
                                fontSize = 10.sp,
                                color = colors.textSecondary,
                                modifier = Modifier
                                    .background(colors.well, PillShape)
                                    .border(0.5.dp, colors.borderSubtle, PillShape)
                                    .padding(horizontal = 7.dp, vertical = 2.dp),
                            )
                        }
                        if (blk.isCurrent) {
                            Text(
                                text = "記録中",
                                fontFamily = SansFont,
                                fontSize = 10.sp,
                                fontWeight = FontWeight.Bold,
                                color = colors.statusLive,
                                modifier = Modifier
                                    .background(colors.statusLive.copy(alpha = 0.14f), PillShape)
                                    .padding(horizontal = 7.dp, vertical = 2.dp),
                            )
                        }
                    }

                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = "${blk.startLabel} – ${blk.endLabel}",
                            fontFamily = MonoFont,
                            fontSize = 12.5.sp,
                            color = colors.textSecondary,
                        )
                        Text("·", color = colors.textMuted)
                        Text(
                            text = formatDurationCompact(blk.durationSec),
                            fontFamily = MonoFont,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Bold,
                            color = colors.textPrimary,
                        )
                        blk.devices.forEach { dev ->
                            val devColor = if (dev == "android") colors.devAndroid else colors.devPc
                            Row(
                                modifier = Modifier
                                    .background(colors.well, PillShape)
                                    .padding(horizontal = 6.dp, vertical = 2.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Box(Modifier.size(6.dp).background(devColor, CircleShape))
                                Text(
                                    text = if (dev == "windows") "Win" else "Android",
                                    fontFamily = SansFont,
                                    fontSize = 10.sp,
                                    color = colors.textSecondary,
                                )
                            }
                        }
                    }

                    if (isMixedCategory) {
                        Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
                            Row(
                                modifier = Modifier.fillMaxWidth().height(5.dp).clip(PillShape),
                                horizontalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                display.categoryBreakdown.take(6).forEach { seg ->
                                    Box(
                                        Modifier
                                            .weight(max(1, seg.durationSec).toFloat())
                                            .fillMaxHeight()
                                            .background(parseHexColor(seg.categoryColor, catColor), PillShape),
                                    )
                                }
                            }
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                display.categoryBreakdown.take(5).forEach { seg ->
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        Box(
                                            Modifier.size(7.dp)
                                                .background(parseHexColor(seg.categoryColor, catColor), CircleShape),
                                        )
                                        Text(seg.categoryName, fontFamily = SansFont, fontSize = 11.sp, color = colors.textSecondary)
                                        Text("${seg.sharePct}%", fontFamily = MonoFont, fontSize = 10.5.sp, color = colors.textMuted)
                                    }
                                }
                            }
                        }
                    }
                    HorizontalDivider(color = colors.borderSubtle, modifier = Modifier.padding(top = 4.dp))
                }
            }

            if (!isActivity) {
                item(key = "break-desc") {
                    Text(
                        text = if (blk.kind == "idle") {
                            "画面オフ・ロック・または無操作による離席区間です。"
                        } else {
                            "記録が一時停止または中断されていた区間です。"
                        },
                        fontFamily = SansFont,
                        fontSize = 13.sp,
                        color = colors.textSecondary,
                    )
                }
            } else {
                // Section 1: Constituent Apps & Sites
                item(key = "apps-heading") {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "アプリ・サイト",
                            fontFamily = SansFont,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textPrimary,
                        )
                        Text(
                            text = "${blk.items.size}件 · 切替 ${blk.switchCount}回",
                            fontFamily = MonoFont,
                            fontSize = 11.sp,
                            color = colors.textMuted,
                        )
                    }
                }

                if (blk.items.isEmpty()) {
                    item(key = "apps-empty") {
                        Text("記録されたアプリ・サイトはありません。", fontFamily = SansFont, fontSize = 12.sp, color = colors.textMuted)
                    }
                } else {
                    items(blk.items, key = { "item-${it.entityKey}" }) { item ->
                        val isFiltered = filterEntityKey == item.entityKey
                        val barFrac = (item.durationSec.toFloat() / maxItemSec.toFloat()).coerceIn(0.04f, 1f)
                        val primaryName = if (item.entityType == "website") {
                            item.displayName.ifBlank { item.entityKey.removePrefix("www.") }
                        } else {
                            item.displayName
                        }
                        val barColor = if (isFiltered) colors.stamp else parseHexColor(item.categoryColor, catColor)

                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(ControlShape)
                                .background(if (isFiltered) colors.stampSoft.copy(alpha = 0.6f) else colors.elevated)
                                .border(
                                    width = 1.dp,
                                    color = if (isFiltered) colors.stamp else colors.borderSubtle,
                                    shape = ControlShape,
                                )
                                .padding(start = 10.dp, end = 4.dp, top = 7.dp, bottom = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                modifier = Modifier
                                    .weight(1f)
                                    .clickable(role = Role.Button) {
                                        filterEntityKey = if (isFiltered) null else item.entityKey
                                    },
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(9.dp),
                            ) {
                                AppEntityBadge(
                                    entityKey = item.entityKey,
                                    brandColor = parseHexColor(item.brandColor, catColor),
                                    displayName = primaryName,
                                    size = 24.dp,
                                )
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Text(
                                            text = primaryName,
                                            fontFamily = SansFont,
                                            fontSize = 13.sp,
                                            fontWeight = FontWeight.Medium,
                                            color = colors.textPrimary,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f),
                                        )
                                        Text(
                                            text = "${max(1, item.sessionCount)}×",
                                            fontFamily = MonoFont,
                                            fontSize = 10.5.sp,
                                            color = colors.textMuted,
                                        )
                                        Text(
                                            text = formatDurationCompact(item.durationSec),
                                            fontFamily = MonoFont,
                                            fontSize = 12.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            color = colors.textPrimary,
                                        )
                                    }
                                    Box(
                                        Modifier
                                            .fillMaxWidth()
                                            .height(4.dp)
                                            .clip(PillShape)
                                            .background(colors.well),
                                    ) {
                                        Box(
                                            Modifier
                                                .fillMaxWidth(barFrac)
                                                .fillMaxHeight()
                                                .background(barColor, PillShape),
                                        )
                                    }
                                }
                            }

                            CompactAction(
                                icon = AppIcon.Next,
                                description = "${primaryName} の詳細を開く",
                                compactTouch = true,
                                onClick = { onInspectEntity(item.entityKey) },
                            )
                        }
                    }
                }

                // Section 2: Chronological Steps & Opened Pages
                item(key = "chrono-heading") {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        HorizontalDivider(color = colors.borderSubtle, modifier = Modifier.padding(top = 2.dp))
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = "時系列の詳細",
                                    fontFamily = SansFont,
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = colors.textPrimary,
                                )
                                if (activeFilterItem != null) {
                                    Row(
                                        modifier = Modifier
                                            .clip(PillShape)
                                            .background(colors.stampSoft)
                                            .clickable { filterEntityKey = null }
                                            .padding(horizontal = 8.dp, vertical = 2.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        Text(
                                            text = activeFilterItem.displayName,
                                            fontFamily = SansFont,
                                            fontSize = 10.5.sp,
                                            color = colors.stampText,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        Text("×", fontSize = 11.sp, color = colors.stampText)
                                    }
                                }
                            }
                            Text(
                                text = "${filteredEntries.size}件",
                                fontFamily = MonoFont,
                                fontSize = 11.sp,
                                color = colors.textMuted,
                            )
                        }
                    }
                }

                if (filteredEntries.isEmpty()) {
                    item(key = "chrono-empty") {
                        Text("該当する時系列記録はありません。", fontFamily = SansFont, fontSize = 12.sp, color = colors.textMuted)
                    }
                } else {
                    items(filteredEntries, key = { "entry-${it.id}" }) { entry ->
                        ChronologicalEntryRow(
                            context = context,
                            entry = entry,
                            copied = copiedId == entry.id,
                            onCopied = { copiedId = entry.id },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ChronologicalEntryRow(
    context: Context,
    entry: ChronologicalEntry,
    copied: Boolean,
    onCopied: () -> Unit,
) {
    val colors = LocalPastrackerColors.current
    val headline = entry.detailTitle?.takeIf { it.isNotBlank() } ?: entry.displayName
    val showContext = !entry.detailTitle.isNullOrBlank() && entry.detailTitle != entry.displayName
    val url = entry.url?.takeIf { it.isNotBlank() }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(ControlShape)
            .background(colors.elevated)
            .border(0.5.dp, colors.borderSubtle, ControlShape)
            .padding(horizontal = 10.dp, vertical = 7.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            Text(
                text = entry.timeLabel,
                fontFamily = MonoFont,
                fontSize = 11.sp,
                color = colors.textMuted,
            )
            AppEntityBadge(
                entityKey = entry.entityKey,
                brandColor = parseHexColor(entry.brandColor, colors.stamp),
                displayName = entry.displayName,
                size = 18.dp,
            )
            Text(
                text = headline,
                fontFamily = SansFont,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.Medium,
                color = colors.textPrimary,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = entry.durationSec?.let(::formatStepDuration) ?: "訪問",
                fontFamily = MonoFont,
                fontSize = 11.sp,
                color = colors.textSecondary,
            )
        }
        if (showContext || url != null) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 42.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Column(Modifier.weight(1f)) {
                    if (showContext) {
                        Text(
                            text = entry.displayName,
                            fontFamily = SansFont,
                            fontSize = 10.5.sp,
                            color = colors.textSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (url != null) {
                        Text(
                            text = if (copied) "URLをコピーしました" else url.removePrefix("https://").removePrefix("http://").removePrefix("www."),
                            fontFamily = MonoFont,
                            fontSize = 10.5.sp,
                            color = if (copied) colors.statusLive else colors.stampText,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.clickable {
                                val cm = context.getSystemService(ClipboardManager::class.java)
                                cm?.setPrimaryClip(ClipData.newPlainText("pastracker_url", url))
                                onCopied()
                            },
                        )
                    }
                }
                if (url != null && (url.startsWith("https://") || url.startsWith("http://"))) {
                    Box(
                        modifier = Modifier
                            .clip(ControlShape)
                            .background(colors.stampSoft)
                            .clickable(role = Role.Button) {
                                runCatching {
                                    context.startActivity(
                                        Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                                    )
                                }
                            }
                            .padding(horizontal = 7.dp, vertical = 4.dp),
                    ) {
                        OutlineIcon(AppIcon.ExternalLink, colors.stampText, Modifier.size(13.dp))
                    }
                }
            }
        }
    }
}
