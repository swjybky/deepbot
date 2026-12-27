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

The Linux/desktop app icon `assets/deepbot.png` (set as `icon` in `nsh.json`) and the macOS icon
`assets/deepbot-macos.png` (passed with `--icon` for macOS packaging in
`scripts/release/package.mjs` and [local macOS](../../docs/local-macos.md)) use the same unified
modern 2D fused "DB" tangent-ribbon app icon design (a 1024×1024 canvas with transparent margins
and an 824 px `n=5` superellipse tile in a sky-cobalt to DeepBot violet gradient
`#4792FF → #5952FA → #6F35F2` with a continuous G1-tangent woven white `DB` monogram on a 2:1
circular radius ratio so macOS, Linux, and Windows show it crisply on both light and dark Docks
from 16 px to 512 px).
Vector geometry lives in `assets/deepbot-macos.svg`; re-render the SVG, 1024×1024 desktop/macOS
PNGs, 192×192 legacy Android PNG, and Android adaptive icon XML layers together via
`python3 scripts/render-app-icon.py`.
The Android adaptive launcher icon uses the matching gradient background and fused `DB`
tangent-ribbon foreground/monochrome vector layers in `apps/mobile/android-host/res/`
(`drawable-anydpi-v26/deepbot.xml`).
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
