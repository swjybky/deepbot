import { expect, open, test } from "nsh/test";
import { previewLinkKey } from "../../../packages/agent/src/protocol";
import {
  canOpenLocalFileWithDefaultApp,
  normalizeLocalFileTarget,
  openLocalFileWithDefaultApp,
  probeLocalFile,
  setLocalFileSource,
} from "../ui/services/local-file";

const desktop = { width: 1280, height: 800, platform: "linux" as const };

test("local-file service normalizes cross-platform paths and blocks remote, relative, missing, and unconfigured targets", async () => {
  expect(normalizeLocalFileTarget("/tmp/demo/index.html")).toEqual({ ok: true, path: "/tmp/demo/index.html" });
  expect(normalizeLocalFileTarget("/tmp/100%done.html")).toEqual({ ok: true, path: "/tmp/100%done.html" });
  expect(normalizeLocalFileTarget("file:///tmp/demo%20page.html")).toEqual({ ok: true, path: "/tmp/demo page.html" });
  expect(normalizeLocalFileTarget("file://localhost/tmp/report.pdf#L12")).toEqual({ ok: true, path: "/tmp/report.pdf" });
  expect(normalizeLocalFileTarget("C:\\Users\\demo\\report.html")).toEqual({ ok: true, path: "C:\\Users\\demo\\report.html" });
  expect(normalizeLocalFileTarget("file:///C:/Users/demo/report%201.html")).toEqual({ ok: true, path: "C:/Users/demo/report 1.html" });

  expect(normalizeLocalFileTarget("")).toMatchObject({ ok: false, errorCode: "invalid_path" });
  expect(normalizeLocalFileTarget("relative/page.html")).toMatchObject({ ok: false, errorCode: "invalid_path" });
  expect(normalizeLocalFileTarget("/tmp/bad\0.html")).toMatchObject({ ok: false, errorCode: "invalid_path" });
  expect(normalizeLocalFileTarget("https://example.com/page.html")).toMatchObject({ ok: false, errorCode: "remote_path" });
  expect(normalizeLocalFileTarget("file://other-host/share/page.html")).toMatchObject({ ok: false, errorCode: "remote_path" });
  expect(normalizeLocalFileTarget("\\\\fileserver\\share\\page.html")).toMatchObject({ ok: false, errorCode: "remote_path" });

  setLocalFileSource(undefined);
  expect(probeLocalFile("/tmp/demo.html")).toMatchObject({ accessible: false, errorCode: "unavailable" });
  expect(canOpenLocalFileWithDefaultApp("/tmp/demo.html")).toBe(false);
  expect(await openLocalFileWithDefaultApp("/tmp/demo.html")).toMatchObject({ ok: false, errorCode: "unavailable" });

  const opened: string[] = [];
  setLocalFileSource({
    probe: (path) => {
      if (path === "/tmp/demo.html") return { accessible: true, resolvedPath: path, entryType: "file" };
      if (path === "/tmp/denied.html") return { accessible: false, errorCode: "permission_denied", message: "没有权限访问该文件" };
      return { accessible: false, errorCode: "not_found", message: "本机找不到该文件" };
    },
    openWithDefaultApp: async (path) => {
      opened.push(path);
      if (path === "/tmp/demo.html") return { ok: true, resolvedPath: path };
      return { ok: false, errorCode: "not_found", message: "本机找不到该文件" };
    },
  });

  try {
    expect(canOpenLocalFileWithDefaultApp("/tmp/demo.html")).toBe(true);
    expect(canOpenLocalFileWithDefaultApp("/tmp/demo.html", { isRemote: true })).toBe(false);
    expect(canOpenLocalFileWithDefaultApp("/tmp/missing.html")).toBe(false);
    expect(probeLocalFile("/tmp/denied.html")).toMatchObject({ accessible: false, errorCode: "permission_denied" });

    expect(await openLocalFileWithDefaultApp("file:///tmp/demo.html")).toEqual({ ok: true, resolvedPath: "/tmp/demo.html" });
    expect(await openLocalFileWithDefaultApp("/tmp/demo.html", { isRemote: true })).toMatchObject({ ok: false, errorCode: "remote_path" });
    expect(await openLocalFileWithDefaultApp("/tmp/missing.html")).toMatchObject({ ok: false, errorCode: "not_found" });
    expect(opened).toEqual(["/tmp/demo.html", "/tmp/missing.html"]);
  } finally {
    setLocalFileSource(undefined);
  }
});

test("chat file link right-click menu and preview modal open accessible local files with default app and hide missing or inaccessible paths", async () => {
  const htmlPath = "/tmp/deepbot-project/demo.html";
  const imgPath = "/tmp/deepbot-project/shot.png";
  const missingPath = "/tmp/deepbot-project/missing.html";
  const deniedPath = "/tmp/deepbot-project/denied.pdf";
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+A8AAwUBAO+ip1sAAAAASUVORK5CYII=";
  const [htmlKey, imgKey, missingKey] = await Promise.all([
    previewLinkKey(htmlPath),
    previewLinkKey(imgPath),
    previewLinkKey(missingPath),
  ]);

  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    host: {
      params: {
        localFileChecks: {
          [htmlPath]: { accessible: true, resolvedPath: htmlPath, entryType: "file" },
          [imgPath]: { accessible: true, resolvedPath: imgPath, entryType: "file" },
          [missingPath]: { accessible: false, errorCode: "not_found", message: "本机找不到该文件" },
          [deniedPath]: { accessible: false, errorCode: "permission_denied", message: "没有权限访问该文件" },
        },
        previewFiles: {
          [htmlKey]: { kind: "text", name: "demo.html", mime: "text/plain", content: "<!doctype html><h1>Hello</h1>" },
          [imgKey]: { kind: "image", name: "shot.png", mime: "image/png", content: png },
          [missingKey]: { error: "找不到文件" },
        },
      },
    },
  });

  await app.waitFor("id:message-m1");
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:xiaocai",
    typing: false,
    messages: [{
      id: "local-open-msg",
      threadId: "dm:xiaocai",
      author: { kind: "bot", id: "xiaocai" },
      kind: "text",
      text: [
        `- 网页：[演示页](file://${htmlPath})`,
        `- 图片：[截图](file://${imgPath})`,
        `- 不存在：[缺失页](file://${missingPath})`,
        `- 无权限：[受限文件](file://${deniedPath})`,
        `- 远端协议：[远端共享](file://other-host/share/demo.html)`,
      ].join("\n"),
      createdAt: 10,
      requestId: "req-local-open",
    }],
  });

  // 1. Accessible local .html link shows 使用默认应用打开 in right-click menu and opens directly via LocalFiles.
  await app.waitFor("id:message-markdown-local-open-msg >> text:演示页");
  await app.rightClick("id:message-markdown-local-open-msg >> text:演示页");
  expect(app.menu()?.map(i => i.label)).toEqual([
    "打开链接",
    "复制链接地址",
    "使用默认应用打开",
    "在文件管理器中显示",
    "下载到本地",
  ]);
  await app.chooseMenuItem("使用默认应用打开");
  await app.waitUntil(() => (JSON.parse(app.storage().localFileOpens ?? "[]") as string[]).length === 1);
  expect(JSON.parse(app.storage().localFileOpens ?? "[]")).toEqual([htmlPath]);
  expect(app.shows("id:feedback-error")).toBe(false);

  // 2. Non-existent, inaccessible, and remote file:// links hide 使用默认应用打开 in right-click menu.
  await app.rightClick("id:message-markdown-local-open-msg >> text:缺失页");
  expect(app.menu()?.map(i => i.label)).toEqual(["打开链接", "复制链接地址", "在文件管理器中显示", "下载到本地"]);
  await app.closeMenu();

  await app.rightClick("id:message-markdown-local-open-msg >> text:受限文件");
  expect(app.menu()?.map(i => i.label)).toEqual(["打开链接", "复制链接地址", "在文件管理器中显示", "下载到本地"]);
  await app.closeMenu();

  await app.rightClick("id:message-markdown-local-open-msg >> text:远端共享");
  expect(app.menu()?.map(i => i.label)).toEqual(["打开链接", "复制链接地址"]);
  await app.closeMenu();

  // 3. Built-in preview modal top bar shows 使用默认应用打开 for local .html and invokes default app on click.
  await app.press("id:message-markdown-local-open-msg >> text:演示页");
  await app.waitFor("id:library-preview-text");
  expect(app.shows("id:preview-open-default")).toBe(true);
  await app.press("id:preview-open-default");
  await app.waitUntil(() => (JSON.parse(app.storage().localFileOpens ?? "[]") as string[]).length === 2);
  expect(JSON.parse(app.storage().localFileOpens ?? "[]")).toEqual([htmlPath, htmlPath]);

  // 4. If the local file vanishes while the preview modal is open, clicking 使用默认应用打开 shows a clear error toast.
  await app.host.send("set-local-file-check", {
    path: htmlPath,
    accessible: false,
    errorCode: "not_found",
    message: "本机找不到该文件",
  });
  await app.press("id:preview-open-default");
  await app.waitFor("id:feedback-error >> text:/本机找不到该文件/");
  await app.press("id:library-preview >> label:关闭");
  await app.waitFor("id:library-preview", { state: "gone" });

  // 5. Image file link preview modal also shows 使用默认应用打开 in top action bar.
  await app.press("id:message-markdown-local-open-msg >> text:截图");
  await app.waitFor("id:library-preview-image");
  expect(app.shows("id:preview-image-actions >> id:preview-open-default")).toBe(true);
  await app.press("id:preview-image-actions >> id:preview-open-default");
  await app.waitUntil(() => (JSON.parse(app.storage().localFileOpens ?? "[]") as string[]).length === 4);
  expect(JSON.parse(app.storage().localFileOpens ?? "[]").at(-1)).toBe(imgPath);
  await app.press("id:library-preview >> label:关闭");
  await app.waitFor("id:library-preview", { state: "gone" });

  // 6. Missing local file preview modal hides 使用默认应用打开.
  await app.press("id:message-markdown-local-open-msg >> text:缺失页");
  await app.waitFor("id:preview-error >> text:找不到文件");
  expect(app.shows("id:preview-open-default")).toBe(false);
  await app.press("id:library-preview >> label:关闭");
  await app.waitFor("id:library-preview", { state: "gone" });

  // Ensure direct default-app opening never goes through sidecar message.open-file.
  const commands = JSON.parse(app.storage().commands ?? "[]") as { type: string }[];
  expect(commands.some(c => c.type === "message.open-file")).toBe(false);
});

test("remote Bot chat links and preview modal hide 使用默认应用打开 even when path looks local", async () => {
  const remoteHtml = "/srv/remote-host/report.html";
  const remoteApk = "/srv/remote-host/release.apk";
  const [htmlKey, apkKey] = await Promise.all([previewLinkKey(remoteHtml), previewLinkKey(remoteApk)]);

  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    host: {
      params: {
        multiMachine: true,
        localFileChecks: {
          [remoteHtml]: { accessible: true, resolvedPath: remoteHtml, entryType: "file" },
        },
        previewFiles: {
          [htmlKey]: { kind: "text", name: "report.html", mime: "text/plain", content: "<h1>Remote</h1>" },
          [apkKey]: { error: "不支持此文件格式" },
        },
      },
    },
  });

  await app.waitFor("id:sidebar-column >> text:远端助手 B");
  await app.press("id:sidebar-column >> text:远端助手 B");
  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:remote-b",
    typing: false,
    messages: [{
      id: "remote-open-msg",
      threadId: "dm:remote-b",
      author: { kind: "bot", id: "remote-b" },
      kind: "text",
      text: `远端报告 [report.html](file://${remoteHtml}) 与 [release.apk](file://${remoteApk})`,
      createdAt: 20,
      requestId: "req-remote-open",
    }],
  });

  await app.waitFor("id:message-markdown-remote-open-msg >> text:report.html");
  await app.rightClick("id:message-markdown-remote-open-msg >> text:report.html");
  expect(app.menu()?.map(i => i.label)).toEqual(["打开链接", "复制链接地址", "在文件管理器中显示", "下载到本地"]);
  expect(app.menu()?.some(i => i.label === "使用默认应用打开")).toBe(false);
  await app.closeMenu();

  await app.press("id:message-markdown-remote-open-msg >> text:report.html");
  await app.waitFor("id:library-preview-text");
  expect(app.shows("id:preview-download")).toBe(true);
  expect(app.shows("id:preview-open-default")).toBe(false);
  await app.press("id:library-preview >> label:关闭");
  await app.waitFor("id:library-preview", { state: "gone" });

  await app.press("id:message-markdown-remote-open-msg >> text:release.apk");
  await app.waitFor("id:preview-error >> text:不支持此文件格式");
  expect(app.shows("id:preview-download")).toBe(true);
  expect(app.shows("id:preview-open-default")).toBe(false);
  await app.press("id:library-preview >> label:关闭");
  await app.waitFor("id:library-preview", { state: "gone" });
});
