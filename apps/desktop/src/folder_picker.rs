use std::path::PathBuf;

pub async fn pick(title: Option<String>) -> Result<Option<String>, String> {
    let dialog_title = normalize_title(title, "选择文件夹");
    let Some(path) = pick_path(dialog_title).await? else {
        return Ok(None);
    };
    path_to_string(path, "所选目录路径包含不支持的字符")
}

pub async fn pick_file(
    title: Option<String>,
    extensions: Option<Vec<String>>,
) -> Result<Option<String>, String> {
    let dialog_title = normalize_title(title, "选择文件");
    let exts: Vec<String> = extensions
        .unwrap_or_default()
        .into_iter()
        .map(|ext| ext.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|ext| !ext.is_empty())
        .collect();
    let Some(path) = pick_file_path(dialog_title, exts).await? else {
        return Ok(None);
    };
    path_to_string(path, "所选文件路径包含不支持的字符")
}

pub async fn save_file(
    title: Option<String>,
    default_name: Option<String>,
) -> Result<Option<String>, String> {
    let dialog_title = normalize_title(title, "下载到本地");
    let initial_name = default_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let Some(path) = save_file_path(dialog_title, initial_name).await? else {
        return Ok(None);
    };
    path_to_string(path, "所选保存路径包含不支持的字符")
}

fn normalize_title(title: Option<String>, fallback: &str) -> String {
    title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(fallback)
        .to_owned()
}

fn path_to_string(path: PathBuf, invalid_utf8_message: &str) -> Result<Option<String>, String> {
    path.into_os_string()
        .into_string()
        .map(Some)
        .map_err(|_| invalid_utf8_message.to_owned())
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

#[cfg(target_os = "linux")]
async fn pick_file_path(
    title: String,
    extensions: Vec<String>,
) -> Result<Option<PathBuf>, String> {
    use gtk4::{DialogError, FileFilter, gio, prelude::*};

    crate::gtk_dialog::run_file_dialog(title, move |dialog, parent, sender| {
        if !extensions.is_empty() {
            let filter = FileFilter::new();
            filter.set_name(Some(&format!(
                "支持的文件 ({})",
                extensions
                    .iter()
                    .map(|ext| format!("*.{ext}"))
                    .collect::<Vec<_>>()
                    .join(", ")
            )));
            for ext in &extensions {
                filter.add_suffix(ext);
            }
            let all_filter = FileFilter::new();
            all_filter.set_name(Some("全部文件"));
            all_filter.add_pattern("*");
            let filters = gio::ListStore::new::<FileFilter>();
            filters.append(&filter);
            filters.append(&all_filter);
            dialog.set_filters(Some(&filters));
            dialog.set_default_filter(Some(&filter));
        }
        dialog.open(parent, gio::Cancellable::NONE, move |result| {
            let selected = match result {
                Ok(file) => file
                    .path()
                    .map(Some)
                    .ok_or_else(|| "无法访问所选文件".to_owned()),
                Err(error) if error.matches(DialogError::Dismissed) => Ok(None),
                Err(error) => Err(error.to_string()),
            };
            let _ = sender.try_send(selected);
        });
    })
    .await
}

#[cfg(target_os = "linux")]
async fn save_file_path(
    title: String,
    default_name: Option<String>,
) -> Result<Option<PathBuf>, String> {
    use gtk4::{DialogError, gio, prelude::*};

    crate::gtk_dialog::run_file_dialog(title, move |dialog, parent, sender| {
        if let Some(name) = default_name.as_deref() {
            dialog.set_initial_name(Some(name));
        }
        dialog.save(parent, gio::Cancellable::NONE, move |result| {
            let selected = match result {
                Ok(file) => file
                    .path()
                    .map(Some)
                    .ok_or_else(|| "无法访问所选保存路径".to_owned()),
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

#[cfg(any(target_os = "macos", target_os = "windows"))]
async fn pick_file_path(
    title: String,
    extensions: Vec<String>,
) -> Result<Option<PathBuf>, String> {
    let mut dialog = rfd::AsyncFileDialog::new().set_title(&title);
    if !extensions.is_empty() {
        let refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
        dialog = dialog.add_filter("模型文件", &refs);
    }
    Ok(dialog
        .pick_file()
        .await
        .map(|file| file.path().to_path_buf()))
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
async fn save_file_path(
    title: String,
    default_name: Option<String>,
) -> Result<Option<PathBuf>, String> {
    let mut dialog = rfd::AsyncFileDialog::new().set_title(&title);
    if let Some(name) = default_name.as_deref() {
        dialog = dialog.set_file_name(name);
    }
    Ok(dialog
        .save_file()
        .await
        .map(|file| file.path().to_path_buf()))
}
