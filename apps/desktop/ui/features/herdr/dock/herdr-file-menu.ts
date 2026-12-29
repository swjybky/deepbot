import type { MenuItem } from "nsh/desktop";
import { openLocalFileWithDefaultApp, probeLocalFile } from "../../../services/local-file";
import { notify } from "../../../state/feedback";
import { absolutePath } from "./herdr-files";
import { absoluteFile } from "./herdr-links";

export const OPEN_WITH_DEFAULT_APP_LABEL = "使用默认应用打开";

const FILE_ONLY_ERROR = "仅支持使用默认应用打开本机文件";
const REMOTE_FILE_ERROR = "远端电脑上的文件无法使用本机默认应用打开";
const INVALID_PATH_ERROR = "文件路径无效";
const OPEN_FAILED_ERROR = "无法使用默认应用打开文件";

export interface WorkspaceFileTarget {
  cwd: string;
  /** Relative path within cwd, "" for workspace root, or an absolute path for an external file. */
  id: string;
  isDirectory: boolean;
  isRemote: boolean;
}

export type WorkspaceDefaultAppDecision =
  | { allowed: true; path: string }
  | { allowed: false; reason: "directory" | "remote" | "invalid_path" | "inaccessible"; message?: string };

export interface WorkspaceFileMenuActions {
  create: (dir: string) => void;
  mkdir: (dir: string) => void;
  copyItem: (id: string) => void;
  cutItem: (id: string) => void;
  paste: (dir: string) => void;
  rename: (id: string) => void;
  copyRelativePath: (value: string) => void;
  copyAbsolutePath: (value: string) => void;
  openWithDefaultApp: (target: WorkspaceFileTarget) => void;
  revealInFileManager: (id: string) => void;
  remove: (id: string) => void;
}

export function resolveWorkspaceLocalFilePath(target: WorkspaceFileTarget): string | null {
  if (target.isDirectory || target.isRemote || !target.id) return null;
  if (absoluteFile(target.id)) return target.id;
  if (!target.cwd.trim()) return null;
  return absolutePath(target.cwd, target.id);
}

export function evaluateWorkspaceDefaultApp(target: WorkspaceFileTarget): WorkspaceDefaultAppDecision {
  if (target.isDirectory || !target.id) return { allowed: false, reason: "directory" };
  if (target.isRemote) return { allowed: false, reason: "remote" };
  const path = resolveWorkspaceLocalFilePath(target);
  if (!path) return { allowed: false, reason: "invalid_path" };
  const probe = probeLocalFile(path, { isRemote: false });
  if (!probe.accessible) {
    return {
      allowed: false,
      reason: "inaccessible",
      ...(probe.message ? { message: probe.message } : {}),
    };
  }
  if (probe.entryType === "directory") return { allowed: false, reason: "directory" };
  return { allowed: true, path };
}

export async function openWorkspaceFileWithDefaultApp(target: WorkspaceFileTarget): Promise<boolean> {
  if (target.isRemote) {
    const result = await openLocalFileWithDefaultApp(target.id || target.cwd, { isRemote: true });
    notify("error", result.message || REMOTE_FILE_ERROR);
    return false;
  }
  if (target.isDirectory || !target.id) {
    notify("error", FILE_ONLY_ERROR);
    return false;
  }
  const path = resolveWorkspaceLocalFilePath(target);
  if (!path) {
    notify("error", INVALID_PATH_ERROR);
    return false;
  }
  const probe = probeLocalFile(path, { isRemote: false });
  if (!probe.accessible) {
    notify("error", probe.message || OPEN_FAILED_ERROR);
    return false;
  }
  if (probe.entryType === "directory") {
    notify("error", FILE_ONLY_ERROR);
    return false;
  }
  const result = await openLocalFileWithDefaultApp(path, { isRemote: false });
  if (!result.ok) {
    notify("error", result.message || OPEN_FAILED_ERROR);
    return false;
  }
  return true;
}

export function buildWorkspaceFileMenuItems(
  target: WorkspaceFileTarget,
  options: { dir: string; canPaste: boolean },
  actions: WorkspaceFileMenuActions,
): (MenuItem | false)[] {
  const { id, cwd } = target;
  const { dir, canPaste } = options;
  const defaultApp = evaluateWorkspaceDefaultApp(target);
  return [
    { label: "新建文件", onSelect: () => actions.create(dir) },
    { label: "新建文件夹", onSelect: () => actions.mkdir(dir) },
    { type: "separator" },
    !!id && { label: "复制", onSelect: () => actions.copyItem(id) },
    !!id && { label: "剪切", onSelect: () => actions.cutItem(id) },
    { label: "粘贴", disabled: !canPaste, onSelect: () => actions.paste(dir) },
    !!id && { label: "重命名", onSelect: () => actions.rename(id) },
    { type: "separator" },
    { label: "复制相对路径", onSelect: () => actions.copyRelativePath(id || ".") },
    { label: "复制绝对路径", onSelect: () => actions.copyAbsolutePath(id ? absolutePath(cwd, id) : cwd) },
    defaultApp.allowed && { label: OPEN_WITH_DEFAULT_APP_LABEL, onSelect: () => actions.openWithDefaultApp(target) },
    { label: "在文件管理器中打开", onSelect: () => actions.revealInFileManager(id) },
    !!id && { type: "separator" },
    !!id && { label: "删除", onSelect: () => actions.remove(id) },
  ];
}
