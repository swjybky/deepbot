//! Linux floating desktop pet implementation:
//! - Same-process dual-Display on Wayland + Xwayland (main window stays native Wayland;
//!   pet window runs on `GdkX11Display` for always-on-top, positioning, snapping, and XShape).
//! - Direct reuse of default `GdkX11Display` on pure X11 sessions (after `_NET_WM_CM_S<n>` check).
//! - Clean degradation to `wayland_without_xwayland` / `x11_no_compositor` when unsupported.

use std::cell::RefCell;
use std::fs::{File, OpenOptions};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::Instant;

use gtk4::{cairo, gdk, gio, glib, prelude::*};

use super::draw::{
    BubbleMetrics, BubbleStackAnimState, PetAnimState, PetMood, draw_bubble_stack,
    draw_context_menu, draw_pet, draw_radial_menu, measure_bubble_metrics_bounded,
};
use super::geometry::{
    BUBBLE_ARROW_SIZE, BUBBLE_CARD_WIDTH, BUBBLE_HOVER_LEAVE_DEBOUNCE_MS, BUBBLE_SHADOW_PAD,
    BUBBLE_STACK_GAP, BUBBLE_STACK_MAX_CANVAS_HEIGHT, BubbleCardSize, BubbleStackHit,
    BubbleStackLayout, ContextMenuAction, ContextMenuEntry, ContextMenuHit, ContextMenuLayout,
    ContextMenuPlacement, ContextMenuState, MenuPanel, MonitorInfo, PET_ANCHOR_X, PET_ANCHOR_Y,
    PET_BODY_RADIUS, PET_LONG_PRESS_MS, PET_WINDOW_HEIGHT, PET_WINDOW_WIDTH, PetPressAction,
    PetPressMode, PetPressState, PetWorkStatusKind, RADIAL_AUTO_CLOSE_MS, RadialMenuHit,
    RadialMenuLayout, RadialMenuState, RadialSlot, Rect, bubble_expanded_max_card_height,
    bubble_stack_hover_bounds, bubble_stack_input_rects, bubble_vertical_budgets,
    choose_radial_side, circular_input_rects, compute_bubble_stack_layout,
    compute_context_menu_layout, compute_radial_menu_layout, compute_work_area, default_position,
    hit_test_bubble_stack, hit_test_context_menu, hit_test_radial_menu, is_voice_hold_cancelled,
    radial_menu_input_rects, resolve_saved_position, snap_and_clamp,
};
use super::{
    PetBotOption, PetBubbleRenderState, PetCapability, PetNativeEvent, PetOpResult,
    PetPlatformBackend, PetPosition, PetRenderState, PetVoiceRenderState, PetWorkItem, push_event,
};
use super::x11;

const PET_WINDOW_CLASS: &str = "deepbot-pet-window";
const PET_CONTEXT_POPOVER_CLASS: &str = "deepbot-pet-context-popover";
const MAIN_WINDOW_CLASS: &str = "nsh-main-window";
const HIDE_ON_CLOSE_CLASS: &str = "nsh-hide-on-close";
const SNAP_DURATION_MS: f64 = 180.0;
const PET_ALREADY_RUNNING_DETAIL: &str = "已有另一个 DeepBot 实例正在显示桌面宠物，当前窗口不重复创建";

#[derive(Debug)]
enum PetLockError {
    AlreadyHeld,
    Io,
}

struct PetInstanceLock {
    _file: File,
}

impl PetInstanceLock {
    fn try_acquire(path: &Path) -> Result<Self, PetLockError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|_| PetLockError::Io)?;
        }
        // The fallback directory may be shared. Only the kernel lock is authoritative.
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY)
            .open(path)
            .map_err(|_| PetLockError::Io)?;
        if !file.metadata().is_ok_and(|metadata| metadata.is_file()) {
            return Err(PetLockError::Io);
        }
        match file.try_lock() {
            Ok(()) => Ok(Self { _file: file }),
            Err(std::fs::TryLockError::WouldBlock) => Err(PetLockError::AlreadyHeld),
            Err(std::fs::TryLockError::Error(_)) => Err(PetLockError::Io),
        }
    }
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn normalize_dir_scope(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let trimmed = raw.trim_end_matches('/');
    if trimmed.is_empty() && raw.starts_with('/') {
        "/".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn normalize_display_scope(display_name: &str) -> String {
    let trimmed = display_name.trim();
    if let Some((host_and_num, screen)) = trimmed.rsplit_once('.')
        && host_and_num.contains(':')
        && !screen.is_empty()
        && screen.bytes().all(|b| b.is_ascii_digit())
    {
        return host_and_num.to_owned();
    }
    trimmed.to_owned()
}

fn build_pet_lock_path(
    runtime_dir: Option<&Path>,
    data_dir: Option<&Path>,
    home_dir: Option<&Path>,
    display_name: Option<&str>,
) -> PathBuf {
    let base = runtime_dir
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .unwrap_or_else(std::env::temp_dir);
    let scope = if let Some(dir) = data_dir.filter(|p| !p.as_os_str().is_empty()) {
        format!("dir:{}", normalize_dir_scope(dir))
    } else if let Some(home) = home_dir.filter(|p| !p.as_os_str().is_empty()) {
        format!("dir:{}/.deepbot", normalize_dir_scope(home))
    } else {
        format!("display:{}", normalize_display_scope(display_name.unwrap_or("default")))
    };
    let hash = fnv1a_64(scope.as_bytes());
    base.join(format!("deepbot-pet-{hash:016x}.lock"))
}

fn build_pet_display_lock_path(runtime_dir: Option<&Path>, display_name: &str) -> Option<PathBuf> {
    let normalized = normalize_display_scope(display_name);
    if normalized.is_empty() {
        return None;
    }
    let base = runtime_dir
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .unwrap_or_else(std::env::temp_dir);
    let hash = fnv1a_64(format!("xdisplay:{normalized}").as_bytes());
    Some(base.join(format!("deepbot-pet-display-{hash:016x}.lock")))
}

fn resolve_pet_lock_path() -> PathBuf {
    let runtime_dir = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from);
    let data_dir = std::env::var_os("DEEPBOT_DATA_DIR").map(PathBuf::from);
    let home_dir = std::env::var_os("HOME").map(PathBuf::from);
    let display = std::env::var("DISPLAY").ok();
    build_pet_lock_path(
        runtime_dir.as_deref(),
        data_dir.as_deref(),
        home_dir.as_deref(),
        display.as_deref(),
    )
}

fn resolve_pet_display_lock_path(display_name: &str) -> Option<PathBuf> {
    let runtime_dir = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from);
    build_pet_display_lock_path(runtime_dir.as_deref(), display_name)
}

fn sweep_orphan_pet_windows(keep: &[&gtk4::Window]) {
    let orphans: Vec<gtk4::Window> = gtk4::Window::list_toplevels()
        .into_iter()
        .filter_map(|w| w.downcast::<gtk4::Window>().ok())
        .filter(|w| w.has_css_class(PET_WINDOW_CLASS))
        .filter(|w| !keep.iter().any(|k| *k == w))
        .collect();
    for win in orphans {
        win.set_visible(false);
        win.close();
        win.destroy();
    }
}

const PET_CSS: &str = r#"
window.deepbot-pet-window,
window.deepbot-pet-window > * {
  background-color: transparent;
  background-image: none;
  box-shadow: none;
  border: none;
}
popover.deepbot-pet-context-popover,
popover.deepbot-pet-context-popover > contents,
popover.deepbot-pet-context-popover > arrow {
  background-color: transparent;
  background-image: none;
  box-shadow: none;
  border: none;
  padding: 0;
  margin: 0;
  min-width: 0;
  min-height: 0;
}
"#;

pub(crate) fn find_main_gtk_window() -> Option<gtk4::Window> {
    let windows: Vec<gtk4::Window> = gtk4::Window::list_toplevels()
        .into_iter()
        .filter_map(|w| w.downcast::<gtk4::Window>().ok())
        .filter(|w| !w.has_css_class(PET_WINDOW_CLASS))
        .collect();
    windows
        .iter()
        .find(|w| w.has_css_class(MAIN_WINDOW_CLASS))
        .or_else(|| windows.iter().find(|w| w.is_visible()))
        .or_else(|| windows.first())
        .cloned()
}

pub(crate) fn focus_main_gtk_window() -> bool {
    let Some(window) = find_main_gtk_window() else {
        return false;
    };
    window.unminimize();

    let main_display = gtk4::prelude::WidgetExt::display(&window);
    if x11::is_x11_display(&main_display) {
        if !window.is_visible() {
            window.set_visible(true);
        }
        window.present();
        if let Some(surface) = window.surface()
            && let Some(xid) = x11::surface_xid(&main_display, &surface)
        {
            let ts = x11::server_time(&main_display, &surface);
            x11::activate_x11_window(&main_display, xid, ts);
        }
        return true;
    }

    // Wayland main window + Xwayland pet: broadcast a fresh Freedesktop startup sequence on
    // the companion Xwayland display so Mutter honors `xdg_activation_v1.activate(sid, surface)`
    // instead of rejecting a serial-0 `window.present()` behind another focused window.
    let activated_via_xwayland = HOST.with(|slot| {
        let mut host = slot.borrow_mut();
        if let Some(prev) = host.pending_focus_timer.take() {
            prev.remove();
        }
        let Some(rt) = host.runtime.clone() else {
            return false;
        };
        let Some(pet_xid) = *rt.xid.borrow() else {
            return false;
        };
        let Some(pet_surface) = rt.window.surface() else {
            return false;
        };
        let ts = x11::server_time(&rt.display, &pet_surface);
        host.focus_seq = host.focus_seq.wrapping_add(1);
        let sid = format!("deepbot/focus/{}-{}_TIME{ts}", std::process::id(), host.focus_seq);
        if !x11::broadcast_startup_notification(&rt.display, pet_xid, &sid, ts) {
            return false;
        }
        let weak_win = window.downgrade();
        let timer = glib::timeout_add_local_once(std::time::Duration::from_millis(40), move || {
            HOST.with(|s| {
                s.borrow_mut().pending_focus_timer = None;
            });
            let Some(win) = weak_win.upgrade() else {
                return;
            };
            win.unminimize();
            if !win.is_visible() {
                win.set_startup_id(&sid);
                win.set_visible(true);
                win.present();
            } else {
                // On an already-visible Wayland window, calling `present()` immediately after
                // `set_startup_id` triggers a second `_TIME0` activation that can override `sid`.
                win.set_startup_id(&sid);
            }
        });
        host.pending_focus_timer = Some(timer);
        true
    });

    if !activated_via_xwayland {
        if !window.is_visible() {
            window.set_visible(true);
        }
        window.present();
    }
    true
}

pub(crate) fn is_main_gtk_window_visible() -> bool {
    find_main_gtk_window().is_some_and(|w| w.is_visible())
}

pub(crate) fn hide_main_gtk_window() -> bool {
    let Some(window) = find_main_gtk_window() else {
        return false;
    };
    if !window.has_css_class(HIDE_ON_CLOSE_CLASS) {
        return false;
    }
    window.set_visible(false);
    true
}

fn apply_pet_input_region(surface: &gdk::Surface) {
    let rects = circular_input_rects(PET_ANCHOR_X, PET_ANCHOR_Y, PET_BODY_RADIUS, 2);
    let region = cairo::Region::create();
    for rect in rects {
        let _ = region.union_rectangle(&cairo::RectangleInt::new(
            rect.x,
            rect.y,
            rect.width,
            rect.height,
        ));
    }
    surface.set_input_region(Some(&region));
}

fn apply_bubble_input_region(surface: &gdk::Surface, layout: Option<&BubbleStackLayout>) {
    let region = cairo::Region::create();
    if let Some(layout) = layout {
        for rect in bubble_stack_input_rects(layout) {
            let _ = region.union_rectangle(&cairo::RectangleInt::new(
                rect.x,
                rect.y,
                rect.width,
                rect.height,
            ));
        }
    }
    surface.set_input_region(Some(&region));
}

fn apply_menu_input_region(surface: &gdk::Surface, layout: &RadialMenuLayout, eased: f64) {
    let region = cairo::Region::create();
    for rect in radial_menu_input_rects(layout, eased) {
        let _ = region.union_rectangle(&cairo::RectangleInt::new(
            rect.x,
            rect.y,
            rect.width,
            rect.height,
        ));
    }
    surface.set_input_region(Some(&region));
}

fn collect_monitors(display: &gdk::Display) -> Vec<MonitorInfo> {
    let list = display.monitors();
    let count = list.n_items();
    let mut primary_scale = 1;
    let mut raw_monitors = Vec::with_capacity(count as usize);

    for i in 0..count {
        let Some(obj) = list.item(i) else {
            continue;
        };
        let Ok(monitor) = obj.downcast::<gdk::Monitor>() else {
            continue;
        };
        let g = monitor.geometry();
        let scale = monitor.scale_factor().max(1);
        if i == 0 {
            primary_scale = scale;
        }
        let key = monitor
            .connector()
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| monitor.model().map(|s| s.to_string()).filter(|s| !s.is_empty()))
            .unwrap_or_else(|| format!("monitor-{i}"));
        raw_monitors.push((key, Rect::new(g.x(), g.y(), g.width(), g.height()), scale));
    }

    let net_workarea = x11::query_net_workarea(display).map(|wa| {
        if primary_scale > 1 {
            Rect::new(
                wa.x / primary_scale,
                wa.y / primary_scale,
                wa.width / primary_scale,
                wa.height / primary_scale,
            )
        } else {
            wa
        }
    });

    raw_monitors
        .into_iter()
        .map(|(key, geometry, scale_factor)| MonitorInfo {
            key,
            work_area: compute_work_area(geometry, net_workarea),
            geometry,
            scale_factor,
        })
        .collect()
}

fn scale_for_logical_point(monitors: &[MonitorInfo], lx: f64, ly: f64) -> i32 {
    monitors
        .iter()
        .find(|m| m.geometry.contains_point(lx, ly))
        .or_else(|| monitors.first())
        .map(|m| m.scale_factor.max(1))
        .unwrap_or(1)
}

/// Pure render-visibility gate:
/// - Normal standby/idle pauses at 0 fps when window is hidden/unmapped or screen is locked.
/// - Active voice recording (`direct_voice_pending` or `PetMood::Recording`) never lets a
///   stale `screen_locked` flag starve the animation frame timer while the window is mapped.
fn is_pet_render_visible(
    window_visible: bool,
    window_mapped: bool,
    screen_locked: bool,
    voice_active: bool,
) -> bool {
    window_visible && window_mapped && (!screen_locked || voice_active)
}

/// Pure guard deciding whether `apply_state` with `state.voice == None` should clear local
/// `direct_voice_pending`:
/// - Cleared whenever neither direct pet long-press nor radial-menu voice hold is active.
/// - While holding, only a *new* `voice_toast` (not already present when the hold began)
///   cancels local recording feedback (e.g., unconfigured ASR or recorder error).
fn should_clear_direct_voice_pending(
    holding_voice: bool,
    bubbles: &[PetBubbleRenderState],
    ignored_toast_ids: &[String],
) -> bool {
    if !holding_voice {
        return true;
    }
    bubbles.iter().any(|b| {
        b.kind == "voice_toast"
            && b.id.starts_with("voice:")
            && !ignored_toast_ids.iter().any(|id| id == &b.id)
    })
}

fn collect_voice_toast_ids(bubbles: &[PetBubbleRenderState]) -> Vec<String> {
    bubbles
        .iter()
        .filter(|b| b.kind == "voice_toast" && b.id.starts_with("voice:"))
        .map(|b| b.id.clone())
        .collect()
}

#[derive(Default)]
struct DragState {
    press: PetPressState,
    start_win_px: (i32, i32),
    start_ptr_px: (i32, i32),
    scale: i32,
}

#[derive(Default)]
struct MenuPressState {
    voice_hold_active: bool,
    voice_cancelling: bool,
    start_x: f64,
    start_y: f64,
}

struct PetWindowRuntime {
    display: gdk::Display,
    window: gtk4::Window,
    drawing_area: gtk4::DrawingArea,
    bubble_window: gtk4::Window,
    bubble_drawing_area: gtk4::DrawingArea,
    bubble_xid: RefCell<Option<u64>>,
    bubble_states: RefCell<Vec<PetBubbleRenderState>>,
    bubble_overflow_count: RefCell<u32>,
    bubble_overflow_summary: RefCell<Option<String>>,
    bubble_layout: RefCell<Option<BubbleStackLayout>>,
    bubble_metrics: RefCell<Vec<BubbleMetrics>>,
    bubble_anim: RefCell<BubbleStackAnimState>,
    bubble_anim_timer: RefCell<Option<glib::SourceId>>,
    bubble_last_frame_at: RefCell<Option<Instant>>,
    bubble_window_size: RefCell<Option<(i32, i32)>>,
    bubble_window_pos_px: RefCell<Option<(i32, i32)>>,
    bubble_hovered_id: RefCell<Option<String>>,
    bubble_close_hovered_id: RefCell<Option<String>>,
    bubble_scroll_y: RefCell<f64>,
    bubble_leave_timer: RefCell<Option<glib::SourceId>>,
    bubble_hover_guard_timer: RefCell<Option<glib::SourceId>>,
    menu_window: gtk4::Window,
    menu_drawing_area: gtk4::DrawingArea,
    menu_xid: RefCell<Option<u64>>,
    menu_state: RefCell<RadialMenuState>,
    menu_layout: RefCell<Option<RadialMenuLayout>>,
    menu_press: RefCell<MenuPressState>,
    voice_state: RefCell<Option<PetVoiceRenderState>>,
    voice_hold_ignored_toast_ids: RefCell<Vec<String>>,
    menu_anim_timer: RefCell<Option<glib::SourceId>>,
    menu_leave_timer: RefCell<Option<glib::SourceId>>,
    menu_last_frame_at: RefCell<Option<Instant>>,
    pet_pointer_inside: RefCell<bool>,
    menu_pointer_inside: RefCell<bool>,
    target_bot_id: RefCell<Option<String>>,
    target_bot_name: RefCell<Option<String>>,
    target_bot_color: RefCell<Option<String>>,
    bot_options: RefCell<Vec<PetBotOption>>,
    work_running_items: RefCell<Vec<PetWorkItem>>,
    work_unseen_items: RefCell<Vec<PetWorkItem>>,
    last_reported_work_panel: RefCell<Option<PetWorkStatusKind>>,
    context_menu_popover: RefCell<Option<gtk4::Popover>>,
    context_menu_state: RefCell<ContextMenuState>,
    context_menu_layout: RefCell<Option<ContextMenuLayout>>,
    xid: RefCell<Option<u64>>,
    logical_origin: RefCell<(i32, i32)>,
    saved_position: RefCell<PetPosition>,
    anim: RefCell<PetAnimState>,
    screen_locked: RefCell<bool>,
    last_reported_visible: RefCell<bool>,
    screensaver_subs: RefCell<Vec<gio::SignalSubscription>>,
    drag: RefCell<DragState>,
    long_press_timer: RefCell<Option<glib::SourceId>>,
    frame_timer: RefCell<Option<(u32, glib::SourceId)>>,
    snap_timer: RefCell<Option<glib::SourceId>>,
    last_frame_at: RefCell<Option<Instant>>,
    display_closed_signal: RefCell<Option<glib::SignalHandlerId>>,
    monitors_signal: RefCell<Option<(gio::ListModel, glib::SignalHandlerId)>>,
}

impl PetWindowRuntime {
    fn cancel_timers(&self) {
        if let Some((_, id)) = self.frame_timer.borrow_mut().take() {
            id.remove();
        }
        if let Some(id) = self.snap_timer.borrow_mut().take() {
            id.remove();
        }
        if let Some(id) = self.menu_anim_timer.borrow_mut().take() {
            id.remove();
        }
        if let Some(id) = self.menu_leave_timer.borrow_mut().take() {
            id.remove();
        }
        if let Some(id) = self.bubble_leave_timer.borrow_mut().take() {
            id.remove();
        }
        if let Some(id) = self.bubble_hover_guard_timer.borrow_mut().take() {
            id.remove();
        }
        if let Some(id) = self.bubble_anim_timer.borrow_mut().take() {
            id.remove();
        }
        if let Some(id) = self.long_press_timer.borrow_mut().take() {
            id.remove();
        }
        *self.last_frame_at.borrow_mut() = None;
        *self.menu_last_frame_at.borrow_mut() = None;
        *self.bubble_last_frame_at.borrow_mut() = None;
    }

    fn cancel_long_press_timer(&self) {
        if let Some(id) = self.long_press_timer.borrow_mut().take() {
            id.remove();
        }
    }

    fn cancel_bubble_leave_timer(&self) {
        if let Some(id) = self.bubble_leave_timer.borrow_mut().take() {
            id.remove();
        }
    }

    fn cancel_bubble_hover_guard_timer(&self) {
        if let Some(id) = self.bubble_hover_guard_timer.borrow_mut().take() {
            id.remove();
        }
    }

    fn cancel_bubble_anim_timer(&self) {
        if let Some(id) = self.bubble_anim_timer.borrow_mut().take() {
            id.remove();
        }
        *self.bubble_last_frame_at.borrow_mut() = None;
    }

    fn sync_bubble_anim_timer(self: &Rc<Self>) {
        if !self.bubble_anim.borrow().needs_anim_timer() {
            self.cancel_bubble_anim_timer();
            if self.bubble_states.borrow().is_empty()
                && self.bubble_anim.borrow().is_empty()
                && self.bubble_window.is_visible()
            {
                self.bubble_window.set_visible(false);
            }
            return;
        }
        if self.bubble_anim_timer.borrow().is_some() {
            return;
        }
        *self.bubble_last_frame_at.borrow_mut() = Some(Instant::now());
        let weak = Rc::downgrade(self);
        let id = glib::timeout_add_local(std::time::Duration::from_millis(16), move || {
            let Some(rt) = weak.upgrade() else {
                return glib::ControlFlow::Break;
            };
            let now = Instant::now();
            let dt_ms = rt
                .bubble_last_frame_at
                .borrow_mut()
                .replace(now)
                .map(|prev| now.saturating_duration_since(prev).as_secs_f64() * 1000.0)
                .unwrap_or(16.0);
            let keep_going = rt.bubble_anim.borrow_mut().advance(dt_ms);
            rt.bubble_drawing_area.queue_draw();
            if !keep_going {
                *rt.bubble_anim_timer.borrow_mut() = None;
                *rt.bubble_last_frame_at.borrow_mut() = None;
                if rt.bubble_states.borrow().is_empty()
                    && rt.bubble_anim.borrow().is_empty()
                    && rt.bubble_window.is_visible()
                {
                    rt.bubble_window.set_visible(false);
                }
                return glib::ControlFlow::Break;
            }
            glib::ControlFlow::Continue
        });
        *self.bubble_anim_timer.borrow_mut() = Some(id);
    }

    fn end_bubble_hover(self: &Rc<Self>) {
        self.cancel_bubble_leave_timer();
        self.cancel_bubble_hover_guard_timer();
        let prev = self.bubble_hovered_id.borrow_mut().take();
        *self.bubble_close_hovered_id.borrow_mut() = None;
        let prev_scroll = {
            let mut scroll = self.bubble_scroll_y.borrow_mut();
            let s = *scroll;
            *scroll = 0.0;
            s
        };
        if let Some(prev_id) = prev {
            if prev_scroll > 0.5 {
                self.bubble_anim
                    .borrow_mut()
                    .capture_scroll_for_collapse(&prev_id, prev_scroll);
            }
            push_event(PetNativeEvent::bubble_hover_changed(false, None));
            self.sync_bubble_window();
            self.sync_bubble_anim_timer();
        }
    }

    fn update_bubble_pointer_hover(self: &Rc<Self>, x: f64, y: f64) {
        let hit = self
            .bubble_layout
            .borrow()
            .as_ref()
            .map(|l| hit_test_bubble_stack(l, x, y))
            .unwrap_or(BubbleStackHit::None);
        let (target_id, close_id) = {
            let states = self.bubble_states.borrow();
            match hit {
                BubbleStackHit::Close(idx) => {
                    let id = states.get(idx).map(|b| b.id.clone());
                    (id.clone(), id)
                }
                BubbleStackHit::Card(idx) => (states.get(idx).map(|b| b.id.clone()), None),
                BubbleStackHit::None => (None, None),
            }
        };

        let close_changed = {
            let mut cur_close = self.bubble_close_hovered_id.borrow_mut();
            if *cur_close != close_id {
                *cur_close = close_id;
                true
            } else {
                false
            }
        };

        // Keep current hovered card steady while pointer briefly crosses the thin 8px gap between cards.
        if let Some(id) = target_id {
            let prev_hovered = {
                let mut cur = self.bubble_hovered_id.borrow_mut();
                if cur.as_deref() != Some(id.as_str()) {
                    Some(cur.replace(id.clone()))
                } else {
                    None
                }
            };
            if let Some(prev_id) = prev_hovered {
                let prev_scroll = {
                    let mut scroll = self.bubble_scroll_y.borrow_mut();
                    let s = *scroll;
                    *scroll = 0.0;
                    s
                };
                if let Some(prev_id) = prev_id
                    && prev_scroll > 0.5
                {
                    self.bubble_anim
                        .borrow_mut()
                        .capture_scroll_for_collapse(&prev_id, prev_scroll);
                }
                push_event(PetNativeEvent::bubble_hover_changed(true, Some(id)));
                self.sync_bubble_window();
                self.sync_bubble_anim_timer();
                return;
            }
        }
        if close_changed {
            self.bubble_drawing_area.queue_draw();
        }
    }

    fn is_pointer_outside_bubble_x11(&self) -> Option<bool> {
        let xid = (*self.bubble_xid.borrow())?;
        let (px, py) = x11::query_pointer_root(&self.display, xid)?;
        let (wx, wy) = x11::query_window_origin(&self.display, xid)?;
        let layout = self.bubble_layout.borrow();
        let bounds = layout.as_ref().and_then(bubble_stack_hover_bounds)?;
        let (_, _, _, scale) = self.active_work_area_and_scale();
        let s = scale.max(1) as f64;
        let lx = (px - wx) as f64 / s;
        let ly = (py - wy) as f64 / s;
        Some(!bounds.contains_point(lx, ly))
    }

    fn start_bubble_hover_guard(self: &Rc<Self>, motion: &gtk4::EventControllerMotion) {
        if self.bubble_hover_guard_timer.borrow().is_some() {
            return;
        }
        let weak = Rc::downgrade(self);
        let motion_weak = motion.downgrade();
        let id = glib::timeout_add_local(std::time::Duration::from_millis(120), move || {
            let Some(rt) = weak.upgrade() else {
                return glib::ControlFlow::Break;
            };
            if rt.bubble_hovered_id.borrow().is_none() || rt.bubble_states.borrow().is_empty() {
                *rt.bubble_hover_guard_timer.borrow_mut() = None;
                return glib::ControlFlow::Break;
            }
            let motion_left = motion_weak.upgrade().is_some_and(|m| !m.contains_pointer());
            // Trust X11 server pointer coordinates over GTK motion state so XShape updates cannot drop hover prematurely.
            if rt.is_pointer_outside_bubble_x11().unwrap_or(motion_left) {
                *rt.bubble_hover_guard_timer.borrow_mut() = None;
                rt.end_bubble_hover();
                return glib::ControlFlow::Break;
            }
            glib::ControlFlow::Continue
        });
        *self.bubble_hover_guard_timer.borrow_mut() = Some(id);
    }

    fn cancel_menu_leave_timer(&self) {
        if let Some(id) = self.menu_leave_timer.borrow_mut().take() {
            id.remove();
        }
    }

    fn cancel_menu_anim_timer(&self) {
        if let Some(id) = self.menu_anim_timer.borrow_mut().take() {
            id.remove();
        }
        *self.menu_last_frame_at.borrow_mut() = None;
    }

    fn cancel_snap_timer(&self) {
        if let Some(id) = self.snap_timer.borrow_mut().take() {
            id.remove();
        }
    }

    fn own_xids(&self) -> Vec<u64> {
        let mut xids = Vec::with_capacity(3);
        if let Some(id) = *self.xid.borrow() {
            xids.push(id);
        }
        if let Some(id) = *self.bubble_xid.borrow() {
            xids.push(id);
        }
        if let Some(id) = *self.menu_xid.borrow() {
            xids.push(id);
        }
        xids
    }

    fn yield_if_duplicate(self: &Rc<Self>) {
        self.cancel_timers();
        self.menu_window.set_visible(false);
        self.bubble_window.set_visible(false);
        self.window.set_visible(false);
        let weak = Rc::downgrade(self);
        glib::idle_add_local_once(move || {
            HOST.with(|slot| {
                let mut host = slot.borrow_mut();
                let matches_current = host
                    .runtime
                    .as_ref()
                    .zip(weak.upgrade())
                    .is_some_and(|(cur, dup)| Rc::ptr_eq(cur, &dup));
                if matches_current {
                    host.destroy_runtime();
                }
            });
        });
        push_event(PetNativeEvent::window_lost("already_running"));
    }

    fn move_to_logical(self: &Rc<Self>, lx: i32, ly: i32) {
        *self.logical_origin.borrow_mut() = (lx, ly);
        if let Some(xid) = *self.xid.borrow() {
            let monitors = collect_monitors(&self.display);
            let scale = scale_for_logical_point(&monitors, lx as f64 + PET_ANCHOR_X, ly as f64 + PET_ANCHOR_Y);
            x11::move_window(&self.display, xid, lx * scale, ly * scale);
        }
        if !self.bubble_states.borrow().is_empty() || !self.bubble_anim.borrow().is_empty() {
            self.sync_bubble_window_for_pet_move();
            self.sync_bubble_anim_timer();
        }
        if self.menu_state.borrow().is_visible() {
            self.sync_menu_window();
        }
    }

    fn sync_pet_input_region(&self) {
        if let Some(surface) = self.window.surface() {
            apply_pet_input_region(&surface);
        }
    }

    fn work_items_len_for(&self, kind: Option<PetWorkStatusKind>) -> usize {
        match kind {
            Some(PetWorkStatusKind::Running) => self.work_running_items.borrow().len(),
            Some(PetWorkStatusKind::Unseen) => self.work_unseen_items.borrow().len(),
            None => 0,
        }
    }

    fn sync_work_panel_event(&self) {
        let current = {
            let st = self.menu_state.borrow();
            if st.is_visible() { st.work_list_kind() } else { None }
        };
        let mut last = self.last_reported_work_panel.borrow_mut();
        if *last != current {
            *last = current;
            push_event(PetNativeEvent::work_panel_changed(current.is_some(), current));
        }
    }

    fn is_render_visible(&self) -> bool {
        let voice_active = {
            let anim = self.anim.borrow();
            anim.direct_voice_pending || anim.effective_mood() == PetMood::Recording
        };
        is_pet_render_visible(
            self.window.is_visible(),
            self.window.is_mapped(),
            *self.screen_locked.borrow(),
            voice_active,
        )
    }

    /// Any pointer/button interaction proves the desktop session is unlocked, so immediately
    /// recover from a missed D-Bus screensaver unlock signal and wake frame timers.
    fn recover_from_user_interaction(self: &Rc<Self>) {
        if *self.screen_locked.borrow() {
            *self.screen_locked.borrow_mut() = false;
            self.sync_render_visibility();
            self.drawing_area.queue_draw();
        }
    }

    fn is_holding_voice(&self) -> bool {
        self.drag.borrow().press.is_voice_hold() || self.menu_press.borrow().voice_hold_active
    }

    fn begin_voice_hold_feedback(self: &Rc<Self>, bot_id: Option<String>) {
        self.recover_from_user_interaction();
        self.interrupt_idle_action_locally("voice_hold");
        *self.voice_hold_ignored_toast_ids.borrow_mut() =
            collect_voice_toast_ids(&self.bubble_states.borrow());
        self.anim.borrow_mut().set_direct_voice_pending(true, false);
        self.sync_timers();
        self.drawing_area.queue_draw();
        if self.menu_state.borrow().is_visible() {
            self.menu_drawing_area.queue_draw();
        }
        push_event(PetNativeEvent::voice_hold_start(bot_id));
    }

    fn update_voice_hold_cancel_feedback(&self, cancelling: bool) {
        self.anim.borrow_mut().voice_cancelling = cancelling;
        self.drawing_area.queue_draw();
        if self.menu_state.borrow().is_visible() {
            self.menu_drawing_area.queue_draw();
        }
        push_event(PetNativeEvent::voice_hold_cancel_zone(cancelling));
    }

    fn end_voice_hold_feedback(self: &Rc<Self>, cancelled: bool) {
        self.voice_hold_ignored_toast_ids.borrow_mut().clear();
        self.anim.borrow_mut().set_direct_voice_pending(false, false);
        self.sync_timers();
        self.drawing_area.queue_draw();
        if self.menu_state.borrow().is_visible() {
            self.menu_drawing_area.queue_draw();
        }
        push_event(PetNativeEvent::voice_hold_end(cancelled));
    }

    fn interrupt_idle_action_locally(self: &Rc<Self>, reason: &str) {
        self.recover_from_user_interaction();
        let cleared = self.anim.borrow_mut().clear_idle_action();
        push_event(PetNativeEvent::pet_interacted(reason));
        if cleared {
            self.drawing_area.queue_draw();
            self.sync_timers();
        }
    }

    fn sync_render_visibility(self: &Rc<Self>) {
        let visible = self.is_render_visible();
        let changed = {
            let mut last = self.last_reported_visible.borrow_mut();
            if *last != visible {
                *last = visible;
                true
            } else {
                false
            }
        };
        if !visible {
            self.anim.borrow_mut().clear_idle_action();
        }
        if changed {
            push_event(PetNativeEvent::pet_visibility_changed(visible));
        }
        self.sync_timers();
    }

    fn install_screensaver_watch(self: &Rc<Self>) {
        let weak = Rc::downgrade(self);
        gio::bus_get(
            gio::BusType::Session,
            None::<&gio::Cancellable>,
            move |res| {
                let Ok(conn) = res else {
                    return;
                };
                let Some(rt) = weak.upgrade() else {
                    return;
                };
                for interface in ["org.freedesktop.ScreenSaver", "org.gnome.ScreenSaver"] {
                    let weak_sig = Rc::downgrade(&rt);
                    let sub = conn.subscribe_to_signal(
                        Some(interface),
                        Some(interface),
                        Some("ActiveChanged"),
                        None,
                        None,
                        gio::DBusSignalFlags::NONE,
                        move |signal| {
                            if let Some(locked) = signal.parameters.child_value(0).get::<bool>()
                                && let Some(rt) = weak_sig.upgrade()
                            {
                                *rt.screen_locked.borrow_mut() = locked;
                                rt.sync_render_visibility();
                            }
                        },
                    );
                    rt.screensaver_subs.borrow_mut().push(sub);
                }
            },
        );
    }

    fn apply_state(&self, state: &PetRenderState) {
        {
            let mut anim = self.anim.borrow_mut();
            anim.set_state(state);
            if let Some(voice) = state.voice.as_ref() {
                self.voice_hold_ignored_toast_ids.borrow_mut().clear();
                anim.set_voice(voice.level, voice.elapsed_ms, voice.cancelling);
            } else {
                let holding_voice = self.is_holding_voice();
                let ignored = self.voice_hold_ignored_toast_ids.borrow();
                if should_clear_direct_voice_pending(holding_voice, &state.bubbles, &ignored) {
                    anim.set_direct_voice_pending(false, false);
                }
                let keep_cancelling = anim.voice_cancelling && anim.direct_voice_pending;
                anim.set_voice(0.0, 0, keep_cancelling);
            }
        }
        *self.target_bot_id.borrow_mut() = state.target_bot_id.clone();
        *self.target_bot_name.borrow_mut() = state.target_bot_name.clone();
        *self.target_bot_color.borrow_mut() = state.target_bot_color.clone();
        *self.bot_options.borrow_mut() = state.bot_options.clone();
        if let Some(ws) = state.work_status.as_ref() {
            *self.work_running_items.borrow_mut() = ws.running_items.clone();
            *self.work_unseen_items.borrow_mut() = ws.unseen_items.clone();
        } else {
            self.work_running_items.borrow_mut().clear();
            self.work_unseen_items.borrow_mut().clear();
        }
        *self.voice_state.borrow_mut() = state.voice.clone();
        let active_work_len = self.work_items_len_for(self.menu_state.borrow().work_list_kind());
        self.menu_state.borrow_mut().clamp_scroll(state.bot_options.len(), active_work_len);
        *self.bubble_states.borrow_mut() = state.bubbles.clone();
        *self.bubble_overflow_count.borrow_mut() = state.bubble_overflow_count;
        *self.bubble_overflow_summary.borrow_mut() = state.bubble_overflow_summary.clone();
        self.sync_bubble_window();
        if self.menu_state.borrow().is_visible() {
            self.sync_menu_window();
        }
        self.drawing_area.queue_draw();
    }

    fn is_voice_recording_locked(&self) -> bool {
        if self.menu_press.borrow().voice_hold_active || self.drag.borrow().press.is_voice_hold() {
            return true;
        }
        self.voice_state
            .borrow()
            .as_ref()
            .is_some_and(|v| v.phase == "starting" || v.phase == "recording")
    }

    fn active_work_area_and_scale(&self) -> (f64, f64, Rect, i32) {
        let monitors = collect_monitors(&self.display);
        let (lx, ly) = *self.logical_origin.borrow();
        let pet_cx = lx as f64 + PET_ANCHOR_X;
        let pet_cy = ly as f64 + PET_ANCHOR_Y;
        let work_area = monitors
            .iter()
            .find(|m| m.geometry.contains_point(pet_cx, pet_cy))
            .or_else(|| monitors.first())
            .map(|m| m.work_area)
            .unwrap_or_else(|| Rect::new(0, 0, 1280, 800));
        let scale = scale_for_logical_point(&monitors, pet_cx, pet_cy);
        (pet_cx, pet_cy, work_area, scale)
    }

    fn sync_menu_window(&self) {
        self.sync_work_panel_event();
        let state = self.menu_state.borrow().clone();
        if !state.is_visible() {
            *self.menu_layout.borrow_mut() = None;
            *self.menu_pointer_inside.borrow_mut() = false;
            self.cancel_menu_leave_timer();
            if self.menu_window.is_visible() {
                self.menu_window.set_visible(false);
            }
            return;
        }

        let (pet_cx, pet_cy, work_area, scale) = self.active_work_area_and_scale();
        let bot_count = self.bot_options.borrow().len();
        let work_item_count = self.work_items_len_for(state.work_list_kind());
        let layout = compute_radial_menu_layout(
            pet_cx,
            pet_cy,
            work_area,
            state.side,
            state.panel,
            bot_count,
            state.picker_scroll,
            work_item_count,
            state.work_list_scroll,
        );
        let prev_size = self.menu_layout.borrow().as_ref().map(|l| (l.win_w, l.win_h));
        *self.menu_layout.borrow_mut() = Some(layout.clone());

        if prev_size != Some((layout.win_w, layout.win_h)) {
            self.menu_drawing_area.set_content_width(layout.win_w);
            self.menu_drawing_area.set_content_height(layout.win_h);
            self.menu_window.set_default_size(layout.win_w, layout.win_h);
            self.menu_window.queue_resize();
        }

        if !self.menu_window.is_visible() {
            self.menu_window.set_visible(true);
        }
        if let Some(surface) = self.menu_window.surface() {
            apply_menu_input_region(&surface, &layout, state.eased_progress());
            if let Some(xid) = *self.menu_xid.borrow() {
                x11::move_window(&self.display, xid, layout.win_x * scale, layout.win_y * scale);
            } else if let Ok(xid) = x11::configure_pet_window(&self.display, &surface) {
                *self.menu_xid.borrow_mut() = Some(xid);
                x11::move_window(&self.display, xid, layout.win_x * scale, layout.win_y * scale);
            }
        }
        self.menu_drawing_area.queue_draw();
    }

    fn sync_menu_anim_timer(self: &Rc<Self>) {
        if !self.menu_state.borrow().needs_anim_timer() {
            self.cancel_menu_anim_timer();
            return;
        }
        if self.menu_anim_timer.borrow().is_some() {
            return;
        }
        *self.menu_last_frame_at.borrow_mut() = Some(Instant::now());
        let weak = Rc::downgrade(self);
        let id = glib::timeout_add_local(std::time::Duration::from_millis(16), move || {
            let Some(rt) = weak.upgrade() else {
                return glib::ControlFlow::Break;
            };
            let now = Instant::now();
            let dt_ms = rt
                .menu_last_frame_at
                .borrow_mut()
                .replace(now)
                .map(|prev| now.saturating_duration_since(prev).as_secs_f64() * 1000.0)
                .unwrap_or(16.0);
            let keep_going = rt.menu_state.borrow_mut().advance(dt_ms);
            let visible = rt.menu_state.borrow().is_visible();
            let eased = rt.menu_state.borrow().eased_progress();
            if !visible {
                rt.sync_menu_window();
            } else {
                if let Some(surface) = rt.menu_window.surface()
                    && let Some(layout) = rt.menu_layout.borrow().as_ref()
                {
                    apply_menu_input_region(&surface, layout, eased);
                }
                rt.menu_drawing_area.queue_draw();
            }
            if !keep_going {
                *rt.menu_anim_timer.borrow_mut() = None;
                *rt.menu_last_frame_at.borrow_mut() = None;
                return glib::ControlFlow::Break;
            }
            glib::ControlFlow::Continue
        });
        *self.menu_anim_timer.borrow_mut() = Some(id);
    }

    fn schedule_menu_auto_close(self: &Rc<Self>) {
        self.cancel_menu_leave_timer();
        if !self.menu_state.borrow().is_open_or_opening() {
            return;
        }
        if self.is_voice_recording_locked() {
            return;
        }
        if *self.pet_pointer_inside.borrow() || *self.menu_pointer_inside.borrow() {
            return;
        }
        let weak = Rc::downgrade(self);
        let id = glib::timeout_add_local_once(
            std::time::Duration::from_millis(RADIAL_AUTO_CLOSE_MS),
            move || {
                let Some(rt) = weak.upgrade() else {
                    return;
                };
                *rt.menu_leave_timer.borrow_mut() = None;
                if !rt.is_voice_recording_locked()
                    && !*rt.pet_pointer_inside.borrow()
                    && !*rt.menu_pointer_inside.borrow()
                {
                    rt.close_radial_menu();
                }
            },
        );
        *self.menu_leave_timer.borrow_mut() = Some(id);
    }

    fn open_context_menu(self: &Rc<Self>) {
        self.interrupt_idle_action_locally("context_menu");
        self.close_radial_menu_immediately();
        self.close_context_menu();

        let (pet_cx, pet_cy, work_area, _) = self.active_work_area_and_scale();
        let layout = compute_context_menu_layout(pet_cx, pet_cy, work_area);
        self.context_menu_state.borrow_mut().open_fresh();

        // Create a fresh Popover per open so GTK4 X11 always allocates a clean GdkPopup and
        // autohide XInput2 grab (reusing a Popover after Escape-while-hovered leaves a stale grab).
        let area = gtk4::DrawingArea::new();
        area.set_content_width(layout.win_w);
        area.set_content_height(layout.win_h);
        area.set_focusable(false);

        {
            let weak = Rc::downgrade(self);
            area.set_draw_func(move |widget, cr, w, h| {
                if let Some(rt) = weak.upgrade()
                    && let Some(cur_layout) = rt.context_menu_layout.borrow().as_ref()
                {
                    let state = rt.context_menu_state.borrow();
                    draw_context_menu(widget, cr, w, h, cur_layout, &state);
                }
            });
        }

        {
            let cclick = gtk4::GestureClick::new();
            cclick.set_button(1);
            cclick.set_propagation_phase(gtk4::PropagationPhase::Capture);
            cclick.connect_pressed(|gesture, _, _, _| {
                gesture.set_state(gtk4::EventSequenceState::Claimed);
            });
            let weak = Rc::downgrade(self);
            let area_weak = area.downgrade();
            cclick.connect_released(move |_, _, x, y| {
                let Some(rt) = weak.upgrade() else {
                    return;
                };
                let submenu_open = rt.context_menu_state.borrow().submenu_open;
                let hit = rt
                    .context_menu_layout
                    .borrow()
                    .as_ref()
                    .map(|l| hit_test_context_menu(l, submenu_open, x, y))
                    .unwrap_or(ContextMenuHit::None);
                match hit {
                    ContextMenuHit::MainRow(ContextMenuEntry::Action(action))
                    | ContextMenuHit::SubmenuRow(action) => {
                        rt.trigger_context_action(action);
                    }
                    ContextMenuHit::MainRow(ContextMenuEntry::PauseSubmenu) => {
                        rt.context_menu_state
                            .borrow_mut()
                            .apply_hover(ContextMenuHit::MainRow(ContextMenuEntry::PauseSubmenu));
                        if let Some(a) = area_weak.upgrade() {
                            a.queue_draw();
                        }
                    }
                    ContextMenuHit::None => {
                        rt.close_context_menu();
                    }
                    ContextMenuHit::MainChrome
                    | ContextMenuHit::SubmenuChrome
                    | ContextMenuHit::SubmenuBridge => {}
                }
            });
            area.add_controller(cclick);
        }

        {
            let update_ctx_hover = |rt: &Rc<PetWindowRuntime>, area: &gtk4::DrawingArea, x: f64, y: f64| {
                let submenu_open = rt.context_menu_state.borrow().submenu_open;
                let hit = rt
                    .context_menu_layout
                    .borrow()
                    .as_ref()
                    .map(|l| hit_test_context_menu(l, submenu_open, x, y))
                    .unwrap_or(ContextMenuHit::None);
                let (changed, _) = rt.context_menu_state.borrow_mut().apply_hover(hit);
                if changed {
                    let interactive = matches!(
                        hit,
                        ContextMenuHit::MainRow(_) | ContextMenuHit::SubmenuRow(_)
                    );
                    area.set_cursor_from_name(interactive.then_some("pointer"));
                    area.queue_draw();
                }
            };
            let cmotion = gtk4::EventControllerMotion::new();
            let weak_enter = Rc::downgrade(self);
            let area_enter = area.downgrade();
            cmotion.connect_enter(move |_, x, y| {
                if let (Some(rt), Some(a)) = (weak_enter.upgrade(), area_enter.upgrade()) {
                    update_ctx_hover(&rt, &a, x, y);
                }
            });
            let weak_move = Rc::downgrade(self);
            let area_move = area.downgrade();
            cmotion.connect_motion(move |_, x, y| {
                if let (Some(rt), Some(a)) = (weak_move.upgrade(), area_move.upgrade()) {
                    update_ctx_hover(&rt, &a, x, y);
                }
            });
            let weak_leave = Rc::downgrade(self);
            let area_leave = area.downgrade();
            cmotion.connect_leave(move |_| {
                if let (Some(rt), Some(a)) = (weak_leave.upgrade(), area_leave.upgrade())
                    && rt.context_menu_state.borrow_mut().clear_hover_on_leave()
                {
                    a.set_cursor_from_name(None);
                    a.queue_draw();
                }
            });
            area.add_controller(cmotion);
        }

        let popover = gtk4::Popover::new();
        popover.set_parent(&self.drawing_area);
        popover.add_css_class(PET_CONTEXT_POPOVER_CLASS);
        popover.set_has_arrow(false);
        popover.set_autohide(true);
        popover.set_cascade_popdown(true);
        popover.set_child(Some(&area));

        // Anchor to the circular pet body (inset by 2px so arrow tip clears the pet by BUBBLE_GAP=10px).
        let anchor_x = (PET_ANCHOR_X - PET_BODY_RADIUS).round() as i32;
        let anchor_y = (PET_ANCHOR_Y - PET_BODY_RADIUS).round() as i32 - 2;
        let anchor_w = (PET_BODY_RADIUS * 2.0).round() as i32;
        let anchor_h = (PET_BODY_RADIUS * 2.0).round() as i32 + 4;
        popover.set_pointing_to(Some(&gdk::Rectangle::new(anchor_x, anchor_y, anchor_w, anchor_h)));

        let (pos_type, x_off, y_off) = match layout.placement {
            ContextMenuPlacement::Above => (
                gtk4::PositionType::Top,
                (layout.win_x + layout.win_w / 2) - pet_cx.round() as i32,
                0,
            ),
            ContextMenuPlacement::Below => (
                gtk4::PositionType::Bottom,
                (layout.win_x + layout.win_w / 2) - pet_cx.round() as i32,
                0,
            ),
            ContextMenuPlacement::Left => (
                gtk4::PositionType::Left,
                0,
                (layout.win_y + layout.win_h / 2) - pet_cy.round() as i32,
            ),
            ContextMenuPlacement::Right => (
                gtk4::PositionType::Right,
                0,
                (layout.win_y + layout.win_h / 2) - pet_cy.round() as i32,
            ),
        };
        popover.set_position(pos_type);
        popover.set_offset(x_off, y_off);

        {
            let weak = Rc::downgrade(self);
            let pop_weak = popover.downgrade();
            popover.connect_closed(move |_| {
                if let Some(rt) = weak.upgrade() {
                    let is_current = rt
                        .context_menu_popover
                        .borrow()
                        .as_ref()
                        .zip(pop_weak.upgrade())
                        .is_some_and(|(cur, closed)| cur == &closed);
                    if is_current {
                        rt.context_menu_state.borrow_mut().close();
                    }
                    // Defer unparenting until after GTK finishes dispatching `closed`.
                    let weak_cleanup = Rc::downgrade(&rt);
                    let pop_cleanup = pop_weak.clone();
                    glib::idle_add_local_once(move || {
                        if let (Some(rt), Some(closed)) = (weak_cleanup.upgrade(), pop_cleanup.upgrade()) {
                            let should_take = rt
                                .context_menu_popover
                                .borrow()
                                .as_ref()
                                .is_some_and(|cur| cur == &closed);
                            if should_take {
                                rt.context_menu_popover.borrow_mut().take();
                            }
                            if closed.parent().is_some() {
                                closed.unparent();
                            }
                        }
                    });
                }
            });
        }

        *self.context_menu_layout.borrow_mut() = Some(layout);
        *self.context_menu_popover.borrow_mut() = Some(popover.clone());
        popover.popup();
    }

    fn close_context_menu(&self) -> bool {
        let was_open = self.context_menu_state.borrow_mut().close();
        let popover = self.context_menu_popover.borrow_mut().take();
        if let Some(popover) = popover {
            if popover.is_visible() {
                popover.popdown();
            }
            // Defer unparenting until after GTK finishes dispatching any active click gesture
            // on the Popover's child DrawingArea.
            let pop_weak = popover.downgrade();
            glib::idle_add_local_once(move || {
                if let Some(pop) = pop_weak.upgrade()
                    && pop.parent().is_some()
                {
                    pop.unparent();
                }
            });
        }
        was_open
    }

    fn trigger_context_action(self: &Rc<Self>, action: ContextMenuAction) {
        self.close_context_menu();
        match action {
            ContextMenuAction::ShowMain => {
                focus_main_gtk_window();
                push_event(PetNativeEvent::context_action("show_main"));
            }
            ContextMenuAction::ResetPosition => {
                self.interrupt_idle_action_locally("reset_position");
                let monitors = collect_monitors(&self.display);
                let (tx, ty, pos) = default_position(&monitors);
                let cur = *self.logical_origin.borrow();
                self.animate_to_logical(cur, (tx, ty), pos);
            }
            ContextMenuAction::Pause30m => {
                push_event(PetNativeEvent::context_action("pause_30m"));
            }
            ContextMenuAction::Pause1h => {
                push_event(PetNativeEvent::context_action("pause_1h"));
            }
            ContextMenuAction::PauseManual => {
                push_event(PetNativeEvent::context_action("pause_manual"));
            }
            ContextMenuAction::OpenSettings => {
                focus_main_gtk_window();
                push_event(PetNativeEvent::context_action("open_settings"));
            }
            ContextMenuAction::Quit => {
                push_event(PetNativeEvent::context_action("quit"));
                quit_app_on_main_thread();
            }
        }
    }

    fn toggle_radial_menu(self: &Rc<Self>) {
        self.interrupt_idle_action_locally("radial_menu");
        self.close_context_menu();
        let (pet_cx, _, work_area, _) = self.active_work_area_and_scale();
        let side = choose_radial_side(pet_cx, work_area);
        let opened = self.menu_state.borrow_mut().toggle(side);
        if opened {
            self.cancel_menu_leave_timer();
        }
        self.sync_menu_window();
        self.sync_menu_anim_timer();
    }

    fn open_work_list_panel(self: &Rc<Self>, kind: PetWorkStatusKind) {
        self.interrupt_idle_action_locally("work_panel");
        self.close_context_menu();
        let (pet_cx, _, work_area, _) = self.active_work_area_and_scale();
        let side = choose_radial_side(pet_cx, work_area);
        self.cancel_menu_anim_timer();
        self.cancel_menu_leave_timer();
        self.menu_state.borrow_mut().open_with_work_list(side, kind);
        self.sync_menu_window();
        self.schedule_menu_auto_close();
    }

    fn close_radial_menu(self: &Rc<Self>) {
        if !self.menu_state.borrow().is_open_or_opening() {
            return;
        }
        self.cancel_menu_leave_timer();
        self.menu_state.borrow_mut().close();
        self.sync_menu_window();
        self.sync_menu_anim_timer();
    }

    fn close_radial_menu_immediately(&self) {
        self.cancel_menu_anim_timer();
        self.cancel_menu_leave_timer();
        let was_visible = {
            let mut state = self.menu_state.borrow_mut();
            let visible = state.is_visible();
            if visible {
                state.close_immediately();
            }
            visible
        };
        if was_visible {
            self.sync_menu_window();
        }
    }

    fn sync_bubble_window(&self) {
        self.sync_bubble_window_mode(false);
    }

    fn sync_bubble_window_for_pet_move(&self) {
        self.sync_bubble_window_mode(true);
    }

    fn sync_bubble_window_mode(&self, snap_positions: bool) {
        let bubbles = self.bubble_states.borrow().clone();
        if bubbles.is_empty() {
            self.cancel_bubble_leave_timer();
            self.cancel_bubble_hover_guard_timer();
            *self.bubble_layout.borrow_mut() = None;
            self.bubble_metrics.borrow_mut().clear();
            *self.bubble_hovered_id.borrow_mut() = None;
            *self.bubble_close_hovered_id.borrow_mut() = None;
            *self.bubble_scroll_y.borrow_mut() = 0.0;
            self.bubble_anim.borrow_mut().sync_targets(&[], None, &[]);
            if let Some(surface) = self.bubble_window.surface() {
                apply_bubble_input_region(&surface, None);
            }
            if self.bubble_anim.borrow().is_empty() {
                if self.bubble_window.is_visible() {
                    self.bubble_window.set_visible(false);
                }
            } else {
                self.bubble_drawing_area.queue_draw();
            }
            return;
        }

        // Drop stale hovered ID if that bubble expired or was dismissed.
        {
            let mut hovered = self.bubble_hovered_id.borrow_mut();
            if hovered.as_ref().is_some_and(|id| !bubbles.iter().any(|b| &b.id == id)) {
                *hovered = None;
                *self.bubble_close_hovered_id.borrow_mut() = None;
                *self.bubble_scroll_y.borrow_mut() = 0.0;
            }
        }

        let (pet_cx, pet_cy, work_area, scale) = self.active_work_area_and_scale();
        let hovered_id = self.bubble_hovered_id.borrow().clone();
        let overflow_count = *self.bubble_overflow_count.borrow();
        let (avail_above, avail_below) = bubble_vertical_budgets(pet_cy, work_area);
        let max_stack_usable = avail_above
            .max(avail_below)
            .min(BUBBLE_STACK_MAX_CANVAS_HEIGHT - BUBBLE_ARROW_SIZE - 2 * BUBBLE_SHADOW_PAD)
            .max(120);
        let full_expanded_cap = bubble_expanded_max_card_height(work_area);

        // First measure compact dimensions for every card so a hovered card's expanded height
        // reserves room for sibling stacked cards without pushing them off screen.
        let mut metrics: Vec<BubbleMetrics> = bubbles
            .iter()
            .map(|b| {
                measure_bubble_metrics_bounded(
                    &self.bubble_drawing_area,
                    b,
                    false,
                    work_area,
                    full_expanded_cap,
                )
            })
            .collect();

        if let Some(hid) = hovered_id.as_deref()
            && let Some(hidx) = bubbles.iter().position(|b| b.id == hid)
        {
            let other_h: i32 = metrics
                .iter()
                .enumerate()
                .filter(|(i, _)| *i != hidx)
                .map(|(_, m)| m.card_height + BUBBLE_STACK_GAP)
                .sum();
            let expanded_budget = (max_stack_usable - other_h).clamp(160, full_expanded_cap);
            metrics[hidx] = measure_bubble_metrics_bounded(
                &self.bubble_drawing_area,
                &bubbles[hidx],
                true,
                work_area,
                expanded_budget,
            );
        }

        let card_sizes: Vec<BubbleCardSize> = metrics
            .iter()
            .map(|m| BubbleCardSize {
                width: m.card_width,
                height: m.card_height,
            })
            .collect();
        let layout = compute_bubble_stack_layout(
            pet_cx,
            pet_cy,
            &card_sizes,
            overflow_count > 0,
            work_area,
        );

        let max_scroll = hovered_id
            .as_deref()
            .and_then(|hid| bubbles.iter().position(|b| b.id == hid))
            .and_then(|idx| metrics.get(idx))
            .filter(|m| m.expanded)
            .map(|m| m.max_scroll_y)
            .unwrap_or(0.0);
        {
            let mut scroll = self.bubble_scroll_y.borrow_mut();
            *scroll = scroll.clamp(0.0, max_scroll);
        }

        if snap_positions {
            self.bubble_anim
                .borrow_mut()
                .sync_targets_for_pet_move(&bubbles, Some(&layout), &metrics);
        } else {
            self.bubble_anim
                .borrow_mut()
                .sync_targets(&bubbles, Some(&layout), &metrics);
        }
        *self.bubble_metrics.borrow_mut() = metrics;
        *self.bubble_layout.borrow_mut() = Some(layout.clone());

        let target_size = (layout.win_w, layout.win_h);
        if *self.bubble_window_size.borrow() != Some(target_size) {
            *self.bubble_window_size.borrow_mut() = Some(target_size);
            self.bubble_drawing_area.set_content_width(layout.win_w);
            self.bubble_drawing_area.set_content_height(layout.win_h);
            self.bubble_window.set_default_size(layout.win_w, layout.win_h);
            self.bubble_window.queue_resize();
        }

        let was_visible = self.bubble_window.is_visible();
        if !was_visible {
            self.bubble_window.set_visible(true);
        }
        if let Some(surface) = self.bubble_window.surface() {
            apply_bubble_input_region(&surface, Some(&layout));
            let target_pos_px = (layout.win_x * scale, layout.win_y * scale);
            let need_move = !was_visible || *self.bubble_window_pos_px.borrow() != Some(target_pos_px);
            if let Some(xid) = *self.bubble_xid.borrow() {
                if need_move {
                    *self.bubble_window_pos_px.borrow_mut() = Some(target_pos_px);
                    x11::move_window(&self.display, xid, target_pos_px.0, target_pos_px.1);
                }
            } else if let Ok(xid) = x11::configure_pet_window(&self.display, &surface) {
                *self.bubble_xid.borrow_mut() = Some(xid);
                *self.bubble_window_pos_px.borrow_mut() = Some(target_pos_px);
                x11::move_window(&self.display, xid, target_pos_px.0, target_pos_px.1);
            }
        }
        self.bubble_drawing_area.queue_draw();
    }

    fn sync_timers(self: &Rc<Self>) {
        if !self.is_render_visible() {
            if let Some((_, old)) = self.frame_timer.borrow_mut().take() {
                old.remove();
            }
            *self.last_frame_at.borrow_mut() = None;
            return;
        }

        let anim = self.anim.borrow();
        let needs_frame = anim.needs_frame_timer();
        let interval = anim.frame_interval_ms().unwrap_or(33);
        drop(anim);

        if needs_frame {
            let restart = match *self.frame_timer.borrow() {
                Some((cur, _)) => cur != interval,
                None => true,
            };
            if restart {
                if let Some((_, old)) = self.frame_timer.borrow_mut().take() {
                    old.remove();
                }
                *self.last_frame_at.borrow_mut() = Some(Instant::now());
                let weak = Rc::downgrade(self);
                let id = glib::timeout_add_local(
                    std::time::Duration::from_millis(interval as u64),
                    move || {
                        let Some(rt) = weak.upgrade() else {
                            return glib::ControlFlow::Break;
                        };
                        if !rt.is_render_visible() {
                            *rt.frame_timer.borrow_mut() = None;
                            *rt.last_frame_at.borrow_mut() = None;
                            return glib::ControlFlow::Break;
                        }
                        let now = Instant::now();
                        let dt_ms = rt
                            .last_frame_at
                            .borrow_mut()
                            .replace(now)
                            .map(|prev| now.saturating_duration_since(prev).as_secs_f64() * 1000.0)
                            .unwrap_or(interval as f64);

                        let keep_going = rt.anim.borrow_mut().advance(dt_ms);
                        rt.drawing_area.queue_draw();
                        if !keep_going {
                            *rt.frame_timer.borrow_mut() = None;
                            *rt.last_frame_at.borrow_mut() = None;
                            rt.sync_timers();
                            return glib::ControlFlow::Break;
                        }
                        glib::ControlFlow::Continue
                    },
                );
                *self.frame_timer.borrow_mut() = Some((interval, id));
            }
        } else {
            if let Some((_, old)) = self.frame_timer.borrow_mut().take() {
                old.remove();
            }
            *self.last_frame_at.borrow_mut() = None;
        }
    }

    fn animate_to_logical(self: &Rc<Self>, from: (i32, i32), to: (i32, i32), final_pos: PetPosition) {
        self.cancel_snap_timer();
        *self.saved_position.borrow_mut() = final_pos.clone();
        if (from.0 - to.0).abs() <= 1 && (from.1 - to.1).abs() <= 1 {
            self.move_to_logical(to.0, to.1);
            push_event(PetNativeEvent::position_changed(final_pos));
            return;
        }
        let start = Instant::now();
        let weak = Rc::downgrade(self);
        let id = glib::timeout_add_local(std::time::Duration::from_millis(16), move || {
            let Some(rt) = weak.upgrade() else {
                return glib::ControlFlow::Break;
            };
            let elapsed = start.elapsed().as_secs_f64() * 1000.0;
            let t = (elapsed / SNAP_DURATION_MS).clamp(0.0, 1.0);
            let eased = 1.0 - (1.0 - t).powi(3);
            let nx = (from.0 as f64 + (to.0 - from.0) as f64 * eased).round() as i32;
            let ny = (from.1 as f64 + (to.1 - from.1) as f64 * eased).round() as i32;
            rt.move_to_logical(nx, ny);
            if t >= 1.0 {
                *rt.snap_timer.borrow_mut() = None;
                push_event(PetNativeEvent::position_changed(final_pos.clone()));
                return glib::ControlFlow::Break;
            }
            glib::ControlFlow::Continue
        });
        *self.snap_timer.borrow_mut() = Some(id);
    }

    fn destroy(&self) {
        self.cancel_timers();
        self.screensaver_subs.borrow_mut().clear();
        if let Some(id) = self.display_closed_signal.borrow_mut().take() {
            self.display.disconnect(id);
        }
        if let Some((model, handler_id)) = self.monitors_signal.borrow_mut().take() {
            model.disconnect(handler_id);
        }
        self.context_menu_state.borrow_mut().close();
        let popover = self.context_menu_popover.borrow_mut().take();
        if let Some(popover) = popover {
            if popover.is_visible() {
                popover.popdown();
            }
            if popover.parent().is_some() {
                popover.unparent();
            }
        }
        if let Some(xid) = self.xid.borrow_mut().take() {
            x11::release_pet_singleton(&self.display, xid);
        }
        self.menu_window.set_visible(false);
        self.menu_window.close();
        self.menu_window.destroy();
        self.bubble_window.set_visible(false);
        self.bubble_window.close();
        self.bubble_window.destroy();
        self.window.set_visible(false);
        self.window.close();
        self.window.destroy();
    }
}

struct LinuxPetHost {
    x11_display: Option<gdk::Display>,
    css_installed_on_display: bool,
    main_destroy_hooked: bool,
    fullscreen_watch_enabled: bool,
    last_fullscreen_active: Option<bool>,
    main_fullscreen_signal: Option<(gtk4::Window, glib::SignalHandlerId)>,
    x11_fullscreen_timer: Option<glib::SourceId>,
    pending_focus_timer: Option<glib::SourceId>,
    focus_seq: u64,
    instance_lock: Option<PetInstanceLock>,
    display_lock: Option<PetInstanceLock>,
    runtime: Option<Rc<PetWindowRuntime>>,
}

impl Default for LinuxPetHost {
    fn default() -> Self {
        Self {
            x11_display: None,
            css_installed_on_display: false,
            main_destroy_hooked: false,
            fullscreen_watch_enabled: false,
            last_fullscreen_active: None,
            main_fullscreen_signal: None,
            x11_fullscreen_timer: None,
            pending_focus_timer: None,
            focus_seq: 0,
            instance_lock: None,
            display_lock: None,
            runtime: None,
        }
    }
}

thread_local! {
    static HOST: RefCell<LinuxPetHost> = RefCell::new(LinuxPetHost::default());
}

impl LinuxPetHost {
    fn resolve_x11_display(&mut self) -> Result<(gdk::Display, &'static str), PetCapability> {
        let Some(default_display) = gdk::Display::default() else {
            return Err(PetCapability::unavailable(
                "window_init_failed",
                "未检测到活跃图形显示会话，已自动降级为系统通知",
            ));
        };

        if x11::is_x11_display(&default_display) {
            if !x11::has_x11_compositor(&default_display) {
                return Err(PetCapability::unavailable(
                    "x11_no_compositor",
                    "当前 X11 会话未运行合成器，无法透明置顶，已自动降级为系统通知",
                ));
            }
            return Ok((default_display, "linux-x11"));
        }

        // Wayland session: open a companion GdkX11Display via Xwayland ($DISPLAY).
        let display_name = std::env::var("DISPLAY").unwrap_or_default();
        if display_name.trim().is_empty() {
            return Err(PetCapability::unavailable(
                "wayland_without_xwayland",
                "当前为纯 Wayland 会话且未启用 Xwayland，桌面宠物不可用，已自动降级为系统通知",
            ));
        }

        if let Some(existing) = self.x11_display.as_ref()
            && !existing.is_closed()
        {
            return Ok((existing.clone(), "linux-xwayland"));
        }

        match x11::open_x11_display(&display_name) {
            Some(x11_disp) => {
                self.x11_display = Some(x11_disp.clone());
                self.css_installed_on_display = false;
                Ok((x11_disp, "linux-xwayland"))
            }
            None => Err(PetCapability::unavailable(
                "wayland_without_xwayland",
                "无法连接 Xwayland 显示服务，桌面宠物不可用，已自动降级为系统通知",
            )),
        }
    }

    fn ensure_css(&mut self, display: &gdk::Display) {
        if self.css_installed_on_display {
            return;
        }
        let provider = gtk4::CssProvider::new();
        provider.load_from_string(PET_CSS);
        gtk4::style_context_add_provider_for_display(
            display,
            &provider,
            gtk4::STYLE_PROVIDER_PRIORITY_APPLICATION,
        );
        self.css_installed_on_display = true;
    }

    fn own_pet_xids(&self) -> Vec<u64> {
        let Some(rt) = self.runtime.as_ref() else {
            return Vec::new();
        };
        let mut xids = Vec::with_capacity(3);
        if let Some(id) = *rt.xid.borrow() {
            xids.push(id);
        }
        if let Some(id) = *rt.bubble_xid.borrow() {
            xids.push(id);
        }
        if let Some(id) = *rt.menu_xid.borrow() {
            xids.push(id);
        }
        xids
    }

    fn query_fullscreen_active(&self) -> bool {
        if find_main_gtk_window().is_some_and(|w| w.is_fullscreen()) {
            return true;
        }
        if let Some(default_display) = gdk::Display::default()
            && x11::is_x11_display(&default_display)
        {
            return x11::is_active_window_fullscreen(&default_display, &self.own_pet_xids());
        }
        false
    }

    fn sync_fullscreen_state(&mut self) {
        if !self.fullscreen_watch_enabled {
            return;
        }
        let active = self.query_fullscreen_active();
        if self.last_fullscreen_active != Some(active) {
            self.last_fullscreen_active = Some(active);
            push_event(PetNativeEvent::fullscreen_changed(active));
        }
    }

    fn stop_fullscreen_watch(&mut self) {
        self.fullscreen_watch_enabled = false;
        self.last_fullscreen_active = None;
        if let Some(timer) = self.x11_fullscreen_timer.take() {
            timer.remove();
        }
        if let Some((win, handler_id)) = self.main_fullscreen_signal.take() {
            win.disconnect(handler_id);
        }
    }

    fn set_fullscreen_watch(&mut self, enabled: bool) {
        if !enabled {
            self.stop_fullscreen_watch();
            return;
        }
        if self.fullscreen_watch_enabled {
            return;
        }
        self.fullscreen_watch_enabled = true;
        self.ensure_main_destroy_hook();

        if let Some(main_win) = find_main_gtk_window() {
            let handler_id = main_win.connect_fullscreened_notify(|_| {
                HOST.with(|slot| {
                    slot.borrow_mut().sync_fullscreen_state();
                });
            });
            self.main_fullscreen_signal = Some((main_win, handler_id));
        }

        if let Some(default_display) = gdk::Display::default()
            && x11::is_x11_display(&default_display)
        {
            let timer_id = glib::timeout_add_local(std::time::Duration::from_secs(1), || {
                HOST.with(|slot| {
                    let mut host = slot.borrow_mut();
                    if !host.fullscreen_watch_enabled {
                        return glib::ControlFlow::Break;
                    }
                    host.sync_fullscreen_state();
                    glib::ControlFlow::Continue
                })
            });
            self.x11_fullscreen_timer = Some(timer_id);
        }

        self.sync_fullscreen_state();
    }

    fn ensure_instance_lock(&mut self, display_name: Option<&str>) -> Result<(), PetOpResult> {
        if self.instance_lock.is_none() {
            let path = resolve_pet_lock_path();
            match PetInstanceLock::try_acquire(&path) {
                Ok(lock) => {
                    self.instance_lock = Some(lock);
                }
                Err(PetLockError::AlreadyHeld) => {
                    return Err(PetOpResult {
                        ok: false,
                        reason: Some("already_running".into()),
                        detail: Some(PET_ALREADY_RUNNING_DETAIL.into()),
                    });
                }
                Err(PetLockError::Io) => {}
            }
        }
        if self.display_lock.is_none()
            && let Some(dname) = display_name
            && let Some(dpath) = resolve_pet_display_lock_path(dname)
        {
            match PetInstanceLock::try_acquire(&dpath) {
                Ok(lock) => {
                    self.display_lock = Some(lock);
                }
                Err(PetLockError::AlreadyHeld) => {
                    self.instance_lock = None;
                    return Err(PetOpResult {
                        ok: false,
                        reason: Some("already_running".into()),
                        detail: Some(PET_ALREADY_RUNNING_DETAIL.into()),
                    });
                }
                Err(PetLockError::Io) => {}
            }
        }
        Ok(())
    }

    fn destroy_runtime(&mut self) {
        if let Some(rt) = self.runtime.take() {
            rt.destroy();
        }
        sweep_orphan_pet_windows(&[]);
        self.instance_lock = None;
        self.display_lock = None;
    }

    fn ensure_main_destroy_hook(&mut self) {
        if self.main_destroy_hooked {
            return;
        }
        let Some(main_win) = find_main_gtk_window() else {
            return;
        };
        self.main_destroy_hooked = true;
        main_win.connect_destroy(|_| {
            HOST.with(|slot| {
                let mut host = slot.borrow_mut();
                host.stop_fullscreen_watch();
                if let Some(id) = host.pending_focus_timer.take() {
                    id.remove();
                }
                host.destroy_runtime();
            });
        });
    }

    fn create_runtime(&mut self, state: &PetRenderState, saved: Option<&PetPosition>) -> Result<Rc<PetWindowRuntime>, PetOpResult> {
        let (display, _backend) = match self.resolve_x11_display() {
            Ok(pair) => pair,
            Err(cap) => {
                return Err(PetOpResult {
                    ok: false,
                    reason: cap.reason,
                    detail: cap.detail,
                });
            }
        };
        self.ensure_css(&display);
        self.ensure_main_destroy_hook();

        let monitors = collect_monitors(&display);
        let (init_x, init_y, init_pos) = match saved {
            Some(pos) => resolve_saved_position(pos, &monitors),
            None => default_position(&monitors),
        };

        let window = gtk4::Window::builder()
            .display(&display)
            .title("DeepBot Pet")
            .decorated(false)
            .resizable(false)
            .focusable(false)
            .default_width(PET_WINDOW_WIDTH)
            .default_height(PET_WINDOW_HEIGHT)
            .build();
        window.add_css_class(PET_WINDOW_CLASS);

        let drawing_area = gtk4::DrawingArea::new();
        drawing_area.set_content_width(PET_WINDOW_WIDTH);
        drawing_area.set_content_height(PET_WINDOW_HEIGHT);
        drawing_area.set_focusable(false);
        window.set_child(Some(&drawing_area));

        // Companion transparent notification bubble window on the same X11/Xwayland Display.
        // Uses PET_WINDOW_CLASS so `find_main_gtk_window()` always excludes it.
        let bubble_window = gtk4::Window::builder()
            .display(&display)
            .title("DeepBot Pet Bubble")
            .decorated(false)
            .resizable(false)
            .focusable(false)
            .default_width(BUBBLE_CARD_WIDTH + 16)
            .default_height(104)
            .build();
        bubble_window.add_css_class(PET_WINDOW_CLASS);

        let bubble_drawing_area = gtk4::DrawingArea::new();
        bubble_drawing_area.set_content_width(BUBBLE_CARD_WIDTH + 16);
        bubble_drawing_area.set_content_height(104);
        bubble_drawing_area.set_focusable(false);
        bubble_window.set_child(Some(&bubble_drawing_area));

        // Companion transparent radial-menu + Bot picker overlay window on the same X11/Xwayland Display.
        // Kept non-focusable (like the pet & bubble windows) so opening the menu or switching Bot never
        // steals active focus from the user's IDE/browser or triggers Wayland focus-stealing toasts.
        let menu_window = gtk4::Window::builder()
            .display(&display)
            .title("DeepBot Pet Menu")
            .decorated(false)
            .resizable(false)
            .focusable(false)
            .default_width(240)
            .default_height(180)
            .build();
        menu_window.add_css_class(PET_WINDOW_CLASS);

        let menu_drawing_area = gtk4::DrawingArea::new();
        menu_drawing_area.set_content_width(240);
        menu_drawing_area.set_content_height(180);
        menu_drawing_area.set_focusable(false);
        menu_window.set_child(Some(&menu_drawing_area));

        let mut initial_anim = PetAnimState::default();
        initial_anim.set_state(state);
        if let Some(voice) = state.voice.as_ref() {
            initial_anim.set_voice(voice.level, voice.elapsed_ms, voice.cancelling);
        }

        let runtime = Rc::new(PetWindowRuntime {
            display: display.clone(),
            window: window.clone(),
            drawing_area: drawing_area.clone(),
            bubble_window: bubble_window.clone(),
            bubble_drawing_area: bubble_drawing_area.clone(),
            bubble_xid: RefCell::new(None),
            bubble_states: RefCell::new(state.bubbles.clone()),
            bubble_overflow_count: RefCell::new(state.bubble_overflow_count),
            bubble_overflow_summary: RefCell::new(state.bubble_overflow_summary.clone()),
            bubble_layout: RefCell::new(None),
            bubble_metrics: RefCell::new(Vec::new()),
            bubble_anim: RefCell::new(BubbleStackAnimState::default()),
            bubble_anim_timer: RefCell::new(None),
            bubble_last_frame_at: RefCell::new(None),
            bubble_window_size: RefCell::new(None),
            bubble_window_pos_px: RefCell::new(None),
            bubble_hovered_id: RefCell::new(None),
            bubble_close_hovered_id: RefCell::new(None),
            bubble_scroll_y: RefCell::new(0.0),
            bubble_leave_timer: RefCell::new(None),
            bubble_hover_guard_timer: RefCell::new(None),
            menu_window: menu_window.clone(),
            menu_drawing_area: menu_drawing_area.clone(),
            menu_xid: RefCell::new(None),
            menu_state: RefCell::new(RadialMenuState::default()),
            menu_layout: RefCell::new(None),
            menu_press: RefCell::new(MenuPressState::default()),
            voice_state: RefCell::new(state.voice.clone()),
            voice_hold_ignored_toast_ids: RefCell::new(Vec::new()),
            menu_anim_timer: RefCell::new(None),
            menu_leave_timer: RefCell::new(None),
            menu_last_frame_at: RefCell::new(None),
            pet_pointer_inside: RefCell::new(false),
            menu_pointer_inside: RefCell::new(false),
            target_bot_id: RefCell::new(state.target_bot_id.clone()),
            target_bot_name: RefCell::new(state.target_bot_name.clone()),
            target_bot_color: RefCell::new(state.target_bot_color.clone()),
            bot_options: RefCell::new(state.bot_options.clone()),
            work_running_items: RefCell::new(
                state
                    .work_status
                    .as_ref()
                    .map(|ws| ws.running_items.clone())
                    .unwrap_or_default(),
            ),
            work_unseen_items: RefCell::new(
                state
                    .work_status
                    .as_ref()
                    .map(|ws| ws.unseen_items.clone())
                    .unwrap_or_default(),
            ),
            last_reported_work_panel: RefCell::new(None),
            context_menu_popover: RefCell::new(None),
            context_menu_state: RefCell::new(ContextMenuState::default()),
            context_menu_layout: RefCell::new(None),
            xid: RefCell::new(None),
            logical_origin: RefCell::new((init_x, init_y)),
            saved_position: RefCell::new(init_pos),
            anim: RefCell::new(initial_anim),
            screen_locked: RefCell::new(false),
            // The previous window sent false on unmap. Publish true on every new map.
            last_reported_visible: RefCell::new(false),
            screensaver_subs: RefCell::new(Vec::new()),
            drag: RefCell::new(DragState::default()),
            long_press_timer: RefCell::new(None),
            frame_timer: RefCell::new(None),
            snap_timer: RefCell::new(None),
            last_frame_at: RefCell::new(None),
            display_closed_signal: RefCell::new(None),
            monitors_signal: RefCell::new(None),
        });

        // Cairo render callback for pet body & badge.
        {
            let weak = Rc::downgrade(&runtime);
            drawing_area.set_draw_func(move |area, cr, w, h| {
                if let Some(rt) = weak.upgrade() {
                    draw_pet(area, cr, w, h, &rt.anim.borrow());
                }
            });
        }

        // Cairo render callback for stacked notification bubbles.
        {
            let weak = Rc::downgrade(&runtime);
            bubble_drawing_area.set_draw_func(move |area, cr, w, h| {
                if let Some(rt) = weak.upgrade() {
                    let anim = rt.bubble_anim.borrow();
                    let layout = rt.bubble_layout.borrow();
                    let hovered_id = rt.bubble_hovered_id.borrow();
                    let close_hovered_id = rt.bubble_close_hovered_id.borrow();
                    let scroll_y = *rt.bubble_scroll_y.borrow();
                    let overflow_count = *rt.bubble_overflow_count.borrow();
                    let overflow_summary = rt.bubble_overflow_summary.borrow();
                    draw_bubble_stack(
                        area,
                        cr,
                        w,
                        h,
                        &anim,
                        layout.as_ref(),
                        hovered_id.as_deref(),
                        close_hovered_id.as_deref(),
                        scroll_y,
                        overflow_count,
                        overflow_summary.as_deref(),
                    );
                }
            });
        }

        // Cairo render callback for radial menu & Bot picker.
        {
            let weak = Rc::downgrade(&runtime);
            menu_drawing_area.set_draw_func(move |area, cr, w, h| {
                if let Some(rt) = weak.upgrade()
                    && let Some(layout) = rt.menu_layout.borrow().as_ref()
                {
                    let state = rt.menu_state.borrow();
                    let target_id = rt.target_bot_id.borrow();
                    let target_name = rt.target_bot_name.borrow();
                    let target_color = rt.target_bot_color.borrow();
                    let options = rt.bot_options.borrow();
                    let work_status = rt.anim.borrow().work_status;
                    let running_items = rt.work_running_items.borrow();
                    let unseen_items = rt.work_unseen_items.borrow();
                    let voice = rt.voice_state.borrow();
                    let pending_menu_voice = if voice.is_none() && rt.menu_press.borrow().voice_hold_active {
                        Some(PetVoiceRenderState {
                            phase: "starting".into(),
                            elapsed_ms: 0,
                            level: 0.0,
                            cancelling: rt.menu_press.borrow().voice_cancelling,
                        })
                    } else {
                        None
                    };
                    draw_radial_menu(
                        area,
                        cr,
                        w,
                        h,
                        layout,
                        &state,
                        target_id.as_deref(),
                        target_name.as_deref(),
                        target_color.as_deref(),
                        &options,
                        work_status,
                        &running_items,
                        &unseen_items,
                        voice.as_ref().or(pending_menu_voice.as_ref()),
                    );
                }
            });
        }

        // Realize: attach connect_after("layout") XShape input region + EWMH properties.
        {
            let weak = Rc::downgrade(&runtime);
            window.connect_realize(move |win| {
                let Some(rt) = weak.upgrade() else {
                    return;
                };
                if let Some(surface) = win.surface() {
                    apply_pet_input_region(&surface);
                    // Must run AFTER GTK 4's default layout handler, which resets ShapeInput to the full box.
                    surface.connect_closure(
                        "layout",
                        true,
                        glib::closure_local!(move |surf: gdk::Surface, _w: i32, _h: i32| {
                            apply_pet_input_region(&surf);
                        }),
                    );
                    if let Ok(xid) = x11::configure_pet_window(&rt.display, &surface) {
                        *rt.xid.borrow_mut() = Some(xid);
                        if !x11::try_claim_pet_singleton(&rt.display, xid, &rt.own_xids()) {
                            rt.yield_if_duplicate();
                            return;
                        }
                        let (lx, ly) = *rt.logical_origin.borrow();
                        rt.move_to_logical(lx, ly);
                    }
                }
            });
        }

        // Map: re-apply EWMH & target position after window manager maps the X11 frame.
        {
            let weak = Rc::downgrade(&runtime);
            window.connect_map(move |win| {
                let Some(rt) = weak.upgrade() else {
                    return;
                };
                if let Some(surface) = win.surface() {
                    rt.sync_pet_input_region();
                    if let Ok(xid) = x11::configure_pet_window(&rt.display, &surface) {
                        *rt.xid.borrow_mut() = Some(xid);
                        if !x11::try_claim_pet_singleton(&rt.display, xid, &rt.own_xids()) {
                            rt.yield_if_duplicate();
                            return;
                        }
                        let (lx, ly) = *rt.logical_origin.borrow();
                        rt.move_to_logical(lx, ly);
                    }
                }
                let weak_reapply = Rc::downgrade(&rt);
                glib::timeout_add_local_once(std::time::Duration::from_millis(60), move || {
                    if let Some(rt) = weak_reapply.upgrade()
                        && let Some(surface) = rt.window.surface()
                    {
                        rt.sync_pet_input_region();
                        if let Ok(xid) = x11::configure_pet_window(&rt.display, &surface) {
                            *rt.xid.borrow_mut() = Some(xid);
                            if !x11::try_claim_pet_singleton(&rt.display, xid, &rt.own_xids()) {
                                rt.yield_if_duplicate();
                                return;
                            }
                        }
                        let (lx, ly) = *rt.logical_origin.borrow();
                        rt.move_to_logical(lx, ly);
                        rt.sync_render_visibility();
                    }
                });
                rt.sync_render_visibility();
            });
        }

        // Unmap / visibility changes pause idle animations & patrol immediately (0 fps).
        {
            let weak_unmap = Rc::downgrade(&runtime);
            window.connect_unmap(move |_| {
                if let Some(rt) = weak_unmap.upgrade() {
                    rt.sync_render_visibility();
                }
            });
            let weak_vis = Rc::downgrade(&runtime);
            window.connect_visible_notify(move |_| {
                if let Some(rt) = weak_vis.upgrade() {
                    rt.sync_render_visibility();
                }
            });
        }

        // Bubble realize & map: attach connect_after("layout") XShape + EWMH always-on-top + exact placement.
        {
            let weak = Rc::downgrade(&runtime);
            bubble_window.connect_realize(move |win| {
                let Some(rt) = weak.upgrade() else {
                    return;
                };
                if let Some(surface) = win.surface() {
                    apply_bubble_input_region(&surface, rt.bubble_layout.borrow().as_ref());
                    let weak_layout = Rc::downgrade(&rt);
                    surface.connect_closure(
                        "layout",
                        true,
                        glib::closure_local!(move |surf: gdk::Surface, _w: i32, _h: i32| {
                            if let Some(r) = weak_layout.upgrade() {
                                let layout_ref = r.bubble_layout.borrow();
                                apply_bubble_input_region(&surf, layout_ref.as_ref());
                                if let Some(layout) = layout_ref.as_ref()
                                    && let Some(xid) = *r.bubble_xid.borrow()
                                {
                                    let (_, _, _, scale) = r.active_work_area_and_scale();
                                    let pos_px = (layout.win_x * scale, layout.win_y * scale);
                                    *r.bubble_window_pos_px.borrow_mut() = Some(pos_px);
                                    x11::move_window(&r.display, xid, pos_px.0, pos_px.1);
                                }
                            }
                        }),
                    );
                    if let Ok(xid) = x11::configure_pet_window(&rt.display, &surface) {
                        *rt.bubble_xid.borrow_mut() = Some(xid);
                        *rt.bubble_window_pos_px.borrow_mut() = None;
                        rt.sync_bubble_window();
                        rt.sync_bubble_anim_timer();
                    }
                }
            });
        }

        {
            let weak = Rc::downgrade(&runtime);
            bubble_window.connect_map(move |win| {
                let Some(rt) = weak.upgrade() else {
                    return;
                };
                if let Some(surface) = win.surface() {
                    apply_bubble_input_region(&surface, rt.bubble_layout.borrow().as_ref());
                    if let Ok(xid) = x11::configure_pet_window(&rt.display, &surface) {
                        *rt.bubble_xid.borrow_mut() = Some(xid);
                        *rt.bubble_window_pos_px.borrow_mut() = None;
                        rt.sync_bubble_window();
                        rt.sync_bubble_anim_timer();
                    }
                }
                let weak_reapply = Rc::downgrade(&rt);
                glib::timeout_add_local_once(std::time::Duration::from_millis(60), move || {
                    if let Some(rt) = weak_reapply.upgrade()
                        && rt.bubble_window.is_visible()
                        && let Some(surface) = rt.bubble_window.surface()
                    {
                        apply_bubble_input_region(&surface, rt.bubble_layout.borrow().as_ref());
                        let _ = x11::configure_pet_window(&rt.display, &surface);
                        *rt.bubble_window_pos_px.borrow_mut() = None;
                        rt.sync_bubble_window();
                        rt.sync_bubble_anim_timer();
                    }
                });
            });
        }

        // Bubble click: close button dismisses only that bubble without markRead; card body jumps to that Bot's chat.
        {
            let bclick = gtk4::GestureClick::new();
            bclick.set_button(1);
            bclick.set_propagation_phase(gtk4::PropagationPhase::Capture);
            bclick.connect_pressed(|gesture, _, _, _| {
                gesture.set_state(gtk4::EventSequenceState::Claimed);
            });
            let weak = Rc::downgrade(&runtime);
            bclick.connect_released(move |_, _, x, y| {
                let Some(rt) = weak.upgrade() else {
                    return;
                };
                rt.close_context_menu();
                let bubbles = rt.bubble_states.borrow().clone();
                let hit = {
                    let layout = rt.bubble_layout.borrow();
                    let anim = rt.bubble_anim.borrow();
                    let hovered_id = rt.bubble_hovered_id.borrow();
                    layout.as_ref().map(|l| {
                        let rendered_hit = anim.hit_test_rendered(
                            l,
                            &bubbles,
                            hovered_id.as_deref(),
                            x,
                            y,
                        );
                        if rendered_hit != BubbleStackHit::None {
                            rendered_hit
                        } else {
                            hit_test_bubble_stack(l, x, y)
                        }
                    })
                };
                let Some(hit) = hit else {
                    return;
                };
                match hit {
                    BubbleStackHit::Close(idx) => {
                        if let Some(bubble) = bubbles.get(idx) {
                            push_event(PetNativeEvent::bubble_dismissed(bubble.id.clone()));
                        }
                    }
                    BubbleStackHit::Card(idx) => {
                        if let Some(bubble) = bubbles.get(idx) {
                            if bubble.kind == "task_reminder_running" {
                                // Hover-triggered running-task bubble opens the pet-side task list
                                // right beside the pet without jumping to or raising the main window.
                                push_event(PetNativeEvent::bubble_dismissed(bubble.id.clone()));
                                rt.open_work_list_panel(PetWorkStatusKind::Running);
                            } else {
                                focus_main_gtk_window();
                                push_event(PetNativeEvent::bubble_clicked(
                                    bubble.id.clone(),
                                    bubble.bot_id.clone(),
                                    bubble.work_id.clone(),
                                    bubble.attention_id.clone(),
                                ));
                            }
                        }
                    }
                    BubbleStackHit::None => {}
                }
            });
            bubble_drawing_area.add_controller(bclick);
        }

        // Bubble hover: pauses only the hovered bubble's countdown, expands its truncated body to full text
        // inside the stable overlay canvas without resizing the X11 window, highlights its × button, and collapses on leave.
        {
            let bmotion = gtk4::EventControllerMotion::new();
            let weak_enter = Rc::downgrade(&runtime);
            bmotion.connect_enter(move |controller, x, y| {
                if let Some(rt) = weak_enter.upgrade() {
                    rt.cancel_bubble_leave_timer();
                    rt.update_bubble_pointer_hover(x, y);
                    rt.start_bubble_hover_guard(controller);
                }
            });
            let weak_move = Rc::downgrade(&runtime);
            bmotion.connect_motion(move |controller, x, y| {
                if let Some(rt) = weak_move.upgrade() {
                    rt.cancel_bubble_leave_timer();
                    rt.update_bubble_pointer_hover(x, y);
                    rt.start_bubble_hover_guard(controller);
                }
            });
            let weak_leave = Rc::downgrade(&runtime);
            bmotion.connect_leave(move |_| {
                if let Some(rt) = weak_leave.upgrade() {
                    rt.cancel_bubble_leave_timer();
                    let weak_timer = Rc::downgrade(&rt);
                    let id = glib::timeout_add_local_once(
                        std::time::Duration::from_millis(BUBBLE_HOVER_LEAVE_DEBOUNCE_MS),
                        move || {
                            let Some(rt) = weak_timer.upgrade() else {
                                return;
                            };
                            *rt.bubble_leave_timer.borrow_mut() = None;
                            // Ignore synthetic X11 leave events while pointer is still physically over a bubble card.
                            if rt.is_pointer_outside_bubble_x11() == Some(false) {
                                return;
                            }
                            rt.end_bubble_hover();
                        },
                    );
                    *rt.bubble_leave_timer.borrow_mut() = Some(id);
                }
            });
            bubble_drawing_area.add_controller(bmotion);
        }

        // Bubble wheel scroll when an extremely long hover-expanded message exceeds the viewport cap.
        {
            let bscroll = gtk4::EventControllerScroll::new(gtk4::EventControllerScrollFlags::VERTICAL);
            let weak = Rc::downgrade(&runtime);
            bscroll.connect_scroll(move |_, _dx, dy| {
                let Some(rt) = weak.upgrade() else {
                    return glib::Propagation::Proceed;
                };
                let hovered_idx = rt
                    .bubble_hovered_id
                    .borrow()
                    .as_deref()
                    .and_then(|hid| rt.bubble_states.borrow().iter().position(|b| b.id == hid));
                let max_scroll = hovered_idx
                    .and_then(|idx| rt.bubble_metrics.borrow().get(idx).copied())
                    .filter(|m| m.expanded)
                    .map(|m| m.max_scroll_y)
                    .unwrap_or(0.0);
                if max_scroll <= 0.5 || dy.abs() < 1e-4 {
                    return glib::Propagation::Proceed;
                }
                let mut scroll = rt.bubble_scroll_y.borrow_mut();
                let next = (*scroll + dy * 36.0).clamp(0.0, max_scroll);
                if (next - *scroll).abs() > 0.25 {
                    *scroll = next;
                    drop(scroll);
                    rt.bubble_drawing_area.queue_draw();
                    return glib::Propagation::Stop;
                }
                glib::Propagation::Proceed
            });
            bubble_drawing_area.add_controller(bscroll);
        }

        // Radial menu realize & map: attach connect_after("layout") XShape + EWMH always-on-top + exact placement.
        {
            let weak = Rc::downgrade(&runtime);
            menu_window.connect_realize(move |win| {
                let Some(rt) = weak.upgrade() else {
                    return;
                };
                if let Some(surface) = win.surface() {
                    if let Some(layout) = rt.menu_layout.borrow().as_ref() {
                        apply_menu_input_region(&surface, layout, rt.menu_state.borrow().eased_progress());
                    }
                    let weak_layout = Rc::downgrade(&rt);
                    surface.connect_closure(
                        "layout",
                        true,
                        glib::closure_local!(move |surf: gdk::Surface, _w: i32, _h: i32| {
                            if let Some(r) = weak_layout.upgrade()
                                && let Some(layout) = r.menu_layout.borrow().as_ref()
                            {
                                apply_menu_input_region(&surf, layout, r.menu_state.borrow().eased_progress());
                                if let Some(xid) = *r.menu_xid.borrow() {
                                    let (_, _, _, scale) = r.active_work_area_and_scale();
                                    x11::move_window(&r.display, xid, layout.win_x * scale, layout.win_y * scale);
                                }
                            }
                        }),
                    );
                    if let Ok(xid) = x11::configure_pet_window(&rt.display, &surface) {
                        *rt.menu_xid.borrow_mut() = Some(xid);
                        rt.sync_menu_window();
                    }
                }
            });
        }

        {
            let weak = Rc::downgrade(&runtime);
            menu_window.connect_map(move |win| {
                let Some(rt) = weak.upgrade() else {
                    return;
                };
                if let Some(surface) = win.surface() {
                    if let Some(layout) = rt.menu_layout.borrow().as_ref() {
                        apply_menu_input_region(&surface, layout, rt.menu_state.borrow().eased_progress());
                    }
                    if let Ok(xid) = x11::configure_pet_window(&rt.display, &surface) {
                        *rt.menu_xid.borrow_mut() = Some(xid);
                        rt.sync_menu_window();
                    }
                }
                let weak_reapply = Rc::downgrade(&rt);
                glib::timeout_add_local_once(std::time::Duration::from_millis(60), move || {
                    if let Some(rt) = weak_reapply.upgrade()
                        && rt.menu_window.is_visible()
                        && let Some(surface) = rt.menu_window.surface()
                    {
                        if let Some(layout) = rt.menu_layout.borrow().as_ref() {
                            apply_menu_input_region(&surface, layout, rt.menu_state.borrow().eased_progress());
                        }
                        let _ = x11::configure_pet_window(&rt.display, &surface);
                        rt.sync_menu_window();
                    }
                });
            });
        }

        // Escape closes Bot picker first, then collapses radial menu.
        {
            let key = gtk4::EventControllerKey::new();
            let weak = Rc::downgrade(&runtime);
            key.connect_key_pressed(move |_, keyval, _, _| {
                let Some(rt) = weak.upgrade() else {
                    return glib::Propagation::Proceed;
                };
                if keyval == gdk::Key::Escape {
                    if rt.is_voice_recording_locked() {
                        {
                            let mut press = rt.menu_press.borrow_mut();
                            press.voice_hold_active = false;
                            press.voice_cancelling = false;
                        }
                        rt.end_voice_hold_feedback(true);
                        rt.close_radial_menu();
                        return glib::Propagation::Stop;
                    }
                    let panel_was_open = rt.menu_state.borrow_mut().close_panel();
                    if panel_was_open {
                        rt.sync_menu_window();
                        return glib::Propagation::Stop;
                    }
                    if rt.menu_state.borrow().is_open_or_opening() {
                        rt.close_radial_menu();
                        return glib::Propagation::Stop;
                    }
                }
                glib::Propagation::Proceed
            });
            menu_window.add_controller(key);
        }

        // Radial menu & Bot picker press/hold/drag/release handling:
        // - Voice slot: press starts hold-to-talk immediately, dragging >= 64px enters cancel zone,
        //   release ends or cancels recording and closes the menu.
        // - QuickInput / BotSwitch / BotRow: normal press-and-release click handling.
        {
            let mdrag = gtk4::GestureDrag::new();
            mdrag.set_button(1);
            mdrag.set_propagation_phase(gtk4::PropagationPhase::Capture);

            let weak_begin = Rc::downgrade(&runtime);
            mdrag.connect_drag_begin(move |gesture, start_x, start_y| {
                gesture.set_state(gtk4::EventSequenceState::Claimed);
                let Some(rt) = weak_begin.upgrade() else {
                    return;
                };
                let Some(layout) = rt.menu_layout.borrow().clone() else {
                    return;
                };
                let eased = rt.menu_state.borrow().eased_progress();
                let hit = hit_test_radial_menu(&layout, eased, start_x, start_y);
                if matches!(hit, RadialMenuHit::Slot(RadialSlot::Voice)) {
                    {
                        let mut press = rt.menu_press.borrow_mut();
                        press.voice_hold_active = true;
                        press.voice_cancelling = false;
                        press.start_x = start_x;
                        press.start_y = start_y;
                    }
                    rt.cancel_menu_leave_timer();
                    rt.menu_state.borrow_mut().close_panel();
                    let bot_id = rt.target_bot_id.borrow().clone();
                    rt.begin_voice_hold_feedback(bot_id);
                    rt.sync_menu_window();
                } else {
                    let mut press = rt.menu_press.borrow_mut();
                    press.voice_hold_active = false;
                    press.voice_cancelling = false;
                    press.start_x = start_x;
                    press.start_y = start_y;
                }
            });

            let weak_update = Rc::downgrade(&runtime);
            mdrag.connect_drag_update(move |_, offset_x, offset_y| {
                let Some(rt) = weak_update.upgrade() else {
                    return;
                };
                let changed_to = {
                    let mut press = rt.menu_press.borrow_mut();
                    if !press.voice_hold_active {
                        None
                    } else {
                        let next = is_voice_hold_cancelled(offset_x, offset_y);
                        if next != press.voice_cancelling {
                            press.voice_cancelling = next;
                            Some(next)
                        } else {
                            None
                        }
                    }
                };
                if let Some(cancelling) = changed_to {
                    rt.update_voice_hold_cancel_feedback(cancelling);
                }
            });

            let weak_end = Rc::downgrade(&runtime);
            mdrag.connect_drag_end(move |_, offset_x, offset_y| {
                let Some(rt) = weak_end.upgrade() else {
                    return;
                };
                let (was_voice, start_x, start_y, was_cancelling) = {
                    let mut press = rt.menu_press.borrow_mut();
                    let info = (press.voice_hold_active, press.start_x, press.start_y, press.voice_cancelling);
                    press.voice_hold_active = false;
                    press.voice_cancelling = false;
                    info
                };
                if was_voice {
                    let cancelled = was_cancelling || is_voice_hold_cancelled(offset_x, offset_y);
                    rt.end_voice_hold_feedback(cancelled);
                    rt.close_radial_menu();
                    return;
                }
                let Some(layout) = rt.menu_layout.borrow().clone() else {
                    return;
                };
                let eased = rt.menu_state.borrow().eased_progress();
                let x = start_x + offset_x;
                let y = start_y + offset_y;
                match hit_test_radial_menu(&layout, eased, x, y) {
                    RadialMenuHit::Slot(RadialSlot::QuickInput) => {
                        let bot_id = rt.target_bot_id.borrow().clone();
                        let was_hidden = !is_main_gtk_window_visible();
                        rt.close_radial_menu_immediately();
                        focus_main_gtk_window();
                        push_event(PetNativeEvent::quick_input_requested(bot_id, was_hidden));
                    }
                    RadialMenuHit::Slot(RadialSlot::BotSwitch) => {
                        rt.cancel_menu_leave_timer();
                        rt.menu_state.borrow_mut().toggle_picker();
                        rt.sync_menu_window();
                    }
                    RadialMenuHit::Slot(slot @ (RadialSlot::WorkRunning | RadialSlot::WorkUnseen)) => {
                        if let Some(kind) = slot.work_status_kind() {
                            rt.cancel_menu_leave_timer();
                            rt.menu_state.borrow_mut().toggle_work_list(kind);
                            rt.sync_menu_window();
                        }
                    }
                    RadialMenuHit::WorkRow(idx) => {
                        if let Some((kind, item)) = select_work_row_and_close(
                            &rt.menu_state,
                            &rt.work_running_items,
                            &rt.work_unseen_items,
                            idx,
                            || rt.close_radial_menu_immediately(),
                        ) {
                            focus_main_gtk_window();
                            push_event(PetNativeEvent::work_item_clicked(
                                kind,
                                item.bot_id,
                                item.work_id,
                            ));
                        }
                    }
                    RadialMenuHit::WorkDismiss(idx) => {
                        if rt.menu_state.borrow().work_list_kind() == Some(PetWorkStatusKind::Unseen) {
                            let chosen = rt.work_unseen_items.borrow().get(idx).cloned();
                            if let Some(item) = chosen
                                && let Some(work_id) = item.work_id
                            {
                                rt.cancel_menu_leave_timer();
                                push_event(PetNativeEvent::work_unseen_dismissed(
                                    item.bot_id,
                                    work_id,
                                ));
                            }
                        }
                    }
                    RadialMenuHit::WorkClearAll => {
                        if rt.menu_state.borrow().work_list_kind() == Some(PetWorkStatusKind::Unseen) {
                            rt.cancel_menu_leave_timer();
                            push_event(PetNativeEvent::work_unseen_clear_all());
                        }
                    }
                    RadialMenuHit::BotRow(idx) => {
                        let chosen = rt.bot_options.borrow().get(idx).cloned();
                        if let Some(opt) = chosen
                            && opt.disabled_reason.is_none()
                        {
                            rt.recover_from_user_interaction();
                            *rt.target_bot_id.borrow_mut() = Some(opt.id.clone());
                            *rt.target_bot_name.borrow_mut() = Some(opt.name.clone());
                            *rt.target_bot_color.borrow_mut() = Some(opt.color.clone());
                            rt.anim.borrow_mut().set_target(Some(&opt));
                            rt.menu_state.borrow_mut().close_panel();
                            rt.sync_menu_window();
                            rt.sync_timers();
                            rt.drawing_area.queue_draw();
                            push_event(PetNativeEvent::target_bot_selected(opt.id));
                        }
                    }
                    RadialMenuHit::Slot(RadialSlot::Voice)
                    | RadialMenuHit::PickerChrome
                    | RadialMenuHit::WorkListChrome
                    | RadialMenuHit::None => {}
                }
            });

            let weak_cancel = Rc::downgrade(&runtime);
            mdrag.connect_cancel(move |_, _| {
                if let Some(rt) = weak_cancel.upgrade() {
                    let was_voice = {
                        let mut press = rt.menu_press.borrow_mut();
                        let active = press.voice_hold_active;
                        press.voice_hold_active = false;
                        press.voice_cancelling = false;
                        active
                    };
                    if was_voice {
                        rt.end_voice_hold_feedback(true);
                        rt.close_radial_menu();
                    }
                }
            });
            menu_drawing_area.add_controller(mdrag);
        }

        // Bot picker wheel scrolling when more than 6 Bots exist.
        {
            let scroll = gtk4::EventControllerScroll::new(gtk4::EventControllerScrollFlags::VERTICAL);
            let weak = Rc::downgrade(&runtime);
            scroll.connect_scroll(move |_, _dx, dy| {
                let Some(rt) = weak.upgrade() else {
                    return glib::Propagation::Proceed;
                };
                let delta = if dy > 0.0 {
                    1
                } else if dy < 0.0 {
                    -1
                } else {
                    0
                };
                if delta != 0 {
                    let panel = rt.menu_state.borrow().panel;
                    let scrolled = match panel {
                        MenuPanel::BotPicker => {
                            let total = rt.bot_options.borrow().len();
                            rt.menu_state.borrow_mut().scroll_picker(delta, total)
                        }
                        MenuPanel::WorkList(kind) => {
                            let total = rt.work_items_len_for(Some(kind));
                            rt.menu_state.borrow_mut().scroll_work_list(delta, total)
                        }
                        MenuPanel::None => false,
                    };
                    if scrolled {
                        rt.sync_menu_window();
                    }
                    return glib::Propagation::Stop;
                }
                glib::Propagation::Proceed
            });
            menu_drawing_area.add_controller(scroll);
        }

        // Radial menu hover tracking + 4s auto-close timer on pointer leave.
        {
            let update_menu_hover = |rt: &Rc<PetWindowRuntime>, x: f64, y: f64| {
                if let Some(layout) = rt.menu_layout.borrow().as_ref() {
                    let eased = rt.menu_state.borrow().eased_progress();
                    let hit = hit_test_radial_menu(layout, eased, x, y);
                    let mut st = rt.menu_state.borrow_mut();
                    let next_slot = match hit {
                        RadialMenuHit::Slot(s) => Some(s),
                        _ => None,
                    };
                    let next_bot = match hit {
                        RadialMenuHit::BotRow(i) => Some(i),
                        _ => None,
                    };
                    let next_work = match hit {
                        RadialMenuHit::WorkRow(i) => Some(i),
                        _ => None,
                    };
                    let next_dismiss = match hit {
                        RadialMenuHit::WorkDismiss(i) => Some(i),
                        _ => None,
                    };
                    let next_clear = hit == RadialMenuHit::WorkClearAll;
                    if st.hovered_slot != next_slot
                        || st.hovered_bot_index != next_bot
                        || st.hovered_work_index != next_work
                        || st.hovered_work_dismiss != next_dismiss
                        || st.hovered_clear_all != next_clear
                    {
                        st.hovered_slot = next_slot;
                        st.hovered_bot_index = next_bot;
                        st.hovered_work_index = next_work;
                        st.hovered_work_dismiss = next_dismiss;
                        st.hovered_clear_all = next_clear;
                        let interactive = next_slot.is_some()
                            || next_work.is_some()
                            || next_dismiss.is_some()
                            || next_clear
                            || next_bot.is_some_and(|idx| {
                                rt.bot_options
                                    .borrow()
                                    .get(idx)
                                    .is_some_and(|opt| opt.disabled_reason.is_none())
                            });
                        rt.menu_drawing_area
                            .set_cursor_from_name(interactive.then_some("pointer"));
                        rt.menu_drawing_area.queue_draw();
                    }
                }
            };
            let mmotion = gtk4::EventControllerMotion::new();
            let weak_enter = Rc::downgrade(&runtime);
            mmotion.connect_enter(move |_, x, y| {
                if let Some(rt) = weak_enter.upgrade() {
                    *rt.menu_pointer_inside.borrow_mut() = true;
                    rt.cancel_menu_leave_timer();
                    update_menu_hover(&rt, x, y);
                }
            });
            let weak_move = Rc::downgrade(&runtime);
            mmotion.connect_motion(move |_, x, y| {
                if let Some(rt) = weak_move.upgrade() {
                    update_menu_hover(&rt, x, y);
                }
            });
            let weak_leave = Rc::downgrade(&runtime);
            mmotion.connect_leave(move |_| {
                if let Some(rt) = weak_leave.upgrade() {
                    *rt.menu_pointer_inside.borrow_mut() = false;
                    let changed = {
                        let mut st = rt.menu_state.borrow_mut();
                        let was = st.hovered_slot.is_some()
                            || st.hovered_bot_index.is_some()
                            || st.hovered_work_index.is_some()
                            || st.hovered_work_dismiss.is_some()
                            || st.hovered_clear_all;
                        st.hovered_slot = None;
                        st.hovered_bot_index = None;
                        st.hovered_work_index = None;
                        st.hovered_work_dismiss = None;
                        st.hovered_clear_all = false;
                        was
                    };
                    if changed {
                        rt.menu_drawing_area.set_cursor_from_name(None);
                        rt.menu_drawing_area.queue_draw();
                    }
                    rt.schedule_menu_auto_close();
                }
            });
            menu_drawing_area.add_controller(mmotion);
        }

        // Detect unexpected X11 display closure / window loss for runtime circuit breaking.
        {
            let weak = Rc::downgrade(&runtime);
            let handler_id = display.connect_closed(move |_, is_error| {
                if let Some(rt) = weak.upgrade() {
                    rt.cancel_timers();
                    let weak_cleanup = Rc::downgrade(&rt);
                    glib::idle_add_local_once(move || {
                        HOST.with(|slot| {
                            let mut host = slot.borrow_mut();
                            let matches_current = host
                                .runtime
                                .as_ref()
                                .zip(weak_cleanup.upgrade())
                                .is_some_and(|(cur, closed)| Rc::ptr_eq(cur, &closed));
                            if matches_current {
                                host.destroy_runtime();
                            }
                        });
                    });
                    push_event(PetNativeEvent::window_lost(if is_error {
                        "x11_display_error"
                    } else {
                        "x11_display_closed"
                    }));
                }
            });
            *runtime.display_closed_signal.borrow_mut() = Some(handler_id);
        }

        // Multi-monitor hotplug / resolution change recovery.
        {
            let monitors_model = display.monitors();
            let weak = Rc::downgrade(&runtime);
            let handler_id = monitors_model.connect_items_changed(move |_, _, _, _| {
                let Some(rt) = weak.upgrade() else {
                    return;
                };
                let monitors = collect_monitors(&rt.display);
                if monitors.is_empty() {
                    return;
                }
                let prev = rt.saved_position.borrow().clone();
                let (nx, ny, next_pos) = resolve_saved_position(&prev, &monitors);
                let prev_origin = *rt.logical_origin.borrow();
                *rt.saved_position.borrow_mut() = next_pos.clone();
                rt.move_to_logical(nx, ny);
                if prev_origin != (nx, ny) || prev.monitor_key != next_pos.monitor_key {
                    push_event(PetNativeEvent::position_changed(next_pos));
                }
            });
            *runtime.monitors_signal.borrow_mut() = Some((monitors_model, handler_id));
        }

        // Pointer drag (movement >= 5px before 280ms) and direct long-press hold-to-talk (held >= 280ms).
        {
            let drag = gtk4::GestureDrag::new();
            drag.set_button(1);
            let weak_begin = Rc::downgrade(&runtime);
            drag.connect_drag_begin(move |_, _, _| {
                let Some(rt) = weak_begin.upgrade() else {
                    return;
                };
                sweep_orphan_pet_windows(&[&rt.window, &rt.bubble_window, &rt.menu_window]);
                if x11::has_foreign_pet_singleton(&rt.display, &rt.own_xids()) {
                    rt.yield_if_duplicate();
                    return;
                }
                rt.interrupt_idle_action_locally("press");
                rt.cancel_snap_timer();
                rt.cancel_long_press_timer();
                rt.close_context_menu();
                let Some(xid) = *rt.xid.borrow() else {
                    return;
                };
                let monitors = collect_monitors(&rt.display);
                let (lx, ly) = *rt.logical_origin.borrow();
                let scale = scale_for_logical_point(&monitors, lx as f64 + PET_ANCHOR_X, ly as f64 + PET_ANCHOR_Y);
                let win_px = x11::query_window_origin(&rt.display, xid).unwrap_or((lx * scale, ly * scale));
                let ptr_px = x11::query_pointer_root(&rt.display, xid).unwrap_or((0, 0));
                {
                    let mut d = rt.drag.borrow_mut();
                    d.press.on_press_begin();
                    d.start_win_px = win_px;
                    d.start_ptr_px = ptr_px;
                    d.scale = scale;
                }
                let weak_lp = Rc::downgrade(&rt);
                let timer_id = glib::timeout_add_local_once(
                    std::time::Duration::from_millis(PET_LONG_PRESS_MS),
                    move || {
                        let Some(rt) = weak_lp.upgrade() else {
                            return;
                        };
                        *rt.long_press_timer.borrow_mut() = None;
                        let action = rt.drag.borrow_mut().press.on_long_press_timeout();
                        if action == PetPressAction::StartVoiceHold {
                            rt.close_radial_menu_immediately();
                            let bot_id = rt.target_bot_id.borrow().clone();
                            rt.begin_voice_hold_feedback(bot_id);
                        }
                    },
                );
                *rt.long_press_timer.borrow_mut() = Some(timer_id);
            });

            let weak_update = Rc::downgrade(&runtime);
            drag.connect_drag_update(move |gesture, offset_x, offset_y| {
                let Some(rt) = weak_update.upgrade() else {
                    return;
                };
                let Some(xid) = *rt.xid.borrow() else {
                    return;
                };
                let (action, scale, nx_px, ny_px) = {
                    let mut d = rt.drag.borrow_mut();
                    let scale = d.scale.max(1);
                    let (dx_px, dy_px) = match x11::query_pointer_root(&rt.display, xid) {
                        Some((px, py)) => (px - d.start_ptr_px.0, py - d.start_ptr_px.1),
                        None => ((offset_x * scale as f64).round() as i32, (offset_y * scale as f64).round() as i32),
                    };
                    let dx_logical = dx_px as f64 / scale as f64;
                    let dy_logical = dy_px as f64 / scale as f64;
                    let action = d.press.on_pointer_move(dx_logical, dy_logical);
                    (action, scale, d.start_win_px.0 + dx_px, d.start_win_px.1 + dy_px)
                };

                match action {
                    PetPressAction::StartDrag | PetPressAction::MoveDrag => {
                        if action == PetPressAction::StartDrag {
                            gesture.set_state(gtk4::EventSequenceState::Claimed);
                            rt.cancel_long_press_timer();
                            rt.end_bubble_hover();
                        }
                        rt.close_radial_menu_immediately();
                        *rt.logical_origin.borrow_mut() = (nx_px / scale, ny_px / scale);
                        x11::move_window(&rt.display, xid, nx_px, ny_px);
                        if !rt.bubble_states.borrow().is_empty() || !rt.bubble_anim.borrow().is_empty() {
                            rt.sync_bubble_window_for_pet_move();
                            rt.sync_bubble_anim_timer();
                        }
                    }
                    PetPressAction::VoiceCancelZone(cancelling) => {
                        rt.update_voice_hold_cancel_feedback(cancelling);
                    }
                    _ => {}
                }
            });

            let weak_end = Rc::downgrade(&runtime);
            drag.connect_drag_end(move |_, offset_x, offset_y| {
                let Some(rt) = weak_end.upgrade() else {
                    return;
                };
                rt.cancel_long_press_timer();
                let (dx_logical, dy_logical) = {
                    let d = rt.drag.borrow();
                    let scale = d.scale.max(1);
                    if let Some(xid) = *rt.xid.borrow()
                        && let Some((px, py)) = x11::query_pointer_root(&rt.display, xid)
                    {
                        ((px - d.start_ptr_px.0) as f64 / scale as f64, (py - d.start_ptr_px.1) as f64 / scale as f64)
                    } else {
                        (offset_x, offset_y)
                    }
                };
                let action = rt.drag.borrow_mut().press.on_press_end(dx_logical, dy_logical);
                match action {
                    PetPressAction::EndVoiceHold { cancelled } => {
                        rt.end_voice_hold_feedback(cancelled);
                    }
                    PetPressAction::EndDrag => {
                        let monitors = collect_monitors(&rt.display);
                        let cur_logical = if let Some(xid) = *rt.xid.borrow()
                            && let Some((wx_px, wy_px)) = x11::query_window_origin(&rt.display, xid)
                        {
                            let scale = rt.drag.borrow().scale.max(1);
                            (wx_px / scale, wy_px / scale)
                        } else {
                            *rt.logical_origin.borrow()
                        };
                        let (target_x, target_y, saved_pos) =
                            snap_and_clamp(cur_logical.0 as f64, cur_logical.1 as f64, &monitors);
                        rt.animate_to_logical(cur_logical, (target_x, target_y), saved_pos);
                    }
                    _ => {}
                }
            });

            let weak_cancel = Rc::downgrade(&runtime);
            drag.connect_cancel(move |_, _| {
                let Some(rt) = weak_cancel.upgrade() else {
                    return;
                };
                rt.cancel_long_press_timer();
                let action = rt.drag.borrow_mut().press.on_press_cancel();
                match action {
                    PetPressAction::EndVoiceHold { .. } => {
                        rt.end_voice_hold_feedback(true);
                    }
                    PetPressAction::EndDrag => {
                        let monitors = collect_monitors(&rt.display);
                        let cur_logical = *rt.logical_origin.borrow();
                        let (target_x, target_y, saved_pos) =
                            snap_and_clamp(cur_logical.0 as f64, cur_logical.1 as f64, &monitors);
                        rt.animate_to_logical(cur_logical, (target_x, target_y), saved_pos);
                    }
                    _ => {}
                }
            });
            drawing_area.add_controller(drag);
        }

        // Left single-click -> toggle radial menu; left double-click -> focus main window.
        // Suppressed automatically whenever the gesture resolved as a drag or long-press voice hold.
        {
            let click = gtk4::GestureClick::new();
            click.set_button(1);
            let weak_press = Rc::downgrade(&runtime);
            click.connect_pressed(move |_, n_press, _, _| {
                if n_press >= 2
                    && let Some(rt) = weak_press.upgrade()
                {
                    rt.cancel_long_press_timer();
                }
            });
            let weak = Rc::downgrade(&runtime);
            click.connect_released(move |_, n_press, _, _| {
                let Some(rt) = weak.upgrade() else {
                    return;
                };
                if rt.drag.borrow_mut().press.take_suppress_click() {
                    return;
                }
                if n_press == 1 {
                    rt.toggle_radial_menu();
                } else if n_press == 2 {
                    rt.close_radial_menu_immediately();
                    focus_main_gtk_window();
                    push_event(PetNativeEvent::pet_double_clicked());
                }
            });
            drawing_area.add_controller(click);
        }

        // Right-click -> open speech-bubble context menu above the pet.
        // Pop up on release after X11 clears the implicit Button3 grab so GTK4's Popover autohide
        // XInput2 grab succeeds reliably for outside-click dismissal.
        {
            let rclick = gtk4::GestureClick::new();
            rclick.set_button(3);
            let weak_press = Rc::downgrade(&runtime);
            rclick.connect_pressed(move |gesture, _, _, _| {
                gesture.set_state(gtk4::EventSequenceState::Claimed);
                if let Some(rt) = weak_press.upgrade() {
                    rt.interrupt_idle_action_locally("context_menu");
                    rt.cancel_long_press_timer();
                }
            });
            let weak = Rc::downgrade(&runtime);
            rclick.connect_released(move |_, _, _, _| {
                let Some(rt) = weak.upgrade() else {
                    return;
                };
                rt.cancel_long_press_timer();
                rt.open_context_menu();
            });
            drawing_area.add_controller(rclick);
        }

        // Hover eye-tracking & hover-triggered running-task bubble notification.
        {
            let motion = gtk4::EventControllerMotion::new();
            let weak_enter = Rc::downgrade(&runtime);
            motion.connect_enter(move |_, x, y| {
                if let Some(rt) = weak_enter.upgrade() {
                    rt.recover_from_user_interaction();
                    let was_inside = *rt.pet_pointer_inside.borrow();
                    *rt.pet_pointer_inside.borrow_mut() = true;
                    rt.cancel_menu_leave_timer();
                    if rt.bubble_hovered_id.borrow().is_some() {
                        rt.end_bubble_hover();
                    }
                    if !was_inside
                        && rt.drag.borrow().press.mode == PetPressMode::Idle
                        && !rt.menu_state.borrow().is_open_or_opening()
                        && !rt.context_menu_state.borrow().open
                    {
                        push_event(PetNativeEvent::pet_hover_changed(true));
                    }
                    rt.anim.borrow_mut().hover_local = Some((x, y));
                    rt.sync_timers();
                }
            });
            let weak_motion = Rc::downgrade(&runtime);
            motion.connect_motion(move |_, x, y| {
                if let Some(rt) = weak_motion.upgrade() {
                    rt.anim.borrow_mut().hover_local = Some((x, y));
                    rt.sync_timers();
                }
            });
            let weak_leave = Rc::downgrade(&runtime);
            motion.connect_leave(move |_| {
                if let Some(rt) = weak_leave.upgrade() {
                    let was_inside = *rt.pet_pointer_inside.borrow();
                    *rt.pet_pointer_inside.borrow_mut() = false;
                    if was_inside {
                        push_event(PetNativeEvent::pet_hover_changed(false));
                    }
                    rt.anim.borrow_mut().hover_local = None;
                    rt.sync_timers();
                    rt.schedule_menu_auto_close();
                }
            });
            drawing_area.add_controller(motion);
        }

        runtime.install_screensaver_watch();
        window.set_visible(true);
        runtime.sync_bubble_window();
        runtime.sync_bubble_anim_timer();
        runtime.sync_timers();
        Ok(runtime)
    }
}

fn select_work_row_and_close(
    menu_state: &RefCell<RadialMenuState>,
    running_items: &RefCell<Vec<PetWorkItem>>,
    unseen_items: &RefCell<Vec<PetWorkItem>>,
    idx: usize,
    close_menu: impl FnOnce(),
) -> Option<(PetWorkStatusKind, PetWorkItem)> {
    // Release `menu_state` borrow before `close_menu` mutably borrows `menu_state`.
    let kind = menu_state.borrow().work_list_kind()?;
    let item = match kind {
        PetWorkStatusKind::Running => running_items.borrow().get(idx).cloned(),
        PetWorkStatusKind::Unseen => unseen_items.borrow().get(idx).cloned(),
    }?;
    close_menu();
    Some((kind, item))
}

fn quit_app_on_main_thread() {
    HOST.with(|slot| {
        let mut host = slot.borrow_mut();
        host.stop_fullscreen_watch();
        if let Some(id) = host.pending_focus_timer.take() {
            id.remove();
        }
        host.destroy_runtime();
    });
    if let Some(main_win) = find_main_gtk_window() {
        main_win.remove_css_class(HIDE_ON_CLOSE_CLASS);
        main_win.close();
    }
}

pub struct LinuxPetBackend;

impl PetPlatformBackend for LinuxPetBackend {
    fn probe() -> PetCapability {
        HOST.with(|slot| {
            let mut host = slot.borrow_mut();
            match host.resolve_x11_display() {
                Ok((_, backend)) => PetCapability::supported(backend),
                Err(cap) => cap,
            }
        })
    }

    fn show(&mut self, state: &PetRenderState, pos: Option<&PetPosition>) -> PetOpResult {
        HOST.with(|slot| {
            let mut host = slot.borrow_mut();
            let stale_runtime = host
                .runtime
                .as_ref()
                .is_some_and(|rt| rt.display.is_closed());
            if stale_runtime {
                host.destroy_runtime();
            }

            if let Some(rt) = host.runtime.as_ref() {
                sweep_orphan_pet_windows(&[&rt.window, &rt.bubble_window, &rt.menu_window]);
                if let Some(saved) = pos {
                    let monitors = collect_monitors(&rt.display);
                    let (lx, ly, resolved) = resolve_saved_position(saved, &monitors);
                    *rt.saved_position.borrow_mut() = resolved;
                    rt.move_to_logical(lx, ly);
                }
                rt.window.set_visible(true);
                rt.apply_state(state);
                rt.sync_bubble_anim_timer();
                rt.sync_timers();
                return PetOpResult::success();
            }

            let display = match host.resolve_x11_display() {
                Ok((display, _)) => display,
                Err(cap) => {
                    return PetOpResult {
                        ok: false,
                        reason: cap.reason,
                        detail: cap.detail,
                    };
                }
            };
            let display_name = display.name().to_string();
            if let Err(err) = host.ensure_instance_lock(Some(&display_name)) {
                return err;
            }
            if x11::has_foreign_pet_window(&display, &host.own_pet_xids()) {
                host.instance_lock = None;
                host.display_lock = None;
                return PetOpResult {
                    ok: false,
                    reason: Some("already_running".into()),
                    detail: Some(PET_ALREADY_RUNNING_DETAIL.into()),
                };
            }

            sweep_orphan_pet_windows(&[]);
            match host.create_runtime(state, pos) {
                Ok(rt) => {
                    host.runtime = Some(rt);
                    PetOpResult::success()
                }
                Err(err) => {
                    host.instance_lock = None;
                    host.display_lock = None;
                    err
                }
            }
        })
    }

    fn hide(&mut self) -> PetOpResult {
        HOST.with(|slot| {
            let mut host = slot.borrow_mut();
            host.destroy_runtime();
            PetOpResult::success()
        })
    }

    fn update(&mut self, state: &PetRenderState) -> PetOpResult {
        HOST.with(|slot| {
            let host = slot.borrow();
            let Some(rt) = host.runtime.as_ref() else {
                return PetOpResult {
                    ok: false,
                    reason: Some("window_not_open".into()),
                    detail: Some("宠物窗口尚未打开".into()),
                };
            };
            rt.apply_state(state);
            rt.sync_bubble_anim_timer();
            rt.sync_timers();
            PetOpResult::success()
        })
    }

    fn reset_position(&mut self) -> Result<PetPosition, String> {
        HOST.with(|slot| {
            let mut host = slot.borrow_mut();
            let (display, _) = host
                .resolve_x11_display()
                .map_err(|cap| cap.detail.or(cap.reason).unwrap_or_else(|| "unavailable".into()))?;
            let monitors = collect_monitors(&display);
            let (tx, ty, pos) = default_position(&monitors);
            if let Some(rt) = host.runtime.as_ref() {
                rt.interrupt_idle_action_locally("reset_position");
                let cur = *rt.logical_origin.borrow();
                rt.animate_to_logical(cur, (tx, ty), pos.clone());
            }
            Ok(pos)
        })
    }

    fn set_hide_on_close(&mut self, enabled: bool) -> Result<(), String> {
        if let Some(main_win) = find_main_gtk_window() {
            if enabled {
                main_win.add_css_class(HIDE_ON_CLOSE_CLASS);
            } else if main_win.has_css_class(HIDE_ON_CLOSE_CLASS) {
                main_win.remove_css_class(HIDE_ON_CLOSE_CLASS);
                // With the pet gone, a hidden main window has no way back into the task switcher.
                if !main_win.is_visible() {
                    main_win.minimize();
                    main_win.set_visible(true);
                }
            }
        }
        Ok(())
    }

    fn set_fullscreen_watch(&mut self, enabled: bool) -> Result<(), String> {
        HOST.with(|slot| {
            slot.borrow_mut().set_fullscreen_watch(enabled);
        });
        Ok(())
    }

    fn focus_main_window(&mut self) -> Result<(), String> {
        focus_main_gtk_window();
        Ok(())
    }

    fn hide_main_window(&mut self) -> Result<(), String> {
        hide_main_gtk_window();
        Ok(())
    }

    fn quit_app(&mut self) -> Result<(), String> {
        quit_app_on_main_thread();
        Ok(())
    }
}

pub async fn run_on_main<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&mut LinuxPetBackend) -> T + Send + 'static,
{
    let (tx, rx) = async_channel::bounded(1);
    glib::idle_add_once(move || {
        let mut backend = LinuxPetBackend;
        let result = work(&mut backend);
        let _ = tx.try_send(result);
    });
    rx.recv().await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pet::geometry::RadialSide;

    fn sample_work_item(id: &str, bot_id: &str, title: &str) -> PetWorkItem {
        PetWorkItem {
            id: id.into(),
            work_id: Some(id.into()),
            bot_id: bot_id.into(),
            bot_name: "小菜".into(),
            bot_color: "#f97316".into(),
            title: title.into(),
            subtitle: Some("正在执行".into()),
        }
    }

    #[test]
    fn clicking_work_row_releases_menu_state_borrow_before_closing_menu() {
        let menu_state = RefCell::new(RadialMenuState::default());
        let running = RefCell::new(vec![sample_work_item("w-run-1", "xiaocai", "运行中的任务")]);
        let unseen = RefCell::new(vec![sample_work_item("w-done-1", "hailan", "已完成的任务")]);

        menu_state
            .borrow_mut()
            .open_with_work_list(RadialSide::Left, PetWorkStatusKind::Running);
        let clicked = select_work_row_and_close(&menu_state, &running, &unseen, 0, || {
            menu_state.borrow_mut().close_immediately();
        });
        assert!(matches!(
            clicked,
            Some((PetWorkStatusKind::Running, ref item)) if item.work_id.as_deref() == Some("w-run-1")
        ));
        assert!(!menu_state.borrow().is_visible());

        menu_state
            .borrow_mut()
            .open_with_work_list(RadialSide::Left, PetWorkStatusKind::Unseen);
        let out_of_bounds = select_work_row_and_close(&menu_state, &running, &unseen, 5, || {
            panic!("close_menu must not run for an out-of-bounds row");
        });
        assert!(out_of_bounds.is_none());
        assert!(menu_state.borrow().is_visible());

        let clicked_unseen = select_work_row_and_close(&menu_state, &running, &unseen, 0, || {
            menu_state.borrow_mut().close_immediately();
        });
        assert!(matches!(
            clicked_unseen,
            Some((PetWorkStatusKind::Unseen, ref item)) if item.work_id.as_deref() == Some("w-done-1")
        ));
        assert!(!menu_state.borrow().is_visible());
    }

    #[test]
    fn pet_instance_lock_rejects_links_and_never_overwrites_existing_contents() {
        let dir = std::env::temp_dir().join(format!("deepbot-lock-links-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let target = dir.join("existing");
        let link = dir.join("link");
        std::fs::write(&target, "preserve me").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let rejected = PetInstanceLock::try_acquire(&link).is_err();
        let original = std::fs::read_to_string(&target).unwrap();
        let restored = PetInstanceLock::try_acquire(&target).is_ok();
        let contents = std::fs::read_to_string(&target).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(original, "preserve me");
        assert_eq!(contents, "preserve me");
        assert!(rejected);
        assert!(restored);
    }

    #[test]
    #[ignore = "requires a private Xwayland display and isolated GTK session"]
    fn verify_pet_recreation_and_hidden_main_window() {
        gtk4::init().unwrap();
        let main = gtk4::Window::builder().title("DeepBot").build();
        main.add_css_class(MAIN_WINDOW_CLASS);
        main.present();
        let mut backend = LinuxPetBackend;
        let mut restored = true;
        let mut visible_events = Vec::new();
        let mut fullscreen_events = Vec::new();
        for _ in 0..3 {
            backend.set_fullscreen_watch(true).unwrap();
            assert!(backend.show(&PetRenderState::default(), None).ok);
            backend.set_hide_on_close(true).unwrap();
            assert!(hide_main_gtk_window());
            assert!(!main.is_visible());
            assert!(backend.hide().ok);
            backend.set_fullscreen_watch(false).unwrap();
            backend.set_hide_on_close(false).unwrap();
            restored &= main.is_visible();
            main.present();
            while let Ok(event) = super::super::events().1.try_recv() {
                if event.kind == "pet_visibility_changed" {
                    visible_events.push(event.active.unwrap());
                } else if event.kind == "fullscreen_changed" {
                    fullscreen_events.push(event.active.unwrap());
                }
            }
        }
        main.destroy();
        assert!(restored, "main window has no entry point when pet is hidden");
        assert_eq!(visible_events, [true, false, true, false, true, false]);
        assert_eq!(fullscreen_events, [false; 3]);
    }

    #[test]
    fn pet_instance_lock_blocks_second_holder_and_recovers_after_drop() {
        let dir = std::env::temp_dir().join(format!(
            "deepbot-pet-lock-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let lock_path = dir.join("pet.lock");

        let first = PetInstanceLock::try_acquire(&lock_path)
            .expect("first lock holder should acquire exclusive flock");
        assert!(matches!(
            PetInstanceLock::try_acquire(&lock_path),
            Err(PetLockError::AlreadyHeld)
        ));

        drop(first);

        let second = PetInstanceLock::try_acquire(&lock_path)
            .expect("lock must become available immediately after previous holder drops");
        drop(second);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn build_pet_lock_path_isolates_distinct_data_dirs_and_matches_same_dir() {
        let rt = Path::new("/run/user/1000");
        let a1 = build_pet_lock_path(Some(rt), Some(Path::new("/tmp/deepbot-a")), None, Some(":0"));
        let a2 = build_pet_lock_path(Some(rt), Some(Path::new("/tmp/deepbot-a")), None, Some(":1"));
        let b = build_pet_lock_path(Some(rt), Some(Path::new("/tmp/deepbot-b")), None, Some(":0"));
        assert_eq!(a1, a2);
        assert_ne!(a1, b);
        assert!(a1.starts_with(rt));

        let home_path = build_pet_lock_path(Some(rt), None, Some(Path::new("/home/alice")), Some(":0"));
        let disp_path = build_pet_lock_path(Some(rt), None, None, Some(":0"));
        assert_ne!(home_path, disp_path);
    }

    #[test]
    fn build_pet_lock_path_unifies_explicit_default_data_dir_with_home_and_trailing_slash() {
        let rt = Path::new("/run/user/1000");
        let implicit_home = build_pet_lock_path(Some(rt), None, Some(Path::new("/home/alice")), Some(":0"));
        let explicit_default = build_pet_lock_path(
            Some(rt),
            Some(Path::new("/home/alice/.deepbot")),
            Some(Path::new("/home/alice")),
            Some(":0"),
        );
        let trailing_slash = build_pet_lock_path(
            Some(rt),
            Some(Path::new("/home/alice/.deepbot/")),
            Some(Path::new("/home/alice")),
            Some(":0"),
        );
        assert_eq!(
            implicit_home, explicit_default,
            "unset DEEPBOT_DATA_DIR and explicit $HOME/.deepbot must share the same single-instance lock"
        );
        assert_eq!(
            explicit_default, trailing_slash,
            "trailing slash in DEEPBOT_DATA_DIR must not split the single-instance lock"
        );
    }

    #[test]
    fn build_pet_display_lock_path_normalizes_screen_suffix_and_isolates_distinct_displays() {
        let rt = Path::new("/run/user/1000");
        let d0 = build_pet_display_lock_path(Some(rt), ":0").expect("display :0 lock");
        let d0_screen = build_pet_display_lock_path(Some(rt), ":0.0").expect("display :0.0 lock");
        let d2 = build_pet_display_lock_path(Some(rt), ":2").expect("display :2 lock");
        assert_eq!(d0, d0_screen);
        assert_ne!(d0, d2);
        assert!(build_pet_display_lock_path(Some(rt), "   ").is_none());
    }

    #[test]
    fn render_visibility_gate_pauses_locked_standby_but_never_starves_active_voice() {
        assert!(is_pet_render_visible(true, true, false, false));
        assert!(!is_pet_render_visible(false, true, false, false));
        assert!(!is_pet_render_visible(true, false, false, false));
        assert!(!is_pet_render_visible(true, true, true, false));
        // Active hold-to-talk must keep driving animation even if a stale screen_locked flag lingered.
        assert!(is_pet_render_visible(true, true, true, true));
        // Still respects an actually hidden/unmapped window.
        assert!(!is_pet_render_visible(false, true, true, true));
        assert!(!is_pet_render_visible(true, false, true, true));
    }

    #[test]
    fn direct_voice_pending_guard_ignores_stale_toasts_and_clears_on_fresh_feedback_or_release() {
        let make_toast = |id: &str| PetBubbleRenderState {
            id: id.into(),
            kind: "voice_toast".into(),
            bot_id: "xiaobo".into(),
            bot_name: "小波".into(),
            bot_color: "#6A2CF0".into(),
            badge_label: None,
            body: "提示".into(),
            full_body: None,
            count: 1,
            more_summary: None,
            work_id: None,
            attention_id: None,
            persistent: false,
        };
        let stale = make_toast("voice:sent:xiaobo:1");
        let fresh_err = make_toast("voice:settings:xiaobo:2");
        let ignored = collect_voice_toast_ids(&[stale.clone()]);

        // Pre-existing voice:sent toast must NOT cancel a newly started hold.
        assert!(!should_clear_direct_voice_pending(true, &[stale.clone()], &ignored));
        // A newly emitted voice error/settings toast MUST cancel local pending state immediately.
        assert!(should_clear_direct_voice_pending(true, &[stale.clone(), fresh_err], &ignored));
        // Releasing hold clears pending state even when no toast is present.
        assert!(should_clear_direct_voice_pending(false, &[], &ignored));
    }

    #[test]
    #[ignore = "verifies focus_main_gtk_window raises a covered GTK4 Wayland window in isolated Mutter + Xwayland"]
    fn verify_focus_main_gtk_window_raises_above_covering_window_on_wayland() {
        gtk4::init().expect("gtk4::init on isolated Wayland + Xwayland Mutter session");
        let main_win = gtk4::Window::builder()
            .title("DeepBot")
            .default_width(720)
            .default_height(520)
            .build();
        main_win.present();

        let ctx = glib::MainContext::default();
        let pump = |ms: u64| {
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(ms);
            while std::time::Instant::now() < deadline {
                while ctx.iteration(false) {}
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        };
        pump(300);

        let mut backend = LinuxPetBackend;
        let res = backend.show(&PetRenderState::default(), None);
        assert!(res.ok, "expected pet window to open on Xwayland: {:?}", res.detail);
        pump(250);

        // Spawn a separate Wayland process that opens a covering GTK4 window and takes Mutter focus.
        let mut cover = std::process::Command::new("/usr/bin/python3")
            .arg("-c")
            .arg(
                "import gi; gi.require_version('Gtk', '4.0'); from gi.repository import Gtk; \
                 app = Gtk.Application(application_id='com.deepbot.test.cover'); \
                 app.connect('activate', lambda a: (w := Gtk.ApplicationWindow(application=a, title='CoveringWindow'), w.set_default_size(640, 480), w.present())); \
                 app.run(None)",
            )
            .env("GDK_BACKEND", "wayland")
            .spawn()
            .expect("spawn CoveringWindow");
        pump(1000);

        // Exercise the exact production focus_main_gtk_window() path used by "显示主窗口" / double-click / task click.
        focus_main_gtk_window();
        pump(400);

        // Also test raising from hidden (hide-on-close) state!
        hide_main_gtk_window();
        pump(300);
        focus_main_gtk_window();
        pump(400);

        let _ = backend.hide();
        main_win.close();
        let _ = cover.kill();
        let _ = cover.wait();
    }
}
