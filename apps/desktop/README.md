# DeepBot desktop

NSH mixed app: `App.tsx` sets up the window and mounts `ui/` (TSX on QuickJS; layers and design rules in
[DESIGN.md](../../DESIGN.md)); this directory is also a Rust crate (`Cargo.toml`, `src/`; `nsh.json` `"rust": "."`)
whose `#[native_module("deepbot/native")]` exports the `Agent` module (wrapped by `ui/services/agent.ts`).

`Agent` spawns the Pi Durable sidecar (`packages/agent`) with Node and relays JSON lines:
`Agent.start()`, `Agent.send(line)`, `await Agent.next()`. Env overrides: `DEEPBOT_AGENT` (script path),
`DEEPBOT_NODE` (node binary).

Check and verify changes only through the [verify skill](../../skills/verify/SKILL.md):
`pnpm --silent verify check` from the repository root already runs Clippy, `nsh check` and
`nsh test`. Run the app locally with `./start.sh` from the repository root.

```sh
nsh package --target linux
```

Keep the `nsh-*` dependencies in `Cargo.toml` at the version of the `nsh` CLI you run.

The Linux/desktop app icon `assets/deepbot.png` (set as `icon` in `nsh.json`) and the macOS icon
`assets/deepbot-macos.png` (passed with `--icon` for macOS packaging in
`scripts/release/package.mjs` and [local macOS](../../docs/local-macos.md)) use the same unified
flat 2D peeking Bot design, both rendered from `assets/deepbot-macos.svg` (a 1024×1024 canvas
with transparent margins and an 824 px `n=5` superellipse tile, pure `#FFFFFF` background and
eyes, and `#6A2CF0` peeking body so macOS and Linux show it cleanly on light and dark surfaces).
After editing `assets/deepbot-macos.svg`, re-render both PNGs at 1024×1024 with transparent margins,
for example
`google-chrome --headless=new --hide-scrollbars --default-background-color=00000000 --window-size=1024,1024 --screenshot=apps/desktop/assets/deepbot-macos.png file://$PWD/apps/desktop/assets/deepbot-macos.svg && cp apps/desktop/assets/deepbot-macos.png apps/desktop/assets/deepbot.png`.
The Android launcher icon uses the same `#FFFFFF` background, `#6A2CF0` peeking body, and `#FFFFFF`
eyes as vector layers in `apps/mobile/android-host/res/` (`drawable-anydpi-v26/deepbot.xml`); keep
them in step.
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
