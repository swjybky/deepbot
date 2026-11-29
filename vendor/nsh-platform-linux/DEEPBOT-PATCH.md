# DeepBot Linux backend patch

Source: `longbridge/nsh`, commit `e626a8dd8f8d8b277b9507cfd5ac74d0e67020f3`,
crate `nsh-platform-linux` 0.4.0, Apache-2.0.

The engine measures with `HintStyle::None`. The drawing thread must load its
fonts with the same options; `HintStyle::Slight` produces clipped CJK strokes
at intermediate sizes (notably 14 and 15) on GTK 4.22.4. The regression compares
the actual NSH render node against the original Pango layout at all seven
DeepBot text sizes. GPU rendering matches pixel for pixel. Cairo may differ
on a few faint antialias fringe pixels, so the assertion compares visible ink
(alpha >= 128); it still fails on the missing strokes before the fix.

Native GTK inputs use a separate Pango context. GTK 4.16+ automatic font
rendering also selects `HintStyle::Slight` with unhinted metrics, independently
of `src/text.rs`. `src/app.rs` configures the standalone host's process-local
GTK settings for manual, unhinted rendering before creating its window. The
enum is resolved dynamically to retain compatibility with GTK 4.14. This does
not write GNOME settings or change the policy of apps embedding `AppView`.
`src/text_input.rs` adds a native regression covering GtkText, GtkTextView and
placeholder GtkLabel at sizes 14, 15 and 16. Before the patch, the size-15 line
input differs from the unhinted reference by 687 visible ink pixels and its
placeholder by 533. After the patch all nine cases match under GL, Vulkan and
Cairo, and every input context has unhinted fonts and metrics.

Production changes are in `src/text.rs`, `src/app.rs` and `src/scroll.rs`;
regressions are in `src/text.rs`, `src/text_input.rs` and `src/scroll.rs`. The upstream font test
asset and its OFL license are included locally so the crate's tests compile
outside the NSH monorepo. `.cargo/config.toml`
applies this patch to both the app and NSH's generated host workspace. Remove
the override when an upgraded NSH release includes the equivalent fix.

Run from the repository root on Linux with a display:

```sh
CARGO_TARGET_DIR="$PWD/apps/desktop/target" cargo test --manifest-path vendor/nsh-platform-linux/Cargo.toml cjk_raster_matches_measured_layout -- --nocapture
CARGO_TARGET_DIR="$PWD/apps/desktop/target" cargo test --manifest-path vendor/nsh-platform-linux/Cargo.toml native_inputs_match_unhinted_reference -- --nocapture
```

Set `GSK_RENDERER` to `gl`, `vulkan` or `cairo` to check each renderer.

## Selection focus does not scroll

`selectable_view::apply` focuses a selectable view (`<View selectable>`) once
a pointer drag or double click selects in it, so that the view hears Ctrl+C,
Ctrl+A and Escape. `scroll::reveal` scrolled every newly focused view into
view, start first when it does not fit. DeepBot's whole conversation is one
selectable view, so the first selection after the focus was elsewhere animated
a long chat to its top while the button was still down, and the selection then
followed the pointer into old messages. `reveals_on_focus` in `src/scroll.rs`
skips the reveal when the focused widget is a selectable view itself. Other
focused views, including fields inside such a view, are still revealed, and the
drag's edge autoscroll in `selectable_view.rs` is unchanged.

```sh
CARGO_TARGET_DIR="$PWD/apps/desktop/target" cargo test --manifest-path vendor/nsh-platform-linux/Cargo.toml a_selection_area_taking_the_focus_keeps_its_scroll_view_still
```

The test fails without the guard (the area's focus moves the scroll view from
1800 to its top) and passes with it. Native before/after evidence is in
`test/chat/2026-11-25/223500-selection-scroll/`. DeepBot's
`InputTypographyFixture.tsx` exercises its actual TextField and MessageInput,
including entered text, placeholders, typing, clearing and submitting.

## Explicit submit/press commit boundaries preserve rapid post-send typing

When JS clears an input after Enter (`SubmitEditing`) or Send button click
(`Press`), `InputValue` arrives asynchronously on the GTK main thread carrying the
edit `count` seen at submission. Any character typed in between increments GTK's
`count`, causing the `count < input.count.get()` stale-value guard to drop the
clear and concatenate the old draft onto the new text (or, on click without an
input flush, merge post-click characters into the submitted text).

`src/surface.rs`, `src/native.rs`, `src/system.rs`, `src/input.rs` and
`src/text_input.rs` address this without weakening the `count` guard or adding
artificial delays:

1. `Surface` serializes `dispatch_event` through `EventSender` with a 1-based
   sequence matching `MountSink::handled` from `nsh-engine`.
2. Both `submitted()` (Enter) and `press_out()` (`EventKind::Press`, via
   `text_input::flush_focused`) flush pending `ChangeText` edits immediately
   before dispatching the submit/press event, and record a `CommitBoundary`
   (`count`, tracked character ranges, and turn barrier event sequence).
3. User insertions and deletions update the boundary's committed character ranges;
   idle `flush_change()` holds newer edits until the barrier event is handled so
   in-flight keystrokes do not overwrite JS before `Press` / `SubmitEditing` clears
   the draft.
4. When a clear (`text == ""`) arrives with `count < input.count.get()` matching a
   recorded `CommitBoundary` (directly or after `composition_ended` drains `held`),
   only the committed ranges are stripped, preserving newer text and selection,
   bumping `count`, and immediately emitting `ChangeText` for the remainder. Non-boundary
   stale updates are still rejected by `count < input.count.get()`.

## Clipboard image paste, local image URIs, and metadata suppression

- `vendor/paste_image.rs`, `vendor/nsh-platform-linux/src/system.rs` (`read_pasted`), and `vendor/nsh-platform-linux/src/text_input.rs` (`Ctx::pasting`):
  - Reads direct `image/png`, `image/jpeg`, `image/webp`, converts `gdk::Texture` / GIF / BMP / TIFF / ICO to PNG, resolves local image files from `text/uri-list` (`gdk::FileList`) and `x-special/gnome-copied-files` (including `.pic` and extensionless images via magic-byte sniffing even when paired with image MIME types), and falls back to `<img src="data:.../file://...">` in `text/html`.
  - Defers synchronous GTK text insertion when images or files are present on the clipboard so filename/path metadata (`text/plain`) is suppressed when image files resolve while preserving real text captions.

Run regression tests under a display (`xvfb-run -a`):

```sh
CARGO_TARGET_DIR="$PWD/apps/desktop/target" cargo test --manifest-path vendor/nsh-platform-linux/Cargo.toml committed_ranges_
CARGO_TARGET_DIR="$PWD/apps/desktop/target" cargo test --manifest-path vendor/nsh-platform-linux/Cargo.toml boundary_clear_
CARGO_TARGET_DIR="$PWD/apps/desktop/target" cargo test --manifest-path vendor/nsh-platform-linux/Cargo.toml paste_image
CARGO_TARGET_DIR="$PWD/apps/desktop/target" cargo test --manifest-path vendor/nsh-platform-linux/Cargo.toml read_pasted_
```
