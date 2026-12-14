use std::io::Write;
use std::process::{Command, Stdio};

use pastracker_core::native_bridge::{
    read_native_frame, write_native_frame, NativeBridgeResponse,
};
use pastracker_core::LocalStore;

#[test]
fn pastracker_nmhost_binary_processes_stdio_frames_against_sqlite_wal() {
    let exe = env!("CARGO_BIN_EXE_pastracker-nmhost");
    let tmp_dir = std::env::temp_dir().join(format!(
        "pastracker-nmhost-e2e-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db_path = tmp_dir.join("pastracker.db");

    // Keep a concurrent LocalStore connection open (simulating resident Windows Tauri process holding WAL)
    let resident_store = LocalStore::open(&db_path).unwrap();
    resident_store
        .set_kv("windows_source_id", "src-win-resident")
        .unwrap();

    let mut child = Command::new(exe)
        .arg("--db")
        .arg(&db_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("spawn pastracker-nmhost");

    let req_json = serde_json::json!({
        "protocol_version": 1,
        "type": "sync_local",
        "source_id": "src-edge-e2e-01",
        "browser_family": "edge",
        "source_name": "Microsoft Edge 拡張",
        "records": [
            {
                "record_id": "rec-e2e-ws-1",
                "kind": "web_session",
                "browser_family": "edge",
                "url": "https://www.rust-lang.org/",
                "domain": "www.rust-lang.org",
                "title": "Rust Programming Language",
                "start_at": 1_765_400_000_000i64,
                "end_at": 1_765_400_060_000i64,
                "quality": 0,
                "is_continued": 0
            }
        ]
    })
    .to_string();

    {
        let mut child_stdin = child.stdin.take().unwrap();
        write_native_frame(&mut child_stdin, req_json.as_bytes()).unwrap();
        child_stdin.flush().unwrap();
        // Dropping child_stdin sends EOF so pastracker-nmhost exits cleanly after 1 roundtrip
    }

    let mut child_stdout = child.stdout.take().unwrap();
    let resp_bytes = read_native_frame(&mut child_stdout).unwrap().unwrap();
    let status = child.wait().unwrap();
    assert!(status.success());

    let resp: NativeBridgeResponse = serde_json::from_slice(&resp_bytes).unwrap();
    assert!(resp.ok);
    assert_eq!(resp.accepted_count, 1);
    assert_eq!(resp.persisted_count, 1);
    assert_eq!(resp.windows_source_id.as_deref(), Some("src-win-resident"));

    // Resident Windows store immediately sees the newly written browser session & linked source via SQLite WAL!
    let linked = resident_store.list_local_browser_sources().unwrap();
    assert_eq!(linked.len(), 1);
    assert_eq!(linked[0].source_id, "src-edge-e2e-01");
    assert_eq!(linked[0].browser_family, "edge");

    let sessions = resident_store
        .query_web_sessions(1_765_399_000_000, 1_765_401_000_000)
        .unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].domain, "www.rust-lang.org");

    drop(resident_store);
    let _ = std::fs::remove_dir_all(&tmp_dir);
}
