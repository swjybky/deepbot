import type { WorkspaceFileContent, WorkspaceFileEntry } from "../../../state/herdr-dock";
import { sniffSupportedImageMime } from "../../chat/pasted-images";
import type { HerdrBridgeEndpoint } from "../herdr-markdown-images";
import { joinPath, validName } from "./herdr-files";

// pane.machine_id is a permanent core ID (even locally). machine.exec expects the
// connection name from hc:<machine>/<terminal> or the workspace's machine field.
export function fileMachine(paneId: string | undefined, workspaceMachine: string | undefined, workspaceId: string, paneMachine?: string) {
  const machine = (id: string) => /^([^/]+)\//.exec(id.replace(/^hc:/, ""))?.[1];
  const legacy = !paneId?.startsWith("hc:") && paneMachine !== "local" ? paneMachine : undefined;
  return machine(paneId ?? "") || (workspaceMachine === "local" ? "" : workspaceMachine) || machine(workspaceId) || legacy || "";
}

function machineRoute(machine: string, cwd: string, rel: string, read: boolean) {
  if (!machine || !cwd.startsWith("/") || (read && !rel) || (rel && !rel.split("/").every(validName))) {
    throw new Error("远端路径无效");
  }
  const path = rel ? cwd.replace(/\/+$/, "") + "/" + rel : cwd;
  return "/api/herdr/machine/" + (read ? "read" : "list") + "?machine=" + encodeURIComponent(machine)
    + (read ? "&path=" : "&dir=") + encodeURIComponent(path);
}

type List = (url: string) => Promise<Record<string, unknown>>;

// Shared only within one machine/root/refresh. A second expansion can reuse an
// in-flight request without letting the first result undo the latest expansion.
export function remoteDirectories(machine: string, cwd: string, hidden: boolean, list: List) {
  const cache = new Map<string, Promise<WorkspaceFileEntry[]>>();
  const load = async (dir: string) => {
    const res = await list(machineRoute(machine, cwd, dir, false));
    if (!Array.isArray(res.entries)) throw new Error("无法读取远端目录 " + (dir || cwd));
    const entries: WorkspaceFileEntry[] = [];
    for (const item of res.entries) {
      if (typeof item?.name !== "string" || !validName(item.name) || typeof item.dir !== "boolean") continue;
      if (!hidden && item.name.startsWith(".")) continue;
      entries.push({ name: item.name, path: joinPath(dir, item.name), type: item.dir ? "directory" : "file" });
    }
    return entries;
  };
  return async (expanded: string[], stale = () => false) => {
    const open = new Set(expanded);
    const entries: WorkspaceFileEntry[] = [];
    const queue = [""];
    let error = "";
    for (const dir of queue) {
      if (stale()) break;
      let request = cache.get(dir);
      if (!request) {
        request = load(dir).catch(err => { cache.delete(dir); throw err; });
        cache.set(dir, request);
      }
      // One inaccessible child must not hide its siblings or lock the tree
      // in an unrecoverable expansion state when the workspace is reopened.
      const children = await request.catch(err => {
        if (!dir) throw err;
        error = String(err);
        return [];
      });
      for (const entry of children) {
        entries.push(entry);
        if (entry.type === "directory" && open.has(entry.path)) queue.push(entry.path);
      }
    }
    return { entries, error };
  };
}

export async function readRemoteFile(bridge: HerdrBridgeEndpoint, machine: string, cwd: string, path: string): Promise<WorkspaceFileContent> {
  const res = await fetch(bridge.url + machineRoute(machine, cwd, path, true), {
    headers: { authorization: "Bearer " + bridge.token },
  });
  if (!res.ok) throw new Error(res.status === 413 ? "远端文件超过 8 MB，无法预览" : "读取远端文件失败 (HTTP " + res.status + ")");
  const bytes = new Uint8Array(await res.arrayBuffer());
  const mime = sniffSupportedImageMime(bytes);
  let content = "";
  let binary = !!mime || bytes.includes(0);
  if (!binary) {
    try { content = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { binary = true; }
  }
  const result: WorkspaceFileContent = {
    path, size: bytes.length, binary, tooLarge: false, truncated: false,
    content,
  };
  if (mime) {
    const chunks: string[] = [];
    for (let i = 0; i < bytes.length; i += 4096) chunks.push(String.fromCharCode(...bytes.subarray(i, i + 4096)));
    result.dataUrl = "data:" + mime + ";base64," + btoa(chunks.join(""));
  }
  return result;
}
