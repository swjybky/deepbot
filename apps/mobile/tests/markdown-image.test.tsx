import { expect, open, test } from "nsh/test";
import { previewImageKey } from "../../../packages/agent/src/preview.ts";

test("mobile Markdown message images wait while offline, load via messageImage when online, retry without zooming, stay stable on snapshot refresh, and open messageImage preview on tap", async () => {
  const okPath = "/tmp/deepbot-mobile/screenshots/delivery-before-after.png";
  const retryPath = "shots/retry-once.png";
  const [okKey, retryKey] = await Promise.all([previewImageKey(okPath), previewImageKey(retryPath)]);

  const webUrl = "http://127.0.0.1/api/v1/auth/chart.png";
  const markdown = [
    "下面是本次交付截图：",
    `![交付对比图](${okPath})`,
    `![待重试图片](${retryPath})`,
    `![网页配图](${webUrl})`,
    "![危险地址](javascript:alert(1))",
  ].join("\n\n");

  const app = await open("../MarkdownMessageFixture.tsx", {
    host: {
      params: {
        initialOnline: false,
        messageId: "msg-chat-1",
        markdown,
        inlineImages: {
          [okKey]: { name: "delivery-before-after.png" },
          [retryKey]: { name: "retry-once.png", failOnce: true, error: "图片暂时不可用" },
        },
      },
    },
  });

  // 1. Offline waiting state: shows waiting hint and sends zero messageImage requests.
  await app.waitFor("id:mobile-message-markdown-msg-chat-1 >> text:等待连接后加载图片");
  await app.waitFor("id:md-img-危险地址 >> text:危险地址：不支持此图片地址协议");
  expect(app.shows("text:fetches:0")).toBe(true);
  // Illegal protocol must not render a retry button.
  expect(app.shows("id:md-img-危险地址 >> id:markdown-image-retry")).toBe(false);

  // 2. Going online loads local/remote Markdown images automatically via messageImage.
  await app.press("go-online");
  await app.waitFor("id:md-img-交付对比图 >> label:交付对比图");
  await app.waitFor("id:md-img-待重试图片 >> text:待重试图片：图片暂时不可用");
  await app.waitFor("id:md-img-网页配图 >> label:网页配图");
  expect(app.shows("text:fetches:2")).toBe(true);
  expect(app.shows("text:kinds:messageImage,messageImage")).toBe(true);

  // 3. Snapshot refresh with cloned bot/msg objects must not re-fetch already-loaded images.
  await app.press("refresh-snapshot");
  await app.wait(80);
  expect(app.shows("text:fetches:2")).toBe(true);

  // 4. Retrying the failed image reloads it cleanly without triggering full preview.
  await app.press("id:md-img-待重试图片 >> id:markdown-image-retry");
  await app.waitFor("id:md-img-待重试图片 >> label:待重试图片");
  expect(app.shows("text:fetches:3")).toBe(true);
  expect(app.shows("text:preview:none")).toBe(true);
  // After the retryable failure recovers, no retry button remains on either image.
  expect(app.shows("id:md-img-待重试图片 >> id:markdown-image-retry")).toBe(false);
  expect(app.shows("id:md-img-危险地址 >> id:markdown-image-retry")).toBe(false);

  // 5. Clicking a web image does not trigger messageImage preview.
  await app.press("id:md-img-网页配图 >> label:网页配图");
  await app.wait(50);
  expect(app.shows("text:preview:none")).toBe(true);

  // 6. Clicking a loaded file image opens messageImage preview with expected name and imageKey.
  await app.press("id:md-img-交付对比图 >> label:交付对比图");
  const expectedPreview = JSON.stringify({
    name: "交付对比图",
    source: { kind: "messageImage", messageId: "msg-chat-1", imageKey: okKey },
  });
  await app.waitFor(`text:preview:${expectedPreview}`);
});

test("consecutive image lines are normalized into block images via normalizeImageBlocks", async () => {
  const firstPath = "shots/stack-1.png";
  const secondPath = "shots/stack-2.png";
  const [firstKey, secondKey] = await Promise.all([previewImageKey(firstPath), previewImageKey(secondPath)]);

  const app = await open("../MarkdownMessageFixture.tsx", {
    host: {
      params: {
        initialOnline: true,
        messageId: "msg-stack-1",
        markdown: `![连续图一](${firstPath})\n![连续图二](${secondPath})`,
        inlineImages: {
          [firstKey]: { name: "stack-1.png" },
          [secondKey]: { name: "stack-2.png" },
        },
      },
    },
  });

  await app.waitFor("id:mobile-message-markdown-msg-stack-1 >> label:连续图一");
  await app.waitFor("id:mobile-message-markdown-msg-stack-1 >> label:连续图二");
  expect(app.shows("text:norm:doc-paragraph:image,image")).toBe(true);
  expect(app.shows("text:fetches:2")).toBe(true);

  await app.press("refresh-snapshot");
  await app.wait(80);
  expect(app.shows("text:fetches:2")).toBe(true);
});
