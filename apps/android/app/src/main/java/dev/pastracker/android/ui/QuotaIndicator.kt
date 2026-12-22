package dev.pastracker.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.pastracker.android.collector.CloudSyncWorker
import dev.pastracker.android.ui.components.AppIcon
import dev.pastracker.android.ui.components.CompactAction
import dev.pastracker.android.ui.components.ControlShape
import dev.pastracker.android.ui.components.OutlineIcon
import dev.pastracker.android.ui.components.PillShape
import dev.pastracker.android.ui.components.SheetShape
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.TabularStyle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.util.Locale

private val TrailingPercentRegex = Regex("""(<?\d+(?:\.\d+)?%)$""")

internal fun formatQuotaChipLabel(compact: String?): String {
    val raw = compact?.trim().orEmpty()
    if (raw.isEmpty() || raw == "—" || raw == "-" || raw.endsWith(" —")) return "—"
    TrailingPercentRegex.find(raw)?.let { return it.groupValues[1] }
    return raw
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun QuotaIndicator(revision: Int) {
    val context = LocalContext.current
    val colors = LocalPastrackerColors.current
    val change by CloudSyncWorker.quotaUpdates.collectAsState()
    var open by remember { mutableStateOf(false) }
    var info by remember { mutableStateOf<JSONObject?>(null) }
    var expiry by remember { mutableIntStateOf(0) }
    LaunchedEffect(revision, change, open, expiry) {
        info = withContext(Dispatchers.IO) {
            runCatching {
                val report = if (open) CloudSyncWorker.fetchCloudflareUsageReport(context, false)
                    else CloudSyncWorker.getCachedCloudflareUsageReport(context)
                report.optJSONObject("overview")
            }.getOrNull()
        }
    }
    // One local invalidation at expiry or UTC midnight. No network polling.
    LaunchedEffect(info) {
        val at = info?.optLong("expires_at") ?: 0L
        if (at > 0L) {
            delay((at - System.currentTimeMillis()).coerceAtLeast(1000))
            expiry++
        }
    }

    val level = info?.optString("level")
    val alert = level == "critical" || level == "warning" || level == "notice"
    val tone = when (level) {
        "critical" -> colors.statusDanger
        "warning", "notice" -> colors.statusWarn
        "ok" -> colors.statusLive
        else -> colors.textMuted
    }
    val compact = info?.optString("compact")?.takeIf { it.isNotBlank() } ?: "無料枠 —"
    val chipLabel = formatQuotaChipLabel(compact)
    val message = info?.optString("message")?.takeIf { it.isNotBlank() } ?: "使用量は未取得です"
    val config = LocalConfiguration.current
    val narrow = config.screenWidthDp / config.fontScale < 380
    Box(
        Modifier
            .heightIn(min = 40.dp)
            .clip(ControlShape)
            .semantics { contentDescription = "無料枠 $compact。$message" }
            .clickable(role = Role.Button, onClickLabel = "無料枠の詳細") { open = true },
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .widthIn(min = 44.dp, max = if (narrow) 82.dp else 112.dp)
                .then(
                    if (alert) {
                        Modifier
                            .background(tone.copy(alpha = 0.13f), ControlShape)
                            .border(1.dp, tone.copy(alpha = 0.55f), ControlShape)
                    } else {
                        Modifier
                            .background(colors.chipFace, ControlShape)
                            .border(1.dp, colors.buttonEdge, ControlShape)
                    },
                )
                .padding(horizontal = 7.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterHorizontally),
        ) {
            OutlineIcon(AppIcon.Cloud, tone, Modifier.size(15.dp))
            Text(
                text = chipLabel,
                modifier = Modifier.weight(1f, fill = false),
                style = TabularStyle,
                fontSize = 11.5.sp,
                lineHeight = 14.sp,
                fontWeight = FontWeight.Medium,
                color = when {
                    alert -> tone
                    chipLabel == "—" -> colors.textMuted
                    else -> colors.textPrimary
                },
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis,
            )
            if (alert) {
                Text(
                    text = "!",
                    style = TabularStyle,
                    fontSize = 11.5.sp,
                    lineHeight = 14.sp,
                    fontWeight = FontWeight.Bold,
                    color = tone,
                    maxLines = 1,
                )
            }
        }
    }
    if (!open) return

    ModalBottomSheet(
        onDismissRequest = { open = false },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        shape = SheetShape, containerColor = colors.popover, contentColor = colors.textPrimary,
    ) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState())
                .padding(start = 18.dp, end = 18.dp, bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("Cloudflare 無料枠", Modifier.weight(1f), fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                CompactAction(icon = AppIcon.Close, description = "閉じる") { open = false }
            }
            Text(message, Modifier.fillMaxWidth().background(tone.copy(alpha = 0.11f), ControlShape)
                .padding(10.dp), fontSize = 13.sp, lineHeight = 18.sp)
            val bytes = info?.optLong("capacity_bytes", -1) ?: -1L
            val rows = info?.optLong("writes", -1) ?: -1L
            QuotaMeter("このDBの容量", bytes, 500_000_000L,
                String.format(Locale.JAPAN, "%.1f / 500 MB", bytes / 1e6), colors.stamp)
            QuotaMeter("本日の書き込み", rows, 100_000L,
                String.format(Locale.JAPAN, "%,d / 100,000 行", rows), colors.stamp)
            Text("アカウント全体 · 毎朝9時にリセット（日本時間）", fontSize = 11.sp, color = colors.textMuted)
            val details = info?.optJSONArray("details")
            if (details != null && details.length() > 0) {
                HorizontalDivider(color = colors.borderSubtle)
                for (index in 0 until details.length()) {
                    val item = details.optJSONArray(index) ?: continue
                    QuotaLine(item.optString(0), item.optString(1))
                }
            }
        }
    }
}

@Composable
private fun QuotaLine(name: String, value: String) {
    val colors = LocalPastrackerColors.current
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(name, Modifier.weight(1f), color = colors.textSecondary, fontSize = 12.sp, lineHeight = 17.sp)
        Text(value, Modifier.weight(1.3f), style = TabularStyle, textAlign = TextAlign.End,
            color = colors.textPrimary, fontSize = 12.sp, lineHeight = 17.sp)
    }
}

@Composable
private fun QuotaMeter(label: String, used: Long, limit: Long, value: String, color: Color) {
    QuotaLine(label, if (used < 0) "未取得" else value)
    if (used >= 0) {
        Box(Modifier.fillMaxWidth().height(5.dp).background(LocalPastrackerColors.current.borderStrong, PillShape)) {
            Box(Modifier.fillMaxHeight().fillMaxWidth((used.toFloat() / limit).coerceIn(0f, 1f))
                .background(color, PillShape))
        }
    }
}
