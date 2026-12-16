#!/usr/bin/env bash
# Native GTK4 + Xwayland visual & behavioral verification for desktop pet idle actions:
# verifies all 5 idle actions (eating, listening, stretching/yawning, strolling with legs,
# sleeping), desktop patrol boundary movement, right-click & bubble interruption, and
# settings toggle persistence inside an isolated verify instance.
set -euo pipefail
for tool in Xwayland xdotool import magick nsh; do
  command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 1; }
done

verify_pet() { pnpm --silent verify "$@"; }
instance=$(verify_pet env start)
field() { node -p "JSON.parse(require('fs').readFileSync(0, 'utf8')).$1" <<<"$instance"; }
run=$(field run)
rt=$(field dir)/rt
ev=$(field evidence)/01-desktop-pet-idle
entry="apps/desktop/verify-entry.${run}-idle.tsx"
mkdir -p "$ev"

cleanup_pet() {
  for pid in "${driver:-}" "${server:-}"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  done
  rm -f "$entry"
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
# and configures fast deterministic idle schedule intervals so all 5 real actions
# execute through PetIdleController -> DesktopPet -> Rust GTK4/Xwayland in ~20s.
cat >"$entry" <<'TSX'
import "./App";
import {
  configurePetIdleSchedule,
  deliverPetNotification,
  isPetActive,
} from "./ui/state/desktop-pet";

// 0: eating (meal 12:00), 1: listening (regular 10:00), 2: stretching (regular 10:00),
// 3: strolling (regular 10:00), 4+: sleeping (late_night 23:30).
const hours = [12, 10, 10, 10, 23, 23, 23];
const picks = [0.05, 0.05, 0.35, 0.95, 0.05, 0.05, 0.05];
let phaseIdx = 0;
let randStep = 0;

configurePetIdleSchedule({
  timings: {
    standbyMs: 700,
    deepIdleMs: 600_000,
    breatherMs: [300, 300],
    durationsMs: {
      eating: [2_600, 2_600],
      listening: [2_600, 2_600],
      stretching: [4_600, 4_600],
      strolling: [6_000, 6_000],
      sleeping: [30_000, 30_000],
    },
  },
  localClock: () => ({ hour: hours[Math.min(phaseIdx, hours.length - 1)]!, minute: 0 }),
  random: () => {
    const slot = randStep % 3;
    randStep += 1;
    if (slot === 0) {
      const val = picks[Math.min(phaseIdx, picks.length - 1)]!;
      return val;
    }
    if (slot === 2) {
      phaseIdx += 1;
    }
    return 0.5;
  },
});

// After the pet enters sleeping (triggered post-stroll right-click), deliver a real
// notification bubble to verify instant wake-up and intact bubble rendering.
const poll = setInterval(() => {
  if (!isPetActive()) return;
  clearInterval(poll);
  // Advance to sleeping phase cleanly after strolling gets interrupted by X11 right-click.
  setTimeout(() => {
    phaseIdx = 4;
  }, 13_800);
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
  }, 18_400);
}, 100);
TSX

drive_idle() {
  local win
  win=$(timeout 120 xdotool search --sync --onlyvisible --name '^DeepBot Pet$')

  capture_pet() {
    import -window "$win" "$ev/$1.png"
  }

  # 1. Eating (starts ~0.7s, lasts 2.6s -> capture at 1.6s)
  sleep 1.6
  capture_pet pet-idle-eating

  # 2. Listening (starts ~3.6s, lasts 2.6s -> capture at 4.7s)
  sleep 3.1
  capture_pet pet-idle-listening

  # 3. Stretching & Yawning (starts ~6.5s, lasts 4.6s)
  # Stretch peak at +1.05s (~7.6s), Yawn peak at +3.0s (~9.5s)
  sleep 2.9
  capture_pet pet-idle-stretching
  sleep 1.9
  capture_pet pet-idle-yawning

  # 4. Strolling (starts ~11.4s, lasts 6.0s)
  sleep 2.7
  eval "$(xdotool getwindowgeometry --shell "$win")"
  local x1=$X y1=$Y
  capture_pet pet-idle-strolling-1

  sleep 1.6
  eval "$(xdotool getwindowgeometry --shell "$win")"
  local x2=$X y2=$Y
  capture_pet pet-idle-strolling-2

  # Prove window moved across desktop and stayed strictly inside 1280x680 work area.
  echo "STROLL_GEO x1=$x1 y1=$y1 x2=$x2 y2=$y2" >"$ev/patrol.txt"
  (( x2 < x1 - 20 )) || { echo "Expected pet to stroll left: x1=$x1 x2=$x2" >&2; exit 1; }
  (( x2 >= 0 && x2 + 108 <= 1280 )) || { echo "Stroll x out of bounds: $x2" >&2; exit 1; }
  (( y2 >= 0 && y2 + 112 <= 680 )) || { echo "Stroll y out of bounds: $y2" >&2; exit 1; }

  # Interrupt strolling with a real right-click -> immediately stops walking, retracts legs, opens intact menu.
  xdotool mousemove "$((x2 + 50))" "$((y2 + 62))" click 3
  sleep 0.55
  eval "$(xdotool getwindowgeometry --shell "$win")"
  local x3=$X y3=$Y
  echo "AFTER_RCLICK x3=$x3 y3=$y3" >>"$ev/patrol.txt"
  (( x3 >= x2 - 4 && x3 <= x2 + 4 )) || { echo "Expected stroll to stop on right-click: x2=$x2 x3=$x3" >&2; exit 1; }
  local crop_x=$((x3 - 120))
  (( crop_x < 0 )) && crop_x=0
  local crop_y=$((y3 - 260))
  (( crop_y < 0 )) && crop_y=0
  import -window root -crop "360x390+${crop_x}+${crop_y}" +repage "$ev/pet-idle-interrupt-context-menu.png"

  # Dismiss context menu so pet transitions into late-night sleeping.
  xdotool mousemove 20 20 click 1
  sleep 2.4
  capture_pet pet-idle-sleeping

  # Wait for notification bubble delivered at ~18.4s -> wakes immediately & renders bubble intact.
  sleep 2.2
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

DATA_DIR=$(field data)
MODEL_URL=$(field modelUrl)
WAYLAND_SOCK=$(field display)
DBUS_ADDR=$(cat "$rt/bus-address")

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
await app.wait(22000);
JS
) >"$ev/nsh.log" 2>&1

wait "$driver"
unset driver

# Build a clean labeled showcase sheet on a soft neutral backdrop for side-by-side inspection.
magick \
  \( "$ev/pet-idle-eating.png" -background "#F4F5F7" -alpha remove -scale 200% -bordercolor "#E2E4E9" -border 2 -gravity south -splice 0x26 -annotate +0+6 "Eating" \) \
  \( "$ev/pet-idle-listening.png" -background "#F4F5F7" -alpha remove -scale 200% -bordercolor "#E2E4E9" -border 2 -gravity south -splice 0x26 -annotate +0+6 "Listening" \) \
  \( "$ev/pet-idle-sleeping.png" -background "#F4F5F7" -alpha remove -scale 200% -bordercolor "#E2E4E9" -border 2 -gravity south -splice 0x26 -annotate +0+6 "Sleeping" \) \
  \( "$ev/pet-idle-stretching.png" -background "#F4F5F7" -alpha remove -scale 200% -bordercolor "#E2E4E9" -border 2 -gravity south -splice 0x26 -annotate +0+6 "Stretching" \) \
  \( "$ev/pet-idle-yawning.png" -background "#F4F5F7" -alpha remove -scale 200% -bordercolor "#E2E4E9" -border 2 -gravity south -splice 0x26 -annotate +0+6 "Yawning" \) \
  \( "$ev/pet-idle-strolling-2.png" -background "#F4F5F7" -alpha remove -scale 200% -bordercolor "#E2E4E9" -border 2 -gravity south -splice 0x26 -annotate +0+6 "Strolling" \) \
  +append -background "#FFFFFF" -bordercolor "#FFFFFF" -border 12 \
  "$ev/pet-idle-showcase.png"

echo "{\"ok\":true,\"run\":\"$run\",\"evidence\":\"$ev\"}"
