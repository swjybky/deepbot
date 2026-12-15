//! Classic DeepBot jelly shark Cairo renderer, 8-mood expression animations, and critically
//! damped spring eye tracking.
//!
//! Frame scheduling is strictly demand-driven so `idle` and `dnd` moods wake up at ~0 fps.

use std::f64::consts::PI;

#[cfg(target_os = "linux")]
use gtk4::{cairo, pango, prelude::*};

use super::geometry::{
    BUBBLE_ARROW_SIZE, BUBBLE_CARD_WIDTH, BubbleDirection, BubbleLayout, PET_ANCHOR_X, PET_ANCHOR_Y,
    PET_WORK_BUTTON_RADIUS, PICKER_HEADER_HEIGHT, PICKER_MAX_VISIBLE_ROWS, PetWorkStatusKind,
    RADIAL_BUTTON_RADIUS, RadialMenuLayout, RadialMenuState, RadialSide, RadialSlot, Rect,
    bubble_expanded_card_width, bubble_expanded_max_card_height, pet_work_button_center,
    radial_slot_position,
};
#[cfg(target_os = "linux")]
use super::{PetBotOption, PetBubbleRenderState, PetVoiceRenderState};

const BRAND_PURPLE: (f64, f64, f64) = (0x6A as f64 / 255.0, 0x2C as f64 / 255.0, 0xF0 as f64 / 255.0);
const DEEP_PURPLE: (f64, f64, f64) = (0x45 as f64 / 255.0, 0x16 as f64 / 255.0, 0xB8 as f64 / 255.0);

const EYES_FOLLOW_STIFFNESS: f64 = 18.0;
const EYES_RETURN_STIFFNESS: f64 = 5.0;
const BLINK_DURATION_MS: f64 = 160.0;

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

    /// Target frame interval in milliseconds for continuous mood animations, or `None` when the
    /// mood is static / event-driven (`Idle` uses one-shot blink + hover spring; `Dnd` is 0 fps).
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

/// Pure visibility policy for the right-side work status icons:
/// hidden while actively recording voice (so acoustic waves stay clean) and while the radial menu
/// fans out on the right side (so the 3 radial slots never overlap the status buttons).
pub const fn work_status_buttons_visible(
    mood: PetMood,
    radial_menu_visible: bool,
    radial_menu_side: RadialSide,
) -> bool {
    !matches!(mood, PetMood::Recording) && !(radial_menu_visible && matches!(radial_menu_side, RadialSide::Right))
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
    pub dnd: bool,
    pub target_bot_rgb: Option<(f64, f64, f64)>,
    pub badge_count: u32,
    pub approval_badge_count: u32,
    pub work_status: PetWorkStatus,
    pub work_status_suppressed_by_menu: bool,
    pub hovered_work_status: Option<PetWorkStatusKind>,
    pub pressed_work_status: Option<PetWorkStatusKind>,
    pub voice_level: f64,
    pub voice_elapsed_ms: u32,
    pub voice_cancelling: bool,
    pub direct_voice_pending: bool,
    pub elapsed_ms: f64,
    pub blink_ms: Option<f64>,
    pub hover_local: Option<(f64, f64)>,
    pub eyes: EyeSpring,
}

impl Default for PetAnimState {
    fn default() -> Self {
        Self {
            mood: PetMood::Idle,
            dnd: false,
            target_bot_rgb: None,
            badge_count: 0,
            approval_badge_count: 0,
            work_status: PetWorkStatus::default(),
            work_status_suppressed_by_menu: false,
            hovered_work_status: None,
            pressed_work_status: None,
            voice_level: 0.0,
            voice_elapsed_ms: 0,
            voice_cancelling: false,
            direct_voice_pending: false,
            elapsed_ms: 0.0,
            blink_ms: None,
            hover_local: None,
            eyes: EyeSpring::default(),
        }
    }
}

impl PetAnimState {
    pub fn set_state(
        &mut self,
        mood: PetMood,
        dnd: bool,
        target_bot_color: Option<&str>,
        badge_count: u32,
        approval_badge_count: u32,
    ) {
        if self.mood != mood {
            self.mood = mood;
            self.elapsed_ms = 0.0;
        }
        self.dnd = dnd;
        self.target_bot_rgb = target_bot_color.and_then(parse_hex_rgb);
        self.badge_count = badge_count;
        self.approval_badge_count = approval_badge_count;
    }

    pub fn set_work_status(&mut self, work_status: PetWorkStatus) {
        self.work_status = work_status;
    }

    pub fn work_status_visible(&self) -> bool {
        self.effective_mood() != PetMood::Recording && !self.work_status_suppressed_by_menu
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

    pub fn has_badge(&self) -> bool {
        self.approval_badge_count > 0 || self.badge_count > 0
    }

    pub fn eye_target(&self) -> (f64, f64) {
        if self.mood == PetMood::Working {
            let t = (self.elapsed_ms / 1000.0) * 2.1;
            return (t.sin() * 0.72, (t * 0.5).cos() * 0.14);
        }
        let Some((lx, ly)) = self.hover_local else {
            return (0.0, 0.0);
        };
        let dx = lx - PET_ANCHOR_X;
        let dy = ly - PET_ANCHOR_Y;
        let dist = dx.hypot(dy);
        if dist < 1e-3 {
            return (0.0, 0.0);
        }
        let mag = (dist / 36.0).min(1.0);
        ((dx / dist) * mag, (dy / dist) * mag)
    }

    pub fn start_blink(&mut self) {
        if self.mood == PetMood::Idle && !self.dnd {
            self.blink_ms = Some(0.0);
        }
    }

    /// Advances animation state by `dt_ms` and returns whether another frame is still required.
    pub fn advance(&mut self, dt_ms: f64) -> bool {
        let dt = dt_ms.clamp(0.0, 100.0);
        self.elapsed_ms += dt;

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
        if self.effective_mood().continuous_interval_ms().is_some() {
            return true;
        }
        if self.blink_ms.is_some() {
            return true;
        }
        if self.hover_local.is_some() {
            let (tx, ty) = self.eye_target();
            if !self.eyes.is_settled(tx, ty) {
                return true;
            }
        } else if !self.eyes.is_settled(0.0, 0.0) {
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

pub fn format_badge_text(badge_count: u32, approval_badge_count: u32) -> Option<(String, bool)> {
    if approval_badge_count > 0 {
        let label = if approval_badge_count > 9 {
            "!9+".to_owned()
        } else {
            format!("!{approval_badge_count}")
        };
        return Some((label, true));
    }
    if badge_count > 0 {
        let label = if badge_count > 99 {
            "99+".to_owned()
        } else {
            badge_count.to_string()
        };
        return Some((label, false));
    }
    None
}

pub fn parse_hex_rgb(hex: &str) -> Option<(f64, f64, f64)> {
    let trimmed = hex.trim().strip_prefix('#').unwrap_or(hex.trim());
    if trimmed.len() != 6 {
        return None;
    }
    let r = u8::from_str_radix(&trimmed[0..2], 16).ok()?;
    let g = u8::from_str_radix(&trimmed[2..4], 16).ok()?;
    let b = u8::from_str_radix(&trimmed[4..6], 16).ok()?;
    Some((r as f64 / 255.0, g as f64 / 255.0, b as f64 / 255.0))
}

#[cfg(target_os = "linux")]
fn build_jelly_shark_path(cr: &cairo::Context) {
    // Mirrors `avatar.ts` ("jelly"): rounded shark body + right-leaning dorsal fin on a 48x48 grid.
    cr.new_path();
    // Rounded body: M18.5 9.5 h11 C39.5 9.5 44.5 14.5 44.5 24.5 v5.5 C44.5 40 39.5 45 29.5 45 h-11
    // C8.5 45 3.5 40 3.5 30 v-5.5 C3.5 14.5 8.5 9.5 18.5 9.5 Z
    cr.move_to(18.5, 9.5);
    cr.line_to(29.5, 9.5);
    cr.curve_to(39.5, 9.5, 44.5, 14.5, 44.5, 24.5);
    cr.line_to(44.5, 30.0);
    cr.curve_to(44.5, 40.0, 39.5, 45.0, 29.5, 45.0);
    cr.line_to(18.5, 45.0);
    cr.curve_to(8.5, 45.0, 3.5, 40.0, 3.5, 30.0);
    cr.line_to(3.5, 24.5);
    cr.curve_to(3.5, 14.5, 8.5, 9.5, 18.5, 9.5);
    cr.close_path();

    // Right-leaning dorsal fin: M17 13 C19.5 5.5 24.5 0.5 30.5 -0.5 C32.1 -0.7 32 0.6 31.6 1.6
    // C30.6 5 30.9 9 33 13 Z
    cr.new_sub_path();
    cr.move_to(17.0, 13.0);
    cr.curve_to(19.5, 5.5, 24.5, 0.5, 30.5, -0.5);
    cr.curve_to(32.1, -0.7, 32.0, 0.6, 31.6, 1.6);
    cr.curve_to(30.6, 5.0, 30.9, 9.0, 33.0, 13.0);
    cr.close_path();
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
    let mood = anim.effective_mood();
    let opacity = if mood == PetMood::Dnd || (anim.dnd && mood != PetMood::Recording) {
        0.72
    } else {
        1.0
    };

    // Mood motion offsets (body bounce / shake / tilt / breathing scale).
    let (mut dx, mut dy, mut tilt_rad, mut body_scale) = (0.0, 0.0, 0.0, 1.0);
    match mood {
        PetMood::Recording => {
            let lvl = anim.voice_level.clamp(0.0, 1.0);
            tilt_rad = (sec * 4.4).sin() * 0.075;
            dy = (sec * 5.6).sin() * 1.8 - 1.5;
            body_scale = 1.02 + 0.032 * (sec * 6.8).sin() + lvl * 0.045;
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
            dy = -(sec * 6.5).sin().abs() * 7.5;
            tilt_rad = (sec * 6.5).cos() * 0.05;
        }
        PetMood::Working => {
            dy = (sec * 3.0).sin() * 1.4;
        }
        PetMood::Recognizing => {
            dy = (sec * 2.6).sin() * 1.2;
        }
        PetMood::Dnd | PetMood::Idle => {}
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
        _ => {}
    }

    // 3. Soft contact shadow underneath the jelly shark.
    cr.save().ok();
    cr.translate(PET_ANCHOR_X, PET_ANCHOR_Y + 34.0);
    cr.scale(1.0, 0.32);
    let shadow = cairo::RadialGradient::new(0.0, 0.0, 2.0, 0.0, 0.0, 28.0);
    shadow.add_color_stop_rgba(0.0, 0.08, 0.03, 0.22, 0.30 * opacity);
    shadow.add_color_stop_rgba(1.0, 0.08, 0.03, 0.22, 0.0);
    let _ = cr.set_source(&shadow);
    cr.arc(0.0, 0.0, 28.0, 0.0, 2.0 * PI);
    let _ = cr.fill();
    cr.restore().ok();

    // 4. Classic DeepBot jelly shark body (48x48 grid scaled to ~70x70 centered on anchor).
    let body_size = 70.0;
    let unit = body_size / 48.0;

    cr.save().ok();
    cr.translate(cx, cy);
    if tilt_rad.abs() > 1e-4 {
        cr.rotate(tilt_rad);
    }
    cr.scale(unit * body_scale, unit * body_scale);
    cr.translate(-24.0, -25.0);

    // Base brand purple fill (shifts slightly toward warm crimson while in cancel zone).
    // Draw outer neon listening rim BEFORE fill so the dorsal fin seam stays completely seamless.
    if mood == PetMood::Recording {
        build_jelly_shark_path(cr);
        if anim.voice_cancelling {
            cr.set_source_rgba(1.0, 0.80, 0.78, 0.85 * opacity);
        } else {
            cr.set_source_rgba(0.65, 0.92, 1.0, 0.82 * opacity);
        }
        cr.set_line_width(4.2);
        cr.set_line_join(cairo::LineJoin::Round);
        let _ = cr.stroke();
    }

    build_jelly_shark_path(cr);
    if mood == PetMood::Recording && anim.voice_cancelling {
        cr.set_source_rgba(0.84, 0.22, 0.26, opacity);
    } else {
        cr.set_source_rgba(BRAND_PURPLE.0, BRAND_PURPLE.1, BRAND_PURPLE.2, opacity);
    }
    let _ = cr.fill_preserve();

    // Clip all 3D jelly shading layers inside the shark silhouette.
    cr.save().ok();
    cr.clip();

    // Subtle deeper inner core toward bottom-right.
    let core = cairo::RadialGradient::new(26.0, 28.0, 3.0, 26.0, 28.0, 24.0);
    core.add_color_stop_rgba(0.0, DEEP_PURPLE.0, DEEP_PURPLE.1, DEEP_PURPLE.2, 0.42 * opacity);
    core.add_color_stop_rgba(1.0, DEEP_PURPLE.0, DEEP_PURPLE.1, DEEP_PURPLE.2, 0.0);
    let _ = cr.set_source(&core);
    cr.rectangle(0.0, -4.0, 48.0, 52.0);
    let _ = cr.fill();

    // Key light highlight at top-left (matching BotAvatar.tsx 3D jelly sheen).
    let key = cairo::RadialGradient::new(14.0, 14.0, 0.5, 14.0, 14.0, 16.0);
    key.add_color_stop_rgba(0.0, 1.0, 1.0, 1.0, 0.56 * opacity);
    key.add_color_stop_rgba(0.45, 1.0, 1.0, 1.0, 0.16 * opacity);
    key.add_color_stop_rgba(1.0, 1.0, 1.0, 1.0, 0.0);
    let _ = cr.set_source(&key);
    cr.rectangle(0.0, -4.0, 48.0, 52.0);
    let _ = cr.fill();

    // Bottom translucent bounce glow.
    let bounce = cairo::LinearGradient::new(0.0, 34.0, 0.0, 46.0);
    bounce.add_color_stop_rgba(0.0, 1.0, 1.0, 1.0, 0.0);
    bounce.add_color_stop_rgba(1.0, 1.0, 1.0, 1.0, 0.26 * opacity);
    let _ = cr.set_source(&bounce);
    cr.rectangle(0.0, 34.0, 48.0, 14.0);
    let _ = cr.fill();

    // Crisp top-left rim light along silhouette edge (skipped during Recording where outer neon rim is already drawn).
    if mood != PetMood::Recording {
        build_jelly_shark_path(cr);
        cr.set_source_rgba(1.0, 1.0, 1.0, 0.28 * opacity);
        cr.set_line_width(1.6);
        let _ = cr.stroke();
    }
    cr.restore().ok();

    // 5. Eyes & mood expressions (in the 48x48 body coordinate space).
    draw_eyes(cr, anim, opacity);

    cr.restore().ok();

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

    // 7. Subtle target-bot color dot at bottom-left of pet body (Section 2.1).
    if mood != PetMood::Recording
        && let Some((r, g, b)) = anim.target_bot_rgb
    {
        let dot_x = cx - 22.0;
        let dot_y = cy + 25.0;
        cr.set_source_rgba(1.0, 1.0, 1.0, 0.92 * opacity);
        cr.arc(dot_x, dot_y, 5.4, 0.0, 2.0 * PI);
        let _ = cr.fill();
        cr.set_source_rgba(r, g, b, opacity);
        cr.arc(dot_x, dot_y, 3.8, 0.0, 2.0 * PI);
        let _ = cr.fill();
    }

    // 8. Top-right unread / approval badge pill (hidden while listening so the top listening pill stays clean).
    if mood != PetMood::Recording
        && let Some((label, urgent)) = format_badge_text(anim.badge_count, anim.approval_badge_count)
    {
        draw_badge(widget, cr, width, height, cx + 23.0, cy - 28.0, &label, urgent, sec, opacity);
    }

    // 9. Right-side compact work-status icons ("进行中" & "已完成"), matching sidebar top-left CountCircles.
    if anim.work_status_visible() {
        draw_work_status_buttons(widget, cr, anim, opacity);
    }
}

#[cfg(target_os = "linux")]
fn draw_work_status_buttons(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    anim: &PetAnimState,
    opacity: f64,
) {
    for kind in PetWorkStatusKind::ALL {
        let (bx, by) = pet_work_button_center(kind);
        let r = PET_WORK_BUTTON_RADIUS;
        let count = anim.work_status.count_for(kind);
        let (label, active) = format_work_status_count(anim.work_status.available, count);
        let hovered = anim.hovered_work_status == Some(kind);
        let pressed = anim.pressed_work_status == Some(kind);

        // Soft floating drop shadow so the white pill stays crisp on both light and dark wallpapers.
        let shadow_alpha = if pressed {
            0.09
        } else if hovered {
            0.18
        } else {
            0.13
        };
        let shadow_dy = if pressed { 0.8 } else { 1.4 };
        cr.set_source_rgba(0.06, 0.05, 0.14, shadow_alpha * opacity);
        cr.arc(bx, by + shadow_dy, r + 0.35, 0.0, 2.0 * PI);
        let _ = cr.fill();

        // Circular card fill matching sidebar `bg-card` (#FFFFFF), `hover:bg-secondary` (#F6F6F5), `active:bg-chip` (#F1F1EF).
        cr.arc(bx, by, r, 0.0, 2.0 * PI);
        if pressed {
            cr.set_source_rgba(0.945, 0.945, 0.937, 0.995 * opacity);
        } else if hovered {
            cr.set_source_rgba(0.965, 0.965, 0.961, 0.995 * opacity);
        } else {
            cr.set_source_rgba(1.0, 1.0, 1.0, 0.985 * opacity);
        }
        let _ = cr.fill_preserve();

        // Hairline border matching sidebar `border-edge` (#E6E6E3) with subtle contrast on floating surfaces.
        if pressed || hovered {
            cr.set_source_rgba(0.75, 0.75, 0.735, 0.98 * opacity);
            cr.set_line_width(1.05);
        } else {
            cr.set_source_rgba(0.875, 0.875, 0.863, 0.96 * opacity);
            cr.set_line_width(0.95);
        }
        let _ = cr.stroke();

        // Foreground tone matching `foreground` (#1A1A1A) when count > 0 and `faint-foreground` (#8A8A87) otherwise.
        let (fr, fg, fb) = if active {
            (0.102, 0.102, 0.102)
        } else {
            (0.541, 0.541, 0.529)
        };

        // Top vector stroke icon (`activity` or `check`, exact 24x24 paths from `ui/theme/icons.ts`).
        draw_work_status_icon(cr, kind, bx, by - 4.4, (fr, fg, fb), opacity);

        // Bottom tabular count directly underneath the icon.
        let font_spec = if active { "Sans Bold" } else { "Sans" };
        let font_size = if label.len() >= 3 { 7.4 } else { 8.6 };
        let layout = make_pango_layout(widget, &label, font_spec, font_size);
        let (tw, th) = layout.pixel_size();
        cr.set_source_rgba(fr, fg, fb, opacity);
        cr.move_to(bx - tw as f64 * 0.5, by + 4.9 - th as f64 * 0.5 - 0.5);
        pangocairo::functions::show_layout(cr, &layout);
    }
}

#[cfg(target_os = "linux")]
fn draw_work_status_icon(
    cr: &cairo::Context,
    kind: PetWorkStatusKind,
    cx: f64,
    cy: f64,
    rgb: (f64, f64, f64),
    opacity: f64,
) {
    let icon_size = 9.6;
    let scale = icon_size / 24.0;
    cr.save().ok();
    cr.translate(cx, cy);
    cr.set_source_rgba(rgb.0, rgb.1, rgb.2, opacity);
    cr.set_line_width(1.3);
    cr.set_line_cap(cairo::LineCap::Round);
    cr.set_line_join(cairo::LineJoin::Round);
    cr.new_path();
    match kind {
        PetWorkStatusKind::Running => {
            // Exact `activity` icon path: M3 12h4l3-6 4 12 3-6h4
            let pts = [(3.0, 12.0), (7.0, 12.0), (10.0, 6.0), (14.0, 18.0), (17.0, 12.0), (21.0, 12.0)];
            for (idx, (px, py)) in pts.iter().enumerate() {
                let x = (*px - 12.0) * scale;
                let y = (*py - 12.0) * scale;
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
                let x = (*px - 12.0) * scale;
                let y = (*py - 11.5) * scale;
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
#[allow(clippy::too_many_arguments)]
fn draw_badge(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    width: i32,
    height: i32,
    center_x: f64,
    center_y: f64,
    label: &str,
    urgent: bool,
    sec: f64,
    opacity: f64,
) {
    let layout = widget.create_pango_layout(Some(label));
    let mut font = pango::FontDescription::from_string("Sans Bold 9");
    font.set_absolute_size(11.0 * pango::SCALE as f64);
    layout.set_font_description(Some(&font));
    let (text_w, text_h) = layout.pixel_size();

    let h = 21.0;
    let w = (text_w as f64 + 11.0).max(h);
    let max_w = if width > 0 { width as f64 } else { widget.width() as f64 };
    let max_h = if height > 0 { height as f64 } else { widget.height() as f64 };
    let x = (center_x - w * 0.5).clamp(4.0, (max_w - w - 3.0).max(4.0));
    let y = (center_y - h * 0.5).clamp(3.0, (max_h - h - 3.0).max(3.0));
    let r = h * 0.5;

    // Urgent approval badge gets a soft amber pulse halo so it reads immediately.
    if urgent {
        let pulse = 0.5 + 0.5 * (sec * 4.5).sin();
        draw_rounded_rect_path(cr, x - 2.5 - pulse * 1.5, y - 2.5 - pulse * 1.5, w + 5.0 + pulse * 3.0, h + 5.0 + pulse * 3.0, r + 3.0);
        cr.set_source_rgba(0.96, 0.62, 0.04, (0.36 - pulse * 0.14) * opacity);
        let _ = cr.fill();
    }

    // Subtle drop shadow.
    draw_rounded_rect_path(cr, x, y + 1.4, w, h, r);
    cr.set_source_rgba(0.08, 0.04, 0.14, 0.24 * opacity);
    let _ = cr.fill();

    // Badge pill fill.
    draw_rounded_rect_path(cr, x, y, w, h, r);
    if urgent {
        let grad = cairo::LinearGradient::new(x, y, x + w, y + h);
        grad.add_color_stop_rgba(0.0, 0.92, 0.34, 0.05, opacity);
        grad.add_color_stop_rgba(1.0, 0.86, 0.15, 0.15, opacity);
        let _ = cr.set_source(&grad);
    } else {
        cr.set_source_rgba(0.90, 0.22, 0.21, opacity);
    }
    let _ = cr.fill_preserve();

    // Crisp white ring separating the badge from the purple shark body.
    cr.set_source_rgba(1.0, 1.0, 1.0, 0.96 * opacity);
    cr.set_line_width(1.8);
    let _ = cr.stroke();

    // Centered bold white counter text.
    let tx = x + (w - text_w as f64) * 0.5;
    let ty = y + (h - text_h as f64) * 0.5 - 0.5;
    cr.set_source_rgba(1.0, 1.0, 1.0, opacity);
    cr.move_to(tx, ty);
    pangocairo::functions::show_layout(cr, &layout);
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

/// Measures compact or hover-expanded bubble dimensions, truncation status, and scroll bounds.
#[cfg(target_os = "linux")]
pub fn measure_bubble_metrics(
    widget: &gtk4::DrawingArea,
    bubble: &PetBubbleRenderState,
    hovered: bool,
    work_area: Rect,
) -> BubbleMetrics {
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

    let compact_body_w = (BUBBLE_CARD_WIDTH - pad_left - pad_right).max(80);
    let compact_layout = make_pango_layout(widget, &bubble.body, "Sans", 12.5);
    configure_body_layout(&compact_layout, compact_body_w);
    let (_, compact_body_h) = compact_layout.pixel_size();
    let clamped_compact_body_h = compact_body_h.clamp(16, 42);
    let compact_h = (chrome_h + clamped_compact_body_h).clamp(68, 132);

    let full_text = bubble_full_body_text(bubble);
    let is_truncated = compact_layout.is_ellipsized() || full_text != bubble.body.trim();

    if hovered && is_truncated {
        let expanded_w = bubble_expanded_card_width(work_area);
        let max_card_h = bubble_expanded_max_card_height(work_area);
        let expanded_body_w = (expanded_w - pad_left - pad_right).max(80);
        let full_layout = make_pango_layout(widget, full_text, "Sans", 12.5);
        configure_expanded_body_layout(&full_layout, expanded_body_w);
        let (_, full_body_h) = full_layout.pixel_size();
        let max_body_h = (max_card_h - chrome_h).max(80);
        let viewport_h = full_body_h.clamp(clamped_compact_body_h, max_body_h);
        let card_h = (chrome_h + viewport_h).max(compact_h).min(max_card_h);
        let max_scroll_y = (full_body_h - viewport_h).max(0) as f64;
        return BubbleMetrics {
            card_width: expanded_w,
            card_height: card_h,
            is_truncated: true,
            expanded: true,
            body_viewport_h: viewport_h,
            body_content_h: full_body_h,
            max_scroll_y,
        };
    }

    BubbleMetrics {
        card_width: BUBBLE_CARD_WIDTH,
        card_height: compact_h,
        is_truncated,
        expanded: false,
        body_viewport_h: clamped_compact_body_h,
        body_content_h: clamped_compact_body_h,
        max_scroll_y: 0.0,
    }
}

#[cfg(target_os = "linux")]
fn build_speech_bubble_path(cr: &cairo::Context, layout: &BubbleLayout, radius: f64) {
    let r = radius.min(layout.card_rect.width as f64 * 0.5).min(layout.card_rect.height as f64 * 0.5);
    let x = layout.card_rect.x as f64;
    let y = layout.card_rect.y as f64;
    let w = layout.card_rect.width as f64;
    let h = layout.card_rect.height as f64;
    let right = x + w;
    let bottom = y + h;
    let arrow_h = BUBBLE_ARROW_SIZE as f64;
    let arrow_half = 7.5;
    let ax = layout.arrow_x.clamp(x + r + arrow_half + 2.0, right - r - arrow_half - 2.0);

    cr.new_path();
    // Top edge (with upward pointer when flipped Below).
    cr.move_to(x + r, y);
    if layout.direction == BubbleDirection::Below {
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
    if layout.direction == BubbleDirection::Above {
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

/// Draws the floating notification speech bubble with Pango CJK typography, Bot color dot,
/// semantic kind tag (distinct amber-orange emphasis for approvals), 2-line ellipsized body
/// that expands cleanly to full text on hover, optional merged multi-notification footer, and × button.
#[cfg(target_os = "linux")]
#[allow(clippy::too_many_arguments)]
pub fn draw_bubble(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    width: i32,
    height: i32,
    bubble: &PetBubbleRenderState,
    layout: &BubbleLayout,
    metrics: &BubbleMetrics,
    close_hovered: bool,
    scroll_y: f64,
) {
    // 1. Clear full RGBA frame to transparent.
    cr.save().ok();
    cr.set_operator(cairo::Operator::Source);
    cr.set_source_rgba(0.0, 0.0, 0.0, 0.0);
    cr.rectangle(0.0, 0.0, width as f64, height as f64);
    let _ = cr.fill();
    cr.restore().ok();

    let is_approval = bubble.kind == "approval";
    let is_failed = bubble.kind == "work_failed";
    let radius = 14.0;

    // 2. Soft layered drop shadow underneath the speech bubble contour.
    for (dy, alpha) in [(3.5, 0.09), (1.8, 0.11)] {
        cr.save().ok();
        cr.translate(0.0, dy);
        build_speech_bubble_path(cr, layout, radius);
        if is_approval {
            cr.set_source_rgba(0.45, 0.20, 0.02, alpha * 1.2);
        } else {
            cr.set_source_rgba(0.06, 0.05, 0.12, alpha);
        }
        let _ = cr.fill();
        cr.restore().ok();
    }

    // 3. Card fill + optional left accent stripe for approval bubbles.
    build_speech_bubble_path(cr, layout, radius);
    if is_approval {
        cr.set_source_rgba(0.998, 0.986, 0.952, 0.985);
    } else {
        cr.set_source_rgba(0.996, 0.996, 0.998, 0.975);
    }
    let _ = cr.fill();

    if is_approval {
        cr.save().ok();
        build_speech_bubble_path(cr, layout, radius);
        cr.clip();
        cr.set_source_rgba(0.92, 0.42, 0.06, 0.95);
        cr.rectangle(
            layout.card_rect.x as f64,
            layout.card_rect.y as f64,
            4.5,
            layout.card_rect.height as f64,
        );
        let _ = cr.fill();
        cr.restore().ok();
    }

    // Crisp outer border (bold amber-orange for approvals, subtle red for failure, brand highlight on hover-expand).
    build_speech_bubble_path(cr, layout, radius);
    if is_approval {
        cr.set_source_rgba(0.918, 0.420, 0.060, if metrics.expanded { 0.98 } else { 0.90 });
        cr.set_line_width(if metrics.expanded { 2.0 } else { 1.8 });
    } else if is_failed {
        cr.set_source_rgba(0.863, 0.180, 0.180, if metrics.expanded { 0.72 } else { 0.50 });
        cr.set_line_width(if metrics.expanded { 1.5 } else { 1.2 });
    } else if metrics.expanded {
        cr.set_source_rgba(BRAND_PURPLE.0, BRAND_PURPLE.1, BRAND_PURPLE.2, 0.36);
        cr.set_line_width(1.4);
    } else {
        cr.set_source_rgba(0.10, 0.10, 0.16, 0.13);
        cr.set_line_width(1.0);
    }
    let _ = cr.stroke();

    // 4. Header row: Bot color dot + Bot name (+k) + category pill + close × button.
    let card_x = layout.card_rect.x as f64;
    let card_y = layout.card_rect.y as f64;
    let card_w = layout.card_rect.width as f64;
    let pad_left = if is_approval { 16.0 } else { 14.0 };
    let header_cy = card_y + 21.0;

    // Bot color dot (8px diameter).
    let (br, bg, bb) = parse_hex_rgb(&bubble.bot_color).unwrap_or(BRAND_PURPLE);
    cr.set_source_rgba(br, bg, bb, 1.0);
    cr.arc(card_x + pad_left + 4.0, header_cy, 4.2, 0.0, 2.0 * PI);
    let _ = cr.fill();

    // Close button `×` on top-right.
    let close_cx = layout.close_rect.x as f64 + layout.close_rect.width as f64 * 0.5;
    let close_cy = layout.close_rect.y as f64 + layout.close_rect.height as f64 * 0.5;
    if close_hovered {
        cr.set_source_rgba(0.10, 0.10, 0.16, 0.08);
        cr.arc(close_cx, close_cy, 10.0, 0.0, 2.0 * PI);
        let _ = cr.fill();
    }
    cr.set_source_rgba(0.42, 0.42, 0.48, if close_hovered { 0.95 } else { 0.72 });
    cr.set_line_width(1.5);
    cr.set_line_cap(cairo::LineCap::Round);
    let d = 3.8;
    cr.move_to(close_cx - d, close_cy - d);
    cr.line_to(close_cx + d, close_cy + d);
    cr.move_to(close_cx + d, close_cy - d);
    cr.line_to(close_cx - d, close_cy + d);
    let _ = cr.stroke();

    let mut right_limit = layout.close_rect.x as f64 - 6.0;

    // Category pill (e.g. 需要审批 / 事项完成 / 事项失败 / 需要确认).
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
        cr.set_source_rgba(fill_rgb.0, fill_rgb.1, fill_rgb.2, 1.0);
        let _ = cr.fill_preserve();
        cr.set_source_rgba(border_rgb.0, border_rgb.1, border_rgb.2, if is_approval { 0.72 } else { 0.42 });
        cr.set_line_width(0.9);
        let _ = cr.stroke();

        cr.set_source_rgba(text_rgb.0, text_rgb.1, text_rgb.2, 1.0);
        cr.move_to(pill_x + (pill_w - tw as f64) * 0.5, pill_y + (pill_h - th as f64) * 0.5 - 0.5);
        pangocairo::functions::show_layout(cr, &tag_layout);

        right_limit = pill_x - 6.0;
    }

    // Bot name (+k when consecutive same-bot messages were coalesced).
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
    cr.set_source_rgba(0.10, 0.10, 0.13, 1.0);
    cr.move_to(name_x, header_cy - name_h as f64 * 0.5 - 0.5);
    pangocairo::functions::show_layout(cr, &name_layout);

    // 5. Body text: compact 2-line ellipsized view by default, or full wrapped text when hover-expanded.
    let body_x = card_x + pad_left;
    let body_y = card_y + 37.0;
    let body_w = (card_w - pad_left - 14.0).max(80.0) as i32;
    let body_h_for_footer: f64;
    if metrics.expanded {
        let full_text = bubble_full_body_text(bubble);
        let body_layout = make_pango_layout(widget, full_text, "Sans", 12.5);
        configure_expanded_body_layout(&body_layout, body_w);
        let clamped_scroll = scroll_y.clamp(0.0, metrics.max_scroll_y);
        let viewport_h = metrics.body_viewport_h as f64;

        cr.save().ok();
        cr.rectangle(body_x - 1.0, body_y - 1.0, body_w as f64 + 2.0, viewport_h + 2.0);
        cr.clip();
        cr.set_source_rgba(0.16, 0.16, 0.21, 0.98);
        cr.move_to(body_x, body_y - clamped_scroll);
        pangocairo::functions::show_layout(cr, &body_layout);
        cr.restore().ok();

        // Subtle scrollbar indicator only when extremely long text exceeds the monitor-safe max height.
        if metrics.max_scroll_y > 0.5 && metrics.body_content_h > 0 {
            let track_x = card_x + card_w - 7.5;
            let track_h = viewport_h.max(24.0);
            let thumb_h = ((viewport_h / metrics.body_content_h as f64) * track_h).clamp(20.0, track_h);
            let thumb_y = body_y + (clamped_scroll / metrics.max_scroll_y) * (track_h - thumb_h);
            draw_rounded_rect_path(cr, track_x, thumb_y, 3.0, thumb_h, 1.5);
            cr.set_source_rgba(0.32, 0.30, 0.42, 0.32);
            let _ = cr.fill();
        }
        body_h_for_footer = viewport_h;
    } else {
        let body_layout = make_pango_layout(widget, &bubble.body, "Sans", 12.5);
        configure_body_layout(&body_layout, body_w);
        let (_, body_h) = body_layout.pixel_size();
        cr.set_source_rgba(0.22, 0.22, 0.27, 0.96);
        cr.move_to(body_x, body_y);
        pangocairo::functions::show_layout(cr, &body_layout);
        body_h_for_footer = body_h.clamp(16, 42) as f64;
    }

    // 6. Optional multi-notification merged summary footer.
    if let Some(summary) = bubble.more_summary.as_deref().filter(|s| !s.is_empty()) {
        let div_y = (body_y + body_h_for_footer + 8.0)
            .min(card_y + layout.card_rect.height as f64 - 24.0);
        cr.set_source_rgba(0.10, 0.10, 0.16, 0.08);
        cr.set_line_width(1.0);
        cr.move_to(body_x, div_y);
        cr.line_to(card_x + card_w - 14.0, div_y);
        let _ = cr.stroke();

        let foot_layout = make_pango_layout(widget, summary, "Sans", 11.0);
        foot_layout.set_width(body_w * pango::SCALE);
        foot_layout.set_ellipsize(pango::EllipsizeMode::End);
        cr.set_source_rgba(0.45, 0.45, 0.52, 0.95);
        cr.move_to(body_x, div_y + 5.0);
        pangocairo::functions::show_layout(cr, &foot_layout);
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
    let (r, g, b) = bot_color.and_then(parse_hex_rgb).unwrap_or(BRAND_PURPLE);
    let badge_r = 12.6 * scale;
    cr.set_source_rgba(r, g, b, opacity);
    cr.arc(cx, cy, badge_r, 0.0, 2.0 * PI);
    let _ = cr.fill();

    let glyph = first_display_char(bot_name);
    let layout = make_pango_layout(widget, &glyph, "Sans Bold", (11.5 * scale).max(7.0));
    let (tw, th) = layout.pixel_size();
    cr.set_source_rgba(1.0, 1.0, 1.0, opacity);
    cr.move_to(cx - tw as f64 * 0.5, cy - th as f64 * 0.5 - 0.5);
    pangocairo::functions::show_layout(cr, &layout);
}

#[cfg(target_os = "linux")]
#[allow(clippy::too_many_arguments)]
fn draw_radial_tooltip(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    width: i32,
    height: i32,
    side: RadialSide,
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
    let gap = RADIAL_BUTTON_RADIUS + 10.0;
    let ideal_x = match side {
        RadialSide::Right => slot_x + gap,
        RadialSide::Left => slot_x - gap - pill_w,
    };
    let px = ideal_x.clamp(4.0, (width as f64 - pill_w - 4.0).max(4.0));
    let py = (slot_y - pill_h * 0.5).clamp(4.0, (height as f64 - pill_h - 4.0).max(4.0));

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

/// Draws the floating radial menu (3 slots: Hold-to-Talk Voice, Quick Input, Bot Switch),
/// hover/recording status pill, and optional scrollable Bot picker card in the companion overlay window.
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

    // 2. Draw the 3 radial fan buttons.
    for slot in RadialSlot::ALL {
        let (sx, sy) = radial_slot_position(layout, slot, eased);
        let r = RADIAL_BUTTON_RADIUS * scale;
        let hovered = state.hovered_slot == Some(slot);
        let active_ring = slot == RadialSlot::BotSwitch && state.picker_open;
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
        }
    }

    // 3. Draw Bot picker card when open.
    if eased >= 0.4
        && state.picker_open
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
                let is_selected = target_bot_id.is_some_and(|id| id == opt.id);
                let is_disabled = opt.disabled_reason.is_some();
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

                // Bot color dot.
                let (br, bg, bb) = parse_hex_rgb(&opt.color).unwrap_or(BRAND_PURPLE);
                let dot_alpha = if is_disabled { 0.38 } else { 1.0 } * card_opacity;
                cr.set_source_rgba(br, bg, bb, dot_alpha);
                cr.arc(rx + 12.0, row_cy, 4.5, 0.0, 2.0 * PI);
                let _ = cr.fill();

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

    // 4. Live voice status pill or hover tooltip pill when picker is closed.
    if !state.picker_open && eased >= 0.85 {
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
            draw_radial_tooltip(widget, cr, width, height, layout.side, sx, sy, &tip, bg, opacity);
        } else if let Some(hovered) = state.hovered_slot {
            let (sx, sy) = radial_slot_position(layout, hovered, eased);
            let tip = match hovered {
                RadialSlot::Voice => format!("按住向 {bot_label} 说话"),
                RadialSlot::QuickInput => format!("给 {bot_label} 快捷输入"),
                RadialSlot::BotSwitch => format!("切换 Bot · {bot_label}"),
            };
            draw_radial_tooltip(widget, cr, width, height, layout.side, sx, sy, &tip, (0.11, 0.11, 0.16), opacity);
        }
    }
}

#[cfg(target_os = "linux")]
fn draw_eyes(cr: &cairo::Context, anim: &PetAnimState, opacity: f64) {
    let look_x = anim.eyes.x;
    let look_y = anim.eyes.y;
    let gap = 6.2 * (1.0 - 0.18 * look_x.abs());
    let base_cy = 24.5 + look_y * 3.4;

    cr.set_line_cap(cairo::LineCap::Round);
    cr.set_line_join(cairo::LineJoin::Round);

    let mood = anim.effective_mood();
    match mood {
        PetMood::Recording => {
            if anim.voice_cancelling {
                // Furrowed alert eyes when dragged into the cancel zone.
                cr.set_source_rgba(1.0, 1.0, 1.0, 0.96 * opacity);
                cr.set_line_width(3.4);
                for side in [-1.0_f64, 1.0_f64] {
                    let x = 24.0 + side * gap;
                    cr.new_path();
                    cr.move_to(x - side * 2.6, base_cy - 1.8);
                    cr.line_to(x + side * 2.6, base_cy + 1.4);
                    let _ = cr.stroke();
                }
            } else {
                // Attentive bright wide eyes looking slightly up while actively listening.
                let pulse = 0.5 + 0.5 * ((anim.elapsed_ms / 1000.0) * 6.5).sin();
                let length = 5.4 + pulse * 0.8 + anim.voice_level.clamp(0.0, 1.0) * 1.0;
                let cy_eye = 23.4;
                let top = cy_eye - length * 0.5;
                let bottom = cy_eye + length * 0.5;
                for side in [-1.0_f64, 1.0_f64] {
                    let x = 24.0 + side * 6.3;
                    cr.set_source_rgba(0.60, 0.95, 1.0, (0.42 + pulse * 0.20) * opacity);
                    cr.set_line_width(7.4);
                    cr.new_path();
                    cr.move_to(x, top);
                    cr.line_to(x, bottom);
                    let _ = cr.stroke();

                    cr.set_source_rgba(1.0, 1.0, 1.0, 0.99 * opacity);
                    cr.set_line_width(5.2);
                    cr.new_path();
                    cr.move_to(x, top);
                    cr.line_to(x, bottom);
                    let _ = cr.stroke();
                }
            }
        }
        PetMood::Celebrate => {
            // Happy upward crescent eyes (^ ^).
            cr.set_source_rgba(1.0, 1.0, 1.0, 0.96 * opacity);
            cr.set_line_width(3.2);
            for side in [-1.0_f64, 1.0_f64] {
                let x = 24.0 + side * gap;
                cr.new_path();
                cr.arc(x, base_cy + 1.4, 3.6, PI * 1.12, PI * 1.88);
                let _ = cr.stroke();
            }
        }
        PetMood::Dnd => {
            // Half-closed sleepy horizontal curves.
            cr.set_source_rgba(1.0, 1.0, 1.0, 0.88 * opacity);
            cr.set_line_width(3.0);
            for side in [-1.0_f64, 1.0_f64] {
                let x = 24.0 + side * gap;
                cr.new_path();
                cr.move_to(x - 3.2, base_cy + 0.5);
                cr.curve_to(x - 1.0, base_cy + 2.4, x + 1.0, base_cy + 2.4, x + 3.2, base_cy + 0.5);
                let _ = cr.stroke();
            }
        }
        PetMood::Error => {
            // Drooping sad eyes.
            cr.set_source_rgba(1.0, 1.0, 1.0, 0.94 * opacity);
            cr.set_line_width(3.4);
            for side in [-1.0_f64, 1.0_f64] {
                let x = 24.0 + side * gap;
                cr.new_path();
                cr.move_to(x - side * 2.8, base_cy - 1.5);
                cr.line_to(x + side * 2.8, base_cy + 1.6);
                let _ = cr.stroke();
            }
        }
        _ => {
            // Classic glowing white capsule eyes (matching BotAvatar.tsx).
            let mut length = 4.2 * (1.0 - 0.2 * look_y.abs());
            if anim.mood == PetMood::Approval {
                length *= 1.35;
            } else if anim.mood == PetMood::Recognizing {
                length *= 0.6;
            }
            let blink = anim.blink_closeness();
            length *= (1.0 - blink * 0.92).max(0.08);

            let top = base_cy - length * 0.5;
            let bottom = base_cy + length * 0.5;
            for side in [-1.0_f64, 1.0_f64] {
                let x = 24.0 + look_x * 4.4 + side * gap;
                let w = 4.8 * (1.0 - 0.28 * (side * look_x).max(0.0));
                // Soft outer white halo.
                cr.set_source_rgba(1.0, 1.0, 1.0, 0.30 * opacity);
                cr.set_line_width(w + 2.0);
                cr.new_path();
                cr.move_to(x, top);
                cr.line_to(x, bottom);
                let _ = cr.stroke();

                // Crisp white capsule core.
                cr.set_source_rgba(1.0, 1.0, 1.0, 0.98 * opacity);
                cr.set_line_width(w);
                cr.new_path();
                cr.move_to(x, top);
                cr.line_to(x, bottom);
                let _ = cr.stroke();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_and_dnd_moods_require_no_continuous_frame_timer() {
        assert_eq!(PetMood::Idle.continuous_interval_ms(), None);
        assert_eq!(PetMood::Dnd.continuous_interval_ms(), None);
        assert_eq!(PetMood::Working.continuous_interval_ms(), Some(50));
        assert_eq!(PetMood::Approval.continuous_interval_ms(), Some(42));
        assert_eq!(PetMood::Recording.continuous_interval_ms(), Some(33));

        let mut anim = PetAnimState::default();
        assert!(!anim.needs_frame_timer());

        // Hover starts eye tracking, leaving settles back to 0fps idle.
        anim.hover_local = Some((PET_ANCHOR_X + 20.0, PET_ANCHOR_Y));
        assert!(anim.needs_frame_timer());
        for _ in 0..40 {
            anim.advance(33.0);
        }
        assert!(anim.eyes.x > 0.4);
        anim.hover_local = None;
        let mut still_running = true;
        for _ in 0..80 {
            still_running = anim.advance(33.0);
            if !still_running {
                break;
            }
        }
        assert!(!still_running, "eye spring should settle back to 0fps idle");
    }

    #[test]
    fn blink_finishes_within_duration_and_returns_to_0fps() {
        let mut anim = PetAnimState::default();
        anim.start_blink();
        assert!(anim.needs_frame_timer());
        anim.advance(80.0);
        assert!(anim.blink_closeness() > 0.9);
        anim.advance(100.0);
        assert_eq!(anim.blink_closeness(), 0.0);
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
    fn formats_unread_and_approval_badge_priority_and_caps() {
        assert_eq!(format_badge_text(0, 0), None);
        assert_eq!(format_badge_text(3, 0), Some(("3".into(), false)));
        assert_eq!(format_badge_text(99, 0), Some(("99".into(), false)));
        assert_eq!(format_badge_text(105, 0), Some(("99+".into(), false)));
        // Approval badge always takes precedence over ordinary unread count.
        assert_eq!(format_badge_text(5, 1), Some(("!1".into(), true)));
        assert_eq!(format_badge_text(0, 9), Some(("!9".into(), true)));
        assert_eq!(format_badge_text(12, 14), Some(("!9+".into(), true)));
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
        assert!(!anim.needs_frame_timer());

        anim.set_direct_voice_pending(true, false);
        assert_eq!(anim.effective_mood(), PetMood::Recording);
        assert!(anim.needs_frame_timer());
        assert_eq!(anim.effective_mood().continuous_interval_ms(), Some(33));

        // Transition into real Recording state from TSX takes over seamlessly.
        anim.set_state(PetMood::Recording, false, Some("#6A2CF0"), 0, 0);
        anim.set_voice(0.65, 1_800, false);
        assert!(!anim.direct_voice_pending);
        assert_eq!(anim.effective_mood(), PetMood::Recording);
        assert_eq!(anim.voice_elapsed_ms, 1_800);

        // Ending recording returns cleanly to 0fps idle.
        anim.set_state(PetMood::Idle, false, Some("#6A2CF0"), 0, 0);
        anim.set_voice(0.0, 0, false);
        assert_eq!(anim.effective_mood(), PetMood::Idle);
        assert!(!anim.needs_frame_timer());
    }

    #[test]
    fn formats_work_status_counts_and_visibility_across_recording_and_radial_sides() {
        assert_eq!(format_work_status_count(false, 4), ("–".into(), false));
        assert_eq!(format_work_status_count(true, 0), ("0".into(), false));
        assert_eq!(format_work_status_count(true, 2), ("2".into(), true));
        assert_eq!(format_work_status_count(true, 99), ("99".into(), true));
        assert_eq!(format_work_status_count(true, 120), ("99+".into(), true));

        // Visible during normal moods when radial menu is closed or fans to the left (right-snapped pet).
        assert!(work_status_buttons_visible(PetMood::Idle, false, RadialSide::Right));
        assert!(work_status_buttons_visible(PetMood::Working, true, RadialSide::Left));
        assert!(work_status_buttons_visible(PetMood::Approval, false, RadialSide::Left));
        assert!(work_status_buttons_visible(PetMood::Dnd, false, RadialSide::Right));

        // Hidden during active voice recording and while radial menu expands on the right side.
        assert!(!work_status_buttons_visible(PetMood::Recording, false, RadialSide::Left));
        assert!(!work_status_buttons_visible(PetMood::Idle, true, RadialSide::Right));

        let mut anim = PetAnimState::default();
        assert!(anim.work_status_visible());
        anim.work_status_suppressed_by_menu = true;
        assert!(!anim.work_status_visible());
        anim.work_status_suppressed_by_menu = false;
        anim.set_direct_voice_pending(true, false);
        assert!(!anim.work_status_visible());
        anim.set_direct_voice_pending(false, false);
        assert!(anim.work_status_visible());
    }
}
