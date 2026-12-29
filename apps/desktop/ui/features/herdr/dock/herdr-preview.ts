import { herdrBridgeFetchJson } from "../../../state/herdr";
import {
  activeHerdrFilesCwd, activeHerdrDockScope, activeHerdrMachineId, dispatchHerdrDockIntent, type WorkspaceFileContent,
} from "../../../state/herdr-dock";
import { notify } from "../../../state/feedback";
import { absolutePath, basename } from "./herdr-files";
import { absoluteFile, fileUrl } from "./herdr-links";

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

export async function openHtml(path: string, preview?: WorkspaceFileContent) {
  const scope = activeHerdrDockScope();
  try {
    const file = preview ?? await readFilePreview(path);
    if (scope !== activeHerdrDockScope()) return;
    if (file.binary || file.truncated || file.tooLarge) throw new Error("无法打开二进制或不完整的 HTML");
    const full = absoluteFile(path) ? path : absolutePath(activeHerdrFilesCwd(), path).replaceAll("\\", "/");
    dispatchHerdrDockIntent({ kind: "openBrowser", url: fileUrl(full), label: basename(path), newTab: true, html: file.content });
  } catch (error) {
    notify("error", String(error));
  }
}
