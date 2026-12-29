//! Cross-platform native floating desktop pet boundary (`deepbot/native::DesktopPet`).
//! Platform differences sit behind [`PetPlatformBackend`] so TSX state and notification routing
//! remain platform-agnostic.

pub mod bloub;
mod bloub_profiles;
pub mod draw;
pub mod geometry;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(not(target_os = "linux"))]
mod stub;
#[cfg(target_os = "linux")]
mod x11;

use std::sync::OnceLock;

use nsh_core::prelude::JsObject;

#[cfg(target_os = "linux")]
pub(crate) use linux::focus_main_gtk_window;

#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct PetCapability {
    pub supported: bool,
    pub backend: Option<String>,
    pub reason: Option<String>,
    pub detail: Option<String>,
}

impl PetCapability {
    pub fn supported(backend: impl Into<String>) -> Self {
        Self {
            supported: true,
            backend: Some(backend.into()),
            reason: None,
            detail: None,
        }
    }

    pub fn unavailable(reason: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            supported: false,
            backend: None,
            reason: Some(reason.into()),
            detail: Some(detail.into()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct PetPosition {
    pub monitor_key: String,
    pub edge: String,
    pub rel_x: f64,
    pub rel_y: f64,
    pub abs_x: f64,
    pub abs_y: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct PetBubbleRenderState {
    pub id: String,
    pub kind: String,
    pub bot_id: String,
    pub bot_name: String,
    pub bot_color: String,
    pub badge_label: Option<String>,
    pub body: String,
    pub full_body: Option<String>,
    pub count: u32,
    pub more_summary: Option<String>,
    pub work_id: Option<String>,
    pub attention_id: Option<String>,
    pub persistent: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct PetAvatar {
    pub shape: String,
    pub expression: String,
    pub material: String,
    pub view: String,
}

#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct PetBotOption {
    pub id: String,
    pub name: String,
    pub color: String,
    pub avatar: Option<PetAvatar>,
    pub unread: bool,
    pub disabled_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct PetVoiceRenderState {
    pub phase: String,
    pub elapsed_ms: u32,
    pub level: f64,
    pub cancelling: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct PetWorkItem {
    pub id: String,
    pub work_id: Option<String>,
    pub bot_id: String,
    pub bot_name: String,
    pub bot_color: String,
    pub title: String,
    pub subtitle: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct PetWorkStatusState {
    pub available: bool,
    pub running_count: u32,
    pub unseen_count: u32,
    pub running_items: Vec<PetWorkItem>,
    pub unseen_items: Vec<PetWorkItem>,
}

#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct PetRenderState {
    pub mood: String,
    pub idle_action: Option<String>,
    pub dnd: bool,
    pub target_bot_id: Option<String>,
    pub target_bot_name: Option<String>,
    pub target_bot_color: Option<String>,
    pub bot_options: Vec<PetBotOption>,
    pub badge_count: u32,
    pub approval_badge_count: u32,
    pub work_status: Option<PetWorkStatusState>,
    pub bubbles: Vec<PetBubbleRenderState>,
    pub bubble_overflow_count: u32,
    pub bubble_overflow_summary: Option<String>,
    pub voice: Option<PetVoiceRenderState>,
}

#[derive(Debug, Clone, PartialEq, Eq, JsObject)]
pub struct PetOpResult {
    pub ok: bool,
    pub reason: Option<String>,
    pub detail: Option<String>,
}

impl PetOpResult {
    pub fn success() -> Self {
        Self {
            ok: true,
            reason: None,
            detail: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, JsObject)]
pub struct PetNativeEvent {
    pub kind: String,
    pub position: Option<PetPosition>,
    pub action: Option<String>,
    pub reason: Option<String>,
    pub bubble_id: Option<String>,
    pub bot_id: Option<String>,
    pub work_id: Option<String>,
    pub attention_id: Option<String>,
    pub hovered: Option<bool>,
    pub was_main_hidden: Option<bool>,
    pub cancelling: Option<bool>,
    pub cancelled: Option<bool>,
    pub active: Option<bool>,
}

impl PetNativeEvent {
    #[cfg(target_os = "linux")]
    fn empty(kind: impl Into<String>) -> Self {
        Self {
            kind: kind.into(),
            position: None,
            action: None,
            reason: None,
            bubble_id: None,
            bot_id: None,
            work_id: None,
            attention_id: None,
            hovered: None,
            was_main_hidden: None,
            cancelling: None,
            cancelled: None,
            active: None,
        }
    }

    #[cfg(target_os = "linux")]
    pub fn fullscreen_changed(active: bool) -> Self {
        Self {
            active: Some(active),
            ..Self::empty("fullscreen_changed")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn position_changed(position: PetPosition) -> Self {
        Self {
            position: Some(position),
            ..Self::empty("position_changed")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn pet_double_clicked() -> Self {
        Self::empty("pet_double_clicked")
    }

    #[cfg(target_os = "linux")]
    pub fn context_action(action: impl Into<String>) -> Self {
        Self {
            action: Some(action.into()),
            ..Self::empty("context_action")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn window_lost(reason: impl Into<String>) -> Self {
        Self {
            reason: Some(reason.into()),
            ..Self::empty("window_lost")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn bubble_clicked(
        bubble_id: impl Into<String>,
        bot_id: impl Into<String>,
        work_id: Option<String>,
        attention_id: Option<String>,
    ) -> Self {
        Self {
            bubble_id: Some(bubble_id.into()),
            bot_id: Some(bot_id.into()),
            work_id,
            attention_id,
            ..Self::empty("bubble_clicked")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn bubble_dismissed(bubble_id: impl Into<String>) -> Self {
        Self {
            bubble_id: Some(bubble_id.into()),
            ..Self::empty("bubble_dismissed")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn bubble_hover_changed(hovered: bool, bubble_id: Option<String>) -> Self {
        Self {
            bubble_id,
            hovered: Some(hovered),
            ..Self::empty("bubble_hover_changed")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn pet_hover_changed(hovered: bool) -> Self {
        Self {
            hovered: Some(hovered),
            ..Self::empty("pet_hover_changed")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn quick_input_requested(bot_id: Option<String>, was_main_hidden: bool) -> Self {
        Self {
            bot_id,
            was_main_hidden: Some(was_main_hidden),
            ..Self::empty("quick_input_requested")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn target_bot_selected(bot_id: impl Into<String>) -> Self {
        Self {
            bot_id: Some(bot_id.into()),
            ..Self::empty("target_bot_selected")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn voice_hold_start(bot_id: Option<String>) -> Self {
        Self {
            bot_id,
            ..Self::empty("voice_hold_start")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn voice_hold_cancel_zone(cancelling: bool) -> Self {
        Self {
            cancelling: Some(cancelling),
            ..Self::empty("voice_hold_cancel_zone")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn voice_hold_end(cancelled: bool) -> Self {
        Self {
            cancelled: Some(cancelled),
            ..Self::empty("voice_hold_end")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn work_panel_changed(open: bool, kind: Option<geometry::PetWorkStatusKind>) -> Self {
        Self {
            active: Some(open),
            action: kind.map(|k| k.as_str().into()),
            ..Self::empty("work_panel_changed")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn work_item_clicked(
        kind: geometry::PetWorkStatusKind,
        bot_id: impl Into<String>,
        work_id: Option<String>,
    ) -> Self {
        Self {
            action: Some(kind.as_str().into()),
            bot_id: Some(bot_id.into()),
            work_id,
            ..Self::empty("work_item_clicked")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn work_unseen_dismissed(
        bot_id: impl Into<String>,
        work_id: impl Into<String>,
    ) -> Self {
        Self {
            bot_id: Some(bot_id.into()),
            work_id: Some(work_id.into()),
            ..Self::empty("work_unseen_dismissed")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn work_unseen_clear_all() -> Self {
        Self::empty("work_unseen_clear_all")
    }

    #[cfg(target_os = "linux")]
    pub fn pet_interacted(reason: impl Into<String>) -> Self {
        Self {
            reason: Some(reason.into()),
            ..Self::empty("pet_interacted")
        }
    }

    #[cfg(target_os = "linux")]
    pub fn pet_visibility_changed(visible: bool) -> Self {
        Self {
            active: Some(visible),
            ..Self::empty("pet_visibility_changed")
        }
    }
}

pub trait PetPlatformBackend {
    fn probe() -> PetCapability;
    fn show(&mut self, state: &PetRenderState, pos: Option<&PetPosition>) -> PetOpResult;
    fn hide(&mut self) -> PetOpResult;
    fn update(&mut self, state: &PetRenderState) -> PetOpResult;
    fn reset_position(&mut self) -> Result<PetPosition, String>;
    fn set_hide_on_close(&mut self, enabled: bool) -> Result<(), String>;
    fn set_fullscreen_watch(&mut self, enabled: bool) -> Result<(), String>;
    fn focus_main_window(&mut self) -> Result<(), String>;
    fn hide_main_window(&mut self) -> Result<(), String>;
    fn quit_app(&mut self) -> Result<(), String>;
}

static PET_EVENTS: OnceLock<(
    async_channel::Sender<PetNativeEvent>,
    async_channel::Receiver<PetNativeEvent>,
)> = OnceLock::new();

fn events() -> &'static (
    async_channel::Sender<PetNativeEvent>,
    async_channel::Receiver<PetNativeEvent>,
) {
    PET_EVENTS.get_or_init(|| async_channel::bounded(64))
}

#[cfg(target_os = "linux")]
pub(crate) fn push_event(event: PetNativeEvent) {
    enqueue_event(&events().0, event);
}

#[cfg(target_os = "linux")]
fn enqueue_event(tx: &async_channel::Sender<PetNativeEvent>, event: PetNativeEvent) {
    if let Err(async_channel::TrySendError::Full(event)) = tx.try_send(event) {
        // Never block GTK. If gesture history has been lost, stop recording without sending audio.
        match event.kind.as_str() {
            "voice_hold_end" => { let _ = tx.force_send(PetNativeEvent::voice_hold_end(true)); }
            "window_lost" => { let _ = tx.force_send(event); }
            _ => {}
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn a_slow_consumer_still_receives_voice_cancellation_and_window_loss() {
    let (tx, rx) = async_channel::bounded(4);
    enqueue_event(&tx, PetNativeEvent::voice_hold_start(Some("bot".into())));
    assert_eq!(rx.try_recv().unwrap().kind, "voice_hold_start");
    for i in 0..12 {
        enqueue_event(&tx, PetNativeEvent::voice_hold_cancel_zone(i % 2 == 0));
    }
    enqueue_event(&tx, PetNativeEvent::voice_hold_end(true));
    enqueue_event(&tx, PetNativeEvent::window_lost("test"));
    let pending = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
    assert!(pending.contains(&PetNativeEvent::voice_hold_end(true)));
    assert!(pending.contains(&PetNativeEvent::window_lost("test")));
    for _ in 0..4 {
        enqueue_event(&tx, PetNativeEvent::pet_hover_changed(true));
    }
    enqueue_event(&tx, PetNativeEvent::voice_hold_end(false));
    assert_eq!(std::iter::from_fn(|| rx.try_recv().ok()).last(), Some(PetNativeEvent::voice_hold_end(true)));
}

pub async fn next_event() -> Option<PetNativeEvent> {
    events().1.recv().await.ok()
}

pub async fn probe() -> PetCapability {
    #[cfg(target_os = "linux")]
    {
        linux::run_on_main(|_| linux::LinuxPetBackend::probe())
            .await
            .unwrap_or_else(|detail| PetCapability::unavailable("window_init_failed", detail))
    }
    #[cfg(not(target_os = "linux"))]
    {
        stub::StubPetBackend::probe()
    }
}

pub async fn show(state: PetRenderState, position: Option<PetPosition>) -> PetOpResult {
    #[cfg(target_os = "linux")]
    {
        linux::run_on_main(move |backend| backend.show(&state, position.as_ref()))
            .await
            .unwrap_or_else(|detail| PetOpResult {
                ok: false,
                reason: Some("window_init_failed".into()),
                detail: Some(detail),
            })
    }
    #[cfg(not(target_os = "linux"))]
    {
        let mut backend = stub::StubPetBackend;
        backend.show(&state, position.as_ref())
    }
}

pub async fn hide() -> PetOpResult {
    #[cfg(target_os = "linux")]
    {
        linux::run_on_main(|backend| backend.hide())
            .await
            .unwrap_or_else(|detail| PetOpResult {
                ok: false,
                reason: Some("window_init_failed".into()),
                detail: Some(detail),
            })
    }
    #[cfg(not(target_os = "linux"))]
    {
        let mut backend = stub::StubPetBackend;
        backend.hide()
    }
}

pub async fn update(state: PetRenderState) -> PetOpResult {
    #[cfg(target_os = "linux")]
    {
        linux::run_on_main(move |backend| backend.update(&state))
            .await
            .unwrap_or_else(|detail| PetOpResult {
                ok: false,
                reason: Some("window_init_failed".into()),
                detail: Some(detail),
            })
    }
    #[cfg(not(target_os = "linux"))]
    {
        let mut backend = stub::StubPetBackend;
        backend.update(&state)
    }
}

pub async fn reset_position() -> Result<PetPosition, String> {
    #[cfg(target_os = "linux")]
    {
        linux::run_on_main(|backend| backend.reset_position()).await?
    }
    #[cfg(not(target_os = "linux"))]
    {
        let mut backend = stub::StubPetBackend;
        backend.reset_position()
    }
}

pub async fn set_hide_on_close(enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        linux::run_on_main(move |backend| backend.set_hide_on_close(enabled)).await?
    }
    #[cfg(not(target_os = "linux"))]
    {
        let mut backend = stub::StubPetBackend;
        backend.set_hide_on_close(enabled)
    }
}

pub async fn set_fullscreen_watch(enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        linux::run_on_main(move |backend| backend.set_fullscreen_watch(enabled)).await?
    }
    #[cfg(not(target_os = "linux"))]
    {
        let mut backend = stub::StubPetBackend;
        backend.set_fullscreen_watch(enabled)
    }
}

pub async fn focus_main_window() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        linux::run_on_main(|backend| backend.focus_main_window()).await?
    }
    #[cfg(not(target_os = "linux"))]
    {
        let mut backend = stub::StubPetBackend;
        backend.focus_main_window()
    }
}

pub async fn hide_main_window() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        linux::run_on_main(|backend| backend.hide_main_window()).await?
    }
    #[cfg(not(target_os = "linux"))]
    {
        let mut backend = stub::StubPetBackend;
        backend.hide_main_window()
    }
}

pub async fn quit_app() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        linux::run_on_main(|backend| backend.quit_app()).await?
    }
    #[cfg(not(target_os = "linux"))]
    {
        let mut backend = stub::StubPetBackend;
        backend.quit_app()
    }
}
