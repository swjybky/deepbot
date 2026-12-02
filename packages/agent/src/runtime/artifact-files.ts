import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, open, realpath, stat, type FileHandle } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { allowedPath, normalizeToolPathInput, PolicyError, type WorkingContext } from "../policy/gate.ts";
import type { FilePreview } from "../protocol.ts";

export type ArtifactFileContext = Pick<WorkingContext, "cwd" | "roots" | "settings">;
export type SystemFileAction = "open" | "show-item" | "open-directory";
const TEXT_LIMIT = 256 * 1024;
const IMAGE_LIMIT = 8 * 1024 * 1024;

export async function resolveLocalReadablePath(input: string): Promise<string> {
  const normalized = normalizeToolPathInput(input);
  if (!normalized || normalized.includes("\0") || !isAbsolute(normalized)) throw new PolicyError("文件路径无效");
  const candidate = resolve(normalized);
  try {
    return await realpath(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      const info = await lstat(candidate).catch(() => undefined);
      if (info?.isSymbolicLink()) throw new PolicyError("不允许操作悬空符号链接");
      throw new Error("找不到文件");
    }
    if (code === "EACCES" || code === "EPERM") throw new Error("没有权限读取文件");
    throw error;
  }
}

async function openVerifiedHandle(
  resolvePath: () => Promise<string>,
  allowDirectory: boolean,
  changedMessage: string,
) {
  const path = await resolvePath();
  let file: FileHandle;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error("找不到文件");
    if (code === "EACCES" || code === "EPERM") throw new Error("没有权限读取文件");
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() && !(allowDirectory && info.isDirectory()))
      throw new Error(allowDirectory ? "只能显示普通文件或目录" : "只能读取普通文件");
    const current = await resolvePath();
    const named = await stat(current);
    if (current !== path || named.dev !== info.dev || named.ino !== info.ino) throw new PolicyError(changedMessage);
    return { file, path, info };
  } catch (e) { await file.close(); throw e; }
}

export async function openCheckedFile(context: ArtifactFileContext, input: string, allowDirectory = false) {
  // A saved work directory still resolves relative paths after a folder has been disconnected.
  return openVerifiedHandle(() => allowedPath(context, input, context.roots), allowDirectory, "产物文件路径已变化");
}

export async function openLocalReadableFile(input: string, allowDirectory = false) {
  return openVerifiedHandle(() => resolveLocalReadablePath(input), allowDirectory, "文件路径已变化");
}

export async function checkLocalReadablePath(input: string, expectedPath: string): Promise<void> {
  try {
    if (await resolveLocalReadablePath(input) !== expectedPath) throw new Error("文件或读取授权已变化，请重新打开");
    await access(expectedPath, constants.R_OK);
  } catch {
    throw new Error("文件或读取授权已变化，请重新打开");
  }
}

async function withFile<T>(
  context: ArtifactFileContext, input: string, read: (file: FileHandle, path: string, directory: boolean) => Promise<T>, allowDirectory = false,
): Promise<T> {
  const { file, path, info } = await openCheckedFile(context, input, allowDirectory);
  try { return await read(file, path, info.isDirectory()); } finally { await file.close(); }
}

export async function checkArtifactFile(context: ArtifactFileContext, input: string): Promise<string> {
  return withFile(context, input, async (_file, path) => path);
}

export async function hashArtifactFile(context: ArtifactFileContext, input: string): Promise<{ path: string; hash: string }> {
  return withFile(context, input, async (file, path) => {
    const initial = await file.stat();
    const hash = createHash("sha256");
    let offset = 0;
    const data = Buffer.allocUnsafe(64 * 1024);
    while (offset < initial.size) {
      const { bytesRead } = await file.read(data, 0, Math.min(data.length, initial.size - offset), offset);
      if (bytesRead === 0) throw new Error("计算校验值时文件发生变化，请重试");
      hash.update(data.subarray(0, bytesRead));
      offset += bytesRead;
    }
    const current = await file.stat();
    if (current.size !== initial.size || current.mtimeMs !== initial.mtimeMs || current.ctimeMs !== initial.ctimeMs)
      throw new Error("计算校验值时文件发生变化，请重试");
    return { path, hash: hash.digest("hex") };
  });
}

export async function readPrefix(file: FileHandle, size: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(buffer, offset, size - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

export function imageMime(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const header = bytes.toString("latin1", 0, 6);
  if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  if (header.startsWith("RIFF") && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return undefined;
}

export async function previewArtifactFile(context: ArtifactFileContext, input: string): Promise<FilePreview> {
  return withFile(context, input, async (file) => {
    const mime = imageMime(await readPrefix(file, 12));
    const limit = mime ? IMAGE_LIMIT : TEXT_LIMIT;
    const bytes = await readPrefix(file, limit + 1);
    const truncated = bytes.length > limit;
    if (mime) {
      if (truncated) throw new Error("图片较大，请使用系统应用查看");
      return { kind: "image", image: `data:${mime};base64,${bytes.toString("base64")}` };
    }
    const unsupported = "此文件格式暂不支持内置预览";
    if (bytes.toString("latin1", 0, 5) === "%PDF-") throw new Error(unsupported);
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, limit), { stream: truncated }); }
    catch { throw new Error(unsupported); }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text)) throw new Error(unsupported);
    return { kind: "text", text, truncated };
  });
}

const LINUX_VIDEO_PATH = /\.(?:mp4|m4v|mov|webm|mkv|avi|ogv|mpeg|mpg|m2ts|3gp|3g2|flv|wmv|asf)$/i;
const LINUX_ARCHIVE_PATH = /\.(?:tar(?:\.(?:gz|bz2|xz|zst))?|tgz|tbz2|txz|zip|7z|rar)$/i;
const TOTEM_DESKTOP = "org.gnome.Totem.desktop";
const NAUTILUS_DESKTOP = "org.gnome.Nautilus.desktop";
const FILE_ROLLER_DESKTOP = "org.gnome.FileRoller.desktop";
const LINUX_VIDEO_PLAYER_DESKTOPS = new Set([
  "vlc.desktop",
  "org.videolan.VLC.desktop",
  "mpv.desktop",
  "io.mpv.Mpv.desktop",
  "io.github.celluloid_player.Celluloid.desktop",
  "org.kde.haruna.desktop",
  "smplayer.desktop",
  "org.gnome.Showtime.desktop",
  "org.kde.dragonplayer.desktop",
  "org.kde.kaffeine.desktop",
  "parole.desktop",
]);

function isWaylandSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.WAYLAND_DISPLAY) || env.XDG_SESSION_TYPE === "wayland";
}

function requestDesktopOpen(program: string, args: string[], env?: NodeJS.ProcessEnv): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: "ignore", env, signal: AbortSignal.timeout(8000) });
    child.once("error", reject);
    child.once("exit", resolve);
  });
}

function readCommandStdout(
  program: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  timeoutMs = 3000,
): Promise<{ status: number | null; stdout: string } | null> {
  return new Promise((resolve) => {
    const child = spawn(program, args, { stdio: ["ignore", "pipe", "ignore"], env, signal: AbortSignal.timeout(timeoutMs) });
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const done = (result: { status: number | null; stdout: string } | null) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (total >= 64 * 1024) return;
      const slice = chunk.subarray(0, 64 * 1024 - total);
      chunks.push(slice);
      total += slice.length;
    });
    child.once("error", () => done(null));
    child.once("close", (status) => done({ status, stdout: Buffer.concat(chunks).toString("utf8") }));
  });
}

function launchDetached(program: string, args: string[], env?: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { detached: true, stdio: "ignore", env });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function parseGioMimeHandlers(output: string): { defaultApp?: string; registered: string[] } {
  const defaultApp = output.match(/^Default application for .*?:\s*(\S+)/m)?.[1];
  const registered: string[] = [];
  const seen = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const desktopId = line.match(/^\s+(\S+\.desktop)\s*$/)?.[1];
    if (!desktopId || seen.has(desktopId)) continue;
    seen.add(desktopId);
    registered.push(desktopId);
  }
  return { ...(defaultApp ? { defaultApp } : {}), registered };
}

async function linuxContentType(path: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const info = await readCommandStdout("gio", ["info", "-a", "standard::content-type", path], env);
  return info?.status === 0 ? info.stdout.match(/standard::content-type:\s*(\S+)/i)?.[1] : undefined;
}

async function openWaylandTotemVideo(path: string): Promise<boolean> {
  if (!isWaylandSession() || !LINUX_VIDEO_PATH.test(path)) return false;
  // Probe MIME handlers in C locale while keeping the user's locale for launched players.
  const probeEnv: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  const mime = await linuxContentType(path, probeEnv);
  if (!mime?.startsWith("video/")) return false;
  const mimeResult = await readCommandStdout("gio", ["mime", mime], probeEnv);
  if (!mimeResult || mimeResult.status !== 0) return false;
  const { defaultApp, registered } = parseGioMimeHandlers(mimeResult.stdout);
  if (defaultApp !== TOTEM_DESKTOP) return false;

  // Totem (org.gnome.Totem.desktop) is DBusActivatable, so `gio open` ignores caller env and
  // hits Wayland gtkglsink OpenGL init errors on some drivers; prefer another native video player.
  const alternative = registered.find((id) => id !== TOTEM_DESKTOP && LINUX_VIDEO_PLAYER_DESKTOPS.has(id));
  if (alternative) {
    try {
      if ((await requestDesktopOpen("gtk-launch", [alternative, path])) === 0) return true;
    } catch {
      // Fall through to Totem with software rendering when gtk-launch is missing or fails.
    }
  }
  try {
    await launchDetached("totem", [path], { ...process.env, TOTEM_USE_GST_GTKSINK: "1" });
    return true;
  } catch {
    return false;
  }
}

async function openArchiveViewerOnLinux(path: string): Promise<boolean> {
  const probeEnv = { ...process.env, LC_ALL: "C" };
  const mime = await linuxContentType(path, probeEnv);
  if (!mime) return false;
  const result = await readCommandStdout("gio", ["mime", mime], probeEnv);
  if (result?.status !== 0) return false;
  const { defaultApp, registered } = parseGioMimeHandlers(result.stdout);
  if (defaultApp !== NAUTILUS_DESKTOP) return false;

  // Nautilus treats opening an archive as extraction. A chat link opens a viewer.
  if (!registered.includes(FILE_ROLLER_DESKTOP)) throw new Error("找不到可查看压缩包的归档管理器");
  const status = await requestDesktopOpen("gtk-launch", [FILE_ROLLER_DESKTOP, path]).catch(() => null);
  if (status !== 0) throw new Error("归档管理器未能打开压缩包");
  return true;
}

async function openOnLinux(path: string): Promise<void> {
  if (await openWaylandTotemVideo(path)) return;
  try {
    // GIO reports when it hands the file off. Some xdg-open backends wait
    // for the application to quit, so use it only when GIO is unavailable.
    const status = await requestDesktopOpen("gio", ["open", path]).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return requestDesktopOpen("xdg-open", [path]);
    });
    if (status === 0) return;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ABORT_ERR") throw new Error("系统未及时确认打开文件，请检查默认应用");
    if (code === "ENOENT") throw new Error("找不到系统文件打开器");
  }
  throw new Error("系统打开文件失败，请检查默认应用");
}

async function showInFileManager(path: string, directory: boolean): Promise<void> {
  try {
    let status;
    if (process.platform === "linux") {
      if (directory) return await openOnLinux(path);
      status = await requestDesktopOpen("gdbus", [
        "call", "--session", "--dest", "org.freedesktop.FileManager1", "--object-path", "/org/freedesktop/FileManager1",
        "--method", "org.freedesktop.FileManager1.ShowItems", JSON.stringify([pathToFileURL(path).href]), "",
      ]);
    } else if (process.platform === "darwin") {
      status = await requestDesktopOpen("/usr/bin/open", directory ? ["-a", "Finder", path] : ["-R", path]);
    } else {
      throw new Error("当前系统不支持在文件管理器中显示");
    }
    if (status === 0) return;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ABORT_ERR") throw new Error("文件管理器未及时响应");
    if (code === "ENOENT") throw new Error("找不到系统文件管理器打开工具");
    throw error;
  }
  throw new Error("系统文件管理器未能显示该位置");
}

async function openInSystem(path: string, action: SystemFileAction): Promise<void> {
  if (action !== "open" && !(action === "open-directory" && process.platform === "win32"))
    return showInFileManager(path, action === "open-directory");
  if (process.platform === "linux") return openOnLinux(path);
  const program = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(program, [path], { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

async function openMessageInSystem(path: string, action: SystemFileAction): Promise<void> {
  if (process.platform === "linux" && action === "open" && LINUX_ARCHIVE_PATH.test(path) && await openArchiveViewerOnLinux(path)) return;
  await openInSystem(path, action);
}

export async function openArtifactFile(context: ArtifactFileContext, input: string, launch = openInSystem, action: "open" | "reveal" = "open"): Promise<void> {
  await withFile(context, input, async (_file, path, directory) => {
    const target = directory ? "open-directory" : action === "reveal" ? "show-item" : "open";
    await launch(path, target);
  }, action === "reveal");
}

/** The caller has verified that this local path was linked in a saved chat reply. */
export async function openLocalMessageFile(input: string, launch = openMessageInSystem, action: "open" | "reveal" = "open"): Promise<void> {
  const { file, info, path } = await openLocalReadableFile(input, true);
  try {
    if (info.isDirectory()) {
      await access(path, constants.X_OK).catch(() => { throw new Error("没有权限打开目录"); });
    }
    await launch(path, info.isDirectory() ? "open-directory" : action === "reveal" ? "show-item" : "open");
  } finally {
    await file.close();
  }
}
