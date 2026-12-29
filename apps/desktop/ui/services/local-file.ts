import { platform } from "nsh";
import { linkPath } from "../../../../packages/agent/src/protocol";
import { errorMessage } from "../../../../packages/agent/src/wire-values";

export type LocalFileErrorCode =
  | "invalid_path"
  | "remote_path"
  | "not_found"
  | "permission_denied"
  | "unsupported_entry"
  | "unavailable"
  | "io_error"
  | "launch_failed";

export type LocalFileEntryType = "file" | "directory";

export interface LocalFileProbeResult {
  accessible: boolean;
  resolvedPath?: string | null;
  entryType?: LocalFileEntryType | string | null;
  errorCode?: LocalFileErrorCode | string | null;
  message?: string | null;
}

export interface LocalFileOpenResult {
  ok: boolean;
  resolvedPath?: string | null;
  errorCode?: LocalFileErrorCode | string | null;
  message?: string | null;
}

export interface LocalFileSource {
  probe(path: string): LocalFileProbeResult;
  openWithDefaultApp(path: string): Promise<LocalFileOpenResult>;
}

export interface LocalFileAccessOptions {
  /** Explicitly mark a target as belonging to a remote computer (e.g. remote Bot or remote workspace). */
  isRemote?: boolean | undefined;
}

export type NormalizedLocalFileTarget =
  | { ok: true; path: string }
  | { ok: false; errorCode: "invalid_path" | "remote_path"; message: string };

const REMOTE_FILE_ERROR = "远端电脑上的文件无法使用本机默认应用打开";
const NON_LOCAL_FILE_ERROR = "仅支持使用默认应用打开本机文件";
const INVALID_PATH_ERROR = "文件路径无效";
const RELATIVE_PATH_ERROR = "仅支持打开本机绝对路径文件";

let nativeLocalFileSource: LocalFileSource | undefined;

/** Register the desktop native local-file implementation (or a test double). */
export function setLocalFileSource(source: LocalFileSource | undefined): void {
  nativeLocalFileSource = source;
}

function isAbsoluteLocalPath(value: string): boolean {
  return /^(?:\/(?!\/)|[a-z]:[/\\])/i.test(value);
}

function hasNonDriveUriScheme(value: string): boolean {
  if (/^[a-z]:[/\\]/i.test(value)) return false;
  return /^[a-z][a-z0-9+.-]*:/i.test(value);
}

/** Validate and normalize a local file path or local file:// URL before hitting the OS layer. */
export function normalizeLocalFileTarget(input: string): NormalizedLocalFileTarget {
  const trimmed = input.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { ok: false, errorCode: "invalid_path", message: INVALID_PATH_ERROR };
  }
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
    return { ok: false, errorCode: "remote_path", message: REMOTE_FILE_ERROR };
  }
  if (/^file:\/\//i.test(trimmed)) {
    const resolved = linkPath(trimmed);
    if (resolved) return { ok: true, path: resolved };
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password || (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost")) {
        return { ok: false, errorCode: "remote_path", message: REMOTE_FILE_ERROR };
      }
    } catch {
      // Fall through to invalid_path when URL parsing fails.
    }
    return { ok: false, errorCode: "invalid_path", message: INVALID_PATH_ERROR };
  }
  if (trimmed.includes("://") || hasNonDriveUriScheme(trimmed)) {
    return { ok: false, errorCode: "remote_path", message: NON_LOCAL_FILE_ERROR };
  }
  if (!isAbsoluteLocalPath(trimmed)) {
    return { ok: false, errorCode: "invalid_path", message: RELATIVE_PATH_ERROR };
  }
  return { ok: true, path: trimmed };
}

/** Synchronously check whether a path is a locally accessible file or folder on this computer. */
export function probeLocalFile(
  input: string | undefined,
  options?: LocalFileAccessOptions,
): LocalFileProbeResult {
  if (options?.isRemote) {
    return { accessible: false, errorCode: "remote_path", message: REMOTE_FILE_ERROR };
  }
  if (platform.os === "web") {
    return { accessible: false, errorCode: "unavailable", message: "当前环境不支持使用系统默认应用打开本地文件" };
  }
  if (!input) {
    return { accessible: false, errorCode: "invalid_path", message: INVALID_PATH_ERROR };
  }
  const normalized = normalizeLocalFileTarget(input);
  if (!normalized.ok) {
    return { accessible: false, errorCode: normalized.errorCode, message: normalized.message };
  }
  if (!nativeLocalFileSource) {
    return { accessible: false, errorCode: "unavailable", message: "请在 DeepBot 桌面客户端中使用默认应用打开本地文件" };
  }
  try {
    return nativeLocalFileSource.probe(normalized.path);
  } catch (error) {
    return { accessible: false, errorCode: "io_error", message: `检查本地文件失败：${errorMessage(error)}` };
  }
}

/** Quick boolean gate for UI menus and action buttons. */
export function canOpenLocalFileWithDefaultApp(
  input: string | undefined,
  options?: LocalFileAccessOptions,
): boolean {
  return probeLocalFile(input, options).accessible;
}

/**
 * Open a local file or folder with the current OS's default application.
 * Reusable across chat links, preview modals, and workspace file trees.
 */
export async function openLocalFileWithDefaultApp(
  input: string,
  options?: LocalFileAccessOptions,
): Promise<LocalFileOpenResult> {
  if (options?.isRemote) {
    return { ok: false, errorCode: "remote_path", message: REMOTE_FILE_ERROR };
  }
  if (platform.os === "web") {
    return { ok: false, errorCode: "unavailable", message: "当前环境不支持使用系统默认应用打开本地文件" };
  }
  const normalized = normalizeLocalFileTarget(input);
  if (!normalized.ok) {
    return { ok: false, errorCode: normalized.errorCode, message: normalized.message };
  }
  if (!nativeLocalFileSource) {
    return { ok: false, errorCode: "unavailable", message: "请在 DeepBot 桌面客户端中使用默认应用打开本地文件" };
  }
  try {
    return await nativeLocalFileSource.openWithDefaultApp(normalized.path);
  } catch (error) {
    return { ok: false, errorCode: "launch_failed", message: `无法使用默认应用打开文件：${errorMessage(error)}` };
  }
}
