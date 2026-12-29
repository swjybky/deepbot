import { execFile } from "node:child_process";
import fs from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import * as git from "./alma/electron/gitService";
import { isSafePathSegment, realPathLenient } from "./alma/electron/pathContainment.ts";
import type { MiniExpressApp, Request, Response } from "./shims/express.ts";
import { invalidateTree, workspaceRoot, type WorkspaceRoots } from "./workspace-files.ts";

type Args = Record<string, unknown>;
type Operation = (cwd: string, args: Args) => Promise<unknown>;
const maxBytes = 2 * 1024 ** 2;
const enabled = (value: unknown) => value === "1" || value === "true";
const literal = (name: string) => ":(literal)" + name;

function fail(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}

function fileName(cwd: string, raw: unknown): string {
  if (typeof raw !== "string" || path.win32.isAbsolute(raw)
    || !raw.split("/").every(part => isSafePathSegment(part) && part.toLowerCase() !== ".git")) {
    fail("文件路径无效", 403);
  }
  const full = path.join(cwd, raw);
  const stat = fs.lstatSync(full, { throwIfNoEntry: false });
  if (realPathLenient(path.dirname(full)) !== path.dirname(full) || (stat && !stat.isFile())) {
    fail("只支持工作区内的普通文件", 403);
  }
  return raw;
}

function fileNames(cwd: string, paths: unknown) {
  if (!Array.isArray(paths) || paths.length === 0) fail("请选择文件");
  return paths.map(p => fileName(cwd, p));
}

function commitHash(raw: unknown) {
  if (typeof raw !== "string" || !/^[a-f0-9]{4,64}$/i.test(raw)) fail("无效的提交 ID");
  return raw;
}

function branchName(raw: unknown) {
  if (typeof raw !== "string" || !raw || raw.startsWith("-") || /[\s:\0~^?*\[\\]|\.\.|@\{/.test(raw)) fail("无效的分支名");
  return raw;
}

function integer(raw: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const n = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < min || n > max) fail("无效的序号或条数");
  return n;
}

// Only for operations the upstream service cannot express (bounded blobs, numstat,
// noninteractive rebase, literal pathspecs and tracking a remote branch).
const exec = promisify(execFile);
async function run(cwd: string, ...args: string[]) {
  const { stdout } = await exec("git", args, {
    cwd, timeout: 30_000, maxBuffer: maxBytes, encoding: "buffer",
    env: { ...process.env, GIT_EDITOR: "true", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  return stdout;
}

async function blob(cwd: string, ref: string, name: string): Promise<Buffer | null> {
  try {
    return await run(cwd, "cat-file", "blob", ref + ":" + name);
  } catch (err) {
    const error = err as NodeJS.ErrnoException & { stderr?: Buffer };
    if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return null;
    const detail = error.stderr?.toString() ?? "";
    // An unresolved index has stages 1/2/3 but no stage 0. Compare against ours.
    if (ref === ":0" && detail.includes("not at stage 0")) return blob(cwd, ":2", name);
    // Missing sides of additions/deletions, or an unborn branch / initial commit.
    if (/^fatal: path .* (does not exist|exists on disk|not at stage )/m.test(detail)
      || (detail.includes("invalid object name") && (ref === "HEAD" || ref.endsWith("^1")))) {
      return Buffer.alloc(0);
    }
    throw err;
  }
}

async function workingFile(cwd: string, name: string) {
  const file = await open(path.join(cwd, name), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0))
    .catch(err => err.code === "ENOENT" ? null : Promise.reject(err));
  if (!file) return Buffer.alloc(0);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) fail("只能读取普通文件");
    if (stat.size > maxBytes) return null;
    const data = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(data);
    return data.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

async function versions(cwd: string, args: Args) {
  const name = fileName(cwd, args.path);
  const original = args.originalPath === undefined ? name : fileName(cwd, args.originalPath);
  const staged = enabled(args.staged);
  const hash = args.hash === undefined ? "" : commitHash(args.hash);
  const from = hash ? hash + "^1" : staged || enabled(args.combined) ? "HEAD" : ":0";
  const [before, after] = await Promise.all([
    fs.existsSync(path.join(cwd, ".git")) ? blob(cwd, from, original) : Buffer.alloc(0),
    hash || staged ? blob(cwd, hash || ":0", name) : workingFile(cwd, name),
  ]);
  const empty = { oldValue: "", newValue: "" };
  if (!before || !after) return { ...empty, tooLarge: true };
  if (before.includes(0) || after.includes(0)) return { ...empty, binary: true };
  return { oldValue: before.toString(), newValue: after.toString() };
}

async function commitDetail(cwd: string, hash: string) {
  // Load just the manifest. A patch for every file would duplicate the selected
  // file's contents and block opening a commit that includes huge generated files.
  const format = "%H%x00%h%x00%s%x00%b%x00%an%x00%ae%x00%aI%x00%P";
  const meta = await run(cwd, "log", "-1", "--format=" + format, hash, "--");
  const [id, shortHash, message, body, author, authorEmail, date, parents] = meta.toString().trimEnd().split("\0");
  const parentHashes = parents ? parents.split(" ") : [];
  const changes = await run(cwd, "diff-tree", "--root", "-r", "--no-commit-id", "--numstat", "-z", "-M",
    ...parentHashes.slice(0, 1), id!, "--");
  const fields = changes.toString().split("\0");
  const files = [];
  const stats = { additions: 0, deletions: 0, filesChanged: 0 };
  for (let i = 0; i < fields.length - 1; i++) {
    const [added, deleted, ...rest] = fields[i]!.split("\t");
    // With -z a rename has an empty third field followed by two NUL-separated paths.
    const file = rest.join("\t");
    const names = file ? { path: file } : { originalPath: fields[++i], path: fields[++i] };
    const additions = Number(added) || 0;
    const deletions = Number(deleted) || 0;
    files.push({ ...names, additions, deletions });
    stats.additions += additions;
    stats.deletions += deletions;
    stats.filesChanged++;
  }
  return { commit: { hash: id, shortHash, message, body, author, authorEmail, date, parentHashes, stats, files } };
}

async function rebasing(cwd: string) {
  if (!fs.lstatSync(path.join(cwd, ".git"), { throwIfNoEntry: false })?.isFile()) return git.isRebaseInProgress(cwd);
  const dir = (await run(cwd, "rev-parse", "--absolute-git-dir")).toString().trimEnd();
  return ["rebase-merge", "rebase-apply"].some(name => fs.existsSync(path.join(dir, name)));
}

const reads: Record<string, Operation> = {
  status: async cwd => ({ ...await git.getStatus(cwd), rebasing: await rebasing(cwd) }),
  diff: async (cwd, args) => {
    const name = args.path ? fileName(cwd, args.path) : undefined;
    const staged = enabled(args.staged);
    const diff = await git.getDiff(cwd, name, staged);
    return { diff, path: name ?? "", staged };
  },
  "file-versions": versions,
  "diff-stats": cwd => git.getDiffStats(cwd),
  log: async (cwd, args) => ({
    commits: await git.getHead(cwd) ? await git.getLog(cwd, integer(args.limit ?? 10, 1, 100), integer(args.skip ?? 0)) : [],
  }),
  "commit-detail": (cwd, args) => commitDetail(cwd, commitHash(args.hash)),
  branches: async cwd => ({ branches: await git.getBranches(cwd) }),
  stashes: async cwd => ({ stashes: await git.getStashes(cwd) }),
  worktrees: async cwd => ({ worktrees: await git.getWorktrees(cwd) }),
  conflicts: async cwd => ({ conflicts: (await git.getStatus(cwd)).conflicted, rebasing: await rebasing(cwd) }),
};

async function discard(cwd: string, args: Args) {
  // Never use git clean on a folder. Only remove individual untracked entries
  // still reported by Git, and restore tracked files from the index, not HEAD.
  const paths = fileNames(cwd, args.paths);
  const unstaged = new Map((await git.getStatus(cwd)).unstaged.map(item => [item.path, item.status]));
  const tracked = [];
  const untracked = [];
  for (const name of paths) {
    const status = unstaged.get(name);
    if (!status || (args.untracked !== undefined && args.untracked !== (status === "untracked"))) {
      fail("文件状态已变化，请刷新后重试", 409);
    }
    if (status === "untracked") untracked.push(name);
    else tracked.push(literal(name));
  }
  if (tracked.length) await git.discardChanges(cwd, tracked);
  if (untracked.length) await run(cwd, "clean", "-f", "--", ...untracked.map(literal));
}

async function resolveConflict(cwd: string, args: Args) {
  const name = fileName(cwd, args.path);
  if (args.side !== "ours" && args.side !== "theirs") fail("请选择保留的一方");
  const unmerged = (await run(cwd, "ls-files", "-u", "-z", "--", literal(name))).toString();
  if (!unmerged) fail("该文件已不在冲突列表中", 409);
  const stage = args.side === "ours" ? 2 : 3;
  if (!unmerged.split("\0").some(line => line.split("\t", 1)[0]?.endsWith(" " + stage))) {
    // A missing side of a modify/delete conflict means accepting its deletion.
    await run(cwd, "rm", "-f", "--", literal(name));
    return;
  }
  await run(cwd, "checkout", "--" + args.side, "--", literal(name));
  await git.stageFiles(cwd, [literal(name)]);
}

async function checkedStash(cwd: string, args: Args) {
  const index = integer(args.index);
  if (args.message !== undefined && (await git.getStashes(cwd)).find(item => item.index === index)?.message !== args.message) {
    fail("Stash 列表已变化，请刷新后重试", 409);
  }
  return index;
}

const writes: Record<string, Operation> = {
  init: async cwd => {
    fileName(cwd, ".gitignore");
    await git.initRepo(cwd);
  },
  stage: (cwd, args) => git.stageFiles(cwd, fileNames(cwd, args.paths).map(literal)),
  unstage: (cwd, args) => git.unstageFiles(cwd, fileNames(cwd, args.paths).map(literal)),
  "stage-all": cwd => git.stageAll(cwd),
  "unstage-all": cwd => git.unstageAll(cwd),
  discard,
  "discard-all": cwd => git.discardAll(cwd),
  commit: async (cwd, args) => {
    if (typeof args.message !== "string" || !args.message.trim()) fail("请输入提交说明");
    return { ok: true, commit: await git.commit(cwd, args.message.trim()) };
  },
  checkout: async (cwd, args) => {
    const name = branchName(args.name);
    const branch = (await git.getBranches(cwd)).find(b => b.name === name);
    if (!branch) fail("找不到分支", 404);
    await run(cwd, "switch", ...(branch.remote ? ["--track"] : []), name);
  },
  "branch-create": (cwd, args) => git.createBranch(cwd, branchName(args.name)),
  "branch-delete": (cwd, args) => git.deleteBranch(cwd, branchName(args.name)),
  fetch: cwd => git.fetch(cwd),
  pull: cwd => git.pull(cwd),
  push: async cwd => {
    const { upstream, branch } = await git.getStatus(cwd);
    if (upstream) return git.push(cwd);
    const remote = await git.getDefaultRemote(cwd);
    if (!remote || !branch || branch === "HEAD (detached)") fail("请先配置远程仓库并切换到本地分支");
    await git.push(cwd, branchName(remote), branchName(branch), true);
  },
  "stash-push": async (cwd, args) => {
    const message = typeof args.message === "string" ? args.message.trim() : "";
    await run(cwd, "stash", "push", "-u", ...(message ? ["-m", message] : []));
  },
  "stash-pop": async (cwd, args) => git.stashPop(cwd, await checkedStash(cwd, args)),
  "stash-drop": async (cwd, args) => git.stashDrop(cwd, await checkedStash(cwd, args)),
  rebase: async (cwd, args) => {
    const result = await git.rebase(cwd, branchName(args.onto));
    if (!result.success && !await rebasing(cwd)) fail(result.error || "Rebase 失败");
    return { ok: true, hasConflicts: !result.success };
  },
  "conflict-resolve": resolveConflict,
  "rebase-continue": async cwd => {
    await run(cwd, "rebase", "--continue");
  },
  "rebase-abort": cwd => git.abortRebase(cwd),
};

export function registerWorkspaceGitRoutes(app: MiniExpressApp, roots: WorkspaceRoots) {
  const base = "/api/herdr/workspace/git/";
  function route(action: string, handle: Operation) {
    return async (req: Request, res: Response) => {
      const write = req.method === "POST";
      const args = (write ? req.body : req.query) as Args;
      try {
        // Existing authenticated status and diff readers may have no live pane.
        const cwd = workspaceRoot(args?.cwd, action === "status" || action === "diff" ? null : roots);
        const meta = fs.lstatSync(path.join(cwd, ".git"), { throwIfNoEntry: false });
        if (meta?.isSymbolicLink()) fail("不支持符号链接形式的 Git 目录", 403);
        if (write && action !== "init" && (!meta || (await run(cwd, "rev-parse", "--show-prefix")).toString().trimEnd())) {
          fail("请从仓库根目录执行 Git 操作", 403);
        }
        try {
          res.json(await handle(cwd, args) ?? { ok: true });
        } finally {
          if (write) invalidateTree(cwd);
        }
      } catch (err) {
        const error = err as Error & { status?: number };
        res.status(error.status ?? 400).json({ error: error.message.replace(/(https?:\/\/)[^\s/]*@/gi, "$1") });
      }
    };
  }
  for (const [name, handle] of Object.entries(reads)) app.get(base + name, route(name, handle));
  for (const [name, handle] of Object.entries(writes)) app.post(base + name, route(name, handle));
}
