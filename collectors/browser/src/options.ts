const modeEl = document.getElementById("connection_mode") as HTMLSelectElement;
const localMsgEl = document.getElementById("local_msg")!;
const sourceEl = document.getElementById("source_id") as HTMLInputElement;
const endpointEl = document.getElementById("ingest_endpoint") as HTMLInputElement;
const tokenEl = document.getElementById("ingest_token") as HTMLInputElement;
const masterKeyEl = document.getElementById("e2ee_master_key") as HTMLInputElement;
const keyIdHintEl = document.getElementById("key_id_hint")!;
const policyEl = document.getElementById("synced_policy") as HTMLSelectElement;
const backfillEl = document.getElementById("backfill_hours") as HTMLSelectElement;
const msgEl = document.getElementById("msg")!;
const jsonIo = document.getElementById("json_io") as HTMLTextAreaElement;

function showMsg(text: string, isError = false) {
  msgEl.textContent = text;
  msgEl.style.color = isError ? "var(--err)" : "var(--ok)";
}

function showLocalMsg(text: string, isError = false) {
  localMsgEl.textContent = text;
  localMsgEl.style.color = isError ? "var(--err)" : "var(--ok)";
}

async function refreshKeyIdPreview() {
  const mk = masterKeyEl.value.trim();
  if (!mk) {
    keyIdHintEl.textContent = "";
    return;
  }
  const res = await chrome.runtime.sendMessage({ type: "GET_KEY_ID", masterKey: mk });
  if (res?.ok && res.keyId) {
    keyIdHintEl.textContent = `Key ID (照合用フィンガープリント): ${res.keyId}`;
    keyIdHintEl.style.color = "var(--ok)";
  } else {
    keyIdHintEl.textContent = res?.error ?? "E2EE マスターキーの形式を確認してください";
    keyIdHintEl.style.color = "var(--err)";
  }
}

masterKeyEl.oninput = () => void refreshKeyIdPreview();

async function load() {
  const { pastracker_settings: s } = await chrome.storage.local.get("pastracker_settings");
  if (!s) return;
  modeEl.value = s.connection_mode ?? "auto";
  sourceEl.value = s.source_id ?? "";
  endpointEl.value = s.ingest_endpoint ?? "";
  tokenEl.value = s.ingest_token ?? "";
  masterKeyEl.value = s.e2ee_master_key ?? "";
  policyEl.value = s.synced_history_policy ?? "exclude";
  backfillEl.value = String(s.initial_backfill_hours ?? 24);
  if (s.native_connected) {
    showLocalMsg(
      `Windows ローカル連携済${s.native_host_version ? ` (Host v${s.native_host_version})` : ""}`,
      false,
    );
  }
  await refreshKeyIdPreview();
}

document.getElementById("test_local")!.onclick = async () => {
  showLocalMsg("確認中...");
  const res = await chrome.runtime.sendMessage({ type: "TEST_LOCAL_HOST" });
  showLocalMsg(res.message, !res.ok);
};

document.getElementById("save")!.onclick = async () => {
  const { pastracker_settings: cur } = await chrome.storage.local.get("pastracker_settings");
  await chrome.storage.local.set({
    pastracker_settings: {
      ...(cur ?? {}),
      connection_mode: modeEl.value,
      source_id: sourceEl.value.trim() || crypto.randomUUID(),
      ingest_endpoint: endpointEl.value.trim(),
      ingest_token: tokenEl.value.trim(),
      e2ee_master_key: masterKeyEl.value.trim(),
      synced_history_policy: policyEl.value,
      initial_backfill_hours: Number(backfillEl.value),
    },
  });
  await load();
  showMsg("設定を保存しました");
};

document.getElementById("test_conn")!.onclick = async () => {
  showMsg("接続確認中...");
  const res = await chrome.runtime.sendMessage({
    type: "TEST_CONNECTION",
    endpoint: endpointEl.value.trim(),
    token: tokenEl.value.trim(),
    masterKey: masterKeyEl.value.trim(),
  });
  showMsg(res.message, !res.ok);
};

document.getElementById("export_btn")!.onclick = async () => {
  const { pastracker_settings: cur } = await chrome.storage.local.get("pastracker_settings");
  const safe = { ...(cur ?? {}), ingest_token: "", e2ee_master_key: "" };
  jsonIo.value = JSON.stringify(safe, null, 2);
};

document.getElementById("import_btn")!.onclick = async () => {
  try {
    const parsed = JSON.parse(jsonIo.value);
    const { pastracker_settings: cur } = await chrome.storage.local.get("pastracker_settings");
    await chrome.storage.local.set({
      pastracker_settings: {
        ...(cur ?? {}),
        ...parsed,
        ingest_token: parsed.ingest_token || cur?.ingest_token || "",
        e2ee_master_key: parsed.e2ee_master_key || cur?.e2ee_master_key || "",
      },
    });
    await load();
    showMsg("JSON 設定の読み込みが完了しました");
  } catch {
    showMsg("JSON の形式が正しくありません", true);
  }
};

void load();
