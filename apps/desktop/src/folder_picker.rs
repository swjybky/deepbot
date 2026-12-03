use std::path::PathBuf;

pub async fn pick(title: Option<String>) -> Result<Option<String>, String> {
    let dialog_title = title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("选择文件夹")
        .to_owned();
    let Some(path) = pick_path(dialog_title).await? else {
        return Ok(None);
    };
    path.into_os_string()
        .into_string()
        .map(Some)
        .map_err(|_| "所选目录路径包含不支持的字符".to_owned())
}

#[cfg(target_os = "linux")]
async fn pick_path(title: String) -> Result<Option<PathBuf>, String> {
    use gtk4::{DialogError, gio, prelude::*};

    crate::gtk_dialog::run_file_dialog(title, |dialog, parent, sender| {
        dialog.select_folder(parent, gio::Cancellable::NONE, move |result| {
            let selected = match result {
                Ok(file) => file
                    .path()
                    .map(Some)
                    .ok_or_else(|| "无法访问所选文件夹".to_owned()),
                Err(error) if error.matches(DialogError::Dismissed) => Ok(None),
                Err(error) => Err(error.to_string()),
            };
            let _ = sender.try_send(selected);
        });
    })
    .await
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
async fn pick_path(title: String) -> Result<Option<PathBuf>, String> {
    Ok(rfd::AsyncFileDialog::new()
        .set_title(&title)
        .pick_folder()
        .await
        .map(|folder| folder.path().to_path_buf()))
}
