//! Text inputs: a `gtk::Text` (single line) or a `gtk::TextView` in a
//! `gtk::ScrolledWindow` (`multiline`), hosted in the input's view at the
//! content box the core laid out (inside padding and border).
//!
//! The view draws the decoration (background, border, corners) from the
//! core's style like any other view, so the editors draw only text: a
//! style provider of their own (one per input, on the editors' style
//! contexts) clears GTK's background, padding and frame and sets the
//! font, colors and caret. The placeholder is a `gtk::Label` under the
//! editor for both kinds, shown while the text is empty, so it follows
//! the same provider (GTK's own placeholder of `gtk::Text` is a widget
//! the provider of its parent does not reach).
//!
//! Every user edit increments the input's edit count and reports
//! `onChangeText` with it (always, as the engine keeps the text); a value
//! from JS based on an older count is stale and dropped, so fast typing
//! is never overwritten. The report waits until the main loop is idle (or
//! the input submits or loses the focus), so an edit GTK makes in steps
//! reports its result once: a text view replaces a selection (a paste,
//! undo, redo) by a deletion and an insertion, each a `changed` signal. Programmatic changes (JS values, swapping
//! editors) report nothing. Lengths and offsets JS sees are UTF-16 units;
//! GTK counts characters.
//!
//! Return follows the config's `submit()`: a single line `gtk::Text`
//! reports it from its `activate` signal; in a multiline one whose return
//! submits, a plain return (or Ctrl+Return) submits before the text view
//! sees it, while Shift+Return and Alt+Return still insert a line break.
//! The input method sees that return first
//! (`gtk_text_view_im_context_filter_keypress`), so one that commits a
//! composition (CJK input methods) submits nothing.
//!
//! `onKeyPress` reports what typing inserts and deletes, as UIKit does
//! (nothing for pasted or undone text, no Backspace for a selection typed
//! over), and Escape, as on macOS.
//!
//! Input accessory views (`inputAccessoryViewID`) belong over a software
//! keyboard and have no meaning on the desktop: they are never shown.

use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    rc::{Rc, Weak},
};

use gtk4::{self as gtk, glib, prelude::*};
use nsh_core::{
    AutoCapitalize, Bounds, EventKind, EventPayload, InputConfig, KeyboardType, PayloadValue,
    Points, ResolvedTextStyle, SubmitBehavior, TextAlign,
    geometry::{Point, Size, point, px, size},
    tailwind::state,
};

use crate::{surface::Surface, view::NshView};

/// The widget that edits.
#[derive(Clone)]
enum Editor {
    /// Single line.
    Line(gtk::Text),
    /// Several lines; GTK's text view does not scroll by itself.
    Area {
        scroller: gtk::ScrolledWindow,
        view: gtk::TextView,
    },
}

impl Editor {
    /// The widget that takes focus.
    fn widget(&self) -> gtk::Widget {
        match self {
            Editor::Line(t) => t.clone().upcast(),
            Editor::Area { view, .. } => view.clone().upcast(),
        }
    }

    /// The widget hosted in the view.
    fn host(&self) -> gtk::Widget {
        match self {
            Editor::Line(t) => t.clone().upcast(),
            Editor::Area { scroller, .. } => scroller.clone().upcast(),
        }
    }

    fn text(&self) -> String {
        match self {
            Editor::Line(t) => t.text().into(),
            Editor::Area { view, .. } => {
                let b = view.buffer();
                b.text(&b.start_iter(), &b.end_iter(), false).into()
            }
        }
    }

    /// The selection in characters (`start <= end`).
    fn selection(&self) -> (i32, i32) {
        match self {
            Editor::Line(t) => t.selection_bounds().unwrap_or_else(|| {
                let p = t.position();
                (p, p)
            }),
            Editor::Area { view, .. } => {
                let b = view.buffer();
                let insert = b.iter_at_mark(&b.get_insert()).offset();
                let bound = b.iter_at_mark(&b.selection_bound()).offset();
                (insert.min(bound), insert.max(bound))
            }
        }
    }

    /// The caret's bounds in `target`'s coordinates (`onCaretMove`'s
    /// `bounds`): where the editor draws it, its scrolling applied.
    fn caret_bounds(&self, target: &gtk::Widget) -> Option<Bounds<Points>> {
        let (widget, x, y, width, height): (gtk::Widget, f32, f32, f32, f32) = match self {
            Editor::Line(t) => {
                let (strong, _) = t.compute_cursor_extents(t.position().max(0) as usize);
                let w = t.clone().upcast();
                (w, strong.x(), strong.y(), strong.width(), strong.height())
            }
            Editor::Area { view, .. } => {
                let b = view.buffer();
                let (strong, _) = view.cursor_locations(Some(&b.iter_at_mark(&b.get_insert())));
                let (x, y) = view.buffer_to_window_coords(
                    gtk::TextWindowType::Widget,
                    strong.x(),
                    strong.y(),
                );
                let w = view.clone().upcast();
                (
                    w,
                    x as f32,
                    y as f32,
                    strong.width() as f32,
                    strong.height() as f32,
                )
            }
        };
        let origin = widget.compute_point(target, &gtk::graphene::Point::new(x, y))?;
        Some(Bounds {
            origin: Point::new(Points(origin.x()), Points(origin.y())),
            // GTK reports an empty width; its caret is a line one pixel wide.
            size: Size::new(Points(width.max(1.0)), Points(height)),
        })
    }

    /// The caret in characters.
    fn caret(&self) -> i32 {
        match self {
            Editor::Line(t) => t.position(),
            Editor::Area { view, .. } => {
                let b = view.buffer();
                b.iter_at_mark(&b.get_insert()).offset()
            }
        }
    }

    fn select(&self, start: i32, end: i32) {
        match self {
            Editor::Line(t) => t.select_region(start, end),
            Editor::Area { view, .. } => {
                let b = view.buffer();
                b.select_range(&b.iter_at_offset(end), &b.iter_at_offset(start));
            }
        }
    }

    fn set_text(&self, text: &str) {
        match self {
            Editor::Line(t) => t.set_text(text),
            Editor::Area { view, .. } => view.buffer().set_text(text),
        }
    }

    fn is_empty(&self) -> bool {
        match self {
            Editor::Line(t) => t.text_length() == 0,
            Editor::Area { view, .. } => view.buffer().char_count() == 0,
        }
    }

    fn focus(&self) {
        match self {
            // Selecting everything on focus is GtkEntry's habit, not an
            // app's.
            Editor::Line(t) => {
                t.grab_focus_without_selecting();
            }
            Editor::Area { view, .. } => {
                view.grab_focus();
            }
        }
    }
}

/// Character index ranges in the current editor buffer that belong to a
/// previously committed/submitted snapshot. User insertions and deletions shift
/// or split these ranges so an asynchronous JS clear strips only the committed
/// text while preserving everything typed after the commit boundary.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
struct CommittedRanges(Vec<(usize, usize)>);

impl CommittedRanges {
    fn whole(char_len: usize) -> Self {
        if char_len == 0 {
            Self(Vec::new())
        } else {
            Self(vec![(0, char_len)])
        }
    }

    fn on_insert(&mut self, pos: usize, len: usize) {
        if len == 0 || self.0.is_empty() {
            return;
        }
        let mut next = Vec::with_capacity(self.0.len() + 1);
        for &(s, e) in &self.0 {
            if pos <= s {
                next.push((s + len, e + len));
            } else if pos >= e {
                next.push((s, e));
            } else {
                next.push((s, pos));
                next.push((pos + len, e + len));
            }
        }
        self.0 = next;
    }

    fn on_delete(&mut self, del_s: usize, del_e: usize) {
        if del_s >= del_e || self.0.is_empty() {
            return;
        }
        let del_len = del_e - del_s;
        let mut next: Vec<(usize, usize)> = Vec::with_capacity(self.0.len());
        for &(s, e) in &self.0 {
            let (ns, ne) = if e <= del_s {
                (s, e)
            } else if s >= del_e {
                (s - del_len, e - del_len)
            } else {
                let ns = s.min(del_s);
                let ne = if e > del_e { e - del_len } else { del_s };
                if ns >= ne {
                    continue;
                }
                (ns, ne)
            };
            if let Some(prev) = next.last_mut()
                && prev.1 >= ns
            {
                prev.1 = prev.1.max(ne);
            } else {
                next.push((ns, ne));
            }
        }
        self.0 = next;
    }

    fn strip_from(&self, text: &str, sel_start: usize, sel_end: usize) -> (String, usize, usize) {
        if self.0.is_empty() {
            return (text.to_owned(), sel_start, sel_end);
        }
        let mut out = String::with_capacity(text.len());
        let mut removed_before_start = 0usize;
        let mut removed_before_end = 0usize;
        let mut r_idx = 0usize;
        for (i, ch) in text.chars().enumerate() {
            while r_idx < self.0.len() && self.0[r_idx].1 <= i {
                r_idx += 1;
            }
            let in_committed = self
                .0
                .get(r_idx)
                .is_some_and(|&(s, e)| i >= s && i < e);
            if in_committed {
                if i < sel_start {
                    removed_before_start += 1;
                }
                if i < sel_end {
                    removed_before_end += 1;
                }
            } else {
                out.push(ch);
            }
        }
        (
            out,
            sel_start.saturating_sub(removed_before_start),
            sel_end.saturating_sub(removed_before_end),
        )
    }
}

#[derive(Debug, Clone)]
struct CommitBoundary {
    count: u32,
    ranges: CommittedRanges,
    barrier_event: u64,
}

const MAX_BOUNDARIES: usize = 8;

/// The native side of an input view ([`crate::view::ViewState::input`]).
pub(crate) struct InputState {
    editor: RefCell<Editor>,
    /// Shown while the text is empty, under the editor.
    placeholder: gtk::Label,
    /// The input's own styles, on its editor and placeholder.
    provider: gtk::CssProvider,
    /// The CSS `provider` holds, to skip reloading an unchanged one.
    css: RefCell<String>,
    /// The animated text color over `provider`'s: a sheet of its own, so
    /// frames of a color animation reload one rule, not the whole sheet.
    color_provider: gtk::CssProvider,
    /// The animated color `color_provider` holds.
    anim_color: Cell<Option<nsh_core::Color>>,
    config: RefCell<InputConfig>,
    /// A configuration was applied (auto focus happens on the first).
    configured: Cell<bool>,
    /// Content box; the whole view until the core sends one.
    content: Cell<Option<Bounds<Points>>>,
    /// User edits reported to the engine.
    count: Cell<u32>,
    /// A change made here, not by the user, is being applied.
    applying: Cell<bool>,
    /// A clipped insertion (`maxLength`) is being applied.
    clipping: Cell<bool>,
    /// The key press being handled, until the main loop is idle again.
    key: Cell<Option<(gtk::gdk::Key, gtk::gdk::ModifierType)>>,
    /// A user edit's `onChangeText` (and the selection after it) waits for
    /// the main loop to be idle.
    pending: Cell<bool>,
    /// Explicit submit / pointer-press commit boundaries for reconciling an
    /// asynchronous JS clear against text typed right after submission.
    boundaries: RefCell<VecDeque<CommitBoundary>>,
    /// A paste was asked for: its insertion (and the deletion of the
    /// selection it replaces) types no key.
    pasting: Cell<bool>,
    /// Focus as last reported.
    focused: Cell<bool>,
    /// Selection as last reported (UTF-16).
    selection: Cell<(u32, u32)>,
    /// The caret as last reported, in the view.
    caret: Cell<Bounds<Points>>,
    /// The input method's composition (its preedit text) while one is in
    /// progress: GTK shows it in the editor, outside the text.
    composition: RefCell<Option<String>>,
    /// JS's value set during a composition, with its count: setting the
    /// text then would reset the input method, so it is applied when the
    /// composition ends.
    held: RefCell<Option<(String, u32)>>,
    /// The handlers' context, for reports after programmatic changes.
    cx: std::cell::OnceCell<Ctx>,
    /// The window whose focus widget is watched, and the handler.
    window: RefCell<Option<(glib::WeakRef<gtk::Window>, glib::SignalHandlerId)>>,
    /// The handler that focuses the editor once it is shown (`autoFocus`).
    auto_focus: RefCell<Option<(gtk::Widget, glib::SignalHandlerId)>>,
}

/// What a signal handler needs, without keeping anything alive.
#[derive(Clone)]
struct Ctx {
    surface: Weak<Surface>,
    view: glib::WeakRef<NshView>,
    input: Weak<InputState>,
}

impl Ctx {
    fn get(&self) -> Option<(Rc<Surface>, NshView, Rc<InputState>)> {
        Some((
            self.surface.upgrade()?,
            self.view.upgrade()?,
            self.input.upgrade()?,
        ))
    }

    /// The input, if the user (not this module) changes its text.
    fn user_edit(&self) -> Option<Rc<InputState>> {
        self.input
            .upgrade()
            .filter(|input| !input.applying.get() && !input.clipping.get())
    }

    /// Sends `kind` if JS listens to it.
    fn send(&self, kind: EventKind, payload: impl FnOnce() -> EventPayload) {
        let Some((surface, view, _)) = self.get() else {
            return;
        };
        let (id, listens) = {
            let s = view.state();
            (s.id, s.events.contains(kind))
        };
        if listens {
            surface.event(id, kind, payload());
        }
    }

    /// An insertion: reports the key that typed it, unless it was pasted
    /// (or undone).
    fn inserted(&self, input: &InputState, text: &str) {
        let undo = input
            .key
            .get()
            .is_some_and(|(key, modifiers)| undoes(key, modifiers));
        if !input.pasting.replace(false) && !undo {
            self.key_press(key_of(text));
        }
    }

    /// A deletion: reports Backspace, unless typing (or pasting) replaces
    /// the selection, or it is undone.
    fn deleted(&self, input: &InputState) {
        let quiet = input
            .key
            .get()
            .is_some_and(|(key, modifiers)| types(key, modifiers) || undoes(key, modifiers));
        if !quiet && !input.pasting.get() {
            self.key_press("Backspace");
        }
    }

    fn key_press(&self, key: &str) {
        self.send(EventKind::KeyPress, || {
            EventPayload::Map(vec![("key", PayloadValue::Str(key.to_owned()))])
        });
    }

    /// The text scrolled, or its size or the viewport's changed.
    fn scrolled(&self) {
        if let Some((surface, view, input)) = self.get() {
            report_scroll(&surface, &view, &input);
        }
    }

    /// The text changed.
    fn changed(&self) {
        let Some((_, view, input)) = self.get() else {
            return;
        };
        input.update_placeholder();
        // The field's text paints outside its bounds: see `NshView::changed`.
        view.changed();
        if input.applying.get() {
            return;
        }
        // Counted now, so JS values based on the text before it are stale.
        input.count.set(input.count.get() + 1);
        if !input.pending.replace(true) {
            let c = self.clone();
            glib::idle_add_local_once(move || c.flush_change());
        }
    }

    /// Reports the user's edits not reported yet, unless waiting for an
    /// active submit/press turn barrier to finish.
    fn flush_change(&self) {
        let Some((surface, _, input)) = self.get() else {
            return;
        };
        if input.has_active_barrier(&surface) {
            return;
        }
        self.flush_change_now();
    }

    /// Reports pending user edits immediately without waiting on a barrier
    /// (before submit, press, or focus change).
    fn flush_change_now(&self) {
        let Some((surface, view, input)) = self.get() else {
            return;
        };
        if !input.pending.replace(false) {
            return;
        }
        let text = input.editor.borrow().text();
        // Always reported: the engine keeps the text for layout and for
        // dropping stale values, whether JS listens or not.
        surface.event(
            view.id(),
            EventKind::ChangeText,
            EventPayload::Text {
                text,
                count: input.count.get(),
            },
        );
        self.selection_changed();
    }

    /// A paste (Ctrl+V, Shift+Insert, the context menu) into the editor
    /// `widget`: reports what the clipboard holds (`onPaste`) if the app
    /// listens, read now, on the user's paste (GTK reads it asynchronously:
    /// the report may come after the text it inserts); whether the editor
    /// pastes its text (`pasteBehavior`). When the clipboard offers images or
    /// file URIs, synchronous text insertion is deferred until the clipboard
    /// read finishes so filename/path metadata for resolved images can be
    /// suppressed while keeping genuine text captions intact.
    fn pasting(&self, widget: &gtk::Widget) -> bool {
        let Some((surface, view, input)) = self.get() else {
            return true;
        };
        let defer_text = if view.state().events.contains(EventKind::Paste) {
            let id = view.id();
            let weak_surface = Rc::downgrade(&surface);
            let weak_input = Rc::downgrade(&input);
            crate::system::read_pasted(widget.clipboard(), move |paste, insert_text| {
                let Some(surface) = weak_surface.upgrade() else {
                    return;
                };
                surface.event(id, EventKind::Paste, EventPayload::Paste(Box::new(paste)));
                let Some(text) = insert_text else {
                    return;
                };
                let Some(input) = weak_input.upgrade() else {
                    return;
                };
                let (should_insert, editable) = {
                    let config = input.config.borrow();
                    (
                        config.paste_behavior == nsh_core::PasteBehavior::Insert,
                        config.editable,
                    )
                };
                if !should_insert || !editable {
                    return;
                }
                input.pasting.set(true);
                let editor = input.editor.borrow().clone();
                match &editor {
                    Editor::Line(t) => {
                        let flattened = text.replace("\r\n", " ").replace(['\n', '\r'], " ");
                        t.delete_selection();
                        let mut pos = t.position();
                        t.insert_text(&flattened, &mut pos);
                        t.set_position(pos);
                    }
                    Editor::Area { view, .. } => {
                        let buffer = view.buffer();
                        buffer.begin_user_action();
                        buffer.delete_selection(true, true);
                        buffer.insert_at_cursor(&text);
                        buffer.end_user_action();
                    }
                }
                input.pasting.set(false);
            })
        } else {
            false
        };
        // Some X11 clipboard owners answer a text request with raw image bytes,
        // and file managers may put path strings alongside file URIs.
        let inserts = !defer_text
            && input.config.borrow().paste_behavior == nsh_core::PasteBehavior::Insert;
        // Its insertion (and the deletion of the selection it replaces)
        // types no key.
        input.pasting.set(inserts);
        inserts
    }

    /// The caret or selection may have moved.
    fn selection_changed(&self) {
        let Some((_, view, input)) = self.get() else {
            return;
        };
        // A programmatic change moves the caret in steps; it is reported
        // once, where it ends. After a user edit, with its change.
        if input.applying.get() || input.pending.get() {
            return;
        }
        let editor = input.editor.borrow().clone();
        if view.state().events.contains(EventKind::SelectionChange) {
            let (start, end) = editor.selection();
            let text = editor.text();
            let range = (
                char_to_utf16(&text, start as usize),
                char_to_utf16(&text, end as usize),
            );
            if input.selection.replace(range) != range {
                self.send(EventKind::SelectionChange, || {
                    EventPayload::Map(vec![
                        ("start", PayloadValue::Number(range.0 as f64)),
                        ("end", PayloadValue::Number(range.1 as f64)),
                    ])
                });
            }
        }
        self.caret_moved();
    }

    /// `onCaretMove` while the input edits, if its caret moved: with the
    /// selection, or as the text view scrolled or the input was laid out
    /// again.
    fn caret_moved(&self) {
        let Some((_, view, input)) = self.get() else {
            return;
        };
        if !input.focused.get()
            || input.applying.get()
            || input.pending.get()
            || !view.state().events.contains(EventKind::CaretMove)
        {
            return;
        }
        let editor = input.editor.borrow().clone();
        let caret = editor.caret_bounds(view.upcast_ref()).unwrap_or_default();
        if input.caret.replace(caret) != caret {
            self.send(EventKind::CaretMove, || EventPayload::caret(caret));
        }
    }

    /// Follows the focus of the window the editor `widget` is shown in.
    fn watch_window(&self, widget: &gtk::Widget) {
        let Some(input) = self.input.upgrade() else {
            return;
        };
        let Some(window) = widget.root().and_then(|r| r.downcast::<gtk::Window>().ok()) else {
            return;
        };
        let mut watched = input.window.borrow_mut();
        if watched
            .as_ref()
            .is_some_and(|(w, _)| w.upgrade().as_ref() == Some(&window))
        {
            return;
        }
        if let Some((old, handler)) = watched.take()
            && let Some(old) = old.upgrade()
        {
            old.disconnect(handler);
        }
        let c = self.clone();
        let handler = window.connect_focus_widget_notify(move |_| c.focus_changed());
        *watched = Some((window.downgrade(), handler));
        drop(watched);
        self.focus_changed();
    }

    /// The input method's preedit text changed: empty when its
    /// composition ends (committed or cancelled).
    fn preedit_changed(&self, text: &str) {
        let Some(input) = self.input.upgrade() else {
            return;
        };
        if text.is_empty() {
            self.composition_ended();
            return;
        }
        if input.composition.borrow().as_deref() == Some(text) {
            return;
        }
        *input.composition.borrow_mut() = Some(text.to_owned());
        input.set_composing(true);
        self.send_composition(true, text);
    }

    /// The composition ended. The text it committed is inserted around the
    /// same time, so its end is reported once idle, after that text's
    /// `onChangeText`; then the value JS set meanwhile applies.
    fn composition_ended(&self) {
        let Some(input) = self.input.upgrade() else {
            return;
        };
        if input.composition.borrow_mut().take().is_none() {
            return;
        }
        input.set_composing(false);
        let c = self.clone();
        glib::idle_add_local_once(move || {
            let Some((_, view, input)) = c.get() else {
                return;
            };
            if input.composition.borrow().is_some() {
                // Another composition started: this one's value waits for it.
                return;
            }
            let held = input.held.borrow_mut().take();
            let defer_flush = held
                .as_ref()
                .is_some_and(|(text, count)| text.is_empty() && input.has_boundary(*count));
            if !defer_flush {
                c.flush_change();
            }
            c.send_composition(false, "");
            if let Some((text, count)) = held {
                value(&view, &text, count);
            }
        });
    }

    fn send_composition(&self, composing: bool, text: &str) {
        self.send(EventKind::CompositionChange, || {
            EventPayload::Map(vec![
                ("composing", PayloadValue::Bool(composing)),
                ("text", PayloadValue::Str(text.to_owned())),
            ])
        });
    }

    /// Focus entered or left the editor.
    fn focus_changed(&self) {
        let Some((surface, view, input)) = self.get() else {
            return;
        };
        // The window's focus widget, not `has-focus`: an inactive window
        // keeps its focused field, as an app in the background does.
        let widget = input.editor.borrow().widget();
        let focused = widget
            .root()
            .and_then(|r| r.focus())
            .is_some_and(|f| f == widget || f.is_ancestor(&widget));
        if input.focused.replace(focused) == focused {
            return;
        }
        self.flush_change_now();
        if !focused {
            // GTK resets the input method when the focus leaves.
            self.composition_ended();
        }
        crate::input::set_state(&surface, &view, state::FOCUSED, focused);
        let kind = if focused {
            EventKind::Focus
        } else {
            EventKind::Blur
        };
        self.send(kind, || EventPayload::None);
    }

    /// Return submitted the input (`submitBehavior` `submit` or
    /// `blurAndSubmit`).
    fn submitted(&self) {
        let Some((surface, view, input)) = self.get() else {
            return;
        };
        self.key_press("Enter");
        self.flush_change_now();
        let text = input.editor.borrow().text();
        let count = input.count.get();
        let (id, listens) = {
            let s = view.state();
            (s.id, s.events.contains(EventKind::SubmitEditing))
        };
        if listens
            && let Some(seq) = surface.event_seq(
                id,
                EventKind::SubmitEditing,
                EventPayload::Text {
                    text: text.clone(),
                    count,
                },
            )
        {
            input.push_boundary(count, text.chars().count(), seq);
            surface.track_boundary_input(&view);
        }
        if input.config.borrow().submit() == SubmitBehavior::BlurAndSubmit {
            unfocus(&input.editor.borrow().widget());
        }
    }

    /// The part of `text` an insertion into `current` may add
    /// (`maxLength`).
    fn allowed<'a>(&self, current: impl FnOnce() -> String, text: &'a str) -> &'a str {
        let max = self
            .input
            .upgrade()
            .and_then(|input| input.config.borrow().max_length);
        match max {
            Some(max) => clip_utf16(text, (max as usize).saturating_sub(utf16_len(&current()))),
            None => text,
        }
    }
}

impl Drop for InputState {
    fn drop(&mut self) {
        if let Some((window, handler)) = self.window.take()
            && let Some(window) = window.upgrade()
        {
            window.disconnect(handler);
        }
    }
}

impl InputState {
    fn on_user_insert(&self, pos: usize, len: usize) {
        for boundary in self.boundaries.borrow_mut().iter_mut() {
            boundary.ranges.on_insert(pos, len);
        }
    }

    fn on_user_delete(&self, start: usize, end: usize) {
        for boundary in self.boundaries.borrow_mut().iter_mut() {
            boundary.ranges.on_delete(start, end);
        }
    }

    fn push_boundary(&self, count: u32, char_len: usize, barrier_event: u64) {
        let mut boundaries = self.boundaries.borrow_mut();
        while boundaries.len() >= MAX_BOUNDARIES {
            boundaries.pop_front();
        }
        boundaries.push_back(CommitBoundary {
            count,
            ranges: CommittedRanges::whole(char_len),
            barrier_event,
        });
    }

    fn has_boundary(&self, count: u32) -> bool {
        self.boundaries.borrow().iter().any(|b| b.count == count)
    }

    fn take_boundary(&self, count: u32) -> Option<CommitBoundary> {
        let mut boundaries = self.boundaries.borrow_mut();
        let idx = boundaries.iter().rposition(|b| b.count == count)?;
        let matched = boundaries[idx].clone();
        boundaries.drain(..=idx);
        Some(matched)
    }

    fn has_active_barrier(&self, surface: &Surface) -> bool {
        let handled = surface.handled_events();
        self.boundaries
            .borrow()
            .iter()
            .any(|b| b.barrier_event > handled)
    }

    fn clear_settled_boundaries(&self, handled: u64) {
        let held = self.held.borrow();
        self.boundaries.borrow_mut().retain(|b| {
            b.barrier_event > handled
                || held
                    .as_ref()
                    .is_some_and(|(text, count)| text.is_empty() && *count == b.count)
        });
    }

    /// The placeholder shows while there is no text, nor an input
    /// method's composition (GTK draws its preedit text outside the text).
    fn update_placeholder(&self) {
        let shown = !self.config.borrow().placeholder.is_empty()
            && self.editor.borrow().is_empty()
            && self.composition.borrow().is_none();
        self.placeholder.set_visible(shown);
    }

    /// Marks the editor composing: GTK places its caret at the start of the
    /// preedit text rather than at the input method's cursor in it, so the
    /// caret is hidden until the composition ends (`nsh-composing`, the
    /// input's style sheet), as the candidates show where typing goes.
    fn set_composing(&self, composing: bool) {
        let widget = self.editor.borrow().widget();
        if composing {
            widget.add_css_class("nsh-composing");
        } else {
            widget.remove_css_class("nsh-composing");
        }
        self.update_placeholder();
    }

    /// Sets the text without reporting it, keeping the caret where it
    /// was (at the end if it was there).
    fn replace_text(&self, text: &str) {
        let editor = self.editor.borrow().clone();
        let old = editor.text();
        let caret = editor.caret() as usize;
        let at_end = caret >= old.chars().count();
        self.applying.set(true);
        editor.set_text(text);
        let len = text.chars().count();
        let caret = if at_end { len } else { caret.min(len) } as i32;
        editor.select(caret, caret);
        self.applying.set(false);
        self.update_placeholder();
        if let Some(cx) = self.cx.get() {
            cx.selection_changed();
        }
    }
}

/// Takes the focus from `widget` if it has it.
fn unfocus(widget: &gtk::Widget) {
    if let Some(root) = widget.root()
        && root
            .focus()
            .is_some_and(|f| &f == widget || f.is_ancestor(widget))
    {
        root.set_focus(None::<&gtk::Widget>);
    }
}

/// Sets up an input view.
pub(crate) fn create(surface: &Rc<Surface>, view: &NshView) {
    let placeholder = gtk::Label::new(None);
    placeholder.set_can_target(false);
    placeholder.set_visible(false);
    placeholder.add_css_class("nsh-placeholder");
    let input = Rc::new(InputState {
        editor: RefCell::new(new_editor(false)),
        placeholder,
        provider: gtk::CssProvider::new(),
        color_provider: gtk::CssProvider::new(),
        anim_color: Cell::new(None),
        css: RefCell::new(String::new()),
        config: RefCell::new(InputConfig::default()),
        configured: Cell::new(false),
        content: Cell::new(None),
        count: Cell::new(0),
        applying: Cell::new(false),
        clipping: Cell::new(false),
        key: Cell::new(None),
        pasting: Cell::new(false),
        pending: Cell::new(false),
        boundaries: RefCell::new(VecDeque::new()),
        focused: Cell::new(false),
        selection: Cell::new((0, 0)),
        caret: Cell::new(Bounds::default()),
        composition: RefCell::new(None),
        held: RefCell::new(None),
        cx: std::cell::OnceCell::new(),
        window: RefCell::new(None),
        auto_focus: RefCell::new(None),
    });
    add_provider(&input.placeholder, &input.provider);
    let cx = Ctx {
        surface: Rc::downgrade(surface),
        view: view.downgrade(),
        input: Rc::downgrade(&input),
    };
    attach(&cx, &input.editor.borrow(), &input);
    let _ = input.cx.set(cx);
    view.state_mut().input = Some(input);
}

/// Adds the input's provider to `widget` (and so to its CSS subnodes,
/// though not to child widgets).
#[allow(deprecated)] // Widget-scoped providers have no replacement.
fn add_provider(widget: &impl IsA<gtk::Widget>, provider: &gtk::CssProvider) {
    widget
        .style_context()
        .add_provider(provider, gtk::STYLE_PROVIDER_PRIORITY_APPLICATION + 1);
}

/// Adds the input's style sheets to an editor widget: its own, then the
/// animated color over it.
#[allow(deprecated)] // Widget-scoped providers have no replacement.
fn add_providers(widget: &impl IsA<gtk::Widget>, input: &InputState) {
    add_provider(widget, &input.provider);
    widget.style_context().add_provider(
        &input.color_provider,
        gtk::STYLE_PROVIDER_PRIORITY_APPLICATION + 2,
    );
}

/// Connects an editor's signals.
fn attach(cx: &Ctx, editor: &Editor, input: &InputState) {
    let widget = editor.widget();
    match editor {
        Editor::Line(t) => {
            add_providers(t, input);
            let c = cx.clone();
            t.connect_insert_text(move |t, text, pos| {
                let Some(input) = c.user_edit() else { return };
                let fit = c.allowed(|| t.text().into(), text);
                if !fit.is_empty() {
                    let pos_chars = if *pos < 0 {
                        t.text().chars().count()
                    } else {
                        *pos as usize
                    };
                    input.on_user_insert(pos_chars, fit.chars().count());
                    c.inserted(&input, fit);
                }
                if fit.len() < text.len() {
                    t.stop_signal_emission_by_name("insert-text");
                    if !fit.is_empty() {
                        input.clipping.set(true);
                        t.insert_text(fit, pos);
                        input.clipping.set(false);
                    }
                }
            });
            let c = cx.clone();
            t.connect_delete_text(move |t, start, end| {
                if start != end
                    && let Some(input) = c.user_edit()
                {
                    let len = t.text().chars().count();
                    let s = (start.max(0) as usize).min(len);
                    let e = if end < 0 {
                        len
                    } else {
                        (end as usize).min(len)
                    };
                    if s < e {
                        input.on_user_delete(s, e);
                        c.deleted(&input);
                    }
                }
            });
            let c = cx.clone();
            t.connect_paste_clipboard(move |t| {
                if !c.pasting(t.upcast_ref()) {
                    t.stop_signal_emission_by_name("paste-clipboard");
                }
            });
            let c = cx.clone();
            t.connect_changed(move |_| c.changed());
            let c = cx.clone();
            t.connect_preedit_changed(move |_, text| c.preedit_changed(text));
            let c = cx.clone();
            t.connect_local("activate", false, move |_| {
                c.submitted();
                None
            });
            for property in ["cursor-position", "selection-bound"] {
                let c = cx.clone();
                t.connect_notify_local(Some(property), move |_, _| c.selection_changed());
            }
        }
        Editor::Area { scroller, view } => {
            add_providers(scroller, input);
            add_providers(view, input);
            let buffer = view.buffer();
            let c = cx.clone();
            buffer.connect_insert_text(move |b, iter, text| {
                let Some(input) = c.user_edit() else { return };
                let fit = c.allowed(
                    || b.text(&b.start_iter(), &b.end_iter(), false).into(),
                    text,
                );
                if !fit.is_empty() {
                    input.on_user_insert(iter.offset().max(0) as usize, fit.chars().count());
                    c.inserted(&input, fit);
                }
                if fit.len() < text.len() {
                    b.stop_signal_emission_by_name("insert-text");
                    if !fit.is_empty() {
                        input.clipping.set(true);
                        // Inserting revalidates `iter` for the caller.
                        b.insert(iter, fit);
                        input.clipping.set(false);
                    }
                }
            });
            let c = cx.clone();
            buffer.connect_delete_range(move |_, start, end| {
                if start != end
                    && let Some(input) = c.user_edit()
                {
                    let s = start.offset().max(0) as usize;
                    let e = end.offset().max(0) as usize;
                    if s < e {
                        input.on_user_delete(s, e);
                        c.deleted(&input);
                    }
                }
            });
            let c = cx.clone();
            view.connect_paste_clipboard(move |view| {
                if !c.pasting(view.upcast_ref()) {
                    view.stop_signal_emission_by_name("paste-clipboard");
                }
            });
            let c = cx.clone();
            buffer.connect_changed(move |_| c.changed());
            let c = cx.clone();
            view.connect_preedit_changed(move |_, text| c.preedit_changed(text));
            let c = cx.clone();
            buffer.connect_mark_set(move |b, _, mark| {
                if *mark == b.get_insert() || *mark == b.selection_bound() {
                    c.selection_changed();
                }
            });
            let c = cx.clone();
            buffer.connect_cursor_position_notify(move |_| c.selection_changed());
            // Scrolling the text moves the caret.
            let c = cx.clone();
            let adjustment = scroller.vadjustment();
            adjustment.connect_value_changed(move |_| c.caret_moved());
            // And moves a built-in bar's thumb, as the text's size does.
            let c = cx.clone();
            adjustment.connect_value_changed(move |_| c.scrolled());
            let c = cx.clone();
            adjustment.connect_changed(move |_| c.scrolled());
        }
    }

    // Focus is followed on the window: focus controllers only hear of it
    // while the window is active.
    let c = cx.clone();
    widget.connect_map(move |w| c.watch_window(w));

    // Backspace in an empty input deletes nothing, so no deletion reports
    // it. A return that submits a multiline input is taken here, before the
    // text view inserts a line break.
    let keys = gtk::EventControllerKey::new();
    keys.set_propagation_phase(gtk::PropagationPhase::Capture);
    let c = cx.clone();
    let area = match editor {
        Editor::Area { view, .. } => Some(view.downgrade()),
        Editor::Line(_) => None,
    };
    keys.connect_key_pressed(move |keys, key, _, modifiers| {
        let Some(input) = c.input.upgrade() else {
            return glib::Propagation::Proceed;
        };
        // A paste that inserted nothing (an empty clipboard) ends here.
        input.pasting.set(false);
        if input.key.replace(Some((key, modifiers))).is_none() {
            let weak = c.input.clone();
            glib::idle_add_local_once(move || {
                if let Some(input) = weak.upgrade() {
                    input.key.set(None);
                }
            });
        }
        let (editable, submit) = {
            let config = input.config.borrow();
            (config.editable, config.submit())
        };
        if key == gtk::gdk::Key::BackSpace && editable && input.editor.borrow().is_empty() {
            c.key_press("Backspace");
        }
        // Reported as on macOS; the window's keys then leave the field
        // (`navigation::key_pressed`).
        if key == gtk::gdk::Key::Escape {
            c.key_press("Escape");
        }
        if editable
            && is_return(key)
            && submits(submit, modifiers)
            && let Some(view) = area.as_ref().and_then(|v| v.upgrade())
            && let Some(event) = keys.current_event()
        {
            // A return that commits a composition belongs to the input
            // method, which has now seen it (the view must not again).
            if !view.im_context_filter_keypress(&event) {
                c.submitted();
            }
            return glib::Propagation::Stop;
        }
        glib::Propagation::Proceed
    });
    widget.add_controller(keys);
}

fn new_editor(multiline: bool) -> Editor {
    if multiline {
        let view = gtk::TextView::new();
        view.set_wrap_mode(gtk::WrapMode::WordChar);
        view.set_accepts_tab(false);
        let scroller = gtk::ScrolledWindow::new();
        scroller.set_has_frame(false);
        scroller.set_policy(gtk::PolicyType::Never, gtk::PolicyType::Automatic);
        scroller.set_child(Some(&view));
        Editor::Area { scroller, view }
    } else {
        Editor::Line(gtk::Text::new())
    }
}

/// `Input`.
pub(crate) fn config(_surface: &Rc<Surface>, view: &NshView, config: &InputConfig) {
    let Some(input) = view.state().input.clone() else {
        return;
    };
    let multiline = matches!(&*input.editor.borrow(), Editor::Area { .. });
    if config.multiline != multiline {
        let old = input.editor.borrow().clone();
        let text = old.text();
        let focused = input.focused.get();
        view.remove_native(&old.host());
        let editor = new_editor(config.multiline);
        if let Some(cx) = input.cx.get() {
            attach(cx, &editor, &input);
        }
        *input.editor.borrow_mut() = editor.clone();
        input.replace_text(&text);
        place(view, &input);
        if focused {
            editor.focus();
        }
    }

    let editor = input.editor.borrow().clone();
    let direction = if config.rtl {
        gtk::TextDirection::Rtl
    } else {
        gtk::TextDirection::Ltr
    };
    let xalign = xalign(config.align, config.rtl);
    let (purpose, hints) = purpose(config);
    match &editor {
        Editor::Line(t) => {
            t.set_visibility(!config.secure);
            // UIKit's and Android's bullet: GTK's default (●) is twice as large.
            t.set_invisible_char('•');
            t.set_editable(config.editable);
            t.set_alignment(xalign);
            t.set_input_purpose(purpose);
            t.set_input_hints(hints);
            t.set_direction(direction);
        }
        Editor::Area { scroller, view } => {
            // A built-in bar of the app's takes the indicator's place.
            let bar = if config.scrollbar_visible {
                gtk::PolicyType::Automatic
            } else {
                gtk::PolicyType::External
            };
            scroller.set_policy(gtk::PolicyType::Never, bar);
            view.set_editable(config.editable);
            view.set_cursor_visible(config.editable && !config.caret_hidden);
            view.set_justification(match config.align {
                TextAlign::Center => gtk::Justification::Center,
                TextAlign::Justify => gtk::Justification::Fill,
                _ if xalign > 0.5 => gtk::Justification::Right,
                _ => gtk::Justification::Left,
            });
            view.set_input_purpose(purpose);
            view.set_input_hints(hints);
            view.set_direction(direction);
        }
    }
    if let Editor::Area { view, .. } = &editor {
        set_line_box(view, &config.style);
    }
    let label = &input.placeholder;
    label.set_label(&config.placeholder);
    label.set_xalign(xalign);
    label.set_direction(direction);
    if config.multiline {
        label.set_yalign(0.0);
        label.set_wrap(true);
        label.set_wrap_mode(gtk::pango::WrapMode::WordChar);
        label.set_ellipsize(gtk::pango::EllipsizeMode::None);
    } else {
        label.set_yalign(0.5);
        label.set_wrap(false);
        label.set_ellipsize(gtk::pango::EllipsizeMode::End);
    }

    let css = css(config);
    if *input.css.borrow() != css {
        input.provider.load_from_string(&css);
        *input.css.borrow_mut() = css;
    }
    *input.config.borrow_mut() = config.clone();
    report_scroll(_surface, view, &input);
    input.update_placeholder();
    let first = !input.configured.replace(true);
    if first && config.auto_focus {
        auto_focus(&input, &editor);
    }
    place(view, &input);
}

/// Reports how far a multiline input's text scrolled while a built-in bar
/// takes the place of its indicator (`InputConfig::replaced`).
fn report_scroll(surface: &Surface, view: &NshView, input: &InputState) {
    if !input.config.borrow().replaced {
        return;
    }
    let Editor::Area { scroller, .. } = &*input.editor.borrow() else {
        return;
    };
    let v = scroller.vadjustment();
    let width = px(scroller.width() as f32);
    let (offset, upper, page) = (v.value() as f32, v.upper() as f32, v.page_size() as f32);
    surface.control(|c| {
        c.input_scroll(
            view.id(),
            point(Points::ZERO, px(offset)),
            size(width, px(upper.max(page))),
            size(width, px(page)),
        );
    });
}

/// `Command::ScrollTo` for a multiline input: scrolls its text (a built-in
/// bar's drags).
pub(crate) fn scroll_to(view: &NshView, y: Points) {
    let Some(input) = view.state().input.clone() else {
        return;
    };
    if let Editor::Area { scroller, .. } = &*input.editor.borrow() {
        let v = scroller.vadjustment();
        let max = (v.upper() - v.page_size()).max(v.lower());
        v.set_value((y.0 as f64).clamp(v.lower(), max));
    }
}

/// Focuses the editor once it is on screen.
fn auto_focus(input: &Rc<InputState>, editor: &Editor) {
    let widget = editor.widget();
    if widget.is_mapped() {
        editor.focus();
        return;
    }
    let weak = Rc::downgrade(input);
    let handler = widget.connect_map(move |_| {
        let Some(input) = weak.upgrade() else { return };
        if let Some((widget, handler)) = input.auto_focus.borrow_mut().take() {
            widget.disconnect(handler);
        }
        input.editor.borrow().focus();
    });
    *input.auto_focus.borrow_mut() = Some((widget, handler));
}

/// Places the editor and the placeholder at the content box.
fn place(view: &NshView, input: &InputState) {
    let content = input.content.get().unwrap_or_else(|| {
        let f = view.state().frame;
        Bounds {
            origin: Point {
                x: Points(0.0),
                y: Points(0.0),
            },
            size: Size {
                width: f.size.width,
                height: f.size.height,
            },
        }
    });
    if content.size.width.0 <= 0.0 || content.size.height.0 <= 0.0 {
        return;
    }
    let label = &input.placeholder;
    // The placeholder goes first: hosted widgets are drawn in order.
    match &*input.editor.borrow() {
        Editor::Line(t) => {
            // GTK centers one line in the field's height, as UIKit does;
            // a box shorter than the line grows around its center.
            let min = |w: &gtk::Widget| w.measure(gtk::Orientation::Vertical, -1).0 as f32;
            let height = content
                .size
                .height
                .0
                .max(min(t.upcast_ref()))
                .max(min(label.upcast_ref()));
            let rect = Bounds {
                origin: Point::new(
                    content.origin.x,
                    content.origin.y + (content.size.height - Points(height)) / 2.0,
                ),
                size: Size::new(content.size.width, Points(height)),
            };
            view.set_native(label, rect);
            view.set_native(t, rect);
        }
        Editor::Area {
            scroller,
            view: text,
        } => {
            // GTK's text view leaves its adjustment as it is while it
            // animates a scroll to the caret, and a new line starts one
            // just before the core grows the box for it: the scroll would
            // end a line down, at the old height, with a scroll bar.
            // Ending it lets the allocation coming for the new height set
            // the adjustment up again (and back to the top if everything
            // fits).
            if scroller.height() as f32 != content.size.height.0
                && let Some(adjustment) = text.vadjustment()
            {
                adjustment.set_value(adjustment.value());
            }
            let width = content.size.width.0.max(0.0) as i32;
            let height = label.measure(gtk::Orientation::Vertical, width).0 as f32;
            let lift = placeholder_lift(text, label, &input.config.borrow(), width);
            view.set_native(
                label,
                Bounds {
                    origin: Point::new(content.origin.x, content.origin.y + Points(lift as f32)),
                    size: Size::new(content.size.width, content.size.height.max(Points(height))),
                },
            );
            // A field that shows nothing (an editor's own text sink) may be
            // laid out smaller than a character and its line: scrolling to
            // its caret then never settles, and every input method update
            // moves the caret, and the candidates the input method places
            // at it, by a pixel. It gets room for a line of a character or
            // two (more would move its caret off the editor's), and leaves
            // the pointer to what is under it.
            let invisible = {
                let config = input.config.borrow();
                config.caret_hidden && config.style.color.0 & 0xff == 0
            };
            scroller.set_can_target(!invisible);
            let content = if invisible {
                let line = text.create_pango_layout(Some("Ag")).pixel_size().1
                    + text.pixels_above_lines()
                    + text.pixels_below_lines();
                let line = line as f32;
                Bounds {
                    size: Size::new(
                        content.size.width.max(Points(line * 2.0)),
                        content.size.height.max(Points(line + 2.0)),
                    ),
                    ..content
                }
            } else {
                content
            };
            view.set_native(scroller, content);
        }
    }
}

/// Gives a text view's lines the configured height: it ignores CSS's
/// `line-height`. The extra space goes around the text rather than in the
/// line, as the caret is as tall as the text between these pixels: half
/// above and below a line, all of it between a line's wrapped parts.
fn set_line_box(view: &gtk::TextView, style: &ResolvedTextStyle) {
    let layout = view.create_pango_layout(Some("Ag"));
    layout.set_font_description(Some(&crate::text::main_font_description(style)));
    // Rounded as the text view rounds its lines (`pixel_size` rounds up).
    let font = (layout.size().1 as f32 / gtk::pango::SCALE as f32).round() as i32;
    let (above, below) = line_box(style.line_height.0, font);
    view.set_pixels_above_lines(above);
    view.set_pixels_below_lines(below);
    view.set_pixels_inside_wrap(above + below);
}

/// How far to move a multiline placeholder for its first line to stand on
/// the first typed line's baseline. A label's line with a fallback font
/// (CJK in a Latin font) sits lower than the font's own: each run is
/// centered in the line height around its own font, and the line starts at
/// the highest of them. Measured from the config, as the label only takes
/// the style sheet's font and line height on its next frame.
fn placeholder_lift(
    text: &gtk::TextView,
    label: &gtk::Label,
    config: &InputConfig,
    width: i32,
) -> i32 {
    let font = crate::text::main_font_description(&config.style);
    let baseline = |layout: gtk::pango::Layout| {
        layout.set_font_description(Some(&font));
        layout.baseline() as f32 / gtk::pango::SCALE as f32
    };
    let typed = baseline(text.create_pango_layout(Some("Ag")));
    let layout = label.create_pango_layout(Some(&config.placeholder));
    layout.set_width(width.saturating_mul(gtk::pango::SCALE));
    layout.set_wrap(gtk::pango::WrapMode::WordChar);
    if config.style.line_height.0 > 0.0 {
        let attrs = gtk::pango::AttrList::new();
        attrs.insert(gtk::pango::AttrInt::new_line_height_absolute(
            (config.style.line_height.0 * gtk::pango::SCALE as f32) as i32,
        ));
        layout.set_attributes(Some(&attrs));
    }
    (typed + text.pixels_above_lines() as f32 - baseline(layout)).round() as i32
}

/// The whole pixels above and below a line of a font `font` high to make it
/// `line_height` high: none without a line height or if the font is taller.
fn line_box(line_height: f32, font: i32) -> (i32, i32) {
    let extra = (line_height.round() as i32 - font).max(0);
    (extra / 2, extra - extra / 2)
}

/// The horizontal alignment of the text (0: left, 1: right).
fn xalign(align: TextAlign, rtl: bool) -> f32 {
    match align {
        TextAlign::Center => 0.5,
        TextAlign::Right => 1.0,
        TextAlign::Left | TextAlign::Justify => 0.0,
        TextAlign::Auto if rtl => 1.0,
        TextAlign::Auto => 0.0,
    }
}

/// What the input method is told about the field.
fn purpose(config: &InputConfig) -> (gtk::InputPurpose, gtk::InputHints) {
    let purpose = match (config.secure, config.keyboard) {
        (true, KeyboardType::Number) => gtk::InputPurpose::Pin,
        (true, _) => gtk::InputPurpose::Password,
        (false, KeyboardType::Default) => gtk::InputPurpose::FreeForm,
        (false, KeyboardType::Number) => gtk::InputPurpose::Digits,
        (false, KeyboardType::Decimal | KeyboardType::Numeric) => gtk::InputPurpose::Number,
        (false, KeyboardType::NumbersAndPunctuation) => gtk::InputPurpose::FreeForm,
        (false, KeyboardType::Email) => gtk::InputPurpose::Email,
        (false, KeyboardType::Phone) => gtk::InputPurpose::Phone,
        (false, KeyboardType::Url) => gtk::InputPurpose::Url,
    };
    let mut hints = match config.auto_capitalize {
        AutoCapitalize::None => gtk::InputHints::NONE,
        AutoCapitalize::Sentences => gtk::InputHints::UPPERCASE_SENTENCES,
        AutoCapitalize::Words => gtk::InputHints::UPPERCASE_WORDS,
        AutoCapitalize::Characters => gtk::InputHints::UPPERCASE_CHARS,
    };
    hints |= if config.auto_correct {
        gtk::InputHints::SPELLCHECK | gtk::InputHints::WORD_COMPLETION
    } else {
        gtk::InputHints::NO_SPELLCHECK
    };
    if config.secure {
        hints |= gtk::InputHints::PRIVATE;
    }
    (purpose, hints)
}

/// The input's style sheet: GTK's decoration off (the view draws the
/// node's), the font and colors of the config on.
fn css(config: &InputConfig) -> String {
    use std::fmt::Write;
    let s = &config.style;
    let css_color = |c| crate::decor::rgba(c).to_str().to_string();
    let color = css_color(s.color);
    let mut font = String::new();
    if let Some(families) = s.font_family.and_then(|f| css_families(&f.name())) {
        let _ = write!(font, "font-family: {families}; ");
    }
    let _ = write!(
        font,
        "font-size: {}px; font-weight: {}; font-style: {}; letter-spacing: {}px;",
        s.font_size.0,
        s.font_weight,
        if s.italic { "italic" } else { "normal" },
        s.letter_spacing.0,
    );
    let caret = if config.caret_hidden {
        "transparent".to_owned()
    } else {
        config.caret_color.map_or_else(|| color.clone(), css_color)
    };
    let placeholder = config
        .placeholder_color
        .map_or_else(|| format!("alpha({color}, 0.5)"), css_color);
    let mut css = format!(
        "text, textview, textview > text, scrolledwindow, label.nsh-placeholder {{ \
         background: none; border: none; box-shadow: none; outline: none; padding: 0; \
         margin: 0; min-height: 0; min-width: 0; color: {color}; caret-color: {caret}; \
         -gtk-secondary-caret-color: {caret}; {font} }}\n\
         label.nsh-placeholder {{ color: {placeholder}; opacity: 1; }}\n\
         text.nsh-composing, textview.nsh-composing, textview.nsh-composing > text {{ \
         caret-color: transparent; \
         -gtk-secondary-caret-color: transparent; }}\n"
    );
    // Always set: GTK themes draw the selection with the background this
    // sheet clears, and hide it while the window is in the backdrop. iOS
    // tints it with the system blue when there is no `selectionColor`.
    let selection = config
        .selection_color
        .map_or_else(|| "#007aff".to_owned(), css_color);
    let _ = writeln!(
        css,
        "text > selection, textview > text > selection, \
         text > selection:backdrop, textview > text > selection:backdrop {{ \
         background-color: alpha({selection}, 0.3); color: {color}; }}"
    );
    if s.line_height.0 > 0.0 {
        let _ = writeln!(
            css,
            "label.nsh-placeholder {{ line-height: {}px; }}",
            s.line_height.0
        );
    }
    css
}

/// A `fontFamily` as a CSS family list, with the names [`crate::text`]
/// maps; `None` for the desktop's UI font, which GTK widgets use without
/// one (`gtk-font-name`).
fn css_families(name: &str) -> Option<String> {
    let families: Vec<String> = name
        .split(',')
        .map(|f| f.trim().trim_matches(['"', '\'']))
        .filter(|f| !f.is_empty())
        .filter_map(|f| match f {
            "system-ui" | "sans-serif" | "ui-sans-serif" => None,
            "ui-monospace" | "monospace" => Some("monospace".to_owned()),
            "ui-serif" | "serif" => Some("serif".to_owned()),
            f => Some(format!("\"{}\"", f.replace(['"', '\\'], ""))),
        })
        .collect();
    (!families.is_empty()).then(|| families.join(", "))
}

/// The text input `view` holds now (`None`: it is no input).
#[cfg(feature = "dev")]
pub(crate) fn current_text(view: &NshView) -> Option<String> {
    let input = view.state().input.clone()?;
    let text = input.editor.borrow().text();
    Some(text)
}

/// Whether the input `view` inserts what is pasted (`pasteBehavior`).
#[cfg(feature = "dev")]
pub(crate) fn pastes_text(view: &NshView) -> bool {
    view.state().input.clone().is_some_and(|input| {
        input.config.borrow().paste_behavior == nsh_core::PasteBehavior::Insert
    })
}

fn focused_input_view(surface: &Surface) -> Option<NshView> {
    let root = surface.root.upcast_ref::<gtk::Widget>();
    let focus = root.root()?.focus()?;
    if !focus.is_ancestor(root) {
        return None;
    }
    let mut current = Some(focus);
    while let Some(widget) = current {
        if let Some(view) = widget.downcast_ref::<NshView>()
            && view.state().input.is_some()
        {
            return Some(view.clone());
        }
        if &widget == root {
            break;
        }
        current = widget.parent();
    }
    None
}

/// Flushes pending edits on whichever input in `surface` currently has focus
/// before a pointer press is dispatched (e.g. clicking a Send button).
pub(crate) fn flush_focused(surface: &Rc<Surface>) {
    let Some(view) = focused_input_view(surface) else {
        return;
    };
    let Some(input) = view.state().input.clone() else {
        return;
    };
    if let Some(cx) = input.cx.get() {
        cx.flush_change_now();
    }
}

/// Records an explicit commit boundary tied to `barrier_event` on the
/// currently focused input when a pointer press is dispatched to JS.
pub(crate) fn mark_focused_boundary(surface: &Rc<Surface>, barrier_event: u64) {
    let Some(view) = focused_input_view(surface) else {
        return;
    };
    let Some(input) = view.state().input.clone() else {
        return;
    };
    let count = input.count.get();
    let char_len = input.editor.borrow().text().chars().count();
    input.push_boundary(count, char_len, barrier_event);
    surface.track_boundary_input(&view);
}

/// Clears settled commit barriers after an engine turn and flushes any held
/// `onChangeText` edits that waited behind those barriers.
pub(crate) fn events_handled(surface: &Rc<Surface>, handled: u64) {
    let mut tracked = surface.take_boundary_inputs();
    tracked.retain(|weak| {
        let Some(view) = weak.upgrade() else {
            return false;
        };
        let Some(input) = view.state().input.clone() else {
            return false;
        };
        input.clear_settled_boundaries(handled);
        if input.pending.get()
            && !input.has_active_barrier(surface)
            && let Some(cx) = input.cx.get()
        {
            cx.flush_change();
        }
        !input.boundaries.borrow().is_empty()
    });
    surface.restore_boundary_inputs(tracked);
}

fn reconcile_boundary_clear(view: &NshView, input: &InputState, boundary: &CommitBoundary) {
    let editor = input.editor.borrow().clone();
    let current = editor.text();
    let (sel_s, sel_e) = editor.selection();
    let (remainder, new_s, new_e) = boundary.ranges.strip_from(
        &current,
        sel_s.max(0) as usize,
        sel_e.max(0) as usize,
    );
    input.applying.set(true);
    editor.set_text(&remainder);
    editor.select(new_s as i32, new_e as i32);
    input.applying.set(false);
    input.update_placeholder();
    input.pending.set(false);
    let next_count = input.count.get() + 1;
    input.count.set(next_count);
    if let Some(cx) = input.cx.get() {
        if let Some(surface) = cx.surface.upgrade() {
            surface.event(
                view.id(),
                EventKind::ChangeText,
                EventPayload::Text {
                    text: remainder,
                    count: next_count,
                },
            );
        }
        cx.selection_changed();
    }
}

/// `InputValue`: JS's text, unless the user typed since JS saw `count`.
/// When JS clears at an explicit submit/press boundary while newer keystrokes
/// are already in the buffer, strip only the committed text and sync the rest.
pub(crate) fn value(view: &NshView, text: &str, count: u32) {
    let Some(input) = view.state().input.clone() else {
        return;
    };
    let current_count = input.count.get();
    if count < current_count {
        if !text.is_empty() || !input.has_boundary(count) {
            return;
        }
        if input.composition.borrow().is_some() {
            *input.held.borrow_mut() = Some((text.to_owned(), count));
            return;
        }
        if let Some(boundary) = input.take_boundary(count) {
            reconcile_boundary_clear(view, &input, &boundary);
        }
        return;
    }
    if input.composition.borrow().is_some() {
        *input.held.borrow_mut() = Some((text.to_owned(), count));
        return;
    }
    input.boundaries.borrow_mut().clear();
    if input.editor.borrow().text() == text {
        return;
    }
    input.replace_text(text);
}

/// The view's animated values changed (a frame of a native animation):
/// applies an animated text color to the editor.
pub(crate) fn animated(view: &NshView) {
    let (input, color) = {
        let s = view.state();
        let Some(input) = s.input.clone() else { return };
        (input, s.anim.color)
    };
    if input.anim_color.replace(color) == color {
        return;
    }
    let css = color.map_or_else(String::new, |c| {
        let c = crate::decor::rgba(c).to_str();
        format!("text, textview, textview > text {{ color: {c}; }}")
    });
    input.color_provider.load_from_string(&css);
}

/// `InputContent`.
pub(crate) fn content(view: &NshView, content: Bounds<Points>) {
    let Some(input) = view.state().input.clone() else {
        return;
    };
    input.content.set(Some(content));
    place(view, &input);
    // The text wraps again once GTK lays the editor out at its new size
    // (before idle callbacks run).
    if let Some(cx) = input.cx.get() {
        let c = cx.clone();
        glib::idle_add_local_once(move || c.caret_moved());
    }
}

/// An input accessory inserted into `parent`. There is no software
/// keyboard to show it over on the desktop, so it stays unmounted.
pub(crate) fn accessory(_surface: &Rc<Surface>, _parent: &NshView, child: &NshView) {
    log::debug!("input accessory {} is not shown on Linux", child.id());
}

/// `focus()`.
pub(crate) fn focus(view: &NshView) {
    let input = view.state().input.clone();
    if let Some(input) = input {
        input.editor.borrow().focus();
    }
}

/// `blur()`.
pub(crate) fn blur(view: &NshView) {
    let input = view.state().input.clone();
    if let Some(input) = input {
        unfocus(&input.editor.borrow().widget());
    }
}

/// Unfocuses whatever input of the surface has focus.
pub(crate) fn blur_all(surface: &Rc<Surface>) {
    let root = surface.root.upcast_ref::<gtk::Widget>();
    if let Some(window) = root.root()
        && let Some(focus) = window.focus()
        && (focus.is::<gtk::Text>() || focus.is::<gtk::TextView>())
        && focus.is_ancestor(root)
    {
        window.set_focus(None::<&gtk::Widget>);
    }
}

/// `setSelection` (UTF-16 offsets).
pub(crate) fn set_selection(view: &NshView, start: u32, end: u32) {
    let Some(input) = view.state().input.clone() else {
        return;
    };
    let editor = input.editor.borrow().clone();
    let text = editor.text();
    editor.select(
        utf16_to_char(&text, start) as i32,
        utf16_to_char(&text, end) as i32,
    );
}

/// Return or Enter.
fn is_return(key: gtk::gdk::Key) -> bool {
    use gtk::gdk::Key;
    matches!(key, Key::Return | Key::KP_Enter | Key::ISO_Enter)
}

/// Whether a return with `modifiers` submits a multiline input whose
/// return does `behavior`: Shift+Return and Alt+Return insert a line break
/// all the same, as in desktop chat apps.
fn submits(behavior: SubmitBehavior, modifiers: gtk::gdk::ModifierType) -> bool {
    use gtk::gdk::ModifierType as M;
    behavior != SubmitBehavior::Newline && !modifiers.intersects(M::SHIFT_MASK | M::ALT_MASK)
}

/// Whether `key` types (a character, or a line break), replacing the
/// selection rather than deleting it.
fn types(key: gtk::gdk::Key, modifiers: gtk::gdk::ModifierType) -> bool {
    use gtk::gdk::ModifierType as M;
    let shortcut = modifiers.intersects(M::CONTROL_MASK | M::ALT_MASK | M::SUPER_MASK);
    !shortcut && (is_return(key) || key.to_unicode().is_some_and(|c| !c.is_control()))
}

/// Whether `key` is Undo or Redo (Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y), whose
/// edits type no key.
fn undoes(key: gtk::gdk::Key, modifiers: gtk::gdk::ModifierType) -> bool {
    use gtk::gdk::{Key, ModifierType as M};
    modifiers.contains(M::CONTROL_MASK) && matches!(key.to_lower(), Key::z | Key::y)
}

/// The key an insertion reports (`onKeyPress`).
fn key_of(text: &str) -> &str {
    if text == "\n" { "Enter" } else { text }
}

/// Length of `s` in UTF-16 units.
fn utf16_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// The UTF-16 offset of character `chars` of `s` (clamped to its end).
fn char_to_utf16(s: &str, chars: usize) -> u32 {
    s.chars().take(chars).map(char::len_utf16).sum::<usize>() as u32
}

/// The character offset of UTF-16 offset `units` of `s`: an offset inside
/// a surrogate pair moves past the pair; one past the end clamps.
fn utf16_to_char(s: &str, units: u32) -> usize {
    let mut at = 0;
    for (i, c) in s.chars().enumerate() {
        if at >= units as usize {
            return i;
        }
        at += c.len_utf16();
    }
    s.chars().count()
}

/// The longest prefix of `s` that fits in `max` UTF-16 units, cut between
/// characters.
fn clip_utf16(s: &str, max: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &s[..i];
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use glib::translate::ToGlibPtr;

    fn input_texture(window: &gtk::Window, widget: &gtk::Widget) -> gtk::gdk::Texture {
        let snapshot = gtk::Snapshot::new();
        let paintable = gtk::WidgetPaintable::new(Some(widget));
        let (w, h) = (widget.width() as f32, widget.height() as f32);
        paintable.snapshot(&snapshot, w as f64, h as f64);
        window.renderer().unwrap().render_texture(
            &snapshot.to_node().unwrap(),
            Some(&gtk::graphene::Rect::new(0.0, 0.0, w, h)),
        )
    }

    fn input_pixels(texture: &gtk::gdk::Texture) -> Vec<u8> {
        let mut downloader = gtk::gdk::TextureDownloader::new(texture);
        downloader.set_format(gtk::gdk::MemoryFormat::R8g8b8a8Premultiplied);
        downloader.download_bytes().0.as_ref().to_vec()
    }

    #[test]
    fn native_inputs_match_unhinted_reference() {
        crate::gtk_test::run(|| {
            let settings = gtk::Settings::default().unwrap();
            let mut names = vec![
                "gtk-xft-hinting",
                "gtk-xft-hintstyle",
                "gtk-hint-font-metrics",
            ];
            if settings.find_property("gtk-font-rendering").is_some() {
                names.push("gtk-font-rendering");
            }
            let saved: Vec<_> = names
                .iter()
                .map(|name| (*name, settings.property_value(name)))
                .collect();
            crate::app::configure_native_font_rendering();
            let artifacts = std::env::temp_dir().join("deepbot-input-raster");
            std::fs::create_dir_all(&artifacts).unwrap();
            let mut mismatches = Vec::new();
            let mut contexts = Vec::new();
            for size in [14.0, 15.0, 16.0] {
                for kind in ["line", "area", "placeholder"] {
                    let config = InputConfig {
                        style: ResolvedTextStyle {
                            font_size: Points(size),
                            line_height: Points(size * 1.6),
                            font_family: Some(nsh_core::FontFamily::new("Noto Sans CJK SC")),
                            ..Default::default()
                        },
                        caret_hidden: true,
                        placeholder: "消息 记忆 回复 息".into(),
                        placeholder_color: Some(nsh_core::Color(0x000000ff)),
                        ..Default::default()
                    };
                    let (host, widget): (gtk::Widget, gtk::Widget) = match kind {
                        "line" => {
                            let Editor::Line(t) = new_editor(false) else {
                                unreachable!()
                            };
                            t.set_text("消息 记忆 回复 息");
                            let w: gtk::Widget = t.upcast();
                            (w.clone(), w)
                        }
                        "area" => {
                            let Editor::Area { scroller, view } = new_editor(true) else {
                                unreachable!()
                            };
                            view.buffer().set_text("消息 记忆 回复 息");
                            (scroller.upcast(), view.upcast())
                        }
                        _ => {
                            let label = gtk::Label::new(Some("消息 记忆 回复 息"));
                            label.add_css_class("nsh-placeholder");
                            label.set_xalign(0.0);
                            let w: gtk::Widget = label.upcast();
                            (w.clone(), w)
                        }
                    };
                    let provider = gtk::CssProvider::new();
                    provider.load_from_string(&css(&config));
                    add_provider(&widget, &provider);
                    let window = gtk::Window::builder()
                        .default_width(340)
                        .default_height(40)
                        .child(&host)
                        .build();
                    window.present();
                    crate::gtk_test::wait_until(|| widget.height() > 0);
                    let settled = std::time::Instant::now() + std::time::Duration::from_millis(40);
                    crate::gtk_test::wait_until(|| std::time::Instant::now() >= settled);
                    let context = widget.pango_context();
                    // The safe bindings expose only the setter; copy the borrowed options.
                    let options = unsafe {
                        let raw = pangocairo::ffi::pango_cairo_context_get_font_options(
                            context.to_glib_none().0,
                        );
                        assert!(!raw.is_null());
                        pangocairo::cairo::FontOptions::from_raw_full(
                            pangocairo::cairo::ffi::cairo_font_options_copy(raw),
                        )
                    };
                    if options.hint_style() != pangocairo::cairo::HintStyle::None
                        || options.hint_metrics() != pangocairo::cairo::HintMetrics::Off
                    {
                        contexts.push((kind, size));
                    }
                    let actual = input_texture(&window, &widget);
                    let mut options = options;
                    options.set_hint_style(pangocairo::cairo::HintStyle::None);
                    options.set_hint_metrics(pangocairo::cairo::HintMetrics::Off);
                    pangocairo::functions::context_set_font_options(&context, Some(&options));
                    widget.queue_resize();
                    widget.queue_draw();
                    let settled = std::time::Instant::now() + std::time::Duration::from_millis(40);
                    crate::gtk_test::wait_until(|| std::time::Instant::now() >= settled);
                    let expected = input_texture(&window, &widget);
                    let actual_pixels = input_pixels(&actual);
                    let expected_pixels = input_pixels(&expected);
                    assert_eq!(actual_pixels.len(), expected_pixels.len());
                    assert!(actual_pixels.chunks_exact(4).any(|pixel| pixel[3] >= 128));
                    let different = actual_pixels
                        .chunks_exact(4)
                        .zip(expected_pixels.chunks_exact(4))
                        .filter(|(a, b)| a != b && a[3].max(b[3]) >= 128)
                        .count();
                    eprintln!("kind={kind} size={size} ink_pixels={different}");
                    let result = if different == 0 {
                        "matched"
                    } else {
                        "mismatch"
                    };
                    let backend = window.renderer().unwrap().type_().name();
                    actual
                        .save_to_png(
                            artifacts.join(format!("{backend}-{result}-{kind}-{size}-actual.png")),
                        )
                        .unwrap();
                    expected
                        .save_to_png(
                            artifacts
                                .join(format!("{backend}-{result}-{kind}-{size}-expected.png")),
                        )
                        .unwrap();
                    if different > 0 {
                        mismatches.push((kind, size, different));
                    }
                    window.destroy();
                }
            }
            for (name, value) in saved {
                settings.set_property_from_value(name, &value);
            }
            assert!(
                mismatches.is_empty(),
                "native input glyphs differ: {mismatches:?}"
            );
            assert!(
                contexts.is_empty(),
                "native input contexts still use hinting: {contexts:?}"
            );
        });
    }

    #[test]
    fn line_boxes() {
        assert_eq!(line_box(24.0, 18), (3, 3));
        assert_eq!(line_box(25.0, 18), (3, 4));
        assert_eq!(line_box(0.0, 18), (0, 0));
        assert_eq!(line_box(12.0, 18), (0, 0));
    }

    /// The caret is the font's height, centered in a line of the configured
    /// height.
    #[test]
    fn a_line_height_keeps_the_caret_at_the_fonts_height() {
        crate::gtk_test::run(|| {
            let view = gtk::TextView::new();
            view.buffer().set_text("one\ntwo");
            let style = ResolvedTextStyle {
                font_size: Points(15.0),
                line_height: Points(24.0),
                ..Default::default()
            };
            // The text view's own font, as `css` gives it: the line box is
            // measured for it, and the theme's may be another height.
            let provider = gtk::CssProvider::new();
            provider.load_from_string("textview { font-size: 15px; }");
            add_provider(&view, &provider);
            set_line_box(&view, &style);
            let window = gtk::Window::new();
            window.set_child(Some(&view));
            window.present();
            crate::gtk_test::wait_until(|| view.height() > 0);
            let buffer = view.buffer();
            let (first, _) = view.cursor_locations(Some(&buffer.start_iter()));
            let (second, _) = view.cursor_locations(Some(&buffer.end_iter()));
            window.destroy();
            assert_eq!(second.y() - first.y(), 24);
            assert!(first.height() < 24, "caret {}", first.height());
            assert_eq!(first.y(), (24 - first.height()) / 2);
        });
    }

    /// Whether `view` draws something red: the caret of the test below.
    fn draws_red(window: &gtk::Window, view: &gtk::TextView) -> bool {
        let paintable = gtk::WidgetPaintable::new(Some(view));
        let snapshot = gtk::Snapshot::new();
        let (w, h) = (view.width() as f32, view.height() as f32);
        paintable.snapshot(&snapshot, f64::from(w), f64::from(h));
        let bounds = gtk::graphene::Rect::new(0.0, 0.0, w, h);
        let Some(node) = snapshot.to_node() else {
            return false;
        };
        let texture = window
            .renderer()
            .expect("a shown window has a renderer")
            .render_texture(&node, Some(&bounds));
        let mut downloader = gtk::gdk::TextureDownloader::new(&texture);
        downloader.set_format(gtk::gdk::MemoryFormat::R8g8b8a8Premultiplied);
        let (bytes, _) = downloader.download_bytes();
        bytes
            .as_chunks::<4>()
            .0
            .iter()
            .any(|p| p[0] > 160 && p[1] < 80 && p[2] < 80 && p[3] > 160)
    }

    /// GTK draws an area's caret at the start of the preedit text.
    #[test]
    fn a_composing_area_hides_its_caret() {
        crate::gtk_test::run(|| {
            let view = gtk::TextView::new();
            view.buffer().set_text("one");
            let config = InputConfig {
                caret_color: Some(nsh_core::Color(0xff0000ff)),
                ..Default::default()
            };
            let provider = gtk::CssProvider::new();
            provider.load_from_string(&css(&config));
            add_provider(&view, &provider);
            let window = gtk::Window::new();
            window.set_child(Some(&view));
            window.present();
            crate::gtk_test::wait_until(|| view.height() > 0);
            view.grab_focus();
            view.set_cursor_visible(true);
            let shown = crate::gtk_test::wait_until(|| draws_red(&window, &view));
            view.add_css_class("nsh-composing");
            // The caret blinks: it has to stay away for longer than a blink.
            let settled = std::time::Instant::now() + std::time::Duration::from_millis(200);
            crate::gtk_test::wait_until(|| std::time::Instant::now() >= settled);
            let until = std::time::Instant::now() + std::time::Duration::from_millis(2500);
            let mut hidden = true;
            crate::gtk_test::wait_until(|| {
                hidden &= !draws_red(&window, &view);
                std::time::Instant::now() >= until
            });
            window.destroy();
            assert!(shown, "the caret shows before composing");
            assert!(hidden, "the caret hides while composing");
        });
    }

    #[test]
    fn utf16_offsets() {
        let s = "a😀b";
        assert_eq!(utf16_len(s), 4);
        assert_eq!(char_to_utf16(s, 0), 0);
        assert_eq!(char_to_utf16(s, 1), 1);
        assert_eq!(char_to_utf16(s, 2), 3);
        assert_eq!(char_to_utf16(s, 3), 4);
        assert_eq!(char_to_utf16(s, 9), 4);
        assert_eq!(utf16_to_char(s, 0), 0);
        assert_eq!(utf16_to_char(s, 1), 1);
        assert_eq!(utf16_to_char(s, 2), 2);
        assert_eq!(utf16_to_char(s, 3), 2);
        assert_eq!(utf16_to_char(s, 4), 3);
        assert_eq!(utf16_to_char(s, 99), 3);
    }

    #[test]
    fn max_length_clipping() {
        assert_eq!(clip_utf16("hello", 3), "hel");
        assert_eq!(clip_utf16("hello", 9), "hello");
        assert_eq!(clip_utf16("hello", 0), "");
        // A pair is never split.
        assert_eq!(clip_utf16("a😀", 2), "a");
        assert_eq!(clip_utf16("a😀", 3), "a😀");
        assert_eq!(clip_utf16("中文", 1), "中");
    }

    #[test]
    fn keys() {
        assert_eq!(key_of("\n"), "Enter");
        assert_eq!(key_of("x"), "x");
    }

    #[test]
    fn typing_keys() {
        use gtk::gdk::{Key, ModifierType as M};
        assert!(types(Key::a, M::empty()));
        assert!(types(Key::A, M::SHIFT_MASK));
        assert!(types(Key::Return, M::empty()));
        assert!(!types(Key::BackSpace, M::empty()));
        assert!(!types(Key::Delete, M::empty()));
        assert!(!types(Key::x, M::CONTROL_MASK));
        assert!(undoes(Key::z, M::CONTROL_MASK));
        assert!(undoes(Key::Z, M::CONTROL_MASK | M::SHIFT_MASK));
        assert!(!undoes(Key::z, M::empty()));
    }

    #[test]
    fn returns_that_submit() {
        use gtk::gdk::ModifierType as M;
        assert!(submits(SubmitBehavior::Submit, M::empty()));
        assert!(submits(SubmitBehavior::BlurAndSubmit, M::CONTROL_MASK));
        assert!(!submits(SubmitBehavior::Submit, M::SHIFT_MASK));
        assert!(!submits(SubmitBehavior::BlurAndSubmit, M::ALT_MASK));
        assert!(!submits(SubmitBehavior::Newline, M::empty()));
    }

    #[test]
    fn families() {
        assert_eq!(css_families("system-ui"), None);
        assert_eq!(css_families("ui-monospace").as_deref(), Some("monospace"));
        assert_eq!(
            css_families("Inter, 'Noto Sans', serif").as_deref(),
            Some("\"Inter\", \"Noto Sans\", serif")
        );
    }

    #[test]
    fn alignment() {
        assert_eq!(xalign(TextAlign::Auto, false), 0.0);
        assert_eq!(xalign(TextAlign::Auto, true), 1.0);
        assert_eq!(xalign(TextAlign::Center, true), 0.5);
    }

    #[test]
    fn committed_ranges_track_insert_delete_and_cjk_unicode() {
        // Append after submit keeps suffix and shifts caret relative to remainder.
        let mut r = CommittedRanges::whole(5);
        r.on_insert(5, 4);
        assert_eq!(r.strip_from("helloNEXT", 9, 9), ("NEXT".into(), 4, 4));

        // Middle insertion splits committed range cleanly.
        let mut r = CommittedRanges::whole(5);
        r.on_insert(2, 1);
        assert_eq!(r.strip_from("heXllo", 3, 3), ("X".into(), 1, 1));

        // Backspace into committed prefix shrinks it; typing thereafter stays.
        let mut r = CommittedRanges::whole(5);
        r.on_delete(3, 5); // "hel"
        r.on_insert(3, 1); // "hel!"
        assert_eq!(r.strip_from("hel!", 4, 4), ("!".into(), 1, 1));

        // Selecting all committed text and replacing clears boundary completely.
        let mut r = CommittedRanges::whole(5);
        r.on_delete(0, 5);
        r.on_insert(0, 3);
        assert_eq!(r.strip_from("new", 3, 3), ("new".into(), 3, 3));

        // CJK + emoji char indexing strips exact submitted prefix and adjusts caret.
        let mut r = CommittedRanges::whole("你好😀".chars().count());
        r.on_insert(3, 2);
        assert_eq!(r.strip_from("你好😀世界", 5, 5), ("世界".into(), 2, 2));
    }

    #[test]
    fn boundary_clear_reconciles_gtk_input_and_preserves_stale_guard() {
        crate::gtk_test::run(|| {
            let surface = crate::gtk_test::surface();
            let view = NshView::new(10, nsh_core::ViewKind::Input);
            create(&surface, &view);
            let cfg = InputConfig {
                multiline: true,
                ..Default::default()
            };
            config(&surface, &view, &cfg);
            let input = view.state().input.clone().unwrap();
            let editor = input.editor.borrow().clone();

            // Simulate typing "old draft" at count=3.
            let Editor::Area { view: tv, .. } = &editor else {
                unreachable!();
            };
            let buf = tv.buffer();
            buf.set_text("old draft");
            input.count.set(3);
            input.pending.set(false);
            let char_len = buf.char_count() as usize;
            input.push_boundary(3, char_len, 1);

            // User immediately types "NEW" before async clear arrives -> count bumps to 6.
            let mut end = buf.end_iter();
            buf.insert(&mut end, "NEW");
            input.count.set(6);
            assert_eq!(editor.text(), "old draftNEW");

            // 1. Stale non-empty value at old count is STILL blocked by count guard!
            value(&view, "old stale", 3);
            assert_eq!(editor.text(), "old draftNEW");

            // 2. Stale empty clear NOT matching any boundary count is STILL blocked!
            value(&view, "", 2);
            assert_eq!(editor.text(), "old draftNEW");

            // 3. Clear matching boundary count=3 strips "old draft" and keeps "NEW".
            value(&view, "", 3);
            assert_eq!(editor.text(), "NEW");
            assert!(input.count.get() > 6);
            assert_eq!(editor.caret(), 3);

            // 4. IME composition holds boundary clear until composition commits CJK chars.
            input.count.set(10);
            input.push_boundary(10, 3, 2);
            *input.composition.borrow_mut() = Some("ni".into());
            value(&view, "", 10);
            assert!(input.held.borrow().is_some());
            assert_eq!(editor.text(), "NEW");
            *input.composition.borrow_mut() = None;
            let mut end = buf.end_iter();
            buf.insert(&mut end, "你");
            input.count.set(11);
            let held = input.held.borrow_mut().take().unwrap();
            value(&view, &held.0, held.1);
            assert_eq!(editor.text(), "你");
        });
    }
}
