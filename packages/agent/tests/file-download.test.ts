import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, symlink, rm, readFile, readdir, open, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { DeepBotApp } from "../src/runtime/app.ts";
import { createDeterministicTestModels } from "../test/multihost-models.ts";
import { seedPreview } from "../test/preview-fixture.ts";
import { PreviewOwner } from "../src/multihost/preview-owner.ts";
import { PreviewReceiver } from "../src/multihost/preview-receiver.ts";
import { FilePreviews } from "../src/multihost/file-previews.ts";
import { isGuestCommand } from "../src/multihost/share-access.ts";
import { RelayClient } from "../src/multihost/relay-client.ts";
import type { ControlPacket } from "../src/multihost/types.ts";
import { peerId } from "../src/multihost/peer-directory.ts";
import { PreviewCache } from "../src/runtime/preview-cache.ts";
import { inspectPreviewSource, openPreviewSource } from "../src/runtime/preview-source.ts";
import { buildDirectoryZip, DEFAULT_ARCHIVE_LIMITS, scanDirectoryForArchive } from "../src/runtime/zip-archive.ts";
import {
  ARCHIVE_MAX_BYTES,
  ARCHIVE_MAX_DEPTH,
  ARCHIVE_MAX_FILES,
  DOWNLOAD_MAX_BYTES,
  PREVIEW_LIMIT,
  classifyTextFormat,
  sanitizeDownloadName,
  validFileInspectResult,
  validMeta,
  type PreviewMeta,
  type PreviewRef,
} from "../src/preview.ts";
import { previewLinkKey, type AgentMessage } from "../src/protocol.ts";
import { decodeHostMessage, isAgentMessage } from "../src/wire.ts";

function sha256(buf: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function verifyZipWithPython(zipPath: string, extractDir: string): { names: string[]; badFile: string | null } {
  const script = `
import json, sys, zipfile
zip_path, out_dir = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(zip_path, "r") as zf:
    bad = zf.testzip()
    names = zf.namelist()
    zf.extractall(out_dir)
print(json.dumps({"names": names, "badFile": bad}))
`;
  const raw = execFileSync("python3", ["-c", script, zipPath, extractDir], { encoding: "utf8" });
  return JSON.parse(raw) as { names: string[]; badFile: string | null };
}

test("protocol/preview/wire helpers: classifyTextFormat, sanitizeDownloadName, validMeta, validFileInspectResult, and wire guards", () => {
  assert.equal(classifyTextFormat("README.md"), "markdown");
  assert.equal(classifyTextFormat("guide.MARKDOWN"), "markdown");
  assert.equal(classifyTextFormat("page.mdx"), "markdown");
  assert.equal(classifyTextFormat("package.json"), "json");
  assert.equal(classifyTextFormat("tsconfig.jsonc"), "json");
  assert.equal(classifyTextFormat("events.jsonl"), "json");
  for (const codeName of ["app.ts", "view.tsx", "index.mjs", "script.py", "lib.rs", "main.go", "Dockerfile", "Makefile", "schema.proto", "config.yaml"]) {
    assert.equal(classifyTextFormat(codeName), "code", codeName);
  }
  assert.equal(classifyTextFormat("notes.txt"), "text");
  assert.equal(classifyTextFormat("output.log"), "text");

  assert.equal(sanitizeDownloadName("  ../secret/..\\file\x00name.txt  "), "__secret___filename.txt");
  assert.equal(sanitizeDownloadName(".."), "download");
  assert.equal(sanitizeDownloadName("."), "download");
  assert.equal(sanitizeDownloadName("   \x00\n  ", "folder"), "folder");
  assert.equal(sanitizeDownloadName("CON"), "_CON");
  assert.equal(sanitizeDownloadName("con.txt"), "_con.txt");
  assert.ok(!sanitizeDownloadName("../../evil").includes(".."));
  assert.ok(!sanitizeDownloadName("a/b\\c").includes("/"));
  assert.ok(!sanitizeDownloadName("a/b\\c").includes("\\"));
  const longName = "a".repeat(250) + ".txt";
  const sanitizedLong = sanitizeDownloadName(longName);
  assert.ok(sanitizedLong.length <= 200);
  assert.ok(sanitizedLong.endsWith(".txt"));
  assert.equal(sanitizeDownloadName("x".repeat(250)).length, 200);

  assert.equal(PREVIEW_LIMIT.file, DOWNLOAD_MAX_BYTES);
  assert.equal(PREVIEW_LIMIT.archive, ARCHIVE_MAX_BYTES);
  assert.equal(DEFAULT_ARCHIVE_LIMITS.maxFiles, ARCHIVE_MAX_FILES);
  assert.equal(DEFAULT_ARCHIVE_LIMITS.maxDepth, ARCHIVE_MAX_DEPTH);

  assert.equal(validMeta({ kind: "file", name: "empty.txt", mime: "text/plain", bytes: 0, originalBytes: 0, truncated: false, version: "1" }), true);
  assert.equal(validMeta({ kind: "file", name: "big.bin", mime: "application/octet-stream", bytes: DOWNLOAD_MAX_BYTES, originalBytes: DOWNLOAD_MAX_BYTES, truncated: false, version: "1" }), true);
  assert.equal(validMeta({ kind: "file", name: "too-big.bin", mime: "application/octet-stream", bytes: DOWNLOAD_MAX_BYTES + 1, originalBytes: DOWNLOAD_MAX_BYTES + 1, truncated: false, version: "1" }), false);
  assert.equal(validMeta({ kind: "file", name: "trunc.txt", mime: "text/plain", bytes: 10, originalBytes: 10, truncated: true, version: "1" }), false);
  assert.equal(validMeta({ kind: "file", name: "mismatch.bin", mime: "application/octet-stream", bytes: 10, originalBytes: 12, truncated: false, version: "1" }), false);
  assert.equal(validMeta({ kind: "file", name: "bad-mime.bin", mime: "bad mime", bytes: 10, originalBytes: 10, truncated: false, version: "1" }), false);
  assert.equal(validMeta({ kind: "archive", name: "dir.zip", mime: "application/zip", bytes: 22, originalBytes: 0, truncated: false, version: "1" }), true);
  assert.equal(validMeta({ kind: "archive", name: "short.zip", mime: "application/zip", bytes: 21, originalBytes: 0, truncated: false, version: "1" }), false);
  assert.equal(validMeta({ kind: "archive", name: "wrong-mime.zip", mime: "application/gzip", bytes: 22, originalBytes: 0, truncated: false, version: "1" }), false);

  const inspectOk = {
    name: "report.md",
    downloadName: "report.md",
    entryType: "file" as const,
    previewKind: "text" as const,
    textFormat: "markdown" as const,
    mime: "text/markdown",
    bytes: 42,
    downloadable: true,
  };
  assert.equal(validFileInspectResult(inspectOk), true);
  assert.equal(validFileInspectResult({ ...inspectOk, previewKind: "image", textFormat: "markdown" }), false);
  assert.equal(validFileInspectResult({ ...inspectOk, entryType: "directory", previewKind: "text" }), false);
  assert.equal(validFileInspectResult({ ...inspectOk, bytes: -1 }), false);

  const ref: PreviewRef = { ownerHostId: "h1", botId: "b1", ownerEpoch: 0, source: { kind: "messageLink", messageId: "m1", linkKey: "a".repeat(64) }, mode: "download" };
  assert.equal(decodeHostMessage({ type: "file.inspect", requestId: "r1", ref }).type, "file.inspect");
  assert.equal(decodeHostMessage({ type: "file.download", requestId: "r2", ref, destinationPath: "/tmp/out.txt" }).type, "file.download");
  assert.equal(decodeHostMessage({ type: "file.download.cancel", requestId: "r3", downloadId: "r2" }).type, "file.download.cancel");

  assert.equal(isAgentMessage({ type: "file.inspected", seq: 1, requestId: "r1", info: inspectOk }), true);
  assert.equal(isAgentMessage({ type: "file.download.progress", seq: 2, requestId: "r2", received: 10, total: 100 }), true);
  assert.equal(isAgentMessage({ type: "file.downloaded", seq: 3, requestId: "r2", path: "/tmp/out.txt", name: "out.txt", bytes: 100, entryType: "file" }), true);

  assert.equal(isGuestCommand({ type: "file.inspect" }), false);
  assert.equal(isGuestCommand({ type: "file.download" }), false);
  assert.equal(isGuestCommand({ type: "file.download.cancel" }), false);
});

test("zip-archive: nested dirs, empty subdirs, Chinese filenames, 0-byte & binary files, symlink/FIFO safety, and limit cleanup", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zip-archive-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const allowedRoot = join(root, "allowed");
  const packDir = join(allowedRoot, "工作交付");
  const outsideDir = join(root, "outside");
  await mkdir(join(packDir, "子目录", "深层"), { recursive: true });
  await mkdir(join(packDir, "空目录"), { recursive: true });
  await mkdir(join(packDir, "嵌套空目录", "最内层空"), { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const textPayload = Buffer.from("第一行中文内容\n第二行 English content\n", "utf8");
  const binaryPayload = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x89, 0x50, 0x4e, 0x47, 0xde, 0xad, 0xbe, 0xef]);
  const pngPayload = await readFile(new URL("../../../apps/desktop/tests/fixtures/paste-sample.png", import.meta.url));
  const largeCompressible = Buffer.from("DeepBot-ZIP-Streaming-Line-\n".repeat(12000), "utf8"); // ~336 KiB (> 64 KiB chunk)

  await writeFile(join(packDir, "说明文档.md"), textPayload);
  await writeFile(join(packDir, "空文件.txt"), Buffer.alloc(0));
  await writeFile(join(packDir, "子目录", "数据.bin"), binaryPayload);
  await writeFile(join(packDir, "子目录", "深层", "示例图片.png"), pngPayload);
  await writeFile(join(packDir, "大日志.log"), largeCompressible);

  // Symlinks (external secret, internal, dangling, self/parent loop) & FIFO must never be followed or packed.
  await writeFile(join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE");
  await symlink(join(outsideDir, "secret.txt"), join(packDir, "逃逸链接.txt"));
  await symlink(outsideDir, join(packDir, "逃逸目录"));
  await symlink(join(packDir, "说明文档.md"), join(packDir, "内部符号链接.md"));
  await symlink(join(packDir, "no-such-file.txt"), join(packDir, "悬空链接.txt"));
  await symlink(packDir, join(packDir, "子目录", "循环上级"));
  await symlink(join(packDir, "子目录", "循环上级"), join(packDir, "子目录", "自循环"));
  if (process.platform === "linux") {
    spawnSync("mkfifo", [join(packDir, "named.pipe")]);
  }

  const scan = await scanDirectoryForArchive(packDir, { roots: [allowedRoot], active: () => true });
  assert.equal(scan.downloadable, true);
  assert.equal(scan.fileCount, 5);
  assert.equal(scan.skippedSymlinks, 6);
  assert.equal(scan.totalBytes, textPayload.length + binaryPayload.length + pngPayload.length + largeCompressible.length);

  const zipPath = join(root, "out.zip");
  const built = await buildDirectoryZip(packDir, zipPath, { roots: [allowedRoot], active: () => true });
  assert.equal(built.fileCount, 5);
  assert.equal(built.skippedSymlinks, 6);
  assert.equal(built.totalBytes, scan.totalBytes);
  assert.equal((await stat(zipPath)).size, built.bytes);

  const extractDir = join(root, "extracted");
  await mkdir(extractDir);
  const py = verifyZipWithPython(zipPath, extractDir);
  assert.equal(py.badFile, null);
  assert.ok(py.names.includes("空目录/"));
  assert.ok(py.names.includes("嵌套空目录/最内层空/"));
  assert.ok(!py.names.some(n => n.includes("逃逸") || n.includes("悬空") || n.includes("循环") || n.includes("内部符号链接") || n.includes("named.pipe")));
  assert.deepEqual(await readFile(join(extractDir, "说明文档.md")), textPayload);
  assert.deepEqual(await readFile(join(extractDir, "空文件.txt")), Buffer.alloc(0));
  assert.deepEqual(await readFile(join(extractDir, "子目录", "数据.bin")), binaryPayload);
  assert.deepEqual(await readFile(join(extractDir, "子目录", "深层", "示例图片.png")), pngPayload);
  assert.deepEqual(await readFile(join(extractDir, "大日志.log")), largeCompressible);
  assert.equal((await stat(join(extractDir, "空目录"))).isDirectory(), true);
  assert.equal((await stat(join(extractDir, "嵌套空目录", "最内层空"))).isDirectory(), true);

  // Empty root directory produces a valid 22-byte empty zip.
  const emptyDir = join(allowedRoot, "空根目录");
  await mkdir(emptyDir, { recursive: true });
  const emptyZip = join(root, "empty.zip");
  const builtEmpty = await buildDirectoryZip(emptyDir, emptyZip, { roots: [allowedRoot] });
  assert.equal(builtEmpty.bytes, 22);
  assert.equal(builtEmpty.fileCount, 0);
  const emptyExtract = join(root, "empty-extract");
  await mkdir(emptyExtract);
  const pyEmpty = verifyZipWithPython(emptyZip, emptyExtract);
  assert.equal(pyEmpty.badFile, null);
  assert.deepEqual(pyEmpty.names, []);

  // Limit protections in scanDirectoryForArchive & buildDirectoryZip (with temp zip cleanup).
  const maxFilesScan = await scanDirectoryForArchive(packDir, { limits: { maxFiles: 3 } });
  assert.equal(maxFilesScan.downloadable, false);
  assert.match(maxFilesScan.blockedReason ?? "", /3 个上限/);

  const maxBytesScan = await scanDirectoryForArchive(packDir, { limits: { maxTotalBytes: 100 } });
  assert.equal(maxBytesScan.downloadable, false);
  assert.match(maxBytesScan.blockedReason ?? "", /上限/);

  const maxDepthScan = await scanDirectoryForArchive(packDir, { limits: { maxDepth: 1 } });
  assert.equal(maxDepthScan.downloadable, false);
  assert.match(maxDepthScan.blockedReason ?? "", /层级过深/);

  const failLimits: Array<[Partial<typeof DEFAULT_ARCHIVE_LIMITS>, RegExp]> = [
    [{ maxFiles: 3 }, /3 个上限/],
    [{ maxTotalBytes: 100 }, /上限/],
    [{ maxArchiveBytes: 80 }, /上限/],
    [{ maxDepth: 1 }, /层级过深/],
  ];
  for (let idx = 0; idx < failLimits.length; idx++) {
    const [limits, pattern] = failLimits[idx]!;
    const badZip = join(root, `fail-${idx}.zip`);
    await assert.rejects(buildDirectoryZip(packDir, badZip, { limits, roots: [allowedRoot] }), pattern);
    await assert.rejects(stat(badZip), /ENOENT/);
  }

  // Cancellation mid-build removes the partial zip file.
  let checks = 0;
  const cancelledZip = join(root, "cancelled.zip");
  await assert.rejects(
    buildDirectoryZip(packDir, cancelledZip, { roots: [allowedRoot], active: () => ++checks < 3 }),
    /取消/,
  );
  await assert.rejects(stat(cancelledZip), /ENOENT/);

  // Outside root boundary is blocked.
  await assert.rejects(scanDirectoryForArchive(outsideDir, { roots: [allowedRoot] }), /路径不在/);
  await assert.rejects(buildDirectoryZip(outsideDir, join(root, "outside.zip"), { roots: [allowedRoot] }), /路径不在/);
});

test("inspectPreviewSource classifies files & directories and enforces all security boundaries", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "inspect-source-"));
  const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guard") };
  const app = await DeepBotApp.open({
    dataDir: dir,
    provider: "test",
    modelId: "test-model",
    models: createDeterministicTestModels("local").models,
    hostGuardEnv: env,
    multihost: { env },
  });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const f = await seedPreview(app);
  const ws = f.bot.workspace;
  const folder = join(ws, "bundle");
  const emptyFolder = join(ws, "empty-folder");
  const hugeFolder = join(ws, "huge-folder");
  const manyFolder = join(ws, "many-folder");
  await mkdir(folder, { recursive: true });
  await mkdir(emptyFolder, { recursive: true });
  await mkdir(hugeFolder, { recursive: true });
  await mkdir(manyFolder, { recursive: true });

  const pngBytes = f.docs[2]!;
  const mp4Bytes = f.docs[1]!;
  const files: Record<string, Buffer | string> = {
    "pic.png": pngBytes,
    "clip.mp4": mp4Bytes,
    "doc.md": "# 标题\n正文",
    "data.json": "{\"ok\":true}",
    "code.ts": "export const x: number = 1;\n",
    "script.py": "print('hi')\n",
    "main.rs": "fn main() {}\n",
    "plain.txt": "hello world",
    "archive.zip": Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]),
    "app.apk": Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]),
    "spec.pdf": "%PDF-1.7\n",
    "raw.bin": Buffer.from([0x00, 0xff, 0xfe, 0x01]),
    "big-image.png": Buffer.concat([pngBytes, Buffer.alloc(PREVIEW_LIMIT.image + 16)]),
  };
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(ws, name), content);
  }

  // Sparse > 100 MiB file and > 100 MiB directory + > 2000 files directory.
  const hugeFile = join(ws, "huge.bin");
  await writeFile(hugeFile, Buffer.from([0xff, 0x00, 0x01]));
  const fh1 = await open(hugeFile, "r+");
  await fh1.truncate(DOWNLOAD_MAX_BYTES + 1);
  await fh1.close();

  const hugeInside = join(hugeFolder, "sparse.bin");
  await writeFile(hugeInside, Buffer.alloc(0));
  const fh2 = await open(hugeInside, "r+");
  await fh2.truncate(ARCHIVE_MAX_BYTES + 1);
  await fh2.close();

  await writeFile(join(folder, "a.txt"), "alpha");
  await writeFile(join(folder, "b.bin"), Buffer.from([1, 2, 3, 4]));
  await Promise.all(Array.from({ length: ARCHIVE_MAX_FILES + 1 }, (_, idx) => writeFile(join(manyFolder, `f-${idx}.txt`), "")));

  const outsideDir = join(dir, "outside");
  await mkdir(outsideDir, { recursive: true });
  const outsideFile = join(outsideDir, "secret.txt");
  await writeFile(outsideFile, "secret");
  const escapedSymlink = join(ws, "escaped-link.txt");
  await symlink(outsideFile, escapedSymlink);
  const danglingSymlink = join(ws, "dangling-link.txt");
  await symlink(join(ws, "does-not-exist.txt"), danglingSymlink);

  const allTargets = [
    ...Object.keys(files).map(n => join(ws, n)),
    hugeFile,
    folder,
    emptyFolder,
    hugeFolder,
    manyFolder,
    outsideFile,
    escapedSymlink,
    danglingSymlink,
  ];
  const msgId = "inspect-msg";
  await app.mutate(l => {
    l.data.messages.push({
      id: msgId,
      threadId: f.bot.threadId,
      author: { kind: "bot", id: f.bot.id },
      kind: "text",
      text: allTargets.map((p, idx) => `[link${idx}](<${p}>)`).join("\n"),
      createdAt: Date.now(),
      requestId: "inspect-seed",
    });
    l.data.messages.push({
      id: "user-msg",
      threadId: f.bot.threadId,
      author: { kind: "person", id: "me" },
      kind: "text",
      text: `[user-link](<${join(ws, "plain.txt")}>)`,
      createdAt: Date.now(),
      requestId: "inspect-user-seed",
    });
  });

  const inspectPath = async (target: string, local = true, guest = false) => inspectPreviewSource({
    ref: { ownerHostId: app.multihost.hostId, botId: f.bot.id, ownerEpoch: f.bot.ownerEpoch ?? 0, source: { kind: "messageLink", messageId: msgId, linkKey: await previewLinkKey(target) } },
    local,
    guest,
    hostId: app.multihost.hostId,
    dataDir: dir,
    active: () => true,
    ledger: () => app.ledgerSnapshot(),
    message: (id, thread) => app.findMessage(id, thread),
    roots: (b, l) => app.rootsOf(b, l),
    assertOwner: b => app.multihost.assertBotExecutable(b),
  });

  const pic = await inspectPath(join(ws, "pic.png"));
  assert.equal(pic.entryType, "file");
  assert.equal(pic.previewKind, "image");
  assert.equal(pic.mime, "image/png");
  assert.equal(pic.downloadable, true);

  const clip = await inspectPath(join(ws, "clip.mp4"));
  assert.equal(clip.previewKind, "video");
  assert.equal(clip.mime, "video/mp4");

  const md = await inspectPath(join(ws, "doc.md"));
  assert.equal(md.previewKind, "text");
  assert.equal(md.textFormat, "markdown");
  assert.equal(md.mime, "text/markdown");

  const js = await inspectPath(join(ws, "data.json"));
  assert.equal(js.previewKind, "text");
  assert.equal(js.textFormat, "json");
  assert.equal(js.mime, "text/plain");

  for (const codeFile of ["code.ts", "script.py", "main.rs"]) {
    const res = await inspectPath(join(ws, codeFile));
    assert.equal(res.previewKind, "text");
    assert.equal(res.textFormat, "code");
    assert.equal(res.mime, "text/plain");
  }

  const txt = await inspectPath(join(ws, "plain.txt"));
  assert.equal(txt.previewKind, "text");
  assert.equal(txt.textFormat, "text");

  assert.equal((await inspectPath(join(ws, "archive.zip"))).previewKind, undefined);
  assert.equal((await inspectPath(join(ws, "archive.zip"))).mime, "application/zip");
  assert.equal((await inspectPath(join(ws, "app.apk"))).mime, "application/vnd.android.package-archive");
  assert.equal((await inspectPath(join(ws, "spec.pdf"))).mime, "application/pdf");
  assert.equal((await inspectPath(join(ws, "raw.bin"))).mime, "application/octet-stream");
  const bigImg = await inspectPath(join(ws, "big-image.png"));
  assert.equal(bigImg.previewKind, undefined);
  assert.equal(bigImg.mime, "image/png");
  assert.equal(bigImg.downloadable, true);

  const huge = await inspectPath(hugeFile);
  assert.equal(huge.downloadable, false);
  assert.match(huge.downloadBlockedReason ?? "", /100 MiB/);

  const emptyInfo = await inspectPath(emptyFolder);
  assert.equal(emptyInfo.entryType, "directory");
  assert.equal(emptyInfo.downloadName, "empty-folder.zip");
  assert.equal(emptyInfo.mime, "application/zip");
  assert.equal(emptyInfo.fileCount, 0);
  assert.equal(emptyInfo.bytes, 0);
  assert.equal(emptyInfo.downloadable, true);

  const dirInfo = await inspectPath(folder);
  assert.equal(dirInfo.entryType, "directory");
  assert.equal(dirInfo.downloadName, "bundle.zip");
  assert.equal(dirInfo.fileCount, 2);
  assert.equal(dirInfo.bytes, 9);
  assert.equal(dirInfo.downloadable, true);

  const hugeDirInfo = await inspectPath(hugeFolder);
  assert.equal(hugeDirInfo.downloadable, false);
  assert.match(hugeDirInfo.downloadBlockedReason ?? "", /100 MiB/);

  const manyDirInfo = await inspectPath(manyFolder);
  assert.equal(manyDirInfo.downloadable, false);
  assert.match(manyDirInfo.downloadBlockedReason ?? "", /2000/);

  // Chat file links are not restricted by workspace roots (local, remote, or guest).
  const outsideLocal = await inspectPath(outsideFile, true, false);
  assert.equal(outsideLocal.downloadName, "secret.txt");
  assert.equal(outsideLocal.previewKind, "text");
  assert.equal(outsideLocal.downloadable, true);
  const outsideGuest = await inspectPath(outsideFile, false, true);
  assert.equal(outsideGuest.downloadName, "secret.txt");
  assert.equal(outsideGuest.downloadable, true);
  const symlinkGuest = await inspectPath(escapedSymlink, false, true);
  assert.equal(symlinkGuest.downloadable, true);

  // Non-location safety boundaries remain enforced.
  await assert.rejects(inspectPath(danglingSymlink, true), /悬空/);
  await assert.rejects(inspectPath(join(ws, "missing-not-in-msg.txt"), true), /找不到该回复中的文件链接/);
  await assert.rejects(inspectPreviewSource({
    ref: { ownerHostId: app.multihost.hostId, botId: f.bot.id, ownerEpoch: f.bot.ownerEpoch ?? 0, source: { kind: "messageLink", messageId: "user-msg", linkKey: await previewLinkKey(join(ws, "plain.txt")) } },
    local: true, hostId: app.multihost.hostId, dataDir: dir, active: () => true,
    ledger: () => app.ledgerSnapshot(), message: (id, thread) => app.findMessage(id, thread),
    roots: (b, l) => app.rootsOf(b, l), assertOwner: b => app.multihost.assertBotExecutable(b),
  }), /不是该 Bot 的回复/);

  // Artifact inspect still enforces roots & permissions, while chat links bypass permissions.files.
  await app.mutate(l => {
    l.data.artifacts.push({ id: "outside-art", workId: "preview-work", name: "secret.txt", path: outsideFile, createdAt: 99 });
  });
  await assert.rejects(inspectPreviewSource({
    ref: { ownerHostId: app.multihost.hostId, botId: f.bot.id, ownerEpoch: f.bot.ownerEpoch ?? 0, source: { kind: "artifact", artifactId: "outside-art" } },
    local: true, hostId: app.multihost.hostId, dataDir: dir, active: () => true,
    ledger: () => app.ledgerSnapshot(), message: (id, thread) => app.findMessage(id, thread),
    roots: (b, l) => app.rootsOf(b, l), assertOwner: b => app.multihost.assertBotExecutable(b),
  }), /路径不在/);

  await app.mutate(l => { l.data.settings.permissions.files = false; });
  assert.equal((await inspectPath(join(ws, "plain.txt"), true)).downloadable, true);
  assert.equal((await inspectPath(outsideFile, false, true)).downloadable, true);
  assert.equal((await inspectPath(folder, true)).downloadable, true);
  await assert.rejects(inspectPreviewSource({
    ref: { ownerHostId: app.multihost.hostId, botId: f.bot.id, ownerEpoch: f.bot.ownerEpoch ?? 0, source: { kind: "artifact", artifactId: f.artifacts[0]!.id } },
    local: true, hostId: app.multihost.hostId, dataDir: dir, active: () => true,
    ledger: () => app.ledgerSnapshot(), message: (id, thread) => app.findMessage(id, thread),
    roots: (b, l) => app.rootsOf(b, l), assertOwner: b => app.multihost.assertBotExecutable(b),
  }), /权限/);
});

test("openPreviewSource(mode=download) + PreviewCache.beginFileTarget + end-to-end DeepBotApp file.inspect/file.download", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "download-e2e-"));
  const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guard") };
  const events: AgentMessage[] = [];
  const app = await DeepBotApp.open({
    dataDir: dir,
    provider: "test",
    modelId: "test-model",
    models: createDeterministicTestModels("local").models,
    hostGuardEnv: env,
    multihost: { env },
    emit: (e) => { events.push(e); },
  });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

  const f = await seedPreview(app);
  const ws = f.bot.workspace;
  const binData = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x11, 0x22, 0x33]);
  const binPath = join(ws, "sample.bin");
  const zeroPath = join(ws, "empty.txt");
  const folderPath = join(ws, "deliverables");
  await mkdir(join(folderPath, "empty-sub"), { recursive: true });
  await writeFile(binPath, binData);
  await writeFile(zeroPath, Buffer.alloc(0));
  await writeFile(join(folderPath, "notes.md"), "# 交付\n");
  await writeFile(join(folderPath, "zero.dat"), Buffer.alloc(0));

  const outsideFile = join(dir, "outside.txt");
  await writeFile(outsideFile, "outside-secret");

  // Seed leftover zip in cache dir and verify PreviewCache startup cleans it up.
  const cacheDir = join(dir, "cache", "file-previews");
  await mkdir(cacheDir, { recursive: true });
  const staleZip = join(cacheDir, `${randomUUID()}.zip`);
  await writeFile(staleZip, "stale");

  const msgId = "dl-msg";
  await app.mutate(l => {
    l.data.messages.push({
      id: msgId,
      threadId: f.bot.threadId,
      author: { kind: "bot", id: f.bot.id },
      kind: "text",
      text: [binPath, zeroPath, folderPath, outsideFile].map((p, idx) => `[item${idx}](<${p}>)`).join("\n"),
      createdAt: Date.now(),
      requestId: "dl-seed",
    });
  });

  const base = { ownerHostId: app.multihost.hostId, botId: f.bot.id, ownerEpoch: f.bot.ownerEpoch ?? 0 };
  const refFor = async (p: string, mode?: "preview" | "download"): Promise<PreviewRef> => ({
    ...base,
    source: { kind: "messageLink", messageId: msgId, linkKey: await previewLinkKey(p) },
    ...(mode ? { mode } : {}),
  });

  // 1. Direct openPreviewSource(mode: "download") + PreviewCache.beginFileTarget + leftover cleanup.
  const cache = new PreviewCache(dir);
  const destZero = join(dir, "downloads", "empty.txt");
  const zeroReader = await openPreviewSource({
    ref: await refFor(zeroPath, "download"), local: true, hostId: app.multihost.hostId, dataDir: dir, images: app.imageProcessor,
    active: () => true, ledger: () => app.ledgerSnapshot(), message: (id, th) => app.findMessage(id, th),
    roots: (b, l) => app.rootsOf(b, l), assertOwner: b => app.multihost.assertBotExecutable(b),
  });
  assert.equal(zeroReader.meta.kind, "file");
  assert.equal(zeroReader.meta.bytes, 0);
  const zeroSink = await cache.beginFileTarget(zeroReader.meta, destZero);
  const savedZero = await zeroSink.finish(sha256(Buffer.alloc(0)));
  await zeroReader.close();
  assert.equal(savedZero, destZero);
  assert.deepEqual(await readFile(destZero), Buffer.alloc(0));
  await assert.rejects(stat(staleZip), /ENOENT/);

  // 2. End-to-end DeepBotApp.command: file.inspect & file.download (single file + directory zip).
  const inspectReqId = randomUUID();
  await app.command({ type: "file.inspect", requestId: inspectReqId, ref: await refFor(folderPath) });
  const inspectedEvent = events.find(e => e.type === "file.inspected" && e.requestId === inspectReqId);
  assert.ok(inspectedEvent?.type === "file.inspected");
  assert.equal(inspectedEvent.info.entryType, "directory");
  assert.equal(inspectedEvent.info.downloadName, "deliverables.zip");
  assert.equal(inspectedEvent.info.fileCount, 2);

  const dlBinReqId = randomUUID();
  const destBin = join(dir, "downloads", "sample.bin");
  await app.command({ type: "file.download", requestId: dlBinReqId, ref: await refFor(binPath), destinationPath: destBin });
  const dlBinDone = events.find(e => e.type === "file.downloaded" && e.requestId === dlBinReqId);
  assert.ok(dlBinDone?.type === "file.downloaded");
  assert.equal(dlBinDone.path, destBin);
  assert.equal(dlBinDone.entryType, "file");
  assert.equal(dlBinDone.bytes, binData.length);
  assert.deepEqual(await readFile(destBin), binData);
  assert.equal(sha256(await readFile(destBin)), sha256(binData));

  const dlDirReqId = randomUUID();
  const destZip = join(dir, "downloads", "deliverables.zip");
  await app.command({ type: "file.download", requestId: dlDirReqId, ref: await refFor(folderPath), destinationPath: destZip });
  const dlDirDone = events.find(e => e.type === "file.downloaded" && e.requestId === dlDirReqId);
  assert.ok(dlDirDone?.type === "file.downloaded");
  assert.equal(dlDirDone.entryType, "directory");
  assert.equal(dlDirDone.name, "deliverables.zip");
  assert.equal((await readdir(cacheDir)).length, 0);
  assert.equal((await readdir(join(dir, "downloads"))).some(n => n.startsWith(".deepbot-part-")), false);

  const zipExtract = join(dir, "zip-out");
  await mkdir(zipExtract);
  const py = verifyZipWithPython(destZip, zipExtract);
  assert.equal(py.badFile, null);
  assert.ok(py.names.includes("empty-sub/"));
  assert.equal(await readFile(join(zipExtract, "notes.md"), "utf8"), "# 交付\n");
  assert.deepEqual(await readFile(join(zipExtract, "zero.dat")), Buffer.alloc(0));

  // 3. Invalid destinationPath is rejected; outside-workspace chat links & files-permission-off links remain downloadable.
  await assert.rejects(app.command({ type: "file.download", requestId: randomUUID(), ref: await refFor(binPath), destinationPath: "relative/out.bin" }), /路径无效/);
  await assert.rejects(app.command({ type: "file.download", requestId: randomUUID(), ref: await refFor(binPath), destinationPath: "/tmp/bad\0.bin" }), /路径无效/);
  const destOutside = join(dir, "downloads", "o.txt");
  await app.command({ type: "file.download", requestId: randomUUID(), ref: await refFor(outsideFile), destinationPath: destOutside });
  assert.equal(await readFile(destOutside, "utf8"), "outside-secret");

  await app.mutate(l => { l.data.settings.permissions.files = false; });
  const destPermsOff = join(dir, "downloads", "allowed-perms-off.bin");
  await app.command({ type: "file.download", requestId: randomUUID(), ref: await refFor(binPath), destinationPath: destPermsOff });
  assert.deepEqual(await readFile(destPermsOff), binData);
  assert.equal((await readdir(join(dir, "downloads"))).some(n => n.startsWith(".deepbot-part-")), false);
});

test("PreviewOwner + PreviewReceiver validate mode vs meta.kind and clean up failed/cancelled downloads", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "preview-dl-channel-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cache = new PreviewCache(dir);

  // 1. Receiver rejects meta.kind mismatch with ref.mode.
  const previewMeta: PreviewMeta = { kind: "text", name: "a.txt", mime: "text/plain", bytes: 3, originalBytes: 3, truncated: false, version: "1" };
  const downloadMeta: PreviewMeta = { kind: "file", name: "a.txt", mime: "text/plain", bytes: 3, originalBytes: 3, truncated: false, version: "1" };

  const dlReceiver = new PreviewReceiver("owner", randomUUID(), {
    oneShot: true,
    sink: m => cache.beginFileTarget(m, join(dir, "never.txt")),
    progress() {},
    invalidated() {},
    send() {},
  });
  const dlTask = dlReceiver.start({ ownerHostId: "owner", botId: "b", ownerEpoch: 0, source: { kind: "artifact", artifactId: "a" }, mode: "download" });
  const dlReject = assert.rejects(dlTask, /元数据无效/);
  await dlReceiver.control("owner", { kind: "preview.meta", requestId: dlReceiver.id, meta: previewMeta });
  await dlReject;

  const pvReceiver = new PreviewReceiver("owner", randomUUID(), {
    sink: m => cache.begin(m),
    progress() {},
    invalidated() {},
    send() {},
  });
  const pvTask = pvReceiver.start({ ownerHostId: "owner", botId: "b", ownerEpoch: 0, source: { kind: "artifact", artifactId: "a" }, mode: "preview" });
  const pvReject = assert.rejects(pvTask, /元数据无效/);
  await pvReceiver.control("owner", { kind: "preview.meta", requestId: pvReceiver.id, meta: downloadMeta });
  await pvReject;

  // 2. PreviewOwner rejects mismatched reader.meta.kind vs request mode.
  const owner = new PreviewOwner();
  const sent: ControlPacket[] = [];
  const reqId = randomUUID();
  owner.control("viewer", {
    kind: "preview.req",
    requestId: reqId,
    ref: { ownerHostId: "owner", botId: "b", ownerEpoch: 0, source: { kind: "artifact", artifactId: "a" }, mode: "download" },
  }, {
    authorized: () => true,
    open: async () => ({ meta: previewMeta, read: async () => Buffer.from("abc"), check: async () => {}, close: async () => {} }),
    send: p => sent.push(p),
    chunk: async () => {},
  });
  for (let i = 0; i < 40 && sent.length === 0; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(sent[0]?.kind, "preview.error");
  if (sent[0]?.kind === "preview.error") assert.match(sent[0].message, /不匹配/);
  owner.clear();

  // 3. PreviewOwner + PreviewReceiver round-trip for download mode with SHA failure cleanup.
  const targetFile = join(dir, "bad-sha.bin");
  const badShaReceiver = new PreviewReceiver("owner", randomUUID(), {
    oneShot: true,
    sink: m => cache.beginFileTarget(m, targetFile),
    progress() {},
    invalidated() {},
    send() {},
  });
  const badShaTask = badShaReceiver.start({ ownerHostId: "owner", botId: "b", ownerEpoch: 0, source: { kind: "artifact", artifactId: "a" }, mode: "download" });
  const badShaReject = assert.rejects(badShaTask, /校验失败/);
  await badShaReceiver.control("owner", { kind: "preview.meta", requestId: badShaReceiver.id, meta: downloadMeta });
  badShaReceiver.chunk("owner", badShaReceiver.id, 0, 1, Buffer.from("abc"));
  await new Promise(r => setTimeout(r, 20));
  await badShaReceiver.control("owner", { kind: "preview.done", requestId: badShaReceiver.id, sha256: "0".repeat(64) });
  await badShaReject;
  await assert.rejects(stat(targetFile), /ENOENT/);
  assert.equal((await readdir(dir)).some(n => n.startsWith(".deepbot-part-")), false);
});

test("multihost & cross-account share: file.inspect, file.download, capability gating, and command.fwd isolation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mh-file-download-"));
  const ownerDir = join(root, "owner-data");
  const ownerGuard = join(root, "owner-guard");
  const viewerDir = join(root, "viewer-data");
  const viewerGuard = join(root, "viewer-guard");
  const openOpts = (dataDir: string, guardDir: string, emit: (e: AgentMessage) => void) => ({
    dataDir,
    models: createDeterministicTestModels("test").models,
    provider: "test",
    modelId: "test-model",
    tickMs: 60_000,
    debounceMs: 60_000,
    hostGuardEnv: { DEEPBOT_HOST_GUARD_DIR: guardDir },
    multihost: { env: { DEEPBOT_HOST_GUARD_DIR: guardDir } },
    emit,
  });
  const ownerEvents: AgentMessage[] = [];
  const viewerEvents: AgentMessage[] = [];
  const ownerApp = await DeepBotApp.open(openOpts(ownerDir, ownerGuard, e => ownerEvents.push(e)));
  const viewerApp = await DeepBotApp.open(openOpts(viewerDir, viewerGuard, e => viewerEvents.push(e)));
  t.after(async () => {
    await viewerApp.close().catch(() => {});
    await ownerApp.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const seeded = await seedPreview(ownerApp);
  const folder = join(seeded.bot.workspace, "shared-pack");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "summary.json"), "{\"shared\":true}");
  const outsideSharedDir = join(root, "outside-shared-dir");
  await mkdir(outsideSharedDir, { recursive: true });
  const outsideSharedPng = join(outsideSharedDir, "mobile-table-overview.png");
  await writeFile(outsideSharedPng, seeded.docs[2]!);
  await writeFile(join(outsideSharedDir, "readme.txt"), "outside-folder-item");

  const linkTarget = join(seeded.cwd, seeded.artifacts[3]!.name);
  const msgId = "mh-link-msg";
  await ownerApp.mutate(l => {
    l.data.messages.push({
      id: msgId,
      threadId: seeded.bot.threadId,
      author: { kind: "bot", id: seeded.bot.id },
      kind: "text",
      text: `[文本](<${linkTarget}>) 与 [目录](<${folder}>) 与 [目录外图片](file://${outsideSharedPng}) 与 [目录外文件夹](<${outsideSharedDir}>)`,
      createdAt: Date.now(),
      requestId: "mh-link-seed",
    });
  });

  const ownerMgr = ownerApp.multihost;
  const viewerMgr = viewerApp.multihost;
  const ownerHostId = ownerMgr.hostId;
  const viewerHostId = viewerMgr.hostId;

  class MockRelay extends RelayClient {
    private readonly onSend: (host: string, packet: ControlPacket) => void;
    private readonly onBulk: (host: string, id: string, index: number, total: number, chunk: Buffer) => void;
    constructor(
      opts: ConstructorParameters<typeof RelayClient>[0],
      onSend: (host: string, packet: ControlPacket) => void,
      onBulk: (host: string, id: string, index: number, total: number, chunk: Buffer) => void,
    ) {
      super(opts);
      this.onSend = onSend;
      this.onBulk = onBulk;
    }
    override get controlConnected() { return true; }
    override isPeerOnline(host: string) { return host === ownerHostId || host === viewerHostId; }
    override async ensureBulkConnected() { return {} as WebSocket; }
    override sendControlPacket(host: string, packet: ControlPacket) { this.onSend(host, packet); }
    override async sendPreviewChunk(host: string, id: string, index: number, total: number, chunk: Buffer) {
      this.onBulk(host, id, index, total, chunk);
    }
  }
  const creds = (hostId: string, deviceId: string) => ({
    version: 1 as const, coordinatorUrl: "http://127.0.0.1", accountId: "acc-dl", email: "dl@example.test",
    hostId, deviceId, deviceToken: "tok", loggedInAt: 0,
  });
  const devices = [
    { hostId: ownerHostId, accountId: "acc-dl", deviceId: ownerMgr.identity.deviceId, label: "Owner", platform: "linux", signPubKey: "", boxPubKey: "", pubKeyFingerprint: "", online: true, lastSeenAt: 1, createdAt: 1 },
    { hostId: viewerHostId, accountId: "acc-dl", deviceId: viewerMgr.identity.deviceId, label: "Viewer", platform: "linux", signPubKey: "", boxPubKey: "", pubKeyFingerprint: "", online: true, lastSeenAt: 1, createdAt: 1 },
  ];
  const ownerRelay = new MockRelay(
    { identity: ownerMgr.identity, callbacks: {}, credentials: creds(ownerHostId, ownerMgr.identity.deviceId) },
    (host, pkt) => { if (host === viewerHostId) queueMicrotask(() => void viewerMgr["handleIncomingControlPacket"](ownerHostId, pkt, 1)); },
    (host, id, idx, tot, chunk) => { if (host === viewerHostId) queueMicrotask(() => viewerMgr["filePreviews"].chunk(ownerHostId, id, idx, tot, chunk)); },
  );
  const viewerRelay = new MockRelay(
    { identity: viewerMgr.identity, callbacks: {}, credentials: creds(viewerHostId, viewerMgr.identity.deviceId) },
    (host, pkt) => { if (host === ownerHostId) queueMicrotask(() => void ownerMgr["handleIncomingControlPacket"](viewerHostId, pkt, 1)); },
    (host, id, idx, tot, chunk) => { if (host === ownerHostId) queueMicrotask(() => ownerMgr["filePreviews"].chunk(viewerHostId, id, idx, tot, chunk)); },
  );
  t.after(() => { ownerRelay.close(); viewerRelay.close(); });

  ownerMgr["credentials"] = creds(ownerHostId, ownerMgr.identity.deviceId);
  ownerMgr["directoryDevices"] = devices;
  ownerMgr["relay"] = ownerRelay;
  viewerMgr["credentials"] = creds(viewerHostId, viewerMgr.identity.deviceId);
  viewerMgr["directoryDevices"] = devices;
  viewerMgr["relay"] = viewerRelay;

  await viewerMgr.syncPeerSnapshot(ownerHostId);
  assert.equal(viewerMgr["filePreviews"].downloadCapable.has(ownerHostId), true);

  const remoteBotId = peerId(ownerHostId, seeded.bot.id);
  const remoteMsgId = peerId(ownerHostId, msgId);
  const remoteFolderRef: PreviewRef = {
    ownerHostId,
    botId: remoteBotId,
    ownerEpoch: seeded.bot.ownerEpoch ?? 0,
    source: { kind: "messageLink", messageId: remoteMsgId, linkKey: await previewLinkKey(folder) },
  };

  const inspId = randomUUID();
  await viewerApp.command({ type: "file.inspect", requestId: inspId, ref: remoteFolderRef });
  const inspEv = viewerEvents.find(e => e.type === "file.inspected" && e.requestId === inspId);
  assert.ok(inspEv?.type === "file.inspected");
  assert.equal(inspEv.info.entryType, "directory");
  assert.equal(inspEv.info.downloadName, "shared-pack.zip");
  assert.equal(inspEv.info.fileCount, 1);

  const dlId = randomUUID();
  const destRemoteZip = join(root, "viewer-downloaded.zip");
  await viewerApp.command({ type: "file.download", requestId: dlId, ref: remoteFolderRef, destinationPath: destRemoteZip });
  const dlEv = viewerEvents.find(e => e.type === "file.downloaded" && e.requestId === dlId);
  assert.ok(dlEv?.type === "file.downloaded");
  assert.equal(dlEv.path, destRemoteZip);
  const py = verifyZipWithPython(destRemoteZip, join(root, "viewer-extracted"));
  assert.equal(py.badFile, null);
  assert.equal(await readFile(join(root, "viewer-extracted", "summary.json"), "utf8"), "{\"shared\":true}");

  // Old peer without fileTransferVersion: 1 is rejected cleanly.
  viewerMgr["filePreviews"].downloadCapable.delete(ownerHostId);
  await assert.rejects(viewerApp.command({ type: "file.inspect", requestId: randomUUID(), ref: remoteFolderRef }), /请更新归属电脑/);
  await assert.rejects(viewerApp.command({ type: "file.download", requestId: randomUUID(), ref: remoteFolderRef, destinationPath: join(root, "nope.zip") }), /请更新归属电脑/);
  viewerMgr["filePreviews"].downloadCapable.add(ownerHostId);

  // Guest share isolation: messageLink works, artifact and forwarded commands are rejected.
  const guestPackets: ControlPacket[] = [];
  const grant = {
    grantId: "g-1", ownerAccountId: "acc-dl", guestAccountId: "acc-guest",
    ownerName: "Owner", guestName: "Guest", botId: seeded.bot.id, botName: seeded.bot.name,
    scope: "chat" as const, createdAt: Date.now(),
  };
  const guestPeer = "share:g-1:guest-host";
  ownerMgr["shares"].ownedShares.set("g-1", { grant, homeHostId: ownerHostId, ownerEpoch: 0, devices: [] });
  ownerMgr["shares"].guestPeers.set(guestPeer, { grantId: "g-1", epoch: 0 });
  ownerMgr["shares"].freshShareDirectory = true;
  const origIsPeerOnline = ownerRelay.isPeerOnline.bind(ownerRelay);
  ownerRelay.isPeerOnline = (h: string) => h === guestPeer || origIsPeerOnline(h);
  ownerRelay.sendControlPacket = (h: string, pkt: ControlPacket) => {
    if (h === guestPeer) guestPackets.push(pkt);
    else if (h === viewerHostId) queueMicrotask(() => void viewerMgr["handleIncomingControlPacket"](ownerHostId, pkt, 1));
  };

  await ownerMgr["handleIncomingControlPacket"](guestPeer, {
    kind: "command.fwd",
    requestId: "fwd-inspect",
    expectedEpoch: 0,
    command: { type: "file.inspect", requestId: "fwd-inspect", ref: remoteFolderRef },
  }, 1);
  const fwdRes = guestPackets.find(p => p.kind === "command.res" && p.requestId === "fwd-inspect");
  assert.ok(fwdRes?.kind === "command.res");
  assert.equal(fwdRes.ok, false);

  await ownerMgr["handleIncomingControlPacket"](guestPeer, {
    kind: "preview.inspect.req",
    requestId: "guest-art-inspect",
    ref: { ownerHostId, botId: seeded.bot.id, ownerEpoch: 0, source: { kind: "artifact", artifactId: "preview-file-0" } },
  }, 2);
  const artRes = guestPackets.find(p => p.kind === "preview.inspect.res" && p.requestId === "guest-art-inspect");
  assert.ok(artRes?.kind === "preview.inspect.res");
  assert.match(artRes.error ?? "", /所有者/);

  await ownerMgr["handleIncomingControlPacket"](guestPeer, {
    kind: "preview.inspect.req",
    requestId: "guest-link-inspect",
    ref: { ownerHostId, botId: seeded.bot.id, ownerEpoch: 0, source: { kind: "messageLink", messageId: msgId, linkKey: await previewLinkKey(linkTarget) } },
  }, 3);
  for (let i = 0; i < 40 && !guestPackets.some(p => p.kind === "preview.inspect.res" && p.requestId === "guest-link-inspect"); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  const linkRes = guestPackets.find(p => p.kind === "preview.inspect.res" && p.requestId === "guest-link-inspect");
  assert.ok(linkRes?.kind === "preview.inspect.res");
  assert.equal(linkRes.info?.downloadName, "中文.txt");
  assert.equal(linkRes.info?.previewKind, "text");

  // Guest share can inspect, preview, and download outside-workspace files & folders without location restrictions.
  const outsidePngRef: PreviewRef = {
    ownerHostId,
    botId: seeded.bot.id,
    ownerEpoch: 0,
    source: { kind: "messageLink", messageId: msgId, linkKey: await previewLinkKey(`file://${outsideSharedPng}`) },
  };
  await ownerMgr["handleIncomingControlPacket"](guestPeer, {
    kind: "preview.inspect.req",
    requestId: "guest-outside-png-inspect",
    ref: outsidePngRef,
  }, 4);
  for (let i = 0; i < 40 && !guestPackets.some(p => p.kind === "preview.inspect.res" && p.requestId === "guest-outside-png-inspect"); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  const outsidePngInspectRes = guestPackets.find(p => p.kind === "preview.inspect.res" && p.requestId === "guest-outside-png-inspect");
  assert.ok(outsidePngInspectRes?.kind === "preview.inspect.res");
  assert.equal(outsidePngInspectRes.error, undefined);
  assert.equal(outsidePngInspectRes.info?.previewKind, "image");
  assert.equal(outsidePngInspectRes.info?.downloadable, true);

  const outsideDirRef: PreviewRef = {
    ownerHostId,
    botId: seeded.bot.id,
    ownerEpoch: 0,
    source: { kind: "messageLink", messageId: msgId, linkKey: await previewLinkKey(outsideSharedDir) },
  };
  await ownerMgr["handleIncomingControlPacket"](guestPeer, {
    kind: "preview.inspect.req",
    requestId: "guest-outside-dir-inspect",
    ref: outsideDirRef,
  }, 5);
  for (let i = 0; i < 40 && !guestPackets.some(p => p.kind === "preview.inspect.res" && p.requestId === "guest-outside-dir-inspect"); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  const outsideDirInspectRes = guestPackets.find(p => p.kind === "preview.inspect.res" && p.requestId === "guest-outside-dir-inspect");
  assert.ok(outsideDirInspectRes?.kind === "preview.inspect.res");
  assert.equal(outsideDirInspectRes.error, undefined);
  assert.equal(outsideDirInspectRes.info?.entryType, "directory");
  assert.equal(outsideDirInspectRes.info?.downloadable, true);

  const guestPreviewReader = await openPreviewSource({
    ref: outsidePngRef,
    local: false,
    guest: true,
    hostId: ownerHostId,
    dataDir: ownerDir,
    images: ownerApp.imageProcessor,
    active: () => true,
    ledger: () => ownerApp.ledgerSnapshot(),
    message: (id, thread) => ownerApp.findMessage(id, thread),
    roots: (b, l) => ownerApp.rootsOf(b, l),
    assertOwner: b => ownerApp.multihost.assertBotExecutable(b),
  });
  assert.equal(guestPreviewReader.meta.kind, "image");
  await guestPreviewReader.check();
  await guestPreviewReader.close();

  const guestDownloadReader = await openPreviewSource({
    ref: { ...outsideDirRef, mode: "download" },
    local: false,
    guest: true,
    hostId: ownerHostId,
    dataDir: ownerDir,
    images: ownerApp.imageProcessor,
    active: () => true,
    ledger: () => ownerApp.ledgerSnapshot(),
    message: (id, thread) => ownerApp.findMessage(id, thread),
    roots: (b, l) => ownerApp.rootsOf(b, l),
    assertOwner: b => ownerApp.multihost.assertBotExecutable(b),
  });
  assert.equal(guestDownloadReader.meta.kind, "archive");
  assert.equal(guestDownloadReader.meta.name, "outside-shared-dir.zip");
  await guestDownloadReader.check();
  await guestDownloadReader.close();

  // Also test FilePreviews.cancelDownload and max 8 concurrent download slots.
  const fp = new FilePreviews({
    host: "self",
    dataDir: root,
    relay: () => undefined,
    online: () => false,
    visible: () => false,
    open: () => new Promise(() => {}), // hangs intentionally to hold slot open
    inspect: async () => { throw new Error("unused"); },
  });
  const pendingDownloads = Array.from({ length: 8 }, (_, idx) =>
    fp.download(`dl-${idx}`, { ownerHostId: "self", botId: "b", ownerEpoch: 0, source: { kind: "artifact", artifactId: "a" } }, join(root, `slot-${idx}.bin`), () => {}),
  );
  await assert.rejects(
    fp.download("dl-9", { ownerHostId: "self", botId: "b", ownerEpoch: 0, source: { kind: "artifact", artifactId: "a" } }, join(root, "slot-9.bin"), () => {}),
    /同时下载的文件过多/,
  );
  fp.cancelDownload("dl-0");
  await assert.rejects(pendingDownloads[0]!, /下载已取消/);
  fp.clear();
  await Promise.allSettled(pendingDownloads);
});
