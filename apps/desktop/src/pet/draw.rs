//! DeepBot Bloub desktop pet Cairo renderer, 8-mood + 2-idle expression animations,
//! `flat` / `sticker` / `matrix` material support, and critically damped spring eye tracking.
//!
//! Frame scheduling is demand-driven: awake standby idles softly at ~24 fps while `dnd` and
//! hidden/locked states sleep at 0 fps.

use std::f64::consts::PI;

use super::bloub::{
    BLOUB_DEFAULT_RGB, BLOUB_VIEW_EXTENT, BloubAppearance, BloubExpression, BloubFace,
    BloubMaterial, EyeSpec, HeadGaze, bloub_eye_color, bloub_profile,
};
#[cfg(target_os = "linux")]
use super::bloub::{draw_bloub_character, draw_mini_bloub_icon};
use super::{PetBotOption, PetRenderState};

#[cfg(target_os = "linux")]
use gtk4::{cairo, pango, prelude::*};

use super::geometry::{
    BUBBLE_ARROW_SIZE, BUBBLE_CARD_WIDTH, BUBBLE_COLLAPSE_ANIM_MS, BUBBLE_ENTER_ANIM_MS,
    BUBBLE_EXIT_ANIM_MS, BUBBLE_EXPAND_ANIM_MS, BUBBLE_REFLOW_ANIM_MS, BubbleDirection,
    BubbleStackHit, BubbleStackLayout, ContextMenuAction, ContextMenuEntry, ContextMenuLayout,
    ContextMenuPlacement, ContextMenuState, MenuPanel, PET_ANCHOR_X, PET_ANCHOR_Y,
    PICKER_HEADER_HEIGHT, PICKER_MAX_VISIBLE_ROWS, PetWorkStatusKind, RADIAL_BUTTON_RADIUS,
    RadialMenuLayout, RadialMenuState, RadialSide, RadialSlot, Rect, WORK_LIST_HEADER_HEIGHT,
    WORK_LIST_MAX_VISIBLE_ROWS, bubble_card_width, bubble_close_rect_for_card,
    bubble_ease_out_cubic, bubble_expanded_max_card_height, compute_radial_tooltip_rect,
    radial_slot_position,
};
#[cfg(target_os = "linux")]
use super::{PetBubbleRenderState, PetVoiceRenderState, PetWorkItem};

const BRAND_PURPLE: (f64, f64, f64) = (0x6A as f64 / 255.0, 0x2C as f64 / 255.0, 0xF0 as f64 / 255.0);
const PET_BLOUB_SIZE: f64 = 74.0;

const EYES_FOLLOW_STIFFNESS: f64 = 18.0;
const EYES_RETURN_STIFFNESS: f64 = 5.0;
const BLINK_DURATION_MS: f64 = 160.0;
const PET_REST_GAZE_X: f64 = 0.60;
const PET_REST_GAZE_Y: f64 = -0.44;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PetIdleAction {
    Listening,
    Sleeping,
}

impl PetIdleAction {
    pub fn parse(raw: Option<&str>) -> Option<Self> {
        match raw? {
            "listening" => Some(PetIdleAction::Listening),
            "sleeping" => Some(PetIdleAction::Sleeping),
            _ => None,
        }
    }

    /// Smooth 30 fps cadence matching `PetMood::Recording` so idle motion stays fluid.
    pub const fn continuous_interval_ms(self) -> u32 {
        match self {
            PetIdleAction::Sleeping | PetIdleAction::Listening => 33,
        }
    }
}

/// Body-level transform offsets for idle animations (window px for `dx`/`dy`, radians for tilt).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct IdleBodyPose {
    pub dx: f64,
    pub dy: f64,
    pub tilt_rad: f64,
    pub scale_x: f64,
    pub scale_y: f64,
}

/// Unified kinematic sample for `PetIdleAction::Listening` so body, eyes, headphones, and beat
/// arcs stay rhythmically locked at ~30 fps.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ListeningMotion {
    pub pose: IdleBodyPose,
    pub beat_pulse: f64,
    pub sway: f64,
    pub headphone_lift: f64,
}

/// Unified asymmetric snoring-breath sample for `PetIdleAction::Sleeping` so chest heave, sleepy
/// nod, snore bubble inflation, and floating `Zzz` stay naturally synchronized.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SleepingMotion {
    pub pose: IdleBodyPose,
    pub inhale_level: f64,
    pub snore_puff: f64,
    pub snore_tremor: f64,
    pub breath_cycles: f64,
}

/// Unified kinematic sample for default awake standby (`PetMood::Idle`, `idle_action == None`,
/// `!dnd`) so gentle breathing, occasional playful head-tilt/sway, ambient glance, natural
/// blinks, and contact shadow stay organically coordinated without visual clutter.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StandbyMotion {
    pub pose: IdleBodyPose,
    pub gaze_x: f64,
    pub gaze_y: f64,
    pub blink: f64,
    pub perk: f64,
}

pub const STANDBY_FRAME_INTERVAL_MS: u32 = 42;
pub const STANDBY_CYCLE_SEC: f64 = 10.0;
pub const STANDBY_BREATH_PERIOD_SEC: f64 = 2.5;
pub const SLEEP_BREATH_PERIOD_SEC: f64 = 3.2;

fn smooth_window_pulse(t: f64, start: f64, end: f64) -> f64 {
    if t <= start || t >= end || end <= start {
        return 0.0;
    }
    let u = (t - start) / (end - start);
    0.5 - 0.5 * (2.0 * PI * u).cos()
}

fn standby_blink_pulse(t: f64, center: f64, duration: f64) -> f64 {
    let half = duration * 0.5;
    if t <= center - half || t >= center + half || duration <= 0.0 {
        return 0.0;
    }
    let u = (t - (center - half)) / duration;
    (u * PI).sin()
}

pub fn standby_motion(sec: f64) -> StandbyMotion {
    let t = sec.max(0.0);
    let t_cyc = t.rem_euclid(STANDBY_CYCLE_SEC);

    // Gentle asymmetric breathing (4 cycles per 10s loop so the loop seam is C1-continuous).
    let bp = (t_cyc / STANDBY_BREATH_PERIOD_SEC).fract();
    let breath = if bp < 0.46 {
        let u = bp / 0.46;
        0.5 - 0.5 * (u * PI).cos()
    } else {
        let u = (bp - 0.46) / 0.54;
        0.5 + 0.5 * (u * PI).cos()
    };

    let slow_phase = t_cyc * (2.0 * PI / STANDBY_CYCLE_SEC);
    let drift_y = slow_phase.sin() * 0.45;
    let ambient_sway = slow_phase.sin();
    let ambient_tilt = (slow_phase - 0.35).sin();

    // Two restrained, organic micro-gestures separated by calm breathing rests:
    // 1) Curious slight rightward head-tilt & upward-right glance (1.0s..4.0s).
    let right_curious = smooth_window_pulse(t_cyc, 1.0, 4.0);
    // 2) Gentle left-then-right playful sway with soft glance (5.4s..9.1s).
    let left_sway = smooth_window_pulse(t_cyc, 5.4, 7.6);
    let right_echo = smooth_window_pulse(t_cyc, 7.1, 9.1);

    let perk = right_curious
        .max(left_sway * 0.72 + right_echo * 0.35)
        .clamp(0.0, 1.0);
    let stretch = (breath - 0.5) * 0.046 + perk * 0.012;

    let pose = IdleBodyPose {
        dx: ambient_sway * 0.22 + right_curious * 1.65 - left_sway * 1.55 + right_echo * 0.85,
        dy: 0.85 - breath * 1.95 + drift_y - right_curious * 0.95 - left_sway * 0.60 - right_echo * 0.35,
        tilt_rad: ambient_tilt * 0.010 + right_curious * 0.072 - left_sway * 0.068 + right_echo * 0.040,
        scale_x: 1.0 - stretch * 0.82,
        scale_y: 1.0 + stretch * 1.02,
    };

    let gaze_x = (PET_REST_GAZE_X + right_curious * 0.24 - left_sway * 0.42 + right_echo * 0.16)
        .clamp(-0.6, 0.88);
    let gaze_y = (PET_REST_GAZE_Y - right_curious * 0.14 + left_sway * 0.10 - right_echo * 0.06)
        .clamp(-0.62, 0.3);

    // Natural blinks: one soft single blink as the curious tilt settles, plus a light double blink.
    let blink = standby_blink_pulse(t_cyc, 4.15, 0.18)
        .max(standby_blink_pulse(t_cyc, 8.95, 0.16))
        .max(standby_blink_pulse(t_cyc, 9.28, 0.16))
        .clamp(0.0, 1.0);

    StandbyMotion {
        pose,
        gaze_x,
        gaze_y,
        blink,
        perk,
    }
}

pub fn listening_motion(sec: f64) -> ListeningMotion {
    let t = sec.max(0.0);
    // Multi-frequency groove modeled after `PetMood::Recording` so motion feels organic, not mechanical.
    let sway = (t * 3.8).sin();
    let lilt = (t * 5.1).sin();
    let hop = (t * 3.8).cos().abs();
    let beat_pulse = 0.5 + 0.5 * (t * 7.6 + 0.25).sin();
    let stretch = (hop - 0.5) * 0.088 + (t * 6.4).sin() * 0.014;

    let pose = IdleBodyPose {
        dx: sway * 2.9 + lilt * 0.55,
        dy: -hop * 3.2 - 0.6 + (t * 5.1).cos() * 0.7,
        tilt_rad: (t * 3.8 - 0.28).sin() * 0.135 + lilt * 0.024,
        scale_x: 1.0 - stretch * 0.85,
        scale_y: 1.0 + stretch * 0.95,
    };
    let headphone_lift = -(t * 7.6 - 0.45).sin() * 0.65;

    ListeningMotion {
        pose,
        beat_pulse,
        sway,
        headphone_lift,
    }
}

pub fn sleeping_motion(sec: f64) -> SleepingMotion {
    let t = sec.max(0.0);
    let breath_cycles = t / SLEEP_BREATH_PERIOD_SEC;
    let p = breath_cycles.fract();

    // Asymmetric breath: smooth deep inhale (0..0.46), brief peak hold (0.46..0.56),
    // relaxed snore exhale (0.56..0.90), soft bottom rest (0.90..1.00).
    let inhale_level = if p < 0.46 {
        let u = p / 0.46;
        0.5 - 0.5 * (u * PI).cos()
    } else if p < 0.56 {
        let u = (p - 0.46) / 0.10;
        1.0 - 0.04 * u
    } else if p < 0.90 {
        let u = (p - 0.56) / 0.34;
        0.96 * (0.5 + 0.5 * (u * PI).cos())
    } else {
        0.0
    };

    // Snore bubble pulls inward during inhale and inflates plumply during the exhale sigh.
    let snore_puff = if p < 0.46 {
        let u = p / 0.46;
        let ease = 0.5 - 0.5 * (u * PI).cos();
        0.24 - 0.16 * ease
    } else if p < 0.56 {
        let u = (p - 0.46) / 0.10;
        0.08 + 0.14 * u
    } else if p < 0.88 {
        let u = (p - 0.56) / 0.32;
        0.22 + 0.78 * (u * PI * 0.5).sin().powf(0.85)
    } else {
        let u = (p - 0.88) / 0.12;
        let ease = 0.5 - 0.5 * (u * PI).cos();
        1.0 - 0.76 * ease
    };

    // Gentle soft snoring vibration around the exhale puff peak.
    let snore_tremor = if (0.58..0.88).contains(&p) {
        let env = (((p - 0.58) / 0.30) * PI).sin();
        (t * 24.0).sin() * env
    } else {
        0.0
    };

    let pose = IdleBodyPose {
        dx: -0.4 + (1.0 - inhale_level) * 0.9,
        dy: 3.5 - inhale_level * 4.5,
        tilt_rad: 0.035 + (1.0 - inhale_level) * 0.080 + snore_tremor * 0.008,
        scale_x: 1.050 - inhale_level * 0.015 + snore_puff * 0.012,
        scale_y: 0.925 + inhale_level * 0.135,
    };

    SleepingMotion {
        pose,
        inhale_level,
        snore_puff,
        snore_tremor,
        breath_cycles,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PetMood {
    Recording,
    Recognizing,
    Approval,
    Error,
    Celebrate,
    Working,
    Dnd,
    Idle,
}

impl PetMood {
    pub fn parse(raw: &str) -> Self {
        match raw {
            "recording" => PetMood::Recording,
            "recognizing" => PetMood::Recognizing,
            "approval" => PetMood::Approval,
            "error" => PetMood::Error,
            "celebrate" => PetMood::Celebrate,
            "working" => PetMood::Working,
            "dnd" => PetMood::Dnd,
            _ => PetMood::Idle,
        }
    }

    /// Target frame interval in milliseconds for mood-level animations, or `None` when scheduling
    /// depends on `dnd` / idle sub-state (`Dnd` stays 0 fps; `Idle` is resolved by `PetAnimState`).
    pub const fn continuous_interval_ms(self) -> Option<u32> {
        match self {
            PetMood::Recording | PetMood::Error | PetMood::Celebrate => Some(33),
            PetMood::Recognizing | PetMood::Approval => Some(42),
            PetMood::Working => Some(50),
            PetMood::Dnd | PetMood::Idle => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct EyeSpring {
    pub x: f64,
    pub y: f64,
    pub vx: f64,
    pub vy: f64,
}

impl EyeSpring {
    pub fn step(&mut self, target_x: f64, target_y: f64, dt_ms: f64, stiffness: f64) {
        let mut left = dt_ms.clamp(0.0, 64.0);
        while left > 0.0 {
            let h = left.min(8.0) / 1000.0;
            self.vx += (stiffness * stiffness * (target_x - self.x) - 2.0 * stiffness * self.vx) * h;
            self.vy += (stiffness * stiffness * (target_y - self.y) - 2.0 * stiffness * self.vy) * h;
            self.x += self.vx * h;
            self.y += self.vy * h;
            left -= 8.0;
        }
    }

    pub fn is_settled(&self, target_x: f64, target_y: f64) -> bool {
        (target_x - self.x).hypot(target_y - self.y) < 1e-3 && self.vx.hypot(self.vy) < 1e-2
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct PetWorkStatus {
    pub available: bool,
    pub running_count: u32,
    pub unseen_count: u32,
}

impl PetWorkStatus {
    pub const fn count_for(self, kind: PetWorkStatusKind) -> u32 {
        match kind {
            PetWorkStatusKind::Running => self.running_count,
            PetWorkStatusKind::Unseen => self.unseen_count,
        }
    }
}

/// Formats one work-overview count to match sidebar `WorkOverview.tsx` (`–` when unavailable,
/// `0` inactive, `1..=99` active, `99+` capped active).
pub fn format_work_status_count(available: bool, count: u32) -> (String, bool) {
    if !available {
        return ("–".to_owned(), false);
    }
    if count == 0 {
        return ("0".to_owned(), false);
    }
    let label = if count > 99 {
        "99+".to_owned()
    } else {
        count.to_string()
    };
    (label, true)
}

#[derive(Debug, Clone)]
pub struct PetAnimState {
    pub mood: PetMood,
    pub idle_action: Option<PetIdleAction>,
    pub idle_elapsed_ms: f64,
    pub dnd: bool,
    target_bot_rgb: Option<(f64, f64, f64)>,
    appearance: BloubAppearance,
    pub badge_count: u32,
    pub approval_badge_count: u32,
    pub work_status: PetWorkStatus,
    pub voice_level: f64,
    pub voice_elapsed_ms: u32,
    pub voice_cancelling: bool,
    pub direct_voice_pending: bool,
    static_redraw_frames: u8,
    pub elapsed_ms: f64,
    pub blink_ms: Option<f64>,
    pub hover_local: Option<(f64, f64)>,
    pub eyes: EyeSpring,
}

impl Default for PetAnimState {
    fn default() -> Self {
        Self {
            mood: PetMood::Idle,
            idle_action: None,
            idle_elapsed_ms: 0.0,
            dnd: false,
            target_bot_rgb: None,
            appearance: BloubAppearance::default(),
            badge_count: 0,
            approval_badge_count: 0,
            work_status: PetWorkStatus::default(),
            voice_level: 0.0,
            voice_elapsed_ms: 0,
            voice_cancelling: false,
            direct_voice_pending: false,
            static_redraw_frames: 0,
            elapsed_ms: 0.0,
            blink_ms: None,
            hover_local: None,
            eyes: EyeSpring {
                x: PET_REST_GAZE_X,
                y: PET_REST_GAZE_Y,
                vx: 0.0,
                vy: 0.0,
            },
        }
    }
}

/// Resolves the pet's target Bot option consistently with TS `resolvePetTargetBot`:
/// prefers a writable (`disabled_reason.is_none()`) entry matching `target_bot_id`,
/// then any entry matching `target_bot_id`, then the first writable option.
pub fn resolve_target_bot(state: &PetRenderState) -> Option<&PetBotOption> {
    if let Some(id) = state.target_bot_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(active) = state
            .bot_options
            .iter()
            .find(|b| b.id == id && b.disabled_reason.is_none())
        {
            return Some(active);
        }
        if let Some(exact) = state.bot_options.iter().find(|b| b.id == id) {
            return Some(exact);
        }
        return None;
    }
    state
        .bot_options
        .iter()
        .find(|b| b.disabled_reason.is_none())
}

impl PetAnimState {
    pub fn set_state(&mut self, state: &PetRenderState) -> bool {
        let mood = PetMood::parse(&state.mood);
        if self.mood != mood {
            let preserve_recording_clock =
                mood == PetMood::Recording && self.direct_voice_pending;
            self.mood = mood;
            if !preserve_recording_clock {
                self.elapsed_ms = 0.0;
            }
        }
        let next_idle = if mood == PetMood::Idle && !state.dnd {
            PetIdleAction::parse(state.idle_action.as_deref())
        } else {
            None
        };
        if self.idle_action != next_idle {
            self.idle_action = next_idle;
            self.idle_elapsed_ms = 0.0;
        }
        self.dnd = state.dnd;
        if state.dnd || mood == PetMood::Dnd {
            self.blink_ms = None;
            // DND draws closed sleepy eyes and must settle directly to 0 fps power saving.
            self.eyes = EyeSpring::default();
        }
        self.badge_count = state.badge_count;
        self.approval_badge_count = state.approval_badge_count;
        self.work_status = state.work_status.as_ref().map_or_else(PetWorkStatus::default, |ws| PetWorkStatus {
            available: ws.available,
            running_count: ws.running_count,
            unseen_count: ws.unseen_count,
        });
        let target = resolve_target_bot(state);
        let fallback_color = state.target_bot_color.as_deref();
        let changed = self.apply_target(target, fallback_color);
        if changed && self.frame_interval_ms().is_none() {
            self.trigger_static_redraw_frames();
        }
        changed
    }

    pub fn set_target(&mut self, target: Option<&PetBotOption>) -> bool {
        let changed = self.apply_target(target, None);
        if changed && self.frame_interval_ms().is_none() {
            self.trigger_static_redraw_frames();
        }
        changed
    }

    pub fn appearance(&self) -> BloubAppearance {
        self.appearance
    }

    fn apply_target(
        &mut self,
        target: Option<&PetBotOption>,
        fallback_color: Option<&str>,
    ) -> bool {
        let next_rgb = target
            .and_then(|b| parse_hex_rgb(&b.color))
            .or_else(|| fallback_color.and_then(parse_hex_rgb));
        let rgb_changed = self.target_bot_rgb != next_rgb;
        self.target_bot_rgb = next_rgb;

        let next_appearance = BloubAppearance::from_pet_avatar(target.and_then(|b| b.avatar.as_ref()));
        let appearance_changed = self.appearance != next_appearance;
        self.appearance = next_appearance;
        rgb_changed || appearance_changed
    }

    /// Requests a short 2-frame redraw burst when visual appearance changes during a 0 fps
    /// static state (e.g. DND) so Xwayland/GTK4 reliably commits the new frame before idling.
    pub fn trigger_static_redraw_frames(&mut self) {
        self.static_redraw_frames = self.static_redraw_frames.max(2);
    }

    pub fn set_voice(&mut self, level: f64, elapsed_ms: u32, cancelling: bool) {
        self.voice_level = if level.is_finite() { level.clamp(0.0, 1.0) } else { 0.0 };
        self.voice_elapsed_ms = elapsed_ms;
        self.voice_cancelling = cancelling;
        if self.mood == PetMood::Recording || elapsed_ms > 0 {
            self.direct_voice_pending = false;
        }
    }

    pub fn set_direct_voice_pending(&mut self, active: bool, cancelling: bool) {
        if active && !self.direct_voice_pending && self.mood != PetMood::Recording {
            self.elapsed_ms = 0.0;
        }
        self.direct_voice_pending = active;
        if active {
            self.voice_cancelling = cancelling;
        } else if self.mood != PetMood::Recording {
            self.voice_cancelling = false;
        }
    }

    pub fn effective_mood(&self) -> PetMood {
        if self.direct_voice_pending {
            PetMood::Recording
        } else {
            self.mood
        }
    }

    pub fn active_idle_action(&self) -> Option<PetIdleAction> {
        if self.effective_mood() == PetMood::Idle && !self.dnd {
            self.idle_action
        } else {
            None
        }
    }

    /// True during default awake standby (`PetMood::Idle`, not `dnd`, and neither listening nor sleeping).
    pub fn is_standby_idle(&self) -> bool {
        self.effective_mood() == PetMood::Idle && !self.dnd && self.idle_action.is_none()
    }

    pub fn clear_idle_action(&mut self) -> bool {
        let changed = self.idle_action.is_some();
        self.idle_action = None;
        self.idle_elapsed_ms = 0.0;
        changed
    }

    pub fn frame_interval_ms(&self) -> Option<u32> {
        if let Some(ms) = self.effective_mood().continuous_interval_ms() {
            return Some(ms);
        }
        if let Some(action) = self.active_idle_action() {
            return Some(action.continuous_interval_ms());
        }
        if self.is_standby_idle() {
            return Some(if self.hover_local.is_some() {
                33
            } else {
                STANDBY_FRAME_INTERVAL_MS
            });
        }
        None
    }

    pub fn eye_target(&self) -> (f64, f64) {
        if self.mood == PetMood::Dnd || (self.dnd && self.effective_mood() != PetMood::Recording) {
            return (0.0, 0.0);
        }
        if self.mood == PetMood::Working {
            let t = (self.elapsed_ms / 1000.0) * 1.85;
            return (t.sin() * 0.58, 0.40 + (t * 0.5).cos() * 0.06);
        }
        if let Some((lx, ly)) = self.hover_local {
            let dx = lx - PET_ANCHOR_X;
            let dy = ly - PET_ANCHOR_Y;
            let dist = dx.hypot(dy);
            if dist < 1e-3 {
                return (0.0, 0.0);
            }
            let mag = (dist / 36.0).min(1.0);
            return ((dx / dist) * mag, (dy / dist) * mag);
        }
        if self.is_standby_idle() {
            let motion = standby_motion(self.elapsed_ms / 1000.0);
            return (motion.gaze_x, motion.gaze_y);
        }
        (PET_REST_GAZE_X, PET_REST_GAZE_Y)
    }

    pub fn start_blink(&mut self) {
        if self.is_standby_idle() {
            self.blink_ms = Some(0.0);
        }
    }

    /// Advances animation state by `dt_ms` and returns whether another frame is still required.
    pub fn advance(&mut self, dt_ms: f64) -> bool {
        let dt = dt_ms.clamp(0.0, 100.0);
        self.elapsed_ms += dt;
        if self.active_idle_action().is_some() {
            self.idle_elapsed_ms += dt;
        }
        if self.static_redraw_frames > 0 {
            self.static_redraw_frames -= 1;
        }

        if let Some(blink) = self.blink_ms {
            let next = blink + dt;
            if next >= BLINK_DURATION_MS {
                self.blink_ms = None;
            } else {
                self.blink_ms = Some(next);
            }
        }

        let (tx, ty) = self.eye_target();
        let stiffness = if self.hover_local.is_some() || self.mood == PetMood::Working {
            EYES_FOLLOW_STIFFNESS
        } else {
            EYES_RETURN_STIFFNESS
        };
        self.eyes.step(tx, ty, dt, stiffness);
        if self.eyes.is_settled(tx, ty) {
            self.eyes = EyeSpring {
                x: tx,
                y: ty,
                vx: 0.0,
                vy: 0.0,
            };
        }

        self.needs_frame_timer()
    }

    pub fn needs_frame_timer(&self) -> bool {
        if self.frame_interval_ms().is_some() {
            return true;
        }
        if self.static_redraw_frames > 0 {
            return true;
        }
        if self.blink_ms.is_some() {
            return true;
        }
        let (tx, ty) = self.eye_target();
        if !self.eyes.is_settled(tx, ty) {
            return true;
        }
        false
    }

    pub fn blink_closeness(&self) -> f64 {
        let Some(t) = self.blink_ms else {
            return 0.0;
        };
        let norm = (t / BLINK_DURATION_MS).clamp(0.0, 1.0);
        (norm * PI).sin()
    }
}

pub fn parse_hex_rgb(hex: &str) -> Option<(f64, f64, f64)> {
    let trimmed = hex.trim().strip_prefix('#').unwrap_or(hex.trim());
    if trimmed.len() != 6 || !trimmed.is_ascii() {
        return None;
    }
    let r = u8::from_str_radix(&trimmed[0..2], 16).ok()?;
    let g = u8::from_str_radix(&trimmed[2..4], 16).ok()?;
    let b = u8::from_str_radix(&trimmed[4..6], 16).ok()?;
    Some((r as f64 / 255.0, g as f64 / 255.0, b as f64 / 255.0))
}

/// Maps the pet's 8 moods + 2 idle actions + pointer spring + blink into an exact Bloub `BloubFace`.
/// Kept pure and platform-independent so every state transition is directly unit-tested.
pub fn pet_bloub_face(anim: &PetAnimState) -> BloubFace {
    let sec = anim.elapsed_ms / 1000.0;
    let idle_sec = anim.idle_elapsed_ms / 1000.0;
    let mood = anim.effective_mood();

    if mood == PetMood::Idle
        && let Some(action) = anim.active_idle_action()
    {
        return match action {
            PetIdleAction::Listening => {
                let motion = listening_motion(idle_sec);
                let base = BloubExpression::Smile.face();
                let beat = motion.beat_pulse;
                let eye = EyeSpec {
                    width: base.eyes[0].width * (0.96 + 0.04 * beat),
                    height: 0.145 + beat * 0.036,
                    bend: 0.095 + beat * 0.025,
                    dy: -0.055 - beat * 0.02,
                    ..base.eyes[0]
                };
                BloubFace {
                    gaze: HeadGaze {
                        yaw: (motion.sway * 18.0).clamp(-22.0, 22.0),
                        pitch: 7.0 + beat * 4.5,
                        roll: motion.sway * -5.5,
                    },
                    gap: base.gap,
                    eyes: [eye, eye],
                }
            }
            PetIdleAction::Sleeping => {
                let motion = sleeping_motion(idle_sec);
                let eye = EyeSpec {
                    width: 0.44,
                    height: 0.118,
                    tilt: 0.0,
                    bend: -0.078,
                    dy: 0.09 - motion.inhale_level * 0.025,
                    oval: 0.0,
                    open: 0.88,
                };
                BloubFace {
                    gaze: HeadGaze {
                        yaw: -4.0,
                        pitch: -11.0 + motion.inhale_level * 2.5,
                        roll: 5.0,
                    },
                    gap: 0.644,
                    eyes: [eye, eye],
                }
            }
        };
    }

    if mood == PetMood::Dnd || (anim.dnd && mood != PetMood::Recording) {
        let eye = EyeSpec {
            width: 0.43,
            height: 0.122,
            tilt: 0.0,
            bend: -0.068,
            dy: 0.105,
            oval: 0.0,
            open: 0.86,
        };
        return BloubFace {
            gaze: HeadGaze {
                yaw: -4.0,
                pitch: -10.0,
                roll: 4.0,
            },
            gap: 0.644,
            eyes: [eye, eye],
        };
    }

    match mood {
        PetMood::Recording => {
            if anim.voice_cancelling {
                let mut face = BloubExpression::Firm.face();
                face.gaze = HeadGaze {
                    yaw: 0.0,
                    pitch: -6.0,
                    roll: 0.0,
                };
                face
            } else {
                let pulse = 0.5 + 0.5 * (sec * 6.5).sin();
                let lvl = anim.voice_level.clamp(0.0, 1.0);
                let eye = EyeSpec {
                    width: 0.275,
                    height: (0.455 + pulse * 0.035 + lvl * 0.065).min(0.56),
                    tilt: 0.0,
                    bend: 0.0,
                    dy: -0.015,
                    oval: 0.34,
                    open: 1.0,
                };
                BloubFace {
                    gaze: HeadGaze {
                        yaw: 14.0 + (sec * 3.1).sin() * 3.0,
                        pitch: 11.0 + lvl * 4.0,
                        roll: -4.5,
                    },
                    gap: 0.575,
                    eyes: [eye, eye],
                }
            }
        }
        PetMood::Recognizing => {
            let mut face = BloubExpression::Curious.face();
            face.gaze = HeadGaze {
                yaw: (sec * 1.8).sin() * 18.0,
                pitch: 13.0 + (sec * 1.1).cos() * 3.5,
                roll: -6.0 + (sec * 1.8).cos() * 4.0,
            };
            face
        }
        PetMood::Approval => {
            if sec < 1.8 {
                let mut face = BloubExpression::Surprise.face();
                face.gaze = HeadGaze {
                    yaw: 0.0,
                    pitch: 8.0,
                    roll: 0.0,
                };
                face
            } else {
                let mut face = BloubExpression::Concern.face();
                face.gaze = HeadGaze {
                    yaw: (sec * 1.6).sin() * 6.0,
                    pitch: 4.0,
                    roll: 0.0,
                };
                face
            }
        }
        PetMood::Error => {
            let mut face = BloubExpression::Concern.face();
            let shake_roll = if sec < 1.2 {
                (sec * 18.0).sin() * 6.0 * (1.0 - sec / 1.2)
            } else {
                0.0
            };
            face.gaze = HeadGaze {
                yaw: 0.0,
                pitch: -14.0,
                roll: shake_roll,
            };
            face
        }
        PetMood::Celebrate => {
            let mut face = BloubExpression::Smile.face();
            face.gaze = HeadGaze {
                yaw: (sec * 4.0).sin() * 10.0,
                pitch: 9.0,
                roll: (sec * 6.5).cos() * 5.0,
            };
            face
        }
        PetMood::Working => {
            let mut face = BloubExpression::Focus.face();
            face.gaze = HeadGaze {
                yaw: (anim.eyes.x * 24.0).clamp(-26.0, 26.0),
                pitch: (-7.0 - (anim.eyes.y - 0.40) * 12.0).clamp(-18.0, 12.0),
                roll: (-anim.eyes.x * 3.0).clamp(-6.0, 6.0),
            };
            face
        }
        PetMood::Dnd | PetMood::Idle => {
            let mut face = anim.appearance.expression.face();
            if let Some(view_gaze) = anim.appearance.view.gaze_override() {
                face.gaze = view_gaze;
            }
            if anim.hover_local.is_some() {
                face.gaze = HeadGaze {
                    yaw: (anim.eyes.x * 26.0).clamp(-28.0, 28.0),
                    pitch: (-anim.eyes.y * 20.0).clamp(-22.0, 22.0),
                    roll: (anim.eyes.x * -4.0).clamp(-8.0, 8.0),
                };
            } else if anim.is_standby_idle() {
                let dx = anim.eyes.x - PET_REST_GAZE_X;
                let dy = anim.eyes.y - PET_REST_GAZE_Y;
                face.gaze = HeadGaze {
                    yaw: (face.gaze.yaw + dx * 22.0).clamp(-28.0, 28.0),
                    pitch: (face.gaze.pitch - dy * 18.0).clamp(-22.0, 22.0),
                    roll: (face.gaze.roll - dx * 4.0).clamp(-12.0, 12.0),
                };
            }

            let standby_blink = if anim.is_standby_idle() && anim.hover_local.is_none() {
                standby_motion(sec).blink
            } else {
                0.0
            };
            let blink = anim.blink_closeness().max(standby_blink).clamp(0.0, 1.0);
            if blink > 1e-3 {
                let open = (1.0 - blink * 0.90).clamp(0.08, 1.0);
                face.eyes[0].open = open;
                face.eyes[1].open = open;
            }
            face
        }
    }
}

#[cfg(target_os = "linux")]
fn draw_bloub_body(cr: &cairo::Context, anim: &PetAnimState, size_px: f64, opacity: f64) {
    let mood = anim.effective_mood();
    let recording = mood == PetMood::Recording;
    let body_rgb = if recording && anim.voice_cancelling {
        (0.84, 0.22, 0.26)
    } else {
        anim.target_bot_rgb.unwrap_or(BLOUB_DEFAULT_RGB)
    };
    let recording_rim = if recording && anim.voice_cancelling {
        Some((1.0, 0.80, 0.78, 0.88))
    } else if recording {
        Some((0.52, 0.92, 1.0, 0.86))
    } else {
        None
    };
    let face = pet_bloub_face(anim);
    let now_sec = if anim.dnd && !recording {
        0.0
    } else {
        anim.elapsed_ms / 1000.0
    };
    draw_bloub_character(
        cr,
        anim.appearance,
        face,
        body_rgb,
        size_px,
        now_sec,
        opacity,
        recording_rim,
    );
}

#[cfg(target_os = "linux")]
pub fn draw_pet(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    width: i32,
    height: i32,
    anim: &PetAnimState,
) {
    // 1. Clear the entire frame to full RGBA transparency.
    cr.save().ok();
    cr.set_operator(cairo::Operator::Source);
    cr.set_source_rgba(0.0, 0.0, 0.0, 0.0);
    cr.rectangle(0.0, 0.0, width as f64, height as f64);
    let _ = cr.fill();
    cr.restore().ok();

    let sec = anim.elapsed_ms / 1000.0;
    let idle_sec = anim.idle_elapsed_ms / 1000.0;
    let mood = anim.effective_mood();
    let idle_action = anim.active_idle_action();
    let opacity = if mood == PetMood::Dnd || (anim.dnd && mood != PetMood::Recording) {
        0.72
    } else {
        1.0
    };

    // Mood & idle-routine motion offsets (body bounce / shake / tilt / non-uniform breathing scale).
    let (mut dx, mut dy, mut tilt_rad, mut scale_x, mut scale_y) = (0.0, 0.0, 0.0, 1.0, 1.0);
    match mood {
        PetMood::Recording => {
            let lvl = anim.voice_level.clamp(0.0, 1.0);
            tilt_rad = (sec * 4.4).sin() * 0.075;
            dy = (sec * 5.6).sin() * 1.8 - 1.5;
            let body_scale = 1.02 + 0.032 * (sec * 6.8).sin() + lvl * 0.045;
            scale_x = body_scale;
            scale_y = body_scale;
        }
        PetMood::Approval => {
            if sec < 1.8 {
                let phase = (sec * 5.0 * PI).sin().abs();
                dy = -phase * 6.0;
            } else {
                dy = -(sec * 2.5).sin().abs() * 2.0;
            }
        }
        PetMood::Error => {
            if sec < 1.2 {
                dx = (sec * 18.0).sin() * 4.0 * (1.0 - sec / 1.2);
            }
        }
        PetMood::Celebrate => {
            let hop = (sec * 6.5).sin().abs();
            dy = -hop * 7.5;
            tilt_rad = (sec * 6.5).cos() * 0.06;
            scale_x = 1.0 - (hop - 0.3) * 0.06;
            scale_y = 1.0 + (hop - 0.3) * 0.07;
        }
        PetMood::Working => {
            dy = (sec * 3.0).sin() * 1.4;
            tilt_rad = (sec * 1.5).sin() * 0.03;
        }
        PetMood::Recognizing => {
            dy = (sec * 2.6).sin() * 1.3;
            tilt_rad = (sec * 1.8).cos() * 0.055;
        }
        PetMood::Dnd => {}
        PetMood::Idle => match idle_action {
            Some(PetIdleAction::Listening) => {
                let pose = listening_motion(idle_sec).pose;
                dx = pose.dx;
                dy = pose.dy;
                tilt_rad = pose.tilt_rad;
                scale_x = pose.scale_x;
                scale_y = pose.scale_y;
            }
            Some(PetIdleAction::Sleeping) => {
                let pose = sleeping_motion(idle_sec).pose;
                dx = pose.dx;
                dy = pose.dy;
                tilt_rad = pose.tilt_rad;
                scale_x = pose.scale_x;
                scale_y = pose.scale_y;
            }
            None if !anim.dnd => {
                let pose = standby_motion(sec).pose;
                dx = pose.dx;
                dy = pose.dy;
                tilt_rad = pose.tilt_rad;
                scale_x = pose.scale_x;
                scale_y = pose.scale_y;
            }
            None => {}
        },
    }

    let cx = PET_ANCHOR_X + dx;
    let cy = PET_ANCHOR_Y + dy;

    // 2. Mood-specific outer halos/rings behind the body.
    match mood {
        PetMood::Approval => {
            let pulse = 0.5 + 0.5 * (sec * 4.5).sin();
            let ring_r = 35.0 + pulse * 7.0;
            cr.save().ok();
            cr.set_source_rgba(0.96, 0.45, 0.14, (0.34 - pulse * 0.16) * opacity);
            cr.set_line_width(3.0);
            cr.arc(cx, cy, ring_r, 0.0, 2.0 * PI);
            let _ = cr.stroke();
            cr.restore().ok();
        }
        PetMood::Recording => {
            let lvl = anim.voice_level.clamp(0.0, 1.0);
            let (rr, rg, rb) = if anim.voice_cancelling {
                (0.92, 0.20, 0.22)
            } else {
                (0.48, 0.26, 0.98)
            };
            let (ar, ag, ab) = if anim.voice_cancelling {
                (1.0, 0.42, 0.36)
            } else {
                (0.22, 0.74, 0.98)
            };
            cr.save().ok();
            // Soft ambient listening aura behind the shark body.
            let aura_r = 46.0 + lvl * 4.0;
            let aura = cairo::RadialGradient::new(cx, cy, 18.0, cx, cy, aura_r);
            aura.add_color_stop_rgba(0.0, rr, rg, rb, (0.32 + lvl * 0.18) * opacity);
            aura.add_color_stop_rgba(0.68, ar, ag, ab, (0.16 + lvl * 0.12) * opacity);
            aura.add_color_stop_rgba(1.0, ar, ag, ab, 0.0);
            let _ = cr.set_source(&aura);
            cr.arc(cx, cy, aura_r, 0.0, 2.0 * PI);
            let _ = cr.fill();

            // Three staggered expanding soundwave ripple rings (vivid even at level=0).
            for i in 0..3 {
                let phase = (sec * 0.85 + i as f64 / 3.0).fract();
                let radius = 31.0 + phase * (16.5 + lvl * 3.5);
                let fade = (1.0 - phase).powf(1.3);
                let alpha = (fade * (0.68 + lvl * 0.24)).clamp(0.0, 0.88) * opacity;
                let mix = phase;
                cr.set_source_rgba(
                    rr + (ar - rr) * mix,
                    rg + (ag - rg) * mix,
                    rb + (ab - rb) * mix,
                    alpha,
                );
                cr.set_line_width(2.6 - phase * 1.1 + lvl * 0.8);
                cr.arc(cx, cy, radius, 0.0, 2.0 * PI);
                let _ = cr.stroke();
            }

            // Symmetric acoustic listening arcs `((  ))` flanking the left & right of the pet.
            cr.set_line_cap(cairo::LineCap::Round);
            for side in [-1.0_f64, 1.0_f64] {
                let base_angle = if side > 0.0 { 0.0 } else { PI };
                for wave in 0..2 {
                    let w_phase = (sec * 2.2 - wave as f64 * 0.45).sin() * 0.5 + 0.5;
                    let r = 38.0 + wave as f64 * 6.5 + w_phase * 2.2 + lvl * 2.0;
                    let span = 0.44 - wave as f64 * 0.06;
                    let alpha = (0.42 + w_phase * 0.44 + lvl * 0.14).clamp(0.25, 0.94) * opacity;
                    cr.set_source_rgba(ar, ag, ab, alpha);
                    cr.set_line_width(2.4 - wave as f64 * 0.4);
                    cr.new_path();
                    cr.arc(cx, cy, r, base_angle - span, base_angle + span);
                    let _ = cr.stroke();
                }
            }
            cr.restore().ok();
        }
        PetMood::Working => {
            let pulse = 0.5 + 0.5 * (sec * 2.8).sin();
            let glow = cairo::RadialGradient::new(cx, cy + 28.0, 2.0, cx, cy + 28.0, 30.0);
            glow.add_color_stop_rgba(0.0, 0.55, 0.36, 0.98, (0.28 + pulse * 0.16) * opacity);
            glow.add_color_stop_rgba(1.0, 0.55, 0.36, 0.98, 0.0);
            let _ = cr.set_source(&glow);
            cr.arc(cx, cy + 28.0, 30.0, 0.0, 2.0 * PI);
            let _ = cr.fill();
        }
        PetMood::Idle if idle_action == Some(PetIdleAction::Listening) => {
            let motion = listening_motion(idle_sec);
            let aura_r = 41.0 + motion.beat_pulse * 4.5;
            cr.save().ok();
            let aura = cairo::RadialGradient::new(cx, cy, 16.0, cx, cy, aura_r);
            aura.add_color_stop_rgba(0.0, 0.36, 0.78, 1.0, (0.14 + motion.beat_pulse * 0.10) * opacity);
            aura.add_color_stop_rgba(0.65, 0.62, 0.48, 0.98, (0.08 + motion.beat_pulse * 0.07) * opacity);
            aura.add_color_stop_rgba(1.0, 0.62, 0.48, 0.98, 0.0);
            let _ = cr.set_source(&aura);
            cr.arc(cx, cy, aura_r, 0.0, 2.0 * PI);
            let _ = cr.fill();
            cr.restore().ok();
        }
        _ => {}
    }

    // 3. Soft contact shadow underneath the jelly shark (grounds idle bounce, sway & breathing squash).
    let (shadow_dx, shadow_scale_x, shadow_alpha) = if mood == PetMood::Idle && !anim.dnd {
        let lift = (-dy).clamp(-4.5, 5.0);
        let sx = (1.0 - lift * 0.032) * (0.5 + 0.5 * scale_x);
        let alpha = (0.30 - lift * 0.018).clamp(0.18, 0.38);
        (dx * 0.45, sx.clamp(0.82, 1.16), alpha)
    } else {
        (0.0, 1.0, 0.30)
    };
    cr.save().ok();
    cr.translate(PET_ANCHOR_X + shadow_dx, PET_ANCHOR_Y + 34.0);
    cr.scale(shadow_scale_x, 0.32);
    let shadow = cairo::RadialGradient::new(0.0, 0.0, 2.0, 0.0, 0.0, 28.0);
    shadow.add_color_stop_rgba(0.0, 0.08, 0.03, 0.22, shadow_alpha * opacity);
    shadow.add_color_stop_rgba(1.0, 0.08, 0.03, 0.22, 0.0);
    let _ = cr.set_source(&shadow);
    cr.arc(0.0, 0.0, 28.0, 0.0, 2.0 * PI);
    let _ = cr.fill();
    cr.restore().ok();

    // 4. Selected Bot’s Bloub character (silhouette + material + projected geometric eyes).
    let body_size = 70.0;
    let unit = body_size / 48.0;
    cr.save().ok();
    cr.translate(cx, cy);
    if tilt_rad.abs() > 1e-4 {
        cr.rotate(tilt_rad);
    }
    cr.scale(scale_x, scale_y);

    draw_bloub_body(cr, anim, PET_BLOUB_SIZE, opacity);

    // Body-anchored idle accessories move and tilt seamlessly with the Bloub silhouette.
    match idle_action {
        Some(PetIdleAction::Listening) => {
            let profile = bloub_profile(anim.appearance.shape);
            let extent = match anim.appearance.material {
                BloubMaterial::Sticker => BLOUB_VIEW_EXTENT * 1.07,
                _ => BLOUB_VIEW_EXTENT,
            };
            let bloub_scale = (PET_BLOUB_SIZE / extent) * profile.zoom;
            let fitted_ear_x = (profile.side_radius() * bloub_scale / unit).clamp(16.2, 20.6);
            cr.save().ok();
            cr.scale(unit, unit);
            cr.translate(-24.0, -25.0);
            draw_headphones(cr, listening_motion(idle_sec), fitted_ear_x, opacity);
            cr.restore().ok();
        }
        Some(PetIdleAction::Sleeping) => {
            cr.save().ok();
            cr.scale(unit, unit);
            cr.translate(-24.0, -25.0);
            draw_sleeping_snore_bubble(cr, sleeping_motion(idle_sec), opacity);
            cr.restore().ok();
        }
        None => {}
    }

    cr.restore().ok();

    // 5b. Idle-routine & celebrate floating particles (in window coordinates).
    match idle_action {
        Some(PetIdleAction::Listening) => {
            draw_music_notes(cr, cx, cy, idle_sec, opacity);
        }
        Some(PetIdleAction::Sleeping) => {
            draw_sleeping_zzz(cr, cx, cy, sleeping_motion(idle_sec), opacity);
        }
        None => {}
    }
    if mood == PetMood::Celebrate {
        draw_celebrate_sparkles(cr, cx, cy, sec, opacity);
    }

    // 6. Recording / listening foreground indicators: top status pill + bottom animated EQ bars.
    if mood == PetMood::Recording {
        draw_listening_overlay(widget, cr, width, height, cx, cy, anim, sec, opacity);
    } else if mood == PetMood::Recognizing {
        // Recognizing mood: three soft animated light dots above the fin.
        for i in 0..3 {
            let phase = ((sec * 3.2 - i as f64 * 0.35).sin() * 0.5 + 0.5).clamp(0.2, 1.0);
            let dot_x = cx + (i as f64 - 1.0) * 9.0;
            let dot_y = cy - 42.0 - phase * 2.5;
            cr.set_source_rgba(0.55, 0.35, 0.98, phase * opacity);
            cr.arc(dot_x, dot_y, 2.6, 0.0, 2.0 * PI);
            let _ = cr.fill();
        }
    }
}

#[cfg(target_os = "linux")]
fn draw_work_status_icon(
    cr: &cairo::Context,
    kind: PetWorkStatusKind,
    cx: f64,
    cy: f64,
    scale: f64,
    rgb: (f64, f64, f64),
    opacity: f64,
) {
    let icon_size = 12.0 * scale;
    let unit = icon_size / 24.0;
    cr.save().ok();
    cr.translate(cx, cy);
    cr.set_source_rgba(rgb.0, rgb.1, rgb.2, opacity);
    cr.set_line_width(1.65 * scale);
    cr.set_line_cap(cairo::LineCap::Round);
    cr.set_line_join(cairo::LineJoin::Round);
    cr.new_path();
    match kind {
        PetWorkStatusKind::Running => {
            // Exact `activity` icon path: M3 12h4l3-6 4 12 3-6h4
            let pts = [(3.0, 12.0), (7.0, 12.0), (10.0, 6.0), (14.0, 18.0), (17.0, 12.0), (21.0, 12.0)];
            for (idx, (px, py)) in pts.iter().enumerate() {
                let x = (*px - 12.0) * unit;
                let y = (*py - 12.0) * unit;
                if idx == 0 {
                    cr.move_to(x, y);
                } else {
                    cr.line_to(x, y);
                }
            }
        }
        PetWorkStatusKind::Unseen => {
            // Exact `check` icon path: M5 12l4 4L19 6
            let pts = [(5.0, 12.0), (9.0, 16.0), (19.0, 6.0)];
            for (idx, (px, py)) in pts.iter().enumerate() {
                let x = (*px - 12.0) * unit;
                let y = (*py - 11.5) * unit;
                if idx == 0 {
                    cr.move_to(x, y);
                } else {
                    cr.line_to(x, y);
                }
            }
        }
    }
    let _ = cr.stroke();
    cr.restore().ok();
}

#[cfg(target_os = "linux")]
#[allow(clippy::too_many_arguments)]
fn draw_work_status_radial_slot(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    cx: f64,
    cy: f64,
    scale: f64,
    kind: PetWorkStatusKind,
    work_status: PetWorkStatus,
    hovered: bool,
    opacity: f64,
) {
    let count = work_status.count_for(kind);
    let (label, active) = format_work_status_count(work_status.available, count);
    let rgb = if hovered {
        BRAND_PURPLE
    } else if active {
        (0.102, 0.102, 0.102)
    } else {
        (0.541, 0.541, 0.529)
    };

    draw_work_status_icon(cr, kind, cx, cy - 5.4 * scale, scale, rgb, opacity);

    let font_spec = if active { "Sans Bold" } else { "Sans" };
    let base_size = if label.len() >= 3 { 8.4 } else { 10.2 };
    let layout = make_pango_layout(widget, &label, font_spec, (base_size * scale).max(6.0));
    let (tw, th) = layout.pixel_size();
    cr.set_source_rgba(rgb.0, rgb.1, rgb.2, opacity);
    cr.move_to(cx - tw as f64 * 0.5, cy + 6.3 * scale - th as f64 * 0.5 - 0.5);
    pangocairo::functions::show_layout(cr, &layout);
}

#[cfg(target_os = "linux")]
#[allow(clippy::too_many_arguments)]
fn draw_listening_overlay(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    width: i32,
    height: i32,
    cx: f64,
    _cy: f64,
    anim: &PetAnimState,
    sec: f64,
    opacity: f64,
) {
    let cancelling = anim.voice_cancelling;
    let lvl = anim.voice_level.clamp(0.0, 1.0);

    // A. Top high-contrast status pill ("聆听中" / "聆听 0:02" / "松手取消").
    let pill_text = if cancelling {
        "松手取消".to_owned()
    } else if anim.voice_elapsed_ms >= 1000 {
        format!("聆听 {}", format_voice_elapsed(anim.voice_elapsed_ms))
    } else {
        "正在聆听".to_owned()
    };
    let layout = make_pango_layout(widget, &pill_text, "Sans Bold", 10.5);
    let (tw, th) = layout.pixel_size();
    let dot_space = 11.0;
    let pad_x = 8.0;
    let pill_h = 20.0;
    let pill_w = (tw as f64 + dot_space + pad_x * 2.0).clamp(64.0, width as f64 - 6.0);
    let pill_x = (cx - pill_w * 0.5).clamp(3.0, (width as f64 - pill_w - 3.0).max(3.0));
    let pill_y = 2.0;

    // Pill shadow.
    draw_rounded_rect_path(cr, pill_x, pill_y + 1.4, pill_w, pill_h, pill_h * 0.5);
    cr.set_source_rgba(0.06, 0.04, 0.14, 0.28 * opacity);
    let _ = cr.fill();

    // Pill fill.
    draw_rounded_rect_path(cr, pill_x, pill_y, pill_w, pill_h, pill_h * 0.5);
    if cancelling {
        cr.set_source_rgba(0.86, 0.16, 0.18, 0.96 * opacity);
    } else {
        let grad = cairo::LinearGradient::new(pill_x, pill_y, pill_x + pill_w, pill_y + pill_h);
        grad.add_color_stop_rgba(0.0, 0.36, 0.15, 0.82, 0.96 * opacity);
        grad.add_color_stop_rgba(1.0, 0.52, 0.22, 0.96, 0.96 * opacity);
        let _ = cr.set_source(&grad);
    }
    let _ = cr.fill_preserve();
    cr.set_source_rgba(1.0, 1.0, 1.0, 0.85 * opacity);
    cr.set_line_width(1.1);
    let _ = cr.stroke();

    // Pulsing live indicator dot inside pill.
    let dot_pulse = 0.55 + 0.45 * (sec * 7.5).sin();
    let dot_x = pill_x + pad_x + 3.2;
    let dot_y = pill_y + pill_h * 0.5;
    if cancelling {
        cr.set_source_rgba(1.0, 0.92, 0.92, opacity);
    } else {
        cr.set_source_rgba(0.32, 0.92, 1.0, dot_pulse * opacity);
    }
    cr.arc(dot_x, dot_y, 2.8 + dot_pulse * 0.6, 0.0, 2.0 * PI);
    let _ = cr.fill();

    cr.set_source_rgba(1.0, 1.0, 1.0, 0.98 * opacity);
    cr.move_to(pill_x + pad_x + dot_space, pill_y + (pill_h - th as f64) * 0.5 - 0.5);
    pangocairo::functions::show_layout(cr, &layout);

    // B. Bottom 5-bar animated audio equalizer pill at the base of the pet.
    let eq_w = 56.0;
    let eq_h = 20.0;
    let eq_x = (cx - eq_w * 0.5).clamp(4.0, (width as f64 - eq_w - 4.0).max(4.0));
    let eq_y = (height as f64 - eq_h - 3.0).max(84.0);
    draw_rounded_rect_path(cr, eq_x, eq_y, eq_w, eq_h, eq_h * 0.5);
    if cancelling {
        cr.set_source_rgba(0.68, 0.12, 0.14, 0.92 * opacity);
    } else {
        cr.set_source_rgba(0.14, 0.08, 0.30, 0.88 * opacity);
    }
    let _ = cr.fill_preserve();
    cr.set_source_rgba(1.0, 1.0, 1.0, 0.65 * opacity);
    cr.set_line_width(1.0);
    let _ = cr.stroke();

    let bar_count = 5usize;
    let bar_w = 3.6;
    let bar_gap = 4.4;
    let total_w = bar_count as f64 * bar_w + (bar_count - 1) as f64 * bar_gap;
    let start_x = eq_x + (eq_w - total_w) * 0.5;
    let mid_y = eq_y + eq_h * 0.5;
    let freqs = [6.2_f64, 8.8, 10.6, 7.9, 5.7];
    let phases = [0.0_f64, 1.1, 2.3, 0.7, 1.9];
    let weights = [0.68_f64, 0.92, 1.0, 0.88, 0.65];

    for i in 0..bar_count {
        let wave = 0.5 + 0.5 * (sec * freqs[i] + phases[i]).sin();
        let norm = (0.28 + wave * 0.52 + lvl * 0.35).clamp(0.22, 1.0) * weights[i];
        let bh = (4.0 + norm * 10.5).clamp(4.0, 14.0);
        let bx = start_x + i as f64 * (bar_w + bar_gap);
        draw_rounded_rect_path(cr, bx, mid_y - bh * 0.5, bar_w, bh, bar_w * 0.5);
        if cancelling {
            cr.set_source_rgba(1.0, 0.86, 0.86, 0.96 * opacity);
        } else if i == 2 {
            cr.set_source_rgba(0.40, 0.92, 1.0, 0.98 * opacity);
        } else {
            cr.set_source_rgba(1.0, 1.0, 1.0, 0.95 * opacity);
        }
        let _ = cr.fill();
    }
}

#[cfg(target_os = "linux")]
fn draw_rounded_rect_path(cr: &cairo::Context, x: f64, y: f64, w: f64, h: f64, r: f64) {
    let radius = r.min(w * 0.5).min(h * 0.5).max(0.0);
    cr.new_path();
    cr.arc(x + w - radius, y + radius, radius, -PI * 0.5, 0.0);
    cr.arc(x + w - radius, y + h - radius, radius, 0.0, PI * 0.5);
    cr.arc(x + radius, y + h - radius, radius, PI * 0.5, PI);
    cr.arc(x + radius, y + radius, radius, PI, PI * 1.5);
    cr.close_path();
}

#[cfg(target_os = "linux")]
fn make_pango_layout(
    widget: &gtk4::DrawingArea,
    text: &str,
    font_spec: &str,
    size_px: f64,
) -> pango::Layout {
    let layout = widget.create_pango_layout(Some(text));
    let mut font = pango::FontDescription::from_string(font_spec);
    font.set_absolute_size(size_px * pango::SCALE as f64);
    layout.set_font_description(Some(&font));
    layout
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BubbleMetrics {
    pub card_width: i32,
    pub card_height: i32,
    pub is_truncated: bool,
    pub expanded: bool,
    pub body_viewport_h: i32,
    pub body_content_h: i32,
    pub max_scroll_y: f64,
}

/// Floating-point rectangle for subpixel-smooth bubble geometry interpolation.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BubbleRectF {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl BubbleRectF {
    pub fn from_rect(r: Rect) -> Self {
        Self {
            x: r.x as f64,
            y: r.y as f64,
            width: r.width as f64,
            height: r.height as f64,
        }
    }

    pub fn right(self) -> f64 {
        self.x + self.width
    }

    pub fn bottom(self) -> f64 {
        self.y + self.height
    }

    pub fn lerp(self, to: Self, t: f64) -> Self {
        let t = t.clamp(0.0, 1.0);
        Self {
            x: self.x + (to.x - self.x) * t,
            y: self.y + (to.y - self.y) * t,
            width: self.width + (to.width - self.width) * t,
            height: self.height + (to.height - self.height) * t,
        }
    }

    pub fn to_rect(self) -> Rect {
        Rect::new(
            self.x.round() as i32,
            self.y.round() as i32,
            self.width.round().max(1.0) as i32,
            self.height.round().max(1.0) as i32,
        )
    }

    pub fn approx_eq(self, other: Self, eps: f64) -> bool {
        (self.x - other.x).abs() <= eps
            && (self.y - other.y).abs() <= eps
            && (self.width - other.width).abs() <= eps
            && (self.height - other.height).abs() <= eps
    }
}

/// Pure cubic ease-out transition state machine for a single bubble card (or overflow pill).
/// Guarantees continuous mid-flight reversal and exact convergence to target with 0 fps idle.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BubbleGeomTransition {
    pub from_rect: BubbleRectF,
    pub to_rect: BubbleRectF,
    pub from_expand: f64,
    pub to_expand: f64,
    pub elapsed_ms: f64,
    pub duration_ms: f64,
}

impl BubbleGeomTransition {
    pub fn settled(rect: BubbleRectF, expand: f64) -> Self {
        let expand = expand.clamp(0.0, 1.0);
        Self {
            from_rect: rect,
            to_rect: rect,
            from_expand: expand,
            to_expand: expand,
            elapsed_ms: 0.0,
            duration_ms: 0.0,
        }
    }

    pub fn start(
        from_rect: BubbleRectF,
        to_rect: BubbleRectF,
        from_expand: f64,
        to_expand: f64,
        duration_ms: f64,
    ) -> Self {
        let from_expand = from_expand.clamp(0.0, 1.0);
        let to_expand = to_expand.clamp(0.0, 1.0);
        let dur = duration_ms.max(0.0);
        if dur <= 0.0 || (from_rect.approx_eq(to_rect, 0.25) && (from_expand - to_expand).abs() < 0.001) {
            return Self::settled(to_rect, to_expand);
        }
        Self {
            from_rect,
            to_rect,
            from_expand,
            to_expand,
            elapsed_ms: 0.0,
            duration_ms: dur,
        }
    }

    pub fn is_active(&self) -> bool {
        self.duration_ms > 0.0 && self.elapsed_ms < self.duration_ms
    }

    pub fn raw_progress(&self) -> f64 {
        if self.duration_ms <= 0.0 {
            1.0
        } else {
            (self.elapsed_ms / self.duration_ms).clamp(0.0, 1.0)
        }
    }

    pub fn eased_progress(&self) -> f64 {
        bubble_ease_out_cubic(self.raw_progress())
    }

    pub fn current_rect(&self) -> BubbleRectF {
        if !self.is_active() {
            self.to_rect
        } else {
            self.from_rect.lerp(self.to_rect, self.eased_progress())
        }
    }

    pub fn current_expand(&self) -> f64 {
        if !self.is_active() {
            self.to_expand
        } else {
            let e = self.eased_progress();
            (self.from_expand + (self.to_expand - self.from_expand) * e).clamp(0.0, 1.0)
        }
    }

    pub fn shift_y(&mut self, dy: f64) {
        self.from_rect.y += dy;
        self.to_rect.y += dy;
    }

    pub fn shift_origin(&mut self, dx: f64, dy: f64) {
        self.from_rect.x += dx;
        self.to_rect.x += dx;
        self.from_rect.y += dy;
        self.to_rect.y += dy;
    }

    /// Advances the transition by `dt_ms`. Returns `true` if still animating.
    pub fn advance(&mut self, dt_ms: f64) -> bool {
        if !self.is_active() {
            return false;
        }
        self.elapsed_ms = (self.elapsed_ms + dt_ms.max(0.0)).min(self.duration_ms);
        if self.elapsed_ms >= self.duration_ms {
            self.from_rect = self.to_rect;
            self.from_expand = self.to_expand;
            self.elapsed_ms = 0.0;
            self.duration_ms = 0.0;
            false
        } else {
            true
        }
    }
}

#[derive(Debug, Clone)]
pub struct BubbleVisualItem {
    pub id: String,
    #[cfg(target_os = "linux")]
    pub bubble: PetBubbleRenderState,
    pub alpha: f64,
    pub current_y: f64,
    pub target_y: f64,
    pub card_rect: Rect,
    pub close_rect: Rect,
    pub has_arrow: bool,
    pub arrow_x: f64,
    pub metrics: BubbleMetrics,
    pub geom: BubbleGeomTransition,
    pub collapse_scroll_y: f64,
    pub exiting: bool,
}

impl BubbleVisualItem {
    pub fn rendered_rect_f(&self) -> BubbleRectF {
        self.geom.current_rect()
    }

    pub fn rendered_rect(&self) -> Rect {
        self.geom.current_rect().to_rect()
    }

    pub fn rendered_close_rect(&self) -> Rect {
        bubble_close_rect_for_card(self.rendered_rect())
    }

    pub fn expand_progress(&self) -> f64 {
        self.geom.current_expand()
    }
}

/// Demand-driven animation controller for the stacked notification bubbles:
/// - Smoothly fades in newly arrived bubbles (`150ms`) and eases existing bubbles + overflow pill
///   into their new layout slots in exact lockstep (`220ms`).
/// - Smoothly eases card height, anchor-locked position, border highlight, and body reveal on
///   expand (`280ms`) and collapse (`220ms`), seamlessly reversing from the live frame if interrupted.
/// - Smoothly fades out removed/expired/folded bubbles (`180ms`) without snapping siblings.
/// - Stops frame scheduling (`needs_anim_timer() == false`) immediately once settled (0 fps idle).
#[derive(Debug, Clone, Default)]
pub struct BubbleStackAnimState {
    pub items: Vec<BubbleVisualItem>,
    pub direction: Option<BubbleDirection>,
    pub last_win_h: Option<i32>,
    pub overflow_pill_geom: Option<BubbleGeomTransition>,
}

impl BubbleStackAnimState {
    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    /// Snapshots an expanded bubble's current scroll offset right before collapse so the body
    /// smoothly glides back to the top instead of snapping scroll to 0 on frame 1.
    pub fn capture_scroll_for_collapse(&mut self, bubble_id: &str, scroll_y: f64) {
        if let Some(item) = self.items.iter_mut().find(|i| i.id == bubble_id && !i.exiting) {
            item.collapse_scroll_y = scroll_y.max(0.0);
        }
    }

    pub fn rendered_overflow_pill_rect(&self, layout: &BubbleStackLayout) -> Option<BubbleRectF> {
        self.overflow_pill_geom
            .map(|g| g.current_rect())
            .or_else(|| layout.overflow_pill_rect.map(BubbleRectF::from_rect))
    }

    /// Hit-tests against the currently rendered card/close rects (checking the hovered/topmost card
    /// first) so clicks during expand/collapse match what is visibly drawn on screen.
    #[cfg(target_os = "linux")]
    pub fn hit_test_rendered(
        &self,
        layout: &BubbleStackLayout,
        bubbles: &[PetBubbleRenderState],
        hovered_bubble_id: Option<&str>,
        px: f64,
        py: f64,
    ) -> BubbleStackHit {
        let test_item = |item: &BubbleVisualItem| -> Option<BubbleStackHit> {
            let idx = layout
                .cards
                .iter()
                .find(|c| bubbles.get(c.index).is_some_and(|b| b.id == item.id))
                .map(|c| c.index)?;
            let rect = item.rendered_rect();
            let close_rect = item.rendered_close_rect();
            if close_rect.contains_point(px, py) {
                return Some(BubbleStackHit::Close(idx));
            }
            if rect.contains_point(px, py) {
                return Some(BubbleStackHit::Card(idx));
            }
            None
        };

        if let Some(hid) = hovered_bubble_id {
            for item in self.items.iter().filter(|i| !i.exiting && i.id == hid) {
                if let Some(hit) = test_item(item) {
                    return hit;
                }
            }
        }
        for item in self
            .items
            .iter()
            .filter(|i| !i.exiting && hovered_bubble_id != Some(i.id.as_str()))
        {
            if let Some(hit) = test_item(item) {
                return hit;
            }
        }
        BubbleStackHit::None
    }

    #[cfg(target_os = "linux")]
    pub fn sync_targets(
        &mut self,
        bubbles: &[PetBubbleRenderState],
        layout: Option<&BubbleStackLayout>,
        metrics_by_index: &[BubbleMetrics],
    ) {
        self.sync_targets_inner(bubbles, layout, metrics_by_index, false);
    }

    /// Syncs bubble animation targets while the pet itself is being dragged or snapped:
    /// shifts existing card origins directly to the new layout so bubbles track the pet
    /// frame-for-frame with zero reflow lag while preserving active fade/expand transitions.
    #[cfg(target_os = "linux")]
    pub fn sync_targets_for_pet_move(
        &mut self,
        bubbles: &[PetBubbleRenderState],
        layout: Option<&BubbleStackLayout>,
        metrics_by_index: &[BubbleMetrics],
    ) {
        self.sync_targets_inner(bubbles, layout, metrics_by_index, true);
    }

    #[cfg(target_os = "linux")]
    fn sync_targets_inner(
        &mut self,
        bubbles: &[PetBubbleRenderState],
        layout: Option<&BubbleStackLayout>,
        metrics_by_index: &[BubbleMetrics],
        snap_positions: bool,
    ) {
        let Some(layout) = layout else {
            let dir = self.direction.unwrap_or(BubbleDirection::Above);
            let exit_drift = match dir {
                BubbleDirection::Above => -10.0,
                BubbleDirection::Below => 10.0,
            };
            self.last_win_h = None;
            self.overflow_pill_geom = None;
            for item in &mut self.items {
                if !item.exiting {
                    let cur_rect = item.geom.current_rect();
                    let cur_expand = item.geom.current_expand();
                    let exit_rect = BubbleRectF {
                        y: cur_rect.y + exit_drift,
                        ..cur_rect
                    };
                    item.exiting = true;
                    item.geom = BubbleGeomTransition::start(
                        cur_rect,
                        exit_rect,
                        cur_expand,
                        cur_expand,
                        BUBBLE_EXIT_ANIM_MS,
                    );
                    item.current_y = cur_rect.y;
                    item.target_y = exit_rect.y;
                }
            }
            self.items.retain(|item| item.alpha > 0.01);
            return;
        };

        let direction_flipped = self.direction.is_some_and(|prev| prev != layout.direction);
        // When the Above overlay canvas grows/shrinks vertically (e.g. pet dragged up/down near the
        // top edge), card coordinates shift by the canvas height delta even though stack order did
        // not change. Compensate immediately so cards stay locked above the pet without lag/clipping.
        if !direction_flipped
            && layout.direction == BubbleDirection::Above
            && let Some(prev_h) = self.last_win_h
            && prev_h != layout.win_h
        {
            let dy = (layout.win_h - prev_h) as f64;
            for item in &mut self.items {
                item.geom.shift_y(dy);
                item.current_y += dy;
                item.target_y += dy;
            }
            if let Some(pill) = self.overflow_pill_geom.as_mut() {
                pill.shift_y(dy);
            }
        }
        self.direction = Some(layout.direction);
        self.last_win_h = Some(layout.win_h);

        let enter_drift = match layout.direction {
            BubbleDirection::Above => 12.0,
            BubbleDirection::Below => -12.0,
        };
        let exit_drift = -enter_drift * 0.85;

        // Pick one shared transition duration across this layout batch so an expanding/collapsing
        // card, every sibling card above it, and the overflow pill glide in exact 1:1 lockstep.
        let mut max_expand_gain = 0.0_f64;
        let mut max_collapse_drop = 0.0_f64;
        for card in &layout.cards {
            let Some(bubble) = bubbles.get(card.index) else {
                continue;
            };
            let target_expand = if metrics_by_index.get(card.index).is_some_and(|m| m.expanded) {
                1.0
            } else {
                0.0
            };
            if let Some(existing) = self.items.iter().find(|item| item.id == bubble.id) {
                let cur_expand = existing.geom.current_expand();
                let delta = target_expand - cur_expand;
                if delta > max_expand_gain {
                    max_expand_gain = delta;
                } else if -delta > max_collapse_drop {
                    max_collapse_drop = -delta;
                }
            }
        }
        let batch_duration_ms = if max_expand_gain > 0.001 {
            (BUBBLE_EXPAND_ANIM_MS * (0.45 + 0.55 * max_expand_gain)).clamp(120.0, BUBBLE_EXPAND_ANIM_MS)
        } else if max_collapse_drop > 0.001 {
            (BUBBLE_COLLAPSE_ANIM_MS * (0.45 + 0.55 * max_collapse_drop))
                .clamp(110.0, BUBBLE_COLLAPSE_ANIM_MS)
        } else {
            BUBBLE_REFLOW_ANIM_MS
        };

        let mut next_active_ids = Vec::with_capacity(layout.cards.len());
        for card in &layout.cards {
            let Some(bubble) = bubbles.get(card.index) else {
                continue;
            };
            let metrics = metrics_by_index.get(card.index).copied().unwrap_or(BubbleMetrics {
                card_width: card.card_rect.width,
                card_height: card.card_rect.height,
                is_truncated: false,
                expanded: false,
                body_viewport_h: 24,
                body_content_h: 24,
                max_scroll_y: 0.0,
            });
            let target_rect = BubbleRectF::from_rect(card.card_rect);
            let target_expand = if metrics.expanded { 1.0 } else { 0.0 };
            next_active_ids.push(bubble.id.clone());

            if let Some(existing) = self.items.iter_mut().find(|item| item.id == bubble.id) {
                let was_exiting = existing.exiting;
                if snap_positions && !was_exiting && !direction_flipped {
                    let dx = target_rect.x - existing.geom.to_rect.x;
                    let dy = target_rect.y - existing.geom.to_rect.y;
                    if dx.abs() > 0.01 || dy.abs() > 0.01 {
                        existing.geom.shift_origin(dx, dy);
                    }
                }
                let target_changed = !existing.geom.to_rect.approx_eq(target_rect, 0.25)
                    || (existing.geom.to_expand - target_expand).abs() >= 0.001;
                if direction_flipped {
                    existing.geom = BubbleGeomTransition::settled(target_rect, target_expand);
                    existing.collapse_scroll_y = 0.0;
                } else if target_changed || was_exiting {
                    let cur_rect = existing.geom.current_rect();
                    let cur_expand = existing.geom.current_expand();
                    if target_expand > cur_expand {
                        existing.collapse_scroll_y = 0.0;
                    }
                    existing.geom = BubbleGeomTransition::start(
                        cur_rect,
                        target_rect,
                        cur_expand,
                        target_expand,
                        batch_duration_ms,
                    );
                }
                existing.bubble = bubble.clone();
                existing.exiting = false;
                existing.current_y = existing.geom.current_rect().y;
                existing.target_y = target_rect.y;
                existing.card_rect = card.card_rect;
                existing.close_rect = card.close_rect;
                existing.has_arrow = card.has_arrow;
                existing.arrow_x = card.arrow_x;
                existing.metrics = metrics;
            } else {
                let from_rect = BubbleRectF {
                    y: target_rect.y + enter_drift,
                    ..target_rect
                };
                let geom = BubbleGeomTransition::start(
                    from_rect,
                    target_rect,
                    target_expand,
                    target_expand,
                    BUBBLE_ENTER_ANIM_MS,
                );
                self.items.push(BubbleVisualItem {
                    id: bubble.id.clone(),
                    bubble: bubble.clone(),
                    alpha: 0.0,
                    current_y: from_rect.y,
                    target_y: target_rect.y,
                    card_rect: card.card_rect,
                    close_rect: card.close_rect,
                    has_arrow: card.has_arrow,
                    arrow_x: card.arrow_x,
                    metrics,
                    geom,
                    collapse_scroll_y: 0.0,
                    exiting: false,
                });
            }
        }

        for item in &mut self.items {
            if !next_active_ids.iter().any(|id| id == &item.id) {
                if direction_flipped {
                    item.alpha = 0.0;
                    item.exiting = true;
                } else if !item.exiting {
                    let cur_rect = item.geom.current_rect();
                    let cur_expand = item.geom.current_expand();
                    let exit_rect = BubbleRectF {
                        y: cur_rect.y + exit_drift,
                        ..cur_rect
                    };
                    item.exiting = true;
                    item.geom = BubbleGeomTransition::start(
                        cur_rect,
                        exit_rect,
                        cur_expand,
                        cur_expand,
                        BUBBLE_EXIT_ANIM_MS,
                    );
                    item.current_y = cur_rect.y;
                    item.target_y = exit_rect.y;
                }
            }
        }

        // Sync overflow pill transition in lockstep with the stack.
        self.overflow_pill_geom = match layout.overflow_pill_rect {
            Some(pill_rect) => {
                let target_pill = BubbleRectF::from_rect(pill_rect);
                match self.overflow_pill_geom {
                    Some(mut prev) if !direction_flipped => {
                        if snap_positions {
                            let dx = target_pill.x - prev.to_rect.x;
                            let dy = target_pill.y - prev.to_rect.y;
                            if dx.abs() > 0.01 || dy.abs() > 0.01 {
                                prev.shift_origin(dx, dy);
                            }
                        }
                        if prev.to_rect.approx_eq(target_pill, 0.25) {
                            Some(prev)
                        } else {
                            Some(BubbleGeomTransition::start(
                                prev.current_rect(),
                                target_pill,
                                0.0,
                                0.0,
                                batch_duration_ms,
                            ))
                        }
                    }
                    _ => Some(BubbleGeomTransition::settled(target_pill, 0.0)),
                }
            }
            None => None,
        };

        // Keep at most 4 exiting ghosts so bursts stay bounded and light.
        let mut exiting_seen = 0usize;
        self.items.retain(|item| {
            if !item.exiting {
                return true;
            }
            if item.alpha <= 0.01 {
                return false;
            }
            exiting_seen += 1;
            exiting_seen <= 4
        });
    }

    pub fn needs_anim_timer(&self) -> bool {
        self.items
            .iter()
            .any(|item| item.exiting || item.alpha < 0.999 || item.geom.is_active())
            || self.overflow_pill_geom.is_some_and(|g| g.is_active())
    }

    /// Advances active enter/expand/collapse/glide and exiting fade-out animations by `dt_ms`.
    /// Returns `true` when additional animation frames are required.
    pub fn advance(&mut self, dt_ms: f64) -> bool {
        let dt = dt_ms.clamp(0.0, 64.0);
        let alpha_in_step = dt / BUBBLE_ENTER_ANIM_MS;
        let alpha_out_step = dt / BUBBLE_EXIT_ANIM_MS;

        for item in &mut self.items {
            if item.exiting {
                item.alpha = (item.alpha - alpha_out_step).max(0.0);
            } else {
                item.alpha = (item.alpha + alpha_in_step).min(1.0);
            }
            item.geom.advance(dt);
            item.current_y = item.geom.current_rect().y;
            if !item.geom.is_active() && item.geom.to_expand <= 0.001 {
                item.collapse_scroll_y = 0.0;
            }
        }

        if let Some(pill) = self.overflow_pill_geom.as_mut() {
            pill.advance(dt);
        }

        self.items.retain(|item| !item.exiting || item.alpha > 0.01);
        self.needs_anim_timer()
    }
}

#[cfg(target_os = "linux")]
fn configure_body_layout(layout: &pango::Layout, max_width_px: i32) {
    layout.set_width(max_width_px.max(60) * pango::SCALE);
    layout.set_wrap(pango::WrapMode::WordChar);
    layout.set_ellipsize(pango::EllipsizeMode::End);
    layout.set_height(-2);
    layout.set_spacing(2 * pango::SCALE);
}

#[cfg(target_os = "linux")]
fn configure_expanded_body_layout(layout: &pango::Layout, max_width_px: i32) {
    layout.set_width(max_width_px.max(80) * pango::SCALE);
    layout.set_wrap(pango::WrapMode::WordChar);
    layout.set_ellipsize(pango::EllipsizeMode::None);
    layout.set_spacing(3 * pango::SCALE);
}

#[cfg(target_os = "linux")]
fn bubble_full_body_text(bubble: &PetBubbleRenderState) -> &str {
    bubble
        .full_body
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&bubble.body)
}

#[cfg(target_os = "linux")]
fn task_reminder_kind(kind: &str) -> Option<PetWorkStatusKind> {
    match kind {
        "task_reminder_running" => Some(PetWorkStatusKind::Running),
        _ => None,
    }
}

/// Measures compact or hover-expanded bubble dimensions, truncation status, and scroll bounds,
/// capping expanded height to `max_expanded_height` so stacked bubbles stay strictly inside the screen.
#[cfg(target_os = "linux")]
pub fn measure_bubble_metrics_bounded(
    widget: &gtk4::DrawingArea,
    bubble: &PetBubbleRenderState,
    hovered: bool,
    work_area: Rect,
    max_expanded_height: i32,
) -> BubbleMetrics {
    if task_reminder_kind(&bubble.kind).is_some() {
        let text_layout = make_pango_layout(widget, &bubble.body, "Sans Bold", 12.2);
        let (tw, _) = text_layout.pixel_size();
        let cue_layout = make_pango_layout(widget, "查看 ›", "Sans", 11.0);
        let (cw, _) = cue_layout.pixel_size();
        let card_w = (12 + 24 + 8 + tw + 10 + cw + 34).clamp(216, BUBBLE_CARD_WIDTH);
        return BubbleMetrics {
            card_width: card_w,
            card_height: 46,
            is_truncated: false,
            expanded: false,
            body_viewport_h: 22,
            body_content_h: 22,
            max_scroll_y: 0.0,
        };
    }

    let pad_left = if bubble.kind == "approval" { 16 } else { 14 };
    let pad_right = 14;
    let header_h = 22;
    let top_pad = 11;
    let gap_header_body = 6;
    let bottom_pad = 12;
    let footer_h = if bubble.more_summary.as_deref().is_some_and(|s| !s.is_empty()) {
        28
    } else {
        0
    };
    let chrome_h = top_pad + header_h + gap_header_body + footer_h + bottom_pad;

    let card_w = bubble_card_width(work_area);
    let body_w = (card_w - pad_left - pad_right).max(80);
    let compact_layout = make_pango_layout(widget, &bubble.body, "Sans", 12.5);
    configure_body_layout(&compact_layout, body_w);
    let (_, compact_body_h) = compact_layout.pixel_size();
    let clamped_compact_body_h = compact_body_h.clamp(16, 42);
    let compact_h = (chrome_h + clamped_compact_body_h).clamp(68, 132);

    let full_text = bubble_full_body_text(bubble);
    let is_truncated = compact_layout.is_ellipsized() || full_text != bubble.body.trim();

    if hovered && is_truncated {
        let max_card_h = max_expanded_height
            .min(bubble_expanded_max_card_height(work_area))
            .max(compact_h);
        let full_layout = make_pango_layout(widget, full_text, "Sans", 12.5);
        configure_expanded_body_layout(&full_layout, body_w);
        let (_, full_body_h) = full_layout.pixel_size();
        let max_body_h = (max_card_h - chrome_h).max(42);
        let viewport_h = full_body_h.clamp(clamped_compact_body_h, max_body_h);
        let card_h = (chrome_h + viewport_h).max(compact_h).min(max_card_h);
        let max_scroll_y = (full_body_h - viewport_h).max(0) as f64;
        return BubbleMetrics {
            card_width: card_w,
            card_height: card_h,
            is_truncated: true,
            expanded: true,
            body_viewport_h: viewport_h,
            body_content_h: full_body_h,
            max_scroll_y,
        };
    }

    BubbleMetrics {
        card_width: card_w,
        card_height: compact_h,
        is_truncated,
        expanded: false,
        body_viewport_h: clamped_compact_body_h,
        body_content_h: clamped_compact_body_h,
        max_scroll_y: 0.0,
    }
}

#[cfg(target_os = "linux")]
fn build_card_bubble_path(
    cr: &cairo::Context,
    card_rect: BubbleRectF,
    direction: BubbleDirection,
    has_arrow: bool,
    arrow_x: f64,
    radius: f64,
) {
    let r = radius.min(card_rect.width * 0.5).min(card_rect.height * 0.5);
    let x = card_rect.x;
    let y = card_rect.y;
    let w = card_rect.width;
    let h = card_rect.height;
    if !has_arrow {
        draw_rounded_rect_path(cr, x, y, w, h, r);
        return;
    }
    let right = x + w;
    let bottom = y + h;
    let arrow_h = BUBBLE_ARROW_SIZE as f64;
    let arrow_half = 7.5;
    let ax = arrow_x.clamp(x + r + arrow_half + 2.0, right - r - arrow_half - 2.0);

    cr.new_path();
    // Top edge (with upward pointer when flipped Below).
    cr.move_to(x + r, y);
    if direction == BubbleDirection::Below {
        cr.line_to(ax - arrow_half, y);
        cr.line_to(ax, y - arrow_h);
        cr.line_to(ax + arrow_half, y);
    }
    cr.line_to(right - r, y);
    cr.arc(right - r, y + r, r, -PI * 0.5, 0.0);
    // Right edge.
    cr.line_to(right, bottom - r);
    cr.arc(right - r, bottom - r, r, 0.0, PI * 0.5);
    // Bottom edge (with downward pointer when Above).
    if direction == BubbleDirection::Above {
        cr.line_to(ax + arrow_half, bottom);
        cr.line_to(ax, bottom + arrow_h);
        cr.line_to(ax - arrow_half, bottom);
    }
    cr.line_to(x + r, bottom);
    cr.arc(x + r, bottom - r, r, PI * 0.5, PI);
    // Left edge.
    cr.line_to(x, y + r);
    cr.arc(x + r, y + r, r, PI, PI * 1.5);
    cr.close_path();
}

#[cfg(target_os = "linux")]
fn kind_pill_palette(kind: &str) -> ((f64, f64, f64), (f64, f64, f64), (f64, f64, f64)) {
    // Returns (bg_rgb, border_rgb, text_rgb).
    match kind {
        "approval" => (
            (0.996, 0.945, 0.780),
            (0.918, 0.451, 0.082),
            (0.706, 0.255, 0.035),
        ),
        "work_failed" => (
            (0.996, 0.886, 0.886),
            (0.863, 0.149, 0.149),
            (0.725, 0.110, 0.110),
        ),
        "work_done" => (
            (0.863, 0.988, 0.906),
            (0.133, 0.655, 0.341),
            (0.082, 0.502, 0.239),
        ),
        "ask" => (
            (0.859, 0.918, 0.996),
            (0.231, 0.510, 0.965),
            (0.114, 0.306, 0.847),
        ),
        _ => (
            (0.945, 0.945, 0.960),
            (0.800, 0.800, 0.840),
            (0.320, 0.320, 0.360),
        ),
    }
}

/// Draws a single notification bubble card (with optional speech-tail arrow, expand progress, and
/// opacity) directly at its subpixel `BubbleRectF` without clearing the underlying canvas.
#[cfg(target_os = "linux")]
#[allow(clippy::too_many_arguments)]
fn draw_bubble_card(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    bubble: &PetBubbleRenderState,
    card_rect: BubbleRectF,
    direction: BubbleDirection,
    has_arrow: bool,
    arrow_x: f64,
    metrics: &BubbleMetrics,
    expand_t: f64,
    close_hovered: bool,
    scroll_y: f64,
    opacity: f64,
) {
    let opacity = opacity.clamp(0.0, 1.0);
    if opacity <= 0.01 {
        return;
    }
    let expand_t = expand_t.clamp(0.0, 1.0);
    let close_x = card_rect.right() - 30.0;
    let close_y = if card_rect.height <= 54.0 {
        card_rect.y + ((card_rect.height - 24.0) * 0.5).max(4.0)
    } else {
        card_rect.y + 6.0
    };
    let close_cx = close_x + 12.0;
    let close_cy = close_y + 12.0;

    if let Some(rem_kind) = task_reminder_kind(&bubble.kind) {
        draw_task_reminder_bubble_card(
            widget,
            cr,
            bubble,
            rem_kind,
            card_rect,
            close_x,
            close_cx,
            close_cy,
            direction,
            has_arrow,
            arrow_x,
            close_hovered,
            opacity,
        );
        return;
    }

    let is_approval = bubble.kind == "approval";
    let is_failed = bubble.kind == "work_failed";
    let radius = 14.0;
    let card_bg = if is_approval {
        (0.998, 0.986, 0.952)
    } else {
        (0.996, 0.996, 0.998)
    };

    // 1. Soft layered drop shadow underneath the card contour (gently deepens as card expands).
    let shadow_lift = 1.0 + 0.22 * expand_t;
    let shadow_boost = 1.0 + 0.18 * expand_t;
    for (dy, alpha) in [(3.5, 0.09), (1.8, 0.11)] {
        cr.save().ok();
        cr.translate(0.0, dy * shadow_lift);
        build_card_bubble_path(cr, card_rect, direction, has_arrow, arrow_x, radius);
        if is_approval {
            cr.set_source_rgba(0.45, 0.20, 0.02, alpha * 1.2 * shadow_boost * opacity);
        } else {
            cr.set_source_rgba(0.06, 0.05, 0.12, alpha * shadow_boost * opacity);
        }
        let _ = cr.fill();
        cr.restore().ok();
    }

    // 2. Card fill + optional left accent stripe for approval bubbles.
    build_card_bubble_path(cr, card_rect, direction, has_arrow, arrow_x, radius);
    if is_approval {
        cr.set_source_rgba(card_bg.0, card_bg.1, card_bg.2, 0.985 * opacity);
    } else {
        cr.set_source_rgba(card_bg.0, card_bg.1, card_bg.2, 0.975 * opacity);
    }
    let _ = cr.fill();

    if is_approval {
        cr.save().ok();
        build_card_bubble_path(cr, card_rect, direction, has_arrow, arrow_x, radius);
        cr.clip();
        cr.set_source_rgba(0.92, 0.42, 0.06, 0.95 * opacity);
        cr.rectangle(card_rect.x, card_rect.y, 4.5, card_rect.height);
        let _ = cr.fill();
        cr.restore().ok();
    }

    // Crisp outer border smoothly easing into expanded highlight.
    build_card_bubble_path(cr, card_rect, direction, has_arrow, arrow_x, radius);
    if is_approval {
        cr.set_source_rgba(0.918, 0.420, 0.060, (0.90 + 0.08 * expand_t) * opacity);
        cr.set_line_width(1.8 + 0.2 * expand_t);
    } else if is_failed {
        cr.set_source_rgba(0.863, 0.180, 0.180, (0.50 + 0.22 * expand_t) * opacity);
        cr.set_line_width(1.2 + 0.3 * expand_t);
    } else {
        let br = 0.10 + (BRAND_PURPLE.0 - 0.10) * expand_t;
        let bg = 0.10 + (BRAND_PURPLE.1 - 0.10) * expand_t;
        let bb = 0.16 + (BRAND_PURPLE.2 - 0.16) * expand_t;
        let ba = 0.13 + (0.36 - 0.13) * expand_t;
        cr.set_source_rgba(br, bg, bb, ba * opacity);
        cr.set_line_width(1.0 + 0.4 * expand_t);
    }
    let _ = cr.stroke();

    // 3. Header row: Bot color dot + Bot name (+k) + category pill + close × button.
    let card_x = card_rect.x;
    let card_y = card_rect.y;
    let card_w = card_rect.width;
    let pad_left = if is_approval { 16.0 } else { 14.0 };
    let header_cy = card_y + 21.0;

    let (br, bg, bb) = parse_hex_rgb(&bubble.bot_color).unwrap_or(BRAND_PURPLE);
    cr.set_source_rgba(br, bg, bb, opacity);
    cr.arc(card_x + pad_left + 4.0, header_cy, 4.2, 0.0, 2.0 * PI);
    let _ = cr.fill();

    if close_hovered {
        cr.set_source_rgba(0.10, 0.10, 0.16, 0.08 * opacity);
        cr.arc(close_cx, close_cy, 10.0, 0.0, 2.0 * PI);
        let _ = cr.fill();
    }
    cr.set_source_rgba(0.42, 0.42, 0.48, if close_hovered { 0.95 } else { 0.72 } * opacity);
    cr.set_line_width(1.5);
    cr.set_line_cap(cairo::LineCap::Round);
    let d = 3.8;
    cr.move_to(close_cx - d, close_cy - d);
    cr.line_to(close_cx + d, close_cy + d);
    cr.move_to(close_cx + d, close_cy - d);
    cr.line_to(close_cx - d, close_cy + d);
    let _ = cr.stroke();

    let mut right_limit = close_x - 6.0;

    if let Some(tag) = bubble.badge_label.as_deref().filter(|s| !s.is_empty()) {
        let tag_layout = make_pango_layout(widget, tag, "Sans Bold", 10.5);
        let max_tag_w = 132;
        tag_layout.set_width(max_tag_w * pango::SCALE);
        tag_layout.set_ellipsize(pango::EllipsizeMode::End);
        let (tw, th) = tag_layout.pixel_size();
        let pill_w = (tw as f64 + 12.0).min(144.0);
        let pill_h = (th as f64 + 5.0).max(18.0);
        let pill_x = right_limit - pill_w;
        let pill_y = header_cy - pill_h * 0.5;
        let (fill_rgb, border_rgb, text_rgb) = kind_pill_palette(&bubble.kind);

        draw_rounded_rect_path(cr, pill_x, pill_y, pill_w, pill_h, pill_h * 0.5);
        cr.set_source_rgba(fill_rgb.0, fill_rgb.1, fill_rgb.2, opacity);
        let _ = cr.fill_preserve();
        cr.set_source_rgba(
            border_rgb.0,
            border_rgb.1,
            border_rgb.2,
            if is_approval { 0.72 } else { 0.42 } * opacity,
        );
        cr.set_line_width(0.9);
        let _ = cr.stroke();

        cr.set_source_rgba(text_rgb.0, text_rgb.1, text_rgb.2, opacity);
        cr.move_to(pill_x + (pill_w - tw as f64) * 0.5, pill_y + (pill_h - th as f64) * 0.5 - 0.5);
        pangocairo::functions::show_layout(cr, &tag_layout);

        right_limit = pill_x - 6.0;
    }

    let name_text = if bubble.count > 1 {
        format!("{} (+{})", bubble.bot_name, bubble.count - 1)
    } else {
        bubble.bot_name.clone()
    };
    let name_x = card_x + pad_left + 14.0;
    let name_max_w = (right_limit - name_x).max(40.0) as i32;
    let name_layout = make_pango_layout(widget, &name_text, "Sans Bold", 12.5);
    name_layout.set_width(name_max_w * pango::SCALE);
    name_layout.set_ellipsize(pango::EllipsizeMode::End);
    let (_, name_h) = name_layout.pixel_size();
    cr.set_source_rgba(0.10, 0.10, 0.13, opacity);
    cr.move_to(name_x, header_cy - name_h as f64 * 0.5 - 0.5);
    pangocairo::functions::show_layout(cr, &name_layout);

    // 4. Body text: smooth clipped viewport reveal & crossfade between compact 2-line and full wrapped text.
    let body_x = card_x + pad_left;
    let body_y = card_y + 37.0;
    let body_w = (card_w - pad_left - 14.0).max(80.0) as i32;
    let footer_h = if bubble.more_summary.as_deref().is_some_and(|s| !s.is_empty()) {
        28.0
    } else {
        0.0
    };
    let chrome_h = 11.0 + 22.0 + 6.0 + footer_h + 12.0;
    let live_viewport_h = (card_rect.height - chrome_h).max(16.0);
    let body_rgb = (
        0.22 + (0.16 - 0.22) * expand_t,
        0.22 + (0.16 - 0.22) * expand_t,
        0.27 + (0.21 - 0.27) * expand_t,
    );
    let body_alpha = (0.96 + (0.98 - 0.96) * expand_t) * opacity;

    let body_h_for_footer: f64;
    if expand_t <= 0.001 {
        let body_layout = make_pango_layout(widget, &bubble.body, "Sans", 12.5);
        configure_body_layout(&body_layout, body_w);
        let (_, body_h) = body_layout.pixel_size();
        cr.set_source_rgba(body_rgb.0, body_rgb.1, body_rgb.2, body_alpha);
        cr.move_to(body_x, body_y);
        pangocairo::functions::show_layout(cr, &body_layout);
        body_h_for_footer = body_h.clamp(16, 42) as f64;
    } else if expand_t >= 0.999 {
        let full_text = bubble_full_body_text(bubble);
        let body_layout = make_pango_layout(widget, full_text, "Sans", 12.5);
        configure_expanded_body_layout(&body_layout, body_w);
        let clamped_scroll = scroll_y.clamp(0.0, metrics.max_scroll_y);
        let viewport_h = metrics.body_viewport_h as f64;

        cr.save().ok();
        cr.rectangle(body_x - 1.0, body_y - 1.0, body_w as f64 + 2.0, viewport_h + 2.0);
        cr.clip();
        cr.set_source_rgba(body_rgb.0, body_rgb.1, body_rgb.2, body_alpha);
        cr.move_to(body_x, body_y - clamped_scroll);
        pangocairo::functions::show_layout(cr, &body_layout);
        cr.restore().ok();

        if metrics.max_scroll_y > 0.5 && metrics.body_content_h > 0 {
            let track_x = card_x + card_w - 7.5;
            let track_h = viewport_h.max(24.0);
            let thumb_h = ((viewport_h / metrics.body_content_h as f64) * track_h).clamp(20.0, track_h);
            let thumb_y = body_y + (clamped_scroll / metrics.max_scroll_y) * (track_h - thumb_h);
            draw_rounded_rect_path(cr, track_x, thumb_y, 3.0, thumb_h, 1.5);
            cr.set_source_rgba(0.32, 0.30, 0.42, 0.32 * opacity);
            let _ = cr.fill();
        }
        body_h_for_footer = viewport_h;
    } else {
        // Brief sequential handoff avoids double-text ghosting when compact summary wording differs
        // from full_body, while keeping the growing/shrinking viewport smooth and legible.
        let compact_alpha = (1.0 - (expand_t / 0.16).clamp(0.0, 1.0)) * body_alpha;
        let full_factor = ((expand_t - 0.12) / 0.22).clamp(0.0, 1.0);
        let full_alpha = full_factor * body_alpha;
        let full_text = bubble_full_body_text(bubble);
        let full_layout = make_pango_layout(widget, full_text, "Sans", 12.5);
        configure_expanded_body_layout(&full_layout, body_w);
        let (_, full_body_h) = full_layout.pixel_size();
        let max_live_scroll = (full_body_h as f64 - live_viewport_h).max(0.0);
        let clamped_scroll = scroll_y.clamp(0.0, max_live_scroll);

        cr.save().ok();
        cr.rectangle(body_x - 1.0, body_y - 1.0, body_w as f64 + 2.0, live_viewport_h + 2.0);
        cr.clip();

        if compact_alpha > 0.01 {
            let compact_layout = make_pango_layout(widget, &bubble.body, "Sans", 12.5);
            configure_body_layout(&compact_layout, body_w);
            cr.set_source_rgba(body_rgb.0, body_rgb.1, body_rgb.2, compact_alpha);
            cr.move_to(body_x, body_y);
            pangocairo::functions::show_layout(cr, &compact_layout);
        }

        if full_alpha > 0.01 {
            cr.set_source_rgba(body_rgb.0, body_rgb.1, body_rgb.2, full_alpha);
            cr.move_to(body_x, body_y - clamped_scroll);
            pangocairo::functions::show_layout(cr, &full_layout);

            // Soft bottom reveal veil while height is still growing/retracting so newly exposed lines
            // glide in cleanly instead of hard-clipping mid-glyph.
            if (full_body_h as f64 - clamped_scroll) > live_viewport_h + 1.0 && live_viewport_h > 22.0 {
                let veil_strength = ((1.0 - expand_t) / 0.22).clamp(0.0, 1.0) * full_factor * opacity;
                if veil_strength > 0.02 {
                    let veil_h = 14.0_f64.min(live_viewport_h * 0.35);
                    let veil_top = body_y + live_viewport_h - veil_h;
                    let grad = cairo::LinearGradient::new(0.0, veil_top, 0.0, body_y + live_viewport_h + 1.0);
                    grad.add_color_stop_rgba(0.0, card_bg.0, card_bg.1, card_bg.2, 0.0);
                    grad.add_color_stop_rgba(1.0, card_bg.0, card_bg.1, card_bg.2, 0.90 * veil_strength);
                    let _ = cr.set_source(&grad);
                    cr.rectangle(body_x - 1.0, veil_top, body_w as f64 + 2.0, veil_h + 2.0);
                    let _ = cr.fill();
                }
            }
        }
        cr.restore().ok();

        let scrollbar_fade = ((expand_t - 0.55) / 0.45).clamp(0.0, 1.0);
        if scrollbar_fade > 0.01 && metrics.max_scroll_y > 0.5 && metrics.body_content_h > 0 {
            let track_x = card_x + card_w - 7.5;
            let track_h = live_viewport_h.max(24.0);
            let thumb_h = ((live_viewport_h / metrics.body_content_h as f64) * track_h).clamp(20.0, track_h);
            let scroll_ratio = (clamped_scroll / metrics.max_scroll_y).clamp(0.0, 1.0);
            let thumb_y = body_y + scroll_ratio * (track_h - thumb_h);
            draw_rounded_rect_path(cr, track_x, thumb_y, 3.0, thumb_h, 1.5);
            cr.set_source_rgba(0.32, 0.30, 0.42, 0.32 * scrollbar_fade * opacity);
            let _ = cr.fill();
        }
        body_h_for_footer = live_viewport_h;
    }

    // 5. Optional legacy footer if present on a single card.
    if let Some(summary) = bubble.more_summary.as_deref().filter(|s| !s.is_empty()) {
        let div_y = (body_y + body_h_for_footer + 8.0)
            .min(card_rect.bottom() - 24.0);
        cr.set_source_rgba(0.10, 0.10, 0.16, 0.08 * opacity);
        cr.set_line_width(1.0);
        cr.move_to(body_x, div_y);
        cr.line_to(card_x + card_w - 14.0, div_y);
        let _ = cr.stroke();

        let foot_layout = make_pango_layout(widget, summary, "Sans", 11.0);
        foot_layout.set_width(body_w * pango::SCALE);
        foot_layout.set_ellipsize(pango::EllipsizeMode::End);
        cr.set_source_rgba(0.45, 0.45, 0.52, 0.95 * opacity);
        cr.move_to(body_x, div_y + 5.0);
        pangocairo::functions::show_layout(cr, &foot_layout);
    }
}

#[cfg(target_os = "linux")]
#[allow(clippy::too_many_arguments)]
fn draw_task_reminder_bubble_card(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    bubble: &PetBubbleRenderState,
    kind: PetWorkStatusKind,
    card_rect: BubbleRectF,
    close_x: f64,
    close_cx: f64,
    close_cy: f64,
    direction: BubbleDirection,
    has_arrow: bool,
    arrow_x: f64,
    close_hovered: bool,
    opacity: f64,
) {
    let radius = 14.0;
    let is_running = kind == PetWorkStatusKind::Running;
    let accent = if is_running {
        BRAND_PURPLE
    } else {
        (0.063, 0.588, 0.408)
    };

    // Soft drop shadow.
    for (dy, alpha) in [(3.0, 0.08), (1.4, 0.10)] {
        cr.save().ok();
        cr.translate(0.0, dy);
        build_card_bubble_path(cr, card_rect, direction, has_arrow, arrow_x, radius);
        cr.set_source_rgba(0.06, 0.05, 0.12, alpha * opacity);
        let _ = cr.fill();
        cr.restore().ok();
    }

    // Crisp frosted light pill background + subtle accent border.
    build_card_bubble_path(cr, card_rect, direction, has_arrow, arrow_x, radius);
    if is_running {
        cr.set_source_rgba(0.992, 0.988, 1.0, 0.98 * opacity);
    } else {
        cr.set_source_rgba(0.980, 0.998, 0.990, 0.98 * opacity);
    }
    let _ = cr.fill_preserve();
    cr.set_source_rgba(accent.0, accent.1, accent.2, 0.32 * opacity);
    cr.set_line_width(1.2);
    let _ = cr.stroke();

    let card_x = card_rect.x;
    let card_cy = card_rect.y + card_rect.height * 0.5;

    // Left circular icon badge.
    let icon_cx = card_x + 22.0;
    cr.set_source_rgba(accent.0, accent.1, accent.2, 0.13 * opacity);
    cr.arc(icon_cx, card_cy, 11.5, 0.0, 2.0 * PI);
    let _ = cr.fill();
    draw_work_status_icon(cr, kind, icon_cx, card_cy, 1.0, accent, opacity);

    // Close × button on far right.
    if close_hovered {
        cr.set_source_rgba(0.10, 0.10, 0.16, 0.08 * opacity);
        cr.arc(close_cx, close_cy, 9.5, 0.0, 2.0 * PI);
        let _ = cr.fill();
    }
    cr.set_source_rgba(0.45, 0.45, 0.52, if close_hovered { 0.95 } else { 0.68 } * opacity);
    cr.set_line_width(1.45);
    cr.set_line_cap(cairo::LineCap::Round);
    let d = 3.5;
    cr.move_to(close_cx - d, close_cy - d);
    cr.line_to(close_cx + d, close_cy + d);
    cr.move_to(close_cx + d, close_cy - d);
    cr.line_to(close_cx - d, close_cy + d);
    let _ = cr.stroke();

    // Subtle "查看 ›" clickable cue.
    let cue_layout = make_pango_layout(widget, "查看 ›", "Sans", 11.0);
    let (cw, ch) = cue_layout.pixel_size();
    let cue_x = close_x - cw as f64 - 4.0;
    cr.set_source_rgba(accent.0, accent.1, accent.2, 0.92 * opacity);
    cr.move_to(cue_x, card_cy - ch as f64 * 0.5 - 0.5);
    pangocairo::functions::show_layout(cr, &cue_layout);

    // Concise bold reminder text.
    let text_x = icon_cx + 18.0;
    let max_text_w = (cue_x - text_x - 6.0).max(60.0) as i32;
    let text_layout = make_pango_layout(widget, &bubble.body, "Sans Bold", 12.2);
    text_layout.set_width(max_text_w * pango::SCALE);
    text_layout.set_ellipsize(pango::EllipsizeMode::End);
    let (_, th) = text_layout.pixel_size();
    cr.set_source_rgba(0.11, 0.11, 0.16, opacity);
    cr.move_to(text_x, card_cy - th as f64 * 0.5 - 0.5);
    pangocairo::functions::show_layout(cr, &text_layout);
}

#[cfg(target_os = "linux")]
fn draw_overflow_pill(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    pill_rect: BubbleRectF,
    text: &str,
    opacity: f64,
) {
    let opacity = opacity.clamp(0.0, 1.0);
    if opacity <= 0.01 {
        return;
    }
    let x = pill_rect.x;
    let y = pill_rect.y;
    let w = pill_rect.width;
    let h = pill_rect.height;
    let r = h * 0.5;

    // Subtle stacked shadow.
    draw_rounded_rect_path(cr, x, y + 1.6, w, h, r);
    cr.set_source_rgba(0.06, 0.05, 0.14, 0.10 * opacity);
    let _ = cr.fill();

    // Frosted neutral capsule.
    draw_rounded_rect_path(cr, x, y, w, h, r);
    cr.set_source_rgba(0.968, 0.968, 0.985, 0.95 * opacity);
    let _ = cr.fill_preserve();
    cr.set_source_rgba(0.10, 0.10, 0.18, 0.13 * opacity);
    cr.set_line_width(1.0);
    let _ = cr.stroke();

    // Small stacked-layer dots icon on the left.
    cr.set_source_rgba(BRAND_PURPLE.0, BRAND_PURPLE.1, BRAND_PURPLE.2, 0.72 * opacity);
    cr.arc(x + 13.0, y + h * 0.5, 2.6, 0.0, 2.0 * PI);
    let _ = cr.fill();

    let text_x = x + 22.0;
    let max_w = (w - 34.0).max(60.0) as i32;
    let layout = make_pango_layout(widget, text, "Sans", 11.0);
    layout.set_width(max_w * pango::SCALE);
    layout.set_ellipsize(pango::EllipsizeMode::End);
    let (_, th) = layout.pixel_size();
    cr.set_source_rgba(0.36, 0.36, 0.44, 0.96 * opacity);
    cr.move_to(text_x, y + (h - th as f64) * 0.5 - 0.5);
    pangocairo::functions::show_layout(cr, &layout);
}

/// Formats the folded-overflow summary pill text, combining queue overflow and any vertical-space
/// clipping on tight monitors.
pub fn format_stack_overflow_pill_text(
    overflow_count: u32,
    overflow_summary: Option<&str>,
    clipped_hidden_count: usize,
) -> Option<String> {
    let total = overflow_count as usize + clipped_hidden_count;
    if total == 0 {
        return None;
    }
    if clipped_hidden_count == 0
        && let Some(summary) = overflow_summary.map(str::trim).filter(|s| !s.is_empty())
    {
        return Some(summary.to_owned());
    }
    Some(format!("还有 {total} 条更早通知"))
}

/// Draws the full stacked notification overlay (exiting ghosts underneath, active cards smoothly
/// gliding & fading on top, plus optional folded overflow pill at the outer end of the stack).
#[cfg(target_os = "linux")]
#[allow(clippy::too_many_arguments)]
pub fn draw_bubble_stack(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    width: i32,
    height: i32,
    anim: &BubbleStackAnimState,
    layout: Option<&BubbleStackLayout>,
    hovered_bubble_id: Option<&str>,
    hovered_close_bubble_id: Option<&str>,
    hovered_scroll_y: f64,
    overflow_count: u32,
    overflow_summary: Option<&str>,
) {
    // 1. Clear full RGBA frame to transparent.
    cr.save().ok();
    cr.set_operator(cairo::Operator::Source);
    cr.set_source_rgba(0.0, 0.0, 0.0, 0.0);
    cr.rectangle(0.0, 0.0, width as f64, height as f64);
    let _ = cr.fill();
    cr.restore().ok();

    let direction = layout
        .map(|l| l.direction)
        .or(anim.direction)
        .unwrap_or(BubbleDirection::Above);

    // 2. Draw fading-out exiting ghosts underneath active cards.
    for item in anim.items.iter().filter(|i| i.exiting) {
        let render_rect = item.rendered_rect_f();
        draw_bubble_card(
            widget,
            cr,
            &item.bubble,
            render_rect,
            direction,
            item.has_arrow,
            item.arrow_x,
            &item.metrics,
            item.expand_progress(),
            false,
            item.collapse_scroll_y * item.expand_progress(),
            item.alpha,
        );
    }

    // 3. Draw active stacked cards (non-hovered first, hovered/expanded last so its shadow & border sit crisply on top).
    let draw_active_item = |item: &BubbleVisualItem| {
        let render_rect = item.rendered_rect_f();
        let expand_t = item.expand_progress();
        let is_hovered = hovered_bubble_id.is_some_and(|id| id == item.id);
        let close_hovered = hovered_close_bubble_id.is_some_and(|id| id == item.id);
        let scroll = if is_hovered {
            hovered_scroll_y
        } else {
            item.collapse_scroll_y * expand_t
        };
        draw_bubble_card(
            widget,
            cr,
            &item.bubble,
            render_rect,
            direction,
            item.has_arrow,
            item.arrow_x,
            &item.metrics,
            expand_t,
            close_hovered,
            scroll,
            item.alpha,
        );
    };

    for item in anim
        .items
        .iter()
        .filter(|i| !i.exiting && hovered_bubble_id != Some(i.id.as_str()))
    {
        draw_active_item(item);
    }
    for item in anim
        .items
        .iter()
        .filter(|i| !i.exiting && hovered_bubble_id == Some(i.id.as_str()))
    {
        draw_active_item(item);
    }

    // 4. Draw compact folded overflow pill at the outer end of the stack when earlier items are collapsed.
    if let Some(layout) = layout
        && let Some(pill_rect) = anim.rendered_overflow_pill_rect(layout)
        && let Some(pill_text) =
            format_stack_overflow_pill_text(overflow_count, overflow_summary, layout.clipped_hidden_count)
    {
        let pill_alpha = anim
            .items
            .iter()
            .filter(|i| !i.exiting)
            .map(|i| i.alpha)
            .fold(0.0_f64, f64::max);
        draw_overflow_pill(widget, cr, pill_rect, &pill_text, pill_alpha);
    }
}

pub fn first_display_char(name: &str) -> String {
    name.trim()
        .chars()
        .next()
        .map(|c| c.to_uppercase().to_string())
        .unwrap_or_else(|| "B".to_owned())
}

#[cfg(target_os = "linux")]
fn draw_mic_icon(cr: &cairo::Context, cx: f64, cy: f64, scale: f64, hovered: bool, active: bool, opacity: f64) {
    cr.save().ok();
    cr.translate(cx, cy);
    cr.scale(scale, scale);
    let (r, g, b) = if active {
        (1.0, 1.0, 1.0)
    } else if hovered {
        BRAND_PURPLE
    } else {
        (0.42, 0.39, 0.52)
    };
    cr.set_source_rgba(r, g, b, opacity);
    cr.set_line_width(1.7);
    cr.set_line_cap(cairo::LineCap::Round);
    cr.set_line_join(cairo::LineJoin::Round);

    // Microphone capsule.
    draw_rounded_rect_path(cr, -3.2, -8.0, 6.4, 10.2, 3.2);
    let _ = cr.stroke();

    // U-shaped stand arc.
    cr.new_path();
    cr.arc(0.0, -0.8, 6.0, 0.12 * PI, 0.88 * PI);
    let _ = cr.stroke();

    // Stem + base.
    cr.move_to(0.0, 5.2);
    cr.line_to(0.0, 8.2);
    cr.move_to(-3.8, 8.2);
    cr.line_to(3.8, 8.2);
    let _ = cr.stroke();
    cr.restore().ok();
}

#[cfg(target_os = "linux")]
fn draw_quick_input_icon(cr: &cairo::Context, cx: f64, cy: f64, scale: f64, hovered: bool, opacity: f64) {
    cr.save().ok();
    cr.translate(cx, cy);
    cr.scale(scale, scale);
    let (r, g, b) = if hovered { BRAND_PURPLE } else { (0.24, 0.22, 0.34) };
    cr.set_source_rgba(r, g, b, opacity);
    cr.set_line_width(1.7);
    cr.set_line_cap(cairo::LineCap::Round);
    cr.set_line_join(cairo::LineJoin::Round);

    // Compact keyboard / quick-compose card outline.
    draw_rounded_rect_path(cr, -8.5, -5.8, 17.0, 11.6, 3.0);
    let _ = cr.stroke();

    // Top key dots & bottom spacebar line.
    for kx in [-4.8, -1.6, 1.6, 4.8] {
        cr.move_to(kx, -2.0);
        cr.line_to(kx + 0.01, -2.0);
    }
    cr.move_to(-4.2, 2.2);
    cr.line_to(4.2, 2.2);
    let _ = cr.stroke();
    cr.restore().ok();
}

#[cfg(target_os = "linux")]
fn draw_bot_switch_icon(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    cx: f64,
    cy: f64,
    scale: f64,
    bot_name: &str,
    bot_color: Option<&str>,
    opacity: f64,
) {
    let (r, g, b) = bot_color.and_then(parse_hex_rgb).unwrap_or(BLOUB_DEFAULT_RGB);
    let badge_r = 12.6 * scale;
    cr.set_source_rgba(r, g, b, opacity);
    cr.arc(cx, cy, badge_r, 0.0, 2.0 * PI);
    let _ = cr.fill();

    let glyph = first_display_char(bot_name);
    let layout = make_pango_layout(widget, &glyph, "Sans Bold", (11.5 * scale).max(7.0));
    let (tw, th) = layout.pixel_size();
    let (ir, ig, ib) = bloub_eye_color((r, g, b));
    cr.set_source_rgba(ir, ig, ib, opacity);
    cr.move_to(cx - tw as f64 * 0.5, cy - th as f64 * 0.5 - 0.5);
    pangocairo::functions::show_layout(cr, &layout);
}

#[cfg(target_os = "linux")]
#[allow(clippy::too_many_arguments)]
fn draw_radial_tooltip(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    layout_geom: &RadialMenuLayout,
    slot_x: f64,
    slot_y: f64,
    text: &str,
    bg_rgb: (f64, f64, f64),
    opacity: f64,
) {
    let layout = make_pango_layout(widget, text, "Sans", 11.5);
    let (tw, th) = layout.pixel_size();
    let pad_x = 10.0;
    let pad_y = 5.0;
    let pill_w = tw as f64 + pad_x * 2.0;
    let pill_h = (th as f64 + pad_y * 2.0).max(24.0);
    let pill = compute_radial_tooltip_rect(layout_geom, slot_x, slot_y, pill_w, pill_h);
    let px = pill.x as f64;
    let py = pill.y as f64;

    draw_rounded_rect_path(cr, px, py + 1.5, pill_w, pill_h, 8.0);
    cr.set_source_rgba(0.05, 0.05, 0.10, 0.18 * opacity);
    let _ = cr.fill();

    draw_rounded_rect_path(cr, px, py, pill_w, pill_h, 8.0);
    cr.set_source_rgba(bg_rgb.0, bg_rgb.1, bg_rgb.2, 0.94 * opacity);
    let _ = cr.fill();

    cr.set_source_rgba(1.0, 1.0, 1.0, 0.98 * opacity);
    cr.move_to(px + pad_x, py + (pill_h - th as f64) * 0.5 - 0.5);
    pangocairo::functions::show_layout(cr, &layout);
}

pub fn format_voice_elapsed(elapsed_ms: u32) -> String {
    let secs = elapsed_ms / 1000;
    let mins = secs / 60;
    let rem = secs % 60;
    format!("{mins}:{rem:02}")
}

/// Draws the floating radial menu (5 slots: Hold-to-Talk Voice, Quick Input, Bot Switch,
/// Running Work Overview, Unseen Done Work Overview), hover/recording status pill,
/// and optional scrollable Bot picker or Task List card in the companion overlay window.
#[cfg(target_os = "linux")]
#[allow(clippy::too_many_arguments)]
pub fn draw_radial_menu(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    width: i32,
    height: i32,
    layout: &RadialMenuLayout,
    state: &RadialMenuState,
    target_bot_id: Option<&str>,
    target_bot_name: Option<&str>,
    target_bot_color: Option<&str>,
    bot_options: &[PetBotOption],
    work_status: PetWorkStatus,
    work_running_items: &[PetWorkItem],
    work_unseen_items: &[PetWorkItem],
    voice: Option<&PetVoiceRenderState>,
) {
    // 1. Clear full RGBA frame to transparent.
    cr.save().ok();
    cr.set_operator(cairo::Operator::Source);
    cr.set_source_rgba(0.0, 0.0, 0.0, 0.0);
    cr.rectangle(0.0, 0.0, width as f64, height as f64);
    let _ = cr.fill();
    cr.restore().ok();

    let eased = state.eased_progress();
    if eased <= 0.01 {
        return;
    }
    let scale = 0.65 + 0.35 * eased;
    let opacity = eased;
    let bot_label = target_bot_name.filter(|s| !s.trim().is_empty()).unwrap_or("Bot");
    let voice_phase = voice.map(|v| v.phase.as_str()).unwrap_or("idle");
    let voice_recording = voice_phase == "starting" || voice_phase == "recording";
    let voice_recognizing = voice_phase == "recognizing";
    let voice_cancelling = voice.is_some_and(|v| v.cancelling);

    // 2. Draw the 5 radial fan buttons (hidden while bubble-anchored task list is shown).
    if layout.show_radial_slots() {
        for slot in RadialSlot::ALL {
        let (sx, sy) = radial_slot_position(layout, slot, eased);
        let r = RADIAL_BUTTON_RADIUS * scale;
        let hovered = state.hovered_slot == Some(slot);
        let active_ring = match slot {
            RadialSlot::BotSwitch => state.panel == MenuPanel::BotPicker,
            RadialSlot::WorkRunning => state.panel == MenuPanel::WorkList(PetWorkStatusKind::Running),
            RadialSlot::WorkUnseen => state.panel == MenuPanel::WorkList(PetWorkStatusKind::Unseen),
            _ => false,
        };
        let voice_active = slot == RadialSlot::Voice && (voice_recording || voice_recognizing);

        // Soft drop shadow.
        cr.set_source_rgba(0.07, 0.05, 0.16, 0.16 * opacity);
        cr.arc(sx, sy + 2.2, r + 0.5, 0.0, 2.0 * PI);
        let _ = cr.fill();

        // Frosted circular pill fill (solid purple/red while holding to talk).
        cr.arc(sx, sy, r, 0.0, 2.0 * PI);
        if voice_active {
            if voice_cancelling {
                cr.set_source_rgba(0.86, 0.18, 0.18, 0.98 * opacity);
            } else {
                cr.set_source_rgba(BRAND_PURPLE.0, BRAND_PURPLE.1, BRAND_PURPLE.2, 0.98 * opacity);
            }
        } else if hovered || active_ring {
            cr.set_source_rgba(0.962, 0.942, 1.0, 0.99 * opacity);
        } else {
            cr.set_source_rgba(0.996, 0.996, 1.0, 0.975 * opacity);
        }
        let _ = cr.fill_preserve();

        // Outer border.
        if voice_active {
            cr.set_source_rgba(1.0, 1.0, 1.0, 0.92 * opacity);
            cr.set_line_width(1.8);
        } else if active_ring || hovered {
            cr.set_source_rgba(BRAND_PURPLE.0, BRAND_PURPLE.1, BRAND_PURPLE.2, 0.85 * opacity);
            cr.set_line_width(1.7);
        } else {
            cr.set_source_rgba(0.10, 0.10, 0.18, 0.14 * opacity);
            cr.set_line_width(1.1);
        }
        let _ = cr.stroke();

        match slot {
            RadialSlot::Voice => draw_mic_icon(cr, sx, sy, scale, hovered, voice_active, opacity),
            RadialSlot::QuickInput => draw_quick_input_icon(cr, sx, sy, scale, hovered, opacity),
            RadialSlot::BotSwitch => {
                draw_bot_switch_icon(widget, cr, sx, sy, scale, bot_label, target_bot_color, opacity);
            }
            RadialSlot::WorkRunning => {
                draw_work_status_radial_slot(
                    widget,
                    cr,
                    sx,
                    sy,
                    scale,
                    PetWorkStatusKind::Running,
                    work_status,
                    hovered,
                    opacity,
                );
            }
            RadialSlot::WorkUnseen => {
                draw_work_status_radial_slot(
                    widget,
                    cr,
                    sx,
                    sy,
                    scale,
                    PetWorkStatusKind::Unseen,
                    work_status,
                    hovered,
                    opacity,
                );
            }
        }
        }
    }

    // 3. Draw Bot picker card when open.
    if eased >= 0.4
        && state.is_picker_open()
        && let Some(pr) = layout.picker_rect
    {
        let card_opacity = ((eased - 0.4) / 0.6).clamp(0.0, 1.0);
        let x = pr.x as f64;
        let y = pr.y as f64;
        let w = pr.width as f64;
        let h = pr.height as f64;
        let radius = 14.0;

        for (dy, alpha) in [(3.5, 0.10), (1.5, 0.11)] {
            draw_rounded_rect_path(cr, x, y + dy, w, h, radius);
            cr.set_source_rgba(0.06, 0.05, 0.14, alpha * card_opacity);
            let _ = cr.fill();
        }

        draw_rounded_rect_path(cr, x, y, w, h, radius);
        cr.set_source_rgba(0.996, 0.996, 0.998, 0.985 * card_opacity);
        let _ = cr.fill_preserve();
        cr.set_source_rgba(0.10, 0.10, 0.18, 0.14 * card_opacity);
        cr.set_line_width(1.0);
        let _ = cr.stroke();

        // Picker header.
        let hdr = make_pango_layout(widget, "切换目标 Bot", "Sans Bold", 11.0);
        let (_, hh) = hdr.pixel_size();
        cr.set_source_rgba(0.42, 0.42, 0.50, card_opacity);
        cr.move_to(x + 12.0, y + (PICKER_HEADER_HEIGHT as f64 - hh as f64) * 0.5);
        pangocairo::functions::show_layout(cr, &hdr);

        if bot_options.len() > PICKER_MAX_VISIBLE_ROWS {
            let start = layout.picker_scroll + 1;
            let end = (layout.picker_scroll + layout.picker_rows.len()).min(bot_options.len());
            let hint_text = format!("{start}–{end}/{}", bot_options.len());
            let hint = make_pango_layout(widget, &hint_text, "Sans", 10.0);
            let (hw, hth) = hint.pixel_size();
            cr.set_source_rgba(0.54, 0.54, 0.62, card_opacity);
            cr.move_to(x + w - hw as f64 - 12.0, y + (PICKER_HEADER_HEIGHT as f64 - hth as f64) * 0.5);
            pangocairo::functions::show_layout(cr, &hint);
        }

        // Subtle header divider.
        let div_y = y + PICKER_HEADER_HEIGHT as f64 - 0.5;
        cr.set_source_rgba(0.10, 0.10, 0.18, 0.08 * card_opacity);
        cr.set_line_width(1.0);
        cr.move_to(x + 10.0, div_y);
        cr.line_to(x + w - 10.0, div_y);
        let _ = cr.stroke();

        if layout.picker_rows.is_empty() {
            let empty = make_pango_layout(widget, "暂无可用 Bot", "Sans", 11.5);
            let (ew, eh) = empty.pixel_size();
            cr.set_source_rgba(0.52, 0.52, 0.58, card_opacity);
            cr.move_to(x + (w - ew as f64) * 0.5, y + PICKER_HEADER_HEIGHT as f64 + (34.0 - eh as f64) * 0.5);
            pangocairo::functions::show_layout(cr, &empty);
        } else {
            for (bot_idx, row_rect) in &layout.picker_rows {
                let Some(opt) = bot_options.get(*bot_idx) else {
                    continue;
                };
                let is_disabled = opt.disabled_reason.is_some();
                let is_selected = !is_disabled && target_bot_id.is_some_and(|id| id == opt.id);
                let is_hovered = !is_disabled && state.hovered_bot_index == Some(*bot_idx);

                let rx = row_rect.x as f64;
                let ry = row_rect.y as f64;
                let rw = row_rect.width as f64;
                let rh = row_rect.height as f64;
                let row_cy = ry + rh * 0.5;

                if is_hovered || is_selected {
                    draw_rounded_rect_path(cr, rx, ry + 2.0, rw, rh - 4.0, 8.0);
                    let alpha = if is_hovered { 0.11 } else { 0.065 };
                    cr.set_source_rgba(BRAND_PURPLE.0, BRAND_PURPLE.1, BRAND_PURPLE.2, alpha * card_opacity);
                    let _ = cr.fill();
                }

                // Bot mini Bloub silhouette icon.
                let (br, bg, bb) = parse_hex_rgb(&opt.color).unwrap_or(BLOUB_DEFAULT_RGB);
                let dot_alpha = if is_disabled { 0.38 } else { 1.0 } * card_opacity;
                draw_mini_bloub_icon(
                    cr,
                    rx + 12.0,
                    row_cy,
                    5.2,
                    BloubAppearance::from_pet_avatar(opt.avatar.as_ref()),
                    (br, bg, bb),
                    dot_alpha,
                );

                let mut right_edge = rx + rw - 8.0;

                // Selected checkmark.
                if is_selected {
                    cr.set_source_rgba(BRAND_PURPLE.0, BRAND_PURPLE.1, BRAND_PURPLE.2, card_opacity);
                    cr.set_line_width(1.8);
                    cr.set_line_cap(cairo::LineCap::Round);
                    cr.set_line_join(cairo::LineJoin::Round);
                    let cx_check = right_edge - 6.0;
                    cr.new_path();
                    cr.move_to(cx_check - 4.2, row_cy);
                    cr.line_to(cx_check - 1.2, row_cy + 3.2);
                    cr.line_to(cx_check + 4.4, row_cy - 3.4);
                    let _ = cr.stroke();
                    right_edge -= 18.0;
                }

                // Unread red indicator dot.
                if opt.unread {
                    let ux = right_edge - 4.0;
                    cr.set_source_rgba(0.90, 0.22, 0.21, card_opacity);
                    cr.arc(ux, row_cy, 3.2, 0.0, 2.0 * PI);
                    let _ = cr.fill();
                    right_edge -= 12.0;
                }

                // Disabled muted tag ("只读").
                if is_disabled {
                    let tag = make_pango_layout(widget, "只读", "Sans", 10.0);
                    let (tw, th) = tag.pixel_size();
                    cr.set_source_rgba(0.55, 0.55, 0.62, card_opacity);
                    cr.move_to(right_edge - tw as f64, row_cy - th as f64 * 0.5 - 0.5);
                    pangocairo::functions::show_layout(cr, &tag);
                    right_edge -= tw as f64 + 6.0;
                }

                // Bot name (ellipsized cleanly).
                let name_x = rx + 24.0;
                let name_max_w = (right_edge - name_x).max(32.0) as i32;
                let font_spec = if is_selected { "Sans Bold" } else { "Sans" };
                let name_layout = make_pango_layout(widget, &opt.name, font_spec, 12.2);
                name_layout.set_width(name_max_w * pango::SCALE);
                name_layout.set_ellipsize(pango::EllipsizeMode::End);
                let (_, nh) = name_layout.pixel_size();
                if is_disabled {
                    cr.set_source_rgba(0.56, 0.56, 0.62, card_opacity);
                } else {
                    cr.set_source_rgba(0.12, 0.12, 0.16, card_opacity);
                }
                cr.move_to(name_x, row_cy - nh as f64 * 0.5 - 0.5);
                pangocairo::functions::show_layout(cr, &name_layout);
            }
        }
    }

    // 3b. Draw pet-side task list card ("进行中" / "已完成未看") when open.
    if eased >= 0.4
        && let Some(wl) = &layout.work_list
    {
        let card_opacity = ((eased - 0.4) / 0.6).clamp(0.0, 1.0);
        let items = match wl.kind {
            PetWorkStatusKind::Running => work_running_items,
            PetWorkStatusKind::Unseen => work_unseen_items,
        };
        let is_running = wl.kind == PetWorkStatusKind::Running;
        let accent = if is_running {
            BRAND_PURPLE
        } else {
            (0.063, 0.588, 0.408)
        };
        let x = wl.card_rect.x as f64;
        let y = wl.card_rect.y as f64;
        let w = wl.card_rect.width as f64;
        let radius = 14.0;

        for (dy, alpha) in [(3.5, 0.10), (1.5, 0.11)] {
            cr.save().ok();
            cr.translate(0.0, dy);
            build_context_bubble_path(cr, wl.card_rect, wl.placement, wl.arrow_pos, radius);
            cr.set_source_rgba(0.06, 0.05, 0.14, alpha * card_opacity);
            let _ = cr.fill();
            cr.restore().ok();
        }

        build_context_bubble_path(cr, wl.card_rect, wl.placement, wl.arrow_pos, radius);
        cr.set_source_rgba(0.996, 0.996, 0.998, 0.985 * card_opacity);
        let _ = cr.fill_preserve();
        cr.set_source_rgba(0.10, 0.10, 0.18, 0.14 * card_opacity);
        cr.set_line_width(1.0);
        let _ = cr.stroke();

        // Header: status icon + title + optional pagination hint + "一键清空" button (for unseen).
        let hdr_cy = y + WORK_LIST_HEADER_HEIGHT as f64 * 0.5;
        draw_work_status_icon(cr, wl.kind, x + 17.0, hdr_cy, 1.0, accent, card_opacity);
        let title_text = if is_running {
            format!("正在进行中 · {}", items.len())
        } else {
            format!("已完成未看 · {}", items.len())
        };
        let hdr = make_pango_layout(widget, &title_text, "Sans Bold", 11.8);
        let (_, hh) = hdr.pixel_size();
        cr.set_source_rgba(0.14, 0.14, 0.20, card_opacity);
        cr.move_to(x + 28.0, hdr_cy - hh as f64 * 0.5 - 0.5);
        pangocairo::functions::show_layout(cr, &hdr);

        let mut header_right_limit = x + w - 12.0;
        if let Some(clear_rect) = wl.clear_all_rect {
            let cx = clear_rect.x as f64;
            let cy = clear_rect.y as f64;
            let cw = clear_rect.width as f64;
            let ch = clear_rect.height as f64;
            draw_rounded_rect_path(cr, cx, cy, cw, ch, ch * 0.5);
            if state.hovered_clear_all {
                cr.set_source_rgba(BRAND_PURPLE.0, BRAND_PURPLE.1, BRAND_PURPLE.2, 0.15 * card_opacity);
            } else {
                cr.set_source_rgba(0.10, 0.10, 0.18, 0.06 * card_opacity);
            }
            let _ = cr.fill_preserve();
            cr.set_source_rgba(
                if state.hovered_clear_all { BRAND_PURPLE.0 } else { 0.10 },
                if state.hovered_clear_all { BRAND_PURPLE.1 } else { 0.10 },
                if state.hovered_clear_all { BRAND_PURPLE.2 } else { 0.18 },
                if state.hovered_clear_all { 0.45 } else { 0.12 } * card_opacity,
            );
            cr.set_line_width(0.9);
            let _ = cr.stroke();

            let clear_lbl = make_pango_layout(widget, "一键清空", "Sans Bold", 10.5);
            let (lw, lh) = clear_lbl.pixel_size();
            if state.hovered_clear_all {
                cr.set_source_rgba(BRAND_PURPLE.0, BRAND_PURPLE.1, BRAND_PURPLE.2, card_opacity);
            } else {
                cr.set_source_rgba(0.30, 0.30, 0.38, card_opacity);
            }
            cr.move_to(cx + (cw - lw as f64) * 0.5, cy + (ch - lh as f64) * 0.5 - 0.5);
            pangocairo::functions::show_layout(cr, &clear_lbl);
            header_right_limit = cx - 6.0;
        }

        if items.len() > WORK_LIST_MAX_VISIBLE_ROWS {
            let start = wl.scroll + 1;
            let end = (wl.scroll + wl.rows.len()).min(items.len());
            let hint_text = format!("{start}–{end}/{}", items.len());
            let hint = make_pango_layout(widget, &hint_text, "Sans", 10.0);
            let (hw, hth) = hint.pixel_size();
            cr.set_source_rgba(0.54, 0.54, 0.62, card_opacity);
            cr.move_to(header_right_limit - hw as f64, hdr_cy - hth as f64 * 0.5 - 0.5);
            pangocairo::functions::show_layout(cr, &hint);
        }

        // Header divider.
        let div_y = y + WORK_LIST_HEADER_HEIGHT as f64 - 0.5;
        cr.set_source_rgba(0.10, 0.10, 0.18, 0.08 * card_opacity);
        cr.set_line_width(1.0);
        cr.move_to(x + 10.0, div_y);
        cr.line_to(x + w - 10.0, div_y);
        let _ = cr.stroke();

        if wl.rows.is_empty() {
            let empty_text = if is_running {
                "暂无正在进行中的任务"
            } else {
                "暂无已完成未看的任务"
            };
            let empty = make_pango_layout(widget, empty_text, "Sans", 11.5);
            let (ew, eh) = empty.pixel_size();
            cr.set_source_rgba(0.52, 0.52, 0.58, card_opacity);
            cr.move_to(
                x + (w - ew as f64) * 0.5,
                y + WORK_LIST_HEADER_HEIGHT as f64 + (48.0 - eh as f64) * 0.5,
            );
            pangocairo::functions::show_layout(cr, &empty);
        } else {
            for row in &wl.rows {
                let Some(item) = items.get(row.index) else {
                    continue;
                };
                let row_hovered = state.hovered_work_index == Some(row.index);
                let dismiss_hovered = state.hovered_work_dismiss == Some(row.index);
                let rx = row.row_rect.x as f64;
                let ry = row.row_rect.y as f64;
                let rw = row.row_rect.width as f64;
                let rh = row.row_rect.height as f64;
                let row_cy = ry + rh * 0.5;

                if row_hovered || dismiss_hovered {
                    draw_rounded_rect_path(cr, rx, ry + 2.0, rw, rh - 4.0, 9.0);
                    cr.set_source_rgba(
                        BRAND_PURPLE.0,
                        BRAND_PURPLE.1,
                        BRAND_PURPLE.2,
                        if row_hovered { 0.095 } else { 0.045 } * card_opacity,
                    );
                    let _ = cr.fill();
                }

                // Bot color dot.
                let (br, bg, bb) = parse_hex_rgb(&item.bot_color).unwrap_or(BRAND_PURPLE);
                cr.set_source_rgba(br, bg, bb, card_opacity);
                cr.arc(rx + 12.0, row_cy, 4.5, 0.0, 2.0 * PI);
                let _ = cr.fill();

                let mut right_edge = rx + rw - 8.0;

                // Single-item dismiss button (×) for unseen completed works.
                if let Some(dr) = row.dismiss_rect {
                    let dcx = dr.x as f64 + dr.width as f64 * 0.5;
                    let dcy = dr.y as f64 + dr.height as f64 * 0.5;
                    if dismiss_hovered {
                        cr.set_source_rgba(0.10, 0.10, 0.16, 0.10 * card_opacity);
                        cr.arc(dcx, dcy, 9.5, 0.0, 2.0 * PI);
                        let _ = cr.fill();
                    }
                    cr.set_source_rgba(
                        0.42,
                        0.42,
                        0.50,
                        if dismiss_hovered { 0.96 } else { 0.65 } * card_opacity,
                    );
                    cr.set_line_width(1.45);
                    cr.set_line_cap(cairo::LineCap::Round);
                    let d = 3.4;
                    cr.move_to(dcx - d, dcy - d);
                    cr.line_to(dcx + d, dcy + d);
                    cr.move_to(dcx + d, dcy - d);
                    cr.line_to(dcx - d, dcy + d);
                    let _ = cr.stroke();
                    right_edge = dr.x as f64 - 6.0;
                }

                let text_x = rx + 24.0;
                let max_text_w = (right_edge - text_x).max(40.0) as i32;

                // Line 1: Task title.
                let title_layout = make_pango_layout(widget, &item.title, "Sans Bold", 12.0);
                title_layout.set_width(max_text_w * pango::SCALE);
                title_layout.set_ellipsize(pango::EllipsizeMode::End);
                let (_, th) = title_layout.pixel_size();
                cr.set_source_rgba(0.11, 0.11, 0.16, card_opacity);
                cr.move_to(text_x, ry + 7.5 + (16.0 - th as f64).max(0.0) * 0.5);
                pangocairo::functions::show_layout(cr, &title_layout);

                // Line 2: Owning Bot name (+ optional progress/host subtitle).
                let meta_text = match item.subtitle.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    Some(sub) => format!("{} · {}", item.bot_name, sub),
                    None => item.bot_name.clone(),
                };
                let meta_layout = make_pango_layout(widget, &meta_text, "Sans", 10.5);
                meta_layout.set_width(max_text_w * pango::SCALE);
                meta_layout.set_ellipsize(pango::EllipsizeMode::End);
                cr.set_source_rgba(0.46, 0.46, 0.54, card_opacity);
                cr.move_to(text_x, ry + 26.5);
                pangocairo::functions::show_layout(cr, &meta_layout);
            }
        }
    }

    // 4. Live voice status pill or hover tooltip pill when side panels are closed.
    if !state.has_panel_open() && eased >= 0.85 {
        if voice_recording || voice_recognizing {
            let (sx, sy) = radial_slot_position(layout, RadialSlot::Voice, eased);
            let (tip, bg) = if voice_cancelling {
                ("松手取消录音".to_owned(), (0.82, 0.16, 0.16))
            } else if voice_phase == "recording" {
                let elapsed = format_voice_elapsed(voice.map(|v| v.elapsed_ms).unwrap_or(0));
                (format!("录音中 {elapsed} · 移开取消"), (0.34, 0.14, 0.72))
            } else if voice_phase == "starting" {
                ("准备录音…".to_owned(), (0.18, 0.15, 0.28))
            } else {
                ("正在识别…".to_owned(), (0.18, 0.15, 0.28))
            };
            draw_radial_tooltip(widget, cr, layout, sx, sy, &tip, bg, opacity);
        } else if let Some(hovered) = state.hovered_slot {
            let (sx, sy) = radial_slot_position(layout, hovered, eased);
            let tip = match hovered {
                RadialSlot::Voice => format!("按住向 {bot_label} 说话"),
                RadialSlot::QuickInput => format!("给 {bot_label} 快捷输入"),
                RadialSlot::BotSwitch => format!("切换 Bot · {bot_label}"),
                RadialSlot::WorkRunning => {
                    if work_status.available {
                        format!("进行中 · {} 件", work_status.running_count)
                    } else {
                        "进行中（暂不可用）".to_owned()
                    }
                }
                RadialSlot::WorkUnseen => {
                    if work_status.available {
                        format!("已完成 · {} 未看", work_status.unseen_count)
                    } else {
                        "已完成（暂不可用）".to_owned()
                    }
                }
            };
            draw_radial_tooltip(widget, cr, layout, sx, sy, &tip, (0.11, 0.11, 0.16), opacity);
        }
    }
}

#[cfg(target_os = "linux")]
fn build_context_bubble_path(
    cr: &cairo::Context,
    card_rect: Rect,
    placement: ContextMenuPlacement,
    arrow_pos: f64,
    radius: f64,
) {
    match placement {
        ContextMenuPlacement::Above => {
            build_card_bubble_path(
                cr,
                BubbleRectF::from_rect(card_rect),
                BubbleDirection::Above,
                true,
                arrow_pos,
                radius,
            );
        }
        ContextMenuPlacement::Below => {
            build_card_bubble_path(
                cr,
                BubbleRectF::from_rect(card_rect),
                BubbleDirection::Below,
                true,
                arrow_pos,
                radius,
            );
        }
        ContextMenuPlacement::Left | ContextMenuPlacement::Right => {
            let r = radius
                .min(card_rect.width as f64 * 0.5)
                .min(card_rect.height as f64 * 0.5);
            let x = card_rect.x as f64;
            let y = card_rect.y as f64;
            let w = card_rect.width as f64;
            let h = card_rect.height as f64;
            let right = x + w;
            let bottom = y + h;
            let arrow_h = BUBBLE_ARROW_SIZE as f64;
            let arrow_half = 7.5;
            let ay = arrow_pos.clamp(y + r + arrow_half + 2.0, bottom - r - arrow_half - 2.0);

            cr.new_path();
            cr.move_to(x + r, y);
            cr.line_to(right - r, y);
            cr.arc(right - r, y + r, r, -PI * 0.5, 0.0);
            if placement == ContextMenuPlacement::Left {
                cr.line_to(right, ay - arrow_half);
                cr.line_to(right + arrow_h, ay);
                cr.line_to(right, ay + arrow_half);
            }
            cr.line_to(right, bottom - r);
            cr.arc(right - r, bottom - r, r, 0.0, PI * 0.5);
            cr.line_to(x + r, bottom);
            cr.arc(x + r, bottom - r, r, PI * 0.5, PI);
            if placement == ContextMenuPlacement::Right {
                cr.line_to(x, ay + arrow_half);
                cr.line_to(x - arrow_h, ay);
                cr.line_to(x, ay - arrow_half);
            }
            cr.line_to(x, y + r);
            cr.arc(x + r, y + r, r, PI, PI * 1.5);
            cr.close_path();
        }
    }
}

#[cfg(target_os = "linux")]
fn draw_context_menu_icon(
    cr: &cairo::Context,
    entry: ContextMenuEntry,
    cx: f64,
    cy: f64,
    color: (f64, f64, f64),
    alpha: f64,
) {
    cr.save().ok();
    cr.set_source_rgba(color.0, color.1, color.2, alpha);
    cr.set_line_width(1.4);
    cr.set_line_cap(cairo::LineCap::Round);
    cr.set_line_join(cairo::LineJoin::Round);
    match entry {
        ContextMenuEntry::Action(ContextMenuAction::ShowMain) => {
            draw_rounded_rect_path(cr, cx - 5.5, cy - 4.5, 11.0, 9.0, 2.0);
            let _ = cr.stroke();
            cr.new_path();
            cr.move_to(cx - 5.2, cy - 1.6);
            cr.line_to(cx + 5.2, cy - 1.6);
            let _ = cr.stroke();
        }
        ContextMenuEntry::Action(ContextMenuAction::ResetPosition) => {
            cr.new_path();
            cr.arc(cx, cy, 4.0, 0.0, 2.0 * PI);
            let _ = cr.stroke();
            cr.new_path();
            cr.arc(cx, cy, 1.1, 0.0, 2.0 * PI);
            let _ = cr.fill();
            for (dx1, dy1, dx2, dy2) in [
                (0.0, -6.2, 0.0, -4.3),
                (0.0, 4.3, 0.0, 6.2),
                (-6.2, 0.0, -4.3, 0.0),
                (4.3, 0.0, 6.2, 0.0),
            ] {
                cr.new_path();
                cr.move_to(cx + dx1, cy + dy1);
                cr.line_to(cx + dx2, cy + dy2);
                let _ = cr.stroke();
            }
        }
        ContextMenuEntry::PauseSubmenu => {
            // Crescent moon icon representing temporary hide / snooze.
            cr.new_path();
            cr.arc(cx + 0.5, cy, 5.0, 0.35 * PI, 1.72 * PI);
            cr.curve_to(cx - 0.8, cy - 1.4, cx - 0.6, cy + 2.4, cx + 2.8, cy + 4.3);
            let _ = cr.stroke();
        }
        ContextMenuEntry::Action(ContextMenuAction::OpenSettings) => {
            // Clean two-slider settings glyph.
            cr.new_path();
            cr.move_to(cx - 5.5, cy - 2.6);
            cr.line_to(cx + 5.5, cy - 2.6);
            cr.move_to(cx - 5.5, cy + 2.6);
            cr.line_to(cx + 5.5, cy + 2.6);
            let _ = cr.stroke();
            cr.set_source_rgba(0.996, 0.996, 0.998, 1.0);
            cr.arc(cx - 1.8, cy - 2.6, 1.8, 0.0, 2.0 * PI);
            let _ = cr.fill();
            cr.arc(cx + 2.0, cy + 2.6, 1.8, 0.0, 2.0 * PI);
            let _ = cr.fill();
            cr.set_source_rgba(color.0, color.1, color.2, alpha);
            cr.arc(cx - 1.8, cy - 2.6, 1.8, 0.0, 2.0 * PI);
            let _ = cr.stroke();
            cr.arc(cx + 2.0, cy + 2.6, 1.8, 0.0, 2.0 * PI);
            let _ = cr.stroke();
        }
        ContextMenuEntry::Action(ContextMenuAction::Quit) => {
            cr.new_path();
            cr.arc(cx, cy + 0.4, 4.6, -0.28 * PI, 1.28 * PI);
            let _ = cr.stroke();
            cr.new_path();
            cr.move_to(cx, cy - 5.4);
            cr.line_to(cx, cy - 0.6);
            let _ = cr.stroke();
        }
        ContextMenuEntry::Action(_) => {}
    }
    cr.restore().ok();
}

/// Draws the speech-bubble right-click context menu (matching notification bubble visuals)
/// and its optional side submenu for "暂时隐藏" on the companion transparent overlay window.
#[cfg(target_os = "linux")]
pub fn draw_context_menu(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    width: i32,
    height: i32,
    layout: &ContextMenuLayout,
    state: &ContextMenuState,
) {
    cr.save().ok();
    cr.set_operator(cairo::Operator::Source);
    cr.set_source_rgba(0.0, 0.0, 0.0, 0.0);
    cr.rectangle(0.0, 0.0, width as f64, height as f64);
    let _ = cr.fill();
    cr.restore().ok();

    if !state.open {
        return;
    }

    let radius = 14.0;

    // 1. Main speech-bubble card shadow, frosted surface, and crisp border.
    for (dy, alpha) in [(3.5, 0.09), (1.8, 0.11)] {
        cr.save().ok();
        cr.translate(0.0, dy);
        build_context_bubble_path(cr, layout.main_card_rect, layout.placement, layout.arrow_pos, radius);
        cr.set_source_rgba(0.06, 0.05, 0.12, alpha);
        let _ = cr.fill();
        cr.restore().ok();
    }

    build_context_bubble_path(cr, layout.main_card_rect, layout.placement, layout.arrow_pos, radius);
    cr.set_source_rgba(0.996, 0.996, 0.998, 0.985);
    let _ = cr.fill_preserve();
    cr.set_source_rgba(0.10, 0.10, 0.16, 0.13);
    cr.set_line_width(1.0);
    let _ = cr.stroke();

    // 2. Thin divider separating "退出 DeepBot" from upper actions.
    let div_y = layout.divider_y as f64 + 0.5;
    cr.set_source_rgba(0.10, 0.10, 0.18, 0.08);
    cr.set_line_width(1.0);
    cr.new_path();
    cr.move_to(layout.main_card_rect.x as f64 + 12.0, div_y);
    cr.line_to(layout.main_card_rect.right() as f64 - 12.0, div_y);
    let _ = cr.stroke();

    // 3. Main menu rows.
    for row in &layout.main_rows {
        let is_danger = matches!(row.entry, ContextMenuEntry::Action(a) if a.is_danger());
        let is_hovered = state.hovered_main == Some(row.entry);
        let is_sub_active = row.entry == ContextMenuEntry::PauseSubmenu && state.submenu_open;
        let rx = row.rect.x as f64;
        let ry = row.rect.y as f64;
        let rw = row.rect.width as f64;
        let rh = row.rect.height as f64;
        let row_cy = ry + rh * 0.5;

        if is_hovered || is_sub_active {
            draw_rounded_rect_path(cr, rx, ry + 2.0, rw, rh - 4.0, 8.0);
            if is_danger {
                cr.set_source_rgba(0.863, 0.149, 0.149, 0.10);
            } else {
                let alpha = if is_hovered { 0.11 } else { 0.07 };
                cr.set_source_rgba(BRAND_PURPLE.0, BRAND_PURPLE.1, BRAND_PURPLE.2, alpha);
            }
            let _ = cr.fill();
        }

        let icon_color = if is_danger {
            if is_hovered { (0.84, 0.12, 0.12) } else { (0.78, 0.18, 0.18) }
        } else if is_hovered || is_sub_active {
            BRAND_PURPLE
        } else {
            (0.38, 0.38, 0.46)
        };
        draw_context_menu_icon(cr, row.entry, rx + 15.0, row_cy, icon_color, 0.95);

        let lbl = make_pango_layout(widget, row.entry.label(), "Sans", 12.2);
        let (_, lh) = lbl.pixel_size();
        if is_danger {
            if is_hovered {
                cr.set_source_rgba(0.82, 0.11, 0.11, 1.0);
            } else {
                cr.set_source_rgba(0.76, 0.16, 0.16, 0.96);
            }
        } else if is_hovered || is_sub_active {
            cr.set_source_rgba(BRAND_PURPLE.0 * 0.78, BRAND_PURPLE.1 * 0.78, BRAND_PURPLE.2 * 0.85, 1.0);
        } else {
            cr.set_source_rgba(0.12, 0.12, 0.16, 0.98);
        }
        cr.move_to(rx + 30.0, row_cy - lh as f64 * 0.5 - 0.5);
        pangocairo::functions::show_layout(cr, &lbl);

        if row.entry == ContextMenuEntry::PauseSubmenu {
            let cx = rx + rw - 11.0;
            let chev_color = if is_hovered || is_sub_active {
                BRAND_PURPLE
            } else {
                (0.48, 0.48, 0.56)
            };
            cr.set_source_rgba(chev_color.0, chev_color.1, chev_color.2, 0.92);
            cr.set_line_width(1.5);
            cr.set_line_cap(cairo::LineCap::Round);
            cr.set_line_join(cairo::LineJoin::Round);
            cr.new_path();
            if layout.submenu_side == RadialSide::Left {
                cr.move_to(cx + 2.2, row_cy - 3.6);
                cr.line_to(cx - 1.8, row_cy);
                cr.line_to(cx + 2.2, row_cy + 3.6);
            } else {
                cr.move_to(cx - 2.2, row_cy - 3.6);
                cr.line_to(cx + 1.8, row_cy);
                cr.line_to(cx - 2.2, row_cy + 3.6);
            }
            let _ = cr.stroke();
        }
    }

    // 4. Optional floating side submenu bubble card for "暂时隐藏".
    if state.submenu_open {
        let sr = layout.submenu_card_rect;
        let sx = sr.x as f64;
        let sy = sr.y as f64;
        let sw = sr.width as f64;
        let sh = sr.height as f64;

        for (dy, alpha) in [(3.5, 0.09), (1.8, 0.11)] {
            draw_rounded_rect_path(cr, sx, sy + dy, sw, sh, radius);
            cr.set_source_rgba(0.06, 0.05, 0.12, alpha);
            let _ = cr.fill();
        }
        draw_rounded_rect_path(cr, sx, sy, sw, sh, radius);
        cr.set_source_rgba(0.996, 0.996, 0.998, 0.985);
        let _ = cr.fill_preserve();
        cr.set_source_rgba(0.10, 0.10, 0.16, 0.13);
        cr.set_line_width(1.0);
        let _ = cr.stroke();

        for row in &layout.submenu_rows {
            let is_hovered = state.hovered_submenu == Some(row.action);
            let rx = row.rect.x as f64;
            let ry = row.rect.y as f64;
            let rw = row.rect.width as f64;
            let rh = row.rect.height as f64;
            let row_cy = ry + rh * 0.5;

            if is_hovered {
                draw_rounded_rect_path(cr, rx, ry + 2.0, rw, rh - 4.0, 8.0);
                cr.set_source_rgba(BRAND_PURPLE.0, BRAND_PURPLE.1, BRAND_PURPLE.2, 0.11);
                let _ = cr.fill();
            }

            let lbl = make_pango_layout(widget, row.action.label(), "Sans", 12.2);
            let (_, lh) = lbl.pixel_size();
            if is_hovered {
                cr.set_source_rgba(BRAND_PURPLE.0 * 0.78, BRAND_PURPLE.1 * 0.78, BRAND_PURPLE.2 * 0.85, 1.0);
            } else {
                cr.set_source_rgba(0.12, 0.12, 0.16, 0.98);
            }
            cr.move_to(rx + 12.0, row_cy - lh as f64 * 0.5 - 0.5);
            pangocairo::functions::show_layout(cr, &lbl);
        }
    }
}

/// 48×48 body-space geometry for the side-profile earcups hugging the pet silhouette
/// across every listening animation frame (no rear headband arch).
#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, Copy, PartialEq)]
struct HeadphoneGeometry {
    ear_offset_x: f64,
    ear_y: f64,
    cup_inner_u: f64,
    cup_outer_u: f64,
    cup_half_height: f64,
}

#[cfg(any(target_os = "linux", test))]
fn headphone_geometry(motion: ListeningMotion) -> HeadphoneGeometry {
    let beat = motion.beat_pulse;
    let lift = motion.headphone_lift * 0.55;
    HeadphoneGeometry {
        ear_offset_x: 20.1 + beat * 0.24,
        ear_y: 24.2 + lift,
        cup_inner_u: -1.15,
        cup_outer_u: 3.65,
        cup_half_height: 5.3,
    }
}

#[cfg(target_os = "linux")]
fn draw_headphones(
    cr: &cairo::Context,
    motion: ListeningMotion,
    ear_offset_x: f64,
    opacity: f64,
) {
    let beat = motion.beat_pulse;
    let geom = headphone_geometry(motion);
    let ear_x = ear_offset_x + beat * 0.24;
    cr.save().ok();
    cr.set_line_cap(cairo::LineCap::Round);
    cr.set_line_join(cairo::LineJoin::Round);

    // Side-profile over-ear cups hugging left and right cheeks (edge-on D-silhouette, never front-facing discs).
    for side in [-1.0_f64, 1.0_f64] {
        let ex = 24.0 + side * ear_x;
        let ey = geom.ear_y;

        cr.save().ok();
        cr.translate(ex, ey);
        cr.rotate(side * (0.04 + motion.sway * 0.025));
        // Mirror local X so +u always points outward away from the pet body.
        cr.scale(side, 1.0);

        // Soft cheek contact shadow grounding the ear cushion onto the jelly silhouette.
        cr.save().ok();
        cr.translate(-0.75, 0.35);
        cr.scale(0.32, 1.0);
        cr.set_source_rgba(0.08, 0.06, 0.18, 0.26 * opacity);
        cr.arc(0.0, 0.0, geom.cup_half_height + 0.45, 0.0, 2.0 * PI);
        let _ = cr.fill();
        cr.restore().ok();

        // Slim plush ear cushion seated flush against the side of the body (no internal bright seam).
        draw_rounded_rect_path(
            cr,
            geom.cup_inner_u,
            -geom.cup_half_height,
            1.85,
            geom.cup_half_height * 2.0,
            0.92,
        );
        cr.set_source_rgba(0.11, 0.10, 0.19, 0.96 * opacity);
        let _ = cr.fill();

        // Contoured side-view outer acoustic shell (slim D-dome, ~1:2.2 side proportion).
        let outer = geom.cup_outer_u;
        let sh = geom.cup_half_height - 0.35;
        cr.new_path();
        cr.move_to(0.45, -sh);
        cr.curve_to(outer * 0.74, -sh * 0.98, outer, -sh * 0.56, outer, 0.0);
        cr.curve_to(outer, sh * 0.56, outer * 0.74, sh * 0.98, 0.45, sh);
        cr.close_path();

        let shell = cairo::LinearGradient::new(0.45, -sh, outer, sh);
        shell.add_color_stop_rgba(0.0, 0.34, 0.32, 0.52, 0.99 * opacity);
        shell.add_color_stop_rgba(0.48, 0.20, 0.19, 0.33, 0.99 * opacity);
        shell.add_color_stop_rgba(1.0, 0.13, 0.12, 0.22, 0.99 * opacity);
        let _ = cr.set_source(&shell);
        let _ = cr.fill();

        // Crisp luminous rim along the outer dome arc only (no inner dividing line against the cushion).
        cr.new_path();
        cr.move_to(0.55, -sh);
        cr.curve_to(outer * 0.74, -sh * 0.98, outer, -sh * 0.56, outer, 0.0);
        cr.curve_to(outer, sh * 0.56, outer * 0.74, sh * 0.98, 0.55, sh);
        cr.set_source_rgba(0.90, 0.95, 1.0, 0.58 * opacity);
        cr.set_line_width(0.68);
        let _ = cr.stroke();

        // Subtle curved cyan-ice edge accent pulsing with the beat along the outer profile.
        cr.new_path();
        cr.move_to(2.15, -2.15);
        cr.curve_to(2.78, -0.95, 2.78, 0.95, 2.15, 2.15);
        cr.set_source_rgba(0.36, 0.88, 1.0, (0.18 + beat * 0.20) * opacity);
        cr.set_line_width(1.45);
        let _ = cr.stroke_preserve();

        cr.set_source_rgba(0.64, 0.96, 1.0, (0.72 + beat * 0.26) * opacity);
        cr.set_line_width(0.75);
        let _ = cr.stroke();

        // Delicate outer rhythmic sound-pulse arc echoing Recording's acoustic arcs `(( ))`.
        let arc_r = 4.4 + beat * 1.4;
        let arc_alpha = (0.28 + beat * 0.44) * opacity;
        cr.set_source_rgba(0.36, 0.88, 1.0, arc_alpha);
        cr.set_line_width(1.15);
        cr.new_path();
        cr.arc(1.1, 0.0, arc_r, -0.46, 0.46);
        let _ = cr.stroke();

        cr.restore().ok();
    }

    cr.restore().ok();
}

#[cfg(target_os = "linux")]
fn draw_single_music_note(
    cr: &cairo::Context,
    x: f64,
    y: f64,
    scale: f64,
    tilt: f64,
    double_beam: bool,
    rgb: (f64, f64, f64),
    alpha: f64,
) {
    cr.save().ok();
    cr.translate(x, y);
    cr.rotate(tilt);
    cr.scale(scale, scale);
    cr.set_line_cap(cairo::LineCap::Round);
    cr.set_line_join(cairo::LineJoin::Round);

    let draw_shape = |is_halo: bool| {
        if is_halo {
            cr.set_source_rgba(0.14, 0.16, 0.28, alpha * 0.48);
        } else {
            cr.set_source_rgba(rgb.0, rgb.1, rgb.2, alpha);
        }
        let extra = if is_halo { 1.3 } else { 0.0 };

        if double_beam {
            for (nx, ny) in [(-3.8, 3.6), (3.8, 2.0)] {
                cr.save().ok();
                cr.translate(nx, ny);
                cr.rotate(-0.30);
                cr.scale(1.0, 0.76);
                cr.arc(0.0, 0.0, 2.6 + extra * 0.5, 0.0, 2.0 * PI);
                let _ = cr.fill();
                cr.restore().ok();
            }
            cr.set_line_width(1.7 + extra);
            cr.move_to(-1.6, 3.0);
            cr.line_to(-1.6, -5.8);
            cr.line_to(5.9, -7.4);
            cr.line_to(5.9, 1.4);
            let _ = cr.stroke();
        } else {
            cr.save().ok();
            cr.translate(-1.3, 3.6);
            cr.rotate(-0.30);
            cr.scale(1.0, 0.76);
            cr.arc(0.0, 0.0, 2.8 + extra * 0.5, 0.0, 2.0 * PI);
            let _ = cr.fill();
            cr.restore().ok();

            cr.set_line_width(1.8 + extra);
            cr.move_to(1.1, 2.9);
            cr.line_to(1.1, -6.6);
            cr.curve_to(4.2, -5.7, 5.6, -3.2, 4.3, -0.5);
            let _ = cr.stroke();
        }
    };

    draw_shape(true);
    draw_shape(false);
    cr.restore().ok();
}

#[cfg(target_os = "linux")]
fn draw_music_notes(cr: &cairo::Context, cx: f64, cy: f64, sec: f64, opacity: f64) {
    // Two restrained, bright floating notes well clear of the dorsal fin and earcups.
    let specs: [(f64, f64, f64, bool, (f64, f64, f64)); 2] = [
        (0.00, 29.0, 0.90, false, (0.40, 0.90, 1.0)),
        (0.50, -28.0, 0.80, true, (1.0, 0.84, 0.42)),
    ];
    for (offset, base_dx, base_scale, double_beam, rgb) in specs {
        let phase = (sec * 0.46 + offset).fract();
        let fade_in = (phase * 4.5).min(1.0);
        let fade_out = ((1.0 - phase) * 2.4).min(1.0);
        let alpha = fade_in * fade_in * (3.0 - 2.0 * fade_in) * fade_out * opacity;
        if alpha <= 0.02 {
            continue;
        }
        let drift_x = (phase * 2.0 * PI).sin() * 4.0;
        let nx = (cx + base_dx + drift_x).clamp(11.0, 97.0);
        let ny = (cy - 22.0 - phase * 26.0).clamp(10.0, 48.0);
        let sc = base_scale * (0.78 + 0.26 * phase);
        let tilt = (phase * 2.0 * PI).sin() * 0.18;
        draw_single_music_note(cr, nx, ny, sc, tilt, double_beam, rgb, alpha);
    }
}

#[cfg(target_os = "linux")]
fn draw_sleeping_snore_bubble(cr: &cairo::Context, motion: SleepingMotion, opacity: f64) {
    let puff = motion.snore_puff;
    let tremor = motion.snore_tremor;

    cr.save().ok();

    // Cute tiny sleeping "o" mouth tucked softly below the closed eyes.
    let mx = 24.5;
    let my = 32.8 - motion.inhale_level * 0.35;
    let mouth_r = 0.85 + puff * 0.75;
    cr.set_source_rgba(0.18, 0.14, 0.28, (0.30 + puff * 0.24) * opacity);
    cr.arc(mx, my, mouth_r, 0.0, 2.0 * PI);
    let _ = cr.fill();
    cr.set_source_rgba(1.0, 1.0, 1.0, (0.50 + puff * 0.30) * opacity);
    cr.set_line_width(0.65);
    cr.arc(mx, my, mouth_r + 0.25, 0.0, 2.0 * PI);
    let _ = cr.stroke();

    // Translucent 3D glass snore bubble inflating diagonally out from the mouth on exhale.
    let r = 1.8 + puff * 4.2;
    let bx = mx + 2.4 + puff * 4.2;
    let by = my + 1.2 + puff * 1.6;

    cr.translate(bx, by);
    cr.rotate(0.24 + tremor * 0.04);
    cr.scale(1.04 + tremor * 0.055, 0.95 - tremor * 0.045);

    // Subtle soft contour behind the bubble so it stays readable on bright white wallpapers.
    cr.set_source_rgba(0.28, 0.46, 0.72, (0.22 + puff * 0.14) * opacity);
    cr.set_line_width(1.7);
    cr.arc(0.0, 0.0, r + 0.35, 0.0, 2.0 * PI);
    let _ = cr.stroke();

    // Translucent soap-bubble radial fill.
    let fill = cairo::RadialGradient::new(-r * 0.28, -r * 0.28, r * 0.12, 0.0, 0.0, r);
    fill.add_color_stop_rgba(0.0, 0.96, 0.99, 1.0, (0.36 + puff * 0.14) * opacity);
    fill.add_color_stop_rgba(0.65, 0.76, 0.92, 1.0, (0.28 + puff * 0.18) * opacity);
    fill.add_color_stop_rgba(1.0, 0.62, 0.85, 1.0, (0.56 + puff * 0.20) * opacity);
    let _ = cr.set_source(&fill);
    cr.arc(0.0, 0.0, r, 0.0, 2.0 * PI);
    let _ = cr.fill();

    // Crisp luminous glass rim.
    cr.set_source_rgba(1.0, 1.0, 1.0, (0.82 + puff * 0.14) * opacity);
    cr.set_line_width(0.85);
    cr.arc(0.0, 0.0, r, 0.0, 2.0 * PI);
    let _ = cr.stroke();

    // Curved specular crescent at top-left + pinpoint sparkle at bottom-right.
    cr.set_line_cap(cairo::LineCap::Round);
    cr.set_source_rgba(1.0, 1.0, 1.0, (0.86 + puff * 0.12) * opacity);
    cr.set_line_width((r * 0.20).clamp(0.65, 1.35));
    cr.new_path();
    cr.arc(0.0, 0.0, r * 0.66, PI * 1.08, PI * 1.44);
    let _ = cr.stroke();

    if r > 3.2 {
        cr.set_source_rgba(1.0, 1.0, 1.0, 0.76 * opacity);
        cr.arc(r * 0.36, r * 0.36, (r * 0.12).clamp(0.45, 0.85), 0.0, 2.0 * PI);
        let _ = cr.fill();
    }

    cr.restore().ok();
}

#[cfg(target_os = "linux")]
fn draw_vector_z(cr: &cairo::Context, x: f64, y: f64, size: f64, tilt: f64, alpha: f64) {
    let hw = size * 0.42;
    let hh = size * 0.46;
    cr.save().ok();
    cr.translate(x, y);
    cr.rotate(tilt);
    cr.set_line_cap(cairo::LineCap::Round);
    cr.set_line_join(cairo::LineJoin::Round);

    // Soft dreamy lavender-indigo outer glow (clean on both light & dark wallpapers, never muddy).
    cr.set_source_rgba(0.48, 0.56, 0.90, alpha * 0.48);
    cr.set_line_width((size * 0.24).clamp(2.0, 3.4));
    cr.move_to(-hw, -hh);
    cr.line_to(hw, -hh);
    cr.line_to(-hw, hh);
    cr.line_to(hw, hh);
    let _ = cr.stroke();

    // Luminous moonlight-white core.
    cr.set_source_rgba(0.96, 0.98, 1.0, alpha * 0.97);
    cr.set_line_width((size * 0.14).clamp(1.3, 2.2));
    cr.move_to(-hw, -hh);
    cr.line_to(hw, -hh);
    cr.line_to(-hw, hh);
    cr.line_to(hw, hh);
    let _ = cr.stroke();
    cr.restore().ok();
}

#[cfg(target_os = "linux")]
fn draw_sleeping_zzz(cr: &cairo::Context, cx: f64, cy: f64, motion: SleepingMotion, opacity: f64) {
    // Three softly drifting Zs synchronized to the snoring breath cycles.
    for i in 0..3 {
        let phase = (motion.breath_cycles * 0.68 + i as f64 / 3.0).fract();
        let fade_in = (phase * 4.0).min(1.0);
        let fade_out = ((1.0 - phase) * 2.4).min(1.0);
        let smooth_in = fade_in * fade_in * (3.0 - 2.0 * fade_in);
        let smooth_out = fade_out * fade_out * (3.0 - 2.0 * fade_out);
        let alpha = smooth_in * smooth_out * opacity;
        if alpha <= 0.03 {
            continue;
        }
        let zx = (cx + 19.0 + phase * 22.0 + (phase * 2.0 * PI).sin() * 2.5).clamp(64.0, 99.0);
        let zy = (cy - 20.0 - phase * 33.0).clamp(8.0, 46.0);
        let size = 6.2 + phase * 6.2;
        let tilt = (phase * 2.0 * PI + i as f64).sin() * 0.14;
        draw_vector_z(cr, zx, zy, size, tilt, alpha);
    }
}

#[cfg(target_os = "linux")]
fn draw_celebrate_sparkles(cr: &cairo::Context, cx: f64, cy: f64, sec: f64, opacity: f64) {
    let specs: [(f64, f64, f64, f64, (f64, f64, f64)); 3] = [
        (-28.0, -24.0, 0.00, 4.6, (1.0, 0.82, 0.24)),
        (29.0, -21.0, 0.34, 4.0, (0.38, 0.88, 1.0)),
        (24.0, 14.0, 0.68, 3.4, (1.0, 0.56, 0.78)),
    ];
    for (dx, dy, phase_off, base_r, (r, g, b)) in specs {
        let wave = 0.5 + 0.5 * ((sec * 4.6 + phase_off * 2.0 * PI).sin());
        let sr = base_r * (0.65 + 0.45 * wave);
        let alpha = (0.48 + 0.48 * wave) * opacity;
        let sx = (cx + dx).clamp(8.0, 100.0);
        let sy = (cy + dy - wave * 3.0).clamp(8.0, 104.0);
        let c = sr * 0.20;
        cr.save().ok();
        cr.translate(sx, sy);
        cr.new_path();
        cr.move_to(0.0, -sr);
        cr.curve_to(c, -c, c, -c, sr, 0.0);
        cr.curve_to(c, c, c, c, 0.0, sr);
        cr.curve_to(-c, c, -c, c, -sr, 0.0);
        cr.curve_to(-c, -c, -c, -c, 0.0, -sr);
        cr.close_path();
        cr.set_source_rgba(r, g, b, alpha);
        let _ = cr.fill();
        cr.restore().ok();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standby_runs_gentle_frame_cadence_while_dnd_stays_0fps() {
        assert_eq!(PetMood::Idle.continuous_interval_ms(), None);
        assert_eq!(PetMood::Dnd.continuous_interval_ms(), None);
        assert_eq!(PetMood::Working.continuous_interval_ms(), Some(50));
        assert_eq!(PetMood::Approval.continuous_interval_ms(), Some(42));
        assert_eq!(PetMood::Recording.continuous_interval_ms(), Some(33));

        // Default awake standby animates gently at ~24fps (42ms) and boosts to 30fps (33ms) while hovered.
        let mut anim = PetAnimState::default();
        assert!(anim.is_standby_idle());
        assert!(anim.needs_frame_timer());
        assert_eq!(anim.frame_interval_ms(), Some(STANDBY_FRAME_INTERVAL_MS));

        anim.hover_local = Some((PET_ANCHOR_X + 20.0, PET_ANCHOR_Y));
        assert_eq!(anim.frame_interval_ms(), Some(33));
        for _ in 0..40 {
            anim.advance(33.0);
        }
        assert!(anim.eyes.x > 0.4, "hover pointer should take priority over standby ambient gaze");
        anim.hover_local = None;
        assert_eq!(anim.frame_interval_ms(), Some(STANDBY_FRAME_INTERVAL_MS));
        assert!(anim.needs_frame_timer());

        // Switching to DND (either via `mood: "dnd"` or `dnd: true`) settles eyes back to 0fps static.
        anim.set_state(&PetRenderState {
            mood: "dnd".into(),
            dnd: true,
            ..Default::default()
        });
        assert!(!anim.is_standby_idle());
        assert_eq!(anim.frame_interval_ms(), None);
        let mut still_running = true;
        for _ in 0..80 {
            still_running = anim.advance(33.0);
            if !still_running {
                break;
            }
        }
        assert!(!still_running, "DND mood should settle back to 0fps static power-saving");
    }

    #[test]
    fn blink_finishes_within_duration_and_is_suppressed_in_dnd() {
        let mut anim = PetAnimState::default();
        anim.start_blink();
        assert!(anim.needs_frame_timer());
        anim.advance(80.0);
        assert!(anim.blink_closeness() > 0.9);
        anim.advance(100.0);
        assert_eq!(anim.blink_closeness(), 0.0);
        assert!(anim.blink_ms.is_none());

        anim.set_state(&PetRenderState {
            mood: "dnd".into(),
            dnd: true,
            ..Default::default()
        });
        anim.start_blink();
        assert!(anim.blink_ms.is_none());
        assert!(!anim.needs_frame_timer());
    }

    #[test]
    fn parses_hex_rgb_colors() {
        let (r, g, b) = parse_hex_rgb("#6A2CF0").unwrap();
        assert!((r - 0x6A as f64 / 255.0).abs() < 1e-6);
        assert!((g - 0x2C as f64 / 255.0).abs() < 1e-6);
        assert!((b - 0xF0 as f64 / 255.0).abs() < 1e-6);
        assert!(parse_hex_rgb("invalid").is_none());
    }

    #[test]
    fn pet_bloub_face_maps_all_8_moods_and_2_idle_actions_distinctly() {
        let mut anim = PetAnimState::default();
        anim.set_state(&PetRenderState {
            mood: "idle".into(),
            target_bot_id: Some("b1".into()),
            bot_options: vec![PetBotOption {
                id: "b1".into(),
                name: "小波".into(),
                color: "#1e86fc".into(),
                avatar: Some(super::super::PetAvatar {
                    shape: "octopus".into(),
                    expression: "natural".into(),
                    material: "flat".into(),
                    view: "auto".into(),
                }),
                unread: false,
                disabled_reason: None,
            }],
            ..Default::default()
        });
        let standby = pet_bloub_face(&anim);
        assert_eq!(standby.eyes[0].open, 1.0);

        // Standby blink squashes eye openness cleanly.
        anim.start_blink();
        anim.advance(80.0);
        let blinking = pet_bloub_face(&anim);
        assert!(blinking.eyes[0].open < 0.25, "mid-blink should close eyes, got {}", blinking.eyes[0].open);
        anim.advance(120.0);

        // Idle Listening -> joyful upward-bent eyes.
        anim.set_state(&PetRenderState {
            mood: "idle".into(),
            idle_action: Some("listening".into()),
            ..Default::default()
        });
        let listening = pet_bloub_face(&anim);
        assert!(listening.eyes[0].bend > 0.08, "listening should curve upward happily");

        // Idle Sleeping -> downward-bent peaceful sleeping eyes.
        anim.set_state(&PetRenderState {
            mood: "idle".into(),
            idle_action: Some("sleeping".into()),
            ..Default::default()
        });
        let sleeping = pet_bloub_face(&anim);
        assert!(sleeping.eyes[0].bend < -0.05, "sleeping should curve peacefully downward");

        // Working -> focused oval eyes.
        anim.set_state(&PetRenderState { mood: "working".into(), ..Default::default() });
        let working = pet_bloub_face(&anim);
        assert!(working.eyes[0].oval > 0.7);

        // Recognizing -> curious asymmetric eyes.
        anim.set_state(&PetRenderState { mood: "recognizing".into(), ..Default::default() });
        let recognizing = pet_bloub_face(&anim);
        assert!((recognizing.eyes[0].width - recognizing.eyes[1].width).abs() > 0.1);

        // Recording (normal vs cancelling) -> wide attentive vs furrowed firm eyes.
        anim.set_state(&PetRenderState { mood: "recording".into(), ..Default::default() });
        anim.set_voice(0.8, 1200, false);
        let rec_normal = pet_bloub_face(&anim);
        assert!(rec_normal.eyes[0].height > 0.45);
        anim.set_voice(0.8, 1200, true);
        let rec_cancel = pet_bloub_face(&anim);
        assert!(rec_cancel.eyes[0].tilt > 20.0 && rec_cancel.eyes[1].tilt < -20.0);

        // Approval -> initial surprise round eyes, then concern waiting eyes.
        anim.set_state(&PetRenderState { mood: "approval".into(), ..Default::default() });
        let approval_hop = pet_bloub_face(&anim);
        assert_eq!(approval_hop.eyes[0].oval, 1.0);
        anim.elapsed_ms = 2400.0;
        let approval_wait = pet_bloub_face(&anim);
        assert!(approval_wait.eyes[0].tilt < -20.0);

        // Error -> concern drooping angled eyes.
        anim.set_state(&PetRenderState { mood: "error".into(), ..Default::default() });
        let error = pet_bloub_face(&anim);
        assert!(error.eyes[0].tilt < -20.0 && error.eyes[1].tilt > 20.0);

        // Celebrate -> joyful smile curve.
        anim.set_state(&PetRenderState { mood: "celebrate".into(), ..Default::default() });
        let celebrate = pet_bloub_face(&anim);
        assert!(celebrate.eyes[0].bend > 0.08);

        // DND -> static peaceful closed curve at 0 fps.
        anim.set_state(&PetRenderState { mood: "dnd".into(), dnd: true, ..Default::default() });
        let dnd = pet_bloub_face(&anim);
        assert!(dnd.eyes[0].bend < -0.05);
        assert_eq!(anim.frame_interval_ms(), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn bloub_materials_render_distinct_flat_sticker_and_matrix_pixels() {
        let render_material = |material: &str| {
            let mut surface = cairo::ImageSurface::create(cairo::Format::ARgb32, 120, 120).unwrap();
            let cr = cairo::Context::new(&surface).unwrap();
            cr.translate(60.0, 60.0);
            let mut anim = PetAnimState::default();
            anim.set_state(&PetRenderState {
                target_bot_id: Some("b".into()),
                bot_options: vec![PetBotOption {
                    id: "b".into(),
                    name: "Bloub".into(),
                    color: "#1e86fc".into(),
                    avatar: Some(super::super::PetAvatar {
                        shape: "cloud".into(),
                        expression: "natural".into(),
                        material: material.into(),
                        view: "center".into(),
                    }),
                    unread: false,
                    disabled_reason: None,
                }],
                ..Default::default()
            });
            draw_bloub_body(&cr, &anim, PET_BLOUB_SIZE, 1.0);
            drop(cr);
            surface.flush();
            let stride = surface.stride() as usize;
            let data = surface.data().unwrap();
            let mut white = 0usize;
            let mut dark = 0usize;
            let mut blue_dominant = 0usize;
            for y in 0..120 {
                for x in 0..120 {
                    let i = y * stride + x * 4;
                    let px = u32::from_ne_bytes(data[i..i + 4].try_into().unwrap());
                    let a = (px >> 24) & 0xff;
                    let r = (px >> 16) & 0xff;
                    let g = (px >> 8) & 0xff;
                    let b = px & 0xff;
                    if a > 200 {
                        if r > 235 && g > 235 && b > 235 {
                            white += 1;
                        } else if r < 45 && g < 55 && b < 70 {
                            dark += 1;
                        } else if b > r + 40 {
                            blue_dominant += 1;
                        }
                    }
                }
            }
            (white, dark, blue_dominant)
        };

        let (flat_white, flat_dark, flat_blue) = render_material("flat");
        assert!(flat_blue > 800, "flat blue Bloub should fill body with sky blue, got {flat_blue}");
        assert!(flat_white > 40, "flat blue Bloub should render crisp white projected eyes, got {flat_white}");
        assert_eq!(flat_dark, 0, "flat sky-blue Bloub should not have dark screen pixels");

        let (sticker_white, sticker_dark, _) = render_material("sticker");
        assert!(sticker_white > 80, "sticker should render white die-cut paper border, got {sticker_white}");
        assert!(sticker_dark > 80, "sticker should render deep ink eyes and contour, got {sticker_dark}");

        let (_, matrix_dark, matrix_blue) = render_material("matrix");
        assert!(matrix_dark > 800, "matrix should render dark graphite LED panel, got {matrix_dark}");
        assert!(matrix_blue > 30, "matrix should render blue-glowing LED eye diodes, got {matrix_blue}");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn selected_bloub_pixels_follow_picker_and_snapshot_without_resetting_blink() {
        fn pixel(anim: &PetAnimState, x: usize, y: usize) -> [u8; 4] {
            let mut surface = cairo::ImageSurface::create(cairo::Format::ARgb32, 100, 100).unwrap();
            let cr = cairo::Context::new(&surface).unwrap();
            cr.translate(50.0, 50.0);
            draw_bloub_body(&cr, anim, PET_BLOUB_SIZE, 1.0);
            drop(cr);
            surface.flush();
            let i = y * surface.stride() as usize + x * 4;
            u32::from_ne_bytes(surface.data().unwrap()[i..i + 4].try_into().unwrap()).to_be_bytes()
        }
        let mut anim = PetAnimState::default();
        let default_px = pixel(&anim, 50, 62);
        let mut state = PetRenderState {
            target_bot_id: Some("round".into()),
            bot_options: vec![
                PetBotOption {
                    id: "sticker-green".into(),
                    name: "green".into(),
                    color: "#00ff00".into(),
                    unread: true,
                    disabled_reason: None,
                    avatar: Some(super::super::PetAvatar {
                        shape: "spark".into(),
                        expression: "smile".into(),
                        material: "flat".into(),
                        view: "center".into(),
                    }),
                },
                PetBotOption {
                    id: "round".into(),
                    name: "round".into(),
                    color: "#ff0000".into(),
                    unread: false,
                    disabled_reason: None,
                    avatar: Some(super::super::PetAvatar {
                        shape: "circle".into(),
                        expression: "natural".into(),
                        material: "flat".into(),
                        view: "center".into(),
                    }),
                },
            ],
            ..Default::default()
        };
        anim.set_state(&state);
        assert_eq!(pixel(&anim, 50, 62), [255, 255, 0, 0]);
        assert_eq!(anim.appearance().shape, super::super::bloub::BloubShape::Circle);
        anim.start_blink();
        anim.advance(80.0);
        anim.set_target(Some(&state.bot_options[0]));
        assert_eq!(pixel(&anim, 50, 62), [255, 0, 255, 0]);
        assert_eq!(anim.appearance().shape, super::super::bloub::BloubShape::Spark);
        assert_eq!(anim.appearance().expression, BloubExpression::Smile);
        assert!(anim.blink_closeness() > 0.9, "switching target Bot must not reset active blink");
        state.bot_options.clear();
        anim.set_state(&state);
        assert_eq!(pixel(&anim, 50, 62), default_px);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn set_state_skips_readonly_duplicate_falls_back_to_top_color_and_preserves_voice_clock() {
        fn pixel(anim: &PetAnimState, x: usize, y: usize) -> [u8; 4] {
            let mut surface = cairo::ImageSurface::create(cairo::Format::ARgb32, 100, 100).unwrap();
            let cr = cairo::Context::new(&surface).unwrap();
            cr.translate(50.0, 50.0);
            draw_bloub_body(&cr, anim, PET_BLOUB_SIZE, 1.0);
            drop(cr);
            surface.flush();
            let i = y * surface.stride() as usize + x * 4;
            u32::from_ne_bytes(surface.data().unwrap()[i..i + 4].try_into().unwrap()).to_be_bytes()
        }

        // 1. Duplicate ID where a read-only entry precedes the active bot must pick the active bot's color & Bloub shape.
        let mut anim = PetAnimState::default();
        anim.set_state(&PetRenderState {
            target_bot_id: Some("hailan".into()),
            target_bot_color: Some("#1e86fc".into()),
            bot_options: vec![
                PetBotOption {
                    id: "hailan".into(),
                    name: "海蓝（旧副本）".into(),
                    color: "#9A9A9A".into(),
                    avatar: None,
                    unread: false,
                    disabled_reason: Some("离线".into()),
                },
                PetBotOption {
                    id: "hailan".into(),
                    name: "海蓝".into(),
                    color: "#0000ff".into(),
                    avatar: Some(super::super::PetAvatar {
                        shape: "droplet".into(),
                        expression: "curious".into(),
                        material: "flat".into(),
                        view: "auto".into(),
                    }),
                    unread: false,
                    disabled_reason: None,
                },
            ],
            ..Default::default()
        });
        assert_eq!(pixel(&anim, 50, 62), [255, 0, 0, 255], "must render active blue bot, not read-only gray duplicate");
        assert_eq!(anim.appearance().shape, super::super::bloub::BloubShape::Droplet);
        assert_eq!(anim.appearance().expression, BloubExpression::Curious);

        // 2. When bot_options omits the target ID, set_state must fall back to top-level target_bot_color.
        anim.set_state(&PetRenderState {
            target_bot_id: Some("missing".into()),
            target_bot_color: Some("#00ff00".into()),
            bot_options: Vec::new(),
            ..Default::default()
        });
        assert_eq!(pixel(&anim, 50, 62), [255, 0, 255, 0], "must fall back to top-level target_bot_color instead of default blue");

        // 3. In DND (0 fps static mode), switching target Bot must request a brief redraw burst then return to 0 fps.
        anim.set_state(&PetRenderState {
            mood: "dnd".into(),
            dnd: true,
            target_bot_id: Some("a".into()),
            target_bot_color: Some("#ff0000".into()),
            ..Default::default()
        });
        while anim.advance(33.0) {}
        assert!(!anim.needs_frame_timer(), "settled DND should sleep at 0 fps");
        anim.set_state(&PetRenderState {
            mood: "dnd".into(),
            dnd: true,
            target_bot_id: Some("b".into()),
            target_bot_color: Some("#00ff00".into()),
            ..Default::default()
        });
        assert!(anim.needs_frame_timer(), "switching target Bot in 0 fps DND must wake briefly to commit redraw");
        let mut steps = 0;
        while anim.advance(33.0) {
            steps += 1;
            assert!(steps <= 5, "DND redraw burst must converge quickly back to 0 fps");
        }
        assert!(!anim.needs_frame_timer());

        // 4. Handoff from direct_voice_pending into real Recording mood must preserve elapsed_ms without jumping back to 0.
        let mut voice_anim = PetAnimState::default();
        voice_anim.set_direct_voice_pending(true, false);
        voice_anim.advance(100.0);
        voice_anim.advance(100.0);
        let before_handoff = voice_anim.elapsed_ms;
        assert!(before_handoff >= 199.0);
        voice_anim.set_state(&PetRenderState {
            mood: "recording".into(),
            ..Default::default()
        });
        assert!(
            voice_anim.elapsed_ms >= before_handoff,
            "entering real Recording from direct_voice_pending must not reset elapsed_ms ({} < {})",
            voice_anim.elapsed_ms,
            before_handoff
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pet_body_has_no_bottom_left_dot_or_top_right_static_badge() {
        let mut surface = cairo::ImageSurface::create(
            cairo::Format::ARgb32,
            super::super::geometry::PET_WINDOW_WIDTH,
            super::super::geometry::PET_WINDOW_HEIGHT,
        )
        .unwrap();
        let cr = cairo::Context::new(&surface).unwrap();
        let mut anim = PetAnimState::default();
        anim.set_state(&PetRenderState {
            target_bot_id: Some("xiaocai".into()),
            target_bot_color: Some("#E8A65D".into()),
            badge_count: 5,
            approval_badge_count: 2,
            bot_options: vec![PetBotOption {
                id: "xiaocai".into(),
                name: "小菜".into(),
                color: "#E8A65D".into(),
                avatar: None,
                unread: true,
                disabled_reason: None,
            }],
            ..Default::default()
        });
        cr.translate(PET_ANCHOR_X, PET_ANCHOR_Y);
        draw_bloub_body(&cr, &anim, PET_BLOUB_SIZE, 1.0);
        drop(cr);
        surface.flush();
        let stride = surface.stride() as usize;
        let data = surface.data().unwrap();
        let px = |x: usize, y: usize| {
            let i = y * stride + x * 4;
            u32::from_ne_bytes(data[i..i + 4].try_into().unwrap()).to_be_bytes()
        };
        // Bottom-left old dot outer ring (23, 87) and top-right old badge center (73, 34) have alpha == 0.
        assert_eq!(px(23, 87)[0], 0, "old bottom-left dot area must remain transparent");
        assert_eq!(px(73, 34)[0], 0, "old top-right badge area must remain transparent");
    }

    #[test]
    fn extracts_first_display_char_for_bot_switch_badge() {
        assert_eq!(first_display_char("小波"), "小");
        assert_eq!(first_display_char("  deepbot "), "D");
        assert_eq!(first_display_char(""), "B");
    }

    #[test]
    fn formats_voice_elapsed_and_clamps_voice_level() {
        assert_eq!(format_voice_elapsed(0), "0:00");
        assert_eq!(format_voice_elapsed(3_400), "0:03");
        assert_eq!(format_voice_elapsed(60_000), "1:00");
        let mut anim = PetAnimState::default();
        anim.set_voice(1.8, 3_400, true);
        assert_eq!(anim.voice_level, 1.0);
        assert_eq!(anim.voice_elapsed_ms, 3_400);
        assert!(anim.voice_cancelling);
        anim.set_voice(f64::NAN, 0, false);
        assert_eq!(anim.voice_level, 0.0);
        assert_eq!(anim.voice_elapsed_ms, 0);
        assert!(!anim.voice_cancelling);
    }

    #[test]
    fn direct_voice_pending_drives_recording_mood_and_continuous_animation() {
        let mut anim = PetAnimState::default();
        assert_eq!(anim.effective_mood(), PetMood::Idle);
        assert_eq!(anim.frame_interval_ms(), Some(STANDBY_FRAME_INTERVAL_MS));

        anim.set_direct_voice_pending(true, false);
        assert_eq!(anim.effective_mood(), PetMood::Recording);
        assert!(anim.needs_frame_timer());
        assert_eq!(anim.frame_interval_ms(), Some(33));

        // Transition into real Recording state from TSX takes over seamlessly.
        anim.set_state(&PetRenderState { mood: "recording".into(), ..Default::default() });
        anim.set_voice(0.65, 1_800, false);
        assert!(!anim.direct_voice_pending);
        assert_eq!(anim.effective_mood(), PetMood::Recording);
        assert_eq!(anim.voice_elapsed_ms, 1_800);

        // Ending recording returns cleanly to gentle standby cadence.
        anim.set_state(&PetRenderState::default());
        anim.set_voice(0.0, 0, false);
        assert_eq!(anim.effective_mood(), PetMood::Idle);
        assert_eq!(anim.frame_interval_ms(), Some(STANDBY_FRAME_INTERVAL_MS));
    }

    #[test]
    fn formats_work_status_counts_for_radial_menu_slots() {
        assert_eq!(format_work_status_count(false, 4), ("–".into(), false));
        assert_eq!(format_work_status_count(true, 0), ("0".into(), false));
        assert_eq!(format_work_status_count(true, 2), ("2".into(), true));
        assert_eq!(format_work_status_count(true, 99), ("99".into(), true));
        assert_eq!(format_work_status_count(true, 120), ("99+".into(), true));

        let mut anim = PetAnimState::default();
        anim.set_state(&PetRenderState {
            work_status: Some(crate::pet::PetWorkStatusState {
                available: true,
                running_count: 3,
                unseen_count: 5,
                running_items: Vec::new(),
                unseen_items: Vec::new(),
            }),
            ..Default::default()
        });
        assert_eq!(anim.work_status.count_for(PetWorkStatusKind::Running), 3);
        assert_eq!(anim.work_status.count_for(PetWorkStatusKind::Unseen), 5);
    }

    #[test]
    fn idle_actions_parse_gate_on_idle_mood_and_select_low_power_intervals() {
        assert_eq!(PetIdleAction::parse(Some("listening")), Some(PetIdleAction::Listening));
        assert_eq!(PetIdleAction::parse(Some("sleeping")), Some(PetIdleAction::Sleeping));
        assert_eq!(PetIdleAction::parse(Some("eating")), None);
        assert_eq!(PetIdleAction::parse(Some("stretching")), None);
        assert_eq!(PetIdleAction::parse(Some("strolling")), None);
        assert_eq!(PetIdleAction::parse(Some("unknown")), None);
        assert_eq!(PetIdleAction::parse(None), None);

        let mut anim = PetAnimState::default();
        assert_eq!(anim.active_idle_action(), None);
        assert_eq!(anim.frame_interval_ms(), Some(STANDBY_FRAME_INTERVAL_MS));

        // Sleeping uses smooth 33ms cadence matching Recording while still returning to standby on clear.
        anim.set_state(&PetRenderState {
            mood: "idle".into(),
            idle_action: Some("sleeping".into()),
            ..Default::default()
        });
        assert_eq!(anim.active_idle_action(), Some(PetIdleAction::Sleeping));
        assert_eq!(anim.frame_interval_ms(), Some(33));
        assert!(anim.needs_frame_timer());

        // Switching to a non-idle mood (e.g. working) or DND immediately suppresses idle actions.
        anim.set_state(&PetRenderState {
            mood: "working".into(),
            idle_action: Some("sleeping".into()),
            ..Default::default()
        });
        assert_eq!(anim.active_idle_action(), None);
        assert_eq!(anim.frame_interval_ms(), Some(50));

        anim.set_state(&PetRenderState {
            mood: "idle".into(),
            dnd: true,
            idle_action: Some("listening".into()),
            ..Default::default()
        });
        assert_eq!(anim.active_idle_action(), None);
        assert_eq!(anim.frame_interval_ms(), None);
        assert!(!anim.needs_frame_timer());

        // Listening uses 33ms interval and clear_idle_action returns smoothly to gentle standby.
        anim.set_state(&PetRenderState {
            mood: "idle".into(),
            idle_action: Some("listening".into()),
            ..Default::default()
        });
        assert_eq!(anim.active_idle_action(), Some(PetIdleAction::Listening));
        assert_eq!(anim.frame_interval_ms(), Some(33));
        assert!(anim.clear_idle_action());
        assert_eq!(anim.active_idle_action(), None);
        assert_eq!(anim.frame_interval_ms(), Some(STANDBY_FRAME_INTERVAL_MS));
        assert!(anim.needs_frame_timer());
    }

    #[test]
    fn standby_motion_breathes_sways_glances_and_blinks_gently_within_bounds() {
        let start = standby_motion(0.0);
        let seam = standby_motion(STANDBY_CYCLE_SEC);
        assert!((start.pose.dx - seam.pose.dx).abs() < 1e-6);
        assert!((start.pose.dy - seam.pose.dy).abs() < 1e-6);
        assert!((start.pose.tilt_rad - seam.pose.tilt_rad).abs() < 1e-6);
        assert!((start.gaze_x - seam.gaze_x).abs() < 1e-6);

        let mut min_dx = f64::INFINITY;
        let mut max_dx = f64::NEG_INFINITY;
        let mut min_dy = f64::INFINITY;
        let mut max_dy = f64::NEG_INFINITY;
        let mut min_tilt = f64::INFINITY;
        let mut max_tilt = f64::NEG_INFINITY;
        let mut min_gaze_x = f64::INFINITY;
        let mut max_gaze_x = f64::NEG_INFINITY;
        let mut saw_stretch = false;
        let mut saw_squash = false;

        for step in 0..250 {
            let m = standby_motion(step as f64 * 0.04);
            min_dx = min_dx.min(m.pose.dx);
            max_dx = max_dx.max(m.pose.dx);
            min_dy = min_dy.min(m.pose.dy);
            max_dy = max_dy.max(m.pose.dy);
            min_tilt = min_tilt.min(m.pose.tilt_rad);
            max_tilt = max_tilt.max(m.pose.tilt_rad);
            min_gaze_x = min_gaze_x.min(m.gaze_x);
            max_gaze_x = max_gaze_x.max(m.gaze_x);

            // Stay noticeably subtler than Listening/Sleeping and safely inside the 108x112 canvas.
            assert!(m.pose.dx.abs() < 2.3, "standby sway must stay restrained");
            assert!(m.pose.dy > -3.0 && m.pose.dy < 2.0, "standby breath lift must stay gentle");
            assert!(m.pose.tilt_rad.abs() < 0.095, "standby head tilt must stay subtle");
            assert!((0.0..=1.0).contains(&m.blink));
            assert!((0.0..=1.0).contains(&m.perk));
            if m.pose.scale_y > 1.015 && m.pose.scale_x < 0.992 {
                saw_stretch = true;
            }
            if m.pose.scale_x > 1.012 && m.pose.scale_y < 0.988 {
                saw_squash = true;
            }
        }

        assert!(min_dx < -1.0 && max_dx > 1.2, "standby should gently sway left and right");
        assert!(max_dy - min_dy > 2.0, "standby should have visible soft breathing lift");
        assert!(min_tilt < -0.05 && max_tilt > 0.05, "standby should occasionally tilt playfully");
        assert!(
            start.gaze_x > 0.4 && start.gaze_y < -0.3,
            "standby default gaze should look diagonally up-right"
        );
        assert!(
            max_gaze_x - min_gaze_x > 0.45,
            "standby should include soft ambient glances around the resting gaze"
        );
        assert!(saw_stretch && saw_squash, "standby breathing should preserve soft jelly elasticity");

        // Verify natural single blink and double blink windows exist while t=0 stays open.
        assert_eq!(standby_motion(0.0).blink, 0.0);
        assert!(standby_motion(4.15).blink > 0.9, "single blink peak after curious tilt");
        assert!(standby_motion(8.95).blink > 0.9, "first blink of light double blink");
        assert_eq!(standby_motion(9.12).blink, 0.0, "open gap between double blink");
        assert!(standby_motion(9.28).blink > 0.9, "second blink of light double blink");

        // Verify ambient gaze yields immediately to pointer hover and suppresses cleanly in DND.
        let mut anim = PetAnimState::default();
        anim.elapsed_ms = 2500.0;
        assert!(anim.eye_target().0 > 0.3, "standby curious moment glances right when unhovered");
        anim.hover_local = Some((PET_ANCHOR_X - 30.0, PET_ANCHOR_Y));
        assert!(anim.eye_target().0 < -0.7, "pointer hover must override ambient standby gaze");
        anim.hover_local = None;
        anim.set_state(&PetRenderState {
            mood: "idle".into(),
            dnd: true,
            ..Default::default()
        });
        assert_eq!(anim.eye_target(), (0.0, 0.0), "DND must keep eyes centered and still");
    }

    #[test]
    fn listening_motion_sways_bounces_and_squashes_within_window_bounds() {
        let mut min_dx = f64::INFINITY;
        let mut max_dx = f64::NEG_INFINITY;
        let mut min_dy = f64::INFINITY;
        let mut max_dy = f64::NEG_INFINITY;
        let mut min_tilt = f64::INFINITY;
        let mut max_tilt = f64::NEG_INFINITY;
        let mut saw_stretch = false;
        let mut saw_squash = false;

        for step in 0..120 {
            let m = listening_motion(step as f64 * 0.033);
            min_dx = min_dx.min(m.pose.dx);
            max_dx = max_dx.max(m.pose.dx);
            min_dy = min_dy.min(m.pose.dy);
            max_dy = max_dy.max(m.pose.dy);
            min_tilt = min_tilt.min(m.pose.tilt_rad);
            max_tilt = max_tilt.max(m.pose.tilt_rad);
            assert!((0.0..=1.0).contains(&m.beat_pulse));
            assert!(m.pose.dx.abs() < 4.5, "horizontal sway must stay inside pet canvas");
            assert!(m.pose.dy > -6.0 && m.pose.dy < 2.0, "bounce must stay inside pet canvas");
            if m.pose.scale_y > 1.02 && m.pose.scale_x < 0.99 {
                saw_stretch = true;
            }
            if m.pose.scale_x > 1.02 && m.pose.scale_y < 0.99 {
                saw_squash = true;
            }
        }
        assert!(min_dx < -2.2 && max_dx > 2.2, "listening should sway clearly left and right");
        assert!(max_dy - min_dy > 2.5, "listening should bounce rhythmically");
        assert!(min_tilt < -0.10 && max_tilt > 0.10, "listening should rock playfully");
        assert!(saw_stretch && saw_squash, "listening should have elastic squash-and-stretch");
    }

    #[test]
    fn headphone_geometry_keeps_slim_side_profile_within_canvas() {
        for step in 0..80 {
            let m = listening_motion(step as f64 * 0.033);
            let g = headphone_geometry(m);
            let cup_width = g.cup_outer_u - g.cup_inner_u;
            let cup_height = g.cup_half_height * 2.0;
            // Side-profile earcups stay slim (height at least 2x thickness), never front-facing discs.
            assert!(
                cup_height / cup_width > 2.0,
                "side-profile earcup should stay slender, got {cup_width:.2}x{cup_height:.2}"
            );
            // Earcups hug the body silhouette closely and stay inside the 108x112 pet canvas.
            assert!(g.cup_inner_u < 0.0, "inner cushion should seat flush against the body contour");
            let outer_half_span = (g.ear_offset_x + g.cup_outer_u) * (70.0 / 48.0) * m.pose.scale_x;
            assert!(
                PET_ANCHOR_X + m.pose.dx - outer_half_span > 4.0
                    && PET_ANCHOR_X + m.pose.dx + outer_half_span < 104.0
            );
            let top_win_y = PET_ANCHOR_Y
                + m.pose.dy
                + (g.ear_y - g.cup_half_height - 25.0) * (70.0 / 48.0) * m.pose.scale_y;
            let bottom_win_y = PET_ANCHOR_Y
                + m.pose.dy
                + (g.ear_y + g.cup_half_height - 25.0) * (70.0 / 48.0) * m.pose.scale_y;
            assert!(top_win_y > 20.0 && bottom_win_y < 96.0);
        }
    }

    #[test]
    fn sleeping_motion_breathes_asymmetrically_and_puffs_snore_bubble_on_exhale() {
        let inhale_peak = sleeping_motion(SLEEP_BREATH_PERIOD_SEC * 0.46);
        let exhale_snore = sleeping_motion(SLEEP_BREATH_PERIOD_SEC * 0.85);
        let rest_trough = sleeping_motion(SLEEP_BREATH_PERIOD_SEC * 0.96);

        assert!(inhale_peak.inhale_level > 0.95);
        assert!(inhale_peak.snore_puff < 0.15, "bubble should shrink inward at end of inhale");
        assert!(
            exhale_snore.snore_puff > 0.90,
            "bubble should inflate plumply during exhale snore"
        );
        assert!(
            inhale_peak.pose.scale_y - rest_trough.pose.scale_y > 0.10,
            "breathing heave should visibly expand and compress the body"
        );
        assert!(
            rest_trough.pose.dy - inhale_peak.pose.dy > 3.5,
            "body should visibly rise on inhale and settle on exhale"
        );

        let mut saw_tremor = false;
        for step in 0..100 {
            let m = sleeping_motion(step as f64 * 0.033);
            assert!((0.0..=1.0).contains(&m.inhale_level));
            assert!((0.0..=1.0).contains(&m.snore_puff));
            if m.snore_tremor.abs() > 0.3 {
                saw_tremor = true;
            }
        }
        assert!(saw_tremor, "snoring exhale should include subtle organic tremor");
    }

    #[test]
    fn bubble_stack_anim_fades_in_glides_up_fades_out_and_settles_to_0fps() {
        assert_eq!(format_stack_overflow_pill_text(0, None, 0), None);
        assert_eq!(
            format_stack_overflow_pill_text(2, Some("还有 2 条更早通知 · 来自 小菜"), 0),
            Some("还有 2 条更早通知 · 来自 小菜".into())
        );
        assert_eq!(
            format_stack_overflow_pill_text(1, Some("还有 1 条更早通知 · 来自 小菜"), 2),
            Some("还有 3 条更早通知".into())
        );

        #[cfg(target_os = "linux")]
        {
            use super::super::geometry::{BubbleCardSize, compute_bubble_stack_layout};
            let work_area = Rect::new(0, 32, 1280, 720);
            let make_bubble = |id: &str, body: &str| PetBubbleRenderState {
                id: id.into(),
                kind: "message".into(),
                bot_id: "xiaobo".into(),
                bot_name: "小波".into(),
                bot_color: "#E85D75".into(),
                badge_label: None,
                body: body.into(),
                full_body: None,
                count: 1,
                more_summary: None,
                work_id: None,
                attention_id: None,
                persistent: false,
            };
            let m = BubbleMetrics {
                card_width: BUBBLE_CARD_WIDTH,
                card_height: 80,
                is_truncated: false,
                expanded: false,
                body_viewport_h: 24,
                body_content_h: 24,
                max_scroll_y: 0.0,
            };

            let mut anim = BubbleStackAnimState::default();
            let b1 = make_bubble("m1", "第一条");
            let l1 = compute_bubble_stack_layout(
                1222.0,
                602.0,
                &[BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 80 }],
                false,
                work_area,
            );
            anim.sync_targets(&[b1.clone()], Some(&l1), &[m]);
            assert!(anim.needs_anim_timer());
            assert_eq!(anim.items.len(), 1);
            assert!(anim.items[0].current_y > anim.items[0].target_y);

            // Settle b1 completely -> stops timer (0 fps idle).
            for _ in 0..30 {
                if !anim.advance(16.0) {
                    break;
                }
            }
            assert!(!anim.needs_anim_timer());
            assert_eq!(anim.items[0].alpha, 1.0);
            let settled_y1 = anim.items[0].current_y;

            // Second bubble arrives at slot 0: b1 smoothly shifts upward from settled_y1, b2 fades in.
            let b2 = make_bubble("m2", "第二条");
            let l2 = compute_bubble_stack_layout(
                1222.0,
                602.0,
                &[
                    BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 80 },
                    BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: 80 },
                ],
                false,
                work_area,
            );
            anim.sync_targets(&[b2.clone(), b1.clone()], Some(&l2), &[m, m]);
            assert!(anim.needs_anim_timer());
            let item1 = anim.items.iter().find(|i| i.id == "m1").unwrap();
            assert_eq!(item1.current_y, settled_y1);
            assert!(item1.target_y < settled_y1);
            for _ in 0..40 {
                if !anim.advance(16.0) {
                    break;
                }
            }
            assert!(!anim.needs_anim_timer());

            // b1 expires -> enters exiting fade-out while b2 stays completely steady!
            let b2_y_before = anim.items.iter().find(|i| i.id == "m2").unwrap().current_y;
            anim.sync_targets(&[b2], Some(&l1), &[m]);
            assert!(anim.needs_anim_timer());
            assert!(anim.items.iter().find(|i| i.id == "m1").unwrap().exiting);
            assert_eq!(anim.items.iter().find(|i| i.id == "m2").unwrap().target_y, b2_y_before);

            for _ in 0..30 {
                if !anim.advance(16.0) {
                    break;
                }
            }
            assert!(!anim.needs_anim_timer());
            assert_eq!(anim.items.len(), 1);
            assert_eq!(anim.items[0].id, "m2");
        }
    }

    #[test]
    fn bubble_geom_transition_eases_out_smoothly_and_converges_to_exact_target() {
        assert_eq!(bubble_ease_out_cubic(-0.5), 0.0);
        assert_eq!(bubble_ease_out_cubic(0.0), 0.0);
        assert_eq!(bubble_ease_out_cubic(1.0), 1.0);
        assert_eq!(bubble_ease_out_cubic(2.0), 1.0);
        // Concave ease-out: first quarter covers more distance than last quarter.
        let q1 = bubble_ease_out_cubic(0.25);
        let q2 = bubble_ease_out_cubic(0.50);
        let q3 = bubble_ease_out_cubic(0.75);
        assert!(q1 > 0.5 && q1 < q2 && q2 < q3 && q3 < 1.0);
        assert!((q1 - 0.0) > (1.0 - q3));

        let compact = BubbleRectF { x: 8.0, y: 420.0, width: 286.0, height: 84.0 };
        let expanded = BubbleRectF { x: 8.0, y: 184.0, width: 286.0, height: 320.0 };
        let mut tr = BubbleGeomTransition::start(compact, expanded, 0.0, 1.0, BUBBLE_EXPAND_ANIM_MS);
        assert!(tr.is_active());
        assert_eq!(tr.current_rect(), compact);
        assert_eq!(tr.current_expand(), 0.0);

        let mut prev_h = compact.height;
        let mut prev_exp = 0.0;
        let mut ticks = 0;
        while tr.advance(16.0) {
            ticks += 1;
            let r = tr.current_rect();
            let e = tr.current_expand();
            // Monotonic growth & anchor-locked bottom edge on every intermediate frame.
            assert!(r.height > prev_h, "height should grow monotonically on tick {ticks}");
            assert!(e > prev_exp, "expand progress should increase monotonically on tick {ticks}");
            assert!((r.bottom() - compact.bottom()).abs() < 1e-6);
            prev_h = r.height;
            prev_exp = e;
            assert!(ticks < 40, "transition must settle within bounded frames");
        }
        assert!(ticks >= 15, "expand should animate smoothly over ~280ms rather than snapping");
        assert!(!tr.is_active());
        assert_eq!(tr.current_rect(), expanded);
        assert_eq!(tr.current_expand(), 1.0);
        // Extra advance calls after settling remain a 0-fps no-op.
        assert!(!tr.advance(16.0));
        assert_eq!(tr.current_rect(), expanded);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn bubble_expand_and_collapse_preserve_anchor_sibling_gap_and_reverse_smoothly() {
        use super::super::geometry::{
            BUBBLE_OVERFLOW_PILL_GAP, BUBBLE_STACK_GAP, BubbleCardSize, BubbleStackHit,
            compute_bubble_stack_layout,
        };

        let work_area = Rect::new(0, 32, 1280, 720);
        let make_bubble = |id: &str, body: &str, full: Option<&str>| PetBubbleRenderState {
            id: id.into(),
            kind: "work_done".into(),
            bot_id: "xiaobo".into(),
            bot_name: "小波".into(),
            bot_color: "#6A2CF0".into(),
            badge_label: Some("事项完成".into()),
            body: body.into(),
            full_body: full.map(str::to_owned),
            count: 1,
            more_summary: None,
            work_id: None,
            attention_id: None,
            persistent: false,
        };
        let compact_m = BubbleMetrics {
            card_width: BUBBLE_CARD_WIDTH,
            card_height: 84,
            is_truncated: true,
            expanded: false,
            body_viewport_h: 33,
            body_content_h: 33,
            max_scroll_y: 0.0,
        };
        let expanded_m = BubbleMetrics {
            card_width: BUBBLE_CARD_WIDTH,
            card_height: 296,
            is_truncated: true,
            expanded: true,
            body_viewport_h: 245,
            body_content_h: 360,
            max_scroll_y: 115.0,
        };
        let sibling_m = BubbleMetrics {
            card_width: BUBBLE_CARD_WIDTH,
            card_height: 82,
            is_truncated: false,
            expanded: false,
            body_viewport_h: 31,
            body_content_h: 31,
            max_scroll_y: 0.0,
        };

        let b0 = make_bubble("b0", "摘要…", Some("很长的正文内容"));
        let b1 = make_bubble("b1", "上方堆叠卡片", None);
        let bubbles = vec![b0, b1];

        let compact_layout = compute_bubble_stack_layout(
            1222.0,
            602.0,
            &[
                BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: compact_m.card_height },
                BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: sibling_m.card_height },
            ],
            true,
            work_area,
        );
        let expanded_layout = compute_bubble_stack_layout(
            1222.0,
            602.0,
            &[
                BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: expanded_m.card_height },
                BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: sibling_m.card_height },
            ],
            true,
            work_area,
        );

        let mut anim = BubbleStackAnimState::default();
        anim.sync_targets(&bubbles, Some(&compact_layout), &[compact_m, sibling_m]);
        for _ in 0..30 {
            if !anim.advance(16.0) {
                break;
            }
        }
        assert!(!anim.needs_anim_timer());
        let anchor_bottom = anim.items.iter().find(|i| i.id == "b0").unwrap().rendered_rect_f().bottom();

        // Trigger expand on bottom anchor card b0.
        anim.sync_targets(&bubbles, Some(&expanded_layout), &[expanded_m, sibling_m]);
        assert!(anim.needs_anim_timer());
        assert_eq!(anim.items.iter().find(|i| i.id == "b0").unwrap().expand_progress(), 0.0);

        // Step midway through expand (~112ms) and verify invariants on every frame.
        for _ in 0..7 {
            assert!(anim.advance(16.0));
            let r0 = anim.items.iter().find(|i| i.id == "b0").unwrap().rendered_rect_f();
            let r1 = anim.items.iter().find(|i| i.id == "b1").unwrap().rendered_rect_f();
            let pill = anim.rendered_overflow_pill_rect(&expanded_layout).unwrap();
            assert!((r0.bottom() - anchor_bottom).abs() < 0.01, "speech arrow anchor must stay pinned");
            assert!(
                ((r0.y - r1.bottom()) - BUBBLE_STACK_GAP as f64).abs() < 0.01,
                "sibling gap must stay exact 8px during expand"
            );
            assert!(
                ((r1.y - pill.bottom()) - BUBBLE_OVERFLOW_PILL_GAP as f64).abs() < 0.01,
                "overflow pill gap must stay exact 6px during expand"
            );
        }

        // Idempotency: re-syncing identical targets mid-flight must not reset progress or jump geometry.
        let mid_rect = anim.items.iter().find(|i| i.id == "b0").unwrap().rendered_rect_f();
        let mid_expand = anim.items.iter().find(|i| i.id == "b0").unwrap().expand_progress();
        assert!(mid_expand > 0.25 && mid_expand < 0.95);
        assert!(mid_rect.height > compact_m.card_height as f64 && mid_rect.height < expanded_m.card_height as f64);
        anim.sync_targets(&bubbles, Some(&expanded_layout), &[expanded_m, sibling_m]);
        assert_eq!(anim.items.iter().find(|i| i.id == "b0").unwrap().rendered_rect_f(), mid_rect);
        assert_eq!(anim.items.iter().find(|i| i.id == "b0").unwrap().expand_progress(), mid_expand);

        // Mid-flight rendered hit test hits the live rendered close button & card body.
        let mid_close = anim.items.iter().find(|i| i.id == "b0").unwrap().rendered_close_rect();
        assert_eq!(
            anim.hit_test_rendered(
                &expanded_layout,
                &bubbles,
                Some("b0"),
                mid_close.x as f64 + 12.0,
                mid_close.y as f64 + 12.0,
            ),
            BubbleStackHit::Close(0)
        );

        // Interrupt midway -> collapse! Must start from exact live geometry with zero jump.
        anim.capture_scroll_for_collapse("b0", 72.0);
        anim.sync_targets(&bubbles, Some(&compact_layout), &[compact_m, sibling_m]);
        assert!(anim.needs_anim_timer());
        assert_eq!(anim.items.iter().find(|i| i.id == "b0").unwrap().rendered_rect_f(), mid_rect);
        assert_eq!(anim.items.iter().find(|i| i.id == "b0").unwrap().expand_progress(), mid_expand);

        // Collapse converges smoothly to compact state and stops the timer (0 fps idle).
        let mut prev_h = mid_rect.height;
        let mut collapse_ticks = 0;
        while anim.advance(16.0) {
            collapse_ticks += 1;
            let r0 = anim.items.iter().find(|i| i.id == "b0").unwrap().rendered_rect_f();
            let r1 = anim.items.iter().find(|i| i.id == "b1").unwrap().rendered_rect_f();
            assert!(r0.height <= prev_h + 1e-6);
            assert!((r0.bottom() - anchor_bottom).abs() < 0.01);
            assert!(((r0.y - r1.bottom()) - BUBBLE_STACK_GAP as f64).abs() < 0.01);
            prev_h = r0.height;
            assert!(collapse_ticks < 30);
        }
        assert!(!anim.needs_anim_timer());
        let final_b0 = anim.items.iter().find(|i| i.id == "b0").unwrap();
        assert_eq!(final_b0.rendered_rect(), compact_layout.cards[0].card_rect);
        assert_eq!(final_b0.expand_progress(), 0.0);
        assert_eq!(final_b0.collapse_scroll_y, 0.0);

        // Below-pet direction (pet near top edge): expanding anchors TOP edge and grows downward.
        let compact_below = compute_bubble_stack_layout(
            1222.0,
            80.0,
            &[
                BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: compact_m.card_height },
                BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: sibling_m.card_height },
            ],
            false,
            work_area,
        );
        let expanded_below = compute_bubble_stack_layout(
            1222.0,
            80.0,
            &[
                BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: expanded_m.card_height },
                BubbleCardSize { width: BUBBLE_CARD_WIDTH, height: sibling_m.card_height },
            ],
            false,
            work_area,
        );
        assert_eq!(compact_below.direction, BubbleDirection::Below);
        assert_eq!(expanded_below.direction, BubbleDirection::Below);
        anim.sync_targets(&bubbles, Some(&compact_below), &[compact_m, sibling_m]);
        assert!(!anim.needs_anim_timer(), "direction flip snaps cleanly without flying over pet");
        let top_anchor = anim.items.iter().find(|i| i.id == "b0").unwrap().rendered_rect_f().y;

        anim.sync_targets(&bubbles, Some(&expanded_below), &[expanded_m, sibling_m]);
        assert!(anim.needs_anim_timer());
        while anim.advance(16.0) {
            let r0 = anim.items.iter().find(|i| i.id == "b0").unwrap().rendered_rect_f();
            let r1 = anim.items.iter().find(|i| i.id == "b1").unwrap().rendered_rect_f();
            assert!((r0.y - top_anchor).abs() < 0.01, "Below mode anchors top edge");
            assert!(((r1.y - r0.bottom()) - BUBBLE_STACK_GAP as f64).abs() < 0.01);
        }
        assert!(!anim.needs_anim_timer());
        assert_eq!(
            anim.items.iter().find(|i| i.id == "b0").unwrap().rendered_rect(),
            expanded_below.cards[0].card_rect
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn bubble_stack_stays_anchored_to_pet_when_canvas_resizes_during_vertical_drag() {
        use super::super::geometry::{BubbleCardSize, compute_bubble_stack_layout};

        let work_area = Rect::new(0, 32, 1920, 1000);
        let bubble = PetBubbleRenderState {
            id: "msg-drag-1".into(),
            kind: "message".into(),
            bot_id: "xiaohong".into(),
            bot_name: "小红".into(),
            bot_color: "#ef4444".into(),
            badge_label: None,
            body: "测试拖拽期间通知气泡保持紧贴宠物".into(),
            full_body: None,
            count: 1,
            more_summary: None,
            work_id: None,
            attention_id: None,
            persistent: false,
        };
        let metrics = BubbleMetrics {
            card_width: BUBBLE_CARD_WIDTH,
            card_height: 82,
            is_truncated: false,
            expanded: false,
            body_viewport_h: 34,
            body_content_h: 34,
            max_scroll_y: 0.0,
        };
        let card_sizes = [BubbleCardSize {
            width: metrics.card_width,
            height: metrics.card_height,
        }];

        let upper_layout = compute_bubble_stack_layout(1682.0, 366.0, &card_sizes, false, work_area);
        let lower_layout = compute_bubble_stack_layout(1644.0, 632.0, &card_sizes, false, work_area);
        let mid_up_layout = compute_bubble_stack_layout(1644.0, 480.0, &card_sizes, false, work_area);
        assert!(lower_layout.win_h > upper_layout.win_h);
        assert!(mid_up_layout.win_h < lower_layout.win_h);

        let mut anim = BubbleStackAnimState::default();
        anim.sync_targets(&[bubble.clone()], Some(&upper_layout), &[metrics]);
        for _ in 0..30 {
            if !anim.advance(16.0) {
                break;
            }
        }
        assert!(!anim.needs_anim_timer());

        // Dragging pet downward grows the bubble canvas height; card must immediately stay pinned above pet.
        anim.sync_targets(&[bubble.clone()], Some(&lower_layout), &[metrics]);
        let after_down = anim.items[0].rendered_rect_f();
        assert!(
            (after_down.y - lower_layout.cards[0].card_rect.y as f64).abs() < 0.5,
            "bubble must not lag detached at old upper y={} (expected {})",
            after_down.y,
            lower_layout.cards[0].card_rect.y
        );
        assert!(
            !anim.needs_anim_timer(),
            "pure vertical drag canvas resize must not leave a pending reflow animation"
        );

        // Dragging pet upward shrinks the bubble canvas height; card must stay completely inside canvas bounds.
        anim.sync_targets(&[bubble], Some(&mid_up_layout), &[metrics]);
        let after_up = anim.items[0].rendered_rect_f();
        assert!(
            (after_up.y - mid_up_layout.cards[0].card_rect.y as f64).abs() < 0.5,
            "bubble must track upward canvas shrink without vertical clipping (got y={}, expected {})",
            after_up.y,
            mid_up_layout.cards[0].card_rect.y
        );
        assert!(
            after_up.bottom() <= mid_up_layout.win_h as f64,
            "bubble bottom {} must stay within shrunk canvas height {}",
            after_up.bottom(),
            mid_up_layout.win_h
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "renders native GTK4 stacked pet bubble screenshots into DEEPBOT_PET_SHOT_DIR"]
    fn capture_after_stacked_bubbles_gtk_screenshots() {
        use super::super::geometry::{
            BUBBLE_STACK_GAP, BubbleCardSize, PET_ANCHOR_X, PET_ANCHOR_Y, PET_WINDOW_HEIGHT,
            PET_WINDOW_WIDTH, bubble_expanded_max_card_height, bubble_vertical_budgets,
            compute_bubble_stack_layout,
        };
        let out_dir = std::env::var("DEEPBOT_PET_SHOT_DIR")
            .unwrap_or_else(|_| "/var/tmp/deepbot-verify-1000/evidence/pet-bubbles-verify".into());
        gtk4::init().expect("gtk4::init on isolated headless wayland display");

        let win = gtk4::Window::builder().default_width(520).default_height(560).build();
        let area = gtk4::DrawingArea::new();
        area.set_content_width(520);
        area.set_content_height(560);
        win.set_child(Some(&area));
        win.set_visible(true);
        let ctx = gtk4::glib::MainContext::default();
        for _ in 0..10 {
            ctx.iteration(false);
        }

        let work_area = Rect::new(0, 32, 1280, 720);
        let save_scene = |filename: &str,
                          pet_win_x: i32,
                          pet_win_y: i32,
                          view_x: i32,
                          view_y: i32,
                          view_w: i32,
                          view_h: i32,
                          bubbles: &[PetBubbleRenderState],
                          hovered_id: Option<&str>,
                          overflow_count: u32,
                          overflow_summary: Option<&str>,
                          draw_top_bar: bool| {
            let pet_cx = pet_win_x as f64 + PET_ANCHOR_X;
            let pet_cy = pet_win_y as f64 + PET_ANCHOR_Y;
            let (avail_above, avail_below) = bubble_vertical_budgets(pet_cy, work_area);
            let max_stack_usable = avail_above.max(avail_below).min(508).max(120);
            let full_cap = bubble_expanded_max_card_height(work_area);

            let mut metrics: Vec<BubbleMetrics> = bubbles
                .iter()
                .map(|b| measure_bubble_metrics_bounded(&area, b, false, work_area, full_cap))
                .collect();
            if let Some(hid) = hovered_id
                && let Some(hidx) = bubbles.iter().position(|b| b.id == hid)
            {
                let other_h: i32 = metrics
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| *i != hidx)
                    .map(|(_, m)| m.card_height + BUBBLE_STACK_GAP)
                    .sum();
                let exp_cap = (max_stack_usable - other_h).clamp(160, full_cap);
                let compact_m = metrics[hidx];
                metrics[hidx] = measure_bubble_metrics_bounded(&area, &bubbles[hidx], true, work_area, exp_cap);
                if metrics[hidx].expanded {
                    assert_eq!(metrics[hidx].card_width, compact_m.card_width);
                    assert!(metrics[hidx].card_height > compact_m.card_height);
                }
            }
            let sizes: Vec<BubbleCardSize> = metrics
                .iter()
                .map(|m| BubbleCardSize {
                    width: m.card_width,
                    height: m.card_height,
                })
                .collect();
            let layout = compute_bubble_stack_layout(pet_cx, pet_cy, &sizes, overflow_count > 0, work_area);

            let mut anim = BubbleStackAnimState::default();
            anim.sync_targets(bubbles, Some(&layout), &metrics);
            for _ in 0..40 {
                if !anim.advance(16.0) {
                    break;
                }
            }

            let scale = 2.0;
            let mut surface = cairo::ImageSurface::create(
                cairo::Format::ARgb32,
                (view_w as f64 * scale) as i32,
                (view_h as f64 * scale) as i32,
            )
            .expect("image surface");
            let cr = cairo::Context::new(&surface).expect("cairo context");
            cr.scale(scale, scale);

            let bg = cairo::LinearGradient::new(0.0, 0.0, view_w as f64, view_h as f64);
            bg.add_color_stop_rgb(0.0, 0.90, 0.92, 0.96);
            bg.add_color_stop_rgb(1.0, 0.83, 0.87, 0.94);
            let _ = cr.set_source(&bg);
            cr.rectangle(0.0, 0.0, view_w as f64, view_h as f64);
            let _ = cr.fill();

            if draw_top_bar && work_area.y > view_y {
                let bar_h = (work_area.y - view_y) as f64;
                cr.set_source_rgba(0.11, 0.12, 0.16, 0.92);
                cr.rectangle(0.0, 0.0, view_w as f64, bar_h);
                let _ = cr.fill();
                let bar_lbl = make_pango_layout(&area, "桌面顶部状态栏（work_area.y = 32）", "Sans", 10.5);
                let (_, th) = bar_lbl.pixel_size();
                cr.set_source_rgba(0.92, 0.93, 0.96, 0.95);
                cr.move_to(12.0, (bar_h - th as f64) * 0.5 - 0.5);
                pangocairo::functions::show_layout(&cr, &bar_lbl);
            }

            let pet_surf = cairo::ImageSurface::create(
                cairo::Format::ARgb32,
                PET_WINDOW_WIDTH * 2,
                PET_WINDOW_HEIGHT * 2,
            )
            .unwrap();
            let pet_cr = cairo::Context::new(&pet_surf).unwrap();
            pet_cr.scale(2.0, 2.0);
            let mut pet_anim = PetAnimState::default();
            pet_anim.set_state(&PetRenderState {
                badge_count: (bubbles.len() as u32) + overflow_count,
                ..Default::default()
            });
            draw_pet(&area, &pet_cr, PET_WINDOW_WIDTH, PET_WINDOW_HEIGHT, &pet_anim);
            cr.save().ok();
            cr.translate((pet_win_x - view_x) as f64, (pet_win_y - view_y) as f64);
            cr.scale(0.5, 0.5);
            let _ = cr.set_source_surface(&pet_surf, 0.0, 0.0);
            let _ = cr.paint();
            cr.restore().ok();

            let bub_surf = cairo::ImageSurface::create(
                cairo::Format::ARgb32,
                layout.win_w * 2,
                layout.win_h * 2,
            )
            .unwrap();
            let bub_cr = cairo::Context::new(&bub_surf).unwrap();
            bub_cr.scale(2.0, 2.0);
            draw_bubble_stack(
                &area,
                &bub_cr,
                layout.win_w,
                layout.win_h,
                &anim,
                Some(&layout),
                hovered_id,
                None,
                0.0,
                overflow_count,
                overflow_summary,
            );
            cr.save().ok();
            cr.translate((layout.win_x - view_x) as f64, (layout.win_y - view_y) as f64);
            cr.scale(0.5, 0.5);
            let _ = cr.set_source_surface(&bub_surf, 0.0, 0.0);
            let _ = cr.paint();
            cr.restore().ok();

            drop(cr);
            surface.flush();
            let stride = surface.stride() as usize;
            let w_px = surface.width();
            let h_px = surface.height();
            let data = surface.data().expect("surface data");
            let bytes = gtk4::glib::Bytes::from(&*data);
            let tex = gtk4::gdk::MemoryTexture::new(
                w_px,
                h_px,
                gtk4::gdk::MemoryFormat::B8g8r8a8Premultiplied,
                &bytes,
                stride,
            );
            tex.save_to_png(format!("{out_dir}/{filename}")).expect("save png");
        };

        let sample_stack = vec![
            PetBubbleRenderState {
                id: "msg:4".into(),
                kind: "message".into(),
                bot_id: "xiaobo".into(),
                bot_name: "小波".into(),
                bot_color: "#E85D75".into(),
                badge_label: None,
                body: "前端构建已通过，准备联调桌面宠物多气泡堆叠效果。".into(),
                full_body: None,
                count: 1,
                more_summary: None,
                work_id: None,
                attention_id: None,
                persistent: false,
            },
            PetBubbleRenderState {
                id: "work:3".into(),
                kind: "work_done".into(),
                bot_id: "arch".into(),
                bot_name: "架构师".into(),
                bot_color: "#5C7CFA".into(),
                badge_label: Some("事项完成".into()),
                body: "「接口评审」已完成，生成 3 份评审记录并补充完整边界测试用例，悬停可展开阅读全部细节…".into(),
                full_body: Some(
                    "「接口评审」已完成，生成 3 份评审记录：\n1. 多条气泡自宠物上方依次向上堆叠，各自独立计时淡出；\n2. 悬停单条气泡时仅展开当前卡片全文，不挤压也不触发窗口重排闪烁；\n3. 宠物靠近屏幕顶部空间不足时自动翻转至下方展示，避免裁切和遮挡宠物。"
                        .into(),
                ),
                count: 1,
                more_summary: None,
                work_id: Some("w3".into()),
                attention_id: None,
                persistent: false,
            },
            PetBubbleRenderState {
                id: "msg:2".into(),
                kind: "message".into(),
                bot_id: "xiaocai".into(),
                bot_name: "小菜".into(),
                bot_color: "#10B981".into(),
                badge_label: None,
                body: "周报的数据表已经汇总好，核心指标全部核对无误。".into(),
                full_body: None,
                count: 1,
                more_summary: None,
                work_id: None,
                attention_id: None,
                persistent: false,
            },
            PetBubbleRenderState {
                id: "ask:1".into(),
                kind: "ask".into(),
                bot_id: "ops".into(),
                bot_name: "运维助手".into(),
                bot_color: "#F59E0B".into(),
                badge_label: Some("需要确认".into()),
                body: "测试环境镜像已就绪，是否立即切换流量？".into(),
                full_body: None,
                count: 1,
                more_summary: None,
                work_id: None,
                attention_id: Some("att-ops".into()),
                persistent: false,
            },
        ];

        // 1. After: 4 stacked bubbles upward above bottom-right pet + folded overflow pill.
        save_scene(
            "after-pet-stacked-bubbles.png",
            work_area.right() - PET_WINDOW_WIDTH,
            540,
            work_area.right() - 440,
            120,
            440,
            580,
            &sample_stack,
            None,
            1,
            Some("还有 1 条更早通知 · 来自 测试员"),
            false,
        );

        // 2. After: hovering the truncated 2nd card expands its full text cleanly inside the stack.
        save_scene(
            "after-pet-stacked-hover-expand.png",
            work_area.right() - PET_WINDOW_WIDTH,
            540,
            work_area.right() - 440,
            120,
            440,
            580,
            &sample_stack[..3],
            Some("work:3"),
            0,
            None,
            false,
        );

        // 3. After: pet near top edge of monitor -> stack adaptively flips below pet with zero clipping.
        save_scene(
            "after-pet-top-adaptive-avoidance.png",
            work_area.right() - PET_WINDOW_WIDTH,
            42,
            work_area.right() - 440,
            0,
            440,
            480,
            &sample_stack[..3],
            None,
            0,
            None,
            true,
        );

        win.close();
    }

    #[test]
    #[ignore = "renders native GTK4 pet task-reminder & work-list screenshots into DEEPBOT_PET_SHOT_DIR"]
    fn capture_after_pet_work_list_gtk_screenshots() {
        use super::super::geometry::{
            BubbleCardSize, MenuPanel, PET_ANCHOR_X, PET_ANCHOR_Y, PET_WINDOW_HEIGHT,
            PET_WINDOW_WIDTH, RadialSide, RadialMenuState, compute_bubble_stack_layout,
            compute_radial_menu_layout,
        };
        use super::super::{PetBotOption, PetWorkItem};
        use super::{PetWorkStatus, PetWorkStatusKind};

        let out_dir = std::env::var("DEEPBOT_PET_SHOT_DIR")
            .unwrap_or_else(|_| "/var/tmp/deepbot-verify-1000/evidence/pet-after-1215".into());
        gtk4::init().expect("gtk4::init on isolated headless wayland display");

        let win = gtk4::Window::builder().default_width(560).default_height(380).build();
        let area = gtk4::DrawingArea::new();
        area.set_content_width(560);
        area.set_content_height(380);
        win.set_child(Some(&area));
        win.set_visible(true);
        let ctx = gtk4::glib::MainContext::default();
        for _ in 0..10 {
            ctx.iteration(false);
        }

        let work_area = Rect::new(0, 32, 1280, 720);
        let pet_win_x = work_area.right() - PET_WINDOW_WIDTH;
        let pet_win_y = 500;
        let pet_cx = pet_win_x as f64 + PET_ANCHOR_X;
        let pet_cy = pet_win_y as f64 + PET_ANCHOR_Y;

        let save_png = |filename: &str, surf: &mut cairo::ImageSurface| {
            surf.flush();
            let stride = surf.stride() as usize;
            let w_px = surf.width();
            let h_px = surf.height();
            let data = surf.data().expect("surface data");
            let bytes = gtk4::glib::Bytes::from(&*data);
            let tex = gtk4::gdk::MemoryTexture::new(
                w_px,
                h_px,
                gtk4::gdk::MemoryFormat::B8g8r8a8Premultiplied,
                &bytes,
                stride,
            );
            std::fs::create_dir_all(&out_dir).expect("create shot dir");
            let path = std::path::Path::new(&out_dir).join(filename);
            tex.save_to_png(&path).expect("save png");
        };

        let make_canvas = |view_w: i32, view_h: i32| -> (cairo::ImageSurface, cairo::Context) {
            let surf = cairo::ImageSurface::create(cairo::Format::ARgb32, view_w * 2, view_h * 2).unwrap();
            let cr = cairo::Context::new(&surf).unwrap();
            cr.scale(2.0, 2.0);
            let bg = cairo::LinearGradient::new(0.0, 0.0, 0.0, view_h as f64);
            bg.add_color_stop_rgb(0.0, 0.94, 0.95, 0.97);
            bg.add_color_stop_rgb(1.0, 0.89, 0.91, 0.95);
            let _ = cr.set_source(&bg);
            cr.rectangle(0.0, 0.0, view_w as f64, view_h as f64);
            let _ = cr.fill();
            (surf, cr)
        };

        let paint_pet = |cr: &cairo::Context, view_x: i32, view_y: i32| {
            let pet_surf = cairo::ImageSurface::create(
                cairo::Format::ARgb32,
                PET_WINDOW_WIDTH * 2,
                PET_WINDOW_HEIGHT * 2,
            )
            .unwrap();
            let pet_cr = cairo::Context::new(&pet_surf).unwrap();
            pet_cr.scale(2.0, 2.0);
            let mut pet_anim = PetAnimState::default();
            pet_anim.set_state(&PetRenderState {
                badge_count: 3,
                approval_badge_count: 1,
                target_bot_id: Some("xiaobo".into()),
                target_bot_name: Some("小波".into()),
                target_bot_color: Some("#6A2CF0".into()),
                ..Default::default()
            });
            draw_pet(&area, &pet_cr, PET_WINDOW_WIDTH, PET_WINDOW_HEIGHT, &pet_anim);
            cr.save().ok();
            cr.translate((pet_win_x - view_x) as f64, (pet_win_y - view_y) as f64);
            cr.scale(0.5, 0.5);
            let _ = cr.set_source_surface(&pet_surf, 0.0, 0.0);
            let _ = cr.paint();
            cr.restore().ok();
        };

        // 1. Clean pet + hover-triggered running task bubble
        {
            let view_x = work_area.right() - 400;
            let view_y = 400;
            let view_w = 400;
            let view_h = 240;
            let (mut surf, cr) = make_canvas(view_w, view_h);
            paint_pet(&cr, view_x, view_y);

            let reminder = PetBubbleRenderState {
                id: "task_reminder:running:1".into(),
                kind: "task_reminder_running".into(),
                bot_id: "__task_reminder__".into(),
                bot_name: "进行中".into(),
                bot_color: "#6A2CF0".into(),
                badge_label: Some("进行中".into()),
                body: "正在进行 2 个任务".into(),
                full_body: None,
                count: 1,
                more_summary: None,
                work_id: None,
                attention_id: None,
                persistent: false,
            };
            let m = measure_bubble_metrics_bounded(&area, &reminder, false, work_area, 260);
            let layout = compute_bubble_stack_layout(
                pet_cx,
                pet_cy,
                &[BubbleCardSize { width: m.card_width, height: m.card_height }],
                false,
                work_area,
            );
            let mut anim = BubbleStackAnimState::default();
            anim.sync_targets(&[reminder], Some(&layout), &[m]);
            for _ in 0..15 {
                anim.advance(20.0);
            }

            let bub_surf = cairo::ImageSurface::create(cairo::Format::ARgb32, layout.win_w * 2, layout.win_h * 2).unwrap();
            let bub_cr = cairo::Context::new(&bub_surf).unwrap();
            bub_cr.scale(2.0, 2.0);
            draw_bubble_stack(&area, &bub_cr, layout.win_w, layout.win_h, &anim, Some(&layout), None, None, 0.0, 0, None);
            cr.save().ok();
            cr.translate((layout.win_x - view_x) as f64, (layout.win_y - view_y) as f64);
            cr.scale(0.5, 0.5);
            let _ = cr.set_source_surface(&bub_surf, 0.0, 0.0);
            let _ = cr.paint();
            cr.restore().ok();

            drop(cr);
            save_png("after-pet-reminder-scene.png", &mut surf);
        }

        let bots = vec![
            PetBotOption { id: "xiaocai".into(), name: "小菜".into(), color: "#10B981".into(), avatar: None, unread: true, disabled_reason: None },
            PetBotOption { id: "xiaobo".into(), name: "小波".into(), color: "#6A2CF0".into(), avatar: None, unread: false, disabled_reason: None },
            PetBotOption { id: "xiaoan".into(), name: "小安".into(), color: "#F59E0B".into(), avatar: None, unread: false, disabled_reason: None },
        ];
        let unseen_two = vec![
            PetWorkItem {
                id: "w1".into(),
                work_id: Some("w1".into()),
                bot_id: "xiaocai".into(),
                bot_name: "小菜".into(),
                bot_color: "#10B981".into(),
                title: "代码审查报告".into(),
                subtitle: None,
            },
            PetWorkItem {
                id: "w2".into(),
                work_id: Some("w2".into()),
                bot_id: "xiaobo".into(),
                bot_name: "小波".into(),
                bot_color: "#6A2CF0".into(),
                title: "接口压测汇总".into(),
                subtitle: None,
            },
        ];
        let running_one = vec![PetWorkItem {
            id: "w3".into(),
            work_id: Some("w3".into()),
            bot_id: "xiaoan".into(),
            bot_name: "小安".into(),
            bot_color: "#F59E0B".into(),
            title: "后台构建任务".into(),
            subtitle: Some("执行中".into()),
        }];

        let render_work_scene = |filename: &str,
                                 kind: PetWorkStatusKind,
                                 running_items: &[PetWorkItem],
                                 unseen_items: &[PetWorkItem],
                                 hovered_clear: bool| {
            let view_x = work_area.right() - 520;
            let view_y = 410;
            let view_w = 520;
            let view_h = 310;
            let (mut surf, cr) = make_canvas(view_w, view_h);
            paint_pet(&cr, view_x, view_y);

            let mut menu_state = RadialMenuState::default();
            menu_state.open_with_work_list(RadialSide::Left, kind);
            menu_state.hovered_clear_all = hovered_clear;
            let active_items = match kind {
                PetWorkStatusKind::Running => running_items,
                PetWorkStatusKind::Unseen => unseen_items,
            };
            let layout = compute_radial_menu_layout(
                pet_cx,
                pet_cy,
                work_area,
                RadialSide::Left,
                MenuPanel::WorkList(kind),
                bots.len(),
                0,
                active_items.len(),
                0,
            );
            let work_status = PetWorkStatus {
                available: true,
                running_count: running_items.len() as u32,
                unseen_count: unseen_items.len() as u32,
            };

            let menu_surf = cairo::ImageSurface::create(cairo::Format::ARgb32, layout.win_w * 2, layout.win_h * 2).unwrap();
            let menu_cr = cairo::Context::new(&menu_surf).unwrap();
            menu_cr.scale(2.0, 2.0);
            draw_radial_menu(
                &area,
                &menu_cr,
                layout.win_w,
                layout.win_h,
                &layout,
                &menu_state,
                Some("xiaobo"),
                Some("小波"),
                Some("#6A2CF0"),
                &bots,
                work_status,
                running_items,
                unseen_items,
                None,
            );
            cr.save().ok();
            cr.translate((layout.win_x - view_x) as f64, (layout.win_y - view_y) as f64);
            cr.scale(0.5, 0.5);
            let _ = cr.set_source_surface(&menu_surf, 0.0, 0.0);
            let _ = cr.paint();
            cr.restore().ok();

            drop(cr);
            save_png(filename, &mut surf);
        };

        // 2. Expanded "已完成未看" task list right beside pet (2 items, per-row ×, 一键清空)
        render_work_scene("after-pet-work-list-unseen.png", PetWorkStatusKind::Unseen, &running_one, &unseen_two, true);

        // 3. Expanded "已完成未看" task list after clicking 一键清空 (0 items, empty state)
        render_work_scene("after-pet-work-list-cleared.png", PetWorkStatusKind::Unseen, &running_one, &[], false);

        // 4. Expanded "正在进行中" task list right beside pet
        render_work_scene("after-pet-work-list-running.png", PetWorkStatusKind::Running, &running_one, &unseen_two, false);

        win.close();
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "renders native GTK4 pet bot-switch & voice-hold screenshots into DEEPBOT_PET_SHOT_DIR"]
    fn capture_pet_avatar_and_voice_gtk_screenshots() {
        use super::super::geometry::{
            MenuPanel, PET_ANCHOR_X, PET_ANCHOR_Y, PET_WINDOW_HEIGHT, PET_WINDOW_WIDTH,
            RadialMenuState, RadialSide, compute_radial_menu_layout,
        };
        use super::super::{PetAvatar, PetBotOption, PetBubbleRenderState, PetVoiceRenderState};
        use super::PetWorkStatus;

        let out_dir = std::env::var("DEEPBOT_PET_SHOT_DIR")
            .unwrap_or_else(|_| "/var/tmp/deepbot-verify-1000/evidence/pet-fix-verify".into());
        let prefix = std::env::var("DEEPBOT_PET_SHOT_PREFIX").unwrap_or_else(|_| "after".into());
        let before_mode = prefix == "before";

        gtk4::init().expect("gtk4::init on isolated headless wayland display");

        let win = gtk4::Window::builder().default_width(560).default_height(320).build();
        let area = gtk4::DrawingArea::new();
        area.set_content_width(560);
        area.set_content_height(320);
        win.set_child(Some(&area));
        win.set_visible(true);
        let ctx = gtk4::glib::MainContext::default();
        for _ in 0..10 {
            ctx.iteration(false);
        }

        let work_area = Rect::new(0, 32, 1280, 720);
        let pet_win_x = work_area.right() - PET_WINDOW_WIDTH;
        let pet_win_y = 480;
        let pet_cx = pet_win_x as f64 + PET_ANCHOR_X;
        let pet_cy = pet_win_y as f64 + PET_ANCHOR_Y;

        let save_png = |filename: &str, surf: &mut cairo::ImageSurface| {
            surf.flush();
            let stride = surf.stride() as usize;
            let w_px = surf.width();
            let h_px = surf.height();
            let data = surf.data().expect("surface data");
            let bytes = gtk4::glib::Bytes::from(&*data);
            let tex = gtk4::gdk::MemoryTexture::new(
                w_px,
                h_px,
                gtk4::gdk::MemoryFormat::B8g8r8a8Premultiplied,
                &bytes,
                stride,
            );
            std::fs::create_dir_all(&out_dir).expect("create shot dir");
            let path = std::path::Path::new(&out_dir).join(filename);
            tex.save_to_png(&path).expect("save png");
        };

        let make_canvas = |view_w: i32, view_h: i32| -> (cairo::ImageSurface, cairo::Context) {
            let surf = cairo::ImageSurface::create(cairo::Format::ARgb32, view_w * 2, view_h * 2).unwrap();
            let cr = cairo::Context::new(&surf).unwrap();
            cr.scale(2.0, 2.0);
            let bg = cairo::LinearGradient::new(0.0, 0.0, 0.0, view_h as f64);
            bg.add_color_stop_rgb(0.0, 0.94, 0.95, 0.98);
            bg.add_color_stop_rgb(1.0, 0.88, 0.90, 0.96);
            let _ = cr.set_source(&bg);
            cr.rectangle(0.0, 0.0, view_w as f64, view_h as f64);
            let _ = cr.fill();
            (surf, cr)
        };

        let drop_avatar = PetAvatar {
            shape: "droplet".into(),
            expression: "natural".into(),
            material: "flat".into(),
            view: "auto".into(),
        };
        let bots = vec![
            PetBotOption {
                id: "hailan".into(),
                name: "海蓝（旧副本）".into(),
                color: "#9A9A9A".into(),
                avatar: None,
                unread: false,
                disabled_reason: Some("所属电脑当前离线".into()),
            },
            PetBotOption {
                id: "hailan".into(),
                name: "海蓝".into(),
                color: "#2183F2".into(),
                avatar: Some(drop_avatar),
                unread: false,
                disabled_reason: None,
            },
            PetBotOption {
                id: "xiaocai".into(),
                name: "小菜".into(),
                color: "#1DB863".into(),
                avatar: None,
                unread: true,
                disabled_reason: None,
            },
        ];

        // Scene 1: Switching target Bot to "海蓝" (#2183F2 drop shark) while a read-only duplicate precedes it.
        {
            let view_x = work_area.right() - 440;
            let view_y = 400;
            let view_w = 440;
            let view_h = 260;
            let (mut surf, cr) = make_canvas(view_w, view_h);

            let state = PetRenderState {
                mood: "idle".into(),
                target_bot_id: Some("hailan".into()),
                target_bot_name: Some("海蓝".into()),
                target_bot_color: Some("#2183F2".into()),
                bot_options: bots.clone(),
                ..Default::default()
            };
            let mut pet_anim = PetAnimState::default();
            pet_anim.set_state(&state);

            let pet_surf = cairo::ImageSurface::create(
                cairo::Format::ARgb32,
                PET_WINDOW_WIDTH * 2,
                PET_WINDOW_HEIGHT * 2,
            )
            .unwrap();
            let pet_cr = cairo::Context::new(&pet_surf).unwrap();
            pet_cr.scale(2.0, 2.0);
            draw_pet(&area, &pet_cr, PET_WINDOW_WIDTH, PET_WINDOW_HEIGHT, &pet_anim);
            cr.save().ok();
            cr.translate((pet_win_x - view_x) as f64, (pet_win_y - view_y) as f64);
            cr.scale(0.5, 0.5);
            let _ = cr.set_source_surface(&pet_surf, 0.0, 0.0);
            let _ = cr.paint();
            cr.restore().ok();

            let mut menu_state = RadialMenuState::default();
            menu_state.side = RadialSide::Left;
            menu_state.phase = super::super::geometry::RadialMenuPhase::Open;
            menu_state.progress = 1.0;
            menu_state.panel = MenuPanel::BotPicker;
            let layout = compute_radial_menu_layout(
                pet_cx,
                pet_cy,
                work_area,
                RadialSide::Left,
                MenuPanel::BotPicker,
                bots.len(),
                0,
                0,
                0,
            );
            let menu_surf = cairo::ImageSurface::create(cairo::Format::ARgb32, layout.win_w * 2, layout.win_h * 2).unwrap();
            let menu_cr = cairo::Context::new(&menu_surf).unwrap();
            menu_cr.scale(2.0, 2.0);
            draw_radial_menu(
                &area,
                &menu_cr,
                layout.win_w,
                layout.win_h,
                &layout,
                &menu_state,
                Some("hailan"),
                Some("海蓝"),
                Some("#2183F2"),
                &bots,
                PetWorkStatus { available: true, running_count: 1, unseen_count: 0 },
                &[],
                &[],
                None,
            );
            cr.save().ok();
            cr.translate((layout.win_x - view_x) as f64, (layout.win_y - view_y) as f64);
            cr.scale(0.5, 0.5);
            let _ = cr.set_source_surface(&menu_surf, 0.0, 0.0);
            let _ = cr.paint();
            cr.restore().ok();

            drop(cr);
            save_png(&format!("{prefix}-pet-bot-switch.png"), &mut surf);
        }

        // Scene 2: Holding radial-menu voice slot with a lingering previous voice:sent toast.
        {
            let view_x = work_area.right() - 420;
            let view_y = 400;
            let view_w = 420;
            let view_h = 260;
            let (mut surf, cr) = make_canvas(view_w, view_h);

            let stale_toast = PetBubbleRenderState {
                id: "voice:sent:1".into(),
                kind: "voice_toast".into(),
                bot_id: "hailan".into(),
                bot_name: "海蓝".into(),
                bot_color: "#2183F2".into(),
                badge_label: Some("语音已发送".into()),
                body: "已发给 海蓝：上一条语音".into(),
                full_body: None,
                count: 1,
                more_summary: None,
                work_id: None,
                attention_id: None,
                persistent: false,
            };
            let state = PetRenderState {
                mood: "idle".into(),
                target_bot_id: Some("hailan".into()),
                target_bot_name: Some("海蓝".into()),
                target_bot_color: Some("#2183F2".into()),
                bot_options: bots.clone(),
                bubbles: vec![stale_toast],
                voice: None,
                ..Default::default()
            };
            let mut pet_anim = PetAnimState::default();
            pet_anim.set_state(&state);

            // Simulate radial-menu voice hold start + intermediate update while stale toast is present.
            let menu_voice_overlay = if before_mode {
                // Before fix: radial-menu hold never called set_direct_voice_pending and stale toast cleared it.
                None
            } else {
                pet_anim.set_direct_voice_pending(true, false);
                pet_anim.set_voice(0.68, 0, false);
                for _ in 0..14 {
                    pet_anim.advance(33.0);
                }
                Some(PetVoiceRenderState {
                    phase: "recording".into(),
                    elapsed_ms: 1400,
                    level: 0.68,
                    cancelling: false,
                })
            };

            let pet_surf = cairo::ImageSurface::create(
                cairo::Format::ARgb32,
                PET_WINDOW_WIDTH * 2,
                PET_WINDOW_HEIGHT * 2,
            )
            .unwrap();
            let pet_cr = cairo::Context::new(&pet_surf).unwrap();
            pet_cr.scale(2.0, 2.0);
            draw_pet(&area, &pet_cr, PET_WINDOW_WIDTH, PET_WINDOW_HEIGHT, &pet_anim);
            cr.save().ok();
            cr.translate((pet_win_x - view_x) as f64, (pet_win_y - view_y) as f64);
            cr.scale(0.5, 0.5);
            let _ = cr.set_source_surface(&pet_surf, 0.0, 0.0);
            let _ = cr.paint();
            cr.restore().ok();

            let mut menu_state = RadialMenuState::default();
            menu_state.side = RadialSide::Left;
            menu_state.phase = super::super::geometry::RadialMenuPhase::Open;
            menu_state.progress = 1.0;
            menu_state.panel = MenuPanel::None;
            let layout = compute_radial_menu_layout(
                pet_cx,
                pet_cy,
                work_area,
                RadialSide::Left,
                MenuPanel::None,
                bots.len(),
                0,
                0,
                0,
            );
            let menu_surf = cairo::ImageSurface::create(cairo::Format::ARgb32, layout.win_w * 2, layout.win_h * 2).unwrap();
            let menu_cr = cairo::Context::new(&menu_surf).unwrap();
            menu_cr.scale(2.0, 2.0);
            draw_radial_menu(
                &area,
                &menu_cr,
                layout.win_w,
                layout.win_h,
                &layout,
                &menu_state,
                Some("hailan"),
                Some("海蓝"),
                Some("#2183F2"),
                &bots,
                PetWorkStatus { available: true, running_count: 1, unseen_count: 0 },
                &[],
                &[],
                menu_voice_overlay.as_ref(),
            );
            cr.save().ok();
            cr.translate((layout.win_x - view_x) as f64, (layout.win_y - view_y) as f64);
            cr.scale(0.5, 0.5);
            let _ = cr.set_source_surface(&menu_surf, 0.0, 0.0);
            let _ = cr.paint();
            cr.restore().ok();

            drop(cr);
            save_png(&format!("{prefix}-pet-voice-hold.png"), &mut surf);
        }

        win.close();
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "renders native GTK4 Bloub pet moods & materials showcase into DEEPBOT_PET_SHOT_DIR"]
    fn capture_bloub_pet_showcase_gtk_screenshots() {
        use super::super::geometry::{PET_WINDOW_HEIGHT, PET_WINDOW_WIDTH};
        use super::super::PetAvatar;

        let out_dir = std::env::var("DEEPBOT_PET_SHOT_DIR")
            .unwrap_or_else(|_| "/var/tmp/deepbot-verify-1000/evidence/bloub-pet-showcase".into());
        gtk4::init().expect("gtk4::init on isolated headless wayland display");

        let win = gtk4::Window::builder().default_width(820).default_height(420).build();
        let area = gtk4::DrawingArea::new();
        area.set_content_width(820);
        area.set_content_height(420);
        win.set_child(Some(&area));
        win.set_visible(true);
        let ctx = gtk4::glib::MainContext::default();
        for _ in 0..10 {
            ctx.iteration(false);
        }

        let save_png = |filename: &str, surf: &mut cairo::ImageSurface| {
            surf.flush();
            let stride = surf.stride() as usize;
            let w_px = surf.width();
            let h_px = surf.height();
            let data = surf.data().expect("surface data");
            let bytes = gtk4::glib::Bytes::from(&*data);
            let tex = gtk4::gdk::MemoryTexture::new(
                w_px,
                h_px,
                gtk4::gdk::MemoryFormat::B8g8r8a8Premultiplied,
                &bytes,
                stride,
            );
            std::fs::create_dir_all(&out_dir).expect("create shot dir");
            tex.save_to_png(std::path::Path::new(&out_dir).join(filename))
                .expect("save png");
        };

        let draw_cell = |cr: &cairo::Context,
                         x: f64,
                         y: f64,
                         w: f64,
                         h: f64,
                         title: &str,
                         subtitle: &str,
                         anim: &PetAnimState| {
            draw_rounded_rect_path(cr, x, y, w, h, 14.0);
            cr.set_source_rgb(0.975, 0.978, 0.992);
            let _ = cr.fill_preserve();
            cr.set_source_rgba(0.14, 0.16, 0.28, 0.10);
            cr.set_line_width(1.0);
            let _ = cr.stroke();

            let pet_surf = cairo::ImageSurface::create(
                cairo::Format::ARgb32,
                PET_WINDOW_WIDTH * 2,
                PET_WINDOW_HEIGHT * 2,
            )
            .unwrap();
            let pet_cr = cairo::Context::new(&pet_surf).unwrap();
            pet_cr.scale(2.0, 2.0);
            draw_pet(&area, &pet_cr, PET_WINDOW_WIDTH, PET_WINDOW_HEIGHT, anim);
            drop(pet_cr);

            cr.save().ok();
            cr.translate(x + (w - PET_WINDOW_WIDTH as f64) * 0.5, y + 8.0);
            cr.scale(0.5, 0.5);
            let _ = cr.set_source_surface(&pet_surf, 0.0, 0.0);
            let _ = cr.paint();
            cr.restore().ok();

            let t_lay = make_pango_layout(&area, title, "Sans Bold", 11.0);
            let (tw, _) = t_lay.pixel_size();
            cr.set_source_rgb(0.14, 0.15, 0.22);
            cr.move_to(x + (w - tw as f64) * 0.5, y + h - 34.0);
            pangocairo::functions::show_layout(cr, &t_lay);

            let s_lay = make_pango_layout(&area, subtitle, "Sans", 9.0);
            let (sw, _) = s_lay.pixel_size();
            cr.set_source_rgb(0.45, 0.47, 0.56);
            cr.move_to(x + (w - sw as f64) * 0.5, y + h - 18.0);
            pangocairo::functions::show_layout(cr, &s_lay);
        };

        // Sheet 1: 3 Materials (flat / sticker / matrix) across diverse Bloub shapes & colors.
        {
            let cols = 3;
            let rows = 2;
            let cell_w = 160.0;
            let cell_h = 160.0;
            let gap = 14.0;
            let pad = 18.0;
            let vw = (pad * 2.0 + cols as f64 * cell_w + (cols - 1) as f64 * gap) as i32;
            let vh = (pad * 2.0 + rows as f64 * cell_h + (rows - 1) as f64 * gap) as i32;
            let mut surf = cairo::ImageSurface::create(cairo::Format::ARgb32, vw * 2, vh * 2).unwrap();
            let cr = cairo::Context::new(&surf).unwrap();
            cr.scale(2.0, 2.0);
            cr.set_source_rgb(1.0, 1.0, 1.0);
            cr.rectangle(0.0, 0.0, vw as f64, vh as f64);
            let _ = cr.fill();

            let specs = [
                ("Flat · 云朵", "cloud / natural / #1e86fc", "cloud", "natural", "flat", "#1e86fc"),
                ("Sticker · 章鱼", "octopus / smile / #905afa", "octopus", "smile", "sticker", "#905afa"),
                ("Matrix · 幽灵", "ghost / curious / #15b8a3", "ghost", "curious", "matrix", "#15b8a3"),
                ("Flat · 花朵", "flower / surprise / #fb2c3f", "flower", "surprise", "flat", "#fb2c3f"),
                ("Sticker · 星芒", "spark / firm / #fe6a10", "spark", "firm", "sticker", "#fe6a10"),
                ("Matrix · 水滴", "droplet / focus / #f93498", "droplet", "focus", "matrix", "#f93498"),
            ];
            for (idx, (title, sub, shape, expr, mat, color)) in specs.iter().enumerate() {
                let col = idx % cols;
                let row = idx / cols;
                let x = pad + col as f64 * (cell_w + gap);
                let y = pad + row as f64 * (cell_h + gap);
                let mut anim = PetAnimState::default();
                anim.set_state(&PetRenderState {
                    mood: "idle".into(),
                    target_bot_id: Some("b".into()),
                    bot_options: vec![PetBotOption {
                        id: "b".into(),
                        name: (*title).into(),
                        color: (*color).into(),
                        avatar: Some(PetAvatar {
                            shape: (*shape).into(),
                            expression: (*expr).into(),
                            material: (*mat).into(),
                            view: "auto".into(),
                        }),
                        unread: false,
                        disabled_reason: None,
                    }],
                    ..Default::default()
                });
                anim.elapsed_ms = 900.0;
                draw_cell(&cr, x, y, cell_w, cell_h, title, sub, &anim);
            }
            drop(cr);
            save_png("bloub-pet-materials.png", &mut surf);
        }

        // Sheet 2: All 8 moods + 2 idle actions on a Bloub pet.
        {
            let cols = 5;
            let rows = 2;
            let cell_w = 148.0;
            let cell_h = 158.0;
            let gap = 12.0;
            let pad = 16.0;
            let vw = (pad * 2.0 + cols as f64 * cell_w + (cols - 1) as f64 * gap) as i32;
            let vh = (pad * 2.0 + rows as f64 * cell_h + (rows - 1) as f64 * gap) as i32;
            let mut surf = cairo::ImageSurface::create(cairo::Format::ARgb32, vw * 2, vh * 2).unwrap();
            let cr = cairo::Context::new(&surf).unwrap();
            cr.scale(2.0, 2.0);
            cr.set_source_rgb(1.0, 1.0, 1.0);
            cr.rectangle(0.0, 0.0, vw as f64, vh as f64);
            let _ = cr.fill();

            let states: [(&str, &str, &str, Option<&str>, bool, f64, f64, f64); 10] = [
                ("待命 Idle", "natural · 呼吸环视", "idle", None, false, 1800.0, 0.0, 0.0),
                ("听歌 Listening", "smile · 耳机+音符", "idle", Some("listening"), false, 0.0, 1250.0, 0.0),
                ("睡觉 Sleeping", "drowsy · 呼噜泡+Zzz", "idle", Some("sleeping"), false, 0.0, 2400.0, 0.0),
                ("工作中 Working", "focus · 双行扫视", "working", None, false, 1100.0, 0.0, 0.0),
                ("识别中 Recognizing", "curious · 思考光点", "recognizing", None, false, 900.0, 0.0, 0.0),
                ("录音中 Recording", "wide · 声波+音浪", "recording", None, false, 1400.0, 0.0, 0.72),
                ("待审批 Approval", "surprise · 提醒光环", "approval", None, false, 450.0, 0.0, 0.0),
                ("出错 Error", "concern · 摇头叹气", "error", None, false, 350.0, 0.0, 0.0),
                ("完成 Celebrate", "smile · 欢呼跃起", "celebrate", None, false, 320.0, 0.0, 0.0),
                ("免打扰 DND", "drowsy · 0fps 节能", "dnd", None, true, 0.0, 0.0, 0.0),
            ];
            for (idx, (title, sub, mood, idle, dnd, elapsed_ms, idle_ms, voice_lvl)) in states.iter().enumerate() {
                let col = idx % cols;
                let row = idx / cols;
                let x = pad + col as f64 * (cell_w + gap);
                let y = pad + row as f64 * (cell_h + gap);
                let mut anim = PetAnimState::default();
                anim.set_state(&PetRenderState {
                    mood: (*mood).into(),
                    idle_action: idle.map(str::to_owned),
                    dnd: *dnd,
                    target_bot_id: Some("xiaocai".into()),
                    bot_options: vec![PetBotOption {
                        id: "xiaocai".into(),
                        name: "小菜".into(),
                        color: "#1e86fc".into(),
                        avatar: Some(PetAvatar {
                            shape: "cloud".into(),
                            expression: "natural".into(),
                            material: "flat".into(),
                            view: "auto".into(),
                        }),
                        unread: false,
                        disabled_reason: None,
                    }],
                    ..Default::default()
                });
                anim.elapsed_ms = *elapsed_ms;
                anim.idle_elapsed_ms = *idle_ms;
                if *voice_lvl > 0.0 {
                    anim.set_voice(*voice_lvl, 1400, false);
                }
                if *mood == "working" {
                    anim.eyes.x = 0.45;
                    anim.eyes.y = 0.40;
                }
                draw_cell(&cr, x, y, cell_w, cell_h, title, sub, &anim);
            }
            drop(cr);
            save_png("bloub-pet-moods.png", &mut surf);
        }

        win.close();
    }
}
