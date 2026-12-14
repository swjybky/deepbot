//! Pure geometry, edge-snapping, multi-monitor recovery, and click-through input region math
//! for the floating desktop pet window. Kept free of GTK/X11 types so every edge case is
//! directly unit-tested by `cargo test --lib`.

use super::PetPosition;

pub const PET_WINDOW_WIDTH: i32 = 96;
pub const PET_WINDOW_HEIGHT: i32 = 104;
pub const PET_ANCHOR_X: f64 = 48.0;
pub const PET_ANCHOR_Y: f64 = 56.0;
pub const PET_BODY_RADIUS: f64 = 38.0;
pub const PET_SNAP_THRESHOLD: f64 = 48.0;
pub const PET_DRAG_THRESHOLD: f64 = 5.0;
pub const PET_DEFAULT_REL_Y: f64 = 0.80;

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

pub fn is_drag_exceeded(dx: f64, dy: f64) -> bool {
    dx.hypot(dy) >= PET_DRAG_THRESHOLD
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
}
