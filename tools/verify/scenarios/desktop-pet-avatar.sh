#!/usr/bin/env bash
# The normal desktop-pet scenario deliberately tests pure Wayland. The companion
# window needs its own Xwayland server inside the verify compositor.
set -euo pipefail
for tool in Xwayland xcompmgr xdotool import magick nsh; do command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 1; }; done
verify_pet() { pnpm --silent verify "$@"; }
instance=$(verify_pet env start)
field() { node -p "JSON.parse(require('fs').readFileSync(0, 'utf8')).$1" <<<"$instance"; }
run=$(field run)
cleanup_pet() {
  for pid in "${driver:-}" "${compositor:-}" "${server:-}"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  done
  verify_pet env stop --run "$run" >&2
}
trap cleanup_pet EXIT
verify_pet env doctor --run "$run" >&2
rt=$(field runtime)
dir=$(field evidence)/01-desktop-pet-avatar
unset DISPLAY
XDG_RUNTIME_DIR="$rt" WAYLAND_DISPLAY="$(field display)" Xwayland -displayfd 3 \
  -geometry 1280x680 -nolisten tcp -noreset -shm 3>"$rt/display-number" &
server=$!
for i in {1..100}; do [[ -s "$rt/display-number" ]] && break; sleep .05; done
number=$(cat "$rt/display-number")
[[ $number =~ ^[0-9]+$ ]]
export DISPLAY=":$number"
xcompmgr -n &
compositor=$!

# Only restore the private display inside this drive. verify strips the user's DISPLAY.
export PET_NSH=$(command -v nsh) PET_DISPLAY=$DISPLAY
cat >"$rt/nsh" <<'SH'
#!/bin/sh
export DISPLAY="$PET_DISPLAY" GDK_BACKEND=wayland,x11
exec "$PET_NSH" "$@"
SH
chmod 700 "$rt/nsh"

drive_picker() {
  local window
  window=$(timeout 120 xdotool search --sync --onlyvisible --name '^DeepBot Pet$')
  eval "$(xdotool getwindowgeometry --shell "$window")"
  # Fresh instance, right edge, scale 1. Offsets from the pet's anchor in geometry.rs.
  local x=$((X+50)) y=$((Y+62))
  click_slot() { xdotool mousemove "$((x+$1))" "$((y+$2))" click 1; sleep .25; }
  capture_picker() { import -window root -crop "405x240+$((x-347))+$((y-122))" +repage "$dir/$1.png"; }
  sleep .5
  click_slot 0 0
  click_slot -76 0
  capture_picker picker
  click_slot -200 28
  capture_picker blue
  # Sample the body between the eyes, away from animated highlights and menu buttons.
  [[ $(magick "$dir/picker.png" -format '%[fx:p{347,132}.r>p{347,132}.b]' info:) == 1 ]]
  [[ $(magick "$dir/blue.png" -format '%[fx:p{347,132}.b>p{347,132}.r]' info:) == 1 ]]
  for i in {1..120}; do [[ -s "$dir/main-unchanged.png" ]] && break; sleep .05; done
  [[ -s "$dir/main-unchanged.png" ]]
  click_slot -60 -47
}
drive_picker &
driver=$!
PATH="$rt:$PATH" verify_pet ui steps --run "$run" --name desktop-pet-avatar <<'JS'
await app.waitFor("id:sidebar-create", {timeout: 20000});
await app.press("id:sidebar-create");
await app.waitFor("id:create-bot-name");
await app.type("id:create-bot-name", "海蓝");
await app.press("label:轮廓 水滴");
await app.press("label:晴空蓝");
await app.press("id:create-bot-submit");
await app.waitFor("id:sidebar-column >> text:海蓝");
await app.press("id:sidebar-column >> text:小菜");
await app.press("id:sidebar-account");
await app.waitFor("id:settings-pet-enabled");
await app.press("id:settings-pet-enabled");
await app.keyboard.press("Escape");
await app.wait(2400);
await app.waitFor("id:bot-pill >> text:小菜");
await app.screenshot(EVIDENCE+"/main-unchanged.png");
await app.waitFor("id:bot-pill >> text:海蓝", {timeout: 6000});
await app.screenshot(EVIDENCE+"/quick-input.png");
JS
wait "$driver"
unset driver
