import { expect, open, test } from "nsh/test";
import { previewImageKey, type PreviewRef } from "../../../packages/agent/src/protocol";
import { isChatImagePreview, libraryPreviewSize, type LibraryPreviewEntry } from "../ui/features/bot-info/LibraryPreviewDialog";

test("library renders authorized file content, images and links from the whole row", async () => {
 const app = await open("../FixtureApp.tsx", { width: 1280, height: 800, platform: "linux", host: { params: {
  panelActions: true,
  infoTab: "library",
  previewText: "已核对三份交付材料，文件清单与归档记录一致。",
  previewImage: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+A8AAwUBAO+ip1sAAAAASUVORK5CYII=",
  previewVideo: "file:///tmp/deepbot-project/%E6%BC%94%E7%A4%BA.mp4",
 } } });
 await app.waitFor("id:artifact-file-artifact");
 expect(app.shows("id:open-artifact-file-artifact")).toBe(false);
 expect(app.shows("id:artifact-file-artifact-toggle")).toBe(false);
 expect(app.shows("text:/已核对三份交付材料/")).toBe(false);
 await app.wait(400);
 await app.press("id:artifact-file-artifact");
 await app.waitFor("id:library-preview >> text:/已核对三份交付材料/");
 expect(app.shows("id:library-preview-text")).toBe(true);
 expect(app.shows("id:preview-image-prev")).toBe(false);
 expect(app.shows("id:preview-image-next")).toBe(false);
 await app.wait(300);
 try { await app.screenshot("output/library-file-preview.png"); } catch (error) {
  if (!String(error).includes("a screenshot needs a real platform")) throw error;
 }
 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });
 await app.waitFor("id:artifact-image-artifact");
 await app.press("id:artifact-image-artifact");
 await app.waitFor("id:library-preview-image");
 await app.wait(350);
 expect(app.shows("id:preview-image-stage")).toBe(true);
 expect(app.shows("id:library-preview-image")).toBe(true);
 expect(app.shows("id:preview-image-controls")).toBe(true);
 expect(app.shows("id:preview-image-prev")).toBe(false);
 expect(app.shows("id:preview-image-next")).toBe(false);
 expect(app.shows("id:preview-zoom-out")).toBe(true);
 expect(app.shows("id:preview-zoom-in")).toBe(true);
 expect(app.shows("id:preview-zoom-reset")).toBe(true);
 expect(app.shows("id:library-preview >> label:缩小")).toBe(true);
 expect(app.shows("id:library-preview >> label:放大")).toBe(true);
 expect(app.shows("id:preview-image-controls >> label:全屏")).toBe(true);
 expect(app.shows("id:library-preview >> label:复位")).toBe(true);
 expect(app.shows("id:library-preview >> text:缩小")).toBe(false);
 expect(app.shows("id:library-preview >> text:放大")).toBe(false);
 expect(app.shows("id:library-preview >> text:复位")).toBe(false);
 expect(app.shows("id:preview-image-controls >> text:100%")).toBe(true);
 expect(app.enabled("id:preview-zoom-out")).toBe(false);
 expect(app.enabled("id:preview-zoom-reset")).toBe(false);
 expect(app.enabled("id:preview-zoom-in")).toBe(true);
 await app.press("id:preview-zoom-in");
 expect(app.shows("id:preview-image-controls >> text:150%")).toBe(true);
 expect(app.enabled("id:preview-zoom-out")).toBe(true);
 expect(app.enabled("id:preview-zoom-reset")).toBe(true);
 await app.press("id:preview-zoom-out");
 expect(app.shows("id:preview-image-controls >> text:100%")).toBe(true);
 expect(app.enabled("id:preview-zoom-out")).toBe(false);
 expect(app.enabled("id:preview-zoom-reset")).toBe(false);
 await app.press("id:preview-zoom-in");
 await app.press("id:preview-zoom-in");
 expect(app.shows("id:preview-image-controls >> text:225%")).toBe(true);
 await app.press("id:preview-zoom-reset");
 expect(app.shows("id:preview-image-controls >> text:100%")).toBe(true);
 expect(app.enabled("id:preview-zoom-out")).toBe(false);
 expect(app.enabled("id:preview-zoom-reset")).toBe(false);
 try { await app.screenshot("output/library-image-preview.png"); } catch (error) {
  if (!String(error).includes("a screenshot needs a real platform")) throw error;
 }
 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });
 await app.waitFor("id:artifact-video-artifact");
 await app.press("id:artifact-video-artifact");
 await app.waitFor("id:library-preview-video");
 expect(app.shows("id:preview-video-stage")).toBe(true);
 expect(app.shows("id:preview-video-controls")).toBe(true);
 expect(app.shows("id:preview-fullscreen")).toBe(false);
 expect(app.shows("id:preview-play")).toBe(true);
 expect(app.shows("id:library-preview >> label:播放")).toBe(true);
 expect(app.shows("id:library-preview >> text:播放")).toBe(false);
 expect(app.shows("id:preview-seek")).toBe(true);
 expect(app.shows("id:preview-time")).toBe(true);
 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });
 await app.press("id:artifact-link-artifact");
 await app.waitFor("id:library-preview-url");
 expect(app.shows("id:library-preview >> text:https://nsh.dev")).toBe(true);
 expect(app.shows("id:library-preview >> text:打开链接")).toBe(true);
 expect(app.openedUrls()).toEqual([]);
 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });
 expect(app.shows("id:artifact-link-artifact")).toBe(true);
});

test("library preview shows a missing-file state and can be closed", async () => {
 const app = await open("../FixtureApp.tsx", { width: 1280, height: 800, platform: "linux", host: { params: {
  panelActions: true, infoTab: "library",
 } } });
 await app.waitFor("id:artifact-file-artifact");
 await app.wait(400);
 await app.press("id:artifact-file-artifact");
 await app.waitFor("id:library-preview >> text:找不到文件");
 expect(app.shows("id:library-preview-text")).toBe(false);
 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });
 expect(app.shows("id:artifact-file-artifact")).toBe(true);
});

test("Markdown preview renders relative, absolute and web images with per-image fallback and releases leases on close", async () => {
 const relA = "screenshots/two-platform-before-after.png";
 const relB = "screenshots/android-before-after.png";
 const relC = "screenshots/macos-before-after.png";
 const absOk = "/tmp/deepbot-project/abs-preview.png";
 const broken = "screenshots/missing.png";
 const [keyA, keyB, keyC, keyAbs, keyBroken] = await Promise.all([
  previewImageKey(relA), previewImageKey(relB), previewImageKey(relC), previewImageKey(absOk), previewImageKey(broken),
 ]);
 const reportMd = [
  "# 系统图标验证记录",
  "",
  `![两端对照](${relA})`,
  "",
  `![Android 各蒙版模拟](${relB})`,
  `![macOS 模拟](${relC})`,
  "",
  `![合法绝对路径](${absOk})`,
  "",
  `![损坏图片](${broken})`,
  "",
  "![网页图片](https://example.com/icon-compare.png)",
  "",
  "其余总结文字依然完整可读。",
 ].join("\n");

 const app = await open("../FixtureApp.tsx", {
  width: 1280,
  height: 800,
  platform: "linux",
  host: {
   params: {
    panelActions: true,
    infoTab: "library",
    previewText: reportMd,
    inlineImages: {
     [keyA]: { name: "two-platform-before-after.png" },
     [keyB]: { name: "android-before-after.png" },
     [keyC]: { name: "macos-before-after.png" },
     [keyAbs]: { name: "abs-preview.png" },
     [keyBroken]: { error: "找不到文件" },
    },
   },
  },
 });

 await app.waitFor("id:artifact-file-artifact");
 await app.press("id:artifact-file-artifact");
 await app.waitFor("id:library-preview-text");
 await app.waitFor("id:preview-markdown >> label:两端对照");
 await app.waitFor("id:preview-markdown >> label:Android 各蒙版模拟");
 await app.waitFor("id:preview-markdown >> label:macOS 模拟");
 await app.waitFor("id:preview-markdown >> label:合法绝对路径");
 await app.waitFor("id:preview-markdown >> label:网页图片");
 await app.waitFor("id:preview-markdown >> text:损坏图片：找不到文件");
 expect(app.shows("id:preview-markdown >> text:其余总结文字依然完整可读。")).toBe(true);

 const initialCommands = JSON.parse(app.storage().commands ?? "[]") as { type: string; ref?: PreviewRef }[];
 const initialResolves = initialCommands.filter((c) => c.type === "preview.resolve" && c.ref?.source.kind === "markdownImage");
 expect(initialResolves.length).toBe(5);
 expect(initialResolves.every((c) => c.ref?.source.kind === "markdownImage" && c.ref.source.parent.kind === "artifact")).toBe(true);

 // Raw view toggle reuses cached loaded inline images on remount while retrying previously failed images.
 await app.press("id:preview-toggle-raw");
 await app.waitFor("id:preview-raw");
 await app.press("id:preview-toggle-raw");
 await app.waitFor("id:preview-markdown");
 await app.waitFor("id:preview-markdown >> label:两端对照");
 await app.waitFor("id:preview-markdown >> text:损坏图片：找不到文件");

 const afterToggleCommands = JSON.parse(app.storage().commands ?? "[]") as { type: string; ref?: PreviewRef }[];
 expect(afterToggleCommands.filter((c) => c.type === "preview.resolve" && c.ref?.source.kind === "markdownImage").length).toBe(6);

 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });
 const afterCloseCommands = JSON.parse(app.storage().commands ?? "[]") as { type: string }[];
 expect(afterCloseCommands.some((c) => c.type === "preview.release")).toBe(true);
});

test("MarkdownImage omits dead retry button when source is missing and keeps retry working when source is provided", async () => {
 const app = await open("../MarkdownImageFixture.tsx", { width: 800, height: 600, platform: "linux" });
 await app.waitFor("id:md-no-source >> text:架构图：无法加载内嵌图片");
 expect(app.shows("id:md-no-source >> id:markdown-image-retry")).toBe(false);

 await app.waitFor("id:md-with-source >> text:重试图片：找不到文件");
 expect(app.shows("id:md-with-source >> id:markdown-image-retry")).toBe(true);
 await app.press("id:md-with-source >> id:markdown-image-retry");
 await app.waitFor("id:md-with-source >> label:重试图片");
 expect(app.shows("id:md-with-source >> id:markdown-image-error")).toBe(false);
});

test("conversation image viewer navigates across chat and Markdown images, resets zoom, and respects bounds", async () => {
 const pngA = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+A8AAwUBAO+ip1sAAAAASUVORK5CYII=";
 const pngB = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438AAAAQBAYDFKhhdAAAAAElFTkSuQmCC";
 const mdCompare = "shots/compare-a.png";
 const mdNoAlt = "shots/no-alt.png";
 const [keyCompare, keyNoAlt] = await Promise.all([previewImageKey(mdCompare), previewImageKey(mdNoAlt)]);
 const messages = [
  {
   id: "msg-u1",
   threadId: "dm:xiaocai",
   author: { kind: "person", id: "me" },
   kind: "text",
   text: "先发两张设计稿",
   createdAt: 10,
   requestId: "req-u1",
   images: [
    { id: "img-1", name: "设计稿-1.png", mimeType: "image/png" },
    { id: "img-2", name: "设计稿-2.png", mimeType: "image/png" },
   ],
  },
  {
   id: "msg-a1",
   threadId: "dm:xiaocai",
   author: { kind: "bot", id: "xiaocai" },
   kind: "text",
   text: [
    "对比结果：",
    `![对比图A](${mdCompare})`,
    "![网页配图](https://example.com/chart.png)",
    `![对比图A重复](${mdCompare})`,
    `![](${mdNoAlt})`,
   ].join("\n\n"),
   createdAt: 20,
   requestId: "req-a1",
  },
  {
   id: "msg-a2",
   threadId: "dm:xiaocai",
   author: { kind: "bot", id: "xiaocai" },
   kind: "text",
   text: "这是终稿与 [说明文档.txt](/tmp/deepbot-project/notes.txt)",
   createdAt: 30,
   requestId: "req-a2",
   images: [{ id: "img-3", name: "终稿.png", mimeType: "image/png" }],
  },
 ];

 const app = await open("../FixtureApp.tsx", {
  width: 1280,
  height: 800,
  platform: "linux",
  host: {
   params: {
    previewText: "这是非图片文件正文",
    messages,
    chatImages: {
     "img-1": { content: pngA, name: "设计稿-1.png" },
     "img-2": { content: pngB, name: "设计稿-2.png" },
     "img-3": { content: pngA, name: "终稿.png" },
    },
    inlineImages: {
     [keyCompare]: { content: pngA, name: "compare-a.png" },
     [keyNoAlt]: { content: pngB, name: "no-alt.png" },
    },
   },
  },
 });

 await app.waitFor("label:预览已发送图片 设计稿-1.png");
 await app.waitFor("label:预览已发送图片 设计稿-2.png");
 await app.waitFor("label:预览已发送图片 终稿.png");
 await app.waitFor("id:message-markdown-msg-a1 >> label:对比图A");
 await app.waitFor("id:message-markdown-msg-a1 >> label:no-alt.png");

 await app.press("label:预览已发送图片 设计稿-1.png");
 await app.waitFor("id:library-preview");
 await app.waitFor("id:library-preview-image");
 expect(app.shows("id:library-preview >> text:设计稿-1.png")).toBe(true);
 expect(app.shows("id:preview-image-position")).toBe(true);
 expect(app.shows("id:preview-image-controls >> text:1 / 5")).toBe(true);
 expect(app.enabled("id:preview-image-prev")).toBe(false);
 expect(app.enabled("id:preview-image-next")).toBe(true);

 await app.press("id:preview-image-next");
 await app.waitFor("id:library-preview >> text:设计稿-2.png");
 expect(app.shows("id:library-preview")).toBe(true);
 expect(app.shows("id:preview-image-controls >> text:2 / 5")).toBe(true);
 expect(app.enabled("id:preview-image-prev")).toBe(true);
 expect(app.enabled("id:preview-image-next")).toBe(true);

 await app.press("id:preview-zoom-in");
 expect(app.shows("id:preview-image-controls >> text:150%")).toBe(true);
 await app.press("id:preview-image-next");
 await app.waitFor("id:library-preview >> text:对比图A");
 expect(app.shows("id:preview-image-controls >> text:3 / 5")).toBe(true);
 expect(app.shows("id:preview-image-controls >> text:100%")).toBe(true);
 expect(app.enabled("id:preview-zoom-out")).toBe(false);
 expect(app.enabled("id:preview-zoom-reset")).toBe(false);

 await app.keyboard.press("right");
 await app.waitFor("id:library-preview >> text:no-alt.png");
 expect(app.shows("id:preview-image-controls >> text:4 / 5")).toBe(true);

 await app.keyboard.press("right");
 await app.waitFor("id:library-preview >> text:终稿.png");
 expect(app.shows("id:preview-image-controls >> text:5 / 5")).toBe(true);
 expect(app.enabled("id:preview-image-prev")).toBe(true);
 expect(app.enabled("id:preview-image-next")).toBe(false);

 await app.keyboard.press("right");
 expect(app.shows("id:library-preview >> text:终稿.png")).toBe(true);
 expect(app.shows("id:preview-image-controls >> text:5 / 5")).toBe(true);

 await app.press("id:preview-image-prev");
 await app.waitFor("id:library-preview >> text:no-alt.png");
 expect(app.shows("id:preview-image-controls >> text:4 / 5")).toBe(true);

 await app.keyboard.press("left");
 await app.waitFor("id:library-preview >> text:对比图A");
 expect(app.shows("id:preview-image-controls >> text:3 / 5")).toBe(true);

 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });

 await app.press("id:message-markdown-msg-a2 >> text:说明文档.txt");
 await app.waitFor("id:library-preview >> text:这是非图片文件正文");
 expect(app.shows("id:preview-image-prev")).toBe(false);
 expect(app.shows("id:preview-image-next")).toBe(false);
 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });
});

test("single-image conversation disables both previous and next navigation buttons", async () => {
 const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+A8AAwUBAO+ip1sAAAAASUVORK5CYII=";
 const app = await open("../FixtureApp.tsx", {
  width: 1280,
  height: 800,
  platform: "linux",
  host: {
   params: {
    messages: [
     {
      id: "msg-solo",
      threadId: "dm:xiaocai",
      author: { kind: "person", id: "me" },
      kind: "text",
      text: "单张图",
      createdAt: 10,
      requestId: "req-solo",
      images: [{ id: "img-solo", name: "solo.png", mimeType: "image/png" }],
     },
    ],
    chatImages: {
     "img-solo": { content: png, name: "solo.png" },
    },
   },
  },
 });

 await app.waitFor("label:预览已发送图片 solo.png");
 await app.press("label:预览已发送图片 solo.png");
 await app.waitFor("id:library-preview");
 await app.waitFor("id:library-preview-image");
 expect(app.shows("id:library-preview >> text:solo.png")).toBe(true);
 expect(app.shows("id:preview-image-controls >> text:1 / 1")).toBe(true);
 expect(app.enabled("id:preview-image-prev")).toBe(false);
 expect(app.enabled("id:preview-image-next")).toBe(false);

 await app.keyboard.press("left");
 await app.keyboard.press("right");
 expect(app.shows("id:preview-image-controls >> text:1 / 1")).toBe(true);
 expect(app.shows("id:preview-download")).toBe(false);

 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });
});

test("FileViewer displays format labels for JSON, code, plain text, and truncated previews and downloads via preview-download", async () => {
 const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+A8AAwUBAO+ip1sAAAAASUVORK5CYII=";
 const app = await open("../FixtureApp.tsx", {
  width: 1280,
  height: 800,
  platform: "linux",
  host: {
   params: {
    panelActions: true,
    infoTab: "library",
    pickedSaveFile: { auto: true },
    artifacts: [
     { id: "art-json", workId: "w1", name: "package.json", path: "/tmp/deepbot-project/package.json", createdAt: 1 },
     { id: "art-code", workId: "w1", name: "App.tsx", path: "/tmp/deepbot-project/App.tsx", createdAt: 2 },
     { id: "art-txt", workId: "w1", name: "notes.txt", path: "/tmp/deepbot-project/notes.txt", createdAt: 3 },
     { id: "art-json-trunc", workId: "w1", name: "big.json", path: "/tmp/deepbot-project/big.json", createdAt: 4 },
     { id: "art-img", workId: "w1", name: "shot.png", path: "/tmp/deepbot-project/shot.png", createdAt: 5 },
     { id: "art-vid", workId: "w1", name: "clip.mp4", path: "/tmp/deepbot-project/clip.mp4", createdAt: 6 },
     { id: "art-err", workId: "w1", name: "bundle.zip", path: "/tmp/deepbot-project/bundle.zip", createdAt: 7 },
    ],
    previewFiles: {
     "art-json": { kind: "text", name: "package.json", mime: "text/plain", content: "{\"name\":\"deepbot\"}" },
     "art-code": { kind: "text", name: "App.tsx", mime: "text/plain", content: "export const ok = true;\n" },
     "art-txt": { kind: "text", name: "notes.txt", mime: "text/plain", content: "plain line\n" },
     "art-json-trunc": { kind: "text", name: "big.json", mime: "text/plain", content: "{\"items\":[1,2", truncated: true },
     "art-img": { kind: "image", name: "shot.png", mime: "image/png", content: png },
     "art-vid": { kind: "video", name: "clip.mp4", mime: "video/mp4", content: "file:///tmp/deepbot-project/clip.mp4" },
     "art-err": { error: "不支持此文件格式" },
    },
    fileInspects: {
     "art-json": { name: "package.json", downloadName: "package.json", entryType: "file", previewKind: "text", textFormat: "json", mime: "text/plain", bytes: 18, downloadable: true },
     "art-img": { name: "shot.png", downloadName: "shot.png", entryType: "file", previewKind: "image", mime: "image/png", bytes: 68, downloadable: true },
     "art-vid": { name: "clip.mp4", downloadName: "clip.mp4", entryType: "file", previewKind: "video", mime: "video/mp4", bytes: 1024, downloadable: true },
     "art-err": { name: "bundle.zip", downloadName: "bundle.zip", entryType: "file", mime: "application/zip", bytes: 2048, downloadable: true },
    },
   },
  },
 });

 // JSON artifact shows "JSON" label and preview-download triggers download.
 await app.waitFor("id:artifact-art-json");
 await app.press("id:artifact-art-json");
 await app.waitFor("id:library-preview-text");
 expect(app.shows("id:preview-text-format")).toBe(true);
 expect(app.shows("id:library-preview-text >> text:JSON")).toBe(true);
 expect(app.shows("id:preview-download")).toBe(true);
 await app.press("id:preview-download");
 await app.waitFor("id:feedback-success >> text:/已保存到 \\/tmp\\/saved\\/package\\.json/");
 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });

 // Code artifact shows "代码".
 await app.press("id:artifact-art-code");
 await app.waitFor("id:library-preview-text");
 expect(app.shows("id:library-preview-text >> text:代码")).toBe(true);
 expect(app.shows("id:preview-download")).toBe(true);
 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });

 // Plain text artifact shows "纯文本".
 await app.press("id:artifact-art-txt");
 await app.waitFor("id:library-preview-text");
 expect(app.shows("id:library-preview-text >> text:纯文本")).toBe(true);
 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });

 // Truncated JSON artifact shows "JSON · 仅显示文件开头，非全文".
 await app.press("id:artifact-art-json-trunc");
 await app.waitFor("id:library-preview-text");
 expect(app.shows("id:library-preview-text >> text:JSON · 仅显示文件开头，非全文")).toBe(true);
 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });

 // Image artifact shows preview-download in image view and triggers download.
 await app.press("id:artifact-art-img");
 await app.waitFor("id:library-preview-image");
 expect(app.shows("id:preview-image-actions >> id:preview-download")).toBe(true);
 await app.press("id:preview-download");
 await app.waitFor("id:feedback-success >> text:/已保存到 \\/tmp\\/saved\\/shot\\.png/");
 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });

 // Video artifact shows preview-download in video view and triggers download.
 await app.press("id:artifact-art-vid");
 await app.waitFor("id:library-preview-video");
 expect(app.shows("id:preview-video-actions >> id:preview-download")).toBe(true);
 await app.press("id:preview-download");
 await app.waitFor("id:feedback-success >> text:/已保存到 \\/tmp\\/saved\\/clip\\.mp4/");
 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });

 // Unpreviewable artifact shows preview-download in error view and triggers download.
 await app.press("id:artifact-art-err");
 await app.waitFor("id:preview-error >> text:不支持此文件格式");
 expect(app.shows("id:preview-error >> id:preview-download")).toBe(true);
 await app.press("id:preview-error >> id:preview-download");
 await app.waitFor("id:feedback-success >> text:/已保存到 \\/tmp\\/saved\\/bundle\\.zip/");
 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });

 const commands = JSON.parse(app.storage().commands ?? "[]") as { type: string; destinationPath?: string }[];
 expect(commands.filter(c => c.type === "file.download").map(c => c.destinationPath)).toEqual([
  "/tmp/saved/package.json",
  "/tmp/saved/shot.png",
  "/tmp/saved/clip.mp4",
  "/tmp/saved/bundle.zip",
 ]);
});

test("closing a preview while inline and primary preview.resolve are in flight does not show a global error toast", async () => {
 const keyPending = await previewImageKey("screenshots/pending.png");
 const app = await open("../FixtureApp.tsx", {
  width: 1120,
  height: 760,
  platform: "linux",
  host: {
   params: {
    panelActions: true,
    infoTab: "library",
    previewText: "# 加载中文档\n\n![慢图](screenshots/pending.png)\n",
    inlineImages: {
     [keyPending]: { pending: true },
    },
   },
  },
 });

 await app.waitFor("id:artifact-file-artifact");
 await app.press("id:artifact-file-artifact");
 await app.waitFor("id:library-preview-text");
 await app.waitFor("id:preview-markdown");

 // Closing the preview sends preview.release for the in-flight inline image; fixture emits error "预览已关闭".
 await app.press("id:library-preview >> label:关闭");
 await app.waitFor("id:library-preview", { state: "gone" });
 await new Promise((r) => setTimeout(r, 50));

 const commands = JSON.parse(app.storage().commands ?? "[]") as { type: string }[];
 expect(commands.some((c) => c.type === "preview.release")).toBe(true);
 expect(app.shows("id:feedback-error")).toBe(false);
});

test("chat image preview modal scales to ~90% of window with safe margins while non-image previews keep default sizes", () => {
 const chatImageEntry: LibraryPreviewEntry = {
  kind: "file",
  name: "shot.png",
  ref: { botId: "xiaocai", ownerHostId: "h1", ownerEpoch: 0, source: { kind: "chatImage", messageId: "m1", imageId: "img1" } },
  gallery: {
   items: [{ name: "shot.png", ref: { botId: "xiaocai", ownerHostId: "h1", ownerEpoch: 0, source: { kind: "chatImage", messageId: "m1", imageId: "img1" } } }],
   index: 0,
  },
 };
 const markdownImageEntry: LibraryPreviewEntry = {
  kind: "file",
  name: "chart.png",
  ref: { botId: "xiaocai", ownerHostId: "h1", ownerEpoch: 0, source: { kind: "messageImage", messageId: "m2", imageKey: "k1" } },
 };
 const textLinkEntry: LibraryPreviewEntry = {
  kind: "file",
  name: "notes.txt",
  ref: { botId: "xiaocai", ownerHostId: "h1", ownerEpoch: 0, source: { kind: "messageLink", messageId: "m3", linkKey: "l1" } },
 };
 const memoryEntry: LibraryPreviewEntry = {
  kind: "memory",
  item: { id: "mem1", botId: "xiaocai", text: "记住这个", sourceMessageIds: [], revision: 1 },
 };

 expect(isChatImagePreview(chatImageEntry)).toBe(true);
 expect(isChatImagePreview(markdownImageEntry)).toBe(true);
 expect(isChatImagePreview(textLinkEntry)).toBe(false);
 expect(isChatImagePreview(memoryEntry)).toBe(false);

 // Standard desktop and large monitor sizes: ~90% of main window, with height clearly above 560.
 expect(libraryPreviewSize(chatImageEntry, { width: 1280, height: 697 })).toEqual({ width: 1152, height: 627 });
 expect(libraryPreviewSize(chatImageEntry, { width: 1280, height: 800 })).toEqual({ width: 1152, height: 720 });
 expect(libraryPreviewSize(markdownImageEntry, { width: 1920, height: 1080 })).toEqual({ width: 1728, height: 972 });
 expect(libraryPreviewSize(markdownImageEntry, { width: 2560, height: 1440 })).toEqual({ width: 2304, height: 1296 });

 // Medium-small window keeps raised minimum size while preserving >= 16px margin per side.
 expect(libraryPreviewSize(chatImageEntry, { width: 680, height: 620 })).toEqual({ width: 640, height: 580 });

 // Smaller window clamps to window - 32px (16px per side) without overflowing or touching edges.
 expect(libraryPreviewSize(chatImageEntry, { width: 560, height: 420 })).toEqual({ width: 528, height: 388 });

 // Ultra-large viewport respects raised max cap.
 expect(libraryPreviewSize(chatImageEntry, { width: 3840, height: 2160 })).toEqual({ width: 2400, height: 1600 });

 // Non-image previews retain existing sizing rules.
 expect(libraryPreviewSize(textLinkEntry, { width: 1280, height: 800 })).toEqual({ width: 760, height: 560 });
 expect(libraryPreviewSize(memoryEntry, { width: 1280, height: 800 })).toEqual({ width: 760, height: 320 });
});
