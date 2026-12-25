import { expect, open, test } from "nsh/test";
import { animeIrisPalette, capsuleEyeLayout, eyeLook, glide, REST_LOOK, type Glide } from "../ui/components/BotAvatar";
import { botAccentTone, botColors } from "../ui/theme/avatar";

test("avatar eyes rest gazing diagonally up-right and center when the mouse is at the middle", () => {
  expect(eyeLook(null, 48)).toEqual(REST_LOOK);
  expect(REST_LOOK.x).toBeGreaterThan(0.4);
  expect(REST_LOOK.y).toBeLessThan(-0.3);
  expect(eyeLook({ x: 24, y: 24 }, 48)).toEqual({ x: 0, y: 0 });
});

test("avatar eyes turn toward the mouse over the avatar, all the way at its edge", () => {
  const half = eyeLook({ x: 36, y: 24 }, 48);
  expect(Math.abs(half.x - 0.5)).toBeLessThan(1e-9);
  expect(half.y).toBe(0);
  expect(eyeLook({ x: 48, y: 24 }, 48)).toEqual({ x: 1, y: 0 });

  const corner = eyeLook({ x: 0, y: 0 }, 48);
  expect(corner.x).toBeLessThan(0);
  expect(corner.y).toBeLessThan(0);
  expect(Math.abs(Math.hypot(corner.x, corner.y) - 1)).toBeLessThan(1e-9);
});

test("avatar eyes glide: they set off gently, never jump, and settle without overshooting", () => {
  // Following the mouse (stiffness 18) and back to the middle (stiffness 5), 60 fps.
  for (const [stiffness, firstFrameAtMost, mostlyThereBy] of [[18, 0.08, 300], [5, 0.01, 1100]] as const) {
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

test("capsuleEyeLayout keeps vertical capsule proportions, diagonal up-right rest tilt, parallax pupil gaze, and size adaptation", () => {
  const center = capsuleEyeLayout(0, 0, 120);
  const [leftCenter, rightCenter] = center.eyes;
  // Signature vertical pill proportions: noticeably taller than wide, centered pupils when looking straight ahead.
  expect(leftCenter.h / leftCenter.w).toBeGreaterThan(1.55);
  expect(leftCenter.h / leftCenter.w).toBeLessThan(1.85);
  expect(center.tiltRad).toBe(0);
  expect(leftCenter.pupilOffsetX).toBe(leftCenter.offsetX);
  expect(leftCenter.pupilOffsetY).toBe(0);
  expect(leftCenter.showSecondarySparkle).toBe(true);
  expect(rightCenter.offsetX - leftCenter.offsetX).toBeGreaterThan(10);

  // Default up-right rest gaze shifts the eye pair upper-right, tilts slightly counterclockwise, and adds parallax pupil offset.
  const rest = capsuleEyeLayout(REST_LOOK.x, REST_LOOK.y, 120);
  const [leftRest, rightRest] = rest.eyes;
  expect(rest.centerX).toBeGreaterThan(24);
  expect(rest.centerY).toBeLessThan(23.8);
  expect(rest.tiltRad).toBeLessThan(-0.15);
  expect(leftRest.pupilOffsetX - leftRest.offsetX).toBeGreaterThan(0.5);
  expect(rightRest.pupilOffsetX - rightRest.offsetX).toBeGreaterThan(0.5);
  expect(leftRest.pupilOffsetY).toBeLessThan(-0.5);

  // Small 30px header pill adapts slightly wider for legibility and drops the micro secondary sparkle.
  const [smallLeft] = capsuleEyeLayout(0, 0, 30).eyes;
  expect(smallLeft.w).toBeGreaterThan(leftCenter.w);
  expect(smallLeft.showSecondarySparkle).toBe(false);
});

test("animeIrisPalette produces valid color stops for every bot color including achromatic bots", () => {
  for (const color of botColors) {
    const p = animeIrisPalette(color.hex);
    expect(p.top).toMatch(/^rgb\(\d+,\d+,\d+\)$/);
    expect(p.mid).toMatch(/^rgb\(\d+,\d+,\d+\)$/);
    expect(p.crescent).toMatch(/^rgb\(\d+,\d+,\d+\)$/);
    expect(p.crescentCore).toMatch(/^rgb\(\d+,\d+,\d+\)$/);
    expect(p.lidShadow).toMatch(/^rgba\(\d+,\d+,\d+,[\d.]+\)$/);
  }
  // Black bot receives a luminous violet-indigo crystal iris rather than flat dark gray.
  expect(animeIrisPalette("#141414").crescent).toBe("rgb(156,122,255)");
});

test("draws every shape, color and size of the 3D avatar", async () => {
  const app = await open("../AvatarFixture.tsx", { width: 1000, height: 480, platform: "linux" });
  await app.waitFor("id:avatar-grid");
  try { await app.screenshot("/tmp/deepbot-avatars.png"); } catch (error) {
    // Headless has no pixels; --target linux draws the canvases natively.
    if (!String(error).includes("a screenshot needs a real platform")) throw error;
  }
});

test("fits the larger avatars in the sidebar and the bot pill", async () => {
  // No presses or hovers: Linux native clicks are unreliable and a real mouse in the window
  // overrides simulated hovers.
  const app = await open("../FixtureApp.tsx", { width: 1280, height: 800, platform: "linux" });
  await app.waitFor("id:message-m1");
  try { await app.screenshot("/tmp/deepbot-avatars-app.png"); } catch (error) {
    if (!String(error).includes("a screenshot needs a real platform")) throw error;
  }
});
