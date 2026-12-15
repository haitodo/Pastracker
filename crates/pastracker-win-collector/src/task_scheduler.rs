//! Manual Task Scheduler registration for UIPI-safe HighestAvailable logon startup.
//! Strictly never modifies browser registries, policies, or External Extensions directories.

pub const TASK_NAME: &str = "\\Pastracker\\WindowsAgent";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogonTaskInfo {
    pub exe_path: String,
    pub highest_available: bool,
}

fn escape_xml(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

fn unescape_xml(value: &str) -> String {
    value
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

fn extract_xml_tag(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let rest = &xml[start..];
    let end = rest.find(&close)?;
    Some(unescape_xml(rest[..end].trim()))
}

pub fn parse_task_xml(xml: &str) -> Option<LogonTaskInfo> {
    let raw_cmd = extract_xml_tag(xml, "Command")?;
    let exe_path = raw_cmd.trim().trim_matches('"').trim().to_string();
    if exe_path.is_empty() {
        return None;
    }
    let highest_available = extract_xml_tag(xml, "RunLevel")
        .is_some_and(|level| level.eq_ignore_ascii_case("HighestAvailable"));
    Some(LogonTaskInfo {
        exe_path,
        highest_available,
    })
}

pub fn build_task_xml(exe_path: &str, highest_available: bool) -> String {
    let run_level = if highest_available {
        "HighestAvailable"
    } else {
        "LeastPrivilege"
    };
    let escaped_exe = escape_xml(exe_path);
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>{run_level}</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>false</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{escaped_exe}</Command>
      <Arguments>--background</Arguments>
    </Exec>
  </Actions>
</Task>"#
    )
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
fn decode_command_bytes(bytes: &[u8]) -> String {
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
        let u16s: Vec<u16> = bytes[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        return String::from_utf16_lossy(&u16s);
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    // schtasks writes redirected stdout/stderr in the OEM console code page on non-UTF-8 locales.
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MultiByteToWideChar(
            code_page: u32,
            dw_flags: u32,
            lp_multi_byte_str: *const u8,
            cb_multi_byte: i32,
            lp_wide_char_str: *mut u16,
            cch_wide_char: i32,
        ) -> i32;
    }
    const CP_ACP: u32 = 0;
    const CP_OEMCP: u32 = 1;
    let Ok(len) = i32::try_from(bytes.len()) else {
        return String::from_utf8_lossy(bytes).into_owned();
    };
    for cp in [CP_OEMCP, CP_ACP] {
        let needed = unsafe {
            MultiByteToWideChar(cp, 0, bytes.as_ptr(), len, core::ptr::null_mut(), 0)
        };
        if needed > 0 {
            let mut wide = vec![0u16; needed as usize];
            let written = unsafe {
                MultiByteToWideChar(cp, 0, bytes.as_ptr(), len, wide.as_mut_ptr(), needed)
            };
            if written > 0 {
                wide.truncate(written as usize);
                return String::from_utf16_lossy(&wide);
            }
        }
    }
    String::from_utf8_lossy(bytes).into_owned()
}

#[cfg(windows)]
pub fn query_logon_task() -> Option<LogonTaskInfo> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    let output = Command::new("schtasks")
        .args(["/Query", "/TN", TASK_NAME, "/XML"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let xml = decode_command_bytes(&output.stdout);
    parse_task_xml(&xml)
}

#[cfg(not(windows))]
pub fn query_logon_task() -> Option<LogonTaskInfo> {
    None
}

#[cfg(windows)]
pub fn register_logon_task(exe_path: &str, highest_available: bool) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    let xml = build_task_xml(exe_path, highest_available);
    let tmp = std::env::temp_dir().join(format!("pastracker-task-{}.xml", std::process::id()));
    // UTF-16LE with BOM for schtasks /XML
    let mut bytes = vec![0xFFu8, 0xFEu8];
    for u in xml.encode_utf16() {
        bytes.extend_from_slice(&u.to_le_bytes());
    }
    std::fs::write(&tmp, bytes).map_err(|e| format!("write task xml: {e}"))?;
    let output = Command::new("schtasks")
        .args(["/Create", "/TN", TASK_NAME, "/XML"])
        .arg(&tmp)
        .arg("/F")
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("run schtasks: {e}"))?;
    let _ = std::fs::remove_file(&tmp);
    if output.status.success() {
        Ok(())
    } else {
        let detail = decode_command_bytes(&output.stderr);
        let detail = detail.trim();
        let hint = if highest_available {
            "（最上位特権タスクの登録には管理者権限での実行が必要です）"
        } else {
            "（タスクスケジューラへの登録には管理者権限が必要な場合があります。通常のスタートアップ起動をご利用ください）"
        };
        if detail.is_empty() {
            Err(format!("schtasks exited with {} {hint}", output.status))
        } else {
            Err(format!("{detail} {hint}"))
        }
    }
}

#[cfg(not(windows))]
pub fn register_logon_task(_exe_path: &str, _highest_available: bool) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
pub fn unregister_logon_task() -> Result<bool, String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    if query_logon_task().is_none() {
        return Ok(false);
    }
    let output = Command::new("schtasks")
        .args(["/Delete", "/TN", TASK_NAME, "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("run schtasks: {e}"))?;
    if output.status.success() {
        Ok(true)
    } else {
        let detail = decode_command_bytes(&output.stderr);
        let detail = detail.trim();
        let hint = "（最上位特権タスクの解除には管理者権限が必要です。管理者として実行して解除するか、タスクスケジューラから \\Pastracker\\WindowsAgent を削除してください）";
        if detail.is_empty() {
            Err(format!("schtasks exited with {} {hint}", output.status))
        } else {
            Err(format!("{detail} {hint}"))
        }
    }
}

#[cfg(not(windows))]
pub fn unregister_logon_task() -> Result<bool, String> {
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_and_parses_task_xml_with_special_characters() {
        let exe = r"C:\Users\A&B\Programs\Pastracker\Pastracker.exe";
        let xml = build_task_xml(exe, true);
        assert!(xml.contains("&amp;"));
        let parsed = parse_task_xml(&xml).expect("parse generated xml");
        assert_eq!(parsed.exe_path, exe);
        assert!(parsed.highest_available);

        let least_xml = build_task_xml(exe, false);
        let least_parsed = parse_task_xml(&least_xml).expect("parse least privilege xml");
        assert_eq!(least_parsed.exe_path, exe);
        assert!(!least_parsed.highest_available);
    }
}
