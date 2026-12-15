//! What this PC offers, reported to the gateway on every connect: OS, shell, tool versions, attached
//! Android/Tizen devices and the allowed folders. Probes run in parallel with a short timeout.
//! 0.12: `shells` (what exec.start's `shell` accepts here) and `admin` — whether commands run elevated
//! (Windows: an elevated logon task; Unix: root) and whether `sudo -n` works without a password.

use crate::proc_util::NoWindow;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::process::Command;

const PROBE_TIMEOUT: Duration = Duration::from_secs(4);

/// (name, command, args) — the first line of output is reported as the version.
const TOOLS: &[(&str, &str, &[&str])] = &[
    ("node", "node", &["--version"]),
    ("npm", "npm", &["--version"]),
    ("python", "python3", &["--version"]),
    ("java", "java", &["-version"]),
    ("go", "go", &["version"]),
    ("rustc", "rustc", &["--version"]),
    ("cargo", "cargo", &["--version"]),
    ("git", "git", &["--version"]),
    ("docker", "docker", &["--version"]),
    ("xcodebuild", "xcodebuild", &["-version"]),
    ("adb", "adb", &["version"]),
    ("sdb", "sdb", &["version"]),
    ("dotnet", "dotnet", &["--version"]),
    // debuggers (remote_console) and local agent CLIs (remote_agent)
    ("gdb", "gdb", &["--version"]),
    ("lldb", "lldb", &["--version"]),
    ("claude", "claude", &["--version"]),
    ("codex", "codex", &["--version"]),
    ("gemini", "gemini", &["--version"]),
    ("opencode", "opencode", &["--version"]),
    // ego lite's AI browser CLI: agents test web pages on this PC with it instead of clicking the browser window
    ("ego-browser", "ego-browser", &["--version"]),
];
/// npm-installed commands are .cmd shims on Windows: run them through cmd.exe.
#[cfg(windows)]
const NPM_SHIMS: &[&str] = &["npm", "claude", "codex", "gemini", "opencode", "ego-browser"];

/// `path`: the user's shell PATH (exec::user_path) — the PATH remote_exec jobs get, so a tool in ~/.local/bin, nvm or
/// Homebrew counts here as it does there (a launchd/systemd service starts with a bare PATH).
async fn first_line(cmd: &str, args: &[&str], path: Option<&str>) -> Option<String> {
    let mut c = Command::new(cmd);
    c.args(args).stdin(std::process::Stdio::null()).kill_on_drop(true).no_window();
    #[cfg(windows)]
    {
        if NPM_SHIMS.contains(&cmd) {
            c = Command::new("cmd");
            c.args(["/C", cmd]).args(args).stdin(std::process::Stdio::null()).kill_on_drop(true).no_window();
        }
    }
    if let Some(path) = path {
        c.env("PATH", path);
        #[cfg(unix)]
        {
            // Command::new looks the program up in the runner's own PATH, not the child's
            if let Some(found) = std::env::split_paths(path).map(|d| d.join(cmd)).find(|p| p.is_file()) {
                let mut f = Command::new(found);
                f.args(args).env("PATH", path).stdin(std::process::Stdio::null()).kill_on_drop(true).no_window();
                c = f;
            }
        }
    }
    let out = tokio::time::timeout(PROBE_TIMEOUT, c.output()).await.ok()?.ok()?;
    // a missing command run through cmd /C prints "'x' is not recognized …" and fails: not a version
    if !out.status.success() {
        return None;
    }
    let text = if out.stdout.is_empty() { out.stderr } else { out.stdout };
    let line = String::from_utf8_lossy(&text).lines().map(str::trim).find(|l| !l.is_empty())?.to_string();
    Some(line.chars().take(120).collect())
}

/// `adb devices` / `sdb devices`: serials in state "device".
async fn devices(tool: &std::path::Path) -> Vec<String> {
    let Ok(Ok(out)) = tokio::time::timeout(PROBE_TIMEOUT, Command::new(tool).arg("devices").kill_on_drop(true).no_window().output()).await else {
        return vec![];
    };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .skip(1)
        .filter_map(|l| {
            let mut parts = l.split_whitespace();
            let serial = parts.next()?;
            (parts.next()? == "device").then(|| serial.to_string())
        })
        .collect()
}

/// {elevated, sudo}: elevated = commands run with administrator rights (Windows elevated token / Unix root);
/// sudo (Unix) = "nopasswd" when `sudo -n true` succeeds, "password" when sudo needs one, null without sudo.
async fn admin() -> Value {
    #[cfg(windows)]
    {
        json!({ "elevated": crate::proc_util::is_elevated(), "sudo": null })
    }
    #[cfg(not(windows))]
    {
        let elevated = crate::proc_util::is_elevated();
        let sudo = if elevated {
            Value::Null
        } else {
            match tokio::time::timeout(PROBE_TIMEOUT, Command::new("sudo").args(["-n", "true"]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).kill_on_drop(true).status()).await {
                Ok(Ok(s)) if s.success() => json!("nopasswd"),
                Ok(Ok(_)) => json!("password"),
                _ => Value::Null,
            }
        };
        json!({ "elevated": elevated, "sudo": sudo })
    }
}

pub fn hostname() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .filter(|h| !h.is_empty())
        .or_else(|| std::fs::read_to_string("/etc/hostname").ok().map(|s| s.trim().to_string()))
        .or_else(|| {
            std::process::Command::new("hostname").output().ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        })
        .filter(|h| !h.is_empty())
        .unwrap_or_else(|| "unknown".into())
}

pub fn shell() -> String {
    std::env::var("SHELL").or_else(|_| std::env::var("COMSPEC")).unwrap_or_else(|_| if cfg!(windows) { "cmd.exe".into() } else { crate::exec::SH.into() })
}

pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macos",
        "windows" => "windows",
        "linux" => "linux",
        other => other,
    }
}

pub async fn collect(cfg: &crate::config::Config) -> Value {
    let path = tokio::task::spawn_blocking(crate::exec::user_path).await.ok().flatten();
    let path = path.as_deref();
    let probes = TOOLS.iter().map(|(name, cmd, args)| async move { (*name, first_line(cmd, args, path).await) });
    let results = futures_util::future::join_all(probes).await;
    let mut tools = serde_json::Map::new();
    for (name, version) in results {
        if let Some(v) = version {
            tools.insert(name.to_string(), json!(v));
        }
    }
    // adb/sdb in the SDK folder (not on PATH) count too: commands get that folder on their PATH
    let (adb_bin, sdb_bin) = tokio::join!(tokio::task::spawn_blocking(crate::devices::adb), tokio::task::spawn_blocking(crate::devices::sdb));
    let (adb_bin, sdb_bin) = (adb_bin.ok().flatten(), sdb_bin.ok().flatten());
    for (name, bin) in [("adb", &adb_bin), ("sdb", &sdb_bin)] {
        if let (false, Some(bin)) = (tools.contains_key(name), bin) {
            if let Some(v) = first_line(&bin.display().to_string(), &["version"], None).await {
                tools.insert(name.to_string(), json!(v));
            }
        }
    }
    let (adb, sdb, admin) = tokio::join!(
        async { match &adb_bin { Some(b) => devices(b).await, None => vec![] } },
        async { match &sdb_bin { Some(b) => devices(b).await, None => vec![] } },
        admin()
    );
    let mut features = vec!["ping", "exec", "sync", "tunnel", "screen", "video", "input", "windows", "dev", "dap", "stdin", "device", "shell", "pull", "displays", "consent", "acks", "remove"];
    // VP9 frames from the CPU path (libvpx, F-18)
    if cfg!(feature = "vpx") {
        features.push("vp9");
    }
    // the PC's sound beside its screen (audio.rs)
    if crate::audio::available() {
        features.push("audio");
    }
    // the screen straight to the browser over WebRTC (rtc.rs, F-18)
    if crate::rtc::available() {
        features.push("p2p");
        features.push("p2p-input");
    }
    // Android: the runner lives in the NadoVibe app's sandbox — no screen capture or input there (the gateway then
    // says the PC cannot show its screen instead of trying)
    if cfg!(target_os = "android") {
        features.retain(|f| !["screen", "video", "input", "windows", "displays", "acks", "vp9", "p2p", "p2p-input", "audio"].contains(f));
    } else {
        // the workbench updates the runner (runner.update); Android's runner comes with the app
        features.push("update");
    }
    json!({
        "runner": env!("CARGO_PKG_VERSION"),
        "os": platform(),
        "arch": std::env::consts::ARCH,
        "hostname": hostname(),
        "shell": shell(),
        "shells": crate::exec::available_shells(),
        "admin": admin,
        "tools": tools,
        "devices": { "adb": adb, "sdb": sdb },
        "allowed_roots": cfg.allowed_roots.iter().map(|r| r.display().to_string()).collect::<Vec<_>>(),
        "screen": crate::config::screen_allowed(cfg) && !cfg!(target_os = "android"),
        "control": crate::config::control_allowed(cfg) && !cfg!(target_os = "android"),
        "features": features,
        "limits": { "exec_running": crate::exec::MAX_RUNNING },
    })
}
