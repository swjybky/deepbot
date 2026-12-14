//! Classic DeepBot jelly shark Cairo renderer, 8-mood expression animations, and critically
//! damped spring eye tracking.
//!
//! Frame scheduling is strictly demand-driven so `idle` and `dnd` moods wake up at ~0 fps.

use std::f64::consts::PI;

#[cfg(target_os = "linux")]
use gtk4::{cairo, pango, prelude::*};

use super::geometry::{
    BUBBLE_ARROW_SIZE, BubbleDirection, BubbleLayout, PET_ANCHOR_X, PET_ANCHOR_Y,
};
#[cfg(target_os = "linux")]
use super::PetBubbleRenderState;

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

#[derive(Debug, Clone)]
pub struct PetAnimState {
    pub mood: PetMood,
    pub dnd: bool,
    pub target_bot_rgb: Option<(f64, f64, f64)>,
    pub badge_count: u32,
    pub approval_badge_count: u32,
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
        if self.mood.continuous_interval_ms().is_some() {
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
    let opacity = if anim.mood == PetMood::Dnd || anim.dnd {
        0.72
    } else {
        1.0
    };

    // Mood motion offsets (body bounce / shake / tilt).
    let (mut dx, mut dy, mut tilt_rad) = (0.0, 0.0, 0.0);
    match anim.mood {
        PetMood::Recording => {
            tilt_rad = (sec * 5.0).sin() * 0.06;
            dy = (sec * 6.0).sin() * 1.5;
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
    match anim.mood {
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
            let pulse = 0.5 + 0.5 * (sec * 6.0).sin();
            cr.save().ok();
            cr.set_source_rgba(0.55, 0.32, 0.98, (0.42 - pulse * 0.2) * opacity);
            cr.set_line_width(3.2);
            cr.arc(cx, cy, 35.0 + pulse * 8.0, 0.0, 2.0 * PI);
            let _ = cr.stroke();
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
    cr.scale(unit, unit);
    cr.translate(-24.0, -25.0);

    // Base brand purple fill.
    build_jelly_shark_path(cr);
    cr.set_source_rgba(BRAND_PURPLE.0, BRAND_PURPLE.1, BRAND_PURPLE.2, opacity);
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

    // Crisp top-left rim light along silhouette edge.
    build_jelly_shark_path(cr);
    cr.set_source_rgba(1.0, 1.0, 1.0, 0.28 * opacity);
    cr.set_line_width(1.6);
    let _ = cr.stroke();
    cr.restore().ok();

    // 5. Eyes & mood expressions (in the 48x48 body coordinate space).
    draw_eyes(cr, anim, opacity);

    cr.restore().ok();

    // 6. Recognizing mood: three soft animated light dots above the fin.
    if anim.mood == PetMood::Recognizing {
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
    if let Some((r, g, b)) = anim.target_bot_rgb {
        let dot_x = cx - 22.0;
        let dot_y = cy + 25.0;
        cr.set_source_rgba(1.0, 1.0, 1.0, 0.92 * opacity);
        cr.arc(dot_x, dot_y, 5.4, 0.0, 2.0 * PI);
        let _ = cr.fill();
        cr.set_source_rgba(r, g, b, opacity);
        cr.arc(dot_x, dot_y, 3.8, 0.0, 2.0 * PI);
        let _ = cr.fill();
    }

    // 8. Top-right unread / approval badge pill (Section 3.3).
    if let Some((label, urgent)) = format_badge_text(anim.badge_count, anim.approval_badge_count) {
        draw_badge(widget, cr, cx + 26.0, cy - 26.0, &label, urgent, sec, opacity);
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
fn draw_badge(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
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
    let x = (center_x - w * 0.5).clamp(4.0, (widget.width() as f64 - w - 3.0).max(4.0));
    let y = (center_y - h * 0.5).clamp(3.0, (widget.height() as f64 - h - 3.0).max(3.0));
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

#[cfg(target_os = "linux")]
fn configure_body_layout(layout: &pango::Layout, max_width_px: i32) {
    layout.set_width(max_width_px.max(60) * pango::SCALE);
    layout.set_wrap(pango::WrapMode::WordChar);
    layout.set_ellipsize(pango::EllipsizeMode::End);
    layout.set_height(-2);
    layout.set_spacing(2 * pango::SCALE);
}

/// Measures the exact compact card height for a bubble before positioning/sizing its window.
#[cfg(target_os = "linux")]
pub fn measure_bubble_card_height(
    widget: &gtk4::DrawingArea,
    bubble: &PetBubbleRenderState,
    card_width: i32,
) -> i32 {
    let pad_x = 14;
    let body_layout = make_pango_layout(widget, &bubble.body, "Sans", 12.5);
    configure_body_layout(&body_layout, card_width - pad_x * 2);
    let (_, body_h) = body_layout.pixel_size();
    let header_h = 22;
    let top_pad = 11;
    let gap_header_body = 6;
    let bottom_pad = 12;
    let footer_h = if bubble.more_summary.as_deref().is_some_and(|s| !s.is_empty()) {
        28
    } else {
        0
    };
    (top_pad + header_h + gap_header_body + body_h.clamp(16, 42) + footer_h + bottom_pad).clamp(68, 132)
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
/// semantic kind tag (distinct amber-orange emphasis for approvals), 2-line ellipsized body,
/// optional merged multi-notification summary footer, and close button.
#[cfg(target_os = "linux")]
pub fn draw_bubble(
    widget: &gtk4::DrawingArea,
    cr: &cairo::Context,
    width: i32,
    height: i32,
    bubble: &PetBubbleRenderState,
    layout: &BubbleLayout,
    close_hovered: bool,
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

    // Crisp outer border (bold amber-orange for approvals, subtle red for failure, soft neutral otherwise).
    build_speech_bubble_path(cr, layout, radius);
    if is_approval {
        cr.set_source_rgba(0.918, 0.420, 0.060, 0.90);
        cr.set_line_width(1.8);
    } else if is_failed {
        cr.set_source_rgba(0.863, 0.180, 0.180, 0.50);
        cr.set_line_width(1.2);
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

    // 5. Body text (up to 2 wrapped lines with clean ellipsis truncation).
    let body_x = card_x + pad_left;
    let body_y = card_y + 37.0;
    let body_w = (card_w - pad_left - 14.0).max(80.0) as i32;
    let body_layout = make_pango_layout(widget, &bubble.body, "Sans", 12.5);
    configure_body_layout(&body_layout, body_w);
    let (_, body_h) = body_layout.pixel_size();
    cr.set_source_rgba(0.22, 0.22, 0.27, 0.96);
    cr.move_to(body_x, body_y);
    pangocairo::functions::show_layout(cr, &body_layout);

    // 6. Optional multi-notification merged summary footer.
    if let Some(summary) = bubble.more_summary.as_deref().filter(|s| !s.is_empty()) {
        let div_y = (body_y + body_h.clamp(16, 42) as f64 + 8.0)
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

#[cfg(target_os = "linux")]
fn draw_eyes(cr: &cairo::Context, anim: &PetAnimState, opacity: f64) {
    let look_x = anim.eyes.x;
    let look_y = anim.eyes.y;
    let gap = 6.2 * (1.0 - 0.18 * look_x.abs());
    let base_cy = 24.5 + look_y * 3.4;

    cr.set_line_cap(cairo::LineCap::Round);
    cr.set_line_join(cairo::LineJoin::Round);

    match anim.mood {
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
}
