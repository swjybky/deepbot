use nsh_core::prelude::JsObject;
use std::fs::{self, File};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::process::{Command, Stdio};
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::time::{Duration, Instant};

#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct LocalFileProbeResult {
    pub accessible: bool,
    pub resolved_path: Option<String>,
    pub entry_type: Option<String>,
    pub error_code: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct LocalFileOpenResult {
    pub ok: bool,
    pub resolved_path: Option<String>,
    pub error_code: Option<String>,
    pub message: Option<String>,
}

impl LocalFileProbeResult {
    fn ok(resolved_path: String, entry_type: &'static str) -> Self {
        Self {
            accessible: true,
            resolved_path: Some(resolved_path),
            entry_type: Some(entry_type.to_owned()),
            error_code: None,
            message: None,
        }
    }

    fn err(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            accessible: false,
            resolved_path: None,
            entry_type: None,
            error_code: Some(code.to_owned()),
            message: Some(message.into()),
        }
    }
}

impl LocalFileOpenResult {
    fn ok(resolved_path: String) -> Self {
        Self {
            ok: true,
            resolved_path: Some(resolved_path),
            error_code: None,
            message: None,
        }
    }

    fn err(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            ok: false,
            resolved_path: None,
            error_code: Some(code.to_owned()),
            message: Some(message.into()),
        }
    }
}

fn has_windows_drive_prefix(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
}

fn has_uri_scheme(value: &str) -> bool {
    if has_windows_drive_prefix(value) {
        return false;
    }
    let Some((scheme, _)) = value.split_once(':') else {
        return false;
    };
    let mut bytes = scheme.bytes();
    matches!(bytes.next(), Some(first) if first.is_ascii_alphabetic())
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
}

pub fn normalize_local_path(raw: &str) -> Result<PathBuf, (&'static str, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(("invalid_path", "文件路径无效".to_owned()));
    }
    if trimmed.starts_with("\\\\") || trimmed.starts_with("//") {
        return Err((
            "remote_path",
            "远端电脑上的文件无法使用本机默认应用打开".to_owned(),
        ));
    }
    if trimmed.contains("://") {
        let parsed = url::Url::parse(trimmed)
            .map_err(|_| ("invalid_path", "文件路径无效".to_owned()))?;
        if parsed.scheme() != "file" {
            return Err((
                "remote_path",
                "仅支持使用默认应用打开本机文件".to_owned(),
            ));
        }
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err((
                "remote_path",
                "远端电脑上的文件无法使用本机默认应用打开".to_owned(),
            ));
        }
        if let Some(host) = parsed.host_str()
            && !host.is_empty()
            && !host.eq_ignore_ascii_case("localhost")
        {
            return Err((
                "remote_path",
                "远端电脑上的文件无法使用本机默认应用打开".to_owned(),
            ));
        }
        let path = parsed
            .to_file_path()
            .map_err(|_| ("invalid_path", "本地文件地址无效".to_owned()))?;
        if path.as_os_str().as_encoded_bytes().contains(&0) || !path.is_absolute() {
            return Err(("invalid_path", "仅支持打开本机绝对路径文件".to_owned()));
        }
        return Ok(path);
    }
    if has_uri_scheme(trimmed) {
        return Err((
            "remote_path",
            "仅支持使用默认应用打开本机文件".to_owned(),
        ));
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(("invalid_path", "仅支持打开本机绝对路径文件".to_owned()));
    }
    Ok(path)
}

pub fn probe(path: String) -> LocalFileProbeResult {
    probe_local_path(&path)
}

pub fn probe_local_path(raw: &str) -> LocalFileProbeResult {
    let candidate = match normalize_local_path(raw) {
        Ok(path) => path,
        Err((code, message)) => return LocalFileProbeResult::err(code, message),
    };
    let canonical = match fs::canonicalize(&candidate) {
        Ok(path) => path,
        Err(error) => {
            return match error.kind() {
                ErrorKind::NotFound => {
                    let dangling = fs::symlink_metadata(&candidate)
                        .map(|meta| meta.file_type().is_symlink())
                        .unwrap_or(false);
                    if dangling {
                        LocalFileProbeResult::err("not_found", "文件链接目标不存在或已失效")
                    } else {
                        LocalFileProbeResult::err("not_found", "本机找不到该文件")
                    }
                }
                ErrorKind::PermissionDenied => {
                    LocalFileProbeResult::err("permission_denied", "没有权限访问该文件")
                }
                _ => LocalFileProbeResult::err("io_error", format!("无法访问该文件：{error}")),
            };
        }
    };
    let meta = match fs::metadata(&canonical) {
        Ok(meta) => meta,
        Err(error) => {
            return match error.kind() {
                ErrorKind::NotFound => LocalFileProbeResult::err("not_found", "本机找不到该文件"),
                ErrorKind::PermissionDenied => {
                    LocalFileProbeResult::err("permission_denied", "没有权限访问该文件")
                }
                _ => LocalFileProbeResult::err("io_error", format!("无法访问该文件：{error}")),
            };
        }
    };
    let resolved_str = canonical.to_string_lossy().into_owned();
    if meta.is_file() {
        match File::open(&canonical) {
            Ok(_) => LocalFileProbeResult::ok(resolved_str, "file"),
            Err(error) if error.kind() == ErrorKind::PermissionDenied => {
                LocalFileProbeResult::err("permission_denied", "没有权限访问该文件")
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                LocalFileProbeResult::err("not_found", "本机找不到该文件")
            }
            Err(error) => LocalFileProbeResult::err("io_error", format!("无法读取该文件：{error}")),
        }
    } else if meta.is_dir() {
        match fs::read_dir(&canonical) {
            Ok(_) => LocalFileProbeResult::ok(resolved_str, "directory"),
            Err(error) if error.kind() == ErrorKind::PermissionDenied => {
                LocalFileProbeResult::err("permission_denied", "没有权限访问该文件夹")
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                LocalFileProbeResult::err("not_found", "本机找不到该文件夹")
            }
            Err(error) => {
                LocalFileProbeResult::err("io_error", format!("无法读取该文件夹：{error}"))
            }
        }
    } else {
        LocalFileProbeResult::err("unsupported_entry", "仅支持打开本机普通文件或文件夹")
    }
}

pub async fn open_with_default_app(path: String) -> LocalFileOpenResult {
    let (sender, receiver) = async_channel::bounded(1);
    let spawned = std::thread::Builder::new()
        .name("deepbot-local-file-open".into())
        .spawn(move || {
            let result = open_local_path_with(&path, launch_with_system_default);
            let _ = sender.send_blocking(result);
        });
    if let Err(error) = spawned {
        return LocalFileOpenResult::err(
            "launch_failed",
            format!("无法启动系统文件打开任务：{error}"),
        );
    }
    receiver.recv().await.unwrap_or_else(|_| {
        LocalFileOpenResult::err("launch_failed", "系统文件打开任务意外中断")
    })
}

fn open_local_path_with<F>(raw: &str, launcher: F) -> LocalFileOpenResult
where
    F: FnOnce(&Path) -> Result<(), (&'static str, String)>,
{
    let probed = probe_local_path(raw);
    if !probed.accessible {
        return LocalFileOpenResult {
            ok: false,
            resolved_path: None,
            error_code: probed.error_code.or_else(|| Some("invalid_path".to_owned())),
            message: probed.message.or_else(|| Some("无法访问该文件".to_owned())),
        };
    }
    let resolved = probed.resolved_path.unwrap_or_else(|| raw.trim().to_owned());
    match launcher(Path::new(&resolved)) {
        Ok(()) => LocalFileOpenResult::ok(resolved),
        Err((code, message)) => LocalFileOpenResult::err(code, message),
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn wait_for_launcher(
    mut child: std::process::Child,
    timeout: Duration,
    treat_running_as_launched: bool,
) -> Result<(), (&'static str, String)> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return if status.success() {
                    Ok(())
                } else {
                    Err((
                        "launch_failed",
                        "系统未能使用默认应用打开该文件，请检查默认应用设置".to_owned(),
                    ))
                };
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    if treat_running_as_launched {
                        return Ok(());
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err((
                        "launch_failed",
                        "系统未及时响应打开文件请求，请检查默认应用设置".to_owned(),
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => {
                return Err((
                    "launch_failed",
                    format!("等待系统默认应用响应失败：{error}"),
                ));
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn launch_with_system_default(path: &Path) -> Result<(), (&'static str, String)> {
    match Command::new("gio")
        .arg("open")
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => wait_for_launcher(child, Duration::from_secs(5), false),
        Err(error) if error.kind() == ErrorKind::NotFound => {
            let child = Command::new("xdg-open")
                .arg(path)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|fallback_err| {
                    if fallback_err.kind() == ErrorKind::NotFound {
                        ("launch_failed", "找不到系统文件打开器（gio / xdg-open）".to_owned())
                    } else {
                        ("launch_failed", format!("启动系统文件打开器失败：{fallback_err}"))
                    }
                })?;
            wait_for_launcher(child, Duration::from_millis(500), true)
        }
        Err(error) => Err(("launch_failed", format!("启动系统文件打开器失败：{error}"))),
    }
}

#[cfg(target_os = "macos")]
fn launch_with_system_default(path: &Path) -> Result<(), (&'static str, String)> {
    let child = Command::new("/usr/bin/open")
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| ("launch_failed", format!("启动系统文件打开器失败：{error}")))?;
    wait_for_launcher(child, Duration::from_secs(5), false)
}

#[cfg(target_os = "windows")]
fn launch_with_system_default(path: &Path) -> Result<(), (&'static str, String)> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null;

    #[link(name = "shell32")]
    unsafe extern "system" {
        fn ShellExecuteW(
            hwnd: *const std::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    const SW_SHOWNORMAL: i32 = 1;
    let operation: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
    let target: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let code = unsafe {
        ShellExecuteW(
            null(),
            operation.as_ptr(),
            target.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if code > 32 {
        return Ok(());
    }
    match code {
        2 | 3 => Err(("not_found", "本机找不到该文件".to_owned())),
        5 => Err(("permission_denied", "没有权限访问该文件".to_owned())),
        31 => Err((
            "launch_failed",
            "当前系统未配置打开此文件类型的默认应用".to_owned(),
        )),
        _ => Err((
            "launch_failed",
            format!("系统未能使用默认应用打开该文件（错误码 {code}）"),
        )),
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn launch_with_system_default(_path: &Path) -> Result<(), (&'static str, String)> {
    Err(("unavailable", "当前系统不支持使用默认应用打开本地文件".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::{normalize_local_path, open_local_path_with, probe_local_path};
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "deepbot-local-file-test-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn normalizes_local_paths_and_rejects_remote_or_relative_targets() {
        assert_eq!(
            normalize_local_path("file:///tmp/demo%20page.html").unwrap(),
            PathBuf::from("/tmp/demo page.html")
        );
        assert_eq!(
            normalize_local_path("file://localhost/tmp/report.pdf").unwrap(),
            PathBuf::from("/tmp/report.pdf")
        );
        assert_eq!(
            normalize_local_path("/tmp/plain.txt").unwrap(),
            PathBuf::from("/tmp/plain.txt")
        );

        assert_eq!(normalize_local_path("").unwrap_err().0, "invalid_path");
        assert_eq!(normalize_local_path("   ").unwrap_err().0, "invalid_path");
        assert_eq!(
            normalize_local_path("/tmp/bad\0.html").unwrap_err().0,
            "invalid_path"
        );
        assert_eq!(
            normalize_local_path("relative/index.html").unwrap_err().0,
            "invalid_path"
        );
        assert_eq!(
            normalize_local_path("file://other-host/share/report.html")
                .unwrap_err()
                .0,
            "remote_path"
        );
        assert_eq!(
            normalize_local_path("https://example.com/index.html")
                .unwrap_err()
                .0,
            "remote_path"
        );
        assert_eq!(
            normalize_local_path("\\\\fileserver\\share\\report.html")
                .unwrap_err()
                .0,
            "remote_path"
        );
    }

    #[test]
    fn probes_existing_files_directories_missing_paths_and_dangling_symlinks() {
        let dir = make_temp_dir("probe");
        let html = dir.join("demo page.html");
        fs::write(&html, "<!doctype html><h1>Hello</h1>").expect("write html");

        let ok_file = probe_local_path(html.to_str().unwrap());
        assert!(ok_file.accessible);
        assert_eq!(ok_file.entry_type.as_deref(), Some("file"));
        assert!(ok_file.resolved_path.as_deref().unwrap().ends_with("demo page.html"));

        let file_url = url::Url::from_file_path(&html).unwrap().to_string();
        let ok_url = probe_local_path(&file_url);
        assert!(ok_url.accessible);
        assert_eq!(ok_url.entry_type.as_deref(), Some("file"));

        let ok_dir = probe_local_path(dir.to_str().unwrap());
        assert!(ok_dir.accessible);
        assert_eq!(ok_dir.entry_type.as_deref(), Some("directory"));

        let missing = dir.join("missing.html");
        let missing_res = probe_local_path(missing.to_str().unwrap());
        assert!(!missing_res.accessible);
        assert_eq!(missing_res.error_code.as_deref(), Some("not_found"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::{PermissionsExt, symlink};
            let dangling = dir.join("dangling.html");
            symlink(&missing, &dangling).expect("create dangling symlink");
            let dangling_res = probe_local_path(dangling.to_str().unwrap());
            assert!(!dangling_res.accessible);
            assert_eq!(dangling_res.error_code.as_deref(), Some("not_found"));
            assert!(dangling_res.message.as_deref().unwrap().contains("失效"));

            if unsafe { libc::geteuid() } != 0 {
                let locked = dir.join("locked.txt");
                fs::write(&locked, "secret").expect("write locked");
                fs::set_permissions(&locked, fs::Permissions::from_mode(0o000))
                    .expect("chmod 000");
                let locked_res = probe_local_path(locked.to_str().unwrap());
                let _ = fs::set_permissions(&locked, fs::Permissions::from_mode(0o644));
                assert!(!locked_res.accessible);
                assert_eq!(locked_res.error_code.as_deref(), Some("permission_denied"));
            }
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_local_path_with_dispatches_canonical_path_and_propagates_errors() {
        let dir = make_temp_dir("open");
        let html = dir.join("report.html");
        fs::write(&html, "<html><body>ok</body></html>").expect("write html");
        let expected = fs::canonicalize(&html).expect("canonicalize");

        let mut launched: Option<PathBuf> = None;
        let ok = open_local_path_with(html.to_str().unwrap(), |target| {
            launched = Some(target.to_path_buf());
            Ok(())
        });
        assert!(ok.ok);
        assert_eq!(launched.as_deref(), Some(expected.as_path()));
        assert_eq!(
            ok.resolved_path.as_deref(),
            Some(expected.to_string_lossy().as_ref())
        );

        let failed = open_local_path_with(html.to_str().unwrap(), |_| {
            Err(("launch_failed", "找不到默认应用".to_owned()))
        });
        assert!(!failed.ok);
        assert_eq!(failed.error_code.as_deref(), Some("launch_failed"));
        assert_eq!(failed.message.as_deref(), Some("找不到默认应用"));

        let missing = dir.join("gone.html");
        let mut called_for_missing = false;
        let missing_res = open_local_path_with(missing.to_str().unwrap(), |_| {
            called_for_missing = true;
            Ok(())
        });
        assert!(!missing_res.ok);
        assert!(!called_for_missing);
        assert_eq!(missing_res.error_code.as_deref(), Some("not_found"));

        let _ = fs::remove_dir_all(&dir);
    }
}
