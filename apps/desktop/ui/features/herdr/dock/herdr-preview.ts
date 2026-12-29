import { herdrBridgeFetchJson } from "../../../state/herdr";
import {
  activeHerdrFilesCwd, activeHerdrMachineId, dispatchHerdrDockIntent, type WorkspaceFileContent,
} from "../../../state/herdr-dock";
import { notify } from "../../../state/feedback";
import { basename } from "./herdr-files";
import { absoluteFile, isHtml } from "./herdr-links";

export const workspaceApi = "/api/herdr/workspace/";
export function fileQuery(cwd: string, path: string) {
  return "?cwd=" + encodeURIComponent(cwd) + "&path=" + encodeURIComponent(path);
}

// Explicit external links only use the single-file read route. Never change the
// workspace root used by the tree, writes, search or the watcher.
export async function readFilePreview(path: string, force = false): Promise<WorkspaceFileContent> {
  const outside = absoluteFile(path);
  if (activeHerdrMachineId()) throw new Error("远端文件不能在本机读取");
  const root = outside ? path.slice(0, path.lastIndexOf("/") + 1) : activeHerdrFilesCwd();
  const rel = outside ? basename(path) : path;
  const query = fileQuery(root, rel) + (force && !outside ? "&maxBytes=5242880" : "");
  const res = await herdrBridgeFetchJson(workspaceApi + "file" + query);
  if (res.path !== rel || typeof res.content !== "string") throw new Error(String(res.error || "文件不可用"));
  return { path, size: Number(res.size), content: res.content, truncated: !!res.truncated, tooLarge: !!res.tooLarge, binary: !!res.binary };
}

export function openHtml(path: string) {
  if (activeHerdrMachineId() || absoluteFile(path) || !isHtml(path) || !activeHerdrFilesCwd()) {
    return notify("info", "仅支持预览当前本机工作区内的 HTML");
  }
  dispatchHerdrDockIntent({ kind: "openBrowser", url: path, label: basename(path), newTab: true, preview: true });
}

export async function previewUrl(cwd: string, path: string) {
  const res = await herdrBridgeFetchJson(workspaceApi + "preview-html", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd, path }),
  });
  if (typeof res.url !== "string") throw new Error(String(res.error || "无法预览此 HTML 文件"));
  return res.url;
}
