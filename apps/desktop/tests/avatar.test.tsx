import { expect, open, test } from "nsh/test";
import {
  BLOUB_EXPRESSIONS,
  BLOUB_PHASE1_MATERIALS,
  BLOUB_SHAPES,
} from "../../../packages/agent/src/protocol";
import {
  LEGACY_SHAPE_TO_BLOUB,
  LEGACY_STYLE_TO_BLOUB,
  bloubFromSeed,
  resolveBloubShape,
  resolveBotBloub,
  resolveUserBloub,
} from "../../../packages/agent/src/bloub-avatar";
import { precomputedBloubShape } from "../ui/avatar/bloub-profiles";
import { bloubEyeColor, sampleStaticBloubFrame } from "../ui/avatar/bloub-renderer";
import { resolveBloubMoodDirective } from "../ui/avatar/bloub-mood";
import { eyeLook, REST_LOOK, seedPhase } from "../ui/components/BotAvatar";
import { createBloubPreviewController } from "../ui/components/BotAvatarEditor";
import { resolveBotAvatarMood } from "../ui/state/bots";
import {
  avatarBodyPalette,
  avatarStyleOf,
  avatarStyles,
  BLOUB_COLOR_PALETTE,
  bloubColors,
  bloubExpressions,
  bloubMaterials,
  bloubShapes,
  botAccentTone,
  botColors,
  DEFAULT_AVATAR_STYLE,
  randomBloubAvatar,
} from "../ui/theme/avatar";

test("avatar pointer look rests centered and aims smoothly toward the mouse on hover", () => {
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

test("precomputed Bloub profiles provide 512-sample radii & safeRadii for all 14 shapes with zero invalid values", () => {
  expect(bloubShapes.length).toBe(14);
  expect(bloubExpressions.length).toBe(9);
  expect(bloubMaterials.length).toBe(3);
  expect(bloubColors.length).toBe(11);

  for (const shapeId of BLOUB_SHAPES) {
    const geom = precomputedBloubShape(shapeId);
    expect(geom.radii.length).toBe(512);
    expect(geom.safeRadii?.length).toBe(512);
    for (let i = 0; i < 512; i++) {
      expect(geom.radii[i]).toBeGreaterThan(0);
      expect(geom.radii[i]).toBeLessThan(1.4);
      expect(geom.safeRadii![i]).toBeGreaterThanOrEqual(0);
    }
    const frame = sampleStaticBloubFrame({ shape: shapeId, expression: "natural", size: 48 });
    expect(frame.body.radii.length).toBe(512);
    expect(frame.eyes.length).toBe(2);
    expect(frame.eyes[0]!.points.length).toBeGreaterThanOrEqual(3);
  }
});

test("legacy shape and style mappings are idempotent and preserve existing bot hex colors", () => {
  expect(resolveBloubShape("jelly")).toBe("octopus");
  expect(resolveBloubShape("drop")).toBe("droplet");
  expect(resolveBloubShape("hex")).toBe("hexagon");
  expect(resolveBloubShape("pill")).toBe("capsule");
  expect(resolveBloubShape("torpedo")).toBe("diamond");
  expect(resolveBloubShape("block")).toBe("squircle");
  expect(resolveBloubShape("bean")).toBe("pebble");
  expect(resolveBloubShape("wave")).toBe("ghost");

  for (const [legacy, expected] of Object.entries(LEGACY_SHAPE_TO_BLOUB)) {
    const once = resolveBloubShape(legacy);
    const twice = resolveBloubShape(once);
    expect(once).toBe(expected);
    expect(twice).toBe(expected);
  }

  for (const [legacyStyle, mapped] of Object.entries(LEGACY_STYLE_TO_BLOUB)) {
    const resolved = resolveBotBloub({
      id: "legacy-bot",
      shape: "jelly",
      color: "#F4B860",
      avatarStyle: legacyStyle,
    });
    expect(resolved.shape).toBe("octopus");
    expect(resolved.color).toBe("#F4B860");
    expect(resolved.material).toBe(mapped.material);
    expect(resolved.expression).toBe(mapped.expression);
  }

  // Explicit Bloub fields override legacy avatarStyle mapping cleanly.
  const explicit = resolveBotBloub({
    id: "modern-bot",
    shape: "spark",
    color: "#1e86fc",
    avatarStyle: "blush",
    avatarExpression: "curious",
    avatarMaterial: "matrix",
    avatarView: "up",
  });
  expect(explicit).toEqual({
    shape: "spark",
    color: "#1e86fc",
    expression: "curious",
    material: "matrix",
    view: "up",
  });
});

test("deterministic seed derivation yields stable Bloub avatars for bots and users", () => {
  const userA1 = resolveUserBloub("alice@example.com");
  const userA2 = resolveUserBloub("alice@example.com");
  const userB = resolveUserBloub("bob@example.com");
  expect(userA1).toEqual(userA2);
  expect(userA1.material).toBe("flat");
  expect(userA1.color).toMatch(/^#[0-9a-f]{6}$/i);
  expect(
    userA1.shape !== userB.shape || userA1.color !== userB.color || userA1.expression !== userB.expression,
  ).toBe(true);

  const botSeed = bloubFromSeed("bot-unknown-shape", "bot");
  expect((BLOUB_SHAPES as readonly string[]).includes(botSeed.shape)).toBe(true);
  expect((BLOUB_EXPRESSIONS as readonly string[]).includes(botSeed.expression)).toBe(true);
  expect((BLOUB_PHASE1_MATERIALS as readonly string[]).includes(botSeed.material)).toBe(true);

  // Unknown shapes fall back deterministically by bot seed instead of conflicting constants.
  expect(resolveBloubShape("nonexistent-shape", "bot-unknown-shape")).toBe(botSeed.shape);
});

test("bloubEyeColor keeps crisp white eyes on official Bloub swatches and switches to ink on very bright custom hex", () => {
  for (const swatch of BLOUB_COLOR_PALETTE) {
    expect(bloubEyeColor(swatch.light)).toBe("#ffffff");
  }
  expect(bloubEyeColor("#ffffff")).toBe("#181428");
  expect(bloubEyeColor("#f7f4c8")).toBe("#181428");
  expect(bloubEyeColor("#F4B860")).toBe("#ffffff");
});

test("avatarStyles keeps legacy style fallback and botAccentTone keeps WCAG AA contrast", () => {
  expect(avatarStyleOf(undefined)).toBe(DEFAULT_AVATAR_STYLE);
  expect(avatarStyleOf("unknown-style")).toBe(DEFAULT_AVATAR_STYLE);
  for (const st of avatarStyles) {
    expect(avatarStyleOf(st.id)).toBe(st.id);
  }
  for (const color of botColors) {
    const p = avatarBodyPalette(color.hex);
    expect(p.mid).toMatch(/^#[0-9a-f]{6}$/i);
  }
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
  for (const color of [...botColors, ...BLOUB_COLOR_PALETTE.map((c) => ({ hex: c.light }))]) {
    const tone = botAccentTone(color.hex);
    for (const hex of Object.values(tone)) {
      expect(hex).toMatch(/^#[0-9a-f]{6}$/i);
    }
    expect(contrast(tone.ink, tone.surface)).toBeGreaterThanOrEqual(4.5);
  }
});

test("resolveBloubMoodDirective maps every sidebar business state with rich expressions, gestures, and 0 fps idle discipline", () => {
  // Active running moods animate continuously.
  expect(resolveBloubMoodDirective("working", "natural", false)).toMatchObject({
    state: "work",
    expression: "focus",
    continuous: true,
    offline: false,
  });
  expect(resolveBloubMoodDirective("reviewing", "natural", false)).toMatchObject({
    state: "work",
    expression: "firm",
    continuous: true,
  });
  expect(resolveBloubMoodDirective("thinking", "natural", false)).toMatchObject({
    state: "think",
    expression: "curious",
    continuous: true,
  });
  expect(resolveBloubMoodDirective("speaking", "natural", false)).toMatchObject({
    state: "speak",
    expression: "natural",
    continuous: true,
  });

  // Event-driven moods settle to 0 fps after their one-shot gesture.
  expect(resolveBloubMoodDirective("error", "natural", false)).toMatchObject({
    state: "idle",
    expression: "concern",
    enterAction: "shake",
    continuous: false,
  });
  expect(resolveBloubMoodDirective("approval", "natural", false)).toMatchObject({
    state: "idle",
    expression: "concern",
    enterAction: "startle",
    continuous: false,
  });
  expect(resolveBloubMoodDirective("question", "natural", false)).toMatchObject({
    state: "idle",
    expression: "unsure",
    enterAction: "tilt",
    continuous: false,
  });
  expect(resolveBloubMoodDirective("celebrate", "natural", false)).toMatchObject({
    state: "idle",
    expression: "smile",
    enterAction: "hop",
    continuous: false,
  });
  expect(resolveBloubMoodDirective("attention", "natural", false)).toMatchObject({
    state: "idle",
    expression: "smile",
    enterAction: "wink",
    continuous: false,
  });

  // Awake honors configured expression at 0 fps.
  expect(resolveBloubMoodDirective("awake", "surprise", false)).toMatchObject({
    state: "idle",
    expression: "surprise",
    continuous: false,
  });

  // Resting (drowsy) & muted (sleep) rest at 0 fps and wake curiously with peek on hover.
  const resting = resolveBloubMoodDirective("resting", "natural", false);
  expect(resting).toMatchObject({ state: "idle", expression: "drowsy", continuous: false, interactive: true });
  expect(resolveBloubMoodDirective("resting", "natural", true)).toMatchObject({
    state: "idle",
    expression: "curious",
    hoverWakeAction: "peek",
    continuous: false,
  });

  const muted = resolveBloubMoodDirective("muted", "natural", false);
  expect(muted).toMatchObject({ state: "sleep", expression: "drowsy", continuous: false, interactive: true });
  expect(muted.posterTime).toBeGreaterThan(0);
  expect(resolveBloubMoodDirective("muted", "natural", true)).toMatchObject({
    state: "idle",
    expression: "curious",
    hoverWakeAction: "peek",
  });

  // Offline stays static sleep + dimmed even if hovered.
  expect(resolveBloubMoodDirective("offline", "natural", true)).toMatchObject({
    state: "sleep",
    expression: "drowsy",
    continuous: false,
    interactive: false,
    offline: true,
  });

  // Sibling phase offsets stagger active working avatars.
  expect(Math.abs(seedPhase("bot-alpha") - seedPhase("bot-beta"))).toBeGreaterThan(0.2);
});

test("resolveBotAvatarMood follows full sidebar precedence order", () => {
  expect(resolveBotAvatarMood({ offline: true, error: true, working: true, selected: true })).toBe("offline");
  expect(resolveBotAvatarMood({ error: true, approval: true, working: true, selected: true })).toBe("error");
  expect(resolveBotAvatarMood({ approval: true, question: true, working: true, selected: true })).toBe("approval");
  expect(resolveBotAvatarMood({ question: true, speaking: true, working: true, selected: true })).toBe("question");
  expect(resolveBotAvatarMood({ speaking: true, thinking: true, working: true })).toBe("speaking");
  expect(resolveBotAvatarMood({ thinking: true, reviewing: true, working: true })).toBe("thinking");
  expect(resolveBotAvatarMood({ reviewing: true, working: true })).toBe("reviewing");
  expect(resolveBotAvatarMood({ working: true, celebrate: true, attention: true, selected: true })).toBe("working");
  expect(resolveBotAvatarMood({ celebrate: true, attention: true, selected: true })).toBe("celebrate");
  expect(resolveBotAvatarMood({ attention: true, selected: true })).toBe("attention");
  expect(resolveBotAvatarMood({ selected: true, muted: true })).toBe("awake");
  expect(resolveBotAvatarMood({ muted: true })).toBe("muted");
  expect(resolveBotAvatarMood({})).toBe("resting");
});

test("Phase 2 Bloub editor helpers randomize cleanly, support custom user overrides, and drive preview controller", () => {
  const start = { shape: "cloud" as const, color: "#1e86fc", expression: "natural" as const, material: "flat" as const };
  const picked = randomBloubAvatar(start, () => 0.42);
  expect(bloubShapes.some((s) => s.id === picked.shape)).toBe(true);
  expect(bloubExpressions.some((e) => e.id === picked.expression)).toBe(true);
  expect(bloubMaterials.some((m) => m.id === picked.material)).toBe(true);
  expect(bloubColors.some((c) => c.hex.toLowerCase() === picked.color.toLowerCase())).toBe(true);
  expect(
    picked.shape !== start.shape ||
      picked.color.toLowerCase() !== start.color.toLowerCase() ||
      picked.expression !== start.expression ||
      picked.material !== start.material,
  ).toBe(true);

  const customUser = resolveUserBloub("alice@example.com", {
    shape: "octopus",
    color: "#905afa",
    expression: "smile",
    material: "sticker",
  });
  expect(customUser.shape).toBe("octopus");
  expect(customUser.color).toBe("#905afa");
  expect(customUser.expression).toBe("smile");
  expect(customUser.material).toBe("sticker");

  const preview = createBloubPreviewController();
  expect(preview.previewState()).toBeUndefined();
  preview.toggleState("work");
  expect(preview.previewState()).toBe("work");
  preview.play("wink");
  expect(preview.previewState()).toBeUndefined();
  expect(preview.playAction()?.id).toBe("wink");
  expect(preview.playAction()?.seq).toBe(1);
  preview.triggerTap();
  expect(preview.playAction()?.seq).toBe(2);
  preview.reset();
  expect(preview.playAction()).toBeUndefined();
});

test("draws every Bloub shape, expression, material, sidebar mood, and user avatar", async () => {
  const app = await open("../AvatarFixture.tsx", { width: 1080, height: 680, platform: "linux" });
  await app.waitFor("id:avatar-grid");
  await app.waitFor("id:avatar-expressions");
  await app.waitFor("id:avatar-materials");
  await app.waitFor("id:avatar-moods");
  await app.waitFor("id:avatar-users");
  try { await app.screenshot("/tmp/deepbot-avatars.png"); } catch (error) {
    if (!String(error).includes("a screenshot needs a real platform")) throw error;
  }
});

test("fits the Bloub avatars in the sidebar, user account row, and bot pill", async () => {
  const app = await open("../FixtureApp.tsx", { width: 1280, height: 800, platform: "linux" });
  await app.waitFor("id:message-m1");
  try { await app.screenshot("/tmp/deepbot-avatars-app.png"); } catch (error) {
    if (!String(error).includes("a screenshot needs a real platform")) throw error;
  }
});
