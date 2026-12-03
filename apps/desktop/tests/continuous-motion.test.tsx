import { expect, open, test } from "nsh/test";
import { computeFlip, popoverOrigin } from "../ui/components/motion";

const desktop = { width: 1280, height: 800, platform: "linux" } as const;

test("computeFlip maps source center and scale accurately and popoverOrigin matches anchor corners", () => {
  const flip = computeFlip(
    { x: 100, y: 200, width: 200, height: 60 },
    { x: 260, y: 80, width: 760, height: 640 },
  );
  // Source center (200, 230) -> target center (640, 400): delta (-440, -170)
  expect(flip.dx).toBe(-440);
  expect(flip.dy).toBe(-170);
  expect(Math.abs(flip.sx - 200 / 760) < 1e-6).toBe(true);
  expect(Math.abs(flip.sy - 60 / 640) < 1e-6).toBe(true);
  expect(Math.abs(flip.uniformScale - 60 / 640) < 1e-6).toBe(true);

  expect(popoverOrigin("bottom", "start")).toBe("top left");
  expect(popoverOrigin("bottom", "end")).toBe("top right");
  expect(popoverOrigin("top", "end")).toBe("bottom right");
  expect(popoverOrigin("top", "start")).toBe("bottom left");
  expect(popoverOrigin("left", "center")).toBe("right center");
  expect(popoverOrigin("right", "center")).toBe("left center");
});

for (const reducedMotion of [false, true]) {
  test(`continuous transitions stay interruptible and settle cleanly (reducedMotion=${reducedMotion})`, async () => {
    const app = await open("../FixtureApp.tsx", { ...desktop, reducedMotion });
    await app.waitFor("id:bot-pill");

    // 1. Open info panel from BotPill and rapidly switch tabs mid-animation.
    await app.press("id:bot-pill");
    await app.waitFor("id:bot-info-tab-library");
    await app.press("id:bot-info-tab-library");
    await app.press("id:bot-info-tab-configuration");
    await app.press("id:bot-info-tab-activity");
    await app.waitFor("id:works-active");

    // 2. Open WorkDetailDialog from an activity card and close cleanly.
    await app.press("id:work-w1");
    await app.waitFor("id:work-detail-dialog");
    await app.waitFor("id:work-detail-w1");
    await app.press("id:work-detail-dialog >> label:关闭");
    await app.waitFor("id:work-detail-dialog", { state: "gone" });

    // 3. Open WorkOverview popover from trigger and close cleanly.
    await app.press("id:sidebar-work-overview");
    await app.waitFor("id:work-overview");
    await app.press("id:sidebar-work-overview");
    await app.waitFor("id:work-overview", { state: "gone" });

    // 4. Toggle Sidebar team mode back and forth mid-transition.
    await app.press("id:sidebar-team-mode");
    await app.waitFor("id:sidebar-team-zone");
    await app.press("id:sidebar-team-mode");
    await app.waitFor("id:sidebar-list-zone");

    // 5. Open SettingsDialog, switch vertical nav sections rapidly, and toggle disclosure.
    await app.press("id:sidebar-account");
    await app.waitFor("id:settings");
    await app.press("id:settings-models");
    await app.press("id:settings-executors");
    await app.waitFor("id:connector-self");
    await app.press("id:self-configure");
    await app.waitFor("id:executor-thinking");
    await app.press("id:self-configure");
    await app.press("label:关闭设置");
    await app.waitFor("id:settings", { state: "gone" });
  });
}
