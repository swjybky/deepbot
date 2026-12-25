//! Pure geometry, edge-snapping, multi-monitor recovery, and click-through input region math
//! for the floating desktop pet window. Kept free of GTK/X11 types so every edge case is
//! directly unit-tested by `cargo test --lib`.

use super::PetPosition;

pub const PET_WINDOW_WIDTH: i32 = 108;
pub const PET_WINDOW_HEIGHT: i32 = 112;
pub const PET_ANCHOR_X: f64 = 50.0;
pub const PET_ANCHOR_Y: f64 = 62.0;
pub const PET_BODY_RADIUS: f64 = 38.0;
pub const PET_SNAP_THRESHOLD: f64 = 48.0;
pub const PET_DRAG_THRESHOLD: f64 = 5.0;
pub const PET_LONG_PRESS_MS: u64 = 280;
pub const PET_DEFAULT_REL_Y: f64 = 0.80;

pub const BUBBLE_CARD_WIDTH: i32 = 286;
pub const BUBBLE_EXPANDED_MAX_HEIGHT: i32 = 440;
pub const BUBBLE_HOVER_LEAVE_DEBOUNCE_MS: u64 = 90;
pub const BUBBLE_SHADOW_PAD: i32 = 8;
pub const BUBBLE_ARROW_SIZE: i32 = 8;
pub const BUBBLE_GAP: i32 = 10;
pub const BUBBLE_TOP_FLIP_THRESHOLD: f64 = 128.0;
pub const BUBBLE_EDGE_MARGIN: i32 = 12;
pub const BUBBLE_STACK_GAP: i32 = 8;
pub const BUBBLE_OVERFLOW_PILL_HEIGHT: i32 = 26;
pub const BUBBLE_OVERFLOW_PILL_GAP: i32 = 6;
pub const BUBBLE_STACK_MAX_CANVAS_HEIGHT: i32 = 540;
pub const BUBBLE_ENTER_ANIM_MS: f64 = 150.0;
pub const BUBBLE_EXIT_ANIM_MS: f64 = 180.0;
pub const BUBBLE_EXPAND_ANIM_MS: f64 = 280.0;
pub const BUBBLE_COLLAPSE_ANIM_MS: f64 = 220.0;
pub const BUBBLE_REFLOW_ANIM_MS: f64 = 220.0;

pub const RADIAL_RADIUS: f64 = 76.0;
pub const RADIAL_BUTTON_RADIUS: f64 = 18.5;
pub const RADIAL_HIT_RADIUS: f64 = 20.0;
pub const RADIAL_MIRROR_THRESHOLD: f64 = 110.0;
pub const RADIAL_ARC_HALF_SPAN_DEG: f64 = 76.0;
pub const RADIAL_EDGE_MARGIN: f64 = RADIAL_BUTTON_RADIUS + 4.5;
pub const RADIAL_ANIM_DURATION_MS: f64 = 160.0;
pub const RADIAL_AUTO_CLOSE_MS: u64 = 4_000;
pub const VOICE_CANCEL_DISTANCE: f64 = 64.0;
pub const PICKER_WIDTH: i32 = 196;
pub const PICKER_HEADER_HEIGHT: i32 = 28;
pub const PICKER_ROW_HEIGHT: i32 = 34;
pub const PICKER_FOOTER_PAD: i32 = 6;
pub const PICKER_MAX_VISIBLE_ROWS: usize = 6;
pub const PICKER_GAP: i32 = 12;
pub const WORK_LIST_WIDTH: i32 = 286;
pub const WORK_LIST_HEADER_HEIGHT: i32 = 36;
pub const WORK_LIST_ROW_HEIGHT: i32 = 48;
pub const WORK_LIST_FOOTER_PAD: i32 = 6;
pub const WORK_LIST_MAX_VISIBLE_ROWS: usize = 5;
pub const WORK_LIST_CLEAR_BTN_W: i32 = 68;
pub const WORK_LIST_CLEAR_BTN_H: i32 = 22;
pub const WORK_LIST_DISMISS_BTN_SIZE: i32 = 22;
pub const MENU_SHADOW_PAD: i32 = 12;
const TOOLTIP_EXTRA_WIDTH: i32 = 196;

pub const CONTEXT_MENU_WIDTH: i32 = 168;
pub const CONTEXT_SUBMENU_WIDTH: i32 = 136;
pub const CONTEXT_MENU_PAD_X: i32 = 6;
pub const CONTEXT_MENU_PAD_Y: i32 = 8;
pub const CONTEXT_MENU_ROW_HEIGHT: i32 = 34;
pub const CONTEXT_MENU_DIVIDER_HEIGHT: i32 = 9;
pub const CONTEXT_SUBMENU_GAP: i32 = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RadialSide {
    Right,
    Left,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RadialSlot {
    Voice,
    QuickInput,
    BotSwitch,
    WorkRunning,
    WorkUnseen,
}

impl RadialSlot {
    pub const COUNT: usize = 5;
    pub const ALL: [RadialSlot; Self::COUNT] = [
        RadialSlot::Voice,
        RadialSlot::QuickInput,
        RadialSlot::BotSwitch,
        RadialSlot::WorkRunning,
        RadialSlot::WorkUnseen,
    ];

    pub const fn angle_deg(self) -> f64 {
        match self {
            RadialSlot::Voice => -76.0,
            RadialSlot::QuickInput => -38.0,
            RadialSlot::BotSwitch => 0.0,
            RadialSlot::WorkRunning => 38.0,
            RadialSlot::WorkUnseen => 76.0,
        }
    }

    pub const fn work_status_kind(self) -> Option<PetWorkStatusKind> {
        match self {
            RadialSlot::WorkRunning => Some(PetWorkStatusKind::Running),
            RadialSlot::WorkUnseen => Some(PetWorkStatusKind::Unseen),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RadialMenuPhase {
    Closed,
    Opening,
    Open,
    Closing,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RadialSlotLayout {
    pub slot: RadialSlot,
    pub cx: f64,
    pub cy: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MenuPanel {
    None,
    BotPicker,
    WorkList(PetWorkStatusKind),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorkListRowLayout {
    pub index: usize,
    pub row_rect: Rect,
    pub dismiss_rect: Option<Rect>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WorkListLayout {
    pub kind: PetWorkStatusKind,
    pub placement: ContextMenuPlacement,
    pub arrow_pos: f64,
    pub card_rect: Rect,
    pub clear_all_rect: Option<Rect>,
    pub rows: Vec<WorkListRowLayout>,
    pub scroll: usize,
    pub total_items: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RadialMenuLayout {
    pub win_x: i32,
    pub win_y: i32,
    pub win_w: i32,
    pub win_h: i32,
    pub side: RadialSide,
    pub anchor_x: f64,
    pub anchor_y: f64,
    pub slots: [RadialSlotLayout; RadialSlot::COUNT],
    pub picker_rect: Option<Rect>,
    pub picker_rows: Vec<(usize, Rect)>,
    pub picker_scroll: usize,
    pub total_bots: usize,
    pub work_list: Option<WorkListLayout>,
}

impl RadialMenuLayout {
    /// Radial slots stay hidden while the bubble-anchored task list is open so the card
    /// anchors directly above the pet without colliding with the top radial buttons.
    pub fn show_radial_slots(&self) -> bool {
        self.work_list.is_none()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RadialMenuHit {
    Slot(RadialSlot),
    BotRow(usize),
    PickerChrome,
    WorkRow(usize),
    WorkDismiss(usize),
    WorkClearAll,
    WorkListChrome,
    None,
}

#[derive(Debug, Clone)]
pub struct RadialMenuState {
    pub phase: RadialMenuPhase,
    pub progress: f64,
    pub side: RadialSide,
    pub panel: MenuPanel,
    pub picker_scroll: usize,
    pub work_list_scroll: usize,
    pub hovered_slot: Option<RadialSlot>,
    pub hovered_bot_index: Option<usize>,
    pub hovered_work_index: Option<usize>,
    pub hovered_work_dismiss: Option<usize>,
    pub hovered_clear_all: bool,
}

impl Default for RadialMenuState {
    fn default() -> Self {
        Self {
            phase: RadialMenuPhase::Closed,
            progress: 0.0,
            side: RadialSide::Right,
            panel: MenuPanel::None,
            picker_scroll: 0,
            work_list_scroll: 0,
            hovered_slot: None,
            hovered_bot_index: None,
            hovered_work_index: None,
            hovered_work_dismiss: None,
            hovered_clear_all: false,
        }
    }
}

impl RadialMenuState {
    pub fn is_open_or_opening(&self) -> bool {
        matches!(self.phase, RadialMenuPhase::Opening | RadialMenuPhase::Open)
    }

    pub fn is_visible(&self) -> bool {
        self.phase != RadialMenuPhase::Closed
    }

    pub fn is_picker_open(&self) -> bool {
        self.panel == MenuPanel::BotPicker
    }

    pub fn work_list_kind(&self) -> Option<PetWorkStatusKind> {
        match self.panel {
            MenuPanel::WorkList(kind) => Some(kind),
            _ => None,
        }
    }

    pub fn has_panel_open(&self) -> bool {
        self.panel != MenuPanel::None
    }

    pub fn needs_anim_timer(&self) -> bool {
        matches!(self.phase, RadialMenuPhase::Opening | RadialMenuPhase::Closing)
    }

    pub fn eased_progress(&self) -> f64 {
        let t = self.progress.clamp(0.0, 1.0);
        1.0 - (1.0 - t).powi(3)
    }

    fn clear_panel_hover(&mut self) {
        self.hovered_bot_index = None;
        self.hovered_work_index = None;
        self.hovered_work_dismiss = None;
        self.hovered_clear_all = false;
    }

    pub fn open(&mut self, side: RadialSide) {
        self.side = side;
        self.phase = RadialMenuPhase::Opening;
    }

    /// Opens the radial menu directly with the given task list panel expanded (e.g. from clicking a task reminder bubble).
    pub fn open_with_work_list(&mut self, side: RadialSide, kind: PetWorkStatusKind) {
        self.side = side;
        self.phase = RadialMenuPhase::Open;
        self.progress = 1.0;
        self.panel = MenuPanel::WorkList(kind);
        self.work_list_scroll = 0;
        self.clear_panel_hover();
    }

    pub fn close_panel(&mut self) -> bool {
        if self.panel == MenuPanel::None {
            return false;
        }
        self.panel = MenuPanel::None;
        self.work_list_scroll = 0;
        self.clear_panel_hover();
        true
    }

    pub fn close(&mut self) {
        if matches!(self.panel, MenuPanel::WorkList(_)) {
            // Task list hides the radial buttons; closing immediately avoids flashing them during shrink.
            self.close_immediately();
            return;
        }
        self.panel = MenuPanel::None;
        self.hovered_slot = None;
        self.clear_panel_hover();
        if self.phase != RadialMenuPhase::Closed {
            self.phase = RadialMenuPhase::Closing;
        }
    }

    pub fn close_immediately(&mut self) {
        self.phase = RadialMenuPhase::Closed;
        self.progress = 0.0;
        self.panel = MenuPanel::None;
        self.picker_scroll = 0;
        self.work_list_scroll = 0;
        self.hovered_slot = None;
        self.clear_panel_hover();
    }

    pub fn toggle(&mut self, side: RadialSide) -> bool {
        if self.is_open_or_opening() {
            self.close();
            false
        } else {
            self.open(side);
            true
        }
    }

    pub fn toggle_picker(&mut self) -> bool {
        if !self.is_open_or_opening() {
            return false;
        }
        self.clear_panel_hover();
        if self.panel == MenuPanel::BotPicker {
            self.panel = MenuPanel::None;
            false
        } else {
            self.panel = MenuPanel::BotPicker;
            true
        }
    }

    pub fn toggle_work_list(&mut self, kind: PetWorkStatusKind) -> Option<PetWorkStatusKind> {
        if !self.is_open_or_opening() {
            return None;
        }
        self.clear_panel_hover();
        self.work_list_scroll = 0;
        if self.panel == MenuPanel::WorkList(kind) {
            self.panel = MenuPanel::None;
            None
        } else {
            self.panel = MenuPanel::WorkList(kind);
            Some(kind)
        }
    }

    pub fn scroll_picker(&mut self, delta: i32, total_bots: usize) -> bool {
        if self.panel != MenuPanel::BotPicker {
            return false;
        }
        let max_scroll = total_bots.saturating_sub(PICKER_MAX_VISIBLE_ROWS);
        let next = if delta > 0 {
            self.picker_scroll.saturating_add(delta as usize).min(max_scroll)
        } else {
            self.picker_scroll.saturating_sub((-delta) as usize)
        };
        if next != self.picker_scroll {
            self.picker_scroll = next;
            true
        } else {
            false
        }
    }

    pub fn scroll_work_list(&mut self, delta: i32, total_items: usize) -> bool {
        if !matches!(self.panel, MenuPanel::WorkList(_)) {
            return false;
        }
        let max_scroll = total_items.saturating_sub(WORK_LIST_MAX_VISIBLE_ROWS);
        let next = if delta > 0 {
            self.work_list_scroll.saturating_add(delta as usize).min(max_scroll)
        } else {
            self.work_list_scroll.saturating_sub((-delta) as usize)
        };
        if next != self.work_list_scroll {
            self.work_list_scroll = next;
            true
        } else {
            false
        }
    }

    pub fn clamp_scroll(&mut self, total_bots: usize, total_work_items: usize) {
        let max_picker = total_bots.saturating_sub(PICKER_MAX_VISIBLE_ROWS);
        if self.picker_scroll > max_picker {
            self.picker_scroll = max_picker;
        }
        let max_work = total_work_items.saturating_sub(WORK_LIST_MAX_VISIBLE_ROWS);
        if self.work_list_scroll > max_work {
            self.work_list_scroll = max_work;
        }
    }

    /// Advances the 160ms open/close animation and returns whether more frames are required.
    pub fn advance(&mut self, dt_ms: f64) -> bool {
        let step = (dt_ms.clamp(0.0, 100.0)) / RADIAL_ANIM_DURATION_MS;
        match self.phase {
            RadialMenuPhase::Opening => {
                self.progress = (self.progress + step).min(1.0);
                if self.progress >= 1.0 {
                    self.phase = RadialMenuPhase::Open;
                    false
                } else {
                    true
                }
            }
            RadialMenuPhase::Closing => {
                self.progress = (self.progress - step).max(0.0);
                if self.progress <= 0.0 {
                    self.phase = RadialMenuPhase::Closed;
                    self.panel = MenuPanel::None;
                    self.picker_scroll = 0;
                    self.work_list_scroll = 0;
                    false
                } else {
                    true
                }
            }
            RadialMenuPhase::Open | RadialMenuPhase::Closed => false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BubbleDirection {
    Above,
    Below,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BubbleCardSize {
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BubbleCardLayout {
    pub index: usize,
    pub card_rect: Rect,
    pub close_rect: Rect,
    pub has_arrow: bool,
    pub arrow_x: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BubbleStackLayout {
    pub win_x: i32,
    pub win_y: i32,
    pub win_w: i32,
    pub win_h: i32,
    pub direction: BubbleDirection,
    pub cards: Vec<BubbleCardLayout>,
    pub overflow_pill_rect: Option<Rect>,
    pub clipped_hidden_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BubbleStackHit {
    Close(usize),
    Card(usize),
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl Rect {
    pub const fn new(x: i32, y: i32, width: i32, height: i32) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }

    pub const fn right(self) -> i32 {
        self.x + self.width
    }

    pub const fn bottom(self) -> i32 {
        self.y + self.height
    }

    pub fn contains_point(self, px: f64, py: f64) -> bool {
        px >= self.x as f64
            && px < self.right() as f64
            && py >= self.y as f64
            && py < self.bottom() as f64
    }

    pub fn intersect(self, other: Rect) -> Option<Rect> {
        let x1 = self.x.max(other.x);
        let y1 = self.y.max(other.y);
        let x2 = self.right().min(other.right());
        let y2 = self.bottom().min(other.bottom());
        if x2 > x1 && y2 > y1 {
            Some(Rect::new(x1, y1, x2 - x1, y2 - y1))
        } else {
            None
        }
    }

    /// Squared Euclidean distance from `(px, py)` to the nearest point inside this rectangle.
    pub fn distance_sq_to_point(self, px: f64, py: f64) -> f64 {
        let cx = px.clamp(self.x as f64, self.right() as f64);
        let cy = py.clamp(self.y as f64, self.bottom() as f64);
        let dx = px - cx;
        let dy = py - cy;
        dx * dx + dy * dy
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MonitorInfo {
    pub key: String,
    pub geometry: Rect,
    pub work_area: Rect,
    pub scale_factor: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PetEdge {
    Left,
    Right,
    Free,
}

impl PetEdge {
    pub const fn as_str(self) -> &'static str {
        match self {
            PetEdge::Left => "left",
            PetEdge::Right => "right",
            PetEdge::Free => "free",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "left" => PetEdge::Left,
            "right" => PetEdge::Right,
            _ => PetEdge::Free,
        }
    }
}

/// Work-overview entry kinds exposed in the radial menu, mirroring sidebar top-left
/// "进行中" (`Running`) and "已完成" (`Unseen`) circles.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PetWorkStatusKind {
    Running,
    Unseen,
}

impl PetWorkStatusKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            PetWorkStatusKind::Running => "running",
            PetWorkStatusKind::Unseen => "unseen",
        }
    }
}

/// Explicit state machine separating short click, drag-to-move, and long-press direct voice hold
/// on the pet body without scattered boolean flags.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PetPressMode {
    Idle,
    PendingHold,
    Dragging,
    VoiceHold { cancelling: bool },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PetPressAction {
    None,
    StartDrag,
    MoveDrag,
    EndDrag,
    StartVoiceHold,
    VoiceCancelZone(bool),
    EndVoiceHold { cancelled: bool },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PetPressState {
    pub mode: PetPressMode,
    suppress_click: bool,
}

impl Default for PetPressState {
    fn default() -> Self {
        Self {
            mode: PetPressMode::Idle,
            suppress_click: false,
        }
    }
}

impl PetPressState {
    pub fn on_press_begin(&mut self) {
        self.mode = PetPressMode::PendingHold;
        self.suppress_click = false;
    }

    pub fn on_long_press_timeout(&mut self) -> PetPressAction {
        if self.mode == PetPressMode::PendingHold {
            self.mode = PetPressMode::VoiceHold { cancelling: false };
            self.suppress_click = true;
            PetPressAction::StartVoiceHold
        } else {
            PetPressAction::None
        }
    }

    pub fn on_pointer_move(&mut self, dx_logical: f64, dy_logical: f64) -> PetPressAction {
        match self.mode {
            PetPressMode::PendingHold => {
                if is_drag_exceeded(dx_logical, dy_logical) {
                    self.mode = PetPressMode::Dragging;
                    self.suppress_click = true;
                    PetPressAction::StartDrag
                } else {
                    PetPressAction::None
                }
            }
            PetPressMode::Dragging => PetPressAction::MoveDrag,
            PetPressMode::VoiceHold { cancelling } => {
                let next = is_voice_hold_cancelled(dx_logical, dy_logical);
                if next != cancelling {
                    self.mode = PetPressMode::VoiceHold { cancelling: next };
                    PetPressAction::VoiceCancelZone(next)
                } else {
                    PetPressAction::None
                }
            }
            PetPressMode::Idle => PetPressAction::None,
        }
    }

    pub fn on_press_end(&mut self, dx_logical: f64, dy_logical: f64) -> PetPressAction {
        let prev = self.mode;
        self.mode = PetPressMode::Idle;
        match prev {
            PetPressMode::PendingHold | PetPressMode::Idle => PetPressAction::None,
            PetPressMode::Dragging => {
                self.suppress_click = true;
                PetPressAction::EndDrag
            }
            PetPressMode::VoiceHold { cancelling } => {
                self.suppress_click = true;
                PetPressAction::EndVoiceHold {
                    cancelled: cancelling || is_voice_hold_cancelled(dx_logical, dy_logical),
                }
            }
        }
    }

    pub fn on_press_cancel(&mut self) -> PetPressAction {
        let prev = self.mode;
        self.mode = PetPressMode::Idle;
        match prev {
            PetPressMode::VoiceHold { .. } => {
                self.suppress_click = true;
                PetPressAction::EndVoiceHold { cancelled: true }
            }
            PetPressMode::Dragging => {
                self.suppress_click = true;
                PetPressAction::EndDrag
            }
            PetPressMode::PendingHold | PetPressMode::Idle => PetPressAction::None,
        }
    }

    pub fn is_voice_hold(&self) -> bool {
        matches!(self.mode, PetPressMode::VoiceHold { .. })
    }

    pub fn take_suppress_click(&mut self) -> bool {
        let flag = self.suppress_click;
        self.suppress_click = false;
        flag
    }
}

pub fn is_drag_exceeded(dx: f64, dy: f64) -> bool {
    dx.hypot(dy) >= PET_DRAG_THRESHOLD
}

/// Returns true when the pointer has moved at least `VOICE_CANCEL_DISTANCE` (64px) away from the
/// voice button press origin while holding to talk (design doc Section 6.4).
pub fn is_voice_hold_cancelled(dx: f64, dy: f64) -> bool {
    dx.is_finite() && dy.is_finite() && dx.hypot(dy) >= VOICE_CANCEL_DISTANCE
}

pub fn center_from_window_origin(win_x: f64, win_y: f64) -> (f64, f64) {
    (win_x + PET_ANCHOR_X, win_y + PET_ANCHOR_Y)
}

pub fn window_origin_from_center(cx: f64, cy: f64) -> (i32, i32) {
    (
        (cx - PET_ANCHOR_X).round() as i32,
        (cy - PET_ANCHOR_Y).round() as i32,
    )
}

/// Intersects a monitor's full geometry with the EWMH `_NET_WORKAREA` rectangle when valid.
/// Falls back to the monitor geometry if `_NET_WORKAREA` does not cover the monitor (common
/// on multi-monitor setups where `_NET_WORKAREA` only spans the primary display or union).
pub fn compute_work_area(monitor: Rect, net_workarea: Option<Rect>) -> Rect {
    let Some(wa) = net_workarea else {
        return monitor;
    };
    let Some(clipped) = monitor.intersect(wa) else {
        return monitor;
    };
    if clipped.width >= PET_WINDOW_WIDTH && clipped.height >= PET_WINDOW_HEIGHT {
        clipped
    } else {
        monitor
    }
}

fn center_bounds(work_area: Rect) -> (f64, f64, f64, f64) {
    let min_win_x = work_area.x as f64;
    let max_win_x = (work_area.right() - PET_WINDOW_WIDTH).max(work_area.x) as f64;
    let min_win_y = work_area.y as f64;
    let max_win_y = (work_area.bottom() - PET_WINDOW_HEIGHT).max(work_area.y) as f64;
    (
        min_win_x + PET_ANCHOR_X,
        max_win_x + PET_ANCHOR_X,
        min_win_y + PET_ANCHOR_Y,
        max_win_y + PET_ANCHOR_Y,
    )
}

fn pick_monitor_for_point<'a>(px: f64, py: f64, monitors: &'a [MonitorInfo]) -> &'a MonitorInfo {
    if let Some(hit) = monitors.iter().find(|m| m.geometry.contains_point(px, py)) {
        return hit;
    }
    monitors
        .iter()
        .min_by(|a, b| {
            let da = a.geometry.distance_sq_to_point(px, py);
            let db = b.geometry.distance_sq_to_point(px, py);
            da.total_cmp(&db)
        })
        .expect("monitors must be non-empty")
}

fn normalize_ratio(value: f64, min: f64, max: f64) -> f64 {
    let span = max - min;
    if span <= 1e-6 {
        0.0
    } else {
        ((value - min) / span).clamp(0.0, 1.0)
    }
}

fn build_position(monitor: &MonitorInfo, edge: PetEdge, cx: f64, cy: f64) -> (i32, i32, PetPosition) {
    let (min_cx, max_cx, min_cy, max_cy) = center_bounds(monitor.work_area);
    let clamped_cx = cx.clamp(min_cx, max_cx);
    let clamped_cy = cy.clamp(min_cy, max_cy);
    let (win_x, win_y) = window_origin_from_center(clamped_cx, clamped_cy);
    let rel_x = match edge {
        PetEdge::Left => 0.0,
        PetEdge::Right => 1.0,
        PetEdge::Free => normalize_ratio(clamped_cx, min_cx, max_cx),
    };
    let rel_y = normalize_ratio(clamped_cy, min_cy, max_cy);
    (
        win_x,
        win_y,
        PetPosition {
            monitor_key: monitor.key.clone(),
            edge: edge.as_str().to_owned(),
            rel_x,
            rel_y,
            abs_x: clamped_cx,
            abs_y: clamped_cy,
        },
    )
}

/// Default safe landing spot: primary monitor, snapped to the right edge near the bottom-right.
pub fn default_position(monitors: &[MonitorInfo]) -> (i32, i32, PetPosition) {
    let fallback = MonitorInfo {
        key: "primary".into(),
        geometry: Rect::new(0, 0, 1280, 800),
        work_area: Rect::new(0, 0, 1280, 800),
        scale_factor: 1,
    };
    let primary = monitors.first().unwrap_or(&fallback);
    let (_, max_cx, min_cy, max_cy) = center_bounds(primary.work_area);
    let cy = min_cy + (max_cy - min_cy) * PET_DEFAULT_REL_Y;
    build_position(primary, PetEdge::Right, max_cx, cy)
}

/// Applies the 48px edge-snap rule and clamps the pet window cleanly inside the monitor's work area.
pub fn snap_and_clamp(win_x: f64, win_y: f64, monitors: &[MonitorInfo]) -> (i32, i32, PetPosition) {
    if monitors.is_empty() {
        return default_position(monitors);
    }
    let (cx, cy) = center_from_window_origin(win_x, win_y);
    let monitor = pick_monitor_for_point(cx, cy, monitors);
    let (min_cx, max_cx, min_cy, max_cy) = center_bounds(monitor.work_area);

    let dist_left = (cx - PET_BODY_RADIUS) - monitor.work_area.x as f64;
    let dist_right = monitor.work_area.right() as f64 - (cx + PET_BODY_RADIUS);

    let (edge, final_cx) = if dist_left <= PET_SNAP_THRESHOLD && dist_left <= dist_right {
        (PetEdge::Left, min_cx)
    } else if dist_right <= PET_SNAP_THRESHOLD {
        (PetEdge::Right, max_cx)
    } else {
        (PetEdge::Free, cx.clamp(min_cx, max_cx))
    };

    let final_cy = cy.clamp(min_cy, max_cy);
    build_position(monitor, edge, final_cx, final_cy)
}

/// Restores a saved position across restarts or monitor hotplug events.
/// 1. Matches the original monitor by `monitor_key` when still connected.
/// 2. Falls back to the primary monitor (`monitors[0]`) when the saved external display was
///    unplugged, keeping `edge` and `rel_y` so the pet never disappears off-screen.
pub fn resolve_saved_position(saved: &PetPosition, monitors: &[MonitorInfo]) -> (i32, i32, PetPosition) {
    if monitors.is_empty() {
        return default_position(monitors);
    }
    let target = if !saved.monitor_key.is_empty() {
        monitors
            .iter()
            .find(|m| m.key == saved.monitor_key)
            .unwrap_or(&monitors[0])
    } else {
        monitors
            .iter()
            .find(|m| m.geometry.contains_point(saved.abs_x, saved.abs_y))
            .unwrap_or(&monitors[0])
    };

    let (min_cx, max_cx, min_cy, max_cy) = center_bounds(target.work_area);
    let edge = PetEdge::parse(&saved.edge);
    let rel_x = if saved.rel_x.is_finite() {
        saved.rel_x.clamp(0.0, 1.0)
    } else {
        1.0
    };
    let rel_y = if saved.rel_y.is_finite() {
        saved.rel_y.clamp(0.0, 1.0)
    } else {
        PET_DEFAULT_REL_Y
    };

    let cx = match edge {
        PetEdge::Left => min_cx,
        PetEdge::Right => max_cx,
        PetEdge::Free => min_cx + (max_cx - min_cx) * rel_x,
    };
    let cy = min_cy + (max_cy - min_cy) * rel_y;
    build_position(target, edge, cx, cy)
}

/// Generates horizontal scanline rectangles approximating the interactive pet circle for
/// `GdkSurface::set_input_region` (`XShape` click-through). Transparent corners outside the
/// returned rectangles pass pointer events straight through to underlying windows.
pub fn circular_input_rects(cx: f64, cy: f64, radius: f64, band_height: i32) -> Vec<Rect> {
    let step = band_height.max(1);
    let y_start = (cy - radius).floor() as i32;
    let y_end = (cy + radius).ceil() as i32;
    let mut rects = Vec::new();
    let mut y = y_start;
    while y < y_end {
        let h = step.min(y_end - y);
        let mid_y = y as f64 + h as f64 * 0.5;
        let dy = mid_y - cy;
        let sq = radius * radius - dy * dy;
        if sq > 0.0 {
            let half_w = sq.sqrt();
            let x1 = (cx - half_w).floor() as i32;
            let x2 = (cx + half_w).ceil() as i32;
            if x2 > x1 {
                rects.push(Rect::new(x1, y, x2 - x1, h));
            }
        }
        y += step;
    }
    rects
}

/// Computes the notification bubble card width bounded cleanly inside `work_area`.
/// Both compact and hover-expanded states share this exact width so hover only grows height.
pub fn bubble_card_width(work_area: Rect) -> i32 {
    let max_card_w = (work_area.width - 2 * BUBBLE_EDGE_MARGIN).max(160);
    BUBBLE_CARD_WIDTH.min(max_card_w)
}

/// Computes the maximum expanded card height so long bubbles never overflow the active monitor's work area.
pub fn bubble_expanded_max_card_height(work_area: Rect) -> i32 {
    (work_area.height - 140).clamp(160, BUBBLE_EXPANDED_MAX_HEIGHT)
}

/// Computes the close button rect for a bubble card of any height (compact, expanded, or mid-transition).
pub fn bubble_close_rect_for_card(card_rect: Rect) -> Rect {
    let close_y = if card_rect.height <= 54 {
        card_rect.y + ((card_rect.height - 24) / 2).max(4)
    } else {
        card_rect.y + 6
    };
    Rect::new(card_rect.right() - 30, close_y, 24, 24)
}

/// Smooth cubic ease-out curve (`1 - (1 - t)^3`) clamped to `0.0..=1.0`.
pub fn bubble_ease_out_cubic(t: f64) -> f64 {
    let u = 1.0 - t.clamp(0.0, 1.0);
    1.0 - u * u * u
}

/// Computes available net vertical card-stack height above and below the pet strictly inside
/// `work_area` without overlapping the pet body.
pub fn bubble_vertical_budgets(pet_cy: f64, work_area: Rect) -> (i32, i32) {
    let above_arrow_tip_y = (pet_cy - PET_BODY_RADIUS).round() as i32 - BUBBLE_GAP;
    let below_arrow_tip_y = (pet_cy + PET_BODY_RADIUS).round() as i32 + BUBBLE_GAP;
    let avail_above = (above_arrow_tip_y - BUBBLE_ARROW_SIZE - BUBBLE_SHADOW_PAD - work_area.y).max(0);
    let avail_below = (work_area.bottom() - (below_arrow_tip_y + BUBBLE_ARROW_SIZE + BUBBLE_SHADOW_PAD)).max(0);
    (avail_above, avail_below)
}

/// Computes multi-bubble stacked overlay layout relative to the pet center and monitor work area:
/// - Stacks cards upward from the pet (index 0 closest to pet with speech arrow, older above).
/// - Uses a stable transparent overlay canvas `(win_x, win_y, win_w, win_h)` for a given
///   `(pet_cx, pet_cy, direction, work_area)` so adding/removing/hover-expanding bubbles never
///   causes X11 window resize jitter or flicker.
/// - Adaptively flips below the pet whenever top space is insufficient for the stack and more
///   room exists below, and dynamically folds excess cards when vertical space is tight so no card
///   ever clips at screen edges or overlaps the pet body.
pub fn compute_bubble_stack_layout(
    pet_cx: f64,
    pet_cy: f64,
    card_sizes: &[BubbleCardSize],
    has_external_overflow: bool,
    work_area: Rect,
) -> BubbleStackLayout {
    let canvas_card_w = bubble_card_width(work_area);
    let win_w = canvas_card_w + 2 * BUBBLE_SHADOW_PAD;

    let min_canvas_card_x = work_area.x + BUBBLE_EDGE_MARGIN;
    let max_canvas_card_x = (work_area.right() - BUBBLE_EDGE_MARGIN - canvas_card_w).max(min_canvas_card_x);
    let ideal_canvas_card_x = (pet_cx - canvas_card_w as f64 * 0.5).round() as i32;
    let canvas_card_x_global = ideal_canvas_card_x.clamp(min_canvas_card_x, max_canvas_card_x);
    let win_x = canvas_card_x_global - BUBBLE_SHADOW_PAD;

    let above_arrow_tip_y = (pet_cy - PET_BODY_RADIUS).round() as i32 - BUBBLE_GAP;
    let below_arrow_tip_y = (pet_cy + PET_BODY_RADIUS).round() as i32 + BUBBLE_GAP;
    let (avail_above, avail_below) = bubble_vertical_budgets(pet_cy, work_area);

    let mut needed_h = 0i32;
    for (i, sz) in card_sizes.iter().enumerate() {
        if i > 0 {
            needed_h += BUBBLE_STACK_GAP;
        }
        needed_h += sz.height.max(44);
    }
    if has_external_overflow && !card_sizes.is_empty() {
        needed_h += BUBBLE_OVERFLOW_PILL_GAP + BUBBLE_OVERFLOW_PILL_HEIGHT;
    }

    let dist_top = pet_cy - work_area.y as f64;
    let direction = if dist_top < BUBBLE_TOP_FLIP_THRESHOLD {
        if avail_below >= avail_above {
            BubbleDirection::Below
        } else {
            BubbleDirection::Above
        }
    } else if avail_above >= needed_h {
        BubbleDirection::Above
    } else if avail_below > avail_above {
        BubbleDirection::Below
    } else {
        BubbleDirection::Above
    };

    let (win_y, win_h, avail_stack_h) = match direction {
        BubbleDirection::Above => {
            let bottom_y = (above_arrow_tip_y + BUBBLE_SHADOW_PAD).min(work_area.bottom());
            let top_y = (bottom_y - BUBBLE_STACK_MAX_CANVAS_HEIGHT).max(work_area.y);
            let h = (bottom_y - top_y).max(72);
            let usable = (above_arrow_tip_y - BUBBLE_ARROW_SIZE - BUBBLE_SHADOW_PAD - top_y).max(56);
            (top_y, h, usable)
        }
        BubbleDirection::Below => {
            let top_y = (below_arrow_tip_y - BUBBLE_SHADOW_PAD).max(work_area.y);
            let bottom_y = (top_y + BUBBLE_STACK_MAX_CANVAS_HEIGHT).min(work_area.bottom());
            let h = (bottom_y - top_y).max(72);
            let usable = (bottom_y - BUBBLE_SHADOW_PAD - (below_arrow_tip_y + BUBBLE_ARROW_SIZE)).max(56);
            (top_y, h, usable)
        }
    };

    let pill_space = BUBBLE_OVERFLOW_PILL_GAP + BUBBLE_OVERFLOW_PILL_HEIGHT;
    let mut placed_sizes: Vec<(usize, i32, i32)> = Vec::with_capacity(card_sizes.len());
    let mut used_h = 0i32;

    for (idx, sz) in card_sizes.iter().enumerate() {
        let cw = sz.width.clamp(160, canvas_card_w);
        let ch = sz.height.max(44);
        let is_last = idx + 1 == card_sizes.len();
        let need_pill_after_this = has_external_overflow || !is_last;
        let reserve = if need_pill_after_this { pill_space } else { 0 };
        let step_h = if idx == 0 { ch } else { BUBBLE_STACK_GAP + ch };

        if idx == 0 {
            let max_first_h = (avail_stack_h
                - if has_external_overflow || card_sizes.len() > 1 {
                    pill_space
                } else {
                    0
                })
            .max(44)
            .min(avail_stack_h);
            let final_h = ch.min(max_first_h);
            placed_sizes.push((idx, cw, final_h));
            used_h = final_h;
        } else if used_h + step_h + reserve <= avail_stack_h {
            placed_sizes.push((idx, cw, ch));
            used_h += step_h;
        } else if is_last && !has_external_overflow && used_h + step_h <= avail_stack_h {
            placed_sizes.push((idx, cw, ch));
            used_h += step_h;
        } else {
            break;
        }
    }

    let clipped_hidden_count = card_sizes.len().saturating_sub(placed_sizes.len());
    let show_overflow_pill = !placed_sizes.is_empty()
        && (has_external_overflow || clipped_hidden_count > 0)
        && used_h + pill_space <= avail_stack_h;

    let card_local_x_for = |cw: i32| -> i32 {
        let min_cx = work_area.x + BUBBLE_EDGE_MARGIN;
        let max_cx = (work_area.right() - BUBBLE_EDGE_MARGIN - cw).max(min_cx);
        let ideal_cx = (pet_cx - cw as f64 * 0.5).round() as i32;
        let global_x = ideal_cx.clamp(min_cx, max_cx);
        (global_x - win_x).clamp(
            BUBBLE_SHADOW_PAD,
            (win_w - BUBBLE_SHADOW_PAD - cw).max(BUBBLE_SHADOW_PAD),
        )
    };

    let mut cards = Vec::with_capacity(placed_sizes.len());
    let mut overflow_pill_rect = None;

    match direction {
        BubbleDirection::Above => {
            let mut cursor_bottom = (above_arrow_tip_y - BUBBLE_ARROW_SIZE) - win_y;
            for (pos, (orig_idx, cw, ch)) in placed_sizes.iter().enumerate() {
                let cx = card_local_x_for(*cw);
                let cy = (cursor_bottom - *ch).max(BUBBLE_SHADOW_PAD);
                let card_rect = Rect::new(cx, cy, *cw, *ch);
                let close_rect = bubble_close_rect_for_card(card_rect);
                let arrow_min = (card_rect.x + 22) as f64;
                let arrow_max = (card_rect.right() - 22).max(card_rect.x + 22) as f64;
                let arrow_x = (pet_cx - win_x as f64).clamp(arrow_min, arrow_max);
                cards.push(BubbleCardLayout {
                    index: *orig_idx,
                    card_rect,
                    close_rect,
                    has_arrow: pos == 0,
                    arrow_x,
                });
                cursor_bottom = cy - BUBBLE_STACK_GAP;
            }
            if show_overflow_pill {
                let pill_w = BUBBLE_CARD_WIDTH.min(canvas_card_w);
                let pill_x = card_local_x_for(pill_w);
                let top_card_y = cards.last().map(|c| c.card_rect.y).unwrap_or(BUBBLE_SHADOW_PAD);
                let pill_y = (top_card_y - BUBBLE_OVERFLOW_PILL_GAP - BUBBLE_OVERFLOW_PILL_HEIGHT)
                    .max(BUBBLE_SHADOW_PAD);
                overflow_pill_rect = Some(Rect::new(pill_x, pill_y, pill_w, BUBBLE_OVERFLOW_PILL_HEIGHT));
            }
        }
        BubbleDirection::Below => {
            let mut cursor_top = (below_arrow_tip_y + BUBBLE_ARROW_SIZE) - win_y;
            for (pos, (orig_idx, cw, ch)) in placed_sizes.iter().enumerate() {
                let cx = card_local_x_for(*cw);
                let card_rect = Rect::new(cx, cursor_top, *cw, *ch);
                let close_rect = bubble_close_rect_for_card(card_rect);
                let arrow_min = (card_rect.x + 22) as f64;
                let arrow_max = (card_rect.right() - 22).max(card_rect.x + 22) as f64;
                let arrow_x = (pet_cx - win_x as f64).clamp(arrow_min, arrow_max);
                cards.push(BubbleCardLayout {
                    index: *orig_idx,
                    card_rect,
                    close_rect,
                    has_arrow: pos == 0,
                    arrow_x,
                });
                cursor_top = card_rect.bottom() + BUBBLE_STACK_GAP;
            }
            if show_overflow_pill {
                let pill_w = BUBBLE_CARD_WIDTH.min(canvas_card_w);
                let pill_x = card_local_x_for(pill_w);
                let bottom_card_bottom = cards
                    .last()
                    .map(|c| c.card_rect.bottom())
                    .unwrap_or(BUBBLE_SHADOW_PAD);
                let pill_y = (bottom_card_bottom + BUBBLE_OVERFLOW_PILL_GAP)
                    .min((win_h - BUBBLE_SHADOW_PAD - BUBBLE_OVERFLOW_PILL_HEIGHT).max(BUBBLE_SHADOW_PAD));
                overflow_pill_rect = Some(Rect::new(pill_x, pill_y, pill_w, BUBBLE_OVERFLOW_PILL_HEIGHT));
            }
        }
    }

    BubbleStackLayout {
        win_x,
        win_y,
        win_w,
        win_h,
        direction,
        cards,
        overflow_pill_rect,
        clipped_hidden_count,
    }
}

/// Interactive `XShape` rectangles for the stacked bubble overlay window: covers only active
/// cards and the anchor card's speech arrow, keeping all remaining transparent canvas click-through.
pub fn bubble_stack_input_rects(layout: &BubbleStackLayout) -> Vec<Rect> {
    let mut rects = Vec::with_capacity(layout.cards.len() + 1);
    for card in &layout.cards {
        rects.push(card.card_rect);
        if card.has_arrow {
            let arrow_left = (card.arrow_x - BUBBLE_ARROW_SIZE as f64).floor() as i32;
            let arrow_w = BUBBLE_ARROW_SIZE * 2;
            let arrow_rect = match layout.direction {
                BubbleDirection::Above => {
                    Rect::new(arrow_left, card.card_rect.bottom(), arrow_w, BUBBLE_ARROW_SIZE)
                }
                BubbleDirection::Below => Rect::new(
                    arrow_left,
                    card.card_rect.y - BUBBLE_ARROW_SIZE,
                    arrow_w,
                    BUBBLE_ARROW_SIZE,
                ),
            };
            rects.push(arrow_rect);
        }
    }
    rects
}

/// Hit-tests a local pointer coordinate `(px, py)` against all stacked bubble cards & close buttons.
pub fn hit_test_bubble_stack(layout: &BubbleStackLayout, px: f64, py: f64) -> BubbleStackHit {
    for card in &layout.cards {
        if card.close_rect.contains_point(px, py) {
            return BubbleStackHit::Close(card.index);
        }
        if card.card_rect.contains_point(px, py) {
            return BubbleStackHit::Card(card.index);
        }
    }
    BubbleStackHit::None
}

/// Bounding rectangle spanning all active cards (including the thin 8px gaps between them) so the
/// X11 hover guard does not drop hover while the pointer moves smoothly between adjacent stacked bubbles.
pub fn bubble_stack_hover_bounds(layout: &BubbleStackLayout) -> Option<Rect> {
    let first = layout.cards.first()?.card_rect;
    let mut min_x = first.x;
    let mut min_y = first.y;
    let mut max_r = first.right();
    let mut max_b = first.bottom();
    for card in layout.cards.iter().skip(1) {
        min_x = min_x.min(card.card_rect.x);
        min_y = min_y.min(card.card_rect.y);
        max_r = max_r.max(card.card_rect.right());
        max_b = max_b.max(card.card_rect.bottom());
    }
    Some(Rect::new(min_x, min_y, max_r - min_x, max_b - min_y))
}

/// Chooses the radial menu side relative to the pet body (design doc Section 4.1):
/// mirrors to the left whenever the pet center is within 110px of the monitor work-area right edge.
pub fn choose_radial_side(pet_cx: f64, work_area: Rect) -> RadialSide {
    let dist_right = work_area.right() as f64 - pet_cx;
    if dist_right < RADIAL_MIRROR_THRESHOLD {
        RadialSide::Left
    } else {
        RadialSide::Right
    }
}

/// Computes adaptive fan angles (in degrees, relative to the chosen side's horizontal axis)
/// for all 5 radial slots so buttons stay evenly spaced, never overlap the pet or each other,
/// and rotate smoothly inside `work_area` near top/bottom edges and all four corners.
fn compute_radial_slot_angles_deg(
    pet_cx: f64,
    pet_cy: f64,
    work_area: Rect,
    side: RadialSide,
) -> [f64; RadialSlot::COUNT] {
    let min_gx = work_area.x as f64 + RADIAL_EDGE_MARGIN;
    let max_gx = (work_area.right() as f64 - RADIAL_EDGE_MARGIN).max(min_gx);
    let min_gy = work_area.y as f64 + RADIAL_EDGE_MARGIN;
    let max_gy = (work_area.bottom() as f64 - RADIAL_EDGE_MARGIN).max(min_gy);

    // Back-edge horizontal limit prevents wrapping past ±90° off the edge behind the pet.
    let back_cos_min = match side {
        RadialSide::Right => ((min_gx - pet_cx) / RADIAL_RADIUS).clamp(-1.0, 1.0),
        RadialSide::Left => ((pet_cx - max_gx) / RADIAL_RADIUS).clamp(-1.0, 1.0),
    };
    let back_limit_deg = back_cos_min.acos().to_degrees();

    // Vertical limits only bind when the radial circle actually intersects the top or bottom edge.
    let top_ratio = (min_gy - pet_cy) / RADIAL_RADIUS;
    let top_min_deg = if top_ratio > -1.0 {
        top_ratio.clamp(-1.0, 1.0).asin().to_degrees()
    } else {
        -180.0
    };
    let bottom_ratio = (max_gy - pet_cy) / RADIAL_RADIUS;
    let bottom_max_deg = if bottom_ratio < 1.0 {
        bottom_ratio.clamp(-1.0, 1.0).asin().to_degrees()
    } else {
        180.0
    };

    let valid_min = top_min_deg.max(-back_limit_deg);
    let valid_max = bottom_max_deg.min(back_limit_deg);
    if valid_min >= valid_max {
        return RadialSlot::ALL.map(RadialSlot::angle_deg);
    }

    let ideal_span = RADIAL_ARC_HALF_SPAN_DEG * 2.0;
    let (arc_start, arc_end) = if valid_max - valid_min >= ideal_span {
        let mut lo = -RADIAL_ARC_HALF_SPAN_DEG;
        let mut hi = RADIAL_ARC_HALF_SPAN_DEG;
        if lo < valid_min {
            let shift = valid_min - lo;
            lo += shift;
            hi += shift;
        } else if hi > valid_max {
            let shift = hi - valid_max;
            lo -= shift;
            hi -= shift;
        }
        (lo, hi)
    } else {
        (valid_min, valid_max)
    };

    let step = (arc_end - arc_start) / (RadialSlot::COUNT - 1) as f64;
    let mut angles = [0.0_f64; RadialSlot::COUNT];
    for (idx, angle) in angles.iter_mut().enumerate() {
        *angle = arc_start + step * idx as f64;
    }
    angles
}

/// Computes the companion transparent overlay window geometry, 5 radial button positions,
/// and optional Bot picker or Task List card/rows inside the active monitor work area.
#[allow(clippy::too_many_arguments)]
pub fn compute_radial_menu_layout(
    pet_cx: f64,
    pet_cy: f64,
    work_area: Rect,
    side: RadialSide,
    panel: MenuPanel,
    bot_count: usize,
    picker_scroll: usize,
    work_item_count: usize,
    work_scroll: usize,
) -> RadialMenuLayout {
    let sign = match side {
        RadialSide::Right => 1.0,
        RadialSide::Left => -1.0,
    };

    let min_gx = work_area.x as f64 + RADIAL_EDGE_MARGIN;
    let max_gx = (work_area.right() as f64 - RADIAL_EDGE_MARGIN).max(min_gx);
    let min_gy = work_area.y as f64 + RADIAL_EDGE_MARGIN;
    let max_gy = (work_area.bottom() as f64 - RADIAL_EDGE_MARGIN).max(min_gy);

    let angles = compute_radial_slot_angles_deg(pet_cx, pet_cy, work_area, side);
    let mut global_slots = [(RadialSlot::Voice, 0.0_f64, 0.0_f64); RadialSlot::COUNT];
    for (idx, slot) in RadialSlot::ALL.iter().enumerate() {
        let rad = angles[idx].to_radians();
        let gx = (pet_cx + sign * RADIAL_RADIUS * rad.cos()).clamp(min_gx, max_gx);
        let gy = (pet_cy + RADIAL_RADIUS * rad.sin()).clamp(min_gy, max_gy);
        global_slots[idx] = (*slot, gx, gy);
    }

    let max_picker_scroll = bot_count.saturating_sub(PICKER_MAX_VISIBLE_ROWS);
    let clamped_picker_scroll = picker_scroll.min(max_picker_scroll);

    let slot_gy = |target: RadialSlot| {
        global_slots
            .iter()
            .find(|(slot, _, _)| *slot == target)
            .map(|(_, _, gy)| *gy)
            .unwrap_or(pet_cy)
    };

    let place_picker_card = |card_w: i32, card_h: i32, anchor_gy: f64| -> Rect {
        let clamped_w = card_w.min((work_area.width - 16).max(160));
        let min_x = work_area.x + 8;
        let max_x = (work_area.right() - 8 - clamped_w).max(min_x);
        let min_y = work_area.y + 8;
        let max_y = (work_area.bottom() - 8 - card_h).max(min_y);
        let ideal_y = (anchor_gy - card_h as f64 * 0.5).round() as i32;
        let py = ideal_y.clamp(min_y, max_y);

        // 1. Preferred: outside the radial ring on `side` when it fits without clamping onto slots or pet.
        let side_x = match side {
            RadialSide::Right => {
                (pet_cx + RADIAL_RADIUS + RADIAL_BUTTON_RADIUS + PICKER_GAP as f64).round() as i32
            }
            RadialSide::Left => {
                (pet_cx - RADIAL_RADIUS - RADIAL_BUTTON_RADIUS - PICKER_GAP as f64).round() as i32
                    - clamped_w
            }
        };
        if side_x >= min_x && side_x + clamped_w <= work_area.right() - 8 {
            return Rect::new(side_x, py, clamped_w, card_h);
        }

        // 2. Fallback: opposite side of the pet body with BUBBLE_GAP clearance.
        let opp_x = match side {
            RadialSide::Right => (pet_cx - PET_BODY_RADIUS).round() as i32 - BUBBLE_GAP - clamped_w,
            RadialSide::Left => (pet_cx + PET_BODY_RADIUS).round() as i32 + BUBBLE_GAP,
        };
        if opp_x >= min_x && opp_x + clamped_w <= work_area.right() - 8 {
            return Rect::new(opp_x, py, clamped_w, card_h);
        }

        // 3. Ultra-narrow screen fallback: place above or below the pet body with BUBBLE_GAP clearance.
        let pet_top = (pet_cy - PET_BODY_RADIUS).round() as i32 - BUBBLE_GAP;
        let pet_bottom = (pet_cy + PET_BODY_RADIUS).round() as i32 + BUBBLE_GAP;
        let avail_above = (pet_top - min_y).max(0);
        let avail_below = (work_area.bottom() - 8 - pet_bottom).max(0);
        let centered_x = ((pet_cx - clamped_w as f64 * 0.5).round() as i32).clamp(min_x, max_x);
        let fallback_y = if avail_above >= avail_below {
            (pet_top - card_h).max(min_y)
        } else {
            pet_bottom.min(max_y)
        };
        Rect::new(centered_x, fallback_y, clamped_w, card_h)
    };

    if let MenuPanel::WorkList(kind) = panel {
        let ideal_rows = work_item_count.clamp(1, WORK_LIST_MAX_VISIBLE_ROWS);
        let min_h = WORK_LIST_HEADER_HEIGHT + WORK_LIST_ROW_HEIGHT + WORK_LIST_FOOTER_PAD;
        let full_h = WORK_LIST_HEADER_HEIGHT + (ideal_rows as i32) * WORK_LIST_ROW_HEIGHT + WORK_LIST_FOOTER_PAD;
        let max_card_w = (work_area.width - 2 * BUBBLE_EDGE_MARGIN).max(160);
        let mut card_w = WORK_LIST_WIDTH.min(max_card_w);

        let above_arrow_tip_y = (pet_cy - PET_BODY_RADIUS).round() as i32 - BUBBLE_GAP;
        let below_arrow_tip_y = (pet_cy + PET_BODY_RADIUS).round() as i32 + BUBBLE_GAP;
        let left_arrow_tip_x = (pet_cx - PET_BODY_RADIUS).round() as i32 - BUBBLE_GAP;
        let right_arrow_tip_x = (pet_cx + PET_BODY_RADIUS).round() as i32 + BUBBLE_GAP;

        let avail_above = (above_arrow_tip_y - BUBBLE_ARROW_SIZE - BUBBLE_SHADOW_PAD - work_area.y).max(0);
        let avail_below = (work_area.bottom() - (below_arrow_tip_y + BUBBLE_ARROW_SIZE + BUBBLE_SHADOW_PAD)).max(0);
        let avail_left = (left_arrow_tip_x - BUBBLE_ARROW_SIZE - BUBBLE_SHADOW_PAD - work_area.x).max(0);
        let avail_right = (work_area.right() - (right_arrow_tip_x + BUBBLE_ARROW_SIZE + BUBBLE_SHADOW_PAD)).max(0);
        let side_avail_h = (work_area.height - 2 * BUBBLE_EDGE_MARGIN).max(0);

        let rows_fitting = |budget_h: i32| -> usize {
            let body = (budget_h - WORK_LIST_HEADER_HEIGHT - WORK_LIST_FOOTER_PAD).max(WORK_LIST_ROW_HEIGHT);
            ((body / WORK_LIST_ROW_HEIGHT).max(1) as usize).min(ideal_rows)
        };

        // Bubble-style placement: Above pet first, flipping Below, then Left/Right, never covering the pet body.
        let (placement, visible_row_cap) = if avail_above >= full_h {
            (ContextMenuPlacement::Above, ideal_rows)
        } else if avail_below >= full_h {
            (ContextMenuPlacement::Below, ideal_rows)
        } else if (avail_left >= card_w || avail_right >= card_w) && side_avail_h >= min_h {
            let side_placement = if avail_left >= card_w && (avail_left > avail_right || (avail_left == avail_right && side == RadialSide::Left)) {
                ContextMenuPlacement::Left
            } else if avail_right >= card_w {
                ContextMenuPlacement::Right
            } else {
                ContextMenuPlacement::Left
            };
            (side_placement, rows_fitting(side_avail_h))
        } else {
            let best_v = avail_above.max(avail_below);
            let best_h = avail_left.max(avail_right);
            if best_v >= min_h || best_v >= best_h {
                let p = if avail_above >= avail_below {
                    ContextMenuPlacement::Above
                } else {
                    ContextMenuPlacement::Below
                };
                (p, rows_fitting(best_v))
            } else {
                let p = if avail_left >= avail_right {
                    ContextMenuPlacement::Left
                } else {
                    ContextMenuPlacement::Right
                };
                card_w = card_w.min(best_h.max(120));
                (p, rows_fitting(side_avail_h.max(min_h)))
            }
        };

        let card_h = (WORK_LIST_HEADER_HEIGHT + (visible_row_cap as i32) * WORK_LIST_ROW_HEIGHT + WORK_LIST_FOOTER_PAD)
            .min(match placement {
                ContextMenuPlacement::Above => avail_above.max(1),
                ContextMenuPlacement::Below => avail_below.max(1),
                ContextMenuPlacement::Left | ContextMenuPlacement::Right => side_avail_h.max(1),
            });

        let (gx, gy, global_arrow) = match placement {
            ContextMenuPlacement::Above => {
                let min_x = work_area.x + BUBBLE_EDGE_MARGIN;
                let max_x = (work_area.right() - BUBBLE_EDGE_MARGIN - card_w).max(min_x);
                let x = ((pet_cx - card_w as f64 * 0.5).round() as i32).clamp(min_x, max_x);
                let y = (above_arrow_tip_y - BUBBLE_ARROW_SIZE - card_h).max(work_area.y + BUBBLE_SHADOW_PAD);
                let arrow = pet_cx.clamp((x + 22) as f64, (x + card_w - 22).max(x + 22) as f64);
                (x, y, arrow)
            }
            ContextMenuPlacement::Below => {
                let min_x = work_area.x + BUBBLE_EDGE_MARGIN;
                let max_x = (work_area.right() - BUBBLE_EDGE_MARGIN - card_w).max(min_x);
                let x = ((pet_cx - card_w as f64 * 0.5).round() as i32).clamp(min_x, max_x);
                let max_y = (work_area.bottom() - BUBBLE_SHADOW_PAD - card_h).max(work_area.y + BUBBLE_SHADOW_PAD);
                let y = (below_arrow_tip_y + BUBBLE_ARROW_SIZE).min(max_y);
                let arrow = pet_cx.clamp((x + 22) as f64, (x + card_w - 22).max(x + 22) as f64);
                (x, y, arrow)
            }
            ContextMenuPlacement::Left => {
                let x = (left_arrow_tip_x - BUBBLE_ARROW_SIZE - card_w).max(work_area.x + BUBBLE_SHADOW_PAD);
                let min_y = work_area.y + BUBBLE_EDGE_MARGIN;
                let max_y = (work_area.bottom() - BUBBLE_EDGE_MARGIN - card_h).max(min_y);
                let y = ((pet_cy - card_h as f64 * 0.5).round() as i32).clamp(min_y, max_y);
                let arrow = pet_cy.clamp((y + 22) as f64, (y + card_h - 22).max(y + 22) as f64);
                (x, y, arrow)
            }
            ContextMenuPlacement::Right => {
                let max_x = (work_area.right() - BUBBLE_SHADOW_PAD - card_w).max(work_area.x + BUBBLE_SHADOW_PAD);
                let x = (right_arrow_tip_x + BUBBLE_ARROW_SIZE).min(max_x);
                let min_y = work_area.y + BUBBLE_EDGE_MARGIN;
                let max_y = (work_area.bottom() - BUBBLE_EDGE_MARGIN - card_h).max(min_y);
                let y = ((pet_cy - card_h as f64 * 0.5).round() as i32).clamp(min_y, max_y);
                let arrow = pet_cy.clamp((y + 22) as f64, (y + card_h - 22).max(y + 22) as f64);
                (x, y, arrow)
            }
        };

        let left_bound = gx - if placement == ContextMenuPlacement::Right { BUBBLE_ARROW_SIZE } else { 0 };
        let right_bound = gx + card_w + if placement == ContextMenuPlacement::Left { BUBBLE_ARROW_SIZE } else { 0 };
        let top_bound = gy - if placement == ContextMenuPlacement::Below { BUBBLE_ARROW_SIZE } else { 0 };
        let bottom_bound = gy + card_h + if placement == ContextMenuPlacement::Above { BUBBLE_ARROW_SIZE } else { 0 };

        let win_x = (left_bound - BUBBLE_SHADOW_PAD).max(work_area.x);
        let win_y = (top_bound - BUBBLE_SHADOW_PAD).max(work_area.y);
        let win_right = (right_bound + BUBBLE_SHADOW_PAD).min(work_area.right());
        let win_bottom = (bottom_bound + BUBBLE_SHADOW_PAD).min(work_area.bottom());
        let win_w = (win_right - win_x).max(card_w + BUBBLE_SHADOW_PAD * 2);
        let win_h = (win_bottom - win_y).max(card_h + BUBBLE_SHADOW_PAD * 2);

        let card_rect = Rect::new(gx - win_x, gy - win_y, card_w, card_h);
        let arrow_pos = match placement {
            ContextMenuPlacement::Above | ContextMenuPlacement::Below => global_arrow - win_x as f64,
            ContextMenuPlacement::Left | ContextMenuPlacement::Right => global_arrow - win_y as f64,
        };
        let clear_all_rect = if kind == PetWorkStatusKind::Unseen && work_item_count > 0 {
            Some(Rect::new(
                card_rect.right() - WORK_LIST_CLEAR_BTN_W - 10,
                card_rect.y + (WORK_LIST_HEADER_HEIGHT - WORK_LIST_CLEAR_BTN_H) / 2,
                WORK_LIST_CLEAR_BTN_W,
                WORK_LIST_CLEAR_BTN_H,
            ))
        } else {
            None
        };
        let effective_scroll = work_scroll.min(work_item_count.saturating_sub(visible_row_cap));
        let visible_count = work_item_count.saturating_sub(effective_scroll).min(visible_row_cap);
        let mut rows = Vec::with_capacity(visible_count);
        for row in 0..visible_count {
            let index = effective_scroll + row;
            let ry = card_rect.y + WORK_LIST_HEADER_HEIGHT + (row as i32) * WORK_LIST_ROW_HEIGHT;
            let row_rect = Rect::new(card_rect.x + 6, ry, card_rect.width - 12, WORK_LIST_ROW_HEIGHT);
            let dismiss_rect = if kind == PetWorkStatusKind::Unseen {
                Some(Rect::new(
                    row_rect.right() - WORK_LIST_DISMISS_BTN_SIZE - 6,
                    row_rect.y + (row_rect.height - WORK_LIST_DISMISS_BTN_SIZE) / 2,
                    WORK_LIST_DISMISS_BTN_SIZE,
                    WORK_LIST_DISMISS_BTN_SIZE,
                ))
            } else {
                None
            };
            rows.push(WorkListRowLayout {
                index,
                row_rect,
                dismiss_rect,
            });
        }
        let slots = global_slots.map(|(slot, sx, sy)| RadialSlotLayout {
            slot,
            cx: sx - win_x as f64,
            cy: sy - win_y as f64,
        });

        return RadialMenuLayout {
            win_x,
            win_y,
            win_w,
            win_h,
            side,
            anchor_x: pet_cx - win_x as f64,
            anchor_y: pet_cy - win_y as f64,
            slots,
            picker_rect: None,
            picker_rows: Vec::new(),
            picker_scroll: clamped_picker_scroll,
            total_bots: bot_count,
            work_list: Some(WorkListLayout {
                kind,
                placement,
                arrow_pos,
                card_rect,
                clear_all_rect,
                rows,
                scroll: effective_scroll,
                total_items: work_item_count,
            }),
        };
    }

    let global_picker = if panel == MenuPanel::BotPicker {
        let visible_rows = bot_count.clamp(1, PICKER_MAX_VISIBLE_ROWS) as i32;
        let picker_h = PICKER_HEADER_HEIGHT + visible_rows * PICKER_ROW_HEIGHT + PICKER_FOOTER_PAD;
        Some(place_picker_card(PICKER_WIDTH, picker_h, slot_gy(RadialSlot::BotSwitch)))
    } else {
        None
    };

    let btn_pad = RADIAL_HIT_RADIUS + MENU_SHADOW_PAD as f64;
    let mut min_x = (pet_cx - 24.0).floor() as i32;
    let mut max_x = (pet_cx + 24.0).ceil() as i32;
    let mut min_y = (pet_cy - 24.0).floor() as i32;
    let mut max_y = (pet_cy + 24.0).ceil() as i32;

    for (_, gx, gy) in global_slots {
        min_x = min_x.min((gx - btn_pad).floor() as i32);
        max_x = max_x.max((gx + btn_pad).ceil() as i32);
        min_y = min_y.min((gy - btn_pad).floor() as i32);
        max_y = max_y.max((gy + btn_pad).ceil() as i32);
    }

    if let Some(p) = global_picker {
        min_x = min_x.min(p.x - MENU_SHADOW_PAD);
        max_x = max_x.max(p.right() + MENU_SHADOW_PAD);
        min_y = min_y.min(p.y - MENU_SHADOW_PAD);
        max_y = max_y.max(p.bottom() + MENU_SHADOW_PAD);
    } else {
        // Extra transparent room for hover tooltip pills (excluded from XShape so always click-through).
        // When the preferred side is near a screen edge, reserve room on the opposite side of the pet
        // so tooltips never clamp back across the pet body.
        match side {
            RadialSide::Right => {
                if max_x + TOOLTIP_EXTRA_WIDTH <= work_area.right() {
                    max_x += TOOLTIP_EXTRA_WIDTH;
                } else {
                    let opp_left = (pet_cx - PET_BODY_RADIUS).floor() as i32 - BUBBLE_GAP - TOOLTIP_EXTRA_WIDTH;
                    min_x = min_x.min(opp_left);
                    max_x = max_x.max(work_area.right());
                }
            }
            RadialSide::Left => {
                if min_x - TOOLTIP_EXTRA_WIDTH >= work_area.x {
                    min_x -= TOOLTIP_EXTRA_WIDTH;
                } else {
                    let opp_right = (pet_cx + PET_BODY_RADIUS).ceil() as i32 + BUBBLE_GAP + TOOLTIP_EXTRA_WIDTH;
                    max_x = max_x.max(opp_right);
                    min_x = min_x.min(work_area.x);
                }
            }
        }
    }

    min_x = min_x.max(work_area.x);
    max_x = max_x.min(work_area.right());
    min_y = min_y.max(work_area.y);
    max_y = max_y.min(work_area.bottom());

    let win_x = min_x;
    let win_y = min_y;
    let win_w = (max_x - min_x).max(80);
    let win_h = (max_y - min_y).max(80);

    let slots = global_slots.map(|(slot, gx, gy)| RadialSlotLayout {
        slot,
        cx: gx - win_x as f64,
        cy: gy - win_y as f64,
    });

    let picker_rect = global_picker.map(|p| Rect::new(p.x - win_x, p.y - win_y, p.width, p.height));
    let mut picker_rows = Vec::new();
    if let Some(pr) = picker_rect {
        let visible_count = bot_count
            .saturating_sub(clamped_picker_scroll)
            .min(PICKER_MAX_VISIBLE_ROWS);
        for row in 0..visible_count {
            let bot_index = clamped_picker_scroll + row;
            let ry = pr.y + PICKER_HEADER_HEIGHT + (row as i32) * PICKER_ROW_HEIGHT;
            picker_rows.push((bot_index, Rect::new(pr.x + 6, ry, pr.width - 12, PICKER_ROW_HEIGHT)));
        }
    }

    RadialMenuLayout {
        win_x,
        win_y,
        win_w,
        win_h,
        side,
        anchor_x: pet_cx - win_x as f64,
        anchor_y: pet_cy - win_y as f64,
        slots,
        picker_rect,
        picker_rows,
        picker_scroll: clamped_picker_scroll,
        total_bots: bot_count,
        work_list: None,
    }
}

/// Interpolated local center for a radial slot at animation progress `eased ∈ [0, 1]`.
pub fn radial_slot_position(layout: &RadialMenuLayout, slot: RadialSlot, eased: f64) -> (f64, f64) {
    let t = eased.clamp(0.0, 1.0);
    let target = layout
        .slots
        .iter()
        .find(|s| s.slot == slot)
        .expect("all 5 slots exist");
    (
        layout.anchor_x + (target.cx - layout.anchor_x) * t,
        layout.anchor_y + (target.cy - layout.anchor_y) * t,
    )
}

/// Computes a local rectangle for a radial hover/voice tooltip pill that stays inside
/// the overlay window and avoids covering the pet body when the radial fan is near a screen edge.
pub fn compute_radial_tooltip_rect(
    layout: &RadialMenuLayout,
    slot_x: f64,
    slot_y: f64,
    pill_w: f64,
    pill_h: f64,
) -> Rect {
    let win_w = layout.win_w as f64;
    let win_h = layout.win_h as f64;
    let gap = RADIAL_BUTTON_RADIUS + 10.0;
    let py = (slot_y - pill_h * 0.5).clamp(4.0, (win_h - pill_h - 4.0).max(4.0));

    let side_x = match layout.side {
        RadialSide::Right => slot_x + gap,
        RadialSide::Left => slot_x - gap - pill_w,
    };
    let fits_side = match layout.side {
        RadialSide::Right => side_x + pill_w <= win_w - 4.0,
        RadialSide::Left => side_x >= 4.0,
    };
    if fits_side {
        return Rect::new(
            side_x.round() as i32,
            py.round() as i32,
            pill_w.ceil() as i32,
            pill_h.ceil() as i32,
        );
    }

    let opp_x = match layout.side {
        RadialSide::Right => layout.anchor_x - PET_BODY_RADIUS - BUBBLE_GAP as f64 - pill_w,
        RadialSide::Left => layout.anchor_x + PET_BODY_RADIUS + BUBBLE_GAP as f64,
    };
    if opp_x >= 4.0 && opp_x + pill_w <= win_w - 4.0 {
        return Rect::new(
            opp_x.round() as i32,
            py.round() as i32,
            pill_w.ceil() as i32,
            pill_h.ceil() as i32,
        );
    }

    let px = (layout.anchor_x - pill_w * 0.5).clamp(4.0, (win_w - pill_w - 4.0).max(4.0));
    let above_y = layout.anchor_y - PET_BODY_RADIUS - BUBBLE_GAP as f64 - pill_h;
    let below_y = layout.anchor_y + PET_BODY_RADIUS + BUBBLE_GAP as f64;
    let fallback_y = if above_y >= 4.0 {
        above_y
    } else if below_y + pill_h <= win_h - 4.0 {
        below_y
    } else {
        py
    };
    Rect::new(
        px.round() as i32,
        fallback_y.round() as i32,
        pill_w.ceil() as i32,
        pill_h.ceil() as i32,
    )
}

/// Interactive `XShape` rectangles for the radial menu overlay window:
/// covers only the active interactive controls (either the bubble-anchored task list + arrow,
/// or the 5 circular radial buttons + optional Bot picker card).
pub fn radial_menu_input_rects(layout: &RadialMenuLayout, eased: f64) -> Vec<Rect> {
    if eased <= 0.05 {
        return Vec::new();
    }
    if let Some(wl) = &layout.work_list {
        if eased < 0.4 {
            return Vec::new();
        }
        let mut rects = vec![wl.card_rect];
        let arrow_rect = match wl.placement {
            ContextMenuPlacement::Above => Rect::new(
                (wl.arrow_pos - BUBBLE_ARROW_SIZE as f64).floor() as i32,
                wl.card_rect.bottom(),
                BUBBLE_ARROW_SIZE * 2,
                BUBBLE_ARROW_SIZE,
            ),
            ContextMenuPlacement::Below => Rect::new(
                (wl.arrow_pos - BUBBLE_ARROW_SIZE as f64).floor() as i32,
                wl.card_rect.y - BUBBLE_ARROW_SIZE,
                BUBBLE_ARROW_SIZE * 2,
                BUBBLE_ARROW_SIZE,
            ),
            ContextMenuPlacement::Left => Rect::new(
                wl.card_rect.right(),
                (wl.arrow_pos - BUBBLE_ARROW_SIZE as f64).floor() as i32,
                BUBBLE_ARROW_SIZE,
                BUBBLE_ARROW_SIZE * 2,
            ),
            ContextMenuPlacement::Right => Rect::new(
                wl.card_rect.x - BUBBLE_ARROW_SIZE,
                (wl.arrow_pos - BUBBLE_ARROW_SIZE as f64).floor() as i32,
                BUBBLE_ARROW_SIZE,
                BUBBLE_ARROW_SIZE * 2,
            ),
        };
        rects.push(arrow_rect);
        return rects;
    }

    let hit_r = RADIAL_HIT_RADIUS * (0.6 + 0.4 * eased.clamp(0.0, 1.0));
    let mut rects = Vec::new();
    for slot in RadialSlot::ALL {
        let (sx, sy) = radial_slot_position(layout, slot, eased);
        rects.extend(circular_input_rects(sx, sy, hit_r, 4));
    }
    if eased >= 0.4
        && let Some(pr) = layout.picker_rect
    {
        rects.push(pr);
    }
    rects
}

/// Hit-tests a local pointer coordinate `(px, py)` against the Bot picker, Task list, and 5 radial buttons.
pub fn hit_test_radial_menu(layout: &RadialMenuLayout, eased: f64, px: f64, py: f64) -> RadialMenuHit {
    if eased <= 0.25 {
        return RadialMenuHit::None;
    }
    if let Some(wl) = &layout.work_list {
        if eased >= 0.4 && wl.card_rect.contains_point(px, py) {
            if wl.clear_all_rect.is_some_and(|r| r.contains_point(px, py)) {
                return RadialMenuHit::WorkClearAll;
            }
            for row in &wl.rows {
                if row.dismiss_rect.is_some_and(|r| r.contains_point(px, py)) {
                    return RadialMenuHit::WorkDismiss(row.index);
                }
                if row.row_rect.contains_point(px, py) {
                    return RadialMenuHit::WorkRow(row.index);
                }
            }
            return RadialMenuHit::WorkListChrome;
        }
        return RadialMenuHit::None;
    }
    if eased >= 0.4
        && let Some(pr) = layout.picker_rect
        && pr.contains_point(px, py)
    {
        for (bot_idx, row_rect) in &layout.picker_rows {
            if row_rect.contains_point(px, py) {
                return RadialMenuHit::BotRow(*bot_idx);
            }
        }
        return RadialMenuHit::PickerChrome;
    }
    let hit_r_sq = RADIAL_HIT_RADIUS * RADIAL_HIT_RADIUS;
    for slot in RadialSlot::ALL {
        let (sx, sy) = radial_slot_position(layout, slot, eased);
        let dx = px - sx;
        let dy = py - sy;
        if dx * dx + dy * dy <= hit_r_sq {
            return RadialMenuHit::Slot(slot);
        }
    }
    RadialMenuHit::None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContextMenuAction {
    ShowMain,
    ResetPosition,
    Pause30m,
    Pause1h,
    PauseManual,
    OpenSettings,
    Quit,
}

impl ContextMenuAction {
    pub const PAUSE_OPTIONS: [ContextMenuAction; 3] = [
        ContextMenuAction::Pause30m,
        ContextMenuAction::Pause1h,
        ContextMenuAction::PauseManual,
    ];

    pub const fn label(self) -> &'static str {
        match self {
            ContextMenuAction::ShowMain => "显示主窗口",
            ContextMenuAction::ResetPosition => "重置位置",
            ContextMenuAction::Pause30m => "30 分钟",
            ContextMenuAction::Pause1h => "1 小时",
            ContextMenuAction::PauseManual => "直到手动恢复",
            ContextMenuAction::OpenSettings => "打开设置",
            ContextMenuAction::Quit => "退出 DeepBot",
        }
    }

    pub const fn is_danger(self) -> bool {
        matches!(self, ContextMenuAction::Quit)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContextMenuEntry {
    Action(ContextMenuAction),
    PauseSubmenu,
}

impl ContextMenuEntry {
    pub const MAIN_TOP_SECTION: [ContextMenuEntry; 4] = [
        ContextMenuEntry::Action(ContextMenuAction::ShowMain),
        ContextMenuEntry::Action(ContextMenuAction::ResetPosition),
        ContextMenuEntry::PauseSubmenu,
        ContextMenuEntry::Action(ContextMenuAction::OpenSettings),
    ];

    pub const fn label(self) -> &'static str {
        match self {
            ContextMenuEntry::Action(action) => action.label(),
            ContextMenuEntry::PauseSubmenu => "暂时隐藏",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContextMenuPlacement {
    Above,
    Below,
    Left,
    Right,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContextMenuRowLayout {
    pub entry: ContextMenuEntry,
    pub rect: Rect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContextSubmenuRowLayout {
    pub action: ContextMenuAction,
    pub rect: Rect,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ContextMenuLayout {
    pub win_x: i32,
    pub win_y: i32,
    pub win_w: i32,
    pub win_h: i32,
    pub placement: ContextMenuPlacement,
    pub arrow_pos: f64,
    pub main_card_rect: Rect,
    pub divider_y: i32,
    pub main_rows: Vec<ContextMenuRowLayout>,
    pub submenu_side: RadialSide,
    pub submenu_card_rect: Rect,
    pub submenu_bridge_rect: Rect,
    pub submenu_rows: Vec<ContextSubmenuRowLayout>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContextMenuHit {
    MainRow(ContextMenuEntry),
    SubmenuRow(ContextMenuAction),
    MainChrome,
    SubmenuChrome,
    SubmenuBridge,
    None,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ContextMenuState {
    pub open: bool,
    pub submenu_open: bool,
    pub hovered_main: Option<ContextMenuEntry>,
    pub hovered_submenu: Option<ContextMenuAction>,
}

impl ContextMenuState {
    pub fn open_fresh(&mut self) {
        self.open = true;
        self.submenu_open = false;
        self.hovered_main = None;
        self.hovered_submenu = None;
    }

    pub fn close(&mut self) -> bool {
        let was_open = self.open;
        self.open = false;
        self.submenu_open = false;
        self.hovered_main = None;
        self.hovered_submenu = None;
        was_open
    }

    /// Applies pointer hover updates and returns `(visual_changed, submenu_changed)`.
    pub fn apply_hover(&mut self, hit: ContextMenuHit) -> (bool, bool) {
        let prev = self.clone();
        match hit {
            ContextMenuHit::MainRow(ContextMenuEntry::PauseSubmenu) => {
                self.hovered_main = Some(ContextMenuEntry::PauseSubmenu);
                self.hovered_submenu = None;
                self.submenu_open = true;
            }
            ContextMenuHit::MainRow(entry) => {
                self.hovered_main = Some(entry);
                self.hovered_submenu = None;
                self.submenu_open = false;
            }
            ContextMenuHit::SubmenuRow(action) if self.submenu_open => {
                self.hovered_main = Some(ContextMenuEntry::PauseSubmenu);
                self.hovered_submenu = Some(action);
            }
            ContextMenuHit::SubmenuChrome | ContextMenuHit::SubmenuBridge if self.submenu_open => {
                self.hovered_main = Some(ContextMenuEntry::PauseSubmenu);
                self.hovered_submenu = None;
            }
            ContextMenuHit::MainChrome => {
                self.hovered_main = if self.submenu_open {
                    Some(ContextMenuEntry::PauseSubmenu)
                } else {
                    None
                };
                self.hovered_submenu = None;
            }
            _ => {
                self.hovered_main = if self.submenu_open {
                    Some(ContextMenuEntry::PauseSubmenu)
                } else {
                    None
                };
                self.hovered_submenu = None;
            }
        }
        (self != &prev, self.submenu_open != prev.submenu_open)
    }

    pub fn clear_hover_on_leave(&mut self) -> bool {
        let prev = self.clone();
        self.hovered_submenu = None;
        if !self.submenu_open {
            self.hovered_main = None;
        } else {
            self.hovered_main = Some(ContextMenuEntry::PauseSubmenu);
        }
        self != &prev
    }
}

/// Computes bubble-style right-click context menu geometry strictly clear of the pet body:
/// - Defaults to `Above` centered over `pet_cx` with a downward speech tail pointing at the pet.
/// - Flips `Below` when the pet is near the top of `work_area` and bottom room fits.
/// - Falls back to `Left`/`Right` on ultra-short viewports where neither vertical side fits.
/// - Reserves transparent canvas room for the side submenu so opening/closing `"暂时隐藏"` never
///   resizes or repositions the X11 window.
pub fn compute_context_menu_layout(pet_cx: f64, pet_cy: f64, work_area: Rect) -> ContextMenuLayout {
    let main_w = CONTEXT_MENU_WIDTH;
    let main_h = CONTEXT_MENU_PAD_Y * 2
        + (ContextMenuEntry::MAIN_TOP_SECTION.len() as i32 + 1) * CONTEXT_MENU_ROW_HEIGHT
        + CONTEXT_MENU_DIVIDER_HEIGHT;
    let sub_w = CONTEXT_SUBMENU_WIDTH;
    let sub_h = CONTEXT_MENU_PAD_Y * 2
        + (ContextMenuAction::PAUSE_OPTIONS.len() as i32) * CONTEXT_MENU_ROW_HEIGHT;

    let above_arrow_tip_y = (pet_cy - PET_BODY_RADIUS).round() as i32 - BUBBLE_GAP;
    let below_arrow_tip_y = (pet_cy + PET_BODY_RADIUS).round() as i32 + BUBBLE_GAP;
    let left_arrow_tip_x = (pet_cx - PET_BODY_RADIUS).round() as i32 - BUBBLE_GAP;
    let right_arrow_tip_x = (pet_cx + PET_BODY_RADIUS).round() as i32 + BUBBLE_GAP;

    let avail_above = (above_arrow_tip_y - BUBBLE_ARROW_SIZE - BUBBLE_SHADOW_PAD - work_area.y).max(0);
    let avail_below = (work_area.bottom() - (below_arrow_tip_y + BUBBLE_ARROW_SIZE + BUBBLE_SHADOW_PAD)).max(0);
    let avail_left = (left_arrow_tip_x - BUBBLE_ARROW_SIZE - BUBBLE_SHADOW_PAD - work_area.x).max(0);
    let avail_right = (work_area.right() - (right_arrow_tip_x + BUBBLE_ARROW_SIZE + BUBBLE_SHADOW_PAD)).max(0);

    let placement = if avail_above >= main_h {
        ContextMenuPlacement::Above
    } else if avail_below >= main_h {
        ContextMenuPlacement::Below
    } else if avail_left >= main_w || avail_right >= main_w {
        if avail_left >= avail_right {
            ContextMenuPlacement::Left
        } else {
            ContextMenuPlacement::Right
        }
    } else if avail_above >= avail_below {
        ContextMenuPlacement::Above
    } else {
        ContextMenuPlacement::Below
    };

    let (main_gx, main_gy, global_arrow) = match placement {
        ContextMenuPlacement::Above => {
            let min_x = work_area.x + BUBBLE_EDGE_MARGIN;
            let max_x = (work_area.right() - BUBBLE_EDGE_MARGIN - main_w).max(min_x);
            let gx = ((pet_cx - main_w as f64 * 0.5).round() as i32).clamp(min_x, max_x);
            let gy = (above_arrow_tip_y - BUBBLE_ARROW_SIZE - main_h)
                .max(work_area.y + BUBBLE_SHADOW_PAD);
            let arrow = pet_cx.clamp((gx + 22) as f64, (gx + main_w - 22).max(gx + 22) as f64);
            (gx, gy, arrow)
        }
        ContextMenuPlacement::Below => {
            let min_x = work_area.x + BUBBLE_EDGE_MARGIN;
            let max_x = (work_area.right() - BUBBLE_EDGE_MARGIN - main_w).max(min_x);
            let gx = ((pet_cx - main_w as f64 * 0.5).round() as i32).clamp(min_x, max_x);
            let max_y = (work_area.bottom() - BUBBLE_SHADOW_PAD - main_h).max(work_area.y + BUBBLE_SHADOW_PAD);
            let gy = (below_arrow_tip_y + BUBBLE_ARROW_SIZE).min(max_y);
            let arrow = pet_cx.clamp((gx + 22) as f64, (gx + main_w - 22).max(gx + 22) as f64);
            (gx, gy, arrow)
        }
        ContextMenuPlacement::Left => {
            let gx = (left_arrow_tip_x - BUBBLE_ARROW_SIZE - main_w)
                .max(work_area.x + BUBBLE_SHADOW_PAD);
            let min_y = work_area.y + BUBBLE_EDGE_MARGIN;
            let max_y = (work_area.bottom() - BUBBLE_EDGE_MARGIN - main_h).max(min_y);
            let gy = ((pet_cy - main_h as f64 * 0.5).round() as i32).clamp(min_y, max_y);
            let arrow = pet_cy.clamp((gy + 22) as f64, (gy + main_h - 22).max(gy + 22) as f64);
            (gx, gy, arrow)
        }
        ContextMenuPlacement::Right => {
            let max_x = (work_area.right() - BUBBLE_SHADOW_PAD - main_w).max(work_area.x + BUBBLE_SHADOW_PAD);
            let gx = (right_arrow_tip_x + BUBBLE_ARROW_SIZE).min(max_x);
            let min_y = work_area.y + BUBBLE_EDGE_MARGIN;
            let max_y = (work_area.bottom() - BUBBLE_EDGE_MARGIN - main_h).max(min_y);
            let gy = ((pet_cy - main_h as f64 * 0.5).round() as i32).clamp(min_y, max_y);
            let arrow = pet_cy.clamp((gy + 22) as f64, (gy + main_h - 22).max(gy + 22) as f64);
            (gx, gy, arrow)
        }
    };

    let room_left = main_gx - CONTEXT_SUBMENU_GAP - sub_w - (work_area.x + BUBBLE_SHADOW_PAD);
    let room_right = (work_area.right() - BUBBLE_SHADOW_PAD) - (main_gx + main_w + CONTEXT_SUBMENU_GAP + sub_w);
    let submenu_side = match placement {
        // Side-placed menus always keep the submenu on the outer side away from the pet body.
        ContextMenuPlacement::Left => RadialSide::Left,
        ContextMenuPlacement::Right => RadialSide::Right,
        ContextMenuPlacement::Above | ContextMenuPlacement::Below => {
            let prefer_left = pet_cx > work_area.x as f64 + work_area.width as f64 * 0.5;
            if prefer_left {
                if room_left >= 0 || room_left >= room_right {
                    RadialSide::Left
                } else {
                    RadialSide::Right
                }
            } else if room_right >= 0 || room_right >= room_left {
                RadialSide::Right
            } else {
                RadialSide::Left
            }
        }
    };

    let sub_gx = match submenu_side {
        RadialSide::Left => (main_gx - CONTEXT_SUBMENU_GAP - sub_w).max(work_area.x + BUBBLE_SHADOW_PAD),
        RadialSide::Right => (main_gx + main_w + CONTEXT_SUBMENU_GAP)
            .min((work_area.right() - BUBBLE_SHADOW_PAD - sub_w).max(work_area.x + BUBBLE_SHADOW_PAD)),
    };
    let pause_row_gy = main_gy + CONTEXT_MENU_PAD_Y + 2 * CONTEXT_MENU_ROW_HEIGHT;
    let sub_gy = (pause_row_gy - CONTEXT_MENU_PAD_Y).clamp(
        main_gy,
        (main_gy + main_h - sub_h).max(main_gy),
    );

    let main_left = main_gx
        - if placement == ContextMenuPlacement::Right {
            BUBBLE_ARROW_SIZE
        } else {
            0
        };
    let main_right = main_gx
        + main_w
        + if placement == ContextMenuPlacement::Left {
            BUBBLE_ARROW_SIZE
        } else {
            0
        };
    let main_top = main_gy
        - if placement == ContextMenuPlacement::Below {
            BUBBLE_ARROW_SIZE
        } else {
            0
        };
    let main_bottom = main_gy
        + main_h
        + if placement == ContextMenuPlacement::Above {
            BUBBLE_ARROW_SIZE
        } else {
            0
        };

    let win_x = (main_left.min(sub_gx) - BUBBLE_SHADOW_PAD).max(work_area.x);
    let win_y = (main_top.min(sub_gy) - BUBBLE_SHADOW_PAD).max(work_area.y);
    let win_right = (main_right.max(sub_gx + sub_w) + BUBBLE_SHADOW_PAD).min(work_area.right());
    let win_bottom = (main_bottom.max(sub_gy + sub_h) + BUBBLE_SHADOW_PAD).min(work_area.bottom());
    let win_w = (win_right - win_x).max(main_w + BUBBLE_SHADOW_PAD * 2);
    let win_h = (win_bottom - win_y).max(main_h + BUBBLE_SHADOW_PAD * 2);

    let main_card_rect = Rect::new(main_gx - win_x, main_gy - win_y, main_w, main_h);
    let submenu_card_rect = Rect::new(sub_gx - win_x, sub_gy - win_y, sub_w, sub_h);
    let arrow_pos = match placement {
        ContextMenuPlacement::Above | ContextMenuPlacement::Below => global_arrow - win_x as f64,
        ContextMenuPlacement::Left | ContextMenuPlacement::Right => global_arrow - win_y as f64,
    };

    let mut main_rows = Vec::with_capacity(ContextMenuEntry::MAIN_TOP_SECTION.len() + 1);
    let mut cursor_y = main_card_rect.y + CONTEXT_MENU_PAD_Y;
    for entry in ContextMenuEntry::MAIN_TOP_SECTION {
        main_rows.push(ContextMenuRowLayout {
            entry,
            rect: Rect::new(
                main_card_rect.x + CONTEXT_MENU_PAD_X,
                cursor_y,
                main_card_rect.width - CONTEXT_MENU_PAD_X * 2,
                CONTEXT_MENU_ROW_HEIGHT,
            ),
        });
        cursor_y += CONTEXT_MENU_ROW_HEIGHT;
    }
    let divider_y = cursor_y + CONTEXT_MENU_DIVIDER_HEIGHT / 2;
    cursor_y += CONTEXT_MENU_DIVIDER_HEIGHT;
    main_rows.push(ContextMenuRowLayout {
        entry: ContextMenuEntry::Action(ContextMenuAction::Quit),
        rect: Rect::new(
            main_card_rect.x + CONTEXT_MENU_PAD_X,
            cursor_y,
            main_card_rect.width - CONTEXT_MENU_PAD_X * 2,
            CONTEXT_MENU_ROW_HEIGHT,
        ),
    });

    let mut submenu_rows = Vec::with_capacity(ContextMenuAction::PAUSE_OPTIONS.len());
    let mut sub_y = submenu_card_rect.y + CONTEXT_MENU_PAD_Y;
    for action in ContextMenuAction::PAUSE_OPTIONS {
        submenu_rows.push(ContextSubmenuRowLayout {
            action,
            rect: Rect::new(
                submenu_card_rect.x + CONTEXT_MENU_PAD_X,
                sub_y,
                submenu_card_rect.width - CONTEXT_MENU_PAD_X * 2,
                CONTEXT_MENU_ROW_HEIGHT,
            ),
        });
        sub_y += CONTEXT_MENU_ROW_HEIGHT;
    }

    let bridge_x = match submenu_side {
        RadialSide::Left => submenu_card_rect.right(),
        RadialSide::Right => main_card_rect.right(),
    };
    let bridge_w = match submenu_side {
        RadialSide::Left => (main_card_rect.x - submenu_card_rect.right()).max(0),
        RadialSide::Right => (submenu_card_rect.x - main_card_rect.right()).max(0),
    };
    let pause_rect = main_rows[2].rect;
    let bridge_top = pause_rect.y.min(submenu_card_rect.y);
    let bridge_bottom = pause_rect.bottom().max(submenu_card_rect.bottom());
    let submenu_bridge_rect = Rect::new(bridge_x, bridge_top, bridge_w, (bridge_bottom - bridge_top).max(0));

    ContextMenuLayout {
        win_x,
        win_y,
        win_w,
        win_h,
        placement,
        arrow_pos,
        main_card_rect,
        divider_y,
        main_rows,
        submenu_side,
        submenu_card_rect,
        submenu_bridge_rect,
        submenu_rows,
    }
}

pub fn hit_test_context_menu(
    layout: &ContextMenuLayout,
    submenu_open: bool,
    px: f64,
    py: f64,
) -> ContextMenuHit {
    if submenu_open {
        for row in &layout.submenu_rows {
            if row.rect.contains_point(px, py) {
                return ContextMenuHit::SubmenuRow(row.action);
            }
        }
        if layout.submenu_card_rect.contains_point(px, py) {
            return ContextMenuHit::SubmenuChrome;
        }
        if layout.submenu_bridge_rect.contains_point(px, py) {
            return ContextMenuHit::SubmenuBridge;
        }
    }
    for row in &layout.main_rows {
        if row.rect.contains_point(px, py) {
            return ContextMenuHit::MainRow(row.entry);
        }
    }
    if layout.main_card_rect.contains_point(px, py) {
        return ContextMenuHit::MainChrome;
    }
    ContextMenuHit::None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dual_monitors() -> Vec<MonitorInfo> {
        vec![
            MonitorInfo {
                key: "eDP-1".into(),
                geometry: Rect::new(0, 0, 1280, 800),
                work_area: Rect::new(0, 32, 1280, 720),
                scale_factor: 1,
            },
            MonitorInfo {
                key: "DP-1".into(),
                geometry: Rect::new(1280, 0, 1920, 1080),
                work_area: Rect::new(1280, 32, 1920, 1048),
                scale_factor: 1,
            },
        ]
    }

    #[test]
    fn drag_threshold_separates_click_from_drag() {
        assert!(!is_drag_exceeded(0.0, 0.0));
        assert!(!is_drag_exceeded(3.0, 3.9));
        assert!(is_drag_exceeded(3.0, 4.0));
        assert!(is_drag_exceeded(-5.0, 0.0));
    }

    #[test]
    fn snaps_to_left_and_right_edges_within_48px_and_keeps_free_in_middle() {
        let monitors = dual_monitors();

        // Near right edge of primary monitor (body right edge within 48px of 1280).
        let (wx, wy, pos) = snap_and_clamp(1170.0, 400.0, &monitors);
        assert_eq!(pos.monitor_key, "eDP-1");
        assert_eq!(pos.edge, "right");
        assert_eq!(pos.rel_x, 1.0);
        assert_eq!(wx, 1280 - PET_WINDOW_WIDTH);
        assert_eq!(wy, 400);

        // Near left edge of primary monitor.
        let (wx_left, _, pos_left) = snap_and_clamp(20.0, 300.0, &monitors);
        assert_eq!(pos_left.edge, "left");
        assert_eq!(pos_left.rel_x, 0.0);
        assert_eq!(wx_left, 0);

        // Center of primary monitor stays free and clamped inside work_area vertically.
        let (wx_mid, wy_mid, pos_mid) = snap_and_clamp(600.0, 5.0, &monitors);
        assert_eq!(pos_mid.edge, "free");
        assert_eq!(wx_mid, 600);
        assert_eq!(wy_mid, 32); // clamped to work_area top (avoids top panel)
        assert!(pos_mid.rel_x > 0.4 && pos_mid.rel_x < 0.6);
        assert_eq!(pos_mid.rel_y, 0.0);
    }

    #[test]
    fn multi_monitor_position_restores_on_secondary_and_falls_back_when_unplugged() {
        let monitors = dual_monitors();
        // Snap onto right edge of secondary monitor DP-1.
        let (wx, _, saved) = snap_and_clamp(3100.0, 500.0, &monitors);
        assert_eq!(saved.monitor_key, "DP-1");
        assert_eq!(saved.edge, "right");
        assert_eq!(wx, 1280 + 1920 - PET_WINDOW_WIDTH);

        // Restart with both monitors connected restores exact monitor & edge.
        let (rx, ry, restored) = resolve_saved_position(&saved, &monitors);
        assert_eq!(restored.monitor_key, "DP-1");
        assert_eq!(restored.edge, "right");
        assert_eq!(rx, 1280 + 1920 - PET_WINDOW_WIDTH);
        assert!(ry >= 32 && ry + PET_WINDOW_HEIGHT <= 1080);

        // Unplug DP-1: pet must fall back to primary eDP-1 preserving edge and rel_y.
        let single = vec![monitors[0].clone()];
        let (fx, fy, fallback) = resolve_saved_position(&saved, &single);
        assert_eq!(fallback.monitor_key, "eDP-1");
        assert_eq!(fallback.edge, "right");
        assert_eq!(fx, 1280 - PET_WINDOW_WIDTH);
        assert!(fy >= 32 && fy + PET_WINDOW_HEIGHT <= 32 + 720);
        assert!((fallback.rel_y - saved.rel_y).abs() < 0.02);
    }

    #[test]
    fn resolution_shrink_clamps_saved_free_position_inside_work_area() {
        let saved = PetPosition {
            monitor_key: "eDP-1".into(),
            edge: "free".into(),
            rel_x: 0.9,
            rel_y: 0.95,
            abs_x: 1800.0,
            abs_y: 1000.0,
        };
        let smaller = vec![MonitorInfo {
            key: "eDP-1".into(),
            geometry: Rect::new(0, 0, 800, 600),
            work_area: Rect::new(0, 24, 800, 540),
            scale_factor: 1,
        }];
        let (wx, wy, pos) = resolve_saved_position(&saved, &smaller);
        assert!(wx >= 0 && wx + PET_WINDOW_WIDTH <= 800);
        assert!(wy >= 24 && wy + PET_WINDOW_HEIGHT <= 564);
        assert_eq!(pos.monitor_key, "eDP-1");
    }

    #[test]
    fn circular_input_region_includes_body_and_excludes_transparent_corners() {
        let rects = circular_input_rects(PET_ANCHOR_X, PET_ANCHOR_Y, PET_BODY_RADIUS, 2);
        assert!(rects.len() >= 30);
        let hit = |px: f64, py: f64| rects.iter().any(|r| r.contains_point(px, py));

        // Pet center and interior are interactive.
        assert!(hit(PET_ANCHOR_X, PET_ANCHOR_Y));
        assert!(hit(PET_ANCHOR_X + 20.0, PET_ANCHOR_Y - 15.0));

        // All four transparent window corners pass clicks straight through.
        assert!(!hit(2.0, 2.0));
        assert!(!hit((PET_WINDOW_WIDTH - 2) as f64, 2.0));
        assert!(!hit(2.0, (PET_WINDOW_HEIGHT - 2) as f64));
        assert!(!hit((PET_WINDOW_WIDTH - 2) as f64, (PET_WINDOW_HEIGHT - 2) as f64));
    }

    #[test]
    fn work_area_falls_back_to_monitor_when_net_workarea_misses_secondary_display() {
        let secondary = Rect::new(1280, 0, 1280, 800);
        let primary_only_wa = Rect::new(0, 32, 1280, 720);
        assert_eq!(compute_work_area(secondary, Some(primary_only_wa)), secondary);

        let union_wa = Rect::new(0, 32, 2560, 720);
        assert_eq!(
            compute_work_area(secondary, Some(union_wa)),
            Rect::new(1280, 32, 1280, 720)
        );
    }

    #[test]
    fn bubble_layout_clamps_to_screen_edges_and_flips_below_near_top() {
        let work_area = Rect::new(0, 32, 1280, 720);
        let one_card = [BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 88 }];

        // Right-snapped pet near bottom-right: bubble sits above pet and clamps 12px from right edge.
        let right_layout = compute_bubble_stack_layout(1222.0, 620.0, &one_card, false, work_area);
        let right_card = &right_layout.cards[0];
        assert_eq!(right_layout.direction, BubbleDirection::Above);
        let card_right_global = right_layout.win_x + right_card.card_rect.right();
        assert_eq!(card_right_global, work_area.right() - BUBBLE_EDGE_MARGIN);
        assert!(right_layout.win_y + right_card.card_rect.bottom() < 620);
        assert!(right_card.arrow_x > right_card.card_rect.x as f64 + 180.0);

        // Left-snapped pet: bubble clamps 12px from left edge and arrow stays near left side.
        let left_layout = compute_bubble_stack_layout(50.0, 500.0, &one_card, false, work_area);
        let left_card = &left_layout.cards[0];
        assert_eq!(left_layout.direction, BubbleDirection::Above);
        assert_eq!(left_layout.win_x + left_card.card_rect.x, work_area.x + BUBBLE_EDGE_MARGIN);
        assert!(left_card.arrow_x < left_card.card_rect.x as f64 + 80.0);

        // Pet near top edge (dist_top = 96 - 32 = 64 < 128): bubble automatically flips below.
        let top_layout = compute_bubble_stack_layout(640.0, 96.0, &one_card, false, work_area);
        let top_card = &top_layout.cards[0];
        assert_eq!(top_layout.direction, BubbleDirection::Below);
        assert!(top_layout.win_y + top_card.card_rect.y > 96 + PET_BODY_RADIUS as i32);

        // Close button rect lies inside top-right corner of card_rect, and shadow pad stays click-through.
        assert!(top_card.card_rect.contains_point(
            (top_card.close_rect.x + 10) as f64,
            (top_card.close_rect.y + 10) as f64
        ));
        let input = bubble_stack_input_rects(&top_layout);
        assert!(!input.iter().any(|r| r.contains_point(1.0, 1.0)));
    }

    #[test]
    fn radial_menu_mirrors_left_near_right_edge_and_stays_right_elsewhere() {
        let work_area = Rect::new(0, 32, 1280, 720);
        // Right-snapped pet (center at x = 1222 -> dist_right = 58 < 110): mirrors left.
        assert_eq!(choose_radial_side(1222.0, work_area), RadialSide::Left);
        // Right threshold boundary: 1170 -> dist_right = 110 -> Right; 1171 -> dist_right = 109 -> Left.
        assert_eq!(choose_radial_side(1170.0, work_area), RadialSide::Right);
        assert_eq!(choose_radial_side(1171.0, work_area), RadialSide::Left);
        // Left-snapped & center free positions expand to the right.
        assert_eq!(choose_radial_side(50.0, work_area), RadialSide::Right);
        assert_eq!(choose_radial_side(600.0, work_area), RadialSide::Right);
    }

    #[test]
    fn radial_menu_hit_testing_mirrors_all_5_slots_and_preserves_transparent_click_through() {
        let work_area = Rect::new(0, 32, 1280, 720);

        // Free center position -> right-side 5-slot fan (-76°, -38°, 0°, +38°, +76°).
        let right = compute_radial_menu_layout(500.0, 400.0, work_area, RadialSide::Right, MenuPanel::None, 3, 0, 0, 0);
        assert_eq!(right.side, RadialSide::Right);
        let (vx, vy) = radial_slot_position(&right, RadialSlot::Voice, 1.0);
        let (qx, qy) = radial_slot_position(&right, RadialSlot::QuickInput, 1.0);
        let (bx, by) = radial_slot_position(&right, RadialSlot::BotSwitch, 1.0);
        let (rx, ry) = radial_slot_position(&right, RadialSlot::WorkRunning, 1.0);
        let (ux, uy) = radial_slot_position(&right, RadialSlot::WorkUnseen, 1.0);
        assert!(vx > right.anchor_x && qx > right.anchor_x && vy < qy && qy < by);
        assert!((bx - (right.anchor_x + RADIAL_RADIUS)).abs() < 0.5 && (by - right.anchor_y).abs() < 0.5);
        assert!(rx > right.anchor_x && ux > right.anchor_x && ry > by && uy > ry);

        for slot in RadialSlot::ALL {
            let (sx, sy) = radial_slot_position(&right, slot, 1.0);
            assert_eq!(hit_test_radial_menu(&right, 1.0, sx, sy), RadialMenuHit::Slot(slot));
        }
        // Anchor over pet body and transparent gaps are NOT hit and NOT in XShape input rects.
        assert_eq!(hit_test_radial_menu(&right, 1.0, right.anchor_x, right.anchor_y), RadialMenuHit::None);
        let input = radial_menu_input_rects(&right, 1.0);
        for slot in RadialSlot::ALL {
            let (sx, sy) = radial_slot_position(&right, slot, 1.0);
            assert!(input.iter().any(|r| r.contains_point(sx, sy)), "slot {slot:?} missing from XShape");
        }
        assert!(!input.iter().any(|r| r.contains_point(right.anchor_x, right.anchor_y)));
        assert!(!input.iter().any(|r| r.contains_point((right.win_w - 2) as f64, 2.0)));

        // Right-snapped pet -> mirrored left 5-slot fan + Bot picker stays inside work_area.
        let mirrored = compute_radial_menu_layout(1222.0, 580.0, work_area, RadialSide::Left, MenuPanel::BotPicker, 8, 2, 0, 0);
        let (mbx, mby) = radial_slot_position(&mirrored, RadialSlot::BotSwitch, 1.0);
        assert!(mbx < mirrored.anchor_x && (mby - mirrored.anchor_y).abs() < 0.5);
        assert!(mirrored.win_x >= work_area.x);
        assert!(mirrored.win_x + mirrored.win_w <= work_area.right());
        assert!(mirrored.win_y >= work_area.y);
        assert!(mirrored.win_y + mirrored.win_h <= work_area.bottom());

        // Picker displays at most 6 rows starting from scroll offset 2 -> indices 2..8.
        let pr = mirrored.picker_rect.expect("picker_rect present");
        assert_eq!(mirrored.picker_rows.len(), PICKER_MAX_VISIBLE_ROWS);
        assert_eq!(mirrored.picker_rows[0].0, 2);
        assert_eq!(mirrored.picker_rows[5].0, 7);
        let first_row = mirrored.picker_rows[0].1;
        assert_eq!(
            hit_test_radial_menu(&mirrored, 1.0, (first_row.x + 20) as f64, (first_row.y + 10) as f64),
            RadialMenuHit::BotRow(2)
        );
        assert_eq!(
            hit_test_radial_menu(&mirrored, 1.0, (pr.x + 10) as f64, (pr.y + 6) as f64),
            RadialMenuHit::PickerChrome
        );
    }

    #[test]
    fn radial_menu_5_slots_never_overlap_or_clip_at_any_screen_edge_or_corner() {
        let work_area = Rect::new(0, 32, 1280, 720);
        let (min_cx, max_cx, min_cy, max_cy) = center_bounds(work_area);
        let mid_cx = (min_cx + max_cx) * 0.5;
        let mid_cy = (min_cy + max_cy) * 0.5;

        let positions = [
            ("center", mid_cx, mid_cy),
            ("left-edge", min_cx, mid_cy),
            ("right-edge", max_cx, mid_cy),
            ("top-edge", mid_cx, min_cy),
            ("bottom-edge", mid_cx, max_cy),
            ("top-left", min_cx, min_cy),
            ("top-right", max_cx, min_cy),
            ("bottom-left", min_cx, max_cy),
            ("bottom-right", max_cx, max_cy),
        ];

        for (label, pet_cx, pet_cy) in positions {
            let side = choose_radial_side(pet_cx, work_area);
            let layout = compute_radial_menu_layout(pet_cx, pet_cy, work_area, side, MenuPanel::None, 4, 0, 0, 0);

            assert!(layout.win_x >= work_area.x, "{label}: win_x clipped");
            assert!(layout.win_x + layout.win_w <= work_area.right(), "{label}: win right clipped");
            assert!(layout.win_y >= work_area.y, "{label}: win_y clipped");
            assert!(layout.win_y + layout.win_h <= work_area.bottom(), "{label}: win bottom clipped");

            let centers: Vec<(RadialSlot, f64, f64)> = RadialSlot::ALL
                .into_iter()
                .map(|slot| {
                    let (sx, sy) = radial_slot_position(&layout, slot, 1.0);
                    // Must stay strictly inside overlay window & global work_area with margin outside circle.
                    let gx = layout.win_x as f64 + sx;
                    let gy = layout.win_y as f64 + sy;
                    assert!(
                        gx - RADIAL_BUTTON_RADIUS >= work_area.x as f64 + 4.0,
                        "{label} {slot:?}: left edge clipped (gx={gx})"
                    );
                    assert!(
                        gx + RADIAL_BUTTON_RADIUS <= work_area.right() as f64 - 4.0,
                        "{label} {slot:?}: right edge clipped (gx={gx})"
                    );
                    assert!(
                        gy - RADIAL_BUTTON_RADIUS >= work_area.y as f64 + 4.0,
                        "{label} {slot:?}: top edge clipped (gy={gy})"
                    );
                    assert!(
                        gy + RADIAL_BUTTON_RADIUS <= work_area.bottom() as f64 - 4.0,
                        "{label} {slot:?}: bottom edge clipped (gy={gy})"
                    );
                    assert!(sx - RADIAL_BUTTON_RADIUS >= 0.0 && sx + RADIAL_BUTTON_RADIUS <= layout.win_w as f64);
                    assert!(sy - RADIAL_BUTTON_RADIUS >= 0.0 && sy + RADIAL_BUTTON_RADIUS <= layout.win_h as f64);

                    // Must never overlap pet body.
                    let dist_pet = (sx - layout.anchor_x).hypot(sy - layout.anchor_y);
                    assert!(
                        dist_pet >= PET_BODY_RADIUS + RADIAL_BUTTON_RADIUS + 10.0,
                        "{label} {slot:?}: too close to pet body ({dist_pet})"
                    );

                    // Hit test resolves cleanly to this exact slot.
                    assert_eq!(hit_test_radial_menu(&layout, 1.0, sx, sy), RadialMenuHit::Slot(slot));
                    (slot, sx, sy)
                })
                .collect();

            // Pairwise non-overlap across all 5 radial buttons (visual & hit-zone).
            for i in 0..centers.len() {
                for j in (i + 1)..centers.len() {
                    let dist = (centers[i].1 - centers[j].1).hypot(centers[i].2 - centers[j].2);
                    assert!(
                        dist >= RADIAL_HIT_RADIUS * 2.0 + 2.0,
                        "{label}: slots {:?} & {:?} overlap (dist={dist:.2})",
                        centers[i].0,
                        centers[j].0
                    );
                }
            }
        }
    }

    #[test]
    fn radial_menu_state_machine_animates_160ms_and_clamps_picker_scroll() {
        let mut state = RadialMenuState::default();
        assert!(!state.is_visible());
        assert!(state.toggle(RadialSide::Right));
        assert_eq!(state.phase, RadialMenuPhase::Opening);
        assert!(state.needs_anim_timer());

        // Halfway through 160ms open animation.
        assert!(state.advance(80.0));
        assert!((state.progress - 0.5).abs() < 1e-6);
        assert!(state.eased_progress() > 0.8);

        // Complete opening.
        assert!(!state.advance(90.0));
        assert_eq!(state.phase, RadialMenuPhase::Open);
        assert_eq!(state.progress, 1.0);

        // Toggle picker & scroll within 8-bot bounds (max_scroll = 2).
        assert!(state.toggle_picker());
        assert!(state.scroll_picker(1, 8));
        assert_eq!(state.picker_scroll, 1);
        assert!(state.scroll_picker(5, 8));
        assert_eq!(state.picker_scroll, 2);
        assert!(!state.scroll_picker(1, 8));
        assert!(state.scroll_picker(-10, 8));
        assert_eq!(state.picker_scroll, 0);

        // Toggling again closes picker and animates smoothly back to Closed across frames.
        assert!(!state.toggle(RadialSide::Right));
        assert!(!state.is_picker_open());
        assert_eq!(state.phase, RadialMenuPhase::Closing);
        assert!(state.advance(80.0));
        assert!(!state.advance(90.0));
        assert_eq!(state.phase, RadialMenuPhase::Closed);
        assert_eq!(state.progress, 0.0);
    }

    #[test]
    fn radial_work_list_layout_supports_clear_all_single_dismiss_scrolling_and_xshape() {
        let work_area = Rect::new(0, 32, 1280, 720);
        // Unseen panel with 7 items scrolled by 1: shows 5 rows, clear-all button, and per-row dismiss buttons.
        let unseen = compute_radial_menu_layout(
            1222.0,
            560.0,
            work_area,
            RadialSide::Left,
            MenuPanel::WorkList(PetWorkStatusKind::Unseen),
            3,
            0,
            7,
            1,
        );
        let wl = unseen.work_list.as_ref().expect("unseen work list present");
        assert_eq!(wl.kind, PetWorkStatusKind::Unseen);
        assert_eq!(wl.rows.len(), WORK_LIST_MAX_VISIBLE_ROWS);
        assert_eq!(wl.rows[0].index, 1);
        assert_eq!(wl.rows[4].index, 5);
        assert!(unseen.win_x >= work_area.x && unseen.win_x + unseen.win_w <= work_area.right());
        assert!(unseen.win_y >= work_area.y && unseen.win_y + unseen.win_h <= work_area.bottom());

        let clear_rect = wl.clear_all_rect.expect("clear-all button present for non-empty unseen");
        assert_eq!(
            hit_test_radial_menu(&unseen, 1.0, (clear_rect.x + 10) as f64, (clear_rect.y + 8) as f64),
            RadialMenuHit::WorkClearAll
        );
        let row0 = wl.rows[0];
        let dismiss0 = row0.dismiss_rect.expect("unseen row has dismiss button");
        assert_eq!(
            hit_test_radial_menu(&unseen, 1.0, (dismiss0.x + 6) as f64, (dismiss0.y + 6) as f64),
            RadialMenuHit::WorkDismiss(1)
        );
        assert_eq!(
            hit_test_radial_menu(&unseen, 1.0, (row0.row_rect.x + 20) as f64, (row0.row_rect.y + 20) as f64),
            RadialMenuHit::WorkRow(1)
        );
        let input = radial_menu_input_rects(&unseen, 1.0);
        assert!(input.iter().any(|r| r.contains_point((wl.card_rect.x + 12) as f64, (wl.card_rect.y + 12) as f64)));

        // Running panel has no clear-all button and no per-row dismiss button.
        let running = compute_radial_menu_layout(
            500.0,
            400.0,
            work_area,
            RadialSide::Right,
            MenuPanel::WorkList(PetWorkStatusKind::Running),
            3,
            0,
            2,
            0,
        );
        let rwl = running.work_list.as_ref().expect("running work list present");
        assert!(rwl.clear_all_rect.is_none());
        assert_eq!(rwl.rows.len(), 2);
        assert!(rwl.rows[0].dismiss_rect.is_none());

        // Empty unseen panel hides clear-all button cleanly.
        let empty_unseen = compute_radial_menu_layout(
            500.0,
            400.0,
            work_area,
            RadialSide::Right,
            MenuPanel::WorkList(PetWorkStatusKind::Unseen),
            3,
            0,
            0,
            0,
        );
        let ewl = empty_unseen.work_list.as_ref().expect("empty unseen work list present");
        assert!(ewl.clear_all_rect.is_none());
        assert!(ewl.rows.is_empty());
    }

    #[test]
    fn voice_hold_cancel_zone_triggers_at_64px_radius() {
        assert!(!is_voice_hold_cancelled(0.0, 0.0));
        assert!(!is_voice_hold_cancelled(63.9, 0.0));
        assert!(!is_voice_hold_cancelled(45.0, 45.0)); // hypot ~63.64
        assert!(is_voice_hold_cancelled(64.0, 0.0));
        assert!(is_voice_hold_cancelled(0.0, -64.0));
        assert!(is_voice_hold_cancelled(-46.0, -46.0)); // hypot ~65.05
        assert!(!is_voice_hold_cancelled(f64::NAN, 80.0));
    }

    #[test]
    fn pet_press_state_machine_separates_click_drag_and_long_press_voice_hold() {
        let mut press = PetPressState::default();

        // 1. Short click (< threshold, released before long-press): does not suppress click.
        press.on_press_begin();
        assert_eq!(press.on_pointer_move(2.0, -1.5), PetPressAction::None);
        assert_eq!(press.on_press_end(2.0, -1.5), PetPressAction::None);
        assert!(!press.take_suppress_click());

        // 2. Drag (>= 5px before long-press): starts drag, blocks long-press timeout, suppresses click.
        press.on_press_begin();
        assert_eq!(press.on_pointer_move(6.0, 0.0), PetPressAction::StartDrag);
        assert_eq!(press.on_long_press_timeout(), PetPressAction::None);
        assert_eq!(press.on_pointer_move(20.0, 10.0), PetPressAction::MoveDrag);
        assert_eq!(press.on_press_end(20.0, 10.0), PetPressAction::EndDrag);
        assert!(press.take_suppress_click());
        assert!(!press.take_suppress_click());

        // 3. Long press (held still until timeout): starts direct voice hold, tracks 64px cancel zone, suppresses click.
        press.on_press_begin();
        assert_eq!(press.on_pointer_move(1.5, 1.5), PetPressAction::None);
        assert_eq!(press.on_long_press_timeout(), PetPressAction::StartVoiceHold);
        assert!(press.is_voice_hold());
        assert_eq!(press.on_pointer_move(30.0, 0.0), PetPressAction::None);
        assert_eq!(press.on_pointer_move(70.0, 0.0), PetPressAction::VoiceCancelZone(true));
        assert_eq!(press.on_pointer_move(75.0, 0.0), PetPressAction::None);
        assert_eq!(press.on_pointer_move(20.0, 0.0), PetPressAction::VoiceCancelZone(false));
        assert_eq!(press.on_press_end(20.0, 0.0), PetPressAction::EndVoiceHold { cancelled: false });
        assert!(!press.is_voice_hold());
        assert!(press.take_suppress_click());

        // 4. Long press released in cancel zone or cancelled by system cancels recording cleanly.
        press.on_press_begin();
        assert_eq!(press.on_long_press_timeout(), PetPressAction::StartVoiceHold);
        assert_eq!(press.on_press_end(0.0, -80.0), PetPressAction::EndVoiceHold { cancelled: true });
        assert!(press.take_suppress_click());

        press.on_press_begin();
        assert_eq!(press.on_long_press_timeout(), PetPressAction::StartVoiceHold);
        assert_eq!(press.on_press_cancel(), PetPressAction::EndVoiceHold { cancelled: true });
        assert!(press.take_suppress_click());
    }

    #[test]
    fn expanded_bubble_layout_keeps_width_grows_height_and_clamps_within_work_area() {
        let work_area = Rect::new(0, 32, 1280, 720);
        let card_w = bubble_card_width(work_area);
        let exp_max_h = bubble_expanded_max_card_height(work_area);
        assert_eq!(card_w, BUBBLE_CARD_WIDTH);
        assert_eq!(bubble_card_width(Rect::new(0, 0, 240, 600)), 216);
        assert_eq!(exp_max_h, BUBBLE_EXPANDED_MAX_HEIGHT);

        let global_card = |l: &BubbleStackLayout| {
            let cr = l.cards[0].card_rect;
            Rect::new(l.win_x + cr.x, l.win_y + cr.y, cr.width, cr.height)
        };

        for (pet_cx, pet_cy) in [(1222.0, 620.0), (50.0, 500.0), (640.0, 500.0), (640.0, 96.0)] {
            let compact = compute_bubble_stack_layout(
                pet_cx,
                pet_cy,
                &[BubbleCardSize { width: card_w, height: 92 }],
                false,
                work_area,
            );
            let expanded = compute_bubble_stack_layout(
                pet_cx,
                pet_cy,
                &[BubbleCardSize { width: card_w, height: 260 }],
                false,
                work_area,
            );
            let c = global_card(&compact);
            let e = global_card(&expanded);

            // Expanded card stays cleanly inside work area, keeps exact width/X, and only grows vertically.
            assert!(e.x >= work_area.x + BUBBLE_EDGE_MARGIN);
            assert!(e.right() <= work_area.right() - BUBBLE_EDGE_MARGIN);
            assert!(e.y >= work_area.y);
            assert!(e.bottom() <= work_area.bottom());
            assert_eq!(e.width, c.width);
            assert_eq!(e.x, c.x);
            assert_eq!(e.right(), c.right());
            assert!(e.height > c.height);
            assert!(e.y <= c.y && e.bottom() >= c.bottom());
            assert_eq!((expanded.win_x, expanded.win_w), (compact.win_x, compact.win_w));
        }
    }

    #[test]
    fn radial_work_slots_map_to_matching_work_overview_kinds() {
        assert_eq!(RadialSlot::Voice.work_status_kind(), None);
        assert_eq!(RadialSlot::QuickInput.work_status_kind(), None);
        assert_eq!(RadialSlot::BotSwitch.work_status_kind(), None);
        assert_eq!(RadialSlot::WorkRunning.work_status_kind(), Some(PetWorkStatusKind::Running));
        assert_eq!(RadialSlot::WorkUnseen.work_status_kind(), Some(PetWorkStatusKind::Unseen));
        assert_eq!(PET_WINDOW_WIDTH, 108);
    }

    #[test]
    fn bubble_stack_stacks_upward_keeps_stable_window_geometry_and_hit_tests_independently() {
        let work_area = Rect::new(0, 32, 1280, 720);
        let pet_cx = 1222.0;
        let pet_cy = 602.0;

        let one = compute_bubble_stack_layout(
            pet_cx,
            pet_cy,
            &[BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 82 }],
            false,
            work_area,
        );
        let four = compute_bubble_stack_layout(
            pet_cx,
            pet_cy,
            &[
                BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 82 },
                BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 150 },
                BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 78 },
                BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 78 },
            ],
            true,
            work_area,
        );

        assert_eq!(one.direction, BubbleDirection::Above);
        assert_eq!(four.direction, BubbleDirection::Above);
        // Stable overlay window size & position: adding bubbles or expanding one card never resizes/moves the X11 window.
        assert_eq!((one.win_x, one.win_y, one.win_w, one.win_h), (four.win_x, four.win_y, four.win_w, four.win_h));
        assert_eq!(four.cards.len(), 4);
        assert_eq!(four.clipped_hidden_count, 0);
        assert!(four.overflow_pill_rect.is_some());

        // Cards stack cleanly upward with exact 8px gap, zero overlap, right-aligned to margin, strictly above pet.
        let pet_top = (pet_cy - PET_BODY_RADIUS).round() as i32;
        for (i, card) in four.cards.iter().enumerate() {
            assert_eq!(card.has_arrow, i == 0);
            let gx = four.win_x + card.card_rect.x;
            let gy = four.win_y + card.card_rect.y;
            assert!(gx >= work_area.x + BUBBLE_EDGE_MARGIN);
            assert_eq!(gx + card.card_rect.width, work_area.right() - BUBBLE_EDGE_MARGIN);
            assert!(gy >= work_area.y);
            assert!(gy + card.card_rect.height <= pet_top - BUBBLE_GAP - BUBBLE_ARROW_SIZE);
            if i > 0 {
                let prev = &four.cards[i - 1];
                assert_eq!(card.card_rect.bottom() + BUBBLE_STACK_GAP, prev.card_rect.y);
            }
            // Hit-test close button and card body independently.
            assert_eq!(
                hit_test_bubble_stack(
                    &four,
                    (card.close_rect.x + 8) as f64,
                    (card.close_rect.y + 8) as f64,
                ),
                BubbleStackHit::Close(i)
            );
            assert_eq!(
                hit_test_bubble_stack(
                    &four,
                    (card.card_rect.x + 20) as f64,
                    (card.card_rect.y + 40) as f64,
                ),
                BubbleStackHit::Card(i)
            );
        }

        // Transparent area outside cards remains click-through in XShape input rects.
        let input = bubble_stack_input_rects(&four);
        assert!(!input.iter().any(|r| r.contains_point(1.0, 1.0)));
        assert_eq!(hit_test_bubble_stack(&four, 1.0, 1.0), BubbleStackHit::None);
    }

    #[test]
    fn bubble_stack_adapts_below_when_top_space_is_tight_and_never_clips_or_covers_pet() {
        let work_area = Rect::new(0, 32, 1280, 720);
        let three_cards = [
            BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 82 },
            BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 82 },
            BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 82 },
        ];

        // 1. Pet near top edge (pet_cy = 100): flips Below, stacks downward cleanly with zero pet overlap.
        let near_top = compute_bubble_stack_layout(1222.0, 100.0, &three_cards, false, work_area);
        assert_eq!(near_top.direction, BubbleDirection::Below);
        assert_eq!(near_top.cards.len(), 3);
        let pet_bottom = (100.0 + PET_BODY_RADIUS).round() as i32;
        for (i, card) in near_top.cards.iter().enumerate() {
            let gy = near_top.win_y + card.card_rect.y;
            assert!(gy >= pet_bottom + BUBBLE_GAP + BUBBLE_ARROW_SIZE);
            assert!(gy + card.card_rect.height <= work_area.bottom());
            if i > 0 {
                let prev = &near_top.cards[i - 1];
                assert_eq!(prev.card_rect.bottom() + BUBBLE_STACK_GAP, card.card_rect.y);
            }
        }

        // 2. Pet in upper-middle (pet_cy = 240, dist_top = 208 >= 128, but 3 stacked bubbles need ~262px > 144px above):
        // space-aware placement flips Below so all 3 bubbles fit without top clipping or covering the pet!
        let upper_mid = compute_bubble_stack_layout(640.0, 240.0, &three_cards, false, work_area);
        assert_eq!(upper_mid.direction, BubbleDirection::Below);
        assert_eq!(upper_mid.cards.len(), 3);
        assert_eq!(upper_mid.clipped_hidden_count, 0);
        let upper_pet_bottom = (240.0 + PET_BODY_RADIUS).round() as i32;
        for card in &upper_mid.cards {
            let gy = upper_mid.win_y + card.card_rect.y;
            assert!(gy >= upper_pet_bottom + BUBBLE_GAP + BUBBLE_ARROW_SIZE);
            assert!(gy + card.card_rect.height <= work_area.bottom());
        }

        // 3. Very short monitor (height = 420) with pet centered: dynamically folds excess bubbles into overflow pill
        // instead of clipping or covering the pet.
        let tiny_wa = Rect::new(0, 32, 1024, 420);
        let four_cards = [
            BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 82 },
            BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 82 },
            BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 82 },
            BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 82 },
        ];
        let tight = compute_bubble_stack_layout(512.0, 242.0, &four_cards, false, tiny_wa);
        assert!(!tight.cards.is_empty());
        assert!(tight.clipped_hidden_count > 0);
        assert!(tight.overflow_pill_rect.is_some());
        for card in &tight.cards {
            let gy = tight.win_y + card.card_rect.y;
            assert!(gy >= tiny_wa.y);
            assert!(gy + card.card_rect.height <= tiny_wa.bottom());
        }
    }

    #[test]
    fn context_menu_places_above_pet_without_overlap_and_flips_when_near_top_or_short_screen() {
        let work_area = Rect::new(0, 32, 1280, 720);

        let pet_box = |cx: f64, cy: f64| {
            let r = PET_BODY_RADIUS.ceil() as i32;
            Rect::new(cx.round() as i32 - r, cy.round() as i32 - r, r * 2, r * 2)
        };
        let to_global = |l: &ContextMenuLayout, r: Rect| Rect::new(l.win_x + r.x, l.win_y + r.y, r.width, r.height);

        // 1. Default bottom-right edge: Above pet, zero overlap with pet body, submenu opens Left.
        let (pet_cx, pet_cy) = (1222.0, 560.0);
        let above = compute_context_menu_layout(pet_cx, pet_cy, work_area);
        assert_eq!(above.placement, ContextMenuPlacement::Above);
        assert_eq!(above.submenu_side, RadialSide::Left);
        assert_eq!(above.main_rows.len(), 5);
        assert_eq!(above.submenu_rows.len(), 3);
        let main_g = to_global(&above, above.main_card_rect);
        let sub_g = to_global(&above, above.submenu_card_rect);
        let pet_g = pet_box(pet_cx, pet_cy);
        assert!(main_g.intersect(pet_g).is_none(), "main menu must never overlap pet");
        assert!(sub_g.intersect(pet_g).is_none(), "submenu must never overlap pet");
        assert!(main_g.bottom() + BUBBLE_ARROW_SIZE + BUBBLE_GAP <= pet_g.y + 1);
        assert!(sub_g.bottom() <= main_g.bottom());
        assert!(main_g.right() <= work_area.right() - BUBBLE_EDGE_MARGIN);
        assert!(sub_g.x >= work_area.x + BUBBLE_SHADOW_PAD);

        // 2. Near top-right edge: not enough space above -> flips Below pet, zero overlap.
        let (top_cx, top_cy) = (1222.0, 96.0);
        let below = compute_context_menu_layout(top_cx, top_cy, work_area);
        assert_eq!(below.placement, ContextMenuPlacement::Below);
        assert_eq!(below.submenu_side, RadialSide::Left);
        let below_main_g = to_global(&below, below.main_card_rect);
        let below_sub_g = to_global(&below, below.submenu_card_rect);
        let top_pet_g = pet_box(top_cx, top_cy);
        assert!(below_main_g.intersect(top_pet_g).is_none());
        assert!(below_sub_g.intersect(top_pet_g).is_none());
        assert!(below_main_g.y >= top_pet_g.bottom() + BUBBLE_GAP + BUBBLE_ARROW_SIZE - 1);
        assert!(below_sub_g.y >= below_main_g.y);
        assert!(below_main_g.bottom() <= work_area.bottom());

        // 3. Left edge: Above pet, submenu opens Right inside work_area.
        let left_edge = compute_context_menu_layout(50.0, 560.0, work_area);
        assert_eq!(left_edge.placement, ContextMenuPlacement::Above);
        assert_eq!(left_edge.submenu_side, RadialSide::Right);
        let left_sub_g = to_global(&left_edge, left_edge.submenu_card_rect);
        let left_main_g = to_global(&left_edge, left_edge.main_card_rect);
        assert!(left_sub_g.x >= left_main_g.right());
        assert!(left_sub_g.right() <= work_area.right() - BUBBLE_SHADOW_PAD);

        // 4. Ultra-short monitor where neither Above nor Below fits -> places to the side clear of pet.
        let short_wa = Rect::new(0, 0, 1024, 300);
        let side = compute_context_menu_layout(700.0, 150.0, short_wa);
        assert_eq!(side.placement, ContextMenuPlacement::Left);
        let side_main_g = to_global(&side, side.main_card_rect);
        let side_sub_g = to_global(&side, side.submenu_card_rect);
        let short_pet_g = pet_box(700.0, 150.0);
        assert!(side_main_g.intersect(short_pet_g).is_none());
        assert!(side_sub_g.intersect(short_pet_g).is_none());
        assert!(side_main_g.right() + BUBBLE_ARROW_SIZE + BUBBLE_GAP <= short_pet_g.x + 1);
    }

    #[test]
    fn context_menu_hit_test_and_hover_state_machine() {
        let work_area = Rect::new(0, 0, 1280, 680);
        let layout = compute_context_menu_layout(1222.0, 530.0, work_area);

        // Closed submenu ignores submenu coordinates in hit testing.
        let first_sub = layout.submenu_rows[0].rect;
        let sub_pt = (first_sub.x as f64 + 10.0, first_sub.y as f64 + 10.0);
        assert_eq!(hit_test_context_menu(&layout, false, sub_pt.0, sub_pt.1), ContextMenuHit::None);

        // Hovering "暂时隐藏" opens submenu and enables submenu hit testing.
        let pause_row = layout.main_rows[2].rect;
        let pause_hit = hit_test_context_menu(
            &layout,
            false,
            pause_row.x as f64 + 10.0,
            pause_row.y as f64 + 10.0,
        );
        assert_eq!(pause_hit, ContextMenuHit::MainRow(ContextMenuEntry::PauseSubmenu));

        let mut state = ContextMenuState::default();
        state.open_fresh();
        let (changed, sub_changed) = state.apply_hover(pause_hit);
        assert!(changed && sub_changed);
        assert!(state.submenu_open);

        assert_eq!(
            hit_test_context_menu(&layout, true, sub_pt.0, sub_pt.1),
            ContextMenuHit::SubmenuRow(ContextMenuAction::Pause30m)
        );

        // Crossing the bridge keeps submenu open.
        let bridge_pt = (
            layout.submenu_bridge_rect.x as f64 + 2.0,
            layout.submenu_bridge_rect.y as f64 + 10.0,
        );
        let bridge_hit = hit_test_context_menu(&layout, true, bridge_pt.0, bridge_pt.1);
        assert_eq!(bridge_hit, ContextMenuHit::SubmenuBridge);
        let (_, sub_changed2) = state.apply_hover(bridge_hit);
        assert!(!sub_changed2);
        assert!(state.submenu_open);

        // Hovering another main row ("打开设置") closes submenu cleanly.
        let settings_row = layout.main_rows[3].rect;
        let settings_hit = hit_test_context_menu(
            &layout,
            true,
            settings_row.x as f64 + 10.0,
            settings_row.y as f64 + 10.0,
        );
        assert_eq!(
            settings_hit,
            ContextMenuHit::MainRow(ContextMenuEntry::Action(ContextMenuAction::OpenSettings))
        );
        let (changed3, sub_changed3) = state.apply_hover(settings_hit);
        assert!(changed3 && sub_changed3);
        assert!(!state.submenu_open);
    }

    #[test]
    fn work_list_anchors_above_pet_at_bottom_right_and_never_overlaps_pet_across_screen_positions() {
        let work_area = Rect::new(0, 32, 1280, 720);
        let pet_box = |cx: f64, cy: f64| {
            let r = PET_BODY_RADIUS.ceil() as i32;
            Rect::new(cx.round() as i32 - r, cy.round() as i32 - r, r * 2, r * 2)
        };

        // 1. Default bottom-right position: both Running and Unseen task lists anchor ABOVE the pet
        // like notification bubbles, with clear gap above the pet body and disjoint overlay window.
        let (br_cx, br_cy) = (1222.0, 560.0);
        let br_pet = pet_box(br_cx, br_cy);
        for kind in [PetWorkStatusKind::Running, PetWorkStatusKind::Unseen] {
            let side = choose_radial_side(br_cx, work_area);
            let layout = compute_radial_menu_layout(
                br_cx,
                br_cy,
                work_area,
                side,
                MenuPanel::WorkList(kind),
                3,
                0,
                3,
                0,
            );
            let wl = layout.work_list.as_ref().expect("work_list present");
            let card_g = Rect::new(
                layout.win_x + wl.card_rect.x,
                layout.win_y + wl.card_rect.y,
                wl.card_rect.width,
                wl.card_rect.height,
            );
            let win_g = Rect::new(layout.win_x, layout.win_y, layout.win_w, layout.win_h);
            assert!(
                card_g.bottom() + BUBBLE_ARROW_SIZE + BUBBLE_GAP <= br_pet.y + 1,
                "{kind:?} at bottom-right must anchor above pet with bubble clearance: card={card_g:?}, pet={br_pet:?}"
            );
            assert!(
                card_g.intersect(br_pet).is_none(),
                "{kind:?} card must never overlap pet: card={card_g:?}, pet={br_pet:?}"
            );
            assert!(
                win_g.intersect(br_pet).is_none(),
                "{kind:?} window must not cover pet: win={win_g:?}, pet={br_pet:?}"
            );
            assert!(card_g.x >= work_area.x + BUBBLE_EDGE_MARGIN);
            assert!(card_g.right() <= work_area.right() - BUBBLE_EDGE_MARGIN);
            assert!(card_g.y >= work_area.y);
            assert!(card_g.bottom() <= work_area.bottom());
        }

        // 2. Across all edges, corners, and free-floating near-right threshold positions:
        // WorkList adapts (Above -> Below -> Left/Right) and NEVER overlaps the pet body.
        let (min_cx, max_cx, min_cy, max_cy) = center_bounds(work_area);
        let mid_cx = (min_cx + max_cx) * 0.5;
        let mid_cy = (min_cy + max_cy) * 0.5;
        let cases: [(&str, Rect, f64, f64, usize); 12] = [
            ("bottom-right", work_area, max_cx, max_cy, 3),
            ("bottom-left", work_area, min_cx, max_cy, 3),
            ("top-right", work_area, max_cx, min_cy, 3),
            ("top-left", work_area, min_cx, min_cy, 3),
            ("top-center", work_area, mid_cx, min_cy, 3),
            ("bottom-center", work_area, mid_cx, max_cy, 3),
            ("left-mid", work_area, min_cx, mid_cy, 5),
            ("right-mid", work_area, max_cx, mid_cy, 5),
            ("near-right-free", work_area, 1140.0, 500.0, 3),
            ("near-right-top-free", work_area, 1150.0, min_cy, 3),
            ("short-screen-right-mid", Rect::new(0, 0, 1280, 440), 1222.0, 220.0, 5),
            ("short-screen-left-mid", Rect::new(0, 0, 1280, 440), 50.0, 220.0, 5),
        ];

        for (label, wa, cx, cy, count) in cases {
            let side = choose_radial_side(cx, wa);
            let layout = compute_radial_menu_layout(
                cx,
                cy,
                wa,
                side,
                MenuPanel::WorkList(PetWorkStatusKind::Running),
                3,
                0,
                count,
                0,
            );
            let wl = layout.work_list.as_ref().expect("work_list present");
            let card_g = Rect::new(
                layout.win_x + wl.card_rect.x,
                layout.win_y + wl.card_rect.y,
                wl.card_rect.width,
                wl.card_rect.height,
            );
            let win_g = Rect::new(layout.win_x, layout.win_y, layout.win_w, layout.win_h);
            let pet_g = pet_box(cx, cy);
            assert!(
                card_g.intersect(pet_g).is_none(),
                "{label}: work_list card overlapped pet: card={card_g:?}, pet={pet_g:?}"
            );
            assert!(
                win_g.intersect(pet_g).is_none(),
                "{label}: work_list window overlapped pet: win={win_g:?}, pet={pet_g:?}"
            );
            assert!(card_g.x >= wa.x && card_g.right() <= wa.right(), "{label}: card X clipped {card_g:?}");
            assert!(card_g.y >= wa.y && card_g.bottom() <= wa.bottom(), "{label}: card Y clipped {card_g:?}");
        }
    }

    #[test]
    fn bot_picker_and_other_pet_overlays_never_overlap_pet_across_screen_edges() {
        let work_area = Rect::new(0, 32, 1280, 720);
        let pet_box = |cx: f64, cy: f64| {
            let r = PET_BODY_RADIUS.ceil() as i32;
            Rect::new(cx.round() as i32 - r, cy.round() as i32 - r, r * 2, r * 2)
        };
        let (min_cx, max_cx, min_cy, max_cy) = center_bounds(work_area);
        let mid_cx = (min_cx + max_cx) * 0.5;
        let mid_cy = (min_cy + max_cy) * 0.5;

        let positions = [
            ("bottom-right", max_cx, max_cy),
            ("bottom-left", min_cx, max_cy),
            ("top-right", max_cx, min_cy),
            ("top-left", min_cx, min_cy),
            ("center", mid_cx, mid_cy),
            ("near-right-free-1140", 1140.0, 500.0),
            ("near-right-free-1165", 1165.0, 300.0),
        ];

        for (label, cx, cy) in positions {
            let pet_g = pet_box(cx, cy);
            let side = choose_radial_side(cx, work_area);

            // 1. BotPicker must never overlap pet body even near the radial mirror threshold.
            let picker_layout = compute_radial_menu_layout(
                cx,
                cy,
                work_area,
                side,
                MenuPanel::BotPicker,
                6,
                0,
                0,
                0,
            );
            let pr = picker_layout.picker_rect.expect("picker present");
            let picker_g = Rect::new(
                picker_layout.win_x + pr.x,
                picker_layout.win_y + pr.y,
                pr.width,
                pr.height,
            );
            assert!(
                picker_g.intersect(pet_g).is_none(),
                "{label}: BotPicker overlapped pet: picker={picker_g:?}, pet={pet_g:?}"
            );
            assert!(picker_g.x >= work_area.x && picker_g.right() <= work_area.right());
            assert!(picker_g.y >= work_area.y && picker_g.bottom() <= work_area.bottom());

            // 2. Notification bubble stack must never overlap pet body.
            let bubble_layout = compute_bubble_stack_layout(
                cx,
                cy,
                &[
                    BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 82 },
                    BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 82 },
                ],
                false,
                work_area,
            );
            for card in &bubble_layout.cards {
                let cg = Rect::new(
                    bubble_layout.win_x + card.card_rect.x,
                    bubble_layout.win_y + card.card_rect.y,
                    card.card_rect.width,
                    card.card_rect.height,
                );
                assert!(
                    cg.intersect(pet_g).is_none(),
                    "{label}: bubble card overlapped pet: card={cg:?}, pet={pet_g:?}"
                );
            }

            // 3. Context menu main card and submenu must never overlap pet body.
            let ctx = compute_context_menu_layout(cx, cy, work_area);
            let main_g = Rect::new(
                ctx.win_x + ctx.main_card_rect.x,
                ctx.win_y + ctx.main_card_rect.y,
                ctx.main_card_rect.width,
                ctx.main_card_rect.height,
            );
            let sub_g = Rect::new(
                ctx.win_x + ctx.submenu_card_rect.x,
                ctx.win_y + ctx.submenu_card_rect.y,
                ctx.submenu_card_rect.width,
                ctx.submenu_card_rect.height,
            );
            assert!(main_g.intersect(pet_g).is_none(), "{label}: context main overlapped pet");
            assert!(sub_g.intersect(pet_g).is_none(), "{label}: context submenu overlapped pet");
        }

        // 4. Short-and-narrow screen context menu fallback (Left/Right placement): submenu must still stay clear of pet.
        let short_narrow = Rect::new(0, 0, 640, 300);
        let ctx_sn = compute_context_menu_layout(340.0, 150.0, short_narrow);
        let sn_pet = pet_box(340.0, 150.0);
        let sn_main = Rect::new(
            ctx_sn.win_x + ctx_sn.main_card_rect.x,
            ctx_sn.win_y + ctx_sn.main_card_rect.y,
            ctx_sn.main_card_rect.width,
            ctx_sn.main_card_rect.height,
        );
        let sn_sub = Rect::new(
            ctx_sn.win_x + ctx_sn.submenu_card_rect.x,
            ctx_sn.win_y + ctx_sn.submenu_card_rect.y,
            ctx_sn.submenu_card_rect.width,
            ctx_sn.submenu_card_rect.height,
        );
        assert!(sn_main.intersect(sn_pet).is_none(), "short-narrow context main overlapped pet");
        assert!(
            sn_sub.intersect(sn_pet).is_none(),
            "short-narrow context submenu overlapped pet: sub={sn_sub:?}, pet={sn_pet:?}"
        );
    }

    #[test]
    fn work_list_placement_directions_arrow_xshape_and_close_avoid_radial_flash() {
        let work_area = Rect::new(0, 32, 1280, 720);

        // Bottom-right -> Above, radial slots hidden, arrow included in XShape.
        let above = compute_radial_menu_layout(
            1222.0,
            560.0,
            work_area,
            RadialSide::Left,
            MenuPanel::WorkList(PetWorkStatusKind::Running),
            3,
            0,
            2,
            0,
        );
        assert!(!above.show_radial_slots());
        let wl_above = above.work_list.as_ref().expect("above work list");
        assert_eq!(wl_above.placement, ContextMenuPlacement::Above);
        let input = radial_menu_input_rects(&above, 1.0);
        assert!(input.iter().any(|r| r.contains_point(wl_above.arrow_pos, (wl_above.card_rect.bottom() + 2) as f64)));

        // Top-right -> Below.
        let below = compute_radial_menu_layout(
            1222.0,
            94.0,
            work_area,
            RadialSide::Left,
            MenuPanel::WorkList(PetWorkStatusKind::Running),
            3,
            0,
            3,
            0,
        );
        assert_eq!(below.work_list.as_ref().unwrap().placement, ContextMenuPlacement::Below);

        // Short screen right-mid with 5 items -> Left; left-mid -> Right.
        let short_wa = Rect::new(0, 0, 1280, 440);
        let left = compute_radial_menu_layout(
            1222.0,
            220.0,
            short_wa,
            RadialSide::Left,
            MenuPanel::WorkList(PetWorkStatusKind::Running),
            3,
            0,
            5,
            0,
        );
        assert_eq!(left.work_list.as_ref().unwrap().placement, ContextMenuPlacement::Left);

        let right = compute_radial_menu_layout(
            50.0,
            220.0,
            short_wa,
            RadialSide::Right,
            MenuPanel::WorkList(PetWorkStatusKind::Running),
            3,
            0,
            5,
            0,
        );
        assert_eq!(right.work_list.as_ref().unwrap().placement, ContextMenuPlacement::Right);

        // Closing an open WorkList closes immediately instead of entering Closing with radial slots exposed.
        let mut st = RadialMenuState::default();
        st.open_with_work_list(RadialSide::Left, PetWorkStatusKind::Running);
        st.close();
        assert_eq!(st.phase, RadialMenuPhase::Closed);
        assert_eq!(st.panel, MenuPanel::None);
    }

    #[test]
    fn radial_tooltips_and_narrow_screen_bot_picker_never_overlap_pet_body() {
        let work_area = Rect::new(0, 32, 1280, 720);
        let pet_box = |cx: f64, cy: f64| {
            let r = PET_BODY_RADIUS.ceil() as i32;
            Rect::new(cx.round() as i32 - r, cy.round() as i32 - r, r * 2, r * 2)
        };

        for (label, cx, cy) in [
            ("right-edge", 1222.0, 560.0),
            ("left-edge", 50.0, 500.0),
            ("near-right-threshold-1140", 1140.0, 400.0),
            ("near-right-threshold-1168", 1168.0, 400.0),
        ] {
            let side = choose_radial_side(cx, work_area);
            let layout = compute_radial_menu_layout(cx, cy, work_area, side, MenuPanel::None, 3, 0, 0, 0);
            let pet_g = pet_box(cx, cy);
            for slot in RadialSlot::ALL {
                let (sx, sy) = radial_slot_position(&layout, slot, 1.0);
                let pill = compute_radial_tooltip_rect(&layout, sx, sy, 140.0, 26.0);
                let pill_g = Rect::new(layout.win_x + pill.x, layout.win_y + pill.y, pill.width, pill.height);
                assert!(
                    pill_g.intersect(pet_g).is_none(),
                    "{label} {slot:?}: tooltip overlapped pet: pill={pill_g:?}, pet={pet_g:?}"
                );
                assert!(pill.x >= 0 && pill.right() <= layout.win_w);
                assert!(pill.y >= 0 && pill.bottom() <= layout.win_h);
            }
        }

        // Ultra-narrow screen BotPicker falls back above/below pet body without overlapping it.
        let narrow = Rect::new(0, 0, 320, 640);
        let picker = compute_radial_menu_layout(160.0, 420.0, narrow, RadialSide::Right, MenuPanel::BotPicker, 4, 0, 0, 0);
        let pr = picker.picker_rect.expect("narrow picker present");
        let pr_g = Rect::new(picker.win_x + pr.x, picker.win_y + pr.y, pr.width, pr.height);
        assert!(pr_g.intersect(pet_box(160.0, 420.0)).is_none(), "narrow picker overlapped pet: {pr_g:?}");
    }
}
