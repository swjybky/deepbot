import { expect, open, test } from "nsh/test";
import { formatMessageTime } from "../ui/features/chat/message-time";

const desktop = { width: 1280, height: 800, platform: "linux" } as const;

test("formatMessageTime formats today, yesterday, current year, prior year, and invalid values", () => {
  const now = new Date(2026, 11, 21, 18, 45, 0).getTime();
  expect(formatMessageTime(new Date(2026, 11, 21, 9, 5, 0).getTime(), now)).toBe("09:05");
  expect(formatMessageTime(new Date(2026, 11, 20, 23, 59, 0).getTime(), now)).toBe("昨天 23:59");
  expect(formatMessageTime(new Date(2026, 2, 4, 8, 3, 0).getTime(), now)).toBe("03-04 08:03");
  expect(formatMessageTime(new Date(2025, 11, 31, 22, 15, 0).getTime(), now)).toBe("2025-12-31 22:15");
  expect(formatMessageTime(undefined, now)).toBe("");
  expect(formatMessageTime(0, now)).toBe("");
  expect(formatMessageTime(-100, now)).toBe("");
  expect(formatMessageTime(Number.NaN, now)).toBe("");
});

test("hover shows action icons and formatted timestamp beside both user and Bot bubbles and hides them on leave", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:message-m1");
  const now = Date.now();
  const botTime = now - 60_000;
  const userTime = now - 120_000;
  const expectedBotTime = formatMessageTime(botTime, now);
  const expectedUserTime = formatMessageTime(userTime, now);
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:xiaocai",
    typing: false,
    messages: [
      { id: "hover-user", threadId: "dm:xiaocai", author: { kind: "person", id: "me" }, kind: "text", text: "今天进度如何？", createdAt: userTime, requestId: "req-hover-user" },
      { id: "hover-bot", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "全部完成，详情见下文。", createdAt: botTime, requestId: "req-hover-bot" },
      { id: "hover-image-only", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "", images: [{ id: "img-hover-1", name: "a.png", mimeType: "image/png" }], createdAt: botTime, requestId: "req-hover-img" },
    ],
  });
  await app.waitFor("id:message-hover-image-only");

  expect(app.shows("id:message-time-hover-bot")).toBe(false);
  expect(app.shows("id:message-more-hover-bot")).toBe(false);
  expect(app.shows("id:message-copy-hover-bot")).toBe(false);
  expect(app.shows("id:message-time-hover-user")).toBe(false);

  await app.hover("id:message-content-hover-bot");
  await app.waitFor("id:message-more-hover-bot");
  expect(app.shows("id:reply-hover-bot")).toBe(true);
  expect(app.shows("id:message-copy-hover-bot")).toBe(false);
  expect(app.shows("id:message-time-hover-bot")).toBe(true);
  expect(app.shows(`text:${expectedBotTime}`)).toBe(true);

  await app.press("id:message-more-hover-bot");
  expect(app.menu()?.map((item) => item.label)).toEqual(["复制"]);
  await app.chooseMenuItem("复制");
  await app.waitFor("text:成功：已复制回复");
  expect(app.clipboard()).toBe("全部完成，详情见下文。");

  await app.hover("id:message-content-hover-user");
  await app.waitFor("id:reply-hover-user");
  expect(app.shows("id:message-more-hover-user")).toBe(false);
  expect(app.shows("id:message-copy-hover-user")).toBe(false);
  expect(app.shows("id:message-time-hover-user")).toBe(true);
  expect(app.shows(`text:${expectedUserTime}`)).toBe(true);
  expect(app.shows("id:message-time-hover-bot")).toBe(false);

  await app.hover("id:message-content-hover-image-only");
  await app.waitFor("id:reply-hover-image-only");
  expect(app.shows("id:message-more-hover-image-only")).toBe(false);
  expect(app.shows("id:message-copy-hover-image-only")).toBe(false);
  expect(app.shows("id:message-time-hover-image-only")).toBe(true);
  expect(app.shows(`text:${expectedBotTime}`)).toBe(true);

  await app.hover("id:composer-input");
  await app.waitFor("id:reply-hover-image-only", { state: "gone" });
  expect(app.shows("id:message-time-hover-image-only")).toBe(false);
});
