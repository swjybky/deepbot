#!/usr/bin/env bash
# Native GTK4 + Xwayland visual & behavioral verification for desktop pet single-instance guard
# and simplified idle actions (standby -> listening with headphones/notes -> sleeping with Zzz),
# plus right-click & notification bubble interruption inside an isolated verify instance.
set -euo pipefail
for tool in Xwayland xdotool import magick nsh; do
  command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 1; }
done

verify_pet() { pnpm --silent verify "$@"; }
instance=$(verify_pet env start)
field() { node -p "JSON.parse(require('fs').readFileSync(0, 'utf8')).$1" <<<"$instance"; }
run=$(field run)
rt=$(field runtime)
ev=$(field evidence)/01-desktop-pet-idle
entry="apps/desktop/verify-entry.${run}-idle.tsx"
entry_dup="apps/desktop/verify-entry.${run}-dup.tsx"
mkdir -p "$ev"

cleanup_pet() {
  for pid in "${driver:-}" "${dup_proc:-}" "${server:-}"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  done
  rm -f "$entry" "$entry_dup"
  verify_pet env stop --run "$run" >&2
}
trap cleanup_pet EXIT

verify_pet env doctor --run "$run" >&2

unset DISPLAY
XDG_RUNTIME_DIR="$rt" WAYLAND_DISPLAY="$(field display)" Xwayland -displayfd 3 \
  -geometry 1280x680 -nolisten tcp -noreset -shm 3>"$rt/display-number" &
server=$!
for i in {1..100}; do [[ -s "$rt/display-number" ]] && break; sleep .05; done
number=$(cat "$rt/display-number")
[[ $number =~ ^[0-9]+$ ]]
export DISPLAY=":$number"

# Write a temporary gitignored entry that mounts production App.tsx unchanged
# and configures fast deterministic idle intervals (1.4s listening, 4.8s sleeping)
# so standby, listening, sleeping, and interruption execute end-to-end in ~14s.
cat >"$entry" <<'TSX'
import "./App";
import {
  configurePetIdleSchedule,
  deliverPetNotification,
  isPetActive,
} from "./ui/state/desktop-pet";

configurePetIdleSchedule({
  timings: {
    listeningAfterMs: 1_400,
    sleepingAfterMs: 4_800,
  },
  localClock: () => ({ hour: 14, minute: 0 }),
});

// After the pet enters sleeping (post-right-click interruption -> 1.4s listening -> 4.8s sleeping),
// deliver a real notification bubble to verify instant wake-up and intact bubble rendering.
const poll = setInterval(() => {
  if (!isPetActive()) return;
  clearInterval(poll);
  setTimeout(() => {
    void deliverPetNotification({
      id: "verify-idle-wake-bubble",
      kind: "message",
      botId: "xiaobo",
      botName: "小波",
      botColor: "#6A2CF0",
      threadId: "dm:xiaobo",
      createdAt: Date.now(),
      payload: {
        title: "小波",
        body: "新提醒到达：已立即打断睡觉并恢复待命",
        botId: "xiaobo",
        tag: "verify-idle-wake",
      },
    });
  }, 11_800);
}, 100);
TSX

cat >"$entry_dup" <<'TSX'
import "./App";
TSX

DATA_DIR=$(field data)
MODEL_URL=$(field modelUrl)
WAYLAND_SOCK=$(field display)
DBUS_ADDR=$(cat "$rt/bus-address")

drive_idle() {
  local win
  win=$(timeout 120 xdotool search --sync --onlyvisible --name '^DeepBot Pet$')

  capture_pet() {
    import -window "$win" "$ev/$1.png"
  }

  # 1. Standby (immediately after show, < 1.4s) + assert single pet window
  sleep 0.45
  local count1
  count1=$(xdotool search --onlyvisible --name '^DeepBot Pet$' | wc -l)
  echo "INITIAL_PET_COUNT=$count1" >"$ev/singleton.txt"
  (( count1 == 1 )) || { echo "Expected 1 pet window initially, got $count1" >&2; exit 1; }
  capture_pet pet-idle-standby

  # Launch a competing second DeepBot process against the SAME isolated data dir & Xwayland display
  (
    cd apps/desktop
    env -u NO_COLOR \
      DEEPBOT_DATA_DIR="$DATA_DIR" \
      DEEPBOT_MODEL_URL="$MODEL_URL" \
      XDG_RUNTIME_DIR="$rt" \
      WAYLAND_DISPLAY="$WAYLAND_SOCK" \
      DBUS_SESSION_BUS_ADDRESS="$DBUS_ADDR" \
      DISPLAY="$DISPLAY" \
      GDK_BACKEND=wayland,x11 \
      nsh test "verify-entry.${run}-dup.tsx" --target linux <<'JS'
await app.waitFor("id:sidebar-account", { timeout: 20000 });
await app.press("id:sidebar-account");
await app.waitFor("id:settings-pet-enabled");
await app.press("id:settings-pet-enabled");
await app.wait(1200);
JS
  ) >"$ev/dup.log" 2>&1 &
  dup_proc=$!

  # 2. Listening (starts at ~1.4s -> capture around 2.6s)
  sleep 2.15
  capture_pet pet-idle-listening

  # Check single-instance guard held while second process tried to enable pet
  local count2
  count2=$(xdotool search --onlyvisible --name '^DeepBot Pet$' | wc -l)
  echo "CONCURRENT_PET_COUNT=$count2" >>"$ev/singleton.txt"
  (( count2 == 1 )) || { echo "Duplicate pet detected! count=$count2" >&2; exit 1; }

  # 3. Interrupt listening with a real right-click -> immediately wakes and opens intact context menu.
  eval "$(xdotool getwindowgeometry --shell "$win")"
  xdotool mousemove "$((X + 50))" "$((Y + 62))" click 3
  sleep 0.55
  local crop_x=$((X - 120))
  (( crop_x < 0 )) && crop_x=0
  local crop_y=$((Y - 260))
  (( crop_y < 0 )) && crop_y=0
  import -window root -crop "360x390+${crop_x}+${crop_y}" +repage "$ev/pet-idle-interrupt-context-menu.png"

  # Dismiss context menu so standby resets and progresses through listening -> sleeping (~4.8s later).
  xdotool mousemove 20 20 click 1
  sleep 5.8
  capture_pet pet-idle-sleeping

  # Verify still strictly 1 pet window in sleeping state
  local count3
  count3=$(xdotool search --onlyvisible --name '^DeepBot Pet$' | wc -l)
  echo "SLEEPING_PET_COUNT=$count3" >>"$ev/singleton.txt"
  (( count3 == 1 )) || { echo "Expected 1 pet window in sleeping state, got $count3" >&2; exit 1; }

  # 4. Wait for notification bubble delivered at ~11.8s -> wakes immediately & renders bubble intact.
  sleep 3.6
  eval "$(xdotool getwindowgeometry --shell "$win")"
  local bx=$((X - 180))
  (( bx < 0 )) && bx=0
  local by=$((Y - 150))
  (( by < 0 )) && by=0
  import -window root -crop "360x280+${bx}+${by}" +repage "$ev/pet-idle-interrupt-bubble.png"
  capture_pet pet-idle-after-wake
}

drive_idle &
driver=$!

(
  cd apps/desktop
  env -u NO_COLOR \
    DEEPBOT_DATA_DIR="$DATA_DIR" \
    DEEPBOT_MODEL_URL="$MODEL_URL" \
    XDG_RUNTIME_DIR="$rt" \
    WAYLAND_DISPLAY="$WAYLAND_SOCK" \
    DBUS_SESSION_BUS_ADDRESS="$DBUS_ADDR" \
    DISPLAY="$DISPLAY" \
    GDK_BACKEND=wayland,x11 \
    nsh test "verify-entry.${run}-idle.tsx" --target linux <<'JS'
await app.waitFor("id:sidebar-account", { timeout: 20000 });
await app.press("id:sidebar-account");
await app.waitFor("id:settings-pet-enabled");
await app.press("id:settings-pet-enabled");
await app.keyboard.press("Escape");
await app.wait(15000);
JS
) >"$ev/nsh.log" 2>&1

wait "$driver"
unset driver

# Build a clean labeled showcase sheet on a soft neutral backdrop for side-by-side inspection.
magick \
  \( "$ev/pet-idle-standby.png" -background "#F4F5F7" -alpha remove -scale 200% -bordercolor "#E2E4E9" -border 2 -gravity south -splice 0x26 -annotate +0+6 "Standby" \) \
  \( "$ev/pet-idle-listening.png" -background "#F4F5F7" -alpha remove -scale 200% -bordercolor "#E2E4E9" -border 2 -gravity south -splice 0x26 -annotate +0+6 "Listening" \) \
  \( "$ev/pet-idle-sleeping.png" -background "#F4F5F7" -alpha remove -scale 200% -bordercolor "#E2E4E9" -border 2 -gravity south -splice 0x26 -annotate +0+6 "Sleeping" \) \
  +append -background "#FFFFFF" -bordercolor "#FFFFFF" -border 12 \
  "$ev/pet-idle-showcase.png"

echo "{\"ok\":true,\"run\":\"$run\",\"evidence\":\"$ev\"}"
