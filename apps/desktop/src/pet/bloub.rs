//! Pure-Rust Bloub geometry engine, 8-mood + 2-idle expression mapper, and Cairo renderer
//! (`flat`, `sticker`, `matrix`) for the floating desktop pet.
//!
//! Geometry formulas (`optical_face`, `eye_contour_points`, dual tangent-plane `project_face`,
//! and concave `safe_radii` ray-clamping) mirror `@meowsora/bloub-core@3.0.0` verbatim so the
//! desktop pet matches NSH `BotAvatar` silhouettes, projected eyes, and materials 1-to-1.

use std::f64::consts::{PI, TAU};
use std::sync::OnceLock;

#[cfg(target_os = "linux")]
use gtk4::cairo;

use super::bloub_profiles::{PACKED_BLOUB_PROFILES, PROFILE_QUANT_SCALE, PROFILE_SAMPLES};
use super::PetAvatar;

/// Canonical Bloub design extent (`305 / 100`), matching `apps/desktop/ui/avatar/bloub-renderer.ts`.
pub const BLOUB_VIEW_EXTENT: f64 = 3.05;

/// Official Bloub 11-color light palette hexes that keep pure-white eyes in `flat` material.
const BLOUB_BUILTIN_LIGHT_RGB: [(u8, u8, u8); 11] = [
    (0x00, 0x00, 0x00), // ink
    (0xa1, 0x6c, 0x39), // brown
    (0xfb, 0x2c, 0x3f), // red
    (0xfe, 0x6a, 0x10), // orange
    (0xf6, 0x93, 0x12), // amber
    (0x13, 0xc1, 0x6f), // green
    (0x15, 0xb8, 0xa3), // turquoise
    (0x1e, 0x86, 0xfc), // blue
    (0x90, 0x5a, 0xfa), // purple
    (0xf9, 0x34, 0x98), // pink
    (0x95, 0x95, 0x95), // gray
];

/// Deep ink color used for print-ink sticker eyes and high-luminance custom flat bodies.
pub const BLOUB_INK_RGB: (f64, f64, f64) = (24.0 / 255.0, 20.0 / 255.0, 40.0 / 255.0);
/// Default Bloub sky-blue fallback matching `DEFAULT_BLOUB_COLOR` (`#1e86fc`).
pub const BLOUB_DEFAULT_RGB: (f64, f64, f64) = (0x1e as f64 / 255.0, 0x86 as f64 / 255.0, 0xfc as f64 / 255.0);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BloubShape {
    Circle = 0,
    Triangle = 1,
    Diamond = 2,
    Squircle = 3,
    Capsule = 4,
    Hexagon = 5,
    Pebble = 6,
    Cloud = 7,
    Droplet = 8,
    Ghost = 9,
    Spark = 10,
    Pentagon = 11,
    Octopus = 12,
    Flower = 13,
}

impl BloubShape {
    pub const ALL: [BloubShape; 14] = [
        BloubShape::Circle,
        BloubShape::Triangle,
        BloubShape::Diamond,
        BloubShape::Squircle,
        BloubShape::Capsule,
        BloubShape::Hexagon,
        BloubShape::Pebble,
        BloubShape::Cloud,
        BloubShape::Droplet,
        BloubShape::Ghost,
        BloubShape::Spark,
        BloubShape::Pentagon,
        BloubShape::Octopus,
        BloubShape::Flower,
    ];

    /// Parses any Bloub shape ID or legacy shark shape ID idempotently.
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim).unwrap_or("") {
            "circle" => BloubShape::Circle,
            "triangle" => BloubShape::Triangle,
            "diamond" | "torpedo" => BloubShape::Diamond,
            "squircle" | "block" => BloubShape::Squircle,
            "capsule" | "pill" => BloubShape::Capsule,
            "hexagon" | "hex" => BloubShape::Hexagon,
            "pebble" | "bean" => BloubShape::Pebble,
            "cloud" => BloubShape::Cloud,
            "droplet" | "drop" => BloubShape::Droplet,
            "ghost" | "wave" => BloubShape::Ghost,
            "spark" => BloubShape::Spark,
            "pentagon" => BloubShape::Pentagon,
            "octopus" | "jelly" => BloubShape::Octopus,
            "flower" => BloubShape::Flower,
            _ => BloubShape::Cloud,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BloubExpression {
    Natural,
    Focus,
    Curious,
    Unsure,
    Smile,
    Surprise,
    Concern,
    Firm,
    Drowsy,
}

impl BloubExpression {
    pub const ALL: [BloubExpression; 9] = [
        BloubExpression::Natural,
        BloubExpression::Focus,
        BloubExpression::Curious,
        BloubExpression::Unsure,
        BloubExpression::Smile,
        BloubExpression::Surprise,
        BloubExpression::Concern,
        BloubExpression::Firm,
        BloubExpression::Drowsy,
    ];

    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim).unwrap_or("") {
            "focus" => BloubExpression::Focus,
            "curious" => BloubExpression::Curious,
            "unsure" => BloubExpression::Unsure,
            "smile" => BloubExpression::Smile,
            "surprise" => BloubExpression::Surprise,
            "concern" => BloubExpression::Concern,
            "firm" => BloubExpression::Firm,
            "drowsy" => BloubExpression::Drowsy,
            _ => BloubExpression::Natural,
        }
    }

    /// Exact resting `BloubFace` preset matching `@meowsora/bloub-core@3.0.0` `EXPRESSIONS`.
    pub const fn face(self) -> BloubFace {
        match self {
            BloubExpression::Natural => BloubFace {
                gaze: HeadGaze { yaw: 12.0, pitch: 8.0, roll: -4.0 },
                gap: 0.535,
                eyes: [
                    EyeSpec::new(0.216, 0.453, 0.0, 0.0, 0.0, 0.0),
                    EyeSpec::new(0.216, 0.453, 0.0, 0.0, 0.0, 0.0),
                ],
            },
            BloubExpression::Focus => BloubFace {
                gaze: HeadGaze { yaw: 0.0, pitch: -5.0, roll: 0.0 },
                gap: 0.45,
                eyes: [
                    EyeSpec::new(0.245, 0.218, 0.0, 0.0, 0.005, 0.84),
                    EyeSpec::new(0.245, 0.218, 0.0, 0.0, 0.005, 0.84),
                ],
            },
            BloubExpression::Curious => BloubFace {
                gaze: HeadGaze { yaw: 11.0, pitch: 11.0, roll: -7.0 },
                gap: 0.605,
                eyes: [
                    EyeSpec::new(0.366, 0.51, 0.0, 0.0, 0.0, 0.66),
                    EyeSpec::new(0.195, 0.245, 0.0, 0.0, -0.055, 0.78),
                ],
            },
            BloubExpression::Unsure => BloubFace {
                gaze: HeadGaze { yaw: -5.0, pitch: 0.0, roll: 3.0 },
                gap: 0.584,
                eyes: [
                    EyeSpec::new(0.397, 0.142, -18.0, 0.0, -0.109, 0.0),
                    EyeSpec::new(0.244, 0.382, 0.0, 0.0, 0.058, 0.25),
                ],
            },
            BloubExpression::Smile => BloubFace {
                gaze: HeadGaze { yaw: 0.0, pitch: 3.0, roll: 0.0 },
                gap: 0.674,
                eyes: [
                    EyeSpec::new(0.478, 0.134, 0.0, 0.108, -0.072, 0.0),
                    EyeSpec::new(0.478, 0.134, 0.0, 0.108, -0.072, 0.0),
                ],
            },
            BloubExpression::Surprise => BloubFace {
                gaze: HeadGaze { yaw: 0.0, pitch: 3.0, roll: 0.0 },
                gap: 0.762,
                eyes: [
                    EyeSpec::new(0.422, 0.422, 0.0, 0.0, 0.04, 1.0),
                    EyeSpec::new(0.422, 0.422, 0.0, 0.0, 0.04, 1.0),
                ],
            },
            BloubExpression::Concern => BloubFace {
                gaze: HeadGaze { yaw: 0.0, pitch: -12.0, roll: 0.0 },
                gap: 0.588,
                eyes: [
                    EyeSpec::new(0.42, 0.15, -34.0, -0.022, 0.06, 0.0),
                    EyeSpec::new(0.42, 0.15, 34.0, -0.022, 0.06, 0.0),
                ],
            },
            BloubExpression::Firm => BloubFace {
                gaze: HeadGaze { yaw: 0.0, pitch: 1.0, roll: 0.0 },
                gap: 0.732,
                eyes: [
                    EyeSpec::new(0.422, 0.16, 33.0, 0.0, 0.03, 0.0),
                    EyeSpec::new(0.422, 0.16, -33.0, 0.0, 0.03, 0.0),
                ],
            },
            BloubExpression::Drowsy => BloubFace {
                gaze: HeadGaze { yaw: -5.0, pitch: -10.0, roll: 5.0 },
                gap: 0.644,
                eyes: [
                    EyeSpec::new(0.42, 0.144, 0.0, -0.05, 0.115, 0.0),
                    EyeSpec::new(0.42, 0.144, 0.0, -0.05, 0.115, 0.0),
                ],
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BloubMaterial {
    Flat,
    Sticker,
    Matrix,
}

impl BloubMaterial {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim).unwrap_or("") {
            "sticker" => BloubMaterial::Sticker,
            "matrix" => BloubMaterial::Matrix,
            _ => BloubMaterial::Flat,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BloubView {
    Auto,
    Center,
    Up,
    Side,
}

impl BloubView {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim).unwrap_or("") {
            "center" => BloubView::Center,
            "up" => BloubView::Up,
            "side" => BloubView::Side,
            _ => BloubView::Auto,
        }
    }

    pub const fn gaze_override(self) -> Option<HeadGaze> {
        match self {
            BloubView::Auto => None,
            BloubView::Center => Some(HeadGaze { yaw: 0.0, pitch: 0.0, roll: 0.0 }),
            BloubView::Up => Some(HeadGaze { yaw: 28.49, pitch: 28.62, roll: -13.0 }),
            BloubView::Side => Some(HeadGaze { yaw: -30.0, pitch: 3.0, roll: 4.0 }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BloubAppearance {
    pub shape: BloubShape,
    pub expression: BloubExpression,
    pub material: BloubMaterial,
    pub view: BloubView,
}

impl Default for BloubAppearance {
    fn default() -> Self {
        Self {
            shape: BloubShape::Cloud,
            expression: BloubExpression::Natural,
            material: BloubMaterial::Flat,
            view: BloubView::Auto,
        }
    }
}

impl BloubAppearance {
    pub fn from_pet_avatar(avatar: Option<&PetAvatar>) -> Self {
        let Some(a) = avatar else {
            return Self::default();
        };
        Self {
            shape: BloubShape::parse(Some(&a.shape)),
            expression: BloubExpression::parse(Some(&a.expression)),
            material: BloubMaterial::parse(Some(&a.material)),
            view: BloubView::parse(Some(&a.view)),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HeadGaze {
    pub yaw: f64,
    pub pitch: f64,
    pub roll: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EyeSpec {
    pub width: f64,
    pub height: f64,
    pub tilt: f64,
    pub bend: f64,
    pub dy: f64,
    pub oval: f64,
    pub open: f64,
}

impl EyeSpec {
    pub const fn new(width: f64, height: f64, tilt: f64, bend: f64, dy: f64, oval: f64) -> Self {
        Self {
            width,
            height,
            tilt,
            bend,
            dy,
            oval,
            open: 1.0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BloubFace {
    pub gaze: HeadGaze,
    pub gap: f64,
    pub eyes: [EyeSpec; 2],
}

#[derive(Debug, Clone)]
pub struct BloubProfile {
    pub radii: [f64; PROFILE_SAMPLES],
    pub safe_radii: [f64; PROFILE_SAMPLES],
    pub face_y: f64,
    pub travel: (f64, f64),
    pub zoom: f64,
    pub shift_y: f64,
}

impl BloubProfile {
    pub fn sample_radius(&self, angle_rad: f64) -> f64 {
        sample_polar(&self.radii, angle_rad)
    }

    pub fn sample_safe_radius(&self, angle_rad: f64) -> f64 {
        sample_polar(&self.safe_radii, angle_rad)
    }

    /// Average horizontal radius along the cheek equator (angles `0` and `π`), used to seat
    /// listening headphones flush against any of the 14 Bloub silhouettes.
    pub fn side_radius(&self) -> f64 {
        0.5 * (self.sample_radius(0.0) + self.sample_radius(PI))
    }
}

fn sample_polar(arr: &[f64; PROFILE_SAMPLES], angle_rad: f64) -> f64 {
    let norm = (angle_rad / TAU).rem_euclid(1.0) * PROFILE_SAMPLES as f64;
    let i0 = (norm.floor() as usize) % PROFILE_SAMPLES;
    let i1 = (i0 + 1) % PROFILE_SAMPLES;
    let t = norm - norm.floor();
    arr[i0] + (arr[i1] - arr[i0]) * t
}

fn decode_b64_u16(b64: &str) -> Vec<u16> {
    let val = |b: u8| -> u32 {
        match b {
            b'A'..=b'Z' => (b - b'A') as u32,
            b'a'..=b'z' => (b - b'a' + 26) as u32,
            b'0'..=b'9' => (b - b'0' + 52) as u32,
            b'+' => 62,
            b'/' => 63,
            _ => 0,
        }
    };
    let bytes = b64.as_bytes();
    let pad = if bytes.ends_with(b"==") {
        2
    } else if bytes.ends_with(b"=") {
        1
    } else {
        0
    };
    let out_len = ((bytes.len() * 3) >> 2).saturating_sub(pad);
    let mut raw = Vec::with_capacity(out_len);
    for chunk in bytes.chunks(4) {
        if chunk.len() < 4 {
            break;
        }
        let n = (val(chunk[0]) << 18)
            | (val(chunk[1]) << 12)
            | (val(chunk[2]) << 6)
            | val(chunk[3]);
        if raw.len() < out_len {
            raw.push(((n >> 16) & 0xff) as u8);
        }
        if raw.len() < out_len {
            raw.push(((n >> 8) & 0xff) as u8);
        }
        if raw.len() < out_len {
            raw.push((n & 0xff) as u8);
        }
    }
    raw.chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect()
}

pub fn bloub_profile(shape: BloubShape) -> &'static BloubProfile {
    static PROFILES: OnceLock<Vec<BloubProfile>> = OnceLock::new();
    let all = PROFILES.get_or_init(|| {
        PACKED_BLOUB_PROFILES
            .iter()
            .map(|packed| {
                let words = decode_b64_u16(packed.b64);
                let mut radii = [1.0; PROFILE_SAMPLES];
                let mut safe_radii = [0.798; PROFILE_SAMPLES];
                for i in 0..PROFILE_SAMPLES {
                    if let Some(&w) = words.get(i) {
                        radii[i] = f64::from(w) / PROFILE_QUANT_SCALE;
                    }
                    if let Some(&w) = words.get(PROFILE_SAMPLES + i) {
                        safe_radii[i] = f64::from(w) / PROFILE_QUANT_SCALE;
                    }
                }
                BloubProfile {
                    radii,
                    safe_radii,
                    face_y: packed.face_y,
                    travel: packed.travel,
                    zoom: packed.zoom,
                    shift_y: packed.shift_y,
                }
            })
            .collect()
    });
    &all[shape as usize]
}

#[inline]
fn lerp(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}

#[inline]
fn smootherstep(v: f64, lo: f64, hi: f64) -> f64 {
    if hi <= lo {
        return if v >= hi { 1.0 } else { 0.0 };
    }
    let o = ((v - lo) / (hi - lo)).clamp(0.0, 1.0);
    let i = o.min(1.0 - o);
    let r = i * i * i * (10.0 + i * (6.0 * i - 15.0));
    if o <= 0.5 {
        r
    } else {
        1.0 - r
    }
}

/// Small-size optical eye enlargement matching `@meowsora/bloub-core` `opticalFace`.
pub fn optical_face(face: BloubFace, size_px: f64) -> BloubFace {
    let size = size_px.max(12.0);
    let n = 1.0 / (1.0 + (size / 80.0).powf(2.2));
    let o = n * 0.24;
    let adjust = |c: EyeSpec| -> EyeSpec {
        let u = c.width;
        let p = c.height;
        let d = c.bend;
        let f = u.min(p);
        let h = f * n * 0.24 * (1.0 - smootherstep(f, 0.185, 0.4));
        let m = 1.0 - smootherstep(u - p, 0.0, 0.5);
        let b = 1.0 + o * m;
        let nw = u * b + h * m;
        let l = smootherstep(u - p, 0.0, 0.25) * smootherstep(d.abs(), 0.0, 0.04);
        let g = p * (1.0 + o) + h * (1.0 - 0.38 * l);
        let r = (u - p).max(0.0);
        let k = lerp(nw, g + r, l);
        EyeSpec {
            width: k,
            height: g,
            bend: d * lerp(b, 1.0, l),
            ..c
        }
    };
    let e0 = adjust(face.eyes[0]);
    let e1 = adjust(face.eyes[1]);
    let delta_w = e0.width + e1.width - face.eyes[0].width - face.eyes[1].width;
    BloubFace {
        gaze: face.gaze,
        gap: (face.gap + 0.6 * delta_w * 0.5).min(2.0),
        eyes: [e0, e1],
    }
}

fn sample_cubic_chain(ctrl: &[(f64, f64)], steps_per_seg: usize) -> Vec<(f64, f64)> {
    let segs = ctrl.len().saturating_sub(1) / 3;
    let mut pts = Vec::with_capacity(segs * steps_per_seg);
    for seg in 0..segs {
        let idx = seg * 3;
        let p0 = ctrl[idx];
        let p1 = ctrl[idx + 1];
        let p2 = ctrl[idx + 2];
        let p3 = ctrl[idx + 3];
        for s in 0..steps_per_seg {
            let u = s as f64 / steps_per_seg as f64;
            let inv = 1.0 - u;
            let b0 = inv * inv * inv;
            let b1 = 3.0 * u * inv * inv;
            let b2 = 3.0 * u * u * inv;
            let b3 = u * u * u;
            pts.push((
                b0 * p0.0 + b1 * p1.0 + b2 * p2.0 + b3 * p3.0,
                b0 * p0.1 + b1 * p1.1 + b2 * p2.1 + b3 * p3.1,
            ));
        }
    }
    pts
}

fn eye_contour_points(eye: EyeSpec) -> Vec<(f64, f64)> {
    let w = eye.width.max(1e-4);
    let h = eye.height.max(1e-4);
    let oval = eye.oval.clamp(0.0, 1.0);
    let steps = 8;

    if (w - h).abs() < 1e-5 || oval > 0.999 {
        let rx = w * 0.5;
        let ry = h * 0.5;
        let se = (4.0 / 3.0) * (PI / 16.0).tan();
        let pt = |ang: f64, dir: f64| -> (f64, f64) {
            (
                rx * (ang.sin() + dir * se * ang.cos()),
                ry * (-ang.cos() + dir * se * ang.sin()),
            )
        };
        let mut ctrl = Vec::with_capacity(25);
        ctrl.push(pt(0.0, 0.0));
        for i in 0..8 {
            let a0 = i as f64 * (PI / 4.0);
            let a1 = a0 + (PI / 4.0);
            ctrl.push(pt(a0, 1.0));
            ctrl.push(pt(a1, -1.0));
            ctrl.push(pt(a1, 0.0));
        }
        return sample_cubic_chain(&ctrl, steps);
    }

    let vertical = h > w;
    let r = w.max(h);
    let s = w.min(h) * 0.5;
    let a = ((r * 0.5 - s) * (1.0 - oval)).max(1e-6);
    let c = r / (2.0 * (a + s));
    let max_bend = if vertical {
        0.0
    } else {
        (a * 0.91).min(a * a / (2.15 * s))
    };
    let p = eye.bend.clamp(-max_bend, max_bend);
    let d = 2.0 * (p / a).atan();
    let sin_d = d.sin();
    let cos_d = d.cos();
    let m = (4.0 / 3.0) * (d * 0.25).tan();
    let b = if p.abs() < 1e-8 {
        a / 3.0
    } else {
        m * (a * a + p * p) / (2.0 * p)
    };
    let n_ctrl = b + m * s;
    let l_ctrl = b - m * s;
    let g = |lx: f64, ly: f64| -> (f64, f64) {
        (a + lx * cos_d + ly * sin_d, p * 0.5 + lx * sin_d - ly * cos_d)
    };
    let qn = (4.0 / 3.0) * (PI / 8.0).tan();
    let r_cap = s * qn;

    let half = [
        (0.0, -p * 0.5 - s),
        (n_ctrl, -p * 0.5 - s),
        g(-n_ctrl, s),
        g(0.0, s),
        g(r_cap, s),
        g(s, r_cap),
        g(s, 0.0),
        g(s, -r_cap),
        g(r_cap, -s),
        g(0.0, -s),
        g(-l_ctrl, -s),
        (l_ctrl, -p * 0.5 + s),
        (0.0, -p * 0.5 + s),
    ];
    let mut ctrl = Vec::with_capacity(25);
    for &(px, py) in &half {
        ctrl.push(if vertical { (-py, px * c) } else { (px * c, py) });
    }
    for &(px, py) in half[..half.len() - 1].iter().rev() {
        let mx = -px;
        ctrl.push(if vertical { (-py, mx * c) } else { (mx * c, py) });
    }
    sample_cubic_chain(&ctrl, steps)
}

#[derive(Debug, Clone)]
pub struct ProjectedEye {
    pub points: Vec<(f64, f64)>,
}

/// Projects both eyes onto Bloub's dual tangent planes and clamps them inside `min(radii, safe_radii)`
/// so concave silhouettes (`octopus`, `flower`, `spark`, `cloud`, `ghost`, `triangle`, `droplet`)
/// never clip or overflow eyes under any gaze or mood.
pub fn project_face(face: BloubFace, profile: &BloubProfile, size_px: f64) -> [ProjectedEye; 2] {
    let face = optical_face(face, size_px);
    const PROJECTION_WEIGHT: f64 = 0.68;
    const AE: f64 = 1.0 - PROJECTION_WEIGHT;
    const Q0: f64 = 0.964;
    const UE: f64 = 0.265;
    const MIN_GAP: f64 = 0.18;
    const SAFE_EPS: f64 = 1.0 - 1e-6;

    let yaw = face.gaze.yaw.to_radians();
    let pitch = face.gaze.pitch.to_radians();
    let roll = face.gaze.roll.to_radians();
    let (sin_y, cos_y) = yaw.sin_cos();
    let (sin_p, cos_p) = pitch.sin_cos();
    let (sin_r, cos_r) = roll.sin_cos();

    let d = cos_y * cos_r + sin_y * sin_p * sin_r;
    let f = cos_p * sin_r;
    let h = (sin_y * sin_p * cos_r - cos_y * sin_r) * PROJECTION_WEIGHT;
    let m = PROJECTION_WEIGHT * cos_p * cos_r + AE;

    let build_eye = |spec: EyeSpec, side: f64| -> (Vec<(f64, f64)>, f64, f64) {
        let big_m = PROJECTION_WEIGHT * (d * Q0 - side * sin_y * cos_p * UE) + AE * Q0;
        let big_e = PROJECTION_WEIGHT * (f * Q0 + side * sin_p * UE);
        let (sin_t, cos_t) = spec.tilt.to_radians().sin_cos();
        let t0 = big_m * cos_t + h * sin_t;
        let t1 = big_e * cos_t + m * sin_t;
        let open = spec.open.clamp(0.05, 1.0);
        let t2 = (h * cos_t - big_m * sin_t) * open;
        let t3 = (m * cos_t - big_e * sin_t) * open;

        let mut inner = f64::NEG_INFINITY;
        let pts = eye_contour_points(spec)
            .into_iter()
            .map(|(cx, cy)| {
                let ox = t0 * cx + t2 * cy;
                let oy = t1 * cx + t3 * cy;
                inner = inner.max(-side * ox);
                (ox, oy)
            })
            .collect();
        let y_off = spec.dy + side * face.gap * f * 0.5;
        (pts, inner, y_off)
    };

    let (left_pts, left_inner, left_y) = build_eye(face.eyes[0], -1.0);
    let (right_pts, right_inner, right_y) = build_eye(face.eyes[1], 1.0);

    let half_sep = (d * face.gap).max(left_inner + right_inner + MIN_GAP) * 0.5;
    let dx = sin_y * cos_p * profile.travel.0;
    let dy = -sin_p * profile.travel.1;

    let raw = [(-half_sep, left_y, left_pts), (half_sep, right_y, right_pts)];

    let mut fit_scale = 1.0_f64;
    for (ex, ey, pts) in &raw {
        for &(px, py) in pts {
            let x = dx + ex + px;
            let y = profile.face_y + dy + ey + py;
            let angle = y.atan2(x);
            let limit = profile.sample_safe_radius(angle).min(profile.sample_radius(angle));
            if limit <= 0.0 {
                fit_scale = 0.0;
                break;
            }
            let dist = x.hypot(y);
            if dist > 0.0 {
                fit_scale = fit_scale.min(limit * SAFE_EPS / dist);
            }
        }
    }

    let mut out = Vec::with_capacity(2);
    for (ex, ey, pts) in raw {
        let ux = (dx + ex) * fit_scale;
        let uy = (profile.face_y + dy + ey) * fit_scale;
        let mapped = pts
            .into_iter()
            .map(|(px, py)| (ux + fit_scale * px, uy + fit_scale * py))
            .collect();
        out.push(ProjectedEye {
            points: mapped,
        });
    }
    let [e0, e1]: [ProjectedEye; 2] = out.try_into().expect("exactly 2 projected eyes");
    [e0, e1]
}

fn srgb_relative_luminance((r, g, b): (f64, f64, f64)) -> f64 {
    let linear = |x: f64| -> f64 {
        let x = x.clamp(0.0, 1.0);
        if x <= 0.04045 {
            x / 12.92
        } else {
            ((x + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

/// High-contrast Bloub eye color matching `apps/desktop/ui/avatar/bloub-renderer.ts`:
/// built-in Bloub light palette swatches always keep crisp white eyes (except pure white),
/// while custom hexes above relative luminance `0.58` switch to deep ink `#181428`.
pub fn bloub_eye_color((r, g, b): (f64, f64, f64)) -> (f64, f64, f64) {
    let ru = (r.clamp(0.0, 1.0) * 255.0).round() as u8;
    let gu = (g.clamp(0.0, 1.0) * 255.0).round() as u8;
    let bu = (b.clamp(0.0, 1.0) * 255.0).round() as u8;
    if ru == 255 && gu == 255 && bu == 255 {
        return BLOUB_INK_RGB;
    }
    if BLOUB_BUILTIN_LIGHT_RGB.contains(&(ru, gu, bu)) {
        return (1.0, 1.0, 1.0);
    }
    if srgb_relative_luminance((r, g, b)) > 0.58 {
        BLOUB_INK_RGB
    } else {
        (1.0, 1.0, 1.0)
    }
}

fn mix_rgb(a: (f64, f64, f64), b: (f64, f64, f64), ratio: f64) -> (f64, f64, f64) {
    let t = ratio.clamp(0.0, 1.0);
    (
        a.0 * (1.0 - t) + b.0 * t,
        a.1 * (1.0 - t) + b.1 * t,
        a.2 * (1.0 - t) + b.2 * t,
    )
}

#[cfg(target_os = "linux")]
fn trace_radii_path(cr: &cairo::Context, radii: &[f64; PROFILE_SAMPLES], scale_r: f64, step: usize) {
    cr.new_path();
    let mut i = 0;
    while i < PROFILE_SAMPLES {
        let a = (i as f64 / PROFILE_SAMPLES as f64) * TAU;
        let r = radii[i] * scale_r;
        let x = a.cos() * r;
        let y = a.sin() * r;
        if i == 0 {
            cr.move_to(x, y);
        } else {
            cr.line_to(x, y);
        }
        i += step;
    }
    cr.close_path();
}

#[cfg(target_os = "linux")]
fn trace_eye_path(cr: &cairo::Context, points: &[(f64, f64)]) {
    let Some(&(x0, y0)) = points.first() else {
        return;
    };
    if points.len() < 3 {
        return;
    }
    cr.new_path();
    cr.move_to(x0, y0);
    for &(x, y) in &points[1..] {
        cr.line_to(x, y);
    }
    cr.close_path();
}

#[cfg(target_os = "linux")]
fn trace_four_star(cr: &cairo::Context, x: f64, y: f64, r: f64) {
    let c = r * 0.16;
    let quad_to = |cr: &cairo::Context, cx: f64, cy: f64, ex: f64, ey: f64| {
        let (x0, y0) = cr.current_point().unwrap_or((cx, cy));
        cr.curve_to(
            (x0 + 2.0 * cx) / 3.0,
            (y0 + 2.0 * cy) / 3.0,
            (ex + 2.0 * cx) / 3.0,
            (ey + 2.0 * cy) / 3.0,
            ex,
            ey,
        );
    };
    cr.new_path();
    cr.move_to(x, y - r);
    quad_to(cr, x + c, y - c, x + r, y);
    quad_to(cr, x + c, y + c, x, y + r);
    quad_to(cr, x - c, y + c, x - r, y);
    quad_to(cr, x - c, y - c, x, y - r);
    cr.close_path();
}

#[cfg(target_os = "linux")]
#[allow(clippy::too_many_arguments)]
pub fn draw_bloub_character(
    cr: &cairo::Context,
    appearance: BloubAppearance,
    face: BloubFace,
    body_rgb: (f64, f64, f64),
    size_px: f64,
    now_sec: f64,
    opacity: f64,
    recording_rim: Option<(f64, f64, f64, f64)>,
) {
    let profile = bloub_profile(appearance.shape);
    let eyes = project_face(face, profile, size_px);
    let extent = match appearance.material {
        BloubMaterial::Sticker => BLOUB_VIEW_EXTENT * 1.07,
        _ => BLOUB_VIEW_EXTENT,
    };
    let scale = (size_px / extent) * profile.zoom;
    let step = if size_px <= 44.0 { 4 } else { 2 };

    cr.push_group();
    cr.save().ok();
    cr.translate(0.0, profile.shift_y * scale);
    cr.scale(scale, scale);

    // Optional outer recording halo rim painted cleanly behind the silhouette.
    if let Some((rr, rg, rb, ra)) = recording_rim {
        let rim_scale = match appearance.material {
            BloubMaterial::Sticker => 1.11,
            BloubMaterial::Matrix => 1.04,
            BloubMaterial::Flat => 1.0,
        };
        trace_radii_path(cr, &profile.radii, rim_scale, step);
        cr.set_source_rgba(rr, rg, rb, ra);
        cr.set_line_width(4.2 / scale);
        cr.set_line_join(cairo::LineJoin::Round);
        let _ = cr.stroke();
    }

    match appearance.material {
        BloubMaterial::Sticker => {
            let paper_scale = 1.11;

            // Soft sticker drop shadow.
            cr.save().ok();
            cr.translate(0.0, 1.4 / scale);
            trace_radii_path(cr, &profile.radii, paper_scale, step);
            cr.set_source_rgba(28.0 / 255.0, 16.0 / 255.0, 60.0 / 255.0, 0.22);
            let _ = cr.fill();
            cr.restore().ok();

            // White die-cut sticker paper border + subtle hairline edge.
            trace_radii_path(cr, &profile.radii, paper_scale, step);
            cr.set_source_rgb(1.0, 1.0, 1.0);
            let _ = cr.fill_preserve();
            cr.set_source_rgba(180.0 / 255.0, 175.0 / 255.0, 200.0 / 255.0, 0.70);
            cr.set_line_width((0.9 / scale).max(0.016));
            let _ = cr.stroke();

            // Iridescent holographic foil clipped to the Bloub silhouette.
            cr.save().ok();
            trace_radii_path(cr, &profile.radii, 1.0, step);
            cr.clip();

            let drift = (now_sec * 1.1).sin() * 0.28;
            let chroma = body_rgb.0.max(body_rgb.1).max(body_rgb.2)
                - body_rgb.0.min(body_rgb.1).min(body_rgb.2);
            let grad = cairo::LinearGradient::new(-1.1 + drift, -1.1, 1.1 + drift, 1.1);
            if chroma < 22.0 / 255.0 {
                grad.add_color_stop_rgb(0.0, 1.0, 209.0 / 255.0, 234.0 / 255.0);
                grad.add_color_stop_rgb(0.28, 212.0 / 255.0, 198.0 / 255.0, 1.0);
                grad.add_color_stop_rgb(0.55, 167.0 / 255.0, 230.0 / 255.0, 1.0);
                grad.add_color_stop_rgb(0.80, 181.0 / 255.0, 1.0, 233.0 / 255.0);
                grad.add_color_stop_rgb(1.0, 1.0, 231.0 / 255.0, 173.0 / 255.0);
            } else {
                let c0 = mix_rgb(body_rgb, (1.0, 196.0 / 255.0, 232.0 / 255.0), 0.42);
                let c1 = mix_rgb(body_rgb, (1.0, 1.0, 1.0), 0.14);
                let c2 = mix_rgb(body_rgb, (160.0 / 255.0, 236.0 / 255.0, 1.0), 0.34);
                let c3 = mix_rgb(body_rgb, (1.0, 234.0 / 255.0, 175.0 / 255.0), 0.36);
                grad.add_color_stop_rgb(0.0, c0.0, c0.1, c0.2);
                grad.add_color_stop_rgb(0.45, c1.0, c1.1, c1.2);
                grad.add_color_stop_rgb(0.75, c2.0, c2.1, c2.2);
                grad.add_color_stop_rgb(1.0, c3.0, c3.1, c3.2);
            }
            let _ = cr.set_source(&grad);
            cr.rectangle(-1.6, -1.6, 3.2, 3.2);
            let _ = cr.fill();

            // Animated diagonal foil gloss band.
            let sheen_x = -0.65 + (now_sec * 1.05).sin() * 0.55;
            let sheen = cairo::LinearGradient::new(sheen_x - 0.35, -1.2, sheen_x + 0.35, 1.2);
            sheen.add_color_stop_rgba(0.0, 1.0, 1.0, 1.0, 0.0);
            sheen.add_color_stop_rgba(0.45, 1.0, 1.0, 1.0, 0.40);
            sheen.add_color_stop_rgba(0.55, 1.0, 1.0, 1.0, 0.50);
            sheen.add_color_stop_rgba(1.0, 1.0, 1.0, 1.0, 0.0);
            let _ = cr.set_source(&sheen);
            cr.rectangle(-1.6, -1.6, 3.2, 3.2);
            let _ = cr.fill();

            // Mini four-point sticker stars.
            if size_px >= 36.0 {
                let pulse = 1.0 + 0.06 * (now_sec * 2.2).sin();
                for (sx, sy, sr) in [
                    (-0.48, -0.44, 0.105 * pulse),
                    (0.08, 0.56, 0.08 * pulse),
                ] {
                    trace_four_star(cr, sx, sy, sr);
                    cr.set_source_rgb(1.0, 1.0, 1.0);
                    let _ = cr.fill_preserve();
                    cr.set_source_rgb(BLOUB_INK_RGB.0, BLOUB_INK_RGB.1, BLOUB_INK_RGB.2);
                    cr.set_line_width((0.75 / scale).max(0.015));
                    let _ = cr.stroke();
                }
            }

            // Deep print-ink projected Bloub eyes.
            cr.set_source_rgb(BLOUB_INK_RGB.0, BLOUB_INK_RGB.1, BLOUB_INK_RGB.2);
            for eye in &eyes {
                trace_eye_path(cr, &eye.points);
                let _ = cr.fill();
            }
            cr.restore().ok();

            // Crisp print-ink contour.
            trace_radii_path(cr, &profile.radii, 1.0, step);
            cr.set_source_rgb(30.0 / 255.0, 26.0 / 255.0, 46.0 / 255.0);
            cr.set_line_width((0.95 / scale).max(0.024));
            let _ = cr.stroke();

            // Subtle peeled sticker corner at bottom-right.
            if size_px >= 40.0 {
                cr.save().ok();
                trace_radii_path(cr, &profile.radii, paper_scale, step);
                cr.clip();

                cr.new_path();
                cr.move_to(0.46, 1.06);
                cr.line_to(1.06, 0.46);
                cr.line_to(1.14, 1.14);
                cr.close_path();
                cr.set_source_rgba(24.0 / 255.0, 18.0 / 255.0, 44.0 / 255.0, 0.13);
                let _ = cr.fill();

                let peel = cairo::LinearGradient::new(0.48, 0.48, 0.96, 0.96);
                peel.add_color_stop_rgb(0.0, 1.0, 1.0, 1.0);
                peel.add_color_stop_rgb(0.55, 236.0 / 255.0, 231.0 / 255.0, 251.0 / 255.0);
                peel.add_color_stop_rgb(1.0, 201.0 / 255.0, 192.0 / 255.0, 232.0 / 255.0);
                cr.new_path();
                cr.move_to(0.48, 0.95);
                cr.curve_to(0.533, 0.717, 0.690, 0.560, 0.95, 0.48);
                cr.curve_to(0.823, 0.693, 0.667, 0.850, 0.48, 0.95);
                cr.close_path();
                let _ = cr.set_source(&peel);
                let _ = cr.fill_preserve();
                cr.set_source_rgba(130.0 / 255.0, 120.0 / 255.0, 165.0 / 255.0, 0.55);
                cr.set_line_width((0.65 / scale).max(0.014));
                let _ = cr.stroke();
                cr.restore().ok();
            }
        }
        BloubMaterial::Matrix => {
            let chroma = body_rgb.0.max(body_rgb.1).max(body_rgb.2)
                - body_rgb.0.min(body_rgb.1).min(body_rgb.2);
            let is_achromatic = chroma < 20.0 / 255.0;
            let led_rgb = if is_achromatic {
                (79.0 / 255.0, 242.0 / 255.0, 218.0 / 255.0)
            } else {
                mix_rgb(body_rgb, (1.0, 1.0, 1.0), 0.28)
            };
            let glow_rgb = if is_achromatic { led_rgb } else { body_rgb };

            // Soft drop shadow + machined metallic outer bezel.
            cr.save().ok();
            cr.translate(0.0, 1.2 / scale);
            trace_radii_path(cr, &profile.radii, 1.04, step);
            cr.set_source_rgba(0.0, 0.0, 0.0, 0.24);
            let _ = cr.fill();
            cr.restore().ok();

            trace_radii_path(cr, &profile.radii, 1.04, step);
            let rim_grad = cairo::LinearGradient::new(-1.0, -1.0, 1.0, 1.0);
            rim_grad.add_color_stop_rgb(0.0, 118.0 / 255.0, 123.0 / 255.0, 140.0 / 255.0);
            rim_grad.add_color_stop_rgb(0.45, 44.0 / 255.0, 48.0 / 255.0, 61.0 / 255.0);
            rim_grad.add_color_stop_rgb(1.0, 88.0 / 255.0, 94.0 / 255.0, 112.0 / 255.0);
            let _ = cr.set_source(&rim_grad);
            let _ = cr.fill();

            // Inner dark graphite LED screen.
            cr.save().ok();
            trace_radii_path(cr, &profile.radii, 0.96, step);
            cr.clip();

            let bg_grad = cairo::LinearGradient::new(-1.0, -1.0, 1.0, 1.0);
            bg_grad.add_color_stop_rgb(0.0, 25.0 / 255.0, 30.0 / 255.0, 40.0 / 255.0);
            bg_grad.add_color_stop_rgb(0.5, 13.0 / 255.0, 16.0 / 255.0, 23.0 / 255.0);
            bg_grad.add_color_stop_rgb(1.0, 20.0 / 255.0, 24.0 / 255.0, 34.0 / 255.0);
            let _ = cr.set_source(&bg_grad);
            cr.rectangle(-1.6, -1.6, 3.2, 3.2);
            let _ = cr.fill();

            let pitch = if size_px >= 90.0 {
                0.088
            } else if size_px >= 44.0 {
                0.112
            } else {
                0.15
            };
            if size_px >= 34.0 {
                let dot_r = pitch * 0.27;
                cr.set_source_rgba(1.0, 1.0, 1.0, 0.07);
                let mut gx = -1.05;
                while gx <= 1.05 {
                    let mut gy = -1.05;
                    while gy <= 1.05 {
                        cr.new_sub_path();
                        cr.arc(gx, gy, dot_r, 0.0, TAU);
                        gy += pitch;
                    }
                    gx += pitch;
                }
                let _ = cr.fill();
            }

            if size_px < 34.0 {
                cr.set_source_rgb(led_rgb.0, led_rgb.1, led_rgb.2);
                for eye in &eyes {
                    trace_eye_path(cr, &eye.points);
                    let _ = cr.fill();
                }
            } else {
                // Soft LED bloom behind the diode eyes.
                for (lw, alpha) in [(0.14, 0.18), (0.07, 0.34)] {
                    cr.set_source_rgba(glow_rgb.0, glow_rgb.1, glow_rgb.2, alpha);
                    cr.set_line_width(lw);
                    cr.set_line_join(cairo::LineJoin::Round);
                    for eye in &eyes {
                        trace_eye_path(cr, &eye.points);
                        let _ = cr.stroke_preserve();
                        let _ = cr.fill();
                    }
                }

                // Bright clipped LED diode matrix inside projected eye silhouettes.
                cr.save().ok();
                cr.new_path();
                for eye in &eyes {
                    if let Some(&(x0, y0)) = eye.points.first()
                        && eye.points.len() >= 3
                    {
                        cr.move_to(x0, y0);
                        for &(x, y) in &eye.points[1..] {
                            cr.line_to(x, y);
                        }
                        cr.close_path();
                    }
                }
                cr.clip();
                cr.set_source_rgb(led_rgb.0, led_rgb.1, led_rgb.2);
                let diode_r = pitch * 0.36;
                let mut gx = -1.0;
                while gx <= 1.0 {
                    let mut gy = -1.0;
                    while gy <= 1.0 {
                        cr.new_sub_path();
                        cr.arc(gx, gy, diode_r, 0.0, TAU);
                        gy += pitch;
                    }
                    gx += pitch;
                }
                let _ = cr.fill();
                cr.restore().ok();
            }

            // Subtle glass panel diagonal reflection.
            let refl = cairo::LinearGradient::new(-1.1, -1.1, 0.4, 0.4);
            refl.add_color_stop_rgba(0.0, 1.0, 1.0, 1.0, 0.15);
            refl.add_color_stop_rgba(0.45, 1.0, 1.0, 1.0, 0.03);
            refl.add_color_stop_rgba(1.0, 1.0, 1.0, 1.0, 0.0);
            let _ = cr.set_source(&refl);
            cr.rectangle(-1.6, -1.6, 3.2, 3.2);
            let _ = cr.fill();
            cr.restore().ok();
        }
        BloubMaterial::Flat => {
            // Pure Bloub flat silhouette + subtle edge definition for bright/white wallpapers.
            trace_radii_path(cr, &profile.radii, 1.0, step);
            cr.set_source_rgb(body_rgb.0, body_rgb.1, body_rgb.2);
            let _ = cr.fill();

            // Crisp projected geometric Bloub eyes.
            let eye_rgb = bloub_eye_color(body_rgb);
            cr.set_source_rgb(eye_rgb.0, eye_rgb.1, eye_rgb.2);
            for eye in &eyes {
                trace_eye_path(cr, &eye.points);
                let _ = cr.fill();
            }
        }
    }

    cr.restore().ok();
    let _ = cr.pop_group_to_source();
    let _ = cr.paint_with_alpha(opacity);
}

/// Compact Bloub silhouette badge for the radial menu's Bot picker rows (`radius` ≈ 5.5 px).
#[cfg(target_os = "linux")]
pub fn draw_mini_bloub_icon(
    cr: &cairo::Context,
    cx: f64,
    cy: f64,
    radius: f64,
    appearance: BloubAppearance,
    body_rgb: (f64, f64, f64),
    opacity: f64,
) {
    let profile = bloub_profile(appearance.shape);
    cr.save().ok();
    cr.translate(cx, cy);
    cr.scale(radius, radius);

    match appearance.material {
        BloubMaterial::Sticker => {
            trace_radii_path(cr, &profile.radii, 1.08, 8);
            cr.set_source_rgba(1.0, 1.0, 1.0, opacity);
            let _ = cr.fill_preserve();
            cr.set_source_rgba(0.20, 0.18, 0.30, 0.45 * opacity);
            cr.set_line_width(0.14);
            let _ = cr.stroke();

            trace_radii_path(cr, &profile.radii, 0.90, 8);
            cr.set_source_rgba(body_rgb.0, body_rgb.1, body_rgb.2, opacity);
            let _ = cr.fill();
        }
        BloubMaterial::Matrix => {
            trace_radii_path(cr, &profile.radii, 1.04, 8);
            cr.set_source_rgba(0.18, 0.20, 0.26, opacity);
            let _ = cr.fill();

            let chroma = body_rgb.0.max(body_rgb.1).max(body_rgb.2)
                - body_rgb.0.min(body_rgb.1).min(body_rgb.2);
            let led = if chroma < 20.0 / 255.0 {
                (79.0 / 255.0, 242.0 / 255.0, 218.0 / 255.0)
            } else {
                mix_rgb(body_rgb, (1.0, 1.0, 1.0), 0.25)
            };
            cr.set_source_rgba(led.0, led.1, led.2, opacity);
            cr.arc(-0.28, -0.02, 0.16, 0.0, TAU);
            cr.new_sub_path();
            cr.arc(0.28, -0.02, 0.16, 0.0, TAU);
            let _ = cr.fill();
        }
        BloubMaterial::Flat => {
            trace_radii_path(cr, &profile.radii, 1.0, 8);
            cr.set_source_rgba(body_rgb.0, body_rgb.1, body_rgb.2, opacity);
            let _ = cr.fill();
        }
    }
    cr.restore().ok();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_all_14_bloub_profiles_with_valid_radii_and_safe_bounds() {
        for shape in BloubShape::ALL {
            let p = bloub_profile(shape);
            assert!(p.zoom > 0.0);
            for i in 0..PROFILE_SAMPLES {
                let r = p.radii[i];
                let sr = p.safe_radii[i];
                assert!(r > 0.2 && r < 2.0, "shape {:?} radii[{i}] out of range: {r}", shape);
                assert!(sr > 0.0 && sr <= r + 1e-3, "shape {:?} safe_radii[{i}]={sr} > radii={r}", shape);
            }
        }
    }

    #[test]
    fn projected_eyes_stay_inside_safe_radii_for_all_14_shapes_and_9_expressions() {
        for shape in BloubShape::ALL {
            let profile = bloub_profile(shape);
            for expr in BloubExpression::ALL {
                let eyes = project_face(expr.face(), profile, 72.0);
                for eye in &eyes {
                    assert!(eye.points.len() >= 16);
                    for &(x, y) in &eye.points {
                        let angle = y.atan2(x);
                        let limit = profile.sample_safe_radius(angle).min(profile.sample_radius(angle));
                        let dist = x.hypot(y);
                        assert!(
                            dist <= limit + 1e-3,
                            "shape {:?} expr {:?} eye point ({x:.3},{y:.3}) dist={dist:.3} > safe={limit:.3}",
                            shape,
                            expr
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn bloub_eye_color_matches_palette_and_luminance_threshold() {
        // Built-in sky blue & amber keep pure white eyes.
        assert_eq!(bloub_eye_color((0x1e as f64 / 255.0, 0x86 as f64 / 255.0, 0xfc as f64 / 255.0)), (1.0, 1.0, 1.0));
        assert_eq!(bloub_eye_color((0xf6 as f64 / 255.0, 0x93 as f64 / 255.0, 0x12 as f64 / 255.0)), (1.0, 1.0, 1.0));
        // Built-in ink black keeps white eyes.
        assert_eq!(bloub_eye_color((0.0, 0.0, 0.0)), (1.0, 1.0, 1.0));
        // Pure white and very light custom yellow switch to deep ink.
        assert_eq!(bloub_eye_color((1.0, 1.0, 1.0)), BLOUB_INK_RGB);
        assert_eq!(bloub_eye_color((0.98, 0.94, 0.72)), BLOUB_INK_RGB);
        // Dark custom color keeps white eyes.
        assert_eq!(bloub_eye_color((0.20, 0.15, 0.45)), (1.0, 1.0, 1.0));
    }

    #[test]
    fn parses_legacy_and_bloub_shapes_idempotently() {
        assert_eq!(BloubShape::parse(Some("jelly")), BloubShape::Octopus);
        assert_eq!(BloubShape::parse(Some("drop")), BloubShape::Droplet);
        assert_eq!(BloubShape::parse(Some("hex")), BloubShape::Hexagon);
        assert_eq!(BloubShape::parse(Some("pill")), BloubShape::Capsule);
        assert_eq!(BloubShape::parse(Some("torpedo")), BloubShape::Diamond);
        assert_eq!(BloubShape::parse(Some("block")), BloubShape::Squircle);
        assert_eq!(BloubShape::parse(Some("bean")), BloubShape::Pebble);
        assert_eq!(BloubShape::parse(Some("wave")), BloubShape::Ghost);
        assert_eq!(BloubShape::parse(Some("octopus")), BloubShape::Octopus);
        assert_eq!(BloubShape::parse(Some("unknown")), BloubShape::Cloud);
    }
}
