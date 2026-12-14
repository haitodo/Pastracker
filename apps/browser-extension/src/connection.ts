export type ConnectionMode = "local_only" | "cloud_only" | "auto";

interface ConnectionSettings {
  connection_mode?: ConnectionMode;
  native_connected?: boolean;
  native_host_version?: string | null;
  last_local_sync_at?: number | null;
  ingest_endpoint?: string;
  ingest_token?: string;
  e2ee_master_key?: string;
}

export function hasCloudConfig(s: ConnectionSettings): boolean {
  return Boolean(
    /^https?:\/\//.test(s.ingest_endpoint?.trim() ?? "") &&
    s.ingest_token?.trim() && s.e2ee_master_key?.trim(),
  );
}

export function connectionMode(s?: ConnectionSettings): ConnectionMode {
  if (s?.connection_mode === "cloud_only") return "cloud_only";
  // Preserve legacy standalone profiles until their first Windows connection.
  // A failed probe clears native_connected, so also check durable evidence.
  if (s?.connection_mode === "auto" && hasCloudConfig(s) &&
      !s.native_connected && !s.native_host_version && !s.last_local_sync_at) {
    return "auto";
  }
  return "local_only";
}
