# DeepBot desktop

NSH mixed app: `App.tsx` sets up the window and mounts `ui/` (TSX on QuickJS); this directory is also a Rust crate (`Cargo.toml`, `src/`; `nsh.json` `"rust": "."`)
whose `#[native_module("deepbot/native")]` exports the `Agent` module (wrapped by `ui/services/agent.ts`).

`Agent` spawns the Pi Durable sidecar (`packages/agent`) with Node and relays JSON lines:
`Agent.start()`, `Agent.send(line)`, `await Agent.next()`. Env overrides: `DEEPBOT_AGENT` (script path),
`DEEPBOT_NODE` (node binary).

Run the app locally with `./start.sh` from the repository root; `pnpm test:ui` runs `nsh test`.

```sh
nsh package --target linux
```

Keep the `nsh-*` dependencies in `Cargo.toml` at the version of the `nsh` CLI you run.

The white Bloub octopus in [assets/deepbot-mark.svg](assets/deepbot-mark.svg) is the shared launcher
artwork, derived from `@meowsora/bloub-core`'s `octopus` silhouette and `natural` gaze. Keep the
silhouette and both eye cutouts in one path on the 1024×1024 canvas. Run
`python3 scripts/render-app-icon.py` from the repository root to apply the blue-to-violet tile and
regenerate the platform icons. Use Chrome or Chromium for the drop shadows. The checked-in PNGs were
rendered with Chrome and Pillow. The CairoSVG fallback omits the shadows.

Linux and Windows use `assets/deepbot.png` via `nsh.json`. The [macOS packaging step](../../docs/local-macos.md)
uses the identical `assets/deepbot-macos.png`. The full composition is in `assets/deepbot-macos.svg`.
The [Android preview](../../docs/app-icon/android.png) shows the 192×192 legacy PNG and
example masks for the adaptive and monochrome layers referenced by
`apps/mobile/android-host/res/drawable-anydpi-v26/deepbot.xml`.
See the [design candidates](../../docs/app-icon/candidates.png) and compare 16–512 px icons
on [light](../../docs/app-icon/dock-light.png) and [dark](../../docs/app-icon/dock-dark.png) Docks.

On Linux, run `node scripts/install-desktop.mjs` from the
repository root to add this checkout to the application launcher with the same icon.
It starts `start.sh` in development mode; rerun the installer after moving the checkout
or changing the icon. Requires `desktop-file-utils` for validation and cache updates.

The theme uses `Noto Sans CJK SC` for consistent Simplified Chinese glyphs. On Linux, install
`fonts-noto-cjk`; do not rely on the locale's default CJK fallback, which can select Japanese glyph
variants such as a visibly narrower “复”. Font availability on other platforms needs separate validation.

The Linux backend uses the local patch described in
[vendor/nsh-platform-linux/DEEPBOT-PATCH.md](../../vendor/nsh-platform-linux/DEEPBOT-PATCH.md).
It keeps font measurement and raster hinting consistent to prevent missing CJK strokes at medium
sizes, including the separate GTK input and placeholder contexts. It configures font rendering
only in the standalone app process. It also keeps a text selection from scrolling the chat: a
selectable view that takes the focus for its selection is not scrolled into view. Cargo applies it
to NSH's generated host through the repository's `.cargo/config.toml`.
After changing this native patch, close the old desktop process and run `./start.sh` again; TSX hot
reload does not replace an already loaded native host.
