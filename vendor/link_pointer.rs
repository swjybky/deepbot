//! Nested text spans are flattened into the paragraph's native glyph layout.
//! Report pointer events to the same span node that receives a primary press.

use super::{NshView, Surface};
use nsh_core::{
    EventKind, EventPayload, MouseButton, MouseEvent, Points, TextLink, geometry::point,
    keymap::Modifiers,
};

pub(super) type Hit = (NshView, TextLink);

fn coordinates(_surface: &Surface, view: &NshView, x: f32, y: f32) -> (f32, f32) {
    #[cfg(target_os = "windows")]
    return super::local(view, x, y);
    #[cfg(not(target_os = "windows"))]
    super::local(_surface, view, x, y)
}

pub(super) fn at(surface: &Surface, view: &NshView, x: f32, y: f32) -> Option<TextLink> {
    if view.state().text.as_ref()?.text.links.is_empty() {
        return None;
    }
    let (lx, ly) = coordinates(surface, view, x, y);
    let state = view.state();
    let index = crate::text::char_at(&state, lx, ly)?;
    state.text.as_ref()?.text.link_at(index).copied()
}

pub(super) fn hover(
    surface: &Surface,
    view: Option<&NshView>,
    x: f32,
    y: f32,
    modifiers: Modifiers,
    button: Option<MouseButton>,
) {
    let next = view.and_then(|v| {
        let span = at(surface, v, x, y)?;
        (button.is_none()
            && (span.events.contains(EventKind::MouseEnter)
                || span.events.contains(EventKind::MouseLeave)))
        .then(|| (v.clone(), span))
    });
    let prev = surface.input.hovered_span.replace(next.clone());
    if prev.as_ref().map(|(_, s)| s.node) == next.as_ref().map(|(_, s)| s.node) {
        return;
    }
    for (hit, kind) in [(prev, EventKind::MouseLeave), (next, EventKind::MouseEnter)] {
        if let Some((v, span)) = hit.filter(|(_, s)| s.events.contains(kind)) {
            let (lx, ly) = coordinates(surface, &v, x, y);
            let mouse = MouseEvent::new(
                point(Points(lx), Points(ly)),
                point(Points(x), Points(y)),
                modifiers,
                button,
            );
            surface.event(span.node, kind, EventPayload::Mouse(mouse));
        }
    }
}
