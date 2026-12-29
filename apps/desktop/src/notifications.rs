//! Cross-platform native desktop notifications.
//!
//! Delivery is always asynchronous and non-blocking with safe degradation when the host lacks a
//! notification service or denies notification permission:
//! - Linux: Freedesktop `org.freedesktop.Notifications` over session D-Bus (`gtk4::gio`), with
//!   `desktop-entry` app identity, tag-based replacement, markup escaping and `ActionInvoked` click
//!   activation.
//! - macOS: Apple `UserNotifications.framework` (`UNUserNotificationCenter`) when running inside a
//!   `.app` bundle (with authorization check, foreground banner presentation and click activation),
//!   falling back to `osascript` via `argv` when running an unbundled dev executable.
//! - Windows: WinRT `ToastNotificationManager` via hidden PowerShell (`CREATE_NO_WINDOW`) with
//!   XML-escaped payload passed through environment variables and user-level AUMID registration.

use nsh_core::prelude::JsObject;
use std::sync::OnceLock;

const APP_NAME: &str = "DeepBot";
const APP_ID: &str = "com.example.deepbot";
const MAX_TITLE_CHARS: usize = 80;
const MAX_SUBTITLE_CHARS: usize = 80;
const MAX_BODY_CHARS: usize = 240;
const MAX_TAG_CHARS: usize = 64;
const WORKER_QUEUE_CAPACITY: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct NotificationPayload {
    pub title: String,
    pub subtitle: Option<String>,
    pub body: String,
    pub tag: Option<String>,
    pub bot_id: Option<String>,
    pub work_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct NotificationSendResult {
    pub delivered: bool,
    pub backend: String,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct NotificationActivation {
    pub bot_id: Option<String>,
    pub work_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct NormalizedNotification {
    title: String,
    subtitle: Option<String>,
    body: String,
    tag: Option<String>,
    bot_id: Option<String>,
    work_id: Option<String>,
}

struct DispatchJob {
    payload: NormalizedNotification,
    reply: async_channel::Sender<NotificationSendResult>,
}

static ACTIVATIONS: OnceLock<(
    async_channel::Sender<NotificationActivation>,
    async_channel::Receiver<NotificationActivation>,
)> = OnceLock::new();

static WORKER: OnceLock<Option<async_channel::Sender<DispatchJob>>> = OnceLock::new();

fn activations() -> &'static (
    async_channel::Sender<NotificationActivation>,
    async_channel::Receiver<NotificationActivation>,
) {
    ACTIVATIONS.get_or_init(|| async_channel::bounded(32))
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn push_activation(activation: NotificationActivation) {
    let _ = activations().0.try_send(activation);
}

fn worker_sender() -> Option<&'static async_channel::Sender<DispatchJob>> {
    WORKER
        .get_or_init(|| {
            let (tx, rx) = async_channel::bounded::<DispatchJob>(WORKER_QUEUE_CAPACITY);
            let spawn_result = std::thread::Builder::new()
                .name("deepbot-notify".into())
                .spawn(move || {
                    while let Ok(job) = rx.recv_blocking() {
                        let result = dispatch_blocking(&job.payload);
                        let _ = job.reply.send_blocking(result);
                    }
                });
            spawn_result.ok().map(|_| tx)
        })
        .as_ref()
}

pub async fn next_activation() -> Option<NotificationActivation> {
    activations().1.recv().await.ok()
}

pub async fn send(payload: NotificationPayload) -> NotificationSendResult {
    let normalized = normalize_payload(payload);
    if normalized.body.is_empty() && normalized.subtitle.is_none() {
        return degraded(platform_backend(), "empty_payload");
    }

    #[cfg(target_os = "macos")]
    if macos_impl::is_app_bundle() {
        return macos_impl::send_user_notification(normalized).await;
    }

    let Some(tx) = worker_sender() else {
        return degraded(platform_backend(), "worker_unavailable");
    };
    let (reply_tx, reply_rx) = async_channel::bounded(1);
    if tx
        .try_send(DispatchJob {
            payload: normalized,
            reply: reply_tx,
        })
        .is_err()
    {
        return degraded(platform_backend(), "queue_full");
    }
    reply_rx
        .recv()
        .await
        .unwrap_or_else(|_| degraded(platform_backend(), "worker_closed"))
}

fn delivered(backend: &str) -> NotificationSendResult {
    NotificationSendResult {
        delivered: true,
        backend: backend.to_owned(),
        reason: None,
    }
}

fn degraded(backend: &str, reason: impl Into<String>) -> NotificationSendResult {
    NotificationSendResult {
        delivered: false,
        backend: backend.to_owned(),
        reason: Some(reason.into()),
    }
}

fn platform_backend() -> &'static str {
    #[cfg(target_os = "linux")]
    {
        "freedesktop-dbus"
    }
    #[cfg(target_os = "macos")]
    {
        "macos-notifications"
    }
    #[cfg(target_os = "windows")]
    {
        "windows-toast"
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        "unsupported"
    }
}

fn normalize_payload(payload: NotificationPayload) -> NormalizedNotification {
    let title = sanitize_text(&payload.title, MAX_TITLE_CHARS);
    let subtitle = payload
        .subtitle
        .as_deref()
        .map(|value| sanitize_text(value, MAX_SUBTITLE_CHARS))
        .filter(|value| !value.is_empty());
    let body = sanitize_text(&payload.body, MAX_BODY_CHARS);
    let tag = payload
        .tag
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(replacement_tag);
    let bot_id = payload.bot_id.filter(|id| valid_activation_id(id));
    let work_id = payload.work_id.filter(|id| valid_activation_id(id));
    NormalizedNotification {
        title: if title.is_empty() {
            APP_NAME.to_owned()
        } else {
            title
        },
        subtitle,
        body,
        tag,
        bot_id,
        work_id,
    }
}

fn sanitize_text(input: &str, max_chars: usize) -> String {
    let mut cleaned = String::with_capacity(input.len().min(max_chars * 4));
    let mut pending_space = false;
    let mut char_count = 0usize;
    let mut truncated = false;

    for ch in input.chars() {
        if ch == '\0' {
            continue;
        }
        if ch.is_whitespace() {
            if !cleaned.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if ch.is_control() {
            continue;
        }
        if pending_space {
            if char_count + 1 >= max_chars {
                truncated = true;
                break;
            }
            cleaned.push(' ');
            char_count += 1;
            pending_space = false;
        }
        if char_count >= max_chars {
            truncated = true;
            break;
        }
        cleaned.push(ch);
        char_count += 1;
    }

    if truncated && max_chars > 1 {
        while cleaned.chars().count() >= max_chars {
            cleaned.pop();
        }
        while cleaned.ends_with(' ') {
            cleaned.pop();
        }
        cleaned.push('…');
    }
    cleaned
}

// A peer ID includes '/' and percent-encoded components. Altering it could select another Bot.
fn valid_activation_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 4096 && id.trim() == id && !id.chars().any(char::is_control)
}

fn replacement_tag(raw: &str) -> String {
    if raw.len() <= MAX_TAG_CHARS
        && raw.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b':' | b'.'))
    {
        return raw.to_owned();
    }
    // The replacement key is opaque. Preserve the distinction between long or structured IDs.
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    raw.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

fn linux_summary_and_body(n: &NormalizedNotification) -> (String, String) {
    let summary = match n.subtitle.as_deref() {
        Some(sub) => format!("{} · {}", n.title, sub),
        None => n.title.clone(),
    };
    (summary, n.body.clone())
}

fn escape_pango_markup(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

fn escape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

#[allow(dead_code)]
fn macos_osascript_args(n: &NormalizedNotification) -> Vec<String> {
    const SCRIPT: &str = concat!(
        "on run argv\n",
        "  set notifTitle to item 1 of argv\n",
        "  set notifBody to item 2 of argv\n",
        "  set notifSubtitle to item 3 of argv\n",
        "  if notifSubtitle is \"\" then\n",
        "    display notification notifBody with title notifTitle sound name \"default\"\n",
        "  else\n",
        "    display notification notifBody with title notifTitle subtitle notifSubtitle sound name \"default\"\n",
        "  end if\n",
        "end run",
    );
    vec![
        "-e".to_owned(),
        SCRIPT.to_owned(),
        "--".to_owned(),
        n.title.clone(),
        n.body.clone(),
        n.subtitle.clone().unwrap_or_default(),
    ]
}

#[allow(dead_code)]
fn windows_toast_xml(n: &NormalizedNotification) -> String {
    let title = escape_xml(&n.title);
    let body = escape_xml(&n.body);
    match n.subtitle.as_deref() {
        Some(subtitle) => format!(
            "<toast><visual><binding template=\"ToastGeneric\"><text>{title}</text><text>{}</text><text>{body}</text></binding></visual></toast>",
            escape_xml(subtitle)
        ),
        None => format!(
            "<toast><visual><binding template=\"ToastGeneric\"><text>{title}</text><text>{body}</text></binding></visual></toast>"
        ),
    }
}

#[allow(dead_code)]
fn windows_toast_script() -> &'static str {
    concat!(
        "$ErrorActionPreference = 'Stop';",
        "$aumid = $env:DEEPBOT_TOAST_AUMID;",
        "$regPath = 'HKCU:\\Software\\Classes\\AppUserModelId\\' + $aumid;",
        "if (-not (Test-Path $regPath)) { New-Item -Path $regPath -Force | Out-Null };",
        "Set-ItemProperty -Path $regPath -Name 'DisplayName' -Value 'DeepBot' -ErrorAction SilentlyContinue;",
        "if ($env:DEEPBOT_TOAST_ICON -and (Test-Path $env:DEEPBOT_TOAST_ICON)) {",
        "  Set-ItemProperty -Path $regPath -Name 'IconUri' -Value $env:DEEPBOT_TOAST_ICON -ErrorAction SilentlyContinue;",
        "};",
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null;",
        "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null;",
        "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument;",
        "$xml.LoadXml($env:DEEPBOT_TOAST_XML);",
        "$toast = New-Object Windows.UI.Notifications.ToastNotification $xml;",
        "if ($env:DEEPBOT_TOAST_TAG) { $toast.Tag = $env:DEEPBOT_TOAST_TAG };",
        "if ($env:DEEPBOT_TOAST_GROUP) { $toast.Group = $env:DEEPBOT_TOAST_GROUP };",
        "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid).Show($toast);",
    )
}

#[allow(dead_code)]
fn resolve_bundled_icon_path() -> Option<String> {
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        for candidate in [
            dir.join(format!("{APP_ID}.png")),
            dir.join("deepbot.png"),
            dir.join("assets").join("deepbot.png"),
        ] {
            if candidate.is_file() {
                return candidate.to_str().map(str::to_owned);
            }
        }
    }
    let dev_icon = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("assets/deepbot.png");
    if dev_icon.is_file() {
        return dev_icon.to_str().map(str::to_owned);
    }
    None
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn wait_child_with_timeout(
    child: &mut std::process::Child,
    timeout: std::time::Duration,
) -> Result<bool, &'static str> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status.success()),
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("timeout");
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(_) => return Err("wait_failed"),
        }
    }
}

fn dispatch_blocking(payload: &NormalizedNotification) -> NotificationSendResult {
    #[cfg(target_os = "linux")]
    {
        linux_impl::send_blocking(payload)
    }
    #[cfg(target_os = "macos")]
    {
        macos_impl::send_osascript_blocking(payload)
    }
    #[cfg(target_os = "windows")]
    {
        windows_impl::send_toast_blocking(payload)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = payload;
        degraded("unsupported", "platform_unsupported")
    }
}

#[cfg(target_os = "linux")]
mod linux_impl {
    use super::*;
    use gtk4::{gio, glib, prelude::*};
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::sync::{
        Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    };
    use std::time::{Duration, Instant};

    const BACKEND: &str = "freedesktop-dbus";
    const BUS_NAME: &str = "org.freedesktop.Notifications";
    const OBJECT_PATH: &str = "/org/freedesktop/Notifications";
    const INTERFACE_NAME: &str = "org.freedesktop.Notifications";
    const CALL_TIMEOUT_MS: i32 = 2000;
    const REPLACE_WINDOW: Duration = Duration::from_secs(60);
    const MAX_TRACKED_ENTRIES: usize = 64;

    static TAG_IDS: OnceLock<Mutex<HashMap<String, (u32, Instant)>>> = OnceLock::new();
    static ACTIVATION_TARGETS: OnceLock<Mutex<HashMap<u32, (NotificationActivation, Instant)>>> =
        OnceLock::new();
    static MARKUP_SUPPORTED: OnceLock<Mutex<HashMap<String, bool>>> = OnceLock::new();
    static ACTION_LISTENER_STARTED: AtomicBool = AtomicBool::new(false);

    thread_local! {
        static ACTION_SUBSCRIPTION: RefCell<Option<(gio::DBusConnection, gio::SignalSubscription)>> =
            const { RefCell::new(None) };
    }

    fn tag_ids() -> &'static Mutex<HashMap<String, (u32, Instant)>> {
        TAG_IDS.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn activation_targets() -> &'static Mutex<HashMap<u32, (NotificationActivation, Instant)>> {
        ACTIVATION_TARGETS.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn markup_cache() -> &'static Mutex<HashMap<String, bool>> {
        MARKUP_SUPPORTED.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub fn session_bus_address() -> Option<String> {
        if let Ok(addr) = std::env::var("DBUS_SESSION_BUS_ADDRESS") {
            let trimmed = addr.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
        if let Ok(runtime_dir) = std::env::var("XDG_RUNTIME_DIR") {
            let bus_socket = std::path::PathBuf::from(runtime_dir).join("bus");
            if bus_socket.exists() {
                return Some(format!("unix:path={}", bus_socket.display()));
            }
        }
        None
    }

    pub fn send_blocking(payload: &NormalizedNotification) -> NotificationSendResult {
        let Some(address) = session_bus_address() else {
            return degraded(BACKEND, "no_session_bus");
        };
        send_via_dbus_address(&address, payload)
    }

    pub(super) fn send_via_dbus_address(
        address: &str,
        payload: &NormalizedNotification,
    ) -> NotificationSendResult {
        let flags = gio::DBusConnectionFlags::AUTHENTICATION_CLIENT
            | gio::DBusConnectionFlags::MESSAGE_BUS_CONNECTION;
        let connection = match gio::DBusConnection::for_address_sync(
            address,
            flags,
            None::<&gio::DBusAuthObserver>,
            gio::Cancellable::NONE,
        ) {
            Ok(conn) => conn,
            Err(_) => return degraded(BACKEND, "dbus_connect_failed"),
        };

        let supports_markup = query_markup_support(&connection, address);
        let (summary, raw_body) = linux_summary_and_body(payload);
        let body = if supports_markup {
            escape_pango_markup(&raw_body)
        } else {
            raw_body
        };
        let replaces_id = payload
            .tag
            .as_deref()
            .and_then(lookup_replaces_id)
            .unwrap_or(0);
        let app_icon = resolve_bundled_icon_path().unwrap_or_else(|| APP_ID.to_owned());
        let with_click_action = gtk4::is_initialized();
        let actions: Vec<&str> = if with_click_action {
            ensure_action_listener();
            vec!["default", "查看"]
        } else {
            Vec::new()
        };

        let mut hints: HashMap<&str, glib::Variant> = HashMap::new();
        hints.insert("desktop-entry", APP_ID.to_variant());
        hints.insert("category", "im.received".to_variant());
        hints.insert("urgency", 1u8.to_variant());

        let params = (
            APP_NAME,
            replaces_id,
            app_icon.as_str(),
            summary.as_str(),
            body.as_str(),
            actions,
            hints,
            -1i32,
        )
            .to_variant();

        let reply = connection.call_sync(
            Some(BUS_NAME),
            OBJECT_PATH,
            INTERFACE_NAME,
            "Notify",
            Some(&params),
            Some(glib::VariantTy::new("(u)").expect("valid dbus signature")),
            gio::DBusCallFlags::NONE,
            CALL_TIMEOUT_MS,
            gio::Cancellable::NONE,
        );

        let _ = connection.close_sync(gio::Cancellable::NONE);

        match reply {
            Ok(variant) => {
                if let Some((notification_id,)) = variant.get::<(u32,)>()
                    && notification_id != 0
                {
                    if let Some(tag) = payload.tag.as_deref() {
                        record_tag_id(tag, notification_id);
                    }
                    if with_click_action {
                        record_activation_target(
                            notification_id,
                            NotificationActivation {
                                bot_id: payload.bot_id.clone(),
                                work_id: payload.work_id.clone(),
                            },
                        );
                    }
                }
                delivered(BACKEND)
            }
            Err(_) => degraded(BACKEND, "notify_call_failed"),
        }
    }

    fn query_markup_support(connection: &gio::DBusConnection, address: &str) -> bool {
        if let Ok(cache) = markup_cache().lock()
            && let Some(&cached) = cache.get(address)
        {
            return cached;
        }
        let supported = connection
            .call_sync(
                Some(BUS_NAME),
                OBJECT_PATH,
                INTERFACE_NAME,
                "GetCapabilities",
                None,
                Some(glib::VariantTy::new("(as)").expect("valid dbus signature")),
                gio::DBusCallFlags::NONE,
                1000,
                gio::Cancellable::NONE,
            )
            .ok()
            .and_then(|v| v.get::<(Vec<String>,)>())
            .is_some_and(|(caps,)| caps.iter().any(|cap| cap == "body-markup"));

        if let Ok(mut cache) = markup_cache().lock() {
            if cache.len() >= 16 {
                cache.clear();
            }
            cache.insert(address.to_owned(), supported);
        }
        supported
    }

    fn lookup_replaces_id(tag: &str) -> Option<u32> {
        let mut guard = tag_ids().lock().ok()?;
        let now = Instant::now();
        guard.retain(|_, (_, at)| now.saturating_duration_since(*at) <= REPLACE_WINDOW);
        guard.get(tag).map(|(id, _)| *id)
    }

    fn record_tag_id(tag: &str, id: u32) {
        if let Ok(mut guard) = tag_ids().lock() {
            if guard.len() >= MAX_TRACKED_ENTRIES {
                guard.clear();
            }
            guard.insert(tag.to_owned(), (id, Instant::now()));
        }
    }

    fn record_activation_target(id: u32, target: NotificationActivation) {
        if let Ok(mut guard) = activation_targets().lock() {
            if guard.len() >= MAX_TRACKED_ENTRIES {
                let cutoff = Instant::now();
                guard.retain(|_, (_, at)| cutoff.saturating_duration_since(*at) <= Duration::from_secs(600));
                if guard.len() >= MAX_TRACKED_ENTRIES {
                    guard.clear();
                }
            }
            guard.insert(id, (target, Instant::now()));
        }
    }

    fn take_activation_target(id: u32) -> Option<NotificationActivation> {
        activation_targets()
            .lock()
            .ok()?
            .remove(&id)
            .map(|(target, _)| target)
    }

    fn ensure_action_listener() {
        if ACTION_LISTENER_STARTED.swap(true, Ordering::SeqCst) {
            return;
        }
        glib::idle_add_once(|| {
            gio::bus_get(gio::BusType::Session, gio::Cancellable::NONE, |result| {
                let Ok(connection) = result else {
                    return;
                };
                let subscription = connection.subscribe_to_signal(
                    Some(BUS_NAME),
                    Some(INTERFACE_NAME),
                    Some("ActionInvoked"),
                    Some(OBJECT_PATH),
                    None,
                    gio::DBusSignalFlags::NONE,
                    |signal| {
                        if let Some((id, action_key)) = signal.parameters.get::<(u32, String)>()
                            && action_key == "default"
                            && let Some(target) = take_activation_target(id)
                        {
                            focus_gtk_window();
                            push_activation(target);
                        }
                    },
                );
                ACTION_SUBSCRIPTION.with(|slot| {
                    *slot.borrow_mut() = Some((connection, subscription));
                });
            });
        });
    }

    fn focus_gtk_window() {
        let _ = crate::pet::focus_main_gtk_window();
    }
}

#[cfg(target_os = "macos")]
mod macos_impl {
    use super::*;
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2::{AnyThread, MainThreadMarker, MainThreadOnly, define_class, msg_send};
    use objc2_app_kit::NSApplication;
    use objc2_foundation::{NSBundle, NSDictionary, NSError, NSObject, NSObjectProtocol, NSString};
    use std::ffi::CStr;
    use std::process::{Command, Stdio};
    use std::ptr::NonNull;
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    #[link(name = "UserNotifications", kind = "framework")]
    unsafe extern "C" {}

    const UN_BACKEND: &str = "macos-user-notifications";
    const OSASCRIPT_BACKEND: &str = "macos-osascript";
    const AUTH_NOT_DETERMINED: isize = 0;
    const AUTH_DENIED: isize = 1;
    // UNAuthorizationOptionSound (1 << 1) | UNAuthorizationOptionAlert (1 << 2)
    const AUTH_OPTIONS_ALERT_SOUND: usize = (1 << 1) | (1 << 2);
    // UNNotificationPresentationOptionSound (1 << 1) | List (1 << 3) | Banner (1 << 4)
    const PRESENT_BANNER_LIST_SOUND: usize = (1 << 1) | (1 << 3) | (1 << 4);

    static REQUEST_SEQ: AtomicU64 = AtomicU64::new(1);
    static DELEGATE: OnceLock<usize> = OnceLock::new();

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "DeepBotUserNotificationDelegate"]
        struct NotificationDelegate;

        unsafe impl NSObjectProtocol for NotificationDelegate {}

        impl NotificationDelegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &AnyObject,
                _notification: &AnyObject,
                completion_handler: &block2::Block<dyn Fn(usize)>,
            ) {
                completion_handler.call((PRESENT_BANNER_LIST_SOUND,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive_response(
                &self,
                _center: &AnyObject,
                response: &AnyObject,
                completion_handler: &block2::Block<dyn Fn()>,
            ) {
                let activation = unsafe { extract_activation_from_response(response) };
                if let Some(mtm) = MainThreadMarker::new() {
                    NSApplication::sharedApplication(mtm).activate();
                }
                push_activation(activation);
                completion_handler.call(());
            }
        }
    );

    unsafe fn extract_activation_from_response(response: &AnyObject) -> NotificationActivation {
        unsafe {
            let notification: Option<Retained<AnyObject>> = msg_send![response, notification];
            let Some(notification) = notification else {
                return NotificationActivation {
                    bot_id: None,
                    work_id: None,
                };
            };
            let request: Option<Retained<AnyObject>> = msg_send![&*notification, request];
            let Some(request) = request else {
                return NotificationActivation {
                    bot_id: None,
                    work_id: None,
                };
            };
            let content: Option<Retained<AnyObject>> = msg_send![&*request, content];
            let Some(content) = content else {
                return NotificationActivation {
                    bot_id: None,
                    work_id: None,
                };
            };
            let user_info: Option<Retained<NSDictionary<NSString, NSString>>> =
                msg_send![&*content, userInfo];
            let Some(dict) = user_info else {
                return NotificationActivation {
                    bot_id: None,
                    work_id: None,
                };
            };
            let bot_id = dict
                .objectForKey(&NSString::from_str("botId"))
                .map(|value| value.to_string());
            let work_id = dict
                .objectForKey(&NSString::from_str("workId"))
                .map(|value| value.to_string());
            NotificationActivation { bot_id, work_id }
        }
    }

    pub fn is_app_bundle() -> bool {
        let bundle = NSBundle::mainBundle();
        if bundle.bundleIdentifier().is_none() {
            return false;
        }
        bundle
            .bundleURL()
            .pathExtension()
            .is_some_and(|ext| ext.to_string().eq_ignore_ascii_case("app"))
    }

    fn ensure_delegate(center: *mut AnyObject) {
        DELEGATE.get_or_init(|| unsafe {
            let delegate: Retained<NotificationDelegate> =
                msg_send![NotificationDelegate::alloc(), init];
            let raw = Retained::into_raw(delegate);
            let _: () = msg_send![center, setDelegate: raw as *mut AnyObject];
            raw as usize
        });
    }

    fn objc_class(name: &CStr) -> Option<&'static AnyClass> {
        AnyClass::get(name)
    }

    pub async fn send_user_notification(
        payload: NormalizedNotification,
    ) -> NotificationSendResult {
        let Some(center_cls) = objc_class(c"UNUserNotificationCenter") else {
            return send_osascript_fallback(payload).await;
        };
        let center: *mut AnyObject = unsafe { msg_send![center_cls, currentNotificationCenter] };
        if center.is_null() {
            return send_osascript_fallback(payload).await;
        }
        ensure_delegate(center);

        let (status_tx, status_rx) = async_channel::bounded::<isize>(1);
        let settings_block = RcBlock::new(move |settings: NonNull<AnyObject>| {
            let status: isize = unsafe { msg_send![settings.as_ptr(), authorizationStatus] };
            let _ = status_tx.try_send(status);
        });
        unsafe {
            let _: () = msg_send![
                center,
                getNotificationSettingsWithCompletionHandler: &*settings_block
            ];
        }

        let Ok(status) = status_rx.recv().await else {
            return degraded(UN_BACKEND, "settings_query_failed");
        };

        if status == AUTH_DENIED {
            return degraded(UN_BACKEND, "permission_denied");
        }

        if status == AUTH_NOT_DETERMINED {
            let (auth_tx, auth_rx) = async_channel::bounded::<bool>(1);
            let auth_block = RcBlock::new(move |granted: Bool, _error: *mut NSError| {
                let _ = auth_tx.try_send(granted.as_bool());
            });
            unsafe {
                let _: () = msg_send![
                    center,
                    requestAuthorizationWithOptions: AUTH_OPTIONS_ALERT_SOUND,
                    completionHandler: &*auth_block
                ];
            }
            match auth_rx.recv().await {
                Ok(true) => {}
                Ok(false) => return degraded(UN_BACKEND, "permission_denied"),
                Err(_) => return degraded(UN_BACKEND, "authorization_failed"),
            }
        }

        let (Some(content_cls), Some(request_cls), Some(sound_cls)) = (
            objc_class(c"UNMutableNotificationContent"),
            objc_class(c"UNNotificationRequest"),
            objc_class(c"UNNotificationSound"),
        ) else {
            return degraded(UN_BACKEND, "framework_unavailable");
        };

        let (done_tx, done_rx) = async_channel::bounded::<bool>(1);
        unsafe {
            let content: Retained<AnyObject> = msg_send![content_cls, new];
            let title_ns = NSString::from_str(&payload.title);
            let body_ns = NSString::from_str(&payload.body);
            let _: () = msg_send![&*content, setTitle: &*title_ns];
            let _: () = msg_send![&*content, setBody: &*body_ns];

            if let Some(subtitle) = payload.subtitle.as_deref() {
                let sub_ns = NSString::from_str(subtitle);
                let _: () = msg_send![&*content, setSubtitle: &*sub_ns];
            }
            if let Some(bot_id) = payload.bot_id.as_deref() {
                let thread_ns = NSString::from_str(&format!("bot:{bot_id}"));
                let _: () = msg_send![&*content, setThreadIdentifier: &*thread_ns];
            }

            let mut keys: Vec<Retained<NSString>> = Vec::new();
            let mut vals: Vec<Retained<NSString>> = Vec::new();
            if let Some(bot_id) = payload.bot_id.as_deref() {
                keys.push(NSString::from_str("botId"));
                vals.push(NSString::from_str(bot_id));
            }
            if let Some(work_id) = payload.work_id.as_deref() {
                keys.push(NSString::from_str("workId"));
                vals.push(NSString::from_str(work_id));
            }
            if !keys.is_empty() {
                let key_refs: Vec<&NSString> = keys.iter().map(|k| &**k).collect();
                let val_refs: Vec<&NSString> = vals.iter().map(|v| &**v).collect();
                let user_info = NSDictionary::from_slices(&key_refs, &val_refs);
                let _: () = msg_send![&*content, setUserInfo: &*user_info];
            }

            let sound: *mut AnyObject = msg_send![sound_cls, defaultSound];
            if !sound.is_null() {
                let _: () = msg_send![&*content, setSound: sound];
            }

            let identifier = payload.tag.clone().unwrap_or_else(|| {
                let seq = REQUEST_SEQ.fetch_add(1, Ordering::Relaxed);
                format!("deepbot-{seq}")
            });
            let id_ns = NSString::from_str(&identifier);
            let nil_trigger: *mut AnyObject = std::ptr::null_mut();
            let request: Option<Retained<AnyObject>> = msg_send![
                request_cls,
                requestWithIdentifier: &*id_ns,
                content: &*content,
                trigger: nil_trigger
            ];
            let Some(request) = request else {
                return degraded(UN_BACKEND, "request_init_failed");
            };

            let add_block = RcBlock::new(move |error: *mut NSError| {
                let _ = done_tx.try_send(error.is_null());
            });
            let _: () = msg_send![
                center,
                addNotificationRequest: &*request,
                withCompletionHandler: &*add_block
            ];
        }

        match done_rx.recv().await {
            Ok(true) => delivered(UN_BACKEND),
            Ok(false) => degraded(UN_BACKEND, "delivery_failed"),
            Err(_) => degraded(UN_BACKEND, "delivery_aborted"),
        }
    }

    async fn send_osascript_fallback(payload: NormalizedNotification) -> NotificationSendResult {
        let Some(tx) = worker_sender() else {
            return degraded(OSASCRIPT_BACKEND, "worker_unavailable");
        };
        let (reply_tx, reply_rx) = async_channel::bounded(1);
        if tx
            .try_send(DispatchJob {
                payload,
                reply: reply_tx,
            })
            .is_err()
        {
            return degraded(OSASCRIPT_BACKEND, "queue_full");
        }
        reply_rx
            .recv()
            .await
            .unwrap_or_else(|_| degraded(OSASCRIPT_BACKEND, "worker_closed"))
    }

    pub fn send_osascript_blocking(payload: &NormalizedNotification) -> NotificationSendResult {
        let args = macos_osascript_args(payload);
        let mut child = match Command::new("osascript")
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(child) => child,
            Err(_) => return degraded(OSASCRIPT_BACKEND, "osascript_unavailable"),
        };
        match wait_child_with_timeout(&mut child, Duration::from_secs(3)) {
            Ok(true) => delivered(OSASCRIPT_BACKEND),
            Ok(false) => degraded(OSASCRIPT_BACKEND, "osascript_failed"),
            Err(reason) => degraded(OSASCRIPT_BACKEND, reason),
        }
    }
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use super::*;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::Duration;

    const BACKEND: &str = "windows-toast";
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    pub fn send_toast_blocking(payload: &NormalizedNotification) -> NotificationSendResult {
        let xml = windows_toast_xml(payload);
        let mut command = Command::new("powershell.exe");
        command
            .creation_flags(CREATE_NO_WINDOW)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                windows_toast_script(),
            ])
            .env("DEEPBOT_TOAST_AUMID", APP_ID)
            .env("DEEPBOT_TOAST_XML", xml)
            .env("DEEPBOT_TOAST_TAG", payload.tag.as_deref().unwrap_or(""))
            .env(
                "DEEPBOT_TOAST_GROUP",
                payload
                    .bot_id
                    .as_deref()
                    .map(|id| replacement_tag(&format!("bot:{id}")))
                    .unwrap_or_else(|| "deepbot".to_owned()),
            )
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        if let Some(icon) = resolve_bundled_icon_path() {
            command.env("DEEPBOT_TOAST_ICON", icon);
        }

        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(_) => return degraded(BACKEND, "powershell_unavailable"),
        };
        match wait_child_with_timeout(&mut child, Duration::from_secs(5)) {
            Ok(true) => delivered(BACKEND),
            Ok(false) => degraded(BACKEND, "toast_failed"),
            Err(reason) => degraded(BACKEND, reason),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_payload() -> NotificationPayload {
        NotificationPayload {
            title: "  小菜\n\t助手  ".into(),
            subtitle: Some("事项已完成".into()),
            body: "整理资料完成：a < b & c > d".into(),
            tag: Some("bot:xiaocai/msg".into()),
            bot_id: Some("xiaocai".into()),
            work_id: Some("work-1".into()),
        }
    }

    #[test]
    fn activation_preserves_peer_identity_without_truncating_or_rewriting_ids() {
        let mut payload = sample_payload();
        let peer = format!("peer/share%3A{}/other", "abcd".repeat(30));
        payload.bot_id = Some(peer.clone());
        payload.work_id = Some("work:tool:73".into());
        let normalized = normalize_payload(payload.clone());
        assert_eq!(normalized.bot_id, Some(peer));
        assert_eq!(normalized.work_id, payload.work_id);
        payload.bot_id = Some("other\0bot".into());
        payload.work_id = Some("x".repeat(8192));
        let invalid = normalize_payload(payload);
        assert_eq!(invalid.bot_id, None);
        assert_eq!(invalid.work_id, None);
    }

    #[test]
    fn normalizes_whitespace_controls_identifiers_and_unicode_truncation() {
        let normalized = normalize_payload(sample_payload());
        assert_eq!(normalized.title, "小菜 助手");
        assert_eq!(normalized.subtitle.as_deref(), Some("事项已完成"));
        assert_eq!(normalized.body, "整理资料完成：a < b & c > d");
        assert_eq!(normalized.tag, Some(replacement_tag("bot:xiaocai/msg")));
        assert_ne!(normalized.tag, Some(replacement_tag("bot:xiaocaimsg")));
        let prefix = "a".repeat(MAX_TAG_CHARS);
        assert_ne!(replacement_tag(&format!("{prefix}1")), replacement_tag(&format!("{prefix}2")));

        let long_cjk = "你好世界".repeat(100);
        let truncated = sanitize_text(&long_cjk, 12);
        assert_eq!(truncated.chars().count(), 12);
        assert!(truncated.ends_with('…'));

        let control_cleaned = sanitize_text("第一行\0\x07\n\n  第二行\t测试 ", 40);
        assert_eq!(control_cleaned, "第一行 第二行 测试");

        let fallback = normalize_payload(NotificationPayload {
            title: "   ".into(),
            subtitle: Some("   ".into()),
            body: "hello".into(),
            tag: None,
            bot_id: None,
            work_id: None,
        });
        assert_eq!(fallback.title, APP_NAME);
        assert_eq!(fallback.subtitle, None);
    }

    #[test]
    fn formats_linux_summary_and_escapes_pango_markup() {
        let normalized = normalize_payload(sample_payload());
        let (summary, body) = linux_summary_and_body(&normalized);
        assert_eq!(summary, "小菜 助手 · 事项已完成");
        assert_eq!(
            escape_pango_markup(&body),
            "整理资料完成：a &lt; b &amp; c &gt; d"
        );
    }

    #[test]
    fn formats_macos_osascript_argv_without_string_interpolation() {
        let normalized = normalize_payload(NotificationPayload {
            title: "Bot \"A\"".into(),
            subtitle: Some("Work 'done'".into()),
            body: "Line 1 \\ \"quoted\"".into(),
            tag: None,
            bot_id: None,
            work_id: None,
        });
        let args = macos_osascript_args(&normalized);
        assert_eq!(args[0], "-e");
        assert!(args[1].contains("on run argv"));
        assert_eq!(args[2], "--");
        assert_eq!(args[3], "Bot \"A\"");
        assert_eq!(args[4], "Line 1 \\ \"quoted\"");
        assert_eq!(args[5], "Work 'done'");
    }

    #[test]
    fn formats_windows_toast_xml_with_full_escaping() {
        let normalized = normalize_payload(NotificationPayload {
            title: "Bot <A> & \"B\"".into(),
            subtitle: Some("事项'完成'".into()),
            body: "结果: 1 < 2 & 3 > 2".into(),
            tag: None,
            bot_id: None,
            work_id: None,
        });
        let xml = windows_toast_xml(&normalized);
        assert_eq!(
            xml,
            "<toast><visual><binding template=\"ToastGeneric\"><text>Bot &lt;A&gt; &amp; &quot;B&quot;</text><text>事项&apos;完成&apos;</text><text>结果: 1 &lt; 2 &amp; 3 &gt; 2</text></binding></visual></toast>"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_degrades_safely_when_dbus_address_is_unreachable() {
        let normalized = normalize_payload(sample_payload());
        let result = linux_impl::send_via_dbus_address(
            "unix:path=/nonexistent/deepbot-verify-no-bus",
            &normalized,
        );
        assert!(!result.delivered);
        assert_eq!(result.backend, "freedesktop-dbus");
        assert_eq!(result.reason.as_deref(), Some("dbus_connect_failed"));
    }

    #[test]
    fn async_send_degrades_cleanly_for_empty_payload_and_windows_script_uses_env_vars() {
        use std::future::Future;
        use std::pin::pin;
        use std::task::{Context, Poll, Waker};

        let mut fut = pin!(send(NotificationPayload {
            title: "小菜".into(),
            subtitle: None,
            body: "   ".into(),
            tag: None,
            bot_id: None,
            work_id: None,
        }));
        let mut cx = Context::from_waker(Waker::noop());
        let Poll::Ready(result) = fut.as_mut().poll(&mut cx) else {
            panic!("empty payload degradation should resolve immediately");
        };
        assert!(!result.delivered);
        assert_eq!(result.reason.as_deref(), Some("empty_payload"));

        let script = windows_toast_script();
        assert!(script.contains("$env:DEEPBOT_TOAST_XML"));
        assert!(script.contains("$env:DEEPBOT_TOAST_AUMID"));
        assert!(script.contains("CreateToastNotifier($aumid).Show($toast)"));
    }
}
