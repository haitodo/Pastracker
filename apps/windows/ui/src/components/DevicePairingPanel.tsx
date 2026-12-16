import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
} from "react";
import {
  approveInviteSession,
  approvePairingRequest,
  cancelApprovalWait,
  createPairingInvite,
  decodeQrLuma,
  getPairingSessionStatus,
  listRemoteDevices,
  parsePairingUri,
  pollApprovalWait,
  rejectInviteSession,
  revokeRemoteDevice,
  startApprovalWait,
  submitInviteJoin,
} from "../api";
import {
  copyTextToClipboard,
  formatTimestampJa,
  type ApprovalWaitView,
  type InviteJoinWaitView,
  type LocalSystemStatus,
  type PairingApplyResult,
  type PairingInviteView,
  type ParsedApprovalUri,
  type PendingInvitePeerRequest,
  type RemoteDeviceInfo,
  type RemoteDevicesResponse,
} from "../types";

type ActivePanel =
  | "none"
  | "invite"
  | "approve_peer"
  | "join_reverse_qr"
  | "join_code"
  | "join_scan";

function uint8ToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const step = 0x2000;
  for (let i = 0; i < bytes.length; i += step) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + step)));
  }
  return btoa(chunks.join(""));
}

async function decodeQrFromCanvasSource(
  source: CanvasImageSource,
  srcWidth: number,
  srcHeight: number,
): Promise<string | null> {
  if (srcWidth <= 0 || srcHeight <= 0) return null;
  const maxDim = 960;
  const scale = Math.min(1, maxDim / Math.max(srcWidth, srcHeight));
  const w = Math.max(1, Math.round(srcWidth * scale));
  const h = Math.max(1, Math.round(srcHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, w, h);
  const img = ctx.getImageData(0, 0, w, h);
  const rgba = img.data;
  const luma = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
    luma[i] = (77 * rgba[p]! + 150 * rgba[p + 1]! + 29 * rgba[p + 2]!) >> 8;
  }
  return decodeQrLuma(w, h, uint8ToBase64(luma));
}

async function decodeQrFromBlob(blob: Blob): Promise<string | null> {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("画像を読み込めませんでした。"));
      el.src = url;
    });
    return await decodeQrFromCanvasSource(img, img.naturalWidth, img.naturalHeight);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function qrSvgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function formatCountdown(expiresAt: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((expiresAt - nowMs) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export interface DevicePairingPanelProps {
  status: LocalSystemStatus | null;
  dayCutoffHour: number;
  endpointDraft: string;
  onEndpointDraftChange: (next: string) => void;
  onDayCutoffAdopted: (hr: number) => void;
  onPairingCompleted: (message: string) => Promise<void>;
}

export function DevicePairingPanel({
  status,
  dayCutoffHour,
  endpointDraft,
  onEndpointDraftChange,
  onDayCutoffAdopted,
  onPairingCompleted,
}: DevicePairingPanelProps) {
  const isConfigured = Boolean(
    status?.has_app_sync_token && status?.ingest_endpoint?.trim().length,
  );
  const hasCfConfig = Boolean(status?.has_cf_monitor_config);

  const [panel, setPanel] = useState<ActivePanel>(() =>
    isConfigured ? "none" : "join_reverse_qr",
  );
  const [deviceName, setDeviceName] = useState(() => status?.device_name || "Windows PC");
  const [includeCutoff, setIncludeCutoff] = useState(true);
  const [includeCfMonitor, setIncludeCfMonitor] = useState(() => hasCfConfig);

  // Mode A: Two-step Invite issuer state (registered PC -> Android / PC2)
  const [invite, setInvite] = useState<PairingInviteView | null>(null);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);
  const [inviteState, setInviteState] = useState<
    "waiting_scan" | "awaiting_approval" | "approved" | "claimed" | "rejected" | "expired"
  >("waiting_scan");
  const [pendingPeerReq, setPendingPeerReq] = useState<PendingInvitePeerRequest | null>(null);
  const [inviteDecisionBusy, setInviteDecisionBusy] = useState(false);
  const [inviteClaimedBy, setInviteClaimedBy] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  // Mode A: Join by code or QR scan/image -> enters awaiting_approval state with 6-digit SAS
  const [codeInput, setCodeInput] = useState("");
  const [joinBusy, setJoinBusy] = useState(false);
  const [inviteJoinWait, setInviteJoinWait] = useState<InviteJoinWaitView | null>(null);

  // Mode B: Reverse QR wait state (camera-less PC -> registered phone scans PC screen)
  const [approvalWait, setApprovalWait] = useState<ApprovalWaitView | null>(null);
  const [approvalPolling, setApprovalPolling] = useState(false);
  const [approvalStartBusy, setApprovalStartBusy] = useState(false);

  // Mode B: Approver state (registered PC approving another device's QR)
  const [approveUriInput, setApproveUriInput] = useState("");
  const [parsedApproval, setParsedApproval] = useState<ParsedApprovalUri | null>(null);
  const [approveBusy, setApproveBusy] = useState(false);

  // Webcam / image QR scan state
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraStatus, setCameraStatus] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  // Shared feedback
  const [feedback, setFeedback] = useState<{ tone: "info" | "success" | "error"; text: string } | null>(
    null,
  );

  // Registered devices list & revocation
  const [devicesResp, setDevicesResp] = useState<RemoteDevicesResponse | null>(null);
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  useEffect(() => {
    if (status?.device_name && deviceName === "Windows PC") {
      setDeviceName(status.device_name);
    }
  }, [status?.device_name, deviceName]);

  useEffect(() => {
    setIncludeCfMonitor(hasCfConfig);
  }, [hasCfConfig]);

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      for (const t of streamRef.current.getTracks()) {
        t.stop();
      }
      streamRef.current = null;
    }
    setCameraActive(false);
  }, []);

  useEffect(() => {
    return () => {
      stopCamera();
      void cancelApprovalWait().catch(() => {});
    };
  }, [stopCamera]);

  const loadDevices = useCallback(async () => {
    if (!isConfigured) {
      setDevicesResp(null);
      return;
    }
    setDevicesLoading(true);
    setDevicesError(null);
    try {
      const resp = await listRemoteDevices();
      setDevicesResp(resp);
    } catch (e) {
      setDevicesError(`端末一覧の取得に失敗しました: ${String(e)}`);
    } finally {
      setDevicesLoading(false);
    }
  }, [isConfigured]);

  useEffect(() => {
    void loadDevices();
  }, [loadDevices]);

  // Countdown tick while invite is active
  useEffect(() => {
    if (!invite || inviteState === "claimed" || inviteState === "rejected") return;
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [invite, inviteState]);

  // Poll Mode A invite status so this PC immediately displays incoming join request + 6-digit SAS
  useEffect(() => {
    if (
      panel !== "invite" ||
      !invite ||
      inviteState === "claimed" ||
      inviteState === "rejected" ||
      inviteState === "expired"
    ) {
      return;
    }
    let active = true;
    const check = async () => {
      if (!active) return;
      try {
        const st = await getPairingSessionStatus(invite.session_id);
        if (!active) return;
        setInviteState(st.status);
        if (st.status === "awaiting_approval" && st.pending_request) {
          setPendingPeerReq(st.pending_request);
        } else if (st.status === "claimed") {
          const name = st.claimed_device_name || pendingPeerReq?.device_name || "新しい端末";
          setPendingPeerReq(null);
          setInviteClaimedBy(name);
          setFeedback({
            tone: "success",
            text: `「${name}」の追加と暗号化鍵の受け渡しが完了しました！`,
          });
          void loadDevices();
        } else if (st.status === "expired") {
          setPendingPeerReq(null);
        }
      } catch {
        // transient poll error ignored
      }
    };
    const timer = window.setInterval(() => void check(), 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [panel, invite, inviteState, pendingPeerReq?.device_name, loadDevices]);

  const handleApplyComplete = useCallback(
    async (res: PairingApplyResult) => {
      stopCamera();
      setApprovalWait(null);
      setInviteJoinWait(null);
      setApprovalPolling(false);
      setPanel("none");
      if (res.applied_day_cutoff_hour !== null) {
        onDayCutoffAdopted(res.applied_day_cutoff_hour);
      }
      const extras: string[] = [];
      if (res.applied_day_cutoff_hour !== null) {
        extras.push(`1日の区切り ${String(res.applied_day_cutoff_hour).padStart(2, "0")}:00`);
      }
      if (res.applied_cf_monitor) {
        extras.push("Cloudflare 無料枠モニター設定");
      }
      const extraText = extras.length > 0 ? `（${extras.join("・")}も反映）` : "";
      const msg = `「${res.device_name}」の連携が完了しました${extraText}。${res.sync_message}`;
      setFeedback({ tone: "success", text: msg });
      await onPairingCompleted(msg);
      await loadDevices();
    },
    [stopCamera, onDayCutoffAdopted, onPairingCompleted, loadDevices],
  );

  // Poll Mode A join-wait (after pasting code / scanning invite QR on a new Windows PC)
  useEffect(() => {
    if (!inviteJoinWait) return;
    let active = true;
    const runPoll = async () => {
      if (!active) return;
      try {
        const res = await pollApprovalWait(inviteJoinWait.base_url);
        if (!active) return;
        if (res.status === "approved" && res.applied) {
          await handleApplyComplete(res.applied);
        } else if (res.status === "rejected") {
          setInviteJoinWait(null);
          setFeedback({
            tone: "error",
            text: "登録済み端末側で連携リクエストが拒否されました。",
          });
        } else if (res.status === "expired" || res.status === "already_claimed") {
          setInviteJoinWait(null);
          setFeedback({
            tone: "error",
            text: "承認セッションの有効期限が切れたか、すでに使用済みです。新しいコードを発行してください。",
          });
        }
      } catch {
        // transient error
      }
    };
    const timer = window.setInterval(() => void runPoll(), 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [inviteJoinWait, handleApplyComplete]);

  // Poll Mode B reverse-QR approval automatically whenever a valid https:// URL is provided
  const normalizedPollEndpoint = useMemo(() => {
    const trimmed = endpointDraft.trim();
    if (
      !trimmed.startsWith("https://") &&
      !trimmed.startsWith("http://127.0.0.1") &&
      !trimmed.startsWith("http://localhost")
    ) {
      return "";
    }
    try {
      const u = new URL(trimmed);
      return u.origin + u.pathname.replace(/\/+$/, "");
    } catch {
      return "";
    }
  }, [endpointDraft]);

  useEffect(() => {
    if (panel !== "join_reverse_qr" || !approvalWait || !normalizedPollEndpoint) {
      setApprovalPolling(false);
      return;
    }
    let active = true;
    setApprovalPolling(true);
    const runPoll = async () => {
      if (!active) return;
      try {
        const res = await pollApprovalWait(normalizedPollEndpoint);
        if (!active) return;
        if (res.status === "approved" && res.applied) {
          await handleApplyComplete(res.applied);
        } else if (res.status === "rejected") {
          setApprovalPolling(false);
          setFeedback({ tone: "error", text: "登録済み端末側で連携リクエストが拒否されました。" });
        } else if (res.status === "expired") {
          setApprovalPolling(false);
          setFeedback({
            tone: "error",
            text: "承認セッションの有効期限が切れました。QRコードを再生成してください。",
          });
        } else if (res.status === "already_claimed") {
          setApprovalPolling(false);
          setFeedback({
            tone: "error",
            text: "この QR セッションはすでに使用済みです。QRコードを再生成してください。",
          });
        }
      } catch {
        // Keep polling quietly while user finishes typing URL or approving on phone
      }
    };
    void runPoll();
    const timer = window.setInterval(() => void runPoll(), 2500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [panel, approvalWait, normalizedPollEndpoint, handleApplyComplete]);

  const handleIssueInvite = async () => {
    setInviteBusy(true);
    setInviteClaimedBy(null);
    setInviteCopied(false);
    setPendingPeerReq(null);
    setInviteState("waiting_scan");
    setFeedback(null);
    try {
      const res = await createPairingInvite();
      setInvite(res);
      setNowTick(Date.now());
      setPanel("invite");
    } catch (e) {
      setFeedback({ tone: "error", text: String(e) });
    } finally {
      setInviteBusy(false);
    }
  };

  const handleApproveIncomingInvite = async () => {
    if (!invite || !pendingPeerReq) return;
    setInviteDecisionBusy(true);
    setFeedback(null);
    try {
      const msg = await approveInviteSession({
        sessionId: invite.session_id,
        peerRequest: pendingPeerReq,
        includeCutoffHour: includeCutoff,
        includeCfMonitor: includeCfMonitor && hasCfConfig,
      });
      setInviteState("approved");
      setFeedback({ tone: "info", text: msg });
    } catch (e) {
      setFeedback({ tone: "error", text: String(e) });
    } finally {
      setInviteDecisionBusy(false);
    }
  };

  const handleRejectIncomingInvite = async () => {
    if (!invite) return;
    setInviteDecisionBusy(true);
    setFeedback(null);
    try {
      await rejectInviteSession(invite.session_id);
      setInviteState("rejected");
      setPendingPeerReq(null);
      setFeedback({
        tone: "info",
        text: "連携リクエストを拒否しました（トークンおよび E2EE キーは発行・送信されていません）。",
      });
    } catch (e) {
      setFeedback({ tone: "error", text: String(e) });
    } finally {
      setInviteDecisionBusy(false);
    }
  };

  const handleStartReverseQr = async () => {
    setApprovalStartBusy(true);
    setInviteJoinWait(null);
    setFeedback(null);
    try {
      const view = await startApprovalWait(deviceName.trim() || null);
      setApprovalWait(view);
      setPanel("join_reverse_qr");
    } catch (e) {
      setFeedback({ tone: "error", text: String(e) });
    } finally {
      setApprovalStartBusy(false);
    }
  };

  useEffect(() => {
    if (panel === "join_reverse_qr" && !approvalWait && !approvalStartBusy) {
      void startApprovalWait(deviceName.trim() || null)
        .then(setApprovalWait)
        .catch(() => {});
    }
  }, [panel, approvalWait, approvalStartBusy, deviceName]);

  const handleSubmitInviteUri = useCallback(
    async (rawUri: string) => {
      const trimmed = rawUri.trim();
      if (!trimmed) {
        setFeedback({ tone: "error", text: "ペアリングコードを入力または貼り付けてください。" });
        return;
      }
      setJoinBusy(true);
      setFeedback(null);
      try {
        const waitView = await submitInviteJoin(trimmed, deviceName.trim() || null);
        setCodeInput("");
        setApprovalWait(null);
        setInviteJoinWait(waitView);
        setFeedback({
          tone: "info",
          text: `登録済み端末側で「${waitView.device_name}」と確認番号（${waitView.confirmation_code}）を承認すると自動で同期が始まります。`,
        });
      } catch (e) {
        setFeedback({ tone: "error", text: String(e) });
      } finally {
        setJoinBusy(false);
      }
    },
    [deviceName],
  );

  const handleInspectApprovalUri = useCallback(async (rawUri: string) => {
    const trimmed = rawUri.trim();
    if (!trimmed) {
      setParsedApproval(null);
      return;
    }
    try {
      const parsed = await parsePairingUri(trimmed);
      if (parsed.kind === "approval") {
        setParsedApproval(parsed);
        setFeedback(null);
      } else {
        setParsedApproval(null);
        setFeedback({
          tone: "error",
          text: "これは招待コード（pastracker://pair）です。新端末側の「ペアリングコードを貼り付け」で入力してください。",
        });
      }
    } catch (e) {
      setParsedApproval(null);
      setFeedback({ tone: "error", text: String(e) });
    }
  }, []);

  const handleConfirmApprove = async () => {
    if (!parsedApproval) return;
    setApproveBusy(true);
    setFeedback(null);
    try {
      const msg = await approvePairingRequest(
        approveUriInput.trim(),
        includeCutoff,
        includeCfMonitor && hasCfConfig,
      );
      setApproveUriInput("");
      setParsedApproval(null);
      setPanel("none");
      setFeedback({ tone: "success", text: msg });
      await loadDevices();
    } catch (e) {
      setFeedback({ tone: "error", text: String(e) });
    } finally {
      setApproveBusy(false);
    }
  };

  const handleDetectedQrText = useCallback(
    async (text: string) => {
      if (panel === "approve_peer") {
        stopCamera();
        setApproveUriInput(text);
        await handleInspectApprovalUri(text);
        return;
      }
      stopCamera();
      setCodeInput(text);
      await handleSubmitInviteUri(text);
    },
    [panel, stopCamera, handleInspectApprovalUri, handleSubmitInviteUri],
  );

  const handleStartCamera = async () => {
    setFeedback(null);
    setCameraStatus("カメラを起動しています...");
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error(
          "この環境では Web カメラを利用できません。QR画像読取またはコード貼付をお使いください。",
        );
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment", width: { ideal: 960 }, height: { ideal: 720 } },
        audio: false,
      });
      streamRef.current = stream;
      setCameraActive(true);
      setCameraStatus("スマホ画面の QR コードをカメラにかざしてください...");
    } catch (e) {
      stopCamera();
      setCameraStatus(null);
      setFeedback({
        tone: "error",
        text: `カメラを起動できませんでした（${String(e)}）。カメラのない PC は「PC に QR を表示」または「ペアリングコードを貼り付け」をご利用ください。`,
      });
    }
  };

  useEffect(() => {
    if (!cameraActive || !streamRef.current) return;
    const video = videoRef.current;
    if (!video) return;
    video.srcObject = streamRef.current;
    void video.play().catch(() => {});

    let busy = false;
    let active = true;
    const timer = window.setInterval(async () => {
      if (!active || busy || !video || video.readyState < 2) return;
      busy = true;
      try {
        const decoded = await decodeQrFromCanvasSource(video, video.videoWidth, video.videoHeight);
        if (decoded && active) {
          setCameraStatus("QR コードを認識しました！");
          await handleDetectedQrText(decoded);
        }
      } catch {
        // continue scanning
      } finally {
        busy = false;
      }
    }, 350);

    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [cameraActive, handleDetectedQrText]);

  const handleDecodeImageBlob = async (blob: Blob) => {
    setFeedback(null);
    try {
      const decoded = await decodeQrFromBlob(blob);
      if (!decoded) {
        setFeedback({
          tone: "error",
          text: "画像から QR コードを検出できませんでした。QR コード全体が鮮明に写った画像をお試しください。",
        });
        return;
      }
      await handleDetectedQrText(decoded);
    } catch (e) {
      setFeedback({ tone: "error", text: String(e) });
    }
  };

  const handleImagePaste = (e: ReactClipboardEvent<HTMLElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      if (it.type.startsWith("image/")) {
        const blob = it.getAsFile();
        if (blob) {
          e.preventDefault();
          void handleDecodeImageBlob(blob);
          return;
        }
      }
    }
  };

  const handleImageDrop = (e: ReactDragEvent<HTMLElement>) => {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (file && file.type.startsWith("image/")) {
      void handleDecodeImageBlob(file);
    }
  };

  const handlePasteCodeFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        setFeedback({ tone: "error", text: "クリップボードにテキストがありません。" });
        return;
      }
      setCodeInput(text.trim());
      setFeedback(null);
    } catch {
      setFeedback({
        tone: "info",
        text: "下の入力欄をクリックして Ctrl + V で貼り付けてください。",
      });
    }
  };

  const handleRevokeDevice = async (dev: RemoteDeviceInfo) => {
    setRevokingId(dev.device_id);
    setFeedback(null);
    try {
      const res = await revokeRemoteDevice(dev.device_id);
      setConfirmRevokeId(null);
      setFeedback({
        tone: "success",
        text: `「${dev.name}」の連携を解除しました（トークン ${res.revoked_token_count}件を失効・過去履歴は保持）。`,
      });
      await loadDevices();
    } catch (e) {
      setFeedback({ tone: "error", text: String(e) });
    } finally {
      setRevokingId(null);
    }
  };

  const inviteExpired = invite !== null && (inviteState === "expired" || nowTick >= invite.expires_at);

  return (
    <>
      {/* ==================== かんたん端末追加・ペアリング ==================== */}
      <div className="settings-card pairing-hero-card">
        <div className="settings-card-head" style={{ marginBottom: 8 }}>
          <div>
            <h3 className="settings-card-title" style={{ margin: 0 }}>
              {isConfigured ? "かんたん端末追加・ペアリング" : "既存の端末と連携してかんたん設定"}
            </h3>
            <p className="settings-description" style={{ margin: "4px 0 0" }}>
              {isConfigured
                ? "QR コードまたは 1 行ペアリングコードで Android スマホや別 PC を追加できます。読み取り後、この画面で 6 桁確認番号を照合して承認するまでトークンや E2EE キーは一切送信されません。"
                : "登録済みの Android スマホや別 PC から、トークンや E2EE マスターキーを手入力せずに一括セットアップできます。"}
            </p>
          </div>
          {isConfigured && panel !== "none" && (
            <button
              type="button"
              className="pill-btn"
              onClick={() => {
                stopCamera();
                setPanel("none");
              }}
            >
              閉じる
            </button>
          )}
        </div>

        {/* モード切替アクション */}
        {isConfigured ? (
          <div className="pairing-mode-bar">
            <button
              type="button"
              className={`pill-btn ${panel === "invite" ? "primary" : ""}`}
              disabled={inviteBusy}
              onClick={() => {
                stopCamera();
                if (
                  panel === "invite" &&
                  invite &&
                  !inviteExpired &&
                  inviteState !== "claimed" &&
                  inviteState !== "rejected"
                ) {
                  return;
                }
                void handleIssueInvite();
              }}
            >
              {inviteBusy ? "発行中..." : "＋ 新しい端末を追加（QR / コード発行）"}
            </button>
            <button
              type="button"
              className={`pill-btn ${panel === "approve_peer" ? "primary" : ""}`}
              onClick={() => {
                stopCamera();
                setPanel("approve_peer");
                setFeedback(null);
              }}
            >
              新端末の QR を承認
            </button>
            <button
              type="button"
              className={`pill-btn ${panel === "join_code" ? "primary" : ""}`}
              onClick={() => {
                stopCamera();
                setInviteJoinWait(null);
                setPanel("join_code");
                setFeedback(null);
              }}
            >
              別クラウドへ再連携
            </button>
          </div>
        ) : (
          <div className="segmented pairing-join-tabs" role="tablist" aria-label="連携方式">
            <button
              type="button"
              role="tab"
              aria-selected={panel === "join_reverse_qr"}
              className={`seg-btn ${panel === "join_reverse_qr" ? "active" : ""}`}
              onClick={() => {
                stopCamera();
                setInviteJoinWait(null);
                setPanel("join_reverse_qr");
                setFeedback(null);
              }}
            >
              PC に QR を表示（カメラなし PC 向け）
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={panel === "join_code"}
              className={`seg-btn ${panel === "join_code" ? "active" : ""}`}
              onClick={() => {
                stopCamera();
                setPanel("join_code");
                setFeedback(null);
              }}
            >
              ペアリングコードを貼り付け
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={panel === "join_scan"}
              className={`seg-btn ${panel === "join_scan" ? "active" : ""}`}
              onClick={() => {
                stopCamera();
                setPanel("join_scan");
                setFeedback(null);
              }}
            >
              QR 画像 / Webカメラ読取
            </button>
          </div>
        )}

        {/* ---------- 方式A 発行（二段階承認：登録済み Windows -> Android / 別 PC） ---------- */}
        {panel === "invite" && invite && (
          <div className="pairing-stage">
            {inviteState === "awaiting_approval" && pendingPeerReq ? (
              <div className="pairing-confirm-box">
                <div className="pairing-confirm-head">
                  <div>
                    <div className="kicker" style={{ marginBottom: 2 }}>
                      新しい端末から連携リクエストが届きました
                    </div>
                    <strong style={{ fontSize: 14 }}>{pendingPeerReq.device_name}</strong>
                    <span className="badge-tag mono" style={{ marginLeft: 8 }}>
                      {pendingPeerReq.os === "android" ? "Android" : "Windows"}
                    </span>
                  </div>
                  <div className="pairing-sas-inline">
                    <span className="kicker">確認番号</span>
                    <strong className="mono tabular pairing-sas-code">
                      {pendingPeerReq.confirmation_code}
                    </strong>
                  </div>
                </div>
                <p className="settings-description" style={{ margin: "8px 0 10px" }}>
                  追加したい端末の画面に表示されている 6 桁確認番号（
                  <code className="mono">{pendingPeerReq.confirmation_code}</code>
                  ）と一致していることを確認して承認してください。心当たりがない場合は「拒否」を押してください。
                </p>

                <div className="pairing-options-row">
                  <label className="pairing-checkbox">
                    <input
                      type="checkbox"
                      checked={includeCutoff}
                      onChange={(e) => setIncludeCutoff(e.currentTarget.checked)}
                    />
                    <span>
                      1日の区切り時刻（{String(dayCutoffHour).padStart(2, "0")}:00）も引き継ぐ
                    </span>
                  </label>
                  {hasCfConfig && (
                    <label className="pairing-checkbox">
                      <input
                        type="checkbox"
                        checked={includeCfMonitor}
                        onChange={(e) => setIncludeCfMonitor(e.currentTarget.checked)}
                      />
                      <span>Cloudflare 無料枠モニター設定も引き継ぐ</span>
                    </label>
                  )}
                </div>

                <div className="pairing-action-row">
                  <button
                    type="button"
                    className="pill-btn primary"
                    disabled={inviteDecisionBusy}
                    onClick={() => void handleApproveIncomingInvite()}
                  >
                    {inviteDecisionBusy ? "承認・暗号化送信中..." : "承認して同期を開始"}
                  </button>
                  <button
                    type="button"
                    className="pill-btn danger"
                    disabled={inviteDecisionBusy}
                    onClick={() => void handleRejectIncomingInvite()}
                  >
                    拒否
                  </button>
                </div>
              </div>
            ) : (
              <div className="pairing-qr-split">
                <div className="pairing-qr-frame">
                  <img
                    src={qrSvgDataUrl(invite.qr_svg)}
                    alt="新端末追加用 QR コード"
                    className="pairing-qr-img"
                  />
                  <div className="pairing-qr-caption mono tabular">
                    {inviteState === "claimed" && inviteClaimedBy
                      ? `✅ ${inviteClaimedBy} が連携完了`
                      : inviteState === "approved"
                        ? "承認済み · 相手端末の受信待ち..."
                        : inviteState === "rejected"
                          ? "リクエストを拒否しました"
                          : inviteExpired
                            ? "有効期限切れ（再発行してください）"
                            : `有効期限 残り ${formatCountdown(invite.expires_at, nowTick)} · 承認必須`}
                  </div>
                </div>

                <div className="pairing-qr-instructions">
                  <div className="pairing-step-title">手順（二段階承認・ゼロ知識 E2EE）</div>
                  <ol className="pairing-step-list">
                    <li>
                      <strong>Android スマホを追加する場合</strong>：Android 版の「設定 → クラウド同期 → QRコードをスキャンして連携」でこの QR コードを読み取ります。
                    </li>
                    <li>
                      <strong>別の Windows PC を追加する場合</strong>：下のボタンで 1 行ペアリングコードをコピーし、新 PC の「ペアリングコードを貼り付け」に入力します。
                    </li>
                    <li>
                      相手端末が読み取ると、<strong>この画面に端末名と 6 桁の確認番号が表示される</strong>ので、一致を確認して「承認」を押すと同期が開始されます。
                    </li>
                  </ol>

                  <div className="pairing-action-row">
                    <button
                      type="button"
                      className="pill-btn primary"
                      disabled={inviteExpired || inviteState !== "waiting_scan"}
                      onClick={async () => {
                        const ok = await copyTextToClipboard(invite.pairing_uri);
                        if (ok) {
                          setInviteCopied(true);
                          window.setTimeout(() => setInviteCopied(false), 2500);
                        }
                      }}
                    >
                      {inviteCopied ? "ペアリングコードをコピー済" : "1行ペアリングコードをコピー"}
                    </button>
                    <button
                      type="button"
                      className="pill-btn"
                      disabled={inviteBusy}
                      onClick={() => void handleIssueInvite()}
                    >
                      新しい QR を再発行
                    </button>
                  </div>
                  <p className="pairing-security-note">
                    この QR コード自体にはトークンも E2EE キーも含まれません。承認後に初めて端末間 X25519 暗号化で鍵を送信するため、盗撮・誤送信されても安全です。
                  </p>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ---------- 方式B 待機（カメラなし Windows PC -> 登録済みスマホが PC 画面をスキャン） ---------- */}
        {panel === "join_reverse_qr" && (
          <div className="pairing-stage">
            <div className="pairing-form-grid">
              <div>
                <div className="kicker" style={{ marginBottom: 4 }}>
                  この PC の表示名
                </div>
                <input
                  className="search-input"
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.currentTarget.value)}
                  placeholder="例: DESKTOP-MAIN"
                />
              </div>
              <div>
                <div className="kicker" style={{ marginBottom: 4 }}>
                  Cloudflare Workers API URL（この1項目のみ入力）
                </div>
                <input
                  className="search-input mono"
                  value={endpointDraft}
                  onChange={(e) => onEndpointDraftChange(e.currentTarget.value)}
                  placeholder="https://pastracker-api.your-domain.workers.dev"
                />
              </div>
            </div>

            {approvalWait && (
              <div className="pairing-qr-split" style={{ marginTop: 12 }}>
                <div className="pairing-qr-frame">
                  <img
                    src={qrSvgDataUrl(approvalWait.qr_svg)}
                    alt="スマホ承認用 QR コード"
                    className="pairing-qr-img"
                  />
                  <div className="pairing-sas-box">
                    <span className="kicker">確認番号</span>
                    <strong className="mono tabular pairing-sas-code">
                      {approvalWait.confirmation_code}
                    </strong>
                  </div>
                </div>

                <div className="pairing-qr-instructions">
                  <div className="pairing-step-title">カメラなし PC での追加手順（登録済みスマホから承認）</div>
                  <ol className="pairing-step-list">
                    <li>
                      上の欄に <strong>Cloudflare Workers API URL</strong> を入力します（トークンや E2EE キーの入力は不要です）。
                    </li>
                    <li>
                      登録済みの <strong>Android スマホ</strong> で「設定 → クラウド同期 → PC画面のQRをスキャン承認」を開き、左の QR コードを読み取ります。
                    </li>
                    <li>
                      スマホ画面に表示される確認番号（<code className="mono">{approvalWait.confirmation_code}</code>）が一致することを確認して「承認して追加」をタップすると、この PC へ自動反映されます。
                    </li>
                  </ol>
                  <div className="pairing-poll-pill">
                    <span
                      className={`pairing-poll-dot ${approvalPolling ? "active" : ""}`}
                      aria-hidden="true"
                    />
                    <span>
                      {approvalPolling
                        ? "スマホでの承認を自動待機しています..."
                        : "Workers API URL を入力すると自動で承認待機を開始します"}
                    </span>
                  </div>
                  <div className="pairing-action-row" style={{ marginTop: 8 }}>
                    <button
                      type="button"
                      className="pill-btn"
                      disabled={approvalStartBusy}
                      onClick={() => void handleStartReverseQr()}
                    >
                      端末名を反映して QR を再生成
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ---------- 方式A 参加（1行ペアリングコード貼付 / QR読取後の承認待ち共通表示） ---------- */}
        {(panel === "join_code" || panel === "join_scan") && inviteJoinWait && (
          <div className="pairing-stage">
            <div className="pairing-confirm-box">
              <div className="pairing-confirm-head">
                <div>
                  <div className="kicker" style={{ marginBottom: 2 }}>
                    登録済み端末側の承認を待っています
                  </div>
                  <strong>{inviteJoinWait.device_name}</strong>
                </div>
                <div className="pairing-sas-inline">
                  <span className="kicker">確認番号</span>
                  <strong className="mono tabular pairing-sas-code">
                    {inviteJoinWait.confirmation_code}
                  </strong>
                </div>
              </div>
              <p className="settings-description" style={{ margin: "8px 0 10px" }}>
                QR コードまたはペアリングコードを発行した登録済み端末の画面に同じ確認番号（
                <code className="mono">{inviteJoinWait.confirmation_code}</code>
                ）が表示されます。「承認」を押すと自動的にこの PC の設定と初回同期が完了します。
              </p>
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <div className="pairing-poll-pill">
                  <span className="pairing-poll-dot active" aria-hidden="true" />
                  <span>承認を自動待機しています...</span>
                </div>
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => {
                    setInviteJoinWait(null);
                    void cancelApprovalWait().catch(() => {});
                  }}
                >
                  キャンセル
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ---------- 方式A 参加（1行ペアリングコードを貼り付け：文字入力0文字） ---------- */}
        {panel === "join_code" && !inviteJoinWait && (
          <div className="pairing-stage">
            <div className="settings-form-stack">
              <div>
                <div className="kicker" style={{ marginBottom: 4 }}>
                  この PC の表示名
                </div>
                <input
                  className="search-input"
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.currentTarget.value)}
                  placeholder="例: DESKTOP-MAIN"
                />
              </div>
              <div>
                <div className="settings-field-head">
                  <span className="kicker">ペアリングコード（pastracker://pair?...）</span>
                  <button
                    type="button"
                    className="settings-inline-link"
                    onClick={() => void handlePasteCodeFromClipboard()}
                  >
                    クリップボードから貼り付け
                  </button>
                </div>
                <input
                  className="search-input mono"
                  type="password"
                  value={codeInput}
                  onChange={(e) => setCodeInput(e.currentTarget.value)}
                  placeholder="既存端末でコピーした pastracker://pair?... を貼り付け"
                />
              </div>
              <div className="pairing-action-row">
                <button
                  type="button"
                  className="pill-btn primary"
                  disabled={joinBusy || !codeInput.trim()}
                  onClick={() => void handleSubmitInviteUri(codeInput)}
                >
                  {joinBusy ? "承認リクエスト送信中..." : "連携リクエストを送信"}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ---------- 方式A 参加（QR画像 / Webカメラ読み取り：文字入力0文字） ---------- */}
        {panel === "join_scan" && !inviteJoinWait && (
          <div
            className="pairing-stage"
            onPaste={handleImagePaste}
            onDragOver={(e) => e.preventDefault()}
            onDrop={handleImageDrop}
          >
            <div className="settings-form-stack">
              <div>
                <div className="kicker" style={{ marginBottom: 4 }}>
                  この PC の表示名
                </div>
                <input
                  className="search-input"
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.currentTarget.value)}
                  placeholder="例: Laptop-Work"
                />
              </div>

              <div className="pairing-dropzone" tabIndex={0}>
                <p className="pairing-dropzone-title">
                  Web カメラでスマホの QR コードを読み取るか、QR スクリーンショット画像をドロップ / Ctrl + V で貼り付け
                </p>
                <div className="pairing-action-row" style={{ justifyContent: "center" }}>
                  {!cameraActive ? (
                    <button
                      type="button"
                      className="pill-btn primary"
                      disabled={joinBusy}
                      onClick={() => void handleStartCamera()}
                    >
                      Web カメラで QR をスキャン
                    </button>
                  ) : (
                    <button type="button" className="pill-btn" onClick={stopCamera}>
                      カメラを停止
                    </button>
                  )}
                  <label className="pill-btn" style={{ cursor: "pointer" }}>
                    QR 画像ファイルを選択
                    <input
                      type="file"
                      accept="image/*"
                      style={{ display: "none" }}
                      onChange={(e) => {
                        const file = e.currentTarget.files?.[0];
                        if (file) void handleDecodeImageBlob(file);
                        e.currentTarget.value = "";
                      }}
                    />
                  </label>
                </div>

                {cameraActive && (
                  <div className="pairing-camera-wrap">
                    <video
                      ref={videoRef}
                      className="pairing-camera-video"
                      playsInline
                      muted
                    />
                    {cameraStatus && (
                      <div className="pairing-camera-status">{cameraStatus}</div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ---------- 方式B 承認（登録済み Windows が別端末の QR を承認） ---------- */}
        {panel === "approve_peer" && (
          <div
            className="pairing-stage"
            onPaste={handleImagePaste}
            onDragOver={(e) => e.preventDefault()}
            onDrop={handleImageDrop}
          >
            <div className="settings-form-stack">
              <div className="pairing-options-row">
                <label className="pairing-checkbox">
                  <input
                    type="checkbox"
                    checked={includeCutoff}
                    onChange={(e) => setIncludeCutoff(e.currentTarget.checked)}
                  />
                  <span>1日の区切り時刻も引き継ぐ</span>
                </label>
                {hasCfConfig && (
                  <label className="pairing-checkbox">
                    <input
                      type="checkbox"
                      checked={includeCfMonitor}
                      onChange={(e) => setIncludeCfMonitor(e.currentTarget.checked)}
                    />
                    <span>Cloudflare 無料枠モニター設定も引き継ぐ</span>
                  </label>
                )}
              </div>

              <div className="pairing-action-row">
                {!cameraActive ? (
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() => void handleStartCamera()}
                  >
                    Web カメラで相手 QR を読み取る
                  </button>
                ) : (
                  <button type="button" className="pill-btn" onClick={stopCamera}>
                    カメラを停止
                  </button>
                )}
                <label className="pill-btn" style={{ cursor: "pointer" }}>
                  相手 QR 画像を選択
                  <input
                    type="file"
                    accept="image/*"
                    style={{ display: "none" }}
                    onChange={(e) => {
                      const file = e.currentTarget.files?.[0];
                      if (file) void handleDecodeImageBlob(file);
                      e.currentTarget.value = "";
                    }}
                  />
                </label>
              </div>

              {cameraActive && (
                <div className="pairing-camera-wrap">
                  <video ref={videoRef} className="pairing-camera-video" playsInline muted />
                  {cameraStatus && <div className="pairing-camera-status">{cameraStatus}</div>}
                </div>
              )}

              <div>
                <div className="kicker" style={{ marginBottom: 4 }}>
                  承認コード（pastracker://approve?...）
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    className="search-input mono"
                    value={approveUriInput}
                    onChange={(e) => {
                      setApproveUriInput(e.currentTarget.value);
                      setParsedApproval(null);
                    }}
                    placeholder="pastracker://approve?... または QR 画像を Ctrl + V"
                  />
                  <button
                    type="button"
                    className="pill-btn"
                    disabled={!approveUriInput.trim()}
                    onClick={() => void handleInspectApprovalUri(approveUriInput)}
                  >
                    確認
                  </button>
                </div>
              </div>

              {parsedApproval && (
                <div className="pairing-confirm-box">
                  <div className="pairing-confirm-head">
                    <div>
                      <strong>{parsedApproval.device_name}</strong>
                      <span className="badge-tag mono" style={{ marginLeft: 8 }}>
                        {parsedApproval.os === "android" ? "Android" : "Windows"}
                      </span>
                    </div>
                    <div className="pairing-sas-inline">
                      <span className="kicker">確認番号</span>
                      <strong className="mono tabular">{parsedApproval.confirmation_code}</strong>
                    </div>
                  </div>
                  <p className="settings-description" style={{ margin: "6px 0 10px" }}>
                    新端末画面に表示されている確認番号と一致していることを確認して承認してください。
                  </p>
                  <button
                    type="button"
                    className="pill-btn primary"
                    disabled={approveBusy}
                    onClick={() => void handleConfirmApprove()}
                  >
                    {approveBusy ? "承認・トークン発行中..." : "承認してこの端末を追加"}
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {feedback && (
          <div
            role="status"
            className={`settings-feedback pairing-feedback-${feedback.tone}`}
            style={{ marginTop: 10 }}
          >
            {feedback.text}
          </div>
        )}
      </div>

      {/* ==================== 登録済み端末一覧・連携解除 ==================== */}
      {isConfigured && (
        <div className="settings-card">
          <div className="settings-card-head" style={{ marginBottom: 10 }}>
            <div>
              <h3 className="settings-card-title" style={{ margin: 0 }}>
                登録済み端末一覧・連携解除
              </h3>
              <p className="settings-description" style={{ margin: "4px 0 0" }}>
                ペアリング済み端末ごとの個別トークン状態を確認し、紛失・買い替え時は対象端末のトークンのみを即座に失効できます（過去の履歴データは保持されます）。
              </p>
            </div>
            <button
              type="button"
              className="pill-btn"
              disabled={devicesLoading}
              onClick={() => void loadDevices()}
            >
              {devicesLoading ? "更新中..." : "一覧を更新"}
            </button>
          </div>

          {devicesError && (
            <div className="settings-warn-note" role="alert">
              {devicesError}
            </div>
          )}

          {devicesResp && devicesResp.devices.length === 0 && (
            <div className="settings-description" style={{ marginBottom: 0 }}>
              登録済みの端末はまだありません。
            </div>
          )}

          {devicesResp && devicesResp.devices.length > 0 && (
            <div className="pairing-device-list">
              {devicesResp.devices.map((dev) => {
                const isThisPc =
                  dev.is_current_auth_device ||
                  dev.sources.some((s) => s.source_id === status?.source_id);
                const lastCovered = dev.sources.reduce<number | null>((max, s) => {
                  if (s.last_covered_at === null) return max;
                  return max === null || s.last_covered_at > max ? s.last_covered_at : max;
                }, null);
                const browserCount = dev.sources.filter(
                  (s) => s.source_type === "browser_ext" && s.archived_at === null,
                ).length;

                return (
                  <div
                    key={dev.device_id}
                    className={`pairing-device-row ${dev.archived ? "is-archived" : ""}`}
                  >
                    <div className="pairing-device-info">
                      <div className="pairing-device-title-line">
                        <span className="pairing-device-name">{dev.name}</span>
                        <span className="badge-tag mono">
                          {dev.os === "android" ? "Android" : "Windows"}
                        </span>
                        {isThisPc && (
                          <span className="status-pill" style={{ color: "var(--status-live)" }}>
                            この PC
                          </span>
                        )}
                        {dev.archived && (
                          <span className="badge-tag" style={{ opacity: 0.75 }}>
                            連携解除済
                          </span>
                        )}
                      </div>
                      <div className="pairing-device-meta mono tabular">
                        <span>
                          最終同期: {formatTimestampJa(lastCovered ?? dev.last_seen_at)}
                        </span>
                        <span>
                          · 有効トークン: 書込 {dev.active_ingest_tokens} / 同期{" "}
                          {dev.active_app_sync_tokens}
                        </span>
                        {browserCount > 0 && <span>· ブラウザ連携 {browserCount}件</span>}
                      </div>
                    </div>

                    <div className="pairing-device-actions">
                      {!dev.archived && (
                        <>
                          {confirmRevokeId !== dev.device_id ? (
                            <button
                              type="button"
                              className="pill-btn"
                              disabled={!dev.can_revoke || isThisPc || revokingId === dev.device_id}
                              title={
                                isThisPc || dev.revoke_blocked_reason === "CURRENT_DEVICE"
                                  ? "操作中の端末自身は解除できません"
                                  : dev.revoke_blocked_reason === "LAST_APP_SYNC_TOKEN"
                                    ? "有効な同期トークンが 0 件になるため解除できません"
                                    : "この端末の書込・同期トークンを即座に失効します"
                              }
                              onClick={() => setConfirmRevokeId(dev.device_id)}
                            >
                              連携解除
                            </button>
                          ) : (
                            <div style={{ display: "flex", gap: 6 }}>
                              <button
                                type="button"
                                className="pill-btn danger"
                                disabled={revokingId === dev.device_id}
                                onClick={() => void handleRevokeDevice(dev)}
                              >
                                {revokingId === dev.device_id ? "処理中..." : "失効を確定"}
                              </button>
                              <button
                                type="button"
                                className="pill-btn"
                                onClick={() => setConfirmRevokeId(null)}
                              >
                                キャンセル
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </>
  );
}
