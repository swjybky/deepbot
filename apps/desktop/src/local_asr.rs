//! Local offline ASR for PC desktop hold-to-talk.
//!
//! Discovers Voice Space's locally downloaded GGUF models (e.g. `SenseVoiceSmall-Q8_0.gguf`),
//! validates manually chosen `.gguf` files or directories, and runs offline inference via
//! `transcribe.cpp` (`libtranscribe.so` / `.dylib` / `.dll`) dynamically loaded with `libloading`
//! from Voice Space or T3 Code's bundled `@transcribe-cpp` runtime.

use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::mem::{MaybeUninit, align_of, size_of};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use base64::Engine as _;
use nsh_core::prelude::JsObject;

const TARGET_SAMPLE_RATE: usize = 16_000;
const MAX_WAV_BYTES: usize = 4 * 1024 * 1024;
const MAX_TEXT_BYTES: usize = 100_000;
const MAX_GGUF_KV_COUNT: u64 = 4096;
const MAX_GGUF_STR_LEN: u64 = 1024 * 1024;
const MAX_GGUF_ARRAY_LEN: u64 = 2_000_000;
const SUPPORTED_ASR_ARCHS: &[&str] = &["sensevoice", "whisper", "parakeet", "moonshine", "canary"];
const RUN_PARAMS_LEGACY_SIZE: usize = 104;

#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct LocalVoiceModelCandidate {
    pub path: String,
    pub file_name: String,
    pub display_name: String,
    pub architecture: String,
    pub size_bytes: f64,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct LocalVoiceScanResult {
    pub models: Vec<LocalVoiceModelCandidate>,
    pub runtime_available: bool,
    pub runtime_path: Option<String>,
    pub runtime_detail: Option<String>,
    pub searched_dirs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct LocalVoiceModelInfo {
    pub valid: bool,
    pub resolved_path: Option<String>,
    pub file_name: Option<String>,
    pub display_name: Option<String>,
    pub architecture: Option<String>,
    pub size_bytes: Option<f64>,
    pub runtime_available: bool,
    pub runtime_path: Option<String>,
    pub error_code: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct LocalVoiceTestResult {
    pub ok: bool,
    pub resolved_path: Option<String>,
    pub display_name: Option<String>,
    pub architecture: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct LocalVoiceTranscribeResult {
    pub ok: bool,
    pub text: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct GgufMetadata {
    version: u32,
    architecture: Option<String>,
    name: Option<String>,
    variant: Option<String>,
    size_label: Option<String>,
}

fn runtime_lib_name() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "libtranscribe.dylib"
    }
    #[cfg(target_os = "windows")]
    {
        "transcribe.dll"
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        "libtranscribe.so"
    }
}

fn is_supported_arch(arch: &str) -> bool {
    let lower = arch.trim().to_ascii_lowercase();
    SUPPORTED_ASR_ARCHS.iter().any(|&item| item == lower)
}

fn push_unique_path(list: &mut Vec<PathBuf>, candidate: PathBuf) {
    if !candidate.as_os_str().is_empty() && !list.iter().any(|existing| existing == &candidate) {
        list.push(candidate);
    }
}

fn parse_transcribe_version(raw: &str) -> Option<(u32, u32, u32)> {
    let mut parts = raw.trim().split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn supports_transcribe_version(raw: &str) -> bool {
    matches!(
        parse_transcribe_version(raw),
        Some((0, minor @ 4..=6, patch)) if minor > 4 || patch >= 1
    )
}

fn t3code_resources_dir(install_root: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        install_root.join("Contents").join("Resources")
    }
    #[cfg(not(target_os = "macos"))]
    {
        install_root.join("resources")
    }
}

fn t3code_install_roots_in(parent: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(parent) else {
        return Vec::new();
    };
    let mut roots = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .filter(|path| {
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                return false;
            };
            let lower = name.to_ascii_lowercase();
            #[cfg(target_os = "macos")]
            {
                (lower.starts_with("t3 code") || lower == "t3code" || lower == "t3-code")
                    && lower.ends_with(".app")
            }
            #[cfg(not(target_os = "macos"))]
            {
                lower.starts_with("t3 code") || lower == "t3code" || lower == "t3-code"
            }
        })
        .collect::<Vec<_>>();
    roots.sort();
    roots
}

fn push_t3code_runtime_dirs(dirs: &mut Vec<PathBuf>, install_roots: &[PathBuf]) {
    for root in install_roots {
        let packages = t3code_resources_dir(root)
            .join("app.asar.unpacked")
            .join("node_modules")
            .join("@transcribe-cpp");
        let Ok(entries) = fs::read_dir(&packages) else {
            continue;
        };
        let mut lanes = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.is_dir() && path.join(runtime_lib_name()).is_file())
            .collect::<Vec<_>>();
        lanes.sort();
        for lane in lanes {
            push_unique_path(dirs, lane);
        }
    }
}

fn push_default_t3code_runtime_dirs(dirs: &mut Vec<PathBuf>) {
    #[cfg(target_os = "linux")]
    {
        let roots = t3code_install_roots_in(Path::new("/opt"));
        push_t3code_runtime_dirs(dirs, &roots);
        if let Some(home) = std::env::var_os("HOME") {
            let roots = t3code_install_roots_in(&PathBuf::from(home).join(".local").join("opt"));
            push_t3code_runtime_dirs(dirs, &roots);
        }
        let system_root = PathBuf::from("/usr/lib/t3code");
        if system_root.is_dir() {
            push_t3code_runtime_dirs(dirs, &[system_root]);
        }
    }
    #[cfg(target_os = "macos")]
    {
        let roots = t3code_install_roots_in(Path::new("/Applications"));
        push_t3code_runtime_dirs(dirs, &roots);
        if let Some(home) = std::env::var_os("HOME") {
            let roots = t3code_install_roots_in(&PathBuf::from(home).join("Applications"));
            push_t3code_runtime_dirs(dirs, &roots);
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA") {
            let roots = t3code_install_roots_in(&PathBuf::from(local_appdata).join("Programs"));
            push_t3code_runtime_dirs(dirs, &roots);
        }
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            let roots = t3code_install_roots_in(&PathBuf::from(pf));
            push_t3code_runtime_dirs(dirs, &roots);
        }
        if let Some(pf86) = std::env::var_os("ProgramFiles(x86)") {
            let roots = t3code_install_roots_in(&PathBuf::from(pf86));
            push_t3code_runtime_dirs(dirs, &roots);
        }
    }
}

fn default_voice_space_model_dirs() -> Vec<PathBuf> {
    if let Some(override_dir) = std::env::var_os("DEEPBOT_VOICE_SPACE_MODELS_DIR") {
        let s = override_dir.to_string_lossy();
        if s.trim().is_empty() {
            return Vec::new();
        }
        return vec![PathBuf::from(override_dir)];
    }

    let mut dirs = Vec::new();
    #[cfg(target_os = "linux")]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME") {
            let base = PathBuf::from(xdg);
            push_unique_path(&mut dirs, base.join("com.voicespace.desktop").join("models"));
            push_unique_path(&mut dirs, base.join("voice-space").join("models"));
        }
        if let Some(home) = std::env::var_os("HOME") {
            let share = PathBuf::from(home).join(".local").join("share");
            push_unique_path(&mut dirs, share.join("com.voicespace.desktop").join("models"));
            push_unique_path(&mut dirs, share.join("voice-space").join("models"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            let support = PathBuf::from(home).join("Library").join("Application Support");
            push_unique_path(&mut dirs, support.join("com.voicespace.desktop").join("models"));
            push_unique_path(&mut dirs, support.join("voice-space").join("models"));
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            let base = PathBuf::from(appdata);
            push_unique_path(&mut dirs, base.join("com.voicespace.desktop").join("models"));
            push_unique_path(&mut dirs, base.join("voice-space").join("models"));
        }
        if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(local_appdata);
            push_unique_path(&mut dirs, base.join("com.voicespace.desktop").join("models"));
        }
    }
    dirs
}

// Selecting a model authorizes reading data, never loading code next to it.
fn default_runtime_dirs() -> Vec<PathBuf> {
    if let Some(override_dir) = std::env::var_os("DEEPBOT_LOCAL_ASR_RUNTIME") {
        let s = override_dir.to_string_lossy();
        if s.trim().is_empty() {
            return Vec::new();
        }
        return vec![PathBuf::from(override_dir)];
    }

    let mut dirs = Vec::new();
    if let Some(vs_runtime) = std::env::var_os("VOICE_SPACE_LOCAL_ASR_RUNTIME") {
        let s = vs_runtime.to_string_lossy();
        if !s.trim().is_empty() {
            push_unique_path(&mut dirs, PathBuf::from(vs_runtime));
        }
    }

    #[cfg(target_os = "linux")]
    {
        push_unique_path(&mut dirs, PathBuf::from("/usr/lib/voice-space/local-asr"));
        push_unique_path(&mut dirs, PathBuf::from("/usr/local/lib/voice-space/local-asr"));
        if let Some(home) = std::env::var_os("HOME") {
            let h = PathBuf::from(home);
            push_unique_path(&mut dirs, h.join(".local").join("lib").join("voice-space").join("local-asr"));
            push_unique_path(&mut dirs, h.join(".local").join("share").join("com.voicespace.desktop").join("local-asr"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        push_unique_path(
            &mut dirs,
            PathBuf::from("/Applications/Voice Space.app/Contents/Resources/local-asr"),
        );
        if let Some(home) = std::env::var_os("HOME") {
            push_unique_path(
                &mut dirs,
                PathBuf::from(home).join("Applications/Voice Space.app/Contents/Resources/local-asr"),
            );
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA") {
            push_unique_path(&mut dirs, PathBuf::from(local_appdata).join("Voice Space").join("local-asr"));
        }
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            push_unique_path(&mut dirs, PathBuf::from(pf).join("Voice Space").join("local-asr"));
        }
    }
    push_default_t3code_runtime_dirs(&mut dirs);
    dirs
}

fn resolve_runtime_dir_from(candidates: &[PathBuf]) -> Result<PathBuf, String> {
    let lib_name = runtime_lib_name();
    for dir in candidates {
        if dir.is_file() {
            if dir.file_name().and_then(|n| n.to_str()) == Some(lib_name) {
                if let Some(parent) = dir.parent() {
                    return Ok(parent.to_path_buf());
                }
            }
            continue;
        }
        if dir.join(lib_name).is_file() {
            return Ok(dir.clone());
        }
    }
    Err(format!(
        "未检测到本地识别引擎（{lib_name}），请确认已安装 Voice Space 或 T3 Code，或通过 VOICE_SPACE_LOCAL_ASR_RUNTIME 指定引擎目录"
    ))
}

fn read_u32_le<R: Read>(r: &mut R) -> Result<u32, String> {
    let mut buf = [0_u8; 4];
    r.read_exact(&mut buf).map_err(|_| "模型文件头不完整".to_owned())?;
    Ok(u32::from_le_bytes(buf))
}

fn read_u64_le<R: Read>(r: &mut R) -> Result<u64, String> {
    let mut buf = [0_u8; 8];
    r.read_exact(&mut buf).map_err(|_| "模型文件头不完整".to_owned())?;
    Ok(u64::from_le_bytes(buf))
}

fn skip_exact<R: Read>(r: &mut R, mut remaining: u64) -> Result<(), String> {
    let mut scratch = [0_u8; 4096];
    while remaining > 0 {
        let take = remaining.min(scratch.len() as u64) as usize;
        r.read_exact(&mut scratch[..take])
            .map_err(|_| "模型文件头不完整".to_owned())?;
        remaining -= take as u64;
    }
    Ok(())
}

fn read_gguf_string<R: Read>(r: &mut R) -> Result<String, String> {
    let len = read_u64_le(r)?;
    if len > MAX_GGUF_STR_LEN {
        return Err("模型元数据字段长度异常".to_owned());
    }
    let mut buf = vec![0_u8; len as usize];
    r.read_exact(&mut buf).map_err(|_| "模型文件头不完整".to_owned())?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn skip_gguf_string<R: Read>(r: &mut R) -> Result<(), String> {
    let len = read_u64_le(r)?;
    if len > MAX_GGUF_STR_LEN {
        return Err("模型元数据字段长度异常".to_owned());
    }
    skip_exact(r, len)
}

fn fixed_gguf_value_size(vtype: u32) -> Option<u64> {
    match vtype {
        0 | 1 | 7 => Some(1),
        2 | 3 => Some(2),
        4 | 5 | 6 => Some(4),
        10 | 11 | 12 => Some(8),
        _ => None,
    }
}

fn skip_gguf_value<R: Read>(r: &mut R, vtype: u32, depth: u8) -> Result<(), String> {
    if depth > 4 {
        return Err("模型元数据嵌套层级过深".to_owned());
    }
    if let Some(sz) = fixed_gguf_value_size(vtype) {
        return skip_exact(r, sz);
    }
    match vtype {
        8 => skip_gguf_string(r),
        9 => {
            let elem_type = read_u32_le(r)?;
            let count = read_u64_le(r)?;
            if count > MAX_GGUF_ARRAY_LEN {
                return Err("模型元数据数组长度异常".to_owned());
            }
            if let Some(elem_sz) = fixed_gguf_value_size(elem_type) {
                let total = elem_sz
                    .checked_mul(count)
                    .ok_or_else(|| "模型元数据数组大小溢出".to_owned())?;
                skip_exact(r, total)
            } else {
                for _ in 0..count {
                    skip_gguf_value(r, elem_type, depth + 1)?;
                }
                Ok(())
            }
        }
        _ => Err("模型元数据包含未知字段类型".to_owned()),
    }
}

fn parse_gguf_metadata(path: &Path) -> Result<GgufMetadata, (&'static str, String)> {
    let file = File::open(path).map_err(|_| ("unreadable", "无法读取模型文件，请检查文件权限".to_owned()))?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut magic = [0_u8; 4];
    reader.read_exact(&mut magic).map_err(|_| {
        (
            "unsupported_format",
            "模型文件不完整或格式不受支持，仅支持 GGUF 语音识别模型".to_owned(),
        )
    })?;
    if &magic != b"GGUF" {
        return Err((
            "unsupported_format",
            "不支持的模型格式：仅支持 GGUF 语音识别模型（如 Voice Space 的 SenseVoiceSmall-Q8_0.gguf）".to_owned(),
        ));
    }
    let version = read_u32_le(&mut reader).map_err(|m| ("unsupported_format", m))?;
    if version < 2 || version > 3 {
        return Err((
            "unsupported_format",
            format!("不支持的 GGUF 版本（v{version}），仅支持 GGUF v2/v3"),
        ));
    }
    let _tensor_count = read_u64_le(&mut reader).map_err(|m| ("unsupported_format", m))?;
    let kv_count = read_u64_le(&mut reader).map_err(|m| ("unsupported_format", m))?;
    if kv_count > MAX_GGUF_KV_COUNT {
        return Err(("unsupported_format", "模型文件元数据数量异常，请确认文件未损坏".to_owned()));
    }

    let mut meta = GgufMetadata {
        version,
        ..Default::default()
    };

    for _ in 0..kv_count {
        let key = read_gguf_string(&mut reader).map_err(|m| ("unsupported_format", m))?;
        let vtype = read_u32_le(&mut reader).map_err(|m| ("unsupported_format", m))?;
        if vtype == 8 {
            match key.as_str() {
                "general.architecture" => {
                    meta.architecture = Some(read_gguf_string(&mut reader).map_err(|m| ("unsupported_format", m))?);
                }
                "general.name" => {
                    meta.name = Some(read_gguf_string(&mut reader).map_err(|m| ("unsupported_format", m))?);
                }
                "stt.variant" => {
                    meta.variant = Some(read_gguf_string(&mut reader).map_err(|m| ("unsupported_format", m))?);
                }
                "general.size_label" => {
                    meta.size_label = Some(read_gguf_string(&mut reader).map_err(|m| ("unsupported_format", m))?);
                }
                _ => {
                    skip_gguf_string(&mut reader).map_err(|m| ("unsupported_format", m))?;
                }
            }
        } else {
            skip_gguf_value(&mut reader, vtype, 0).map_err(|m| ("unsupported_format", m))?;
        }
        // Early stop once we have the primary identity fields so we never scan giant vocab arrays unnecessarily.
        if meta.architecture.is_some()
            && meta.name.is_some()
            && meta.variant.is_some()
            && meta.size_label.is_some()
        {
            break;
        }
    }

    Ok(meta)
}

fn display_name_for(path: &Path, meta: &GgufMetadata) -> String {
    if let Some(name) = meta.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        return name.to_owned();
    }
    if let Some(variant) = meta.variant.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        return variant.to_owned();
    }
    path.file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("本地语音模型")
        .to_owned()
}

fn scan_directory_for_models(dir: &Path, source: &str) -> Vec<LocalVoiceModelCandidate> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_gguf = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("gguf"));
        if !is_gguf {
            continue;
        }
        let Ok(meta) = parse_gguf_metadata(&path) else {
            continue;
        };
        let Some(arch) = meta.architecture.as_deref().map(str::trim) else {
            continue;
        };
        if !is_supported_arch(arch) {
            continue;
        }
        let size_bytes = fs::metadata(&path).map(|m| m.len() as f64).unwrap_or(0.0);
        let file_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        found.push(LocalVoiceModelCandidate {
            path: path.to_string_lossy().into_owned(),
            file_name,
            display_name: display_name_for(&path, &meta),
            architecture: arch.to_ascii_lowercase(),
            size_bytes,
            source: source.to_owned(),
        });
    }
    found.sort_by(|a, b| {
        let a_sv = a.architecture == "sensevoice";
        let b_sv = b.architecture == "sensevoice";
        b_sv.cmp(&a_sv)
            .then_with(|| a.file_name.to_ascii_lowercase().cmp(&b.file_name.to_ascii_lowercase()))
    });
    found
}

fn scan_models_in_dirs(dirs: &[PathBuf], runtime_dirs: &[PathBuf]) -> LocalVoiceScanResult {
    let mut models = Vec::new();
    let mut seen_paths = Vec::new();
    for dir in dirs {
        for item in scan_directory_for_models(dir, "voice-space") {
            let key = fs::canonicalize(&item.path)
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| item.path.clone());
            if !seen_paths.contains(&key) {
                seen_paths.push(key);
                models.push(item);
            }
        }
    }
    let runtime = resolve_runtime_dir_from(runtime_dirs);
    let (runtime_available, runtime_path, runtime_detail) = match runtime {
        Ok(dir) => (true, Some(dir.to_string_lossy().into_owned()), None),
        Err(detail) => (false, None, Some(detail)),
    };
    LocalVoiceScanResult {
        models,
        runtime_available,
        runtime_path,
        runtime_detail,
        searched_dirs: dirs.iter().map(|d| d.to_string_lossy().into_owned()).collect(),
    }
}

pub fn scan_models_sync() -> LocalVoiceScanResult {
    let dirs = default_voice_space_model_dirs();
    let runtime_dirs = default_runtime_dirs();
    scan_models_in_dirs(&dirs, &runtime_dirs)
}

fn invalid_model_info(
    error_code: &str,
    message: impl Into<String>,
    runtime_path: Option<String>,
) -> LocalVoiceModelInfo {
    LocalVoiceModelInfo {
        valid: false,
        resolved_path: None,
        file_name: None,
        display_name: None,
        architecture: None,
        size_bytes: None,
        runtime_available: runtime_path.is_some(),
        runtime_path,
        error_code: Some(error_code.to_owned()),
        message: message.into(),
    }
}

fn inspect_model_with_runtime_dirs(raw_path: &str, runtime_dirs_override: Option<&[PathBuf]>) -> LocalVoiceModelInfo {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return invalid_model_info("empty_path", "请先选择或填写本地语音模型路径", None);
    }
    if trimmed.contains('\0') {
        return invalid_model_info("invalid_path", "本地模型路径包含无效字符", None);
    }

    let input_path = PathBuf::from(trimmed);
    if !input_path.exists() {
        return invalid_model_info(
            "not_found",
            "本地模型路径不存在，请检查文件或目录是否已被移动或删除",
            None,
        );
    }

    let resolved_file = if input_path.is_dir() {
        let direct = scan_directory_for_models(&input_path, "manual");
        if let Some(first) = direct.into_iter().next() {
            PathBuf::from(first.path)
        } else {
            let nested_models = input_path.join("models");
            let nested = if nested_models.is_dir() {
                scan_directory_for_models(&nested_models, "manual")
            } else {
                Vec::new()
            };
            if let Some(first) = nested.into_iter().next() {
                PathBuf::from(first.path)
            } else {
                // Check if there are any .gguf files at all (maybe unsupported arch or corrupt) to give a sharper error.
                let has_any_gguf = fs::read_dir(&input_path)
                    .ok()
                    .into_iter()
                    .flatten()
                    .flatten()
                    .any(|e| {
                        e.path()
                            .extension()
                            .and_then(|s| s.to_str())
                            .is_some_and(|ext| ext.eq_ignore_ascii_case("gguf"))
                    });
                if has_any_gguf {
                    return invalid_model_info(
                        "unsupported_format",
                        "所选目录中的 GGUF 文件不是受支持的语音识别模型",
                        None,
                    );
                }
                return invalid_model_info(
                    "dir_empty",
                    "所选目录中未找到 .gguf 本地语音模型文件",
                    None,
                );
            }
        }
    } else if input_path.is_file() {
        input_path
    } else {
        return invalid_model_info("invalid_path", "所选路径既不是模型文件也不是目录", None);
    };

    let meta = match parse_gguf_metadata(&resolved_file) {
        Ok(meta) => meta,
        Err((code, msg)) => return invalid_model_info(code, msg, None),
    };

    let Some(arch) = meta
        .architecture
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return invalid_model_info(
            "unsupported_arch",
            "该 GGUF 文件缺少模型架构信息，无法作为语音识别模型使用",
            None,
        );
    };
    if !is_supported_arch(arch) {
        return invalid_model_info(
            "unsupported_arch",
            format!("该 GGUF 模型架构（{arch}）不是受支持的语音识别模型，请选择 SenseVoice / Whisper 等 ASR 模型"),
            None,
        );
    }

    let file_name = resolved_file
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let display_name = display_name_for(&resolved_file, &meta);
    let size_bytes = fs::metadata(&resolved_file).map(|m| m.len() as f64).unwrap_or(0.0);
    let resolved_str = resolved_file.to_string_lossy().into_owned();

    let runtime_res = match runtime_dirs_override {
        Some(dirs) => resolve_runtime_dir_from(dirs),
        None => resolve_runtime_dir_from(&default_runtime_dirs()),
    };

    match runtime_res {
        Ok(rt_dir) => LocalVoiceModelInfo {
            valid: true,
            resolved_path: Some(resolved_str),
            file_name: Some(file_name),
            display_name: Some(display_name.clone()),
            architecture: Some(arch.to_ascii_lowercase()),
            size_bytes: Some(size_bytes),
            runtime_available: true,
            runtime_path: Some(rt_dir.to_string_lossy().into_owned()),
            error_code: None,
            message: format!("已就绪：{display_name}（{arch}）"),
        },
        Err(rt_err) => LocalVoiceModelInfo {
            valid: false,
            resolved_path: Some(resolved_str),
            file_name: Some(file_name),
            display_name: Some(display_name),
            architecture: Some(arch.to_ascii_lowercase()),
            size_bytes: Some(size_bytes),
            runtime_available: false,
            runtime_path: None,
            error_code: Some("runtime_missing".to_owned()),
            message: rt_err,
        },
    }
}

pub fn inspect_model_sync(raw_path: &str) -> LocalVoiceModelInfo {
    inspect_model_with_runtime_dirs(raw_path, None)
}

// ---------- WAV decoding & 16 kHz resampling ----------

fn decode_strict_wav_base64(wav_base64: &str) -> Result<Vec<u8>, String> {
    let trimmed = wav_base64.trim();
    if trimmed.is_empty() {
        return Err("录音数据为空，请重试".to_owned());
    }
    let estimated = (trimmed.len() / 4).saturating_mul(3);
    if estimated > MAX_WAV_BYTES + 3 {
        return Err("录音体积超出 4 MiB 上限，请缩短后重试".to_owned());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|_| "录音音频编码无效".to_owned())?;
    if bytes.len() > MAX_WAV_BYTES {
        return Err("录音体积超出 4 MiB 上限，请缩短后重试".to_owned());
    }
    Ok(bytes)
}

pub(crate) fn decode_wav_bytes_to_16k_f32(bytes: &[u8]) -> Result<Vec<f32>, String> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("录音音频格式无效，仅支持标准 WAV 音频".to_owned());
    }

    let mut pos = 12_usize;
    let mut audio_format: Option<u16> = None;
    let mut channels: Option<u16> = None;
    let mut sample_rate: Option<u32> = None;
    let mut bits_per_sample: Option<u16> = None;
    let mut data_slice: Option<&[u8]> = None;

    while pos + 8 <= bytes.len() {
        let chunk_id = &bytes[pos..pos + 4];
        let chunk_size = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        pos += 8;
        let end = pos.saturating_add(chunk_size).min(bytes.len());
        let body = &bytes[pos..end];
        if chunk_id == b"fmt " && body.len() >= 16 {
            audio_format = Some(u16::from_le_bytes([body[0], body[1]]));
            channels = Some(u16::from_le_bytes([body[2], body[3]]));
            sample_rate = Some(u32::from_le_bytes([body[4], body[5], body[6], body[7]]));
            bits_per_sample = Some(u16::from_le_bytes([body[14], body[15]]));
        } else if chunk_id == b"data" {
            data_slice = Some(body);
        }
        pos = end + (chunk_size & 1);
    }

    let fmt = audio_format.ok_or_else(|| "WAV 文件缺少音频格式头".to_owned())?;
    let ch = channels.ok_or_else(|| "WAV 文件缺少声道信息".to_owned())? as usize;
    let rate = sample_rate.ok_or_else(|| "WAV 文件缺少采样率信息".to_owned())?;
    let bps = bits_per_sample.ok_or_else(|| "WAV 文件缺少位深信息".to_owned())?;
    let data = data_slice.ok_or_else(|| "WAV 文件缺少音频数据".to_owned())?;

    if fmt != 1 || bps != 16 || ch == 0 || ch > 8 {
        return Err("仅支持 16-bit PCM 格式的 WAV 音频".to_owned());
    }
    if !(8_000..=192_000).contains(&rate) {
        return Err("WAV 采样率不受本地识别支持".to_owned());
    }
    let frame_bytes = ch * 2;
    let frame_count = data.len() / frame_bytes;
    if frame_count == 0 {
        return Err("录音音频数据为空，请重试".to_owned());
    }

    let inv_ch = 1.0_f32 / ch as f32;
    let mut mono = Vec::with_capacity(frame_count);
    for frame in data.chunks_exact(frame_bytes) {
        let mut sum = 0.0_f32;
        for sample in frame.chunks_exact(2) {
            sum += i16::from_le_bytes([sample[0], sample[1]]) as f32 / 32768.0;
        }
        mono.push((sum * inv_ch).clamp(-1.0, 1.0));
    }

    if rate as usize == TARGET_SAMPLE_RATE {
        return Ok(mono);
    }

    let out_len = ((mono.len() as u64).saturating_mul(TARGET_SAMPLE_RATE as u64) / rate as u64) as usize;
    if out_len == 0 {
        return Err("录音过短，无法识别".to_owned());
    }
    let step = rate as f64 / TARGET_SAMPLE_RATE as f64;
    let mut resampled = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = i as f64 * step;
        let idx = (pos.floor() as usize).min(mono.len() - 1);
        let next = (idx + 1).min(mono.len() - 1);
        let frac = (pos - idx as f64) as f32;
        let s = mono[idx] + (mono[next] - mono[idx]) * frac;
        resampled.push(s.clamp(-1.0, 1.0));
    }
    Ok(resampled)
}

// SenseVoice accepts at most 30 seconds per inference; split on the quietest 250ms boundary in [24s, 30s].
fn split_ranges(samples: &[f32]) -> Vec<Range<usize>> {
    let limit = 30 * TARGET_SAMPLE_RATE;
    let window = TARGET_SAMPLE_RATE / 4;
    let mut ranges = Vec::new();
    let mut start = 0;
    while samples.len().saturating_sub(start) > limit {
        let search = start + 24 * TARGET_SAMPLE_RATE;
        let end = start + limit;
        let mut best = end;
        let mut best_energy = f64::INFINITY;
        for boundary in (search..=end - window).step_by(window) {
            let energy: f64 = samples[boundary..boundary + window]
                .iter()
                .map(|&v| (v as f64) * (v as f64))
                .sum();
            if energy < best_energy {
                best_energy = energy;
                best = boundary + window / 2;
            }
        }
        ranges.push(start..best);
        start = best;
    }
    if start < samples.len() {
        ranges.push(start..samples.len());
    }
    ranges
}

fn append_text(output: &mut String, text: &str) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    if output
        .chars()
        .last()
        .is_some_and(|c| c.is_ascii_alphanumeric())
        && text
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
    {
        output.push(' ');
    }
    output.push_str(text);
}

// ---------- Dynamic transcribe.cpp C ABI v0.4.1 ----------

#[repr(C)]
struct RunParams {
    size: u64,
    task: c_int,
    timestamps: c_int,
    pnc: c_int,
    itn: c_int,
    diarize: c_int,
    language: *const c_char,
    target_language: *const c_char,
    keep_special_tags: bool,
    family: *const c_void,
    spec_k_drafts: i32,
    vocabulary: *const *const c_char,
    n_vocabulary: i32,
    prompt: *const c_char,
    prefix: *const c_char,
    // Appended by transcribe.cpp 0.6.0; 0.4.x/0.5.x read only the 104-byte prefix.
    transcript_style: c_int,
}

type SessionPtr = *mut c_void;
type OpenFn = unsafe extern "C" fn(*const c_char, *const c_void, *const c_void, *mut SessionPtr) -> c_int;
type RunFn = unsafe extern "C" fn(SessionPtr, *const f32, c_int, *const RunParams) -> c_int;
type CloseFn = unsafe extern "C" fn(SessionPtr);
type FullTextFn = unsafe extern "C" fn(SessionPtr) -> *const c_char;
type InitParamsFn = unsafe extern "C" fn(*mut RunParams);

struct Transcriber {
    _library: libloading::Library,
    session: SessionPtr,
    run: RunFn,
    close: CloseFn,
    full_text: FullTextFn,
    init_params: InitParamsFn,
    architecture: String,
}

// SAFETY: Transcriber is stored behind a Mutex and never accessed concurrently across threads.
unsafe impl Send for Transcriber {}

impl Transcriber {
    fn open(model: &Path, runtime_dir: &Path) -> Result<Self, String> {
        let library_path = runtime_dir.join(runtime_lib_name());
        let model_cstr = CString::new(model.as_os_str().as_encoded_bytes())
            .map_err(|_| "模型路径包含无效字符".to_owned())?;
        let library = unsafe { libloading::Library::new(&library_path) }
            .map_err(|err| format!("无法加载本地识别引擎：{}（{err}）", library_path.display()))?;

        unsafe {
            let log: libloading::Symbol<unsafe extern "C" fn(*const c_void, *mut c_void)> = library
                .get(b"transcribe_log_set\0")
                .map_err(|_| "本地识别引擎接口不兼容".to_owned())?;
            log(std::ptr::null(), std::ptr::null_mut());

            let version_fn: libloading::Symbol<unsafe extern "C" fn() -> *const c_char> = library
                .get(b"transcribe_version\0")
                .map_err(|_| "本地识别引擎接口不兼容".to_owned())?;
            let version_ptr = version_fn();
            let raw_version = if version_ptr.is_null() {
                String::new()
            } else {
                CStr::from_ptr(version_ptr).to_string_lossy().into_owned()
            };
            if !supports_transcribe_version(&raw_version) {
                return Err(format!(
                    "本地识别引擎版本不兼容（当前 {raw_version}，需要 transcribe.cpp 0.4.1–0.6.x）"
                ));
            }
            let (_, minor, _) = parse_transcribe_version(&raw_version).expect("supported version parses");

            let abi_size: libloading::Symbol<unsafe extern "C" fn(c_int) -> usize> = library
                .get(b"transcribe_abi_struct_size\0")
                .map_err(|_| "本地识别引擎接口不兼容".to_owned())?;
            let abi_align: libloading::Symbol<unsafe extern "C" fn(c_int) -> usize> = library
                .get(b"transcribe_abi_struct_align\0")
                .map_err(|_| "本地识别引擎接口不兼容".to_owned())?;
            let expected_size = if minor >= 6 {
                size_of::<RunParams>()
            } else {
                RUN_PARAMS_LEGACY_SIZE
            };
            if abi_size(2) != expected_size || abi_align(2) != align_of::<RunParams>() {
                return Err("本地识别引擎 ABI 布局不兼容".to_owned());
            }

            let init_backends: libloading::Symbol<unsafe extern "C" fn() -> c_int> = library
                .get(b"transcribe_init_backends_default\0")
                .map_err(|_| "本地识别引擎接口不兼容".to_owned())?;
            if init_backends() != 0 {
                return Err("本地识别计算设备初始化失败".to_owned());
            }

            let open: OpenFn = *library
                .get(b"transcribe_open\0")
                .map_err(|_| "本地识别引擎接口不兼容".to_owned())?;
            let run: RunFn = *library
                .get(b"transcribe_run\0")
                .map_err(|_| "本地识别引擎接口不兼容".to_owned())?;
            let close: CloseFn = *library
                .get(b"transcribe_close\0")
                .map_err(|_| "本地识别引擎接口不兼容".to_owned())?;
            let full_text: FullTextFn = *library
                .get(b"transcribe_full_text\0")
                .map_err(|_| "本地识别引擎接口不兼容".to_owned())?;
            let init_params: InitParamsFn = *library
                .get(b"transcribe_run_params_init\0")
                .map_err(|_| "本地识别引擎接口不兼容".to_owned())?;
            let get_model: unsafe extern "C" fn(SessionPtr) -> *const c_void = *library
                .get(b"transcribe_get_model\0")
                .map_err(|_| "本地识别引擎接口不兼容".to_owned())?;
            let arch_fn: unsafe extern "C" fn(*const c_void) -> *const c_char = *library
                .get(b"transcribe_model_arch_string\0")
                .map_err(|_| "本地识别引擎接口不兼容".to_owned())?;

            let mut session = std::ptr::null_mut();
            if open(model_cstr.as_ptr(), std::ptr::null(), std::ptr::null(), &mut session) != 0
                || session.is_null()
            {
                return Err("无法加载本地语音模型，请检查模型文件是否完整或受引擎支持".to_owned());
            }

            let arch_ptr = arch_fn(get_model(session));
            let architecture = if arch_ptr.is_null() {
                String::new()
            } else {
                CStr::from_ptr(arch_ptr).to_string_lossy().into_owned()
            };
            if !is_supported_arch(&architecture) {
                close(session);
                return Err(format!("不支持的本地语音模型架构：{architecture}"));
            }

            Ok(Self {
                _library: library,
                session,
                run,
                close,
                full_text,
                init_params,
                architecture,
            })
        }
    }

    fn transcribe_chunk(&mut self, samples: &[f32], language: &str) -> Result<String, String> {
        let lang_cstr = match language.trim() {
            "zh" => Some(CString::new("zh").unwrap()),
            "en" => Some(CString::new("en").unwrap()),
            _ => None,
        };
        let mut params = MaybeUninit::<RunParams>::zeroed();
        unsafe {
            (self.init_params)(params.as_mut_ptr());
            let mut params = params.assume_init();
            if let Some(ref lang) = lang_cstr {
                params.language = lang.as_ptr();
            } else {
                params.language = std::ptr::null();
            }
            if (self.run)(self.session, samples.as_ptr(), samples.len() as c_int, &params) != 0 {
                return Err("本地语音模型识别失败，请重试".to_owned());
            }
            let ptr = (self.full_text)(self.session);
            if ptr.is_null() {
                return Ok(String::new());
            }
            let text = CStr::from_ptr(ptr).to_string_lossy().into_owned();
            if text.len() > MAX_TEXT_BYTES {
                return Err("识别文字超过上限".to_owned());
            }
            Ok(text)
        }
    }

    fn transcribe_samples(&mut self, samples: &[f32], language: &str) -> Result<String, String> {
        let mut output = String::new();
        for range in split_ranges(samples) {
            let part = self.transcribe_chunk(&samples[range], language)?;
            append_text(&mut output, &part);
            if output.len() > MAX_TEXT_BYTES {
                return Err("识别文字超过上限".to_owned());
            }
        }
        Ok(output)
    }
}

impl Drop for Transcriber {
    fn drop(&mut self) {
        // Drop runs before struct fields, so `_library` is guaranteed alive while closing the session.
        unsafe { (self.close)(self.session) };
    }
}

struct CachedTranscriber {
    model_key: PathBuf,
    runtime_key: PathBuf,
    transcriber: Transcriber,
}

static ENGINE_CACHE: OnceLock<Mutex<Option<CachedTranscriber>>> = OnceLock::new();

fn with_transcriber<T, F>(model: &Path, runtime_dir: &Path, f: F) -> Result<T, String>
where
    F: FnOnce(&mut Transcriber) -> Result<T, String>,
{
    let model_key = fs::canonicalize(model).unwrap_or_else(|_| model.to_path_buf());
    let runtime_key = fs::canonicalize(runtime_dir).unwrap_or_else(|_| runtime_dir.to_path_buf());
    let cache = ENGINE_CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = cache
        .lock()
        .map_err(|_| "本地识别引擎状态异常，请重试".to_owned())?;

    let needs_reload = match guard.as_ref() {
        Some(cached) => cached.model_key != model_key || cached.runtime_key != runtime_key,
        None => true,
    };

    if needs_reload {
        // Explicitly release the previous model session before loading a new one to avoid peak RAM spikes.
        *guard = None;
        let transcriber = Transcriber::open(&model_key, &runtime_key)?;
        *guard = Some(CachedTranscriber {
            model_key,
            runtime_key,
            transcriber,
        });
    }

    let cached = guard.as_mut().expect("cached transcriber initialized");
    f(&mut cached.transcriber)
}

pub fn test_model_sync(raw_path: &str, language: &str) -> LocalVoiceTestResult {
    let info = inspect_model_sync(raw_path);
    if !info.valid {
        return LocalVoiceTestResult {
            ok: false,
            resolved_path: info.resolved_path,
            display_name: info.display_name,
            architecture: info.architecture,
            message: info.message,
        };
    }
    let resolved_path = info.resolved_path.clone().unwrap_or_default();
    let runtime_path = info.runtime_path.clone().unwrap_or_default();
    let display_name = info.display_name.clone().unwrap_or_else(|| "本地模型".to_owned());
    let silence = vec![0.0_f32; TARGET_SAMPLE_RATE];

    match with_transcriber(Path::new(&resolved_path), Path::new(&runtime_path), |t| {
        let _ = t.transcribe_samples(&silence, language)?;
        Ok(t.architecture.clone())
    }) {
        Ok(arch) => LocalVoiceTestResult {
            ok: true,
            resolved_path: Some(resolved_path),
            display_name: Some(display_name.clone()),
            architecture: Some(arch),
            message: format!("本地模型就绪（{display_name}），离线识别测试通过"),
        },
        Err(err) => LocalVoiceTestResult {
            ok: false,
            resolved_path: Some(resolved_path),
            display_name: Some(display_name),
            architecture: info.architecture,
            message: err,
        },
    }
}

pub fn transcribe_local_sync(raw_path: &str, wav_base64: &str, language: &str) -> LocalVoiceTranscribeResult {
    let info = inspect_model_sync(raw_path);
    if !info.valid {
        return LocalVoiceTranscribeResult {
            ok: false,
            text: None,
            message: Some(info.message),
        };
    }
    let wav_bytes = match decode_strict_wav_base64(wav_base64) {
        Ok(bytes) => bytes,
        Err(err) => {
            return LocalVoiceTranscribeResult {
                ok: false,
                text: None,
                message: Some(err),
            };
        }
    };
    let samples = match decode_wav_bytes_to_16k_f32(&wav_bytes) {
        Ok(samples) => samples,
        Err(err) => {
            return LocalVoiceTranscribeResult {
                ok: false,
                text: None,
                message: Some(err),
            };
        }
    };
    let resolved_path = info.resolved_path.unwrap_or_default();
    let runtime_path = info.runtime_path.unwrap_or_default();

    match with_transcriber(Path::new(&resolved_path), Path::new(&runtime_path), |t| {
        t.transcribe_samples(&samples, language)
    }) {
        Ok(text) => LocalVoiceTranscribeResult {
            ok: true,
            text: Some(text.trim().to_owned()),
            message: None,
        },
        Err(err) => LocalVoiceTranscribeResult {
            ok: false,
            text: None,
            message: Some(err),
        },
    }
}

async fn run_blocking<T, F>(thread_name: &'static str, job: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let (tx, rx) = async_channel::bounded(1);
    std::thread::Builder::new()
        .name(thread_name.into())
        .spawn(move || {
            let _ = tx.send_blocking(job());
        })
        .map_err(|err| format!("无法启动本地识别线程：{err}"))?;
    rx.recv()
        .await
        .map_err(|_| "本地识别线程异常终止".to_owned())
}

pub async fn scan_models() -> LocalVoiceScanResult {
    run_blocking("deepbot-local-asr-scan", scan_models_sync)
        .await
        .unwrap_or_else(|err| LocalVoiceScanResult {
            models: Vec::new(),
            runtime_available: false,
            runtime_path: None,
            runtime_detail: Some(err),
            searched_dirs: Vec::new(),
        })
}

pub async fn inspect_model(path: String) -> LocalVoiceModelInfo {
    run_blocking("deepbot-local-asr-inspect", move || inspect_model_sync(&path))
        .await
        .unwrap_or_else(|err| invalid_model_info("internal_error", err, None))
}

pub async fn test_model(path: String, language: String) -> LocalVoiceTestResult {
    run_blocking("deepbot-local-asr-test", move || test_model_sync(&path, &language))
        .await
        .unwrap_or_else(|err| LocalVoiceTestResult {
            ok: false,
            resolved_path: None,
            display_name: None,
            architecture: None,
            message: err,
        })
}

pub async fn transcribe_local(
    path: String,
    wav_base64: String,
    language: String,
) -> LocalVoiceTranscribeResult {
    run_blocking("deepbot-local-asr-run", move || {
        transcribe_local_sync(&path, &wav_base64, &language)
    })
    .await
    .unwrap_or_else(|err| LocalVoiceTranscribeResult {
        ok: false,
        text: None,
        message: Some(err),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "deepbot-local-asr-test-{label}-{}-{stamp}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_synthetic_gguf(path: &Path, kvs: &[(&str, &str)]) {
        let mut buf = Vec::new();
        buf.extend_from_slice(b"GGUF");
        buf.extend_from_slice(&3_u32.to_le_bytes()); // version 3
        buf.extend_from_slice(&0_u64.to_le_bytes()); // tensor_count
        buf.extend_from_slice(&(kvs.len() as u64).to_le_bytes()); // kv_count
        for (k, v) in kvs {
            buf.extend_from_slice(&(k.len() as u64).to_le_bytes());
            buf.extend_from_slice(k.as_bytes());
            buf.extend_from_slice(&8_u32.to_le_bytes()); // GGUF_TYPE_STRING
            buf.extend_from_slice(&(v.len() as u64).to_le_bytes());
            buf.extend_from_slice(v.as_bytes());
        }
        fs::write(path, buf).unwrap();
    }

    fn create_fake_runtime(dir: &Path) -> PathBuf {
        let rt = dir.join("fake-runtime");
        fs::create_dir_all(&rt).unwrap();
        fs::write(rt.join(runtime_lib_name()), b"stub").unwrap();
        rt
    }

    fn make_pcm_wav(sample_rate: u32, channels: u16, pcm_samples: &[i16], extra_list_chunk: bool) -> Vec<u8> {
        let mut data = Vec::with_capacity(pcm_samples.len() * 2);
        for &s in pcm_samples {
            data.extend_from_slice(&s.to_le_bytes());
        }
        let mut body = Vec::new();
        body.extend_from_slice(b"WAVE");
        body.extend_from_slice(b"fmt ");
        body.extend_from_slice(&16_u32.to_le_bytes());
        body.extend_from_slice(&1_u16.to_le_bytes()); // PCM
        body.extend_from_slice(&channels.to_le_bytes());
        body.extend_from_slice(&sample_rate.to_le_bytes());
        let byte_rate = sample_rate * (channels as u32) * 2;
        body.extend_from_slice(&byte_rate.to_le_bytes());
        body.extend_from_slice(&(channels * 2).to_le_bytes());
        body.extend_from_slice(&16_u16.to_le_bytes());
        if extra_list_chunk {
            body.extend_from_slice(b"LIST");
            body.extend_from_slice(&4_u32.to_le_bytes());
            body.extend_from_slice(b"INFO");
        }
        body.extend_from_slice(b"data");
        body.extend_from_slice(&(data.len() as u32).to_le_bytes());
        body.extend_from_slice(&data);

        let mut wav = Vec::with_capacity(8 + body.len());
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(body.len() as u32).to_le_bytes());
        wav.extend_from_slice(&body);
        wav
    }

    #[test]
    fn accepts_transcribe_041_through_06_and_checks_run_params_size() {
        assert!(supports_transcribe_version("0.4.1"));
        assert!(supports_transcribe_version("0.5.2"));
        assert!(supports_transcribe_version("0.6.0"));
        assert!(!supports_transcribe_version("0.4.0"));
        assert!(!supports_transcribe_version("0.7.0"));
        assert!(!supports_transcribe_version("0.6.0-dev"));
        assert!(!supports_transcribe_version(""));
        assert_eq!(RUN_PARAMS_LEGACY_SIZE, 104);
        assert_eq!(size_of::<RunParams>(), 112);
        assert_eq!(align_of::<RunParams>(), 8);
    }

    #[test]
    fn discovers_t3code_bundled_runtime_lanes() {
        let dir = make_temp_dir("t3-runtime");
        let root = dir.join(if cfg!(target_os = "macos") {
            "T3 Code (Nightly).app"
        } else {
            "T3 Code (Nightly)"
        });
        let lane = t3code_resources_dir(&root)
            .join("app.asar.unpacked")
            .join("node_modules")
            .join("@transcribe-cpp")
            .join("linux-x64-cpu-vulkan");
        fs::create_dir_all(&lane).unwrap();
        fs::write(lane.join(runtime_lib_name()), b"stub").unwrap();
        fs::create_dir_all(dir.join("Unrelated App")).unwrap();

        let roots = t3code_install_roots_in(&dir);
        assert_eq!(roots, vec![root]);
        let mut runtime_dirs = Vec::new();
        push_t3code_runtime_dirs(&mut runtime_dirs, &roots);
        assert_eq!(runtime_dirs, vec![lane.clone()]);
        assert_eq!(resolve_runtime_dir_from(&runtime_dirs).unwrap(), lane);

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn scans_voice_space_models_and_prioritizes_sensevoice() {
        let dir = make_temp_dir("scan");
        let models_dir = dir.join("models");
        fs::create_dir_all(&models_dir).unwrap();
        write_synthetic_gguf(
            &models_dir.join("whisper-small.gguf"),
            &[
                ("general.architecture", "whisper"),
                ("general.name", "Whisper Small"),
            ],
        );
        write_synthetic_gguf(
            &models_dir.join("SenseVoiceSmall-Q8_0.gguf"),
            &[
                ("general.architecture", "sensevoice"),
                ("general.name", "SenseVoice Small"),
                ("stt.variant", "sensevoice-small"),
            ],
        );
        // Non-ASR LLM GGUF and corrupt GGUF must be skipped.
        write_synthetic_gguf(
            &models_dir.join("qwen-llm.gguf"),
            &[("general.architecture", "qwen2"), ("general.name", "Qwen 2")],
        );
        fs::write(models_dir.join("broken.gguf"), b"NOT_GGUF").unwrap();
        fs::write(models_dir.join("readme.txt"), b"hello").unwrap();

        let rt = create_fake_runtime(&dir);
        let result = scan_models_in_dirs(&[models_dir.clone()], &[rt.clone()]);
        assert_eq!(result.models.len(), 2);
        assert_eq!(result.models[0].architecture, "sensevoice");
        assert_eq!(result.models[0].display_name, "SenseVoice Small");
        assert_eq!(result.models[1].architecture, "whisper");
        assert!(result.runtime_available);
        assert_eq!(result.runtime_path.as_deref(), Some(rt.to_string_lossy().as_ref()));

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn model_selection_does_not_change_runtime_discovery() {
        let dir = make_temp_dir("runtime-source");
        let model_dir = create_fake_runtime(&dir);
        let model = model_dir.join("voice.gguf");
        write_synthetic_gguf(&model, &[("general.architecture", "sensevoice")]);
        let info = inspect_model_sync(&model.to_string_lossy());
        let expected = resolve_runtime_dir_from(&default_runtime_dirs()).ok();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(info.runtime_path.map(PathBuf::from), expected);
    }

    #[test]
    fn inspects_manual_paths_and_reports_clear_errors() {
        let dir = make_temp_dir("inspect");
        let rt = create_fake_runtime(&dir);
        let missing_rt: Vec<PathBuf> = Vec::new();

        // Empty path
        let empty = inspect_model_with_runtime_dirs("   ", Some(&[rt.clone()]));
        assert!(!empty.valid);
        assert_eq!(empty.error_code.as_deref(), Some("empty_path"));

        // Non-existent path
        let missing = inspect_model_with_runtime_dirs(
            &dir.join("does-not-exist.gguf").to_string_lossy(),
            Some(&[rt.clone()]),
        );
        assert!(!missing.valid);
        assert_eq!(missing.error_code.as_deref(), Some("not_found"));

        // Empty directory
        let empty_dir = dir.join("empty-dir");
        fs::create_dir_all(&empty_dir).unwrap();
        let res_empty_dir = inspect_model_with_runtime_dirs(&empty_dir.to_string_lossy(), Some(&[rt.clone()]));
        assert!(!res_empty_dir.valid);
        assert_eq!(res_empty_dir.error_code.as_deref(), Some("dir_empty"));

        // Unsupported file format
        let bad_file = dir.join("not-a-model.bin");
        fs::write(&bad_file, b"plain binary file").unwrap();
        let res_bad_fmt = inspect_model_with_runtime_dirs(&bad_file.to_string_lossy(), Some(&[rt.clone()]));
        assert!(!res_bad_fmt.valid);
        assert_eq!(res_bad_fmt.error_code.as_deref(), Some("unsupported_format"));

        // Valid GGUF but LLM architecture (not ASR)
        let llm_file = dir.join("llama.gguf");
        write_synthetic_gguf(&llm_file, &[("general.architecture", "llama")]);
        let res_llm = inspect_model_with_runtime_dirs(&llm_file.to_string_lossy(), Some(&[rt.clone()]));
        assert!(!res_llm.valid);
        assert_eq!(res_llm.error_code.as_deref(), Some("unsupported_arch"));

        // Valid SenseVoice GGUF via parent directory & nested `models/` directory
        let vs_root = dir.join("com.voicespace.desktop");
        let vs_models = vs_root.join("models");
        fs::create_dir_all(&vs_models).unwrap();
        let sv_file = vs_models.join("SenseVoiceSmall-Q8_0.gguf");
        write_synthetic_gguf(
            &sv_file,
            &[
                ("general.architecture", "sensevoice"),
                ("general.name", "SenseVoice Small"),
            ],
        );

        let via_file = inspect_model_with_runtime_dirs(&sv_file.to_string_lossy(), Some(&[rt.clone()]));
        assert!(via_file.valid);
        assert_eq!(via_file.architecture.as_deref(), Some("sensevoice"));
        assert_eq!(via_file.resolved_path.as_deref(), Some(sv_file.to_string_lossy().as_ref()));

        let via_root_dir = inspect_model_with_runtime_dirs(&vs_root.to_string_lossy(), Some(&[rt.clone()]));
        assert!(via_root_dir.valid);
        assert_eq!(via_root_dir.resolved_path.as_deref(), Some(sv_file.to_string_lossy().as_ref()));

        // Valid GGUF but missing runtime
        let no_rt = inspect_model_with_runtime_dirs(&sv_file.to_string_lossy(), Some(&missing_rt));
        assert!(!no_rt.valid);
        assert_eq!(no_rt.error_code.as_deref(), Some("runtime_missing"));
        assert_eq!(no_rt.architecture.as_deref(), Some("sensevoice"));

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn decodes_wav_with_extra_chunks_and_resamples_stereo_48k() {
        let mono_16k: Vec<i16> = (0..1600).map(|i| ((i as f32 * 0.05).sin() * 12000.0) as i16).collect();
        let wav = make_pcm_wav(16_000, 1, &mono_16k, true);
        let decoded = decode_wav_bytes_to_16k_f32(&wav).unwrap();
        assert_eq!(decoded.len(), 1600);

        let stereo_48k: Vec<i16> = (0..4800)
            .flat_map(|i| {
                let v = ((i as f32 * 0.02).sin() * 10000.0) as i16;
                [v, v]
            })
            .collect();
        let wav_48k = make_pcm_wav(48_000, 2, &stereo_48k, false);
        let resampled = decode_wav_bytes_to_16k_f32(&wav_48k).unwrap();
        assert_eq!(resampled.len(), 1600);

        assert!(decode_wav_bytes_to_16k_f32(b"not a wav").is_err());
    }

    #[test]
    fn splits_long_audio_at_quiet_boundary_without_losing_samples() {
        let mut samples = vec![0.4_f32; 65 * TARGET_SAMPLE_RATE];
        samples[26 * TARGET_SAMPLE_RATE..26 * TARGET_SAMPLE_RATE + TARGET_SAMPLE_RATE / 2].fill(0.0);
        let ranges = split_ranges(&samples);
        assert!(ranges.len() >= 3);
        assert_eq!(ranges.first().unwrap().start, 0);
        assert_eq!(ranges.last().unwrap().end, samples.len());
        assert!(ranges.iter().all(|r| r.end - r.start <= 30 * TARGET_SAMPLE_RATE));
        assert!(ranges.windows(2).all(|w| w[0].end == w[1].start));
        assert!((26 * TARGET_SAMPLE_RATE..27 * TARGET_SAMPLE_RATE).contains(&ranges[0].end));
    }

    #[test]
    #[ignore = "requires host Voice Space SenseVoice model and runtime"]
    fn live_real_voice_space_model_offline_transcription() {
        let scan = scan_models_sync();
        println!("scan={scan:?}");
        assert!(scan.runtime_available, "expected local ASR runtime: {:?}", scan.runtime_detail);
        assert!(!scan.models.is_empty(), "expected at least one Voice Space model");

        let model_path = &scan.models[0].path;
        let inspected = inspect_model_sync(model_path);
        println!("inspected={inspected:?}");
        assert!(inspected.valid, "model inspection failed: {}", inspected.message);

        let tested = test_model_sync(model_path, "auto");
        println!("tested={tested:?}");
        assert!(tested.ok, "model test failed: {}", tested.message);

        let wav_path = std::env::var("DEEPBOT_LIVE_WAV")
            .unwrap_or_else(|_| "/usr/share/sounds/speech-dispatcher/dummy-message.wav".to_owned());
        let wav_bytes = fs::read(&wav_path).expect("read speech wav");
        let wav_b64 = base64::engine::general_purpose::STANDARD.encode(&wav_bytes);
        let t0 = std::time::Instant::now();
        let res = transcribe_local_sync(model_path, &wav_b64, "auto");
        let elapsed_ms = t0.elapsed().as_millis();
        println!("transcribe({wav_path}) elapsed={elapsed_ms}ms result={res:?}");
        assert!(res.ok, "transcription failed: {:?}", res.message);
        let text = res.text.unwrap_or_default();
        assert!(!text.trim().is_empty(), "expected non-empty transcript");
    }
}
