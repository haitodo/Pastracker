//! A lookup of local Windows registrations. Never change a session key or send
//! the list of installed apps to the store. COM objects stay on the worker.
use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

#[cfg(windows)]
mod shell;
#[cfg(windows)]
use shell::packaged_app;
#[cfg(not(windows))]
fn packaged_app(_: &str) -> Option<RegisteredApp> {
    None
}

#[derive(Debug, Clone)]
pub struct RegisteredApp {
    pub name: String,
    id: String,
    pub target_key: Option<String>,
}

impl RegisteredApp {
    pub fn shell_id(&self) -> &str {
        &self.id
    }
}

#[derive(Default)]
pub struct InstalledApps {
    ids: HashMap<String, RegisteredApp>,
    // Filled on demand, discarded with this snapshot. Hidden apps must not
    // change associations between EXEs and visible shortcuts.
    packages: RwLock<HashMap<String, RegisteredApp>>,
    // None is an ambiguous association. More entries must never turn it
    // back into a unique one, regardless of enumeration order.
    targets: HashMap<String, Option<String>>,
    launchers: HashMap<String, Option<String>>,
}

fn associate(index: &mut HashMap<String, Option<String>>, key: &str, id: &str) {
    let entry = index
        .entry(key.to_owned())
        .or_insert_with(|| Some(id.to_owned()));
    if entry.as_deref() != Some(id) {
        *entry = None;
    }
}

impl InstalledApps {
    fn insert(&mut self, app: RegisteredApp) {
        let id = app.id.to_ascii_lowercase();
        if let Some(path) = app
            .target_key
            .as_deref()
            .and_then(|k| k.strip_prefix("windows:exe:"))
            && let Some((dir, file)) = path.rsplit_once('/')
            && !is_host(file)
        {
            associate(&mut self.targets, path, &id);
            associate(&mut self.launchers, dir, &id);
        }
        self.ids.insert(id, app);
    }

    /// Called on workers only. A package missing from AppsFolder may need
    /// a single local registration lookup, never a full package scan.
    pub fn lookup(&self, key: &str) -> Option<RegisteredApp> {
        if let Some(id) = key.strip_prefix("windows:aumid:") {
            return self.lookup_id(id, packaged_app);
        }
        let path = key.strip_prefix("windows:exe:")?;
        let id = match self.targets.get(path) {
            Some(entry) => entry.as_ref()?,
            None => self.launchers.get(bundled_root(path)?)?.as_ref()?,
        };
        self.ids.get(id).cloned()
    }

    fn lookup_id(
        &self,
        id: &str,
        resolve: impl FnOnce(&str) -> Option<RegisteredApp>,
    ) -> Option<RegisteredApp> {
        let normalized = id.to_ascii_lowercase();
        if let Some(app) = self.ids.get(&normalized) {
            return Some(app.clone());
        }
        if !is_package_id(id) {
            return None;
        }
        if let Some(app) = self.packages.read().ok()?.get(&normalized) {
            return Some(app.clone());
        }
        // Do not hold a lock across a call into Windows.
        let app = resolve(id)?;
        self.packages.write().ok()?.insert(normalized, app.clone());
        Some(app)
    }
}

// Only pass package-family!application identifiers to AppInfo, never paths
// or arbitrary Shell parsing names from synced data or the UI.
fn is_package_id(id: &str) -> bool {
    let Some((family, app)) = id.split_once('!') else {
        return false;
    };
    let Some((name, publisher)) = family.split_once('_') else {
        return false;
    };
    let valid = |s: &str| {
        s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
    };
    (3..=50).contains(&name.len())
        && valid(name)
        && publisher.len() == 13
        && publisher.bytes().all(|b| b.is_ascii_alphanumeric())
        && (1..=64).contains(&app.len())
        && valid(app)
}

// A shortcut directly to a shared interpreter can start many unrelated apps.
fn is_host(file: &str) -> bool {
    matches!(
        file,
        "java.exe"
            | "javaw.exe"
            | "python.exe"
            | "pythonw.exe"
            | "node.exe"
            | "dotnet.exe"
            | "electron.exe"
            | "wscript.exe"
            | "cscript.exe"
            | "cmd.exe"
            | "powershell.exe"
            | "pwsh.exe"
            | "rundll32.exe"
            | "explorer.exe"
    )
}

/// Only match a runtime bundled *inside* a dedicated installation directory.
/// No arbitrary ancestor search, root-wide guesses, or title/argument parsing.
fn bundled_root(path: &str) -> Option<&str> {
    let (dir, file) = path.rsplit_once('/')?;
    let (root, runtime) = dir.strip_suffix("/bin").unwrap_or(dir).rsplit_once('/')?;
    if !matches!(
        (file, runtime),
        ("java.exe" | "javaw.exe", "jre" | "jdk" | "jbr" | "runtime")
            | ("python.exe" | "pythonw.exe", "python" | "runtime")
            | ("node.exe", "node" | "runtime")
            | ("dotnet.exe", "dotnet" | "runtime")
            | ("electron.exe", "electron" | "runtime")
    ) {
        return None;
    }
    let (_, leaf) = root.rsplit_once('/')?;
    if root.starts_with("<windir>/")
        || root.starts_with('/')
        || root.contains("..")
        || matches!(
            leaf,
            "" | "bin"
                | "programs"
                | "program files"
                | "program files (x86)"
                | "windows"
                | "system32"
                | "java"
                | "common files"
                | "shared"
        )
    {
        return None;
    }
    Some(root)
}

static CATALOG: RwLock<Option<(Instant, Arc<InstalledApps>)>> = RwLock::new(None);
static SCAN: Mutex<()> = Mutex::new(());

/// The foreground event thread never waits for Shell enumeration.
pub fn cached() -> Option<Arc<InstalledApps>> {
    CATALOG
        .read()
        .ok()?
        .as_ref()
        .map(|(_, apps)| Arc::clone(apps))
}

/// Only call on a background worker. Retry temporary Shell failures without
/// caching an empty catalog permanently or replacing a previous good snapshot.
pub fn load() -> Arc<InstalledApps> {
    let _scan = SCAN.lock().unwrap_or_else(|e| e.into_inner());
    let old = CATALOG.read().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some((at, apps)) = &old {
        let ttl = if apps.ids.is_empty() { 60 } else { 1800 };
        if at.elapsed() < Duration::from_secs(ttl) {
            return Arc::clone(apps);
        }
    }
    #[cfg(windows)]
    let fresh = shell::enumerate().filter(|apps| !apps.ids.is_empty());
    #[cfg(not(windows))]
    let fresh: Option<InstalledApps> = None;
    let apps = fresh
        .map(Arc::new)
        .or_else(|| old.map(|(_, apps)| apps))
        .unwrap_or_default();
    *CATALOG.write().unwrap_or_else(|e| e.into_inner()) = Some((Instant::now(), Arc::clone(&apps)));
    apps
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(id: &str, path: &str) -> RegisteredApp {
        RegisteredApp {
            id: id.into(),
            name: format!("App {id}"),
            target_key: Some(format!("windows:exe:{path}")),
        }
    }

    #[test]
    fn package_lookup_is_lazy_and_distinguishes_apps_in_one_family() {
        let mut apps = InstalledApps::default();
        let visible = "Vendor.Suite_1234567890abc!Main";
        let hidden = "Vendor.Suite_1234567890abc!Tool.Panel";
        apps.insert(app(visible, "<pf>/suite/start.exe"));
        let no_query = |_: &str| panic!("already known");
        assert_eq!(
            apps.lookup_id(visible, no_query).unwrap().shell_id(),
            visible
        );
        assert!(apps.lookup_id(hidden, |_| None).is_none());
        let registered = apps
            .lookup_id(hidden, |id| {
                assert_eq!(id, hidden);
                Some(RegisteredApp {
                    name: "設定".into(),
                    id: id.into(),
                    target_key: None,
                })
            })
            .unwrap();
        assert_eq!(registered.name, "設定");
        let cached = apps
            .lookup_id(&hidden.to_ascii_lowercase(), no_query)
            .unwrap();
        assert_eq!(cached.shell_id(), hidden);
        assert_eq!(
            apps.lookup("windows:exe:<pf>/suite/start.exe")
                .unwrap()
                .shell_id(),
            visible
        );
    }

    #[test]
    fn invalid_ids_never_trigger_package_resolution() {
        let apps = InstalledApps::default();
        for id in [
            "Vendor.Suite_1234567890abc",
            "Vendor.Suite_1234567890abc!",
            "Vendor.Suite_1234567890abc!A!B",
            "Vendor.Suite_1234567890abc!App\0Other",
            r"Vendor.Suite_1234567890abc!..\file.exe",
            "Vendor.Suite_1234567890abc!shell:AppsFolder",
            "Vendor/Suite_1234567890abc!App",
            "Vendor.Suite_short!App",
        ] {
            assert!(apps.lookup_id(id, |_| panic!("invalid: {id}")).is_none());
        }
    }

    #[test]
    fn different_keys_share_one_registration_and_never_guess_between_launchers() {
        let mut apps = InstalledApps::default();
        let host = "windows:exe:<pf86>/suite/jre/bin/javaw.exe";
        apps.insert(app("Suite!App", "<pf86>/suite/start.exe"));
        for key in [
            host,
            "windows:aumid:SUITE!APP",
            "windows:exe:<pf86>/suite/start.exe",
        ] {
            assert_eq!(apps.lookup(key).unwrap().name, "App Suite!App");
        }
        for key in [
            "windows:exe:<pf86>/suite/helpers/tool.exe",
            "windows:exe:<pf86>/suite/other/javaw.exe",
            "windows:exe:<pf86>/suite/jre/bin/cmd.exe",
            "windows:exe:<pf86>/suite/jre/bin/node.exe",
            "windows:exe:<pf86>/suite-two/jre/bin/javaw.exe",
            "windows:aumid:unknown",
        ] {
            assert!(apps.lookup(key).is_none());
        }
        apps.insert(app("Other", "<pf86>/suite/second.exe"));
        assert!(apps.lookup(host).is_none());
        assert!(apps.lookup("windows:exe:<pf86>/suite/start.exe").is_some());
        apps.insert(app("Third", "<pf86>/suite/start.exe"));
        assert!(apps.lookup("windows:exe:<pf86>/suite/start.exe").is_none());
        assert!(apps.lookup("windows:aumid:Suite!App").is_some());
    }

    #[test]
    fn shared_hosts_and_system_directories_have_no_implicit_owner() {
        let mut apps = InstalledApps::default();
        apps.insert(app("A", "<pf>/java/jre/bin/java.exe"));
        apps.insert(app("B", "<pf>/java/start.exe"));
        apps.insert(app("C", "<pf>/start.exe"));
        apps.insert(app("D", "<windir>/system32/tool.exe"));
        for file in [
            "<pf>/java/jre/bin/java.exe",
            "<pf>/jre/bin/javaw.exe",
            "<windir>/system32/runtime/pythonw.exe",
        ] {
            assert!(apps.lookup(&format!("windows:exe:{file}")).is_none());
        }
        apps.insert(app("E", "<localappdata>/programs/editor/start.exe"));
        assert_eq!(
            apps.lookup("windows:exe:<localappdata>/programs/editor/runtime/pythonw.exe")
                .unwrap()
                .shell_id(),
            "E"
        );
    }
}
