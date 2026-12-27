import { expect, open, test } from "nsh/test";
import {
  avatarMoodPose,
  eyeLook,
  glide,
  glide1D,
  REST_LOOK,
  robotEyeLayout,
  seedPhase,
  workingLook,
  type Glide,
  type Spring1D,
} from "../ui/components/BotAvatar";
import { resolveBotAvatarMood } from "../ui/state/bots";
import {
  avatarBodyPalette,
  avatarStyleOf,
  avatarStyles,
  botAccentTone,
  botColors,
  DEFAULT_AVATAR_STYLE,
} from "../ui/theme/avatar";

test("avatar 2D face rests centered and turns toward the mouse on hover", () => {
  expect(eyeLook(null, 48)).toEqual(REST_LOOK);
  expect(REST_LOOK).toEqual({ x: 0, y: 0 });
  expect(eyeLook({ x: 24, y: 24 }, 48)).toEqual({ x: 0, y: 0 });

  const half = eyeLook({ x: 36, y: 24 }, 48);
  expect(Math.abs(half.x - 0.5)).toBeLessThan(1e-9);
  expect(half.y).toBe(0);
  expect(eyeLook({ x: 48, y: 24 }, 48)).toEqual({ x: 1, y: 0 });

  const corner = eyeLook({ x: 0, y: 0 }, 48);
  expect(corner.x).toBeLessThan(0);
  expect(corner.y).toBeLessThan(0);
  expect(Math.abs(Math.hypot(corner.x, corner.y) - 1)).toBeLessThan(1e-9);
});

test("avatar glide sets off gently, never jumps, and settles without overshooting", () => {
  for (const [stiffness, firstFrameAtMost, mostlyThereBy] of [[18, 0.08, 300], [6, 0.015, 950]] as const) {
    let eyes: Glide = { x: 0, y: 0, vx: 0, vy: 0 };
    let farthest = 0;
    let at90 = Infinity;
    for (let time = 16; time <= 3000; time += 16) {
      eyes = glide(eyes, { x: 1, y: 0 }, 16, stiffness);
      if (time === 16) expect(eyes.x).toBeLessThan(firstFrameAtMost);
      if (eyes.x >= 0.9 && at90 === Infinity) at90 = time;
      farthest = Math.max(farthest, eyes.x);
    }
    expect(at90).toBeLessThan(mostlyThereBy);
    expect(farthest).toBeLessThan(1.001);
    expect(Math.abs(eyes.x - 1)).toBeLessThan(1e-3);
    expect(eyes.y).toBe(0);
  }
});

test("avatarStyles includes multiple minimalist no-eye styles and cute 2D robot/dot styles with safe fallback", () => {
  const noEye = avatarStyles.filter((s) => s.group === "no-eye");
  const robot = avatarStyles.filter((s) => s.group === "robot");
  expect(noEye.length).toBeGreaterThanOrEqual(3);
  expect(robot.length).toBeGreaterThanOrEqual(3);
  expect(avatarStyleOf(undefined)).toBe(DEFAULT_AVATAR_STYLE);
  expect(avatarStyleOf("unknown-style")).toBe(DEFAULT_AVATAR_STYLE);
  for (const st of avatarStyles) {
    expect(avatarStyleOf(st.id)).toBe(st.id);
  }
});

test("avatarBodyPalette produces clean 2D flat/light-texture tokens for every bot color including black", () => {
  for (const color of botColors) {
    const p = avatarBodyPalette(color.hex);
    expect(p.top).toMatch(/^#[0-9a-f]{6}$/i);
    expect(p.mid).toMatch(/^#[0-9a-f]{6}$/i);
    expect(p.bottom).toMatch(/^#[0-9a-f]{6}$/i);
    expect(p.cheeks).toMatch(/^rgba\(/);
    expect(p.visorBg).toMatch(/^rgba\(/);
  }
  // Black bots lift into soft matte graphite so they stay cute and readable on every background.
  expect(avatarBodyPalette("#141414").mid.toLowerCase()).not.toBe("#141414");
});

test("botAccentTone keeps WCAG AA ink contrast and distinct surfaces for every bot color", () => {
  const linear = (v: number) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  const lum = (hex: string) =>
    0.2126 * linear(parseInt(hex.slice(1, 3), 16))
    + 0.7152 * linear(parseInt(hex.slice(3, 5), 16))
    + 0.0722 * linear(parseInt(hex.slice(5, 7), 16));
  const contrast = (a: string, b: string) => {
    const la = lum(a), lb = lum(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  for (const color of botColors) {
    const tone = botAccentTone(color.hex);
    for (const hex of Object.values(tone)) {
      expect(hex).toMatch(/^#[0-9a-f]{6}$/i);
    }
    expect(contrast(tone.ink, tone.surface)).toBeGreaterThanOrEqual(4.5);
    expect(tone.surface.toLowerCase()).not.toBe("#efefed");
  }
});

test("robotEyeLayout morphs cleanly between plump cozy standby pills when resting and crisp 2D dots when awake", () => {
  for (const style of ["dot", "visor", "pixel"] as const) {
    const awake = robotEyeLayout(style, 0, 0, 64, 1, 0, false);
    const resting = robotEyeLayout(style, 0, 0, 64, 0, 0, false);
    const offline = robotEyeLayout(style, 0, 0, 64, 0, 0, true);

    // Awake: clean upright/square 2D light pill/pixel block; dot & visor taller than wide, pixel crisp square.
    if (style === "pixel") {
      expect(awake.height).toBeGreaterThanOrEqual(awake.width);
    } else {
      expect(awake.height).toBeGreaterThan(awake.width);
    }
    expect(awake.alpha).toBeGreaterThan(0.95);

    // Resting: plump horizontal standby pill (wider than tall, warm & non-creepy).
    expect(resting.width).toBeGreaterThan(resting.height * 2);
    expect(resting.height).toBeGreaterThanOrEqual(1.8);
    expect(resting.alpha).toBeGreaterThanOrEqual(0.8);

    // Offline: quietly dimmed standby.
    expect(offline.alpha).toBeLessThan(0.5);
  }

  // Small 30px header pill widens slightly for razor-sharp legibility.
  const largeDot = robotEyeLayout("dot", 0, 0, 84, 1);
  const smallDot = robotEyeLayout("dot", 0, 0, 30, 1);
  expect(smallDot.width).toBeGreaterThan(largeDot.width);
});

test("avatarMoodPose distinguishes resting, working, attention, awake, offline, and wakes resting bots on hover", () => {
  const resting = avatarMoodPose("resting", null, 42, 0, 0);
  expect(resting.openness).toBe(0);
  expect(resting.blush).toBeGreaterThan(0.7);
  expect(resting.offline).toBe(false);

  // Hovering a resting bot wakes it smoothly and tracks the pointer.
  const woken = avatarMoodPose("resting", { x: 42, y: 21 }, 42, 0, 0);
  expect(woken.openness).toBe(1);
  expect(woken.look.x).toBeGreaterThan(0.9);

  // Working bots scan gently left-right with staggered phase per bot id.
  const phaseA = seedPhase("bot-alpha");
  const phaseB = seedPhase("bot-beta");
  expect(Math.abs(phaseA - phaseB)).toBeGreaterThan(0.2);
  const workA = avatarMoodPose("working", null, 42, 0, phaseA);
  expect(workA.openness).toBe(1);
  expect(workA.working).toBe(1);
  expect(workingLook(0, 0).x).not.toBe(workingLook(0.8, 0).x);

  // Offline bots stay calmly dimmed even when hovered.
  const offline = avatarMoodPose("offline", { x: 42, y: 21 }, 42, 0, 0);
  expect(offline.openness).toBe(0);
  expect(offline.offline).toBe(true);

  // Attention and awake stay centered and lively.
  const attention = avatarMoodPose("attention", null, 42, 0, 0);
  const awake = avatarMoodPose("awake", null, 42, 0, 0);
  expect(attention.openness).toBe(1);
  expect(attention.attention).toBe(true);
  expect(awake.openness).toBe(1);
  expect(awake.look).toEqual(REST_LOOK);
});

test("glide1D smoothly transitions openness without overshooting", () => {
  let lid: Spring1D = { v: 0, vel: 0 };
  let peak = 0;
  for (let t = 16; t <= 1200; t += 16) {
    lid = glide1D(lid, 1, 16, 15);
    peak = Math.max(peak, lid.v);
  }
  expect(peak).toBeLessThan(1.001);
  expect(Math.abs(lid.v - 1)).toBeLessThan(1e-3);
});

test("resolveBotAvatarMood follows offline > working > attention > awake > resting precedence", () => {
  expect(resolveBotAvatarMood({ offline: true, working: true, attention: true, selected: true })).toBe("offline");
  expect(resolveBotAvatarMood({ working: true, attention: true, selected: true })).toBe("working");
  expect(resolveBotAvatarMood({ attention: true, selected: true })).toBe("attention");
  expect(resolveBotAvatarMood({ selected: true })).toBe("awake");
  expect(resolveBotAvatarMood({})).toBe("resting");
});

test("draws every 2D style, shape, color, and resting/awake state", async () => {
  const app = await open("../AvatarFixture.tsx", { width: 1000, height: 520, platform: "linux" });
  await app.waitFor("id:avatar-grid");
  try { await app.screenshot("/tmp/deepbot-avatars.png"); } catch (error) {
    if (!String(error).includes("a screenshot needs a real platform")) throw error;
  }
});

test("fits the 2D avatars in the sidebar and the bot pill", async () => {
  const app = await open("../FixtureApp.tsx", { width: 1280, height: 800, platform: "linux" });
  await app.waitFor("id:message-m1");
  try { await app.screenshot("/tmp/deepbot-avatars-app.png"); } catch (error) {
    if (!String(error).includes("a screenshot needs a real platform")) throw error;
  }
});
