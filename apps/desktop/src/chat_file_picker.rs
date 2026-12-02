use base64::{Engine, engine::general_purpose::STANDARD};
use nsh_core::prelude::JsObject;
use std::fs::{self, File};
use std::io::Read;
use std::path::PathBuf;

#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct PickedFile {
    pub name: String,
    pub data: String,
    pub size: u32,
}

pub async fn pick(limit: u32, byte_limit: u32) -> Result<Vec<PickedFile>, String> {
    load_files(pick_paths().await?, limit, byte_limit).await
}

pub async fn read_pasted(
    uris: Vec<String>,
    limit: u32,
    byte_limit: u32,
) -> Result<Vec<PickedFile>, String> {
    let paths = uris
        .iter()
        .map(|uri| pasted_file_path(uri).ok_or_else(|| "无法访问剪贴板中的附件文件".to_owned()))
        .collect::<Result<Vec<_>, _>>()?;
    load_files(paths, limit, byte_limit).await
}

fn pasted_file_path(uri: &str) -> Option<PathBuf> {
    if !uri.get(..7)?.eq_ignore_ascii_case("file://") {
        return None;
    }
    let path = url::Url::parse(uri).ok()?.to_file_path().ok()?;
    (path.is_absolute() && !path.as_os_str().as_encoded_bytes().contains(&0)).then_some(path)
}

async fn load_files(paths: Vec<PathBuf>, limit: u32, byte_limit: u32) -> Result<Vec<PickedFile>, String> {
    if paths.len() > limit as usize {
        return Err(format!("最多还能添加 {limit} 个文件"));
    }
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let (sender, receiver) = async_channel::bounded(1);
    std::thread::Builder::new()
        .name("deepbot-chat-files".into())
        .spawn(move || {
            let mut remaining = byte_limit.min(20 * 1024 * 1024);
            let files = paths.into_iter().map(|path| load_file(path, &mut remaining)).collect();
            let _ = sender.send_blocking(files);
        })
        .map_err(|error| error.to_string())?;
    receiver.recv().await.map_err(|error| error.to_string())?
}

fn load_file(path: PathBuf, remaining: &mut u32) -> Result<PickedFile, String> {
    let name = path.file_name().ok_or("找不到附件文件名")?.to_string_lossy().into_owned();
    let info = fs::metadata(&path).map_err(|_| format!("无法读取附件：{name}"))?;
    if !info.is_file() {
        return Err(format!("请选择普通文件：{name}"));
    }
    let too_large = "每条消息的文件合计不能超过 20 MiB";
    if info.len() > u64::from(*remaining) {
        return Err(too_large.into());
    }
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|file| file.take(u64::from(*remaining) + 1).read_to_end(&mut bytes))
        .map_err(|_| format!("无法读取附件：{name}"))?;
    let size = bytes.len() as u32;
    *remaining = remaining.checked_sub(size).ok_or(too_large)?;
    Ok(PickedFile { name, data: STANDARD.encode(bytes), size })
}

#[cfg(target_os = "linux")]
async fn pick_paths() -> Result<Vec<PathBuf>, String> {
    use gtk4::{DialogError, FileDialog, Window, gio, glib, prelude::*};

    let (sender, receiver) = async_channel::bounded(1);
    glib::idle_add_once(move || {
        let windows: Vec<_> = Window::list_toplevels()
            .into_iter()
            .filter_map(|widget| widget.downcast::<Window>().ok())
            .filter(|window| window.is_visible())
            .collect();
        let parent = windows.iter().find(|window| window.is_active()).or_else(|| windows.first());
        let dialog = FileDialog::builder().title("添加文件").modal(true).build();
        dialog.open_multiple(parent, gio::Cancellable::NONE, move |result| {
            let paths = match result {
                Ok(files) => (0..files.n_items())
                    .map(|index| {
                        files.item(index)
                            .and_then(|file| file.downcast::<gio::File>().ok())
                            .and_then(|file| file.path())
                            .ok_or_else(|| "无法访问选中的附件文件".into())
                    })
                    .collect(),
                Err(error) if error.matches(DialogError::Dismissed) => Ok(Vec::new()),
                Err(error) => Err(error.to_string()),
            };
            let _ = sender.try_send(paths);
        });
    });
    receiver.recv().await.map_err(|error| error.to_string())?
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
async fn pick_paths() -> Result<Vec<PathBuf>, String> {
    Ok(rfd::AsyncFileDialog::new()
        .set_title("添加文件")
        .pick_files()
        .await
        .unwrap_or_default()
        .iter()
        .map(|file| file.path().to_path_buf())
        .collect())
}
