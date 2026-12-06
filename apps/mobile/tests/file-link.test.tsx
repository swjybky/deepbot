import { expect, open, test } from "nsh/test";
import { previewLinkKey } from "../../../packages/agent/src/preview.ts";

test("file:// file and folder links render underlined, strip trailing slashes for display names, and route preview vs download modal", async () => {
  const mdHref = "file:///tmp/workspace/report.md";
  const zipHref = "file:///tmp/workspace/archive.zip";
  const dirHref = "file:///tmp/workspace/release-dir/";
  const emptyDirHref = "file:///tmp/workspace/empty-dir///";
  const blockedHref = "file:///tmp/workspace/huge-model.bin";
  const badHref = "file:///etc/passwd";

  const [mdKey, zipKey, dirKey, emptyDirKey, blockedKey, badKey] = await Promise.all([
    previewLinkKey(mdHref),
    previewLinkKey(zipHref),
    previewLinkKey(dirHref),
    previewLinkKey(emptyDirHref),
    previewLinkKey(blockedHref),
    previewLinkKey(badHref),
  ]);

  const markdown = [
    `查看 [设计文档](${mdHref})`,
    `下载 [归档压缩包](${zipHref})`,
    `下载 [发布目录](${dirHref})`,
    `查看 [空目录](${emptyDirHref})`,
    `超大 [模型权重](${blockedHref})`,
    `越界 [系统文件](${badHref})`,
  ].join("\n\n");

  const app = await open("../FileLinkFixture.tsx", {
    host: {
      params: {
        messageId: "msg-file-1",
        failFirstDownload: true,
        manualDownload: true,
        markdown,
        inspectRules: {
          [mdKey]: {
            info: {
              name: "report.md",
              downloadName: "report.md",
              entryType: "file",
              previewKind: "text",
              textFormat: "markdown",
              mime: "text/markdown",
              bytes: 1280,
              downloadable: true,
            },
          },
          [zipKey]: {
            info: {
              name: "archive.zip",
              downloadName: "archive.zip",
              entryType: "file",
              mime: "application/zip",
              bytes: 2048,
              downloadable: true,
            },
          },
          [dirKey]: {
            manual: true,
            info: {
              name: "release-dir",
              downloadName: "release-dir.zip",
              entryType: "directory",
              mime: "application/zip",
              bytes: 15360,
              fileCount: 4,
              downloadable: true,
            },
          },
          [emptyDirKey]: {
            info: {
              name: "empty-dir",
              downloadName: "empty-dir.zip",
              entryType: "directory",
              mime: "application/zip",
              bytes: 0,
              fileCount: 0,
              downloadable: true,
            },
          },
          [blockedKey]: {
            info: {
              name: "huge-model.bin",
              downloadName: "huge-model.bin",
              entryType: "file",
              mime: "application/octet-stream",
              bytes: 200 * 1024 * 1024,
              downloadable: false,
              downloadBlockedReason: "文件超过 100 MiB 上限，暂不支持下载",
            },
          },
          [badKey]: {
            error: "路径不在 Bot 的工作区或关联文件夹内",
          },
        },
      },
    },
  });

  // 1. Links render with underline style from TextView classes.link.
  const style = app.spanStyle("id:mobile-message-markdown-msg-file-1 >> text:归档压缩包");
  expect(style.underline).toBe(true);

  // 2. Previewable file opens in-app preview directly without download modal, and top-bar download button triggers download.
  await app.press("id:mobile-message-markdown-msg-file-1 >> text:设计文档");
  await app.waitFor("text:preview:report.md");
  expect(app.shows("id:mobile-file-link-dialog")).toBe(false);
  expect(app.shows("id:mobile-preview-download")).toBe(true);

  // Clicking preview download hits failFirstDownload -> error with retry -> retry succeeds -> done.
  await app.press("id:mobile-preview-download");
  await app.waitFor("id:mobile-file-download-progress");
  expect(app.shows("text:50%")).toBe(true);
  await app.press("id:finish-download");
  await app.waitFor("id:mobile-file-link-error");
  expect(app.shows("text:网络连接中断，请重试")).toBe(true);
  await app.press("id:mobile-file-download-retry");
  await app.waitFor("id:mobile-file-download-progress");
  await app.press("id:finish-download");
  await app.waitFor("text:已保存到本地");
  expect(app.shows("text:Download/DeepBot/report.md")).toBe(true);
  await app.press("id:mobile-file-download-done");
  await app.waitFor("id:mobile-file-link-dialog", { state: "gone" });
  await app.press("id:close-preview");

  // 3. Folder link strips trailing slash for inspecting display name ("release-dir"), shows summary, and supports cancel during download.
  await app.press("id:mobile-message-markdown-msg-file-1 >> text:发布目录");
  await app.waitFor("text:clicked:release-dir");
  await app.waitFor("text:正在读取文件信息…");
  await app.press("id:resolve-inspect");
  await app.waitFor("text:文件夹 · 共 4 个文件，约 15 KB · 将打包为 release-dir.zip");
  expect(app.shows("text:打包并下载 (.zip)")).toBe(true);
  await app.press("id:mobile-file-download-confirm");
  await app.waitFor("id:mobile-file-download-progress");
  await app.press("id:mobile-file-download-cancel");
  await app.waitFor("id:mobile-file-link-dialog", { state: "gone" });

  // 4. Empty folder (multiple trailing slashes) strips all slashes and displays empty-folder copy, then downloads.
  await app.press("id:mobile-message-markdown-msg-file-1 >> text:空目录");
  await app.waitFor("text:clicked:empty-dir");
  await app.waitFor("text:空文件夹 · 将打包为 empty-dir.zip");
  await app.press("id:mobile-file-download-confirm");
  await app.waitFor("id:mobile-file-download-progress");
  await app.press("id:finish-download");
  await app.waitFor("text:已保存到本地");
  expect(app.shows("text:Download/DeepBot/empty-dir.zip")).toBe(true);
  await app.press("id:mobile-file-download-done");
  await app.waitFor("id:mobile-file-link-dialog", { state: "gone" });

  // 4b. Normal non-previewable file (.zip) shows file summary + "下载到本地" button and downloads cleanly.
  await app.press("id:mobile-message-markdown-msg-file-1 >> text:归档压缩包");
  await app.waitFor("text:clicked:archive.zip");
  await app.waitFor("text:文件 · 2.0 KB · 暂不支持直接预览，可下载到本地");
  expect(app.shows("text:下载到本地")).toBe(true);
  await app.press("id:mobile-file-download-confirm");
  await app.waitFor("id:mobile-file-download-progress");
  await app.press("id:finish-download");
  await app.waitFor("text:已保存到本地");
  expect(app.shows("text:Download/DeepBot/archive.zip")).toBe(true);
  await app.press("id:mobile-file-download-done");
  await app.waitFor("id:mobile-file-link-dialog", { state: "gone" });

  // 5. Blocked file highlights reason and shows only "关闭" (no download confirm button).
  await app.press("id:mobile-message-markdown-msg-file-1 >> text:模型权重");
  await app.waitFor("id:mobile-file-link-blocked");
  expect(app.shows("text:文件超过 100 MiB 上限，暂不支持下载")).toBe(true);
  expect(app.shows("id:mobile-file-download-confirm")).toBe(false);
  await app.press("id:mobile-file-link-close");
  await app.waitFor("id:mobile-file-link-dialog", { state: "gone" });

  // 6. Security error on inspect shows error message and closes cleanly.
  await app.press("id:mobile-message-markdown-msg-file-1 >> text:系统文件");
  await app.waitFor("id:mobile-file-link-error");
  expect(app.shows("text:路径不在 Bot 的工作区或关联文件夹内")).toBe(true);
  expect(app.shows("id:mobile-file-download-retry")).toBe(false);
  await app.press("id:mobile-file-link-close");
  await app.waitFor("id:mobile-file-link-dialog", { state: "gone" });
});
