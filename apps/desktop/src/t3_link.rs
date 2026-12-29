#[cfg(target_os = "linux")]
use std::os::unix::fs::PermissionsExt;
#[cfg(target_os = "linux")]
use std::path::{Path, PathBuf};
#[cfg(target_os = "linux")]
use std::process::{Command, Stdio};
#[cfg(target_os = "linux")]
use std::time::{Duration, Instant};

pub async fn open_thread(uri: String) -> Result<bool, String> {
    let valid = uri.len() <= 16 * 1024
        && uri
            .strip_prefix("t3code://threads/")
            .and_then(|path| path.split_once('/'))
            .is_some_and(|(environment, thread)| {
                valid_segment(environment) && valid_segment(thread)
            });
    if !valid {
        return Err("Invalid T3 Code thread link".into());
    }
    let (sender, result) = async_channel::bounded(1);
    std::thread::Builder::new()
        .name("deepbot-t3-link".into())
        .spawn(move || {
            let _ = sender.send_blocking(dispatch(&uri));
        })
        .map_err(|error| error.to_string())?;
    result.recv().await.map_err(|error| error.to_string())?
}

pub fn is_valid_opencode_session_uri(uri: &str) -> bool {
    uri.len() <= 16 * 1024
        && uri
            .strip_prefix("opencode-rune://session?id=")
            .is_some_and(|session_id| !session_id.is_empty() && valid_segment(session_id))
}

pub async fn open_opencode_session(uri: String) -> Result<bool, String> {
    if !is_valid_opencode_session_uri(&uri) {
        return Err("Invalid OpenCode session link".into());
    }
    let (sender, result) = async_channel::bounded(1);
    std::thread::Builder::new()
        .name("deepbot-opencode-link".into())
        .spawn(move || {
            let _ = sender.send_blocking(dispatch_opencode(&uri));
        })
        .map_err(|error| error.to_string())?;
    result.recv().await.map_err(|error| error.to_string())?
}

fn valid_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._~!()*'%".contains(&byte))
}

#[cfg(target_os = "linux")]
fn is_executable_file(path: &Path) -> bool {
    std::fs::metadata(path)
        .map(|meta| meta.is_file() && (meta.permissions().mode() & 0o111 != 0))
        .unwrap_or(false)
}

#[cfg(target_os = "linux")]
fn find_opencode_rune_binary() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(explicit) = std::env::var("DEEPBOT_OPENCODE_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    if let Ok(path_env) = std::env::var("PATH") {
        for dir in path_env.split(':') {
            let trimmed = dir.trim();
            if !trimmed.is_empty() {
                candidates.push(Path::new(trimmed).join("opencode-rune"));
            }
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            candidates.push(Path::new(trimmed).join(".local/bin/opencode-rune"));
        }
    }
    candidates.push(PathBuf::from("/usr/local/bin/opencode-rune"));
    candidates.push(PathBuf::from("/usr/bin/opencode-rune"));
    candidates.into_iter().find(|path| is_executable_file(path))
}

#[cfg(target_os = "linux")]
fn dispatch_opencode(uri: &str) -> Result<bool, String> {
    if let Some(bin) = find_opencode_rune_binary() {
        let mut child = Command::new(&bin)
            .arg(uri)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| error.to_string())?;
        let deadline = Instant::now() + Duration::from_millis(120);
        loop {
            if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
                return Ok(status.success());
            }
            if Instant::now() >= deadline {
                return Ok(true);
            }
            std::thread::sleep(Duration::from_millis(15));
        }
    }
    dispatch(uri)
}

#[cfg(not(target_os = "linux"))]
fn dispatch_opencode(_uri: &str) -> Result<bool, String> {
    Ok(false)
}

#[cfg(target_os = "linux")]
fn dispatch(uri: &str) -> Result<bool, String> {
    // GtkUriLauncher can show an application picker for a registered custom scheme.
    let mut launcher = Command::new("gio")
        .args(["open", uri])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| error.to_string())?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(status) = launcher.try_wait().map_err(|error| error.to_string())? {
            return Ok(status.success());
        }
        if Instant::now() >= deadline {
            let _ = launcher.kill();
            let _ = launcher.wait();
            return Err("The desktop launcher did not respond".into());
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[cfg(not(target_os = "linux"))]
fn dispatch(_uri: &str) -> Result<bool, String> {
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::is_valid_opencode_session_uri;

    #[test]
    fn validates_opencode_session_deep_link() {
        assert!(is_valid_opencode_session_uri("opencode-rune://session?id=ses_123"));
        assert!(is_valid_opencode_session_uri("opencode-rune://session?id=ses_a%2Fb"));
        assert!(!is_valid_opencode_session_uri("opencode-rune://session?id="));
        assert!(!is_valid_opencode_session_uri("opencode-rune://session?id=.."));
        assert!(!is_valid_opencode_session_uri("opencode-rune://session?id=ses_1&extra=1"));
        assert!(!is_valid_opencode_session_uri("https://example.com/session?id=ses_1"));
    }
}
