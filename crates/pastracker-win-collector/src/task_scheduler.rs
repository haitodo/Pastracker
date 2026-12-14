//! Manual Task Scheduler registration for UIPI-safe HighestAvailable logon startup.
//! Strictly never modifies browser registries, policies, or External Extensions directories.

pub const TASK_NAME: &str = "\\Pastracker\\WindowsAgent";

pub fn build_task_xml(exe_path: &str, highest_available: bool) -> String {
    let run_level = if highest_available {
        "HighestAvailable"
    } else {
        "LeastPrivilege"
    };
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
      <Command>{exe_path}</Command>
      <Arguments>--background</Arguments>
    </Exec>
  </Actions>
</Task>"#
    )
}

#[cfg(windows)]
pub fn register_logon_task(exe_path: &str, highest_available: bool) -> Result<(), String> {
    use std::process::Command;
    let xml = build_task_xml(exe_path, highest_available);
    let tmp = std::env::temp_dir().join("pastracker-task.xml");
    // UTF-16LE with BOM for schtasks /XML
    let mut bytes = vec![0xFFu8, 0xFEu8];
    for u in xml.encode_utf16() {
        bytes.extend_from_slice(&u.to_le_bytes());
    }
    std::fs::write(&tmp, bytes).map_err(|e| format!("write task xml: {e}"))?;
    let status = Command::new("schtasks")
        .args(["/Create", "/TN", TASK_NAME, "/XML"])
        .arg(&tmp)
        .arg("/F")
        .status()
        .map_err(|e| format!("run schtasks: {e}"))?;
    let _ = std::fs::remove_file(&tmp);
    if status.success() {
        Ok(())
    } else {
        Err(format!("schtasks exited with {status}"))
    }
}

#[cfg(not(windows))]
pub fn register_logon_task(_exe_path: &str, _highest_available: bool) -> Result<(), String> {
    Ok(())
}
