//! DeepBot desktop: what `App.tsx` imports from `deepbot/native`. Their
//! TypeScript declarations are generated from these types into
//! `.nsh/types/deepbot/native.d.ts`.
//!
//! The agent itself (Pi Durable) runs in a Node sidecar, `packages/agent`,
//! because NSH's TSX runs on QuickJS, not Node. [`Agent`] spawns it and passes
//! JSON lines both ways; `App.tsx` parses them (see `packages/agent/src/protocol.ts`).

mod sidecar;
#[cfg(target_os = "linux")]
mod gtk_dialog;
mod chat_file_picker;
mod folder_picker;
mod local_asr;
mod local_file;
mod notifications;
mod pet;
mod t3_link;
mod voice;

use nsh_core::prelude::*;

/// The crate's UI set (`nsh.json` `"rust"`).
#[native_module("deepbot/native")]
fn native(registry: &mut Registry) {
    registry.module::<Agent>();
    registry.module::<DesktopLinks>();
    registry.module::<DesktopNotifications>();
    registry.module::<DesktopPet>();
    registry.module::<DesktopVoice>();
    registry.module::<ChatFiles>();
    registry.module::<FolderPicker>();
    registry.module::<LocalFiles>();
}

/// Native folder selection for importing skills or choosing local directories.
#[module]
pub struct FolderPicker;

#[module]
impl FolderPicker {
    /// Select a local folder and return its UTF-8 path, or `None` when cancelled.
    pub async fn pick(title: Option<String>) -> Result<Option<String>, String> {
        folder_picker::pick(title).await
    }

    /// Select a local file (optionally filtered by extensions) and return its UTF-8 path, or `None` when cancelled.
    pub async fn pick_file(
        title: Option<String>,
        extensions: Option<Vec<String>>,
    ) -> Result<Option<String>, String> {
        folder_picker::pick_file(title, extensions).await
    }

    /// Select a local destination path for saving a file and return its UTF-8 path, or `None` when cancelled.
    pub async fn save_file(
        title: Option<String>,
        default_name: Option<String>,
    ) -> Result<Option<String>, String> {
        folder_picker::save_file(title, default_name).await
    }
}

/// Native file selection and paste for ordinary chat attachments.
#[module]
pub struct ChatFiles;

#[module]
impl ChatFiles {
    /// Select regular files and return their original bytes, encoded for the sidecar.
    pub async fn pick(limit: u32, byte_limit: u32) -> Result<Vec<chat_file_picker::PickedFile>, String> {
        chat_file_picker::pick(limit, byte_limit).await
    }

    /// Read the file URLs reported by the input's system paste event.
    pub async fn read_pasted(
        uris: Vec<String>,
        limit: u32,
        byte_limit: u32,
    ) -> Result<Vec<chat_file_picker::PickedFile>, String> {
        chat_file_picker::read_pasted(uris, limit, byte_limit).await
    }
}

/// Local desktop URI dispatch with a result from the system launcher.
#[module]
pub struct DesktopLinks;

#[module]
impl DesktopLinks {
    /// Open a scoped T3 thread using the Linux desktop's registered protocol handler.
    pub async fn open_t3_thread(uri: String) -> Result<bool, String> {
        t3_link::open_thread(uri).await
    }

    /// Open a scoped OpenCode Rune session using the local binary when present, or the registered protocol handler.
    pub async fn open_opencode_session(uri: String) -> Result<bool, String> {
        t3_link::open_opencode_session(uri).await
    }
}

/// Cross-platform local filesystem probe and default-application file opener.
#[module]
pub struct LocalFiles;

#[module]
impl LocalFiles {
    /// Synchronously inspect whether a local path exists and is readable on this host.
    pub fn probe(path: String) -> local_file::LocalFileProbeResult {
        local_file::probe(path)
    }

    /// Open a verified local file or directory with the current OS's default application.
    pub async fn open_with_default_app(path: String) -> local_file::LocalFileOpenResult {
        local_file::open_with_default_app(path).await
    }
}

/// Cross-platform OS native desktop notifications with non-blocking delivery and safe degradation.
#[module]
pub struct DesktopNotifications;

#[module]
impl DesktopNotifications {
    /// Send a native OS notification asynchronously without blocking the UI thread.
    pub async fn send(
        payload: notifications::NotificationPayload,
    ) -> notifications::NotificationSendResult {
        notifications::send(payload).await
    }

    /// Wait for the next notification click activation from the OS backend.
    pub async fn next_activation() -> Option<notifications::NotificationActivation> {
        notifications::next_activation().await
    }
}

/// Cross-platform floating desktop pet window and main-window keep-alive bridge.
#[module]
pub struct DesktopPet;

#[module]
impl DesktopPet {
    /// Probe whether the current desktop environment supports a floating pet window.
    pub async fn probe() -> pet::PetCapability {
        pet::probe().await
    }

    /// Show or create the floating pet window with initial render state and optional saved position.
    pub async fn show(
        state: pet::PetRenderState,
        position: Option<pet::PetPosition>,
    ) -> pet::PetOpResult {
        pet::show(state, position).await
    }

    /// Hide and tear down the floating pet window and its timers.
    pub async fn hide() -> pet::PetOpResult {
        pet::hide().await
    }

    /// Push an updated mood / DND / target-bot render state to the active pet window.
    pub async fn update(state: pet::PetRenderState) -> pet::PetOpResult {
        pet::update(state).await
    }

    /// Reset the pet window to the primary monitor's bottom-right safe edge position.
    pub async fn reset_position() -> Result<pet::PetPosition, String> {
        pet::reset_position().await
    }

    /// Toggle whether closing the main window hides it instead of exiting the app.
    pub async fn set_hide_on_close(enabled: bool) -> Result<(), String> {
        pet::set_hide_on_close(enabled).await
    }

    /// Enable or disable native fullscreen monitoring (main window + pure X11 active window).
    pub async fn set_fullscreen_watch(enabled: bool) -> Result<(), String> {
        pet::set_fullscreen_watch(enabled).await
    }

    /// Unhide and present the main application window (never the pet window).
    pub async fn focus_main_window() -> Result<(), String> {
        pet::focus_main_window().await
    }

    /// Hide the main application window back to the background when pet keep-alive is active.
    pub async fn hide_main_window() -> Result<(), String> {
        pet::hide_main_window().await
    }

    /// Destroy the pet window and terminate the application cleanly.
    pub async fn quit_app() -> Result<(), String> {
        pet::quit_app().await
    }

    /// Wait for the next interaction or lifecycle event from the native pet window.
    pub async fn next_event() -> Option<pet::PetNativeEvent> {
        pet::next_event().await
    }
}

/// Cross-platform native microphone recorder (`cpal` 16 kHz mono 16-bit PCM WAV).
#[module]
pub struct DesktopVoice;

#[module]
impl DesktopVoice {
    /// Probe whether a default microphone input device is available on this host.
    pub async fn probe() -> voice::VoiceCapability {
        voice::probe().await
    }

    /// Start capturing microphone input into a bounded 60s 16 kHz mono PCM buffer.
    pub async fn start() -> Result<(), String> {
        voice::start().await
    }

    /// Stop capturing, release the microphone, and return base64-encoded RIFF/WAVE bytes + duration.
    pub async fn stop() -> Result<voice::RecordedWav, String> {
        voice::stop().await
    }

    /// Cancel capturing immediately, release the microphone, and discard buffered audio.
    pub async fn cancel() -> Result<(), String> {
        voice::cancel().await
    }

    /// Wait for the next RMS level, 60s limit, or interruption event from the audio stream.
    pub async fn next_event() -> Option<voice::VoiceNativeEvent> {
        voice::next_event().await
    }

    /// Scan Voice Space's standard model directories for locally downloaded GGUF ASR models.
    pub async fn scan_local_models() -> local_asr::LocalVoiceScanResult {
        local_asr::scan_models().await
    }

    /// Inspect and validate a local GGUF model file or directory path without running inference.
    pub async fn inspect_local_model(path: String) -> local_asr::LocalVoiceModelInfo {
        local_asr::inspect_model(path).await
    }

    /// Validate and run an offline 1-second silent inference check against a local GGUF model.
    pub async fn test_local_model(
        path: String,
        language: String,
    ) -> local_asr::LocalVoiceTestResult {
        local_asr::test_model(path, language).await
    }

    /// Transcribe a base64-encoded WAV recording completely offline using a local GGUF model.
    pub async fn transcribe_local(
        path: String,
        wav_base64: String,
        language: String,
    ) -> local_asr::LocalVoiceTranscribeResult {
        local_asr::transcribe_local(path, wav_base64, language).await
    }
}

/// The agent sidecar: a Node process running Pi Durable, spoken to in JSON lines.
#[module]
pub struct Agent;

#[module]
impl Agent {
    /// Starts the sidecar if it is not running. Errors with why it could not start.
    pub fn start() -> Result<(), String> {
        sidecar::start()
    }

    /// Sends one JSON line (a `HostMessage`) to the sidecar.
    pub fn send(line: String) -> Result<(), String> {
        sidecar::send(&line)
    }

    /// The next JSON line (an `AgentMessage`); process exit is a fatal event.
    /// The stream stays open so the same consumer can follow a restarted sidecar.
    pub async fn next() -> Option<String> {
        sidecar::next().await
    }

    /// Wait for the next JSON line and greedily drain up to `max_lines` buffered lines in one FFI hop.
    pub async fn next_batch(max_lines: u32) -> Vec<String> {
        sidecar::next_batch(max_lines).await
    }

}
