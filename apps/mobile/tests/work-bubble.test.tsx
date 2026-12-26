import { expect, open, test } from "nsh/test";

test("mobile work bubbles distinguish delivery header cards from receipt pill tags and suppress labels on ordinary/user messages", async () => {
  const app = await open("../WorkBubbleFixture.tsx", {
    host: { params: { previewMode: "delivery" } },
  });

  await app.waitFor("id:mobile-message-work-header-delivery-blue");

  // Delivery messages (explicit workRole="delivery" and legacy kind="result") render the top header band, never the receipt pill.
  for (const [id, title] of [
    ["delivery-blue", "修复图片粘贴与发送"],
    ["delivery-long-green", "统一移动端与桌面端聊天气泡事项交付与事项动态整套视觉规范对齐及边界回归验证"],
    ["delivery-black", "梳理发布清单"],
    ["delivery-legacy", "整理会议纪要"],
  ] as const) {
    expect(app.shows(`id:mobile-message-work-header-${id}`)).toBe(true);
    expect(app.shows(`id:mobile-message-work-tag-${id}`)).toBe(false);
    expect(app.shows(`id:mobile-message-work-title-${id}`)).toBe(true);
    expect(app.shows(`id:mobile-message-${id} >> text:事项交付 · ${title}`)).toBe(true);
  }

  // Receipt messages render the rounded pill tag and normalize multiline titles into a single line.
  for (const [id, title] of [
    ["receipt-start", "修复图片粘贴与发送"],
    ["receipt-long", "多端同步 长标题事项动态标签省略验证与小屏适配检查"],
  ] as const) {
    expect(app.shows(`id:mobile-message-work-tag-${id}`)).toBe(true);
    expect(app.shows(`id:mobile-message-work-header-${id}`)).toBe(false);
    expect(app.shows(`id:mobile-message-work-title-${id}`)).toBe(true);
    expect(app.shows(`id:mobile-message-${id} >> text:事项动态 · ${title}`)).toBe(true);
  }

  // Ordinary Bot messages and user messages never render work delivery headers or receipt tags.
  for (const id of ["ordinary-bot", "user-msg"]) {
    expect(app.shows(`id:mobile-message-work-header-${id}`)).toBe(false);
    expect(app.shows(`id:mobile-message-work-tag-${id}`)).toBe(false);
    expect(app.shows(`id:mobile-message-work-title-${id}`)).toBe(false);
  }

  // Long-press FloatingMessagePreview mirrors delivery header styling.
  expect(app.shows("id:mobile-message-menu-work-header")).toBe(true);
  expect(app.shows("id:mobile-message-menu-work-tag")).toBe(false);
  expect(app.shows("id:mobile-message-menu-preview >> text:事项交付 · 修复图片粘贴与发送")).toBe(true);
});

test("mobile long-press FloatingMessagePreview mirrors receipt pill tag styling", async () => {
  const app = await open("../WorkBubbleFixture.tsx", {
    host: { params: { previewMode: "receipt" } },
  });

  await app.waitFor("id:mobile-message-menu-work-tag");
  expect(app.shows("id:mobile-message-menu-work-tag")).toBe(true);
  expect(app.shows("id:mobile-message-menu-work-header")).toBe(false);
  expect(app.shows("id:mobile-message-menu-preview >> text:事项动态 · 修复图片粘贴与发送")).toBe(true);
});
