package dev.pastracker.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import dev.pastracker.android.collector.ActiveInviteJoinWaitModel
import dev.pastracker.android.collector.ApprovalSubmitOutcome
import dev.pastracker.android.collector.DevicePairingClient
import dev.pastracker.android.collector.PairingApplyOutcome
import dev.pastracker.android.collector.PairingInviteModel
import dev.pastracker.android.collector.ParsedApprovalModel
import dev.pastracker.android.collector.PendingApprovalSessionModel
import dev.pastracker.android.collector.PendingInvitePeerModel
import dev.pastracker.android.collector.RemoteDeviceModel
import dev.pastracker.android.ui.components.AppIcon
import dev.pastracker.android.ui.components.CompactAction
import dev.pastracker.android.ui.components.CompactPanel
import dev.pastracker.android.ui.components.ControlShape
import dev.pastracker.android.ui.theme.LocalPastrackerColors
import dev.pastracker.android.ui.theme.MonoFont
import dev.pastracker.android.ui.theme.SansFont
import dev.pastracker.android.ui.theme.formatTimestampShortJa
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Pixel-crisp Compose Canvas QR renderer with mandatory 4-module white quiet zone
 * so desktop webcams and other phones read reliably even in Obsidian dark theme.
 */
@Composable
internal fun QrMatrixCard(
    width: Int,
    modules: String,
    modifier: Modifier = Modifier,
) {
    if (width <= 0 || modules.length < width * width) return
    val quiet = 4
    val total = width + quiet * 2
    Box(
        modifier = modifier
            .background(Color.White, RoundedCornerShape(12.dp))
            .border(1.dp, Color(0xFFE2E8F0), RoundedCornerShape(12.dp))
            .padding(10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(
            modifier = Modifier
                .size(212.dp)
                .aspectRatio(1f),
        ) {
            drawRect(Color.White)
            val cell = size.width / total.toFloat()
            val dark = Color(0xFF090D16)
            for (y in 0 until width) {
                val rowOff = y * width
                for (x in 0 until width) {
                    if (modules[rowOff + x] == '1') {
                        drawRect(
                            color = dark,
                            topLeft = Offset((x + quiet) * cell, (y + quiet) * cell),
                            size = Size(cell + 0.4f, cell + 0.4f),
                        )
                    }
                }
            }
        }
    }
}

/**
 * Launches Android's built-in Google Code Scanner (zero CAMERA permission in manifest).
 */
internal fun launchGoogleQrScanner(
    context: Context,
    onScanned: (String) -> Unit,
    onError: (String) -> Unit,
) {
    val options = GmsBarcodeScannerOptions.Builder()
        .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
        .enableAutoZoom()
        .build()
    runCatching {
        val scanner = GmsBarcodeScanning.getClient(context, options)
        scanner.startScan()
            .addOnSuccessListener { barcode ->
                val raw = barcode.rawValue?.trim().orEmpty()
                if (raw.isNotEmpty()) {
                    onScanned(raw)
                } else {
                    onError("QR コードの内容を読み取れませんでした。")
                }
            }
            .addOnFailureListener { e ->
                onError(
                    "QR スキャナを起動できませんでした（${e.localizedMessage ?: "Google Play 開発者サービスを確認してください"}）。代わりに「コードを貼り付け」をご利用いただけます。",
                )
            }
    }.onFailure { e ->
        onError("QR スキャナの初期化に失敗しました: ${e.localizedMessage ?: e.javaClass.simpleName}")
    }
}

private enum class PairingSheetMode {
    None,
    Invite,
    ApprovePeer,
    JoinByCode,
    AwaitingOwnerApproval,
    ReverseQrWait,
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun DevicePairingSection(
    context: Context,
    sourceId: String,
    isConfigured: Boolean,
    hasCfMonitorConfig: Boolean,
    cutoffHour: Int,
    endpointDraft: String,
    onEndpointChanged: (String) -> Unit,
    onCutoffAdopted: (Int) -> Unit,
    onPairingCompleted: (PairingApplyOutcome) -> Unit,
) {
    val colors = LocalPastrackerColors.current
    val scope = rememberCoroutineScope()

    var sheetMode by remember { mutableStateOf(PairingSheetMode.None) }
    var deviceName by remember { mutableStateOf(DevicePairingClient.defaultAndroidDeviceName()) }
    var includeCutoff by remember { mutableStateOf(true) }
    var includeCfMonitor by remember(hasCfMonitorConfig) { mutableStateOf(hasCfMonitorConfig) }

    // Mode A invite issuer state (two-step approval!)
    var invite by remember { mutableStateOf<PairingInviteModel?>(null) }
    var inviteBusy by remember { mutableStateOf(false) }
    var inviteState by remember { mutableStateOf("waiting_scan") }
    var pendingInvitePeer by remember { mutableStateOf<PendingInvitePeerModel?>(null) }
    var inviteDecisionBusy by remember { mutableStateOf(false) }
    var inviteClaimedBy by remember { mutableStateOf<String?>(null) }
    var nowTick by remember { mutableLongStateOf(System.currentTimeMillis()) }

    // Mode A joining state (after scanning PC's QR -> shows 6-digit SAS while waiting for PC approval)
    var inviteJoinWait by remember { mutableStateOf<ActiveInviteJoinWaitModel?>(null) }

    // Mode B approval state (Android registered -> camera-less Windows PC)
    var pendingApprovalToConfirm by remember { mutableStateOf<ParsedApprovalModel?>(null) }
    var approvalBusy by remember { mutableStateOf(false) }
    var approvalDone by remember { mutableStateOf<ApprovalSubmitOutcome?>(null) }

    // Join by code / Reverse QR wait state
    var joinCodeInput by remember { mutableStateOf("") }
    var joinBusy by remember { mutableStateOf(false) }
    var reverseWait by remember { mutableStateOf<PendingApprovalSessionModel?>(null) }

    // Status message
    var pairingFeedback by remember { mutableStateOf<String?>(null) }

    // Registered devices list
    var devices by remember { mutableStateOf<List<RemoteDeviceModel>>(emptyList()) }
    var devicesLoading by remember { mutableStateOf(false) }
    var devicesError by remember { mutableStateOf<String?>(null) }
    var confirmRevokeId by remember { mutableStateOf<String?>(null) }
    var revokingId by remember { mutableStateOf<String?>(null) }

    fun refreshDevices() {
        if (!isConfigured) {
            devices = emptyList()
            return
        }
        devicesLoading = true
        devicesError = null
        scope.launch {
            val res = withContext(Dispatchers.IO) { runCatching { DevicePairingClient.listRemoteDevices(context) } }
            devicesLoading = false
            res.onSuccess { devices = it }
                .onFailure { devicesError = it.message ?: "端末一覧の取得に失敗しました。" }
        }
    }

    LaunchedEffect(isConfigured) {
        if (isConfigured) refreshDevices()
    }

    // Countdown + two-step request polling while Invite sheet is open on registered Android
    LaunchedEffect(sheetMode, invite?.sessionId, inviteState) {
        val current = invite ?: return@LaunchedEffect
        if (
            sheetMode != PairingSheetMode.Invite ||
            inviteState == "claimed" ||
            inviteState == "rejected" ||
            inviteState == "expired"
        ) {
            return@LaunchedEffect
        }
        var tickCount = 0
        while (
            sheetMode == PairingSheetMode.Invite &&
            inviteState != "claimed" &&
            inviteState != "rejected" &&
            inviteState != "expired"
        ) {
            nowTick = System.currentTimeMillis()
            if (tickCount % 2 == 1) {
                val st = withContext(Dispatchers.IO) {
                    runCatching { DevicePairingClient.getPairingSessionStatus(context, current.sessionId) }.getOrNull()
                }
                if (st != null) {
                    inviteState = st.status
                    if (st.status == "awaiting_approval" && st.pendingRequest != null) {
                        pendingInvitePeer = st.pendingRequest
                    } else if (st.status == "claimed") {
                        val name = st.claimedDeviceName ?: pendingInvitePeer?.deviceName ?: "新しい端末"
                        pendingInvitePeer = null
                        inviteClaimedBy = name
                        pairingFeedback = "「$name」の追加と同期設定が完了しました！"
                        refreshDevices()
                        break
                    } else if (st.status == "expired") {
                        pendingInvitePeer = null
                        break
                    }
                }
            }
            tickCount++
            delay(1000)
        }
    }

    // Mode A joining poll: Android scanned PC's QR and waits for PC owner to tap Approve
    LaunchedEffect(sheetMode, inviteJoinWait?.sessionId) {
        val wait = inviteJoinWait ?: return@LaunchedEffect
        if (sheetMode != PairingSheetMode.AwaitingOwnerApproval) return@LaunchedEffect
        while (sheetMode == PairingSheetMode.AwaitingOwnerApproval && inviteJoinWait?.sessionId == wait.sessionId) {
            val outcome = withContext(Dispatchers.IO) {
                runCatching {
                    DevicePairingClient.pollForApproval(
                        context = context,
                        rawEndpoint = wait.baseUrl,
                        sessionId = wait.sessionId,
                        pollSecret = wait.pollSecret,
                        secretKeyB64 = wait.secretKeyB64,
                        deviceName = wait.deviceName,
                    )
                }.getOrNull()
            }
            if (outcome != null) {
                when (outcome.status) {
                    "approved" -> {
                        val applied = outcome.applied
                        if (applied != null) {
                            applied.appliedCutoffHour?.let(onCutoffAdopted)
                            val extras = buildList {
                                applied.appliedCutoffHour?.let { add("区切り時刻 0$it:00") }
                                if (applied.appliedCfMonitor) add("CF無料枠モニター")
                            }
                            val extraText = if (extras.isNotEmpty()) "（${extras.joinToString("・")}も反映）" else ""
                            pairingFeedback = "承認されました$extraText。${applied.syncMessage}"
                            inviteJoinWait = null
                            sheetMode = PairingSheetMode.None
                            onPairingCompleted(applied)
                            refreshDevices()
                        }
                        break
                    }
                    "rejected" -> {
                        pairingFeedback = "登録済み端末側で連携リクエストが拒否されました。"
                        inviteJoinWait = null
                        sheetMode = PairingSheetMode.None
                        break
                    }
                    "expired", "already_claimed" -> {
                        pairingFeedback = "承認セッションの有効期限が切れました。登録済み端末で新しい QR を発行してください。"
                        inviteJoinWait = null
                        sheetMode = PairingSheetMode.None
                        break
                    }
                }
            }
            delay(2000)
        }
    }

    // Mode B Reverse QR wait polling (fallback for GMS-less Android)
    LaunchedEffect(sheetMode, reverseWait?.sessionId, endpointDraft) {
        val sess = reverseWait ?: return@LaunchedEffect
        val ep = endpointDraft.trim()
        if (sheetMode != PairingSheetMode.ReverseQrWait || (!ep.startsWith("https://") && !ep.startsWith("http://"))) {
            return@LaunchedEffect
        }
        while (sheetMode == PairingSheetMode.ReverseQrWait) {
            val outcome = withContext(Dispatchers.IO) {
                runCatching {
                    DevicePairingClient.pollForApproval(
                        context = context,
                        rawEndpoint = ep,
                        sessionId = sess.sessionId,
                        pollSecret = sess.pollSecret,
                        secretKeyB64 = sess.secretKeyB64,
                        deviceName = sess.deviceName,
                    )
                }.getOrNull()
            }
            if (outcome != null) {
                when (outcome.status) {
                    "approved" -> {
                        val applied = outcome.applied
                        if (applied != null) {
                            applied.appliedCutoffHour?.let(onCutoffAdopted)
                            pairingFeedback = "「${applied.deviceName}」の連携が完了しました。${applied.syncMessage}"
                            reverseWait = null
                            sheetMode = PairingSheetMode.None
                            onPairingCompleted(applied)
                        }
                        break
                    }
                    "rejected" -> {
                        pairingFeedback = "登録済み端末側で連携リクエストが拒否されました。"
                        reverseWait = null
                        sheetMode = PairingSheetMode.None
                        break
                    }
                    "expired", "already_claimed" -> {
                        pairingFeedback = "待機 QR セッションの有効期限が切れました。再生成してください。"
                        reverseWait = null
                        break
                    }
                }
            }
            delay(2500)
        }
    }

    fun issueInvite() {
        inviteBusy = true
        inviteClaimedBy = null
        pendingInvitePeer = null
        inviteState = "waiting_scan"
        pairingFeedback = null
        scope.launch {
            val res = withContext(Dispatchers.IO) {
                runCatching { DevicePairingClient.createPairingInvite(context) }
            }
            inviteBusy = false
            res.onSuccess {
                invite = it
                nowTick = System.currentTimeMillis()
                sheetMode = PairingSheetMode.Invite
            }.onFailure {
                pairingFeedback = it.message ?: "招待 QR の発行に失敗しました。"
            }
        }
    }

    fun handleScannedOrPastedUri(rawUri: String) {
        val trimmed = rawUri.trim()
        if (trimmed.isEmpty()) {
            pairingFeedback = "ペアリングコードが空です。"
            return
        }
        scope.launch {
            val parsedRes = withContext(Dispatchers.IO) {
                runCatching { DevicePairingClient.parsePairingUri(trimmed) }
            }
            parsedRes.onFailure {
                pairingFeedback = it.message ?: "ペアリングコードを認識できませんでした。"
                return@launch
            }
            val parsed = parsedRes.getOrThrow()
            when (parsed.optString("kind")) {
                "invite" -> {
                    joinBusy = true
                    pairingFeedback = "登録済み端末へ承認リクエストを送信しています…"
                    val reqRes = withContext(Dispatchers.IO) {
                        runCatching {
                            DevicePairingClient.submitInviteJoinRequest(context, trimmed, deviceName)
                        }
                    }
                    joinBusy = false
                    reqRes.onSuccess { waitModel ->
                        joinCodeInput = ""
                        inviteJoinWait = waitModel
                        pairingFeedback =
                            "登録済み端末側で確認番号（${waitModel.confirmationCode}）を承認してください。"
                        sheetMode = PairingSheetMode.AwaitingOwnerApproval
                    }.onFailure {
                        pairingFeedback = it.message ?: "ペアリングリクエストの送信に失敗しました。"
                    }
                }
                "approval" -> {
                    if (!isConfigured) {
                        pairingFeedback = "この QR は新規端末の承認用です。登録済み端末で読み取ってください。"
                        return@launch
                    }
                    pendingApprovalToConfirm = ParsedApprovalModel(
                        rawUri = trimmed,
                        sessionId = parsed.getString("session_id"),
                        peerPublicKey = parsed.getString("peer_public_key"),
                        pollHash = parsed.getString("poll_hash"),
                        sourceId = parsed.getString("source_id"),
                        os = parsed.getString("os"),
                        deviceName = parsed.getString("device_name"),
                        confirmationCode = parsed.getString("confirmation_code"),
                    )
                    approvalDone = null
                    sheetMode = PairingSheetMode.ApprovePeer
                }
                else -> pairingFeedback = "未対応のペアリングコードです。"
            }
        }
    }

    // -------------------- Main Compact Panel --------------------
    CompactPanel(
        if (isConfigured) "かんたん端末追加・ペアリング" else "既存の端末と連携してかんたん設定",
    ) {
        Text(
            if (isConfigured) {
                "QR コードまたは 1 行ペアリングコードで Windows PC や別の Android を追加できます。読み取り後、この端末で 6 桁確認番号を照合して承認するまで鍵は一切送信されません。"
            } else {
                "登録済みの Windows PC や別スマホに表示された QR コードをスキャンし、表示元端末で 6 桁確認番号を承認するだけで一括設定・初回同期が完了します。"
            },
            fontFamily = SansFont,
            fontSize = 11.5.sp,
            color = colors.textSecondary,
        )

        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            if (isConfigured) {
                CompactAction(
                    label = if (inviteBusy) "発行中…" else "新端末を追加（QR表示）",
                    highlighted = true,
                    enabled = !inviteBusy,
                ) { issueInvite() }
                CompactAction(
                    label = "PC画面のQRをスキャン承認",
                    outlined = true,
                ) {
                    launchGoogleQrScanner(
                        context = context,
                        onScanned = { handleScannedOrPastedUri(it) },
                        onError = { pairingFeedback = it },
                    )
                }
            } else {
                CompactAction(
                    label = if (joinBusy) "送信中…" else "QRコードをスキャンして連携",
                    highlighted = true,
                    enabled = !joinBusy,
                ) {
                    launchGoogleQrScanner(
                        context = context,
                        onScanned = { handleScannedOrPastedUri(it) },
                        onError = { pairingFeedback = it },
                    )
                }
                CompactAction(
                    label = "コードを貼り付け",
                    outlined = true,
                    enabled = !joinBusy,
                ) {
                    sheetMode = PairingSheetMode.JoinByCode
                }
            }
        }

        if (!isConfigured) {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                CompactAction(
                    label = "このスマホに待機QRを表示（スキャナ不要）",
                    outlined = true,
                    compactTouch = true,
                ) {
                    scope.launch {
                        val res = withContext(Dispatchers.IO) {
                            runCatching { DevicePairingClient.createApprovalWaitSession(context, deviceName) }
                        }
                        res.onSuccess {
                            reverseWait = it
                            sheetMode = PairingSheetMode.ReverseQrWait
                        }.onFailure {
                            pairingFeedback = it.message ?: "待機 QR 生成エラー"
                        }
                    }
                }
            }
        }

        pairingFeedback?.let { msg ->
            Text(
                msg,
                fontFamily = SansFont,
                fontSize = 11.5.sp,
                color = colors.stampText,
            )
        }
    }

    // -------------------- Registered Devices List --------------------
    if (isConfigured) {
        CompactPanel("登録済み端末一覧・連携解除") {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    "紛失・機種変更時は対象端末のトークンのみを失効できます（過去履歴は保持）。",
                    fontFamily = SansFont,
                    fontSize = 11.sp,
                    color = colors.textMuted,
                    modifier = Modifier.weight(1f),
                )
                CompactAction(
                    label = if (devicesLoading) "更新中…" else "更新",
                    icon = AppIcon.Refresh,
                    outlined = true,
                    compactTouch = true,
                    enabled = !devicesLoading,
                ) { refreshDevices() }
            }

            devicesError?.let { err ->
                Text(err, fontFamily = SansFont, fontSize = 11.5.sp, color = colors.statusDanger)
            }

            if (devices.isEmpty() && !devicesLoading && devicesError == null) {
                Text("登録済みの端末がありません。", fontFamily = SansFont, fontSize = 12.sp, color = colors.textMuted)
            }

            devices.forEachIndexed { idx, dev ->
                if (idx > 0) HorizontalDivider(color = colors.borderSubtle)
                val isThisDevice = dev.isCurrentAuthDevice || dev.sources.any { it.sourceId == sourceId }
                val latestTs = dev.sources.mapNotNull { it.lastCoveredAt }.maxOrNull() ?: dev.lastSeenAt
                Row(
                    modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                dev.name,
                                fontFamily = SansFont,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                                color = if (dev.archived) colors.textMuted else colors.textPrimary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                if (dev.os == "android") "Android" else "Windows",
                                fontFamily = MonoFont,
                                fontSize = 10.sp,
                                color = colors.textSecondary,
                            )
                            if (isThisDevice) {
                                Text(
                                    "この端末",
                                    fontFamily = SansFont,
                                    fontSize = 10.5.sp,
                                    fontWeight = FontWeight.Bold,
                                    color = colors.stampText,
                                )
                            } else if (dev.archived) {
                                Text(
                                    "解除済",
                                    fontFamily = SansFont,
                                    fontSize = 10.5.sp,
                                    color = colors.textMuted,
                                )
                            }
                        }
                        Text(
                            "最終同期: ${formatTimestampShortJa(latestTs)} · 書込 ${dev.activeIngestTokens} / 同期 ${dev.activeAppSyncTokens}",
                            fontFamily = MonoFont,
                            fontSize = 10.5.sp,
                            color = colors.textMuted,
                        )
                    }

                    if (!dev.archived) {
                        if (confirmRevokeId != dev.deviceId) {
                            CompactAction(
                                label = "解除",
                                outlined = true,
                                compactTouch = true,
                                enabled = dev.canRevoke && !isThisDevice && revokingId == null,
                            ) { confirmRevokeId = dev.deviceId }
                        } else {
                            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                CompactAction(
                                    label = if (revokingId == dev.deviceId) "処理中…" else "失効確定",
                                    danger = true,
                                    compactTouch = true,
                                    enabled = revokingId == null,
                                ) {
                                    revokingId = dev.deviceId
                                    scope.launch {
                                        val res = withContext(Dispatchers.IO) {
                                            runCatching { DevicePairingClient.revokeRemoteDevice(context, dev.deviceId) }
                                        }
                                        revokingId = null
                                        confirmRevokeId = null
                                        res.onSuccess { cnt ->
                                            pairingFeedback = "「${dev.name}」の連携を解除しました（トークン ${cnt}件失効）。"
                                            refreshDevices()
                                        }.onFailure {
                                            pairingFeedback = it.message ?: "連携解除に失敗しました。"
                                        }
                                    }
                                }
                                CompactAction(
                                    label = "戻る",
                                    outlined = true,
                                    compactTouch = true,
                                ) { confirmRevokeId = null }
                            }
                        }
                    }
                }
            }
        }
    }

    // ==================== ModalBottomSheets ====================
    if (sheetMode != PairingSheetMode.None) {
        ModalBottomSheet(
            onDismissRequest = {
                if (sheetMode == PairingSheetMode.AwaitingOwnerApproval) {
                    inviteJoinWait = null
                }
                sheetMode = PairingSheetMode.None
            },
            containerColor = colors.card,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                when (sheetMode) {
                    PairingSheetMode.Invite -> {
                        val incoming = pendingInvitePeer
                        if (inviteState == "awaiting_approval" && incoming != null && invite != null) {
                            Text(
                                "新しい端末から連携リクエストが届きました",
                                fontFamily = SansFont,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.textPrimary,
                            )
                            Text(
                                "端末名: ${incoming.deviceName}（${if (incoming.os == "android") "Android" else "Windows"}）",
                                fontFamily = SansFont,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                                color = colors.textPrimary,
                            )
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .background(colors.well, ControlShape)
                                    .border(1.dp, colors.borderStrong, ControlShape)
                                    .padding(12.dp),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text("確認番号（相手画面と一致を確認）", fontFamily = SansFont, fontSize = 12.sp, color = colors.textSecondary)
                                Text(
                                    incoming.confirmationCode,
                                    fontFamily = MonoFont,
                                    fontSize = 18.sp,
                                    fontWeight = FontWeight.Bold,
                                    color = colors.stampText,
                                )
                            }
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Checkbox(checked = includeCutoff, onCheckedChange = { includeCutoff = it })
                                Text(
                                    "1日の区切り時刻（0$cutoffHour:00）を引き継ぐ",
                                    fontFamily = SansFont,
                                    fontSize = 12.sp,
                                    color = colors.textPrimary,
                                )
                            }
                            if (hasCfMonitorConfig) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Checkbox(checked = includeCfMonitor, onCheckedChange = { includeCfMonitor = it })
                                    Text(
                                        "Cloudflare 無料枠モニター設定も引き継ぐ",
                                        fontFamily = SansFont,
                                        fontSize = 12.sp,
                                        color = colors.textPrimary,
                                    )
                                }
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                CompactAction(
                                    label = if (inviteDecisionBusy) "承認・暗号化送信中…" else "承認して同期を開始",
                                    highlighted = true,
                                    enabled = !inviteDecisionBusy,
                                ) {
                                    val sid = invite!!.sessionId
                                    inviteDecisionBusy = true
                                    scope.launch {
                                        val res = withContext(Dispatchers.IO) {
                                            runCatching {
                                                DevicePairingClient.approveInviteSession(
                                                    context = context,
                                                    sessionId = sid,
                                                    peer = incoming,
                                                    includeCutoffHour = includeCutoff,
                                                    includeCfMonitor = includeCfMonitor && hasCfMonitorConfig,
                                                )
                                            }
                                        }
                                        inviteDecisionBusy = false
                                        res.onSuccess { msg ->
                                            inviteState = "approved"
                                            pairingFeedback = msg
                                        }.onFailure {
                                            pairingFeedback = it.message ?: "承認処理に失敗しました。"
                                        }
                                    }
                                }
                                CompactAction(
                                    label = "拒否",
                                    danger = true,
                                    enabled = !inviteDecisionBusy,
                                ) {
                                    val sid = invite!!.sessionId
                                    inviteDecisionBusy = true
                                    scope.launch {
                                        val res = withContext(Dispatchers.IO) {
                                            runCatching { DevicePairingClient.rejectInviteSession(context, sid) }
                                        }
                                        inviteDecisionBusy = false
                                        res.onSuccess {
                                            inviteState = "rejected"
                                            pendingInvitePeer = null
                                            pairingFeedback = "連携リクエストを拒否しました（鍵・トークンは未発行）。"
                                        }.onFailure {
                                            pairingFeedback = it.message ?: "拒否処理に失敗しました。"
                                        }
                                    }
                                }
                            }
                        } else {
                            Text(
                                "新しい端末を追加（QR / 1行コード）",
                                fontFamily = SansFont,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.textPrimary,
                            )
                            Text(
                                "新端末で QR をスキャン（または 1 行コードを共有・貼付）すると、この画面に確認番号が表示され、承認後に初めて暗号化鍵が送信されます。",
                                fontFamily = SansFont,
                                fontSize = 12.sp,
                                color = colors.textSecondary,
                            )

                            invite?.let { inv ->
                                val remSec = ((inv.expiresAt - nowTick) / 1000L).coerceAtLeast(0L)
                                val remText = when {
                                    inviteState == "claimed" && inviteClaimedBy != null ->
                                        "✅ ${inviteClaimedBy} の追加が完了しました！"
                                    inviteState == "approved" ->
                                        "承認済み · 相手端末の受信待ち…"
                                    inviteState == "rejected" ->
                                        "リクエストを拒否しました"
                                    inviteState == "expired" || remSec <= 0L ->
                                        "有効期限切れ（再発行してください）"
                                    else ->
                                        "有効期限 残り %02d:%02d · 承認必須".format(remSec / 60, remSec % 60)
                                }
                                Column(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    QrMatrixCard(inv.qrWidth, inv.qrModules)
                                    Text(
                                        remText,
                                        fontFamily = MonoFont,
                                        fontSize = 11.5.sp,
                                        color = if (inviteState == "claimed") colors.stampText else colors.textSecondary,
                                    )
                                }
                                val canShare = inviteState == "waiting_scan" && remSec > 0L
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    CompactAction("コードをコピー", highlighted = true, enabled = canShare) {
                                        val cm = context.getSystemService(ClipboardManager::class.java)
                                        cm?.setPrimaryClip(ClipData.newPlainText("Pastracker Pairing Code", inv.pairingUri))
                                        pairingFeedback = "1行ペアリングコードをコピーしました。新端末に貼り付けてください。"
                                    }
                                    CompactAction("共有… (Quick Share等)", outlined = true, enabled = canShare) {
                                        val shareIntent = Intent(Intent.ACTION_SEND).apply {
                                            type = "text/plain"
                                            putExtra(Intent.EXTRA_SUBJECT, "Pastracker 端末ペアリングコード")
                                            putExtra(Intent.EXTRA_TEXT, inv.pairingUri)
                                        }
                                        context.startActivity(
                                            Intent.createChooser(shareIntent, "ペアリングコードを共有")
                                                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                                        )
                                    }
                                    CompactAction("再発行", outlined = true, enabled = !inviteBusy) { issueInvite() }
                                }
                            }
                        }
                    }

                    PairingSheetMode.AwaitingOwnerApproval -> {
                        val wait = inviteJoinWait
                        Text(
                            "登録済み端末側で承認してください",
                            fontFamily = SansFont,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textPrimary,
                        )
                        if (wait != null) {
                            Text(
                                "QR コードを表示している PC（または登録済み端末）に「${wait.deviceName}」からのリクエストが表示されます。下の 6 桁確認番号が一致していることを確認し、登録済み端末側で「承認」を押してください。",
                                fontFamily = SansFont,
                                fontSize = 12.sp,
                                color = colors.textSecondary,
                            )
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .background(colors.well, ControlShape)
                                    .border(1.dp, colors.borderStrong, ControlShape)
                                    .padding(14.dp),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text("確認番号", fontFamily = SansFont, fontSize = 13.sp, color = colors.textSecondary)
                                Text(
                                    wait.confirmationCode,
                                    fontFamily = MonoFont,
                                    fontSize = 22.sp,
                                    fontWeight = FontWeight.Bold,
                                    color = colors.stampText,
                                )
                            }
                            Text(
                                "承認されると自動的に設定を取り込み、初回同期を実行します…",
                                fontFamily = SansFont,
                                fontSize = 11.5.sp,
                                color = colors.textMuted,
                            )
                            CompactAction("キャンセル", outlined = true) {
                                inviteJoinWait = null
                                sheetMode = PairingSheetMode.None
                            }
                        }
                    }

                    PairingSheetMode.ApprovePeer -> {
                        val req = pendingApprovalToConfirm
                        if (req != null) {
                            Text(
                                "新しい端末の追加を承認",
                                fontFamily = SansFont,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.textPrimary,
                            )
                            Text(
                                "端末名: ${req.deviceName}（${if (req.os == "android") "Android" else "Windows"}）",
                                fontFamily = SansFont,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                                color = colors.textPrimary,
                            )
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .background(colors.well, ControlShape)
                                    .border(1.dp, colors.borderStrong, ControlShape)
                                    .padding(12.dp),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text("確認番号（相手画面と一致を確認）", fontFamily = SansFont, fontSize = 12.sp, color = colors.textSecondary)
                                Text(
                                    req.confirmationCode,
                                    fontFamily = MonoFont,
                                    fontSize = 18.sp,
                                    fontWeight = FontWeight.Bold,
                                    color = colors.stampText,
                                )
                            }

                            if (approvalDone == null) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Checkbox(checked = includeCutoff, onCheckedChange = { includeCutoff = it })
                                    Text(
                                        "1日の区切り時刻（0$cutoffHour:00）を引き継ぐ",
                                        fontFamily = SansFont,
                                        fontSize = 12.sp,
                                        color = colors.textPrimary,
                                    )
                                }
                                if (hasCfMonitorConfig) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Checkbox(checked = includeCfMonitor, onCheckedChange = { includeCfMonitor = it })
                                        Text(
                                            "Cloudflare 無料枠モニター設定も引き継ぐ",
                                            fontFamily = SansFont,
                                            fontSize = 12.sp,
                                            color = colors.textPrimary,
                                        )
                                    }
                                }
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    CompactAction(
                                        label = if (approvalBusy) "承認・暗号化中…" else "承認して追加",
                                        highlighted = true,
                                        enabled = !approvalBusy,
                                    ) {
                                        approvalBusy = true
                                        scope.launch {
                                            val res = withContext(Dispatchers.IO) {
                                                runCatching {
                                                    DevicePairingClient.approvePairingRequest(
                                                        context = context,
                                                        approval = req,
                                                        includeCutoffHour = includeCutoff,
                                                        includeCfMonitor = includeCfMonitor && hasCfMonitorConfig,
                                                    )
                                                }
                                            }
                                            approvalBusy = false
                                            res.onSuccess { out ->
                                                approvalDone = out
                                                pairingFeedback = out.message
                                                refreshDevices()
                                            }.onFailure {
                                                pairingFeedback = it.message ?: "承認処理に失敗しました。"
                                            }
                                        }
                                    }
                                    CompactAction("キャンセル", outlined = true) {
                                        sheetMode = PairingSheetMode.None
                                    }
                                }
                            } else {
                                val done = approvalDone!!
                                Text(done.message, fontFamily = SansFont, fontSize = 12.5.sp, color = colors.stampText)
                                Text(
                                    "相手 PC で未入力の場合は次の Workers API URL を入力してください：",
                                    fontFamily = SansFont,
                                    fontSize = 11.5.sp,
                                    color = colors.textSecondary,
                                )
                                Text(
                                    done.baseUrl,
                                    fontFamily = MonoFont,
                                    fontSize = 12.sp,
                                    color = colors.textPrimary,
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    CompactAction("URL をコピー", outlined = true) {
                                        val cm = context.getSystemService(ClipboardManager::class.java)
                                        cm?.setPrimaryClip(ClipData.newPlainText("Pastracker API URL", done.baseUrl))
                                    }
                                    CompactAction("閉じる", highlighted = true) {
                                        sheetMode = PairingSheetMode.None
                                    }
                                }
                            }
                        }
                    }

                    PairingSheetMode.JoinByCode -> {
                        Text(
                            "ペアリングコードで連携",
                            fontFamily = SansFont,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textPrimary,
                        )
                        OutlinedTextField(
                            value = deviceName,
                            onValueChange = { deviceName = it },
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text("このスマホの表示名") },
                            shape = ControlShape,
                            singleLine = true,
                        )
                        OutlinedTextField(
                            value = joinCodeInput,
                            onValueChange = { joinCodeInput = it },
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text("ペアリングコード (pastracker://pair?...)") },
                            visualTransformation = PasswordVisualTransformation(),
                            shape = ControlShape,
                            singleLine = true,
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            CompactAction("クリップボードから貼付", outlined = true) {
                                val cm = context.getSystemService(ClipboardManager::class.java)
                                val txt = cm?.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString()?.trim()
                                if (!txt.isNullOrEmpty()) joinCodeInput = txt
                            }
                            CompactAction(
                                label = if (joinBusy) "送信中…" else "連携リクエストを送信",
                                highlighted = true,
                                enabled = !joinBusy && joinCodeInput.isNotBlank(),
                            ) {
                                handleScannedOrPastedUri(joinCodeInput)
                            }
                        }
                    }

                    PairingSheetMode.ReverseQrWait -> {
                        val wait = reverseWait
                        Text(
                            "このスマホに待機 QR を表示",
                            fontFamily = SansFont,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textPrimary,
                        )
                        OutlinedTextField(
                            value = endpointDraft,
                            onValueChange = onEndpointChanged,
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text("Cloudflare Workers API URL（この1項目のみ）") },
                            shape = ControlShape,
                            singleLine = true,
                        )
                        if (wait != null) {
                            Column(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                QrMatrixCard(wait.qrWidth, wait.qrModules)
                                Text(
                                    "確認番号: ${wait.confirmationCode}",
                                    fontFamily = MonoFont,
                                    fontSize = 16.sp,
                                    fontWeight = FontWeight.Bold,
                                    color = colors.stampText,
                                )
                                Text(
                                    "登録済み端末で QR を読み取って承認すると自動で設定が反映されます。",
                                    fontFamily = SansFont,
                                    fontSize = 11.5.sp,
                                    color = colors.textSecondary,
                                )
                            }
                        }
                    }

                    PairingSheetMode.None -> {}
                }
                Box(Modifier.padding(bottom = 18.dp))
            }
        }
    }
}
