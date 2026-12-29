import fs from "node:fs";
import * as files from "node:fs/promises";
import path from "node:path";
import { invalidateTree, visibleEntry, workspaceRoot, type WorkspaceRoots } from "./workspace-files.ts";

interface WatchSocket {
  readonly readyState: number;
  send(message: string): void;
  once(event: "close" | "error", listener: () => void): void;
  close(): void;
}

// Linux recursive fs.watch also descends into dependency trees. Watch only visible
// directories, and keep one bounded set of descriptors per open Files panel.
const MAX_WATCHERS = 512;
const MAX_BATCH = 500;

export async function handleWorkspaceWatch(ws: WatchSocket, url: URL, roots: WorkspaceRoots) {
  const hidden = ["1", "true"].includes(url.searchParams.get("hidden") ?? "");
  const watchers = new Map<string, { watcher: fs.FSWatcher; inode: number }>();
  const pending = new Map<string, boolean>();
  let flood = false;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let root: string;

  function stop() {
    stopped = true;
    clearTimeout(timer);
    for (const { watcher } of watchers.values()) watcher.close();
    if (root) invalidateTree(root);
    watchers.clear();
  }
  function send(event: Record<string, string>) {
    if (!stopped && ws.readyState === 1) ws.send(JSON.stringify(event));
  }
  function failed(error: unknown) {
    if (stopped) return;
    send({ type: "error", error: error instanceof Error ? error.message : String(error) });
    stop();
    ws.close();
  }
  ws.once("close", stop);
  ws.once("error", stop);

  function enqueue(rel: string, rename: boolean) {
    if (stopped || flood) return;
    pending.set(rel, rename || pending.get(rel) === true);
    flood = !rel || pending.size > MAX_BATCH;
    if (!timer) timer = setTimeout(() => void flush().catch(failed), 100);
  }

  let syncing: Promise<void> | undefined;
  let rescan = false;
  let warned = false;

  async function syncDirectories() {
    // A directory created during the initial walk may be behind our current cursor.
    if (syncing) {
      rescan = true;
      return syncing;
    }
    syncing = (async () => {
      do {
        rescan = false;
        const queue = [""];
        const live = new Set<string>();
        for (const rel of queue) {
          if (stopped) return;
          const full = path.join(root, rel);
          try {
            const stat = await files.lstat(full);
            if (stopped) return;
            if (!stat.isDirectory() || await files.realpath(full) !== full || stopped) continue;
            live.add(rel);
            // A folder replaced at the same path has a new inode. The old watcher still
            // points at the removed directory on Linux.
            const previous = watchers.get(rel);
            if (previous?.inode !== stat.ino) {
              previous?.watcher.close();
              const watcher = fs.watch(full, (event, name) => {
                if (!name) return enqueue("", true);
                if (!visibleEntry(name, hidden)) return;
                enqueue(rel ? rel + "/" + name : name, event === "rename");
              });
              watchers.set(rel, { watcher, inode: stat.ino });
              watcher.on("error", failed);
            }
            for await (const item of await files.opendir(full, { bufferSize: 256 })) {
              if (stopped) return;
              if (!item.isDirectory() || !visibleEntry(item.name, hidden)) continue;
              if (queue.length >= MAX_WATCHERS) {
                if (!warned) send({ type: "error", error: "目录过多，仅监控部分目录，请手动刷新" });
                warned = true;
                break;
              }
              queue.push(rel ? rel + "/" + item.name : item.name);
            }
          } catch (err) {
            if (rel && ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) continue;
            throw err;
          }
        }
        for (const [rel, { watcher }] of watchers) {
          if (!live.has(rel)) {
            watcher.close();
            watchers.delete(rel);
          }
        }
      } while (rescan && !stopped);
    })();
    await syncing;
    syncing = undefined;
  }

  async function flush() {
    timer = undefined;
    const batch = [...pending];
    const dirty = flood;
    pending.clear();
    flood = false;
    if (!dirty && batch.every(([, rename]) => !rename)) {
      for (const [rel] of batch) send({ type: "file_change", path: rel });
      return;
    }
    // Editors often replace a file via unlink + rename. Recheck before notifying
    // the client of a removal so that the preview survives atomic saves.
    const missing = !dirty && batch.some(([rel, rename]) => rename && !fs.existsSync(path.join(root, rel)));
    if (missing) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      if (stopped) return;
      if (batch.every(([rel]) => fs.statSync(path.join(root, rel), { throwIfNoEntry: false })?.isFile())) {
        for (const [rel] of batch) send({ type: "file_change", path: rel });
        return;
      }
    }
    invalidateTree(root);
    send({ type: "tree_dirty" });
    if (dirty || batch.some(([rel, rename]) => rename && (watchers.has(rel)
      || fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false })?.isDirectory()))) {
      await syncDirectories();
    }
  }

  try {
    root = workspaceRoot(url.searchParams.get("cwd"), roots);
    await syncDirectories();
    send({ type: "ready" });
  } catch (err) {
    failed(err);
  }
}
