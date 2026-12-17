import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { DEFAULT_DAY_CUTOFF_HOUR } from "./dates";
import type {
  ApprovalPollResult,
  ApprovalWaitView,
  AppsSitesViewModel,
  CategoryDef,
  CategoryRole,
  CloudArchiveRunResult,
  CloudArchiveStatus,
  CloudflareMonitorConfig,
  CloudflareUsageReport,
  DetailPeriod,
  DeviceScope,
  EntityDetailViewModel,
  ExportPayloadResponse,
  HistorySearchKind,
  InviteJoinWaitView,
  LocalSystemStatus,
  NativeMessagingStatus,
  PairingInviteView,
  PairingSessionStatus,
  ParsedPairingUri,
  PauseState,
  PendingInvitePeerRequest,
  RemoteDevicesResponse,
  RevokeDeviceResponse,
  SanitizedWebResult,
  StartupStatus,
  TimelineDayViewModel,
  UnifiedHistorySearchResponse,
  WeekTimelineViewModel,
} from "./types";

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    __PASTRACKER_BOOT__?: TimelineDayViewModel;
    __PASTRACKER_BOOT_CUTOFF__?: number;
    __PASTRACKER_NAMES_PENDING__?: boolean;
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__);
}

// Subscribe after the local snapshot has rendered, before asking the resident
// to sync. Closing/reopening the dashboard never owns or cancels the transfer.
export function watchDashboardSync(onFinished: () => void) {
  if (!isTauriRuntime()) return;
  let disposed = false;
  const subscription = listen("cloud-sync-finished", () => {
    if (!disposed) onFinished();
  }).catch(() => undefined);
  void subscription.then(() => {
    if (!disposed) void invoke("cmd_dashboard_shown").catch(() => {});
  });
  return () => {
    disposed = true;
    void subscription.then((stop) => stop?.());
  };
}

export function readBootTimelineSnapshot(): TimelineDayViewModel | null {
  return typeof window !== "undefined" && window.__PASTRACKER_BOOT__
    ? window.__PASTRACKER_BOOT__
    : null;
}

export function pendingBootNames(): Promise<void> | null {
  return isTauriRuntime() && window.__PASTRACKER_NAMES_PENDING__
    ? invoke<void>("cmd_wait_for_app_names")
    : null;
}

export function readBootCutoffHour(): number {
  if (typeof window === "undefined") return DEFAULT_DAY_CUTOFF_HOUR;
  if (typeof window.__PASTRACKER_BOOT_CUTOFF__ === "number") {
    return window.__PASTRACKER_BOOT_CUTOFF__;
  }
  if (typeof window.__PASTRACKER_BOOT__?.day_cutoff_hour === "number") {
    return window.__PASTRACKER_BOOT__.day_cutoff_hour;
  }
  return DEFAULT_DAY_CUTOFF_HOUR;
}

export async function getTimelineDayView(
  logicalDate: string | null,
  dayCutoffHour: number,
  scope: DeviceScope,
): Promise<TimelineDayViewModel> {
  return invoke<TimelineDayViewModel>("cmd_get_timeline_day_view", {
    logicalDate,
    dayCutoffHour,
    scope,
  });
}

export async function getWeekTimelineView(
  anchorDate: string | null,
  dayCutoffHour: number,
  scope: DeviceScope,
): Promise<WeekTimelineViewModel> {
  return invoke<WeekTimelineViewModel>("cmd_get_week_timeline_view", {
    anchorDate,
    dayCutoffHour,
    scope,
  });
}

export async function listCategories(): Promise<CategoryDef[]> {
  return invoke<CategoryDef[]>("cmd_list_categories");
}

export async function upsertCategory(params: {
  id?: string | null;
  name: string;
  subtitle: string;
  colorHex: string;
  role?: CategoryRole | null;
  sortOrder?: number | null;
}): Promise<CategoryDef[]> {
  return invoke<CategoryDef[]>("cmd_upsert_category", {
    id: params.id ?? null,
    name: params.name,
    subtitle: params.subtitle,
    colorHex: params.colorHex,
    role: params.role ?? null,
    sortOrder: params.sortOrder ?? null,
  });
}

export async function deleteCategory(categoryId: string): Promise<CategoryDef[]> {
  return invoke<CategoryDef[]>("cmd_delete_category", { categoryId });
}

export async function reorderCategories(orderedIds: string[]): Promise<CategoryDef[]> {
  return invoke<CategoryDef[]>("cmd_reorder_categories", { orderedIds });
}

export async function getAppsSitesView(
  anchorDate: string | null,
  period: "today" | "week" | "all",
  dayCutoffHour: number,
  scope: DeviceScope,
): Promise<AppsSitesViewModel> {
  return invoke<AppsSitesViewModel>("cmd_get_apps_sites_view", {
    anchorDate,
    period,
    dayCutoffHour,
    scope,
  });
}

export async function getEntityDetail(
  entityKey: string,
  anchorDate: string | null,
  dayCutoffHour: number,
  scope: DeviceScope,
  period: DetailPeriod = "all",
): Promise<EntityDetailViewModel | null> {
  return invoke<EntityDetailViewModel | null>("cmd_get_entity_detail", {
    entityKey,
    anchorDate,
    period,
    dayCutoffHour,
    scope,
  });
}

export async function searchUnifiedHistory(params: {
  query: string;
  kind?: HistorySearchKind;
  domain?: string | null;
  days?: number | null;
  originKind: number | null;
  dayCutoffHour: number;
  useCloud: boolean;
}): Promise<UnifiedHistorySearchResponse> {
  return invoke<UnifiedHistorySearchResponse>("cmd_search_unified_history", {
    query: params.query,
    kind: params.kind ?? "all",
    domain: params.domain ?? null,
    days: params.days ?? null,
    originKind: params.originKind,
    dayCutoffHour: params.dayCutoffHour,
    useCloud: params.useCloud,
  });
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!url.startsWith("https://") && !url.startsWith("http://")) return;
  if (isTauriRuntime()) {
    await invoke("cmd_open_external_url", { url });
  } else if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export async function setAppName(key: string, name: string | null): Promise<void> {
  await invoke("cmd_set_app_name", { key, name });
}

export async function updateEntityMeta(params: {
  entityType: string;
  key: string;
  displayName?: string | null;
  category: number;
  categoryId?: string | null;
  brandColor?: string | null;
}): Promise<void> {
  await invoke("cmd_update_entity_meta", {
    ...params,
    categoryId: params.categoryId ?? null,
  });
}

export async function setPause(durationMinutes: number | null): Promise<PauseState> {
  return invoke<PauseState>("cmd_set_pause", { durationMinutes });
}

export async function resumeCollection(): Promise<PauseState> {
  return invoke<PauseState>("cmd_resume_collection");
}

export async function dryRunSanitizeWeb(
  url: string,
  title: string | null,
): Promise<SanitizedWebResult> {
  return invoke<SanitizedWebResult>("cmd_dry_run_sanitize_web", { url, title });
}

export async function getSystemStatus(): Promise<LocalSystemStatus> {
  return invoke<LocalSystemStatus>("cmd_get_system_status");
}

export async function saveSettings(
  dayCutoffHour: number,
  ingestEndpoint: string,
  token: string | null,
  appSyncToken?: string | null,
  e2eeMasterKey?: string | null,
): Promise<void> {
  await invoke("cmd_save_settings", {
    dayCutoffHour,
    ingestEndpoint,
    token,
    appSyncToken: appSyncToken ?? null,
    e2eeMasterKey: e2eeMasterKey ?? null,
  });
}

export async function getE2eeMasterKey(): Promise<string> {
  return invoke<string>("cmd_get_e2ee_master_key");
}

export async function generateE2eeMasterKey(): Promise<{ master_key: string; key_id: string }> {
  return invoke<{ master_key: string; key_id: string }>("cmd_generate_e2ee_master_key");
}

export async function setDayCutoffHour(dayCutoffHour: number): Promise<number> {
  return invoke<number>("cmd_set_day_cutoff_hour", { dayCutoffHour });
}

export function getStartupStatus(): Promise<StartupStatus> {
  return invoke<StartupStatus>("cmd_get_startup_status");
}

export async function setStartupEnabled(enabled: boolean): Promise<StartupStatus> {
  return invoke<StartupStatus>("cmd_set_startup_enabled", { enabled });
}

export async function registerLogonTask(highestAvailable: boolean): Promise<StartupStatus> {
  return invoke<StartupStatus>("cmd_register_logon_task", { highestAvailable });
}

export async function unregisterLogonTask(): Promise<StartupStatus> {
  return invoke<StartupStatus>("cmd_unregister_logon_task");
}

export function getNativeMessagingStatus(): Promise<NativeMessagingStatus> {
  return invoke<NativeMessagingStatus>("cmd_get_native_messaging_status");
}

export async function registerNativeMessaging(
  extensionId?: string | null,
): Promise<NativeMessagingStatus> {
  return invoke<NativeMessagingStatus>("cmd_register_native_messaging", {
    extensionId: extensionId ?? null,
  });
}

export async function unregisterNativeMessaging(): Promise<NativeMessagingStatus> {
  return invoke<NativeMessagingStatus>("cmd_unregister_native_messaging");
}

export async function triggerSyncNow(replayIcons = false): Promise<string> {
  return invoke<string>("cmd_trigger_sync_now", { replayIcons });
}

export async function getLastPullAt(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return invoke<string | null>("cmd_get_last_pull_at").catch(() => null);
}

export async function getAppIconStatus(appKey: string): Promise<string> {
  return invoke<string>("cmd_get_app_icon_status", { appKey })
    .catch(() => "画像の保存状態を確認できませんでした");
}

export async function getCloudArchiveStatus(): Promise<CloudArchiveStatus> {
  return invoke<CloudArchiveStatus>("cmd_get_cloud_archive_status");
}

export async function runCloudArchive(
  hotRetentionDays?: number | null,
): Promise<CloudArchiveRunResult> {
  return invoke<CloudArchiveRunResult>("cmd_run_cloud_archive", {
    hotRetentionDays: hotRetentionDays ?? null,
  });
}

export async function getCloudflareMonitorConfig(): Promise<CloudflareMonitorConfig> {
  return invoke<CloudflareMonitorConfig>("cmd_get_cloudflare_monitor_config");
}

export async function saveCloudflareMonitorConfig(params: {
  accountId: string;
  apiToken?: string | null;
  d1DatabaseId?: string | null;
  r2BucketName?: string | null;
  workerScriptName?: string | null;
  billableEnabled: boolean;
}): Promise<CloudflareMonitorConfig> {
  return invoke<CloudflareMonitorConfig>("cmd_save_cloudflare_monitor_config", {
    accountId: params.accountId,
    apiToken: params.apiToken ?? null,
    d1DatabaseId: params.d1DatabaseId ?? null,
    r2BucketName: params.r2BucketName ?? null,
    workerScriptName: params.workerScriptName ?? null,
    billableEnabled: params.billableEnabled,
  });
}

export async function getCachedCloudflareUsageReport(): Promise<CloudflareUsageReport> {
  return invoke<CloudflareUsageReport>("cmd_get_cached_cloudflare_usage_report");
}

export async function getCloudflareUsageReport(
  forceRefresh = false,
): Promise<CloudflareUsageReport> {
  return invoke<CloudflareUsageReport>("cmd_get_cloudflare_usage_report", {
    forceRefresh,
  });
}

export async function exportNdjson(
  target: "local" | "cloud",
  days?: number | null,
): Promise<ExportPayloadResponse> {
  return invoke<ExportPayloadResponse>("cmd_export_ndjson", {
    target,
    days: days ?? null,
  });
}

export async function getAppIcons(appKeys: string[]): Promise<Record<string, string>> {
  if (!isTauriRuntime() || appKeys.length === 0) return {};
  try {
    return await invoke<Record<string, string>>("cmd_get_app_icons", { appKeys });
  } catch {
    return {};
  }
}

export async function refreshAppIcon(appKey: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<string | null>("cmd_refresh_app_icon", { appKey });
  } catch {
    return null;
  }
}

export async function setWindowTheme(theme: "light" | "dark"): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("cmd_set_window_theme", { theme });
  } catch {
    // ignore on older runtimes
  }
}

export async function parsePairingUri(rawUri: string): Promise<ParsedPairingUri> {
  return invoke<ParsedPairingUri>("cmd_parse_pairing_uri", { rawUri });
}

export async function decodeQrLuma(
  width: number,
  height: number,
  lumaB64: string,
): Promise<string | null> {
  return invoke<string | null>("cmd_decode_qr_luma", { width, height, lumaB64 });
}

export async function createPairingInvite(): Promise<PairingInviteView> {
  return invoke<PairingInviteView>("cmd_create_pairing_invite");
}

export async function getPairingSessionStatus(sessionId: string): Promise<PairingSessionStatus> {
  return invoke<PairingSessionStatus>("cmd_get_pairing_session_status", { sessionId });
}

export async function approveInviteSession(params: {
  sessionId: string;
  peerRequest: PendingInvitePeerRequest;
  includeCutoffHour: boolean;
  includeCfMonitor: boolean;
}): Promise<string> {
  return invoke<string>("cmd_approve_invite_session", {
    sessionId: params.sessionId,
    peerRequest: params.peerRequest,
    includeCutoffHour: params.includeCutoffHour,
    includeCfMonitor: params.includeCfMonitor,
  });
}

export async function rejectInviteSession(sessionId: string): Promise<void> {
  return invoke<void>("cmd_reject_invite_session", { sessionId });
}

export async function submitInviteJoin(
  rawUri: string,
  deviceName?: string | null,
): Promise<InviteJoinWaitView> {
  return invoke<InviteJoinWaitView>("cmd_submit_invite_join", {
    rawUri,
    deviceName: deviceName ?? null,
  });
}

export async function startApprovalWait(deviceName?: string | null): Promise<ApprovalWaitView> {
  return invoke<ApprovalWaitView>("cmd_start_approval_wait", {
    deviceName: deviceName ?? null,
  });
}

export async function cancelApprovalWait(): Promise<void> {
  return invoke<void>("cmd_cancel_approval_wait");
}

export async function pollApprovalWait(endpoint?: string | null): Promise<ApprovalPollResult> {
  return invoke<ApprovalPollResult>("cmd_poll_approval_wait", {
    endpoint: endpoint ?? null,
  });
}

export async function approvePairingRequest(
  rawUri: string,
  includeCutoffHour: boolean,
  includeCfMonitor: boolean,
): Promise<string> {
  return invoke<string>("cmd_approve_pairing_request", {
    rawUri,
    includeCutoffHour,
    includeCfMonitor,
  });
}

export async function selfRegisterIngestToken(params: {
  endpoint?: string | null;
  appSyncToken?: string | null;
  deviceName?: string | null;
}): Promise<string> {
  return invoke<string>("cmd_self_register_ingest_token", {
    endpoint: params.endpoint ?? null,
    appSyncToken: params.appSyncToken ?? null,
    deviceName: params.deviceName ?? null,
  });
}

export async function listRemoteDevices(): Promise<RemoteDevicesResponse> {
  return invoke<RemoteDevicesResponse>("cmd_list_remote_devices");
}

export async function revokeRemoteDevice(deviceId: string): Promise<RevokeDeviceResponse> {
  return invoke<RevokeDeviceResponse>("cmd_revoke_remote_device", { deviceId });
}
