import { expect, open, test } from "nsh/test";

const desktop = { width: 1280, height: 800, platform: "linux" } as const;

test("Herdr header more button opens an anchored popover with search, refresh, and manage workspace actions", async () => {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { herdrDemo: true } } });
  await app.waitFor("id:surface-tab-herdr");
  await app.press("id:surface-tab-herdr");
  await app.waitFor("id:herdr-header-menu");

  // Clicking '...' opens the anchored Popover rather than a pointer-positioned native context menu.
  await app.press("id:herdr-header-menu");
  await app.waitFor("id:herdr-header-menu-popover");
  expect(app.menu()).toBeNull();
  expect(app.shows("id:herdr-header-menu-search")).toBe(true);
  expect(app.shows("id:herdr-header-menu-refresh")).toBe(true);
  expect(app.shows("id:herdr-header-menu-manage")).toBe(true);
  expect(app.texts()).toContain("搜索对话");
  expect(app.texts()).toContain("刷新状态");
  expect(app.texts()).toContain("管理工作区（deepbot）");

  // Selecting "搜索对话" opens the search bar and closes the popover; reopening offers "关闭搜索".
  await app.press("id:herdr-header-menu-search");
  await app.waitFor("id:herdr-header-menu-popover", { state: "gone" });
  await app.waitFor("id:herdr-search-input");

  await app.press("id:herdr-header-menu");
  await app.waitFor("id:herdr-header-menu-popover");
  expect(app.texts()).toContain("关闭搜索");
  await app.press("id:herdr-header-menu-search");
  await app.waitFor("id:herdr-search-input", { state: "gone" });

  // Selecting "刷新状态" closes the popover cleanly.
  await app.press("id:herdr-header-menu");
  await app.waitFor("id:herdr-header-menu-popover");
  await app.press("id:herdr-header-menu-refresh");
  await app.waitFor("id:herdr-header-menu-popover", { state: "gone" });

  // Selecting "管理工作区（deepbot）" opens the workspace management dialog and closes the popover.
  await app.press("id:herdr-header-menu");
  await app.waitFor("id:herdr-header-menu-popover");
  await app.press("id:herdr-header-menu-manage");
  await app.waitFor("id:herdr-header-menu-popover", { state: "gone" });
  await app.waitFor("id:herdr-space-manage-dialog");
  await app.press("id:herdr-space-manage-dialog >> text:取消");
  await app.waitFor("id:herdr-space-manage-dialog", { state: "gone" });
});

test("Herdr header more popover stays mutually exclusive with the adjacent '+' popover and disables workspace management when empty", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:surface-tab-herdr");
  await app.press("id:surface-tab-herdr");
  await app.waitFor("id:herdr-header-menu");

  // Without an active workspace, "管理工作区" is rendered disabled.
  await app.press("id:herdr-header-menu");
  await app.waitFor("id:herdr-header-menu-popover");
  expect(app.texts()).toContain("管理工作区");
  expect(app.enabled("id:herdr-header-menu-manage")).toBe(false);
  expect(app.shows("id:herdr-space-manage-dialog")).toBe(false);

  // Opening the adjacent '+' popover closes the '...' popover, and vice versa.
  await app.press("id:herdr-new-space");
  await app.waitFor("id:herdr-new-chat-popover");
  await app.waitFor("id:herdr-header-menu-popover", { state: "gone" });

  await app.press("id:herdr-header-menu");
  await app.waitFor("id:herdr-header-menu-popover");
  await app.waitFor("id:herdr-new-chat-popover", { state: "gone" });

  // Switching surface closes the popover cleanly.
  await app.press("id:surface-tab-bot");
  await app.waitFor("id:sidebar-list-zone");
  await app.waitFor("id:herdr-header-menu-popover", { state: "gone" });
});
