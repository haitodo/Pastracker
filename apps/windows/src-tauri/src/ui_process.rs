//! Private inherited pipes exist only while the window process is alive.
//! SQLite carries history. Only sanitized live records cross this channel.
use std::io::{self, BufRead, Write};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use pastracker_core::ActivityTimelineLive;
use pastracker_win_collector::WindowsCollectorHandle;
use tauri::AppHandle;

pub const UI_ARG: &str = "--ui-child";

#[derive(Default)]
pub struct UiHost {
    child: Option<Child>,
}

impl UiHost {
    pub fn open(&mut self, collector: WindowsCollectorHandle) -> io::Result<()> {
        if let Some(child) = &mut self.child
            && child.try_wait()?.is_none()
        {
            focus(child.id());
            return Ok(());
        }
        let mut child = Command::new(std::env::current_exe()?)
            .arg(UI_ARG)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let mut output = child.stdin.take().unwrap();
        let input = child.stdout.take().unwrap();
        // Neither the hook pump nor the collection worker ever waits on UI I/O.
        thread::Builder::new()
            .name("pastracker-ui-bridge".into())
            .spawn(move || {
                for line in io::BufReader::new(input).lines().map_while(Result::ok) {
                    if line == "settings" {
                        collector.settings_changed();
                    } else if let Some(id) = line
                        .strip_prefix("live ")
                        .and_then(|id| id.parse::<u64>().ok())
                    {
                        let reply = (id, collector.activity_snapshot());
                        let Ok(mut bytes) = serde_json::to_vec(&reply) else {
                            break;
                        };
                        bytes.push(b'\n');
                        if output.write_all(&bytes).is_err() {
                            break;
                        }
                    }
                }
            })?;
        self.child = Some(child);
        Ok(())
    }
}

#[cfg(windows)]
fn focus(pid: u32) {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    unsafe extern "system" fn visit(hwnd: HWND, pid: isize) -> i32 {
        unsafe {
            let mut owner = 0;
            GetWindowThreadProcessId(hwnd, &mut owner);
            if owner == pid as u32
                && IsWindowVisible(hwnd) != 0
                && GetWindow(hwnd, GW_OWNER).is_null()
            {
                if IsIconic(hwnd) != 0 {
                    ShowWindowAsync(hwnd, SW_RESTORE);
                }
                SetForegroundWindow(hwnd);
                return 0;
            }
        }
        1
    }
    unsafe {
        EnumWindows(Some(visit), pid as isize);
    }
}

#[cfg(not(windows))]
fn focus(_: u32) {}

type Reply = (u64, Option<ActivityTimelineLive>);

pub struct ResidentClient {
    channel: Mutex<(u64, mpsc::Receiver<Reply>)>,
}

impl ResidentClient {
    pub fn connect(app: &AppHandle) -> io::Result<Arc<Self>> {
        let (tx, rx) = mpsc::channel();
        let handle = app.clone();
        thread::Builder::new()
            .name("pastracker-resident".into())
            .spawn(move || {
                for line in io::stdin().lock().lines().map_while(Result::ok) {
                    if let Ok(reply) = serde_json::from_str::<Reply>(&line)
                        && tx.send(reply).is_err()
                    {
                        return;
                    }
                }
                // The resident exited (tray Quit, logoff, or crash).
                handle.exit(0);
            })?;
        Ok(Arc::new(Self {
            channel: Mutex::new((0, rx)),
        }))
    }

    pub fn settings_changed(&self) {
        let _ = writeln!(io::stdout(), "settings");
    }

    pub fn activity_snapshot(&self) -> Option<ActivityTimelineLive> {
        let mut channel = self.channel.lock().ok()?;
        channel.0 += 1;
        let id = channel.0;
        writeln!(io::stdout(), "live {id}").ok()?;
        let deadline = Instant::now() + Duration::from_millis(300);
        loop {
            let (reply_id, live) = channel
                .1
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .ok()?;
            if id == reply_id {
                return live;
            }
        }
    }
}
