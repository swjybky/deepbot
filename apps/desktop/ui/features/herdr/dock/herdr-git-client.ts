import { notify } from "../../../state/feedback";
import { herdrBridgeFetchJson } from "../../../state/herdr";

export interface GitVersions {
  oldValue: string;
  newValue: string;
  binary?: boolean;
  tooLarge?: boolean;
}

export interface GitDiffTarget {
  path: string;
  originalPath?: string;
  staged?: boolean;
  hash?: string;
  combined?: boolean;
}

const base = "/api/herdr/workspace/git/";

export async function gitRead<T>(cwd: string, route: string, params: Record<string, string | number> = {}): Promise<T> {
  const query = Object.entries({ ...params, cwd }).map(([key, value]) => key + "=" + encodeURIComponent(value)).join("&");
  const result = await herdrBridgeFetchJson(base + route + "?" + query);
  if (result.error) throw new Error(String(result.error));
  return result as T;
}

export async function gitWrite(cwd: string, action: string, extra: Record<string, unknown> = {}): Promise<boolean> {
  try {
    const result = await herdrBridgeFetchJson(base + action, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...extra, cwd }),
    });
    if (result.error) throw new Error(String(result.error));
    return result.ok === true;
  } catch (err) {
    notify("error", "Git 操作失败 · " + (err instanceof Error ? err.message : String(err)));
    return false;
  }
}

export function readVersions(cwd: string, target: GitDiffTarget) {
  const { path, staged, originalPath, hash, combined } = target;
  return gitRead<GitVersions>(cwd, "file-versions", {
    path, staged: Number(!!staged), combined: Number(!!combined),
    ...(originalPath ? { originalPath } : {}), ...(hash ? { hash } : {}),
  });
}
