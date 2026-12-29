import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, accessSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { readJson, writePrivateJson } from "../runtime/private-json.ts";
import type { Report } from "../protocol.ts";
import { isPlainProgress } from "../work/ledger.ts";

export function executable(command: string): boolean {
  const paths = command.includes("/") ? [resolve(command)] : (process.env.PATH ?? "").split(delimiter).map((directory) => join(directory, command));
  return paths.some((path) => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } });
}

const processVariables = [
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TERM",
  "TMPDIR", "TMP", "TEMP", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  "SystemRoot", "ComSpec", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
];

export function baseEnvironment(source: NodeJS.ProcessEnv = process.env) {
  const env: Record<string, string> = {};
  for (const key of processVariables) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function readShellPath(shell: string, flag: "-ilc" | "-lc"): string[] {
  const marker = "__DEEPBOT_PATH__";
  try {
    const out = execFileSync(shell, [flag, `printf '\\n${marker}%s\\n' "$PATH"`],
      { encoding: "utf8", timeout: 8_000, stdio: ["ignore", "pipe", "ignore"], env: baseEnvironment() });
    const line = out.split("\n").findLast(entry => entry.startsWith(marker));
    return line ? line.slice(marker.length).split(delimiter).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/**
 * PATH as the person's interactive shell sets it (~/.bashrc, ~/.zshrc, ~/.zprofile). DeepBot started from a GUI menu
 * or Dock has only the desktop PATH. Read once (it takes about a second), and again at most once a minute on refresh.
 */
function readShellPathAsync(shell: string, flag: "-ilc" | "-lc"): Promise<string[]> {
  const marker = "__DEEPBOT_PATH__";
  return new Promise((resolveDirs) => {
    execFile(
      shell,
      [flag, `printf '\\n${marker}%s\\n' "$PATH"`],
      { encoding: "utf8", timeout: 8_000, env: baseEnvironment() },
      (err, out) => {
        if (err || !out) { resolveDirs([]); return; }
        const line = out.split("\n").findLast(entry => entry.startsWith(marker));
        resolveDirs(line ? line.slice(marker.length).split(delimiter).filter(Boolean) : []);
      },
    );
  });
}

let shellPath: { shell: string; dirs: string[]; at: number } | undefined;
let shellPathWarming: Promise<string[]> | undefined;

/** Pre-populate interactive shell PATH off the main thread so cold-start status checks never block on execFileSync. */
export function warmInteractiveShellPath(): Promise<string[]> {
  const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  if (shellPath && shellPath.shell === shell) return Promise.resolve(shellPath.dirs);
  if (process.platform === "win32") {
    shellPath = { shell, dirs: [], at: Date.now() };
    return Promise.resolve([]);
  }
  shellPathWarming ??= (async () => {
    let dirs = await readShellPathAsync(shell, "-ilc");
    if (dirs.length === 0) dirs = await readShellPathAsync(shell, "-lc");
    shellPath = { shell, dirs, at: Date.now() };
    shellPathWarming = undefined;
    return dirs;
  })();
  return shellPathWarming;
}

export function interactiveShellPath(refresh = false): string[] {
  const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  if (shellPath && shellPath.shell === shell && !(refresh && Date.now() - shellPath.at > 60_000)) return shellPath.dirs;
  let dirs: string[] = [];
  if (process.platform !== "win32") {
    dirs = readShellPath(shell, "-ilc");
    // Some interactive rc files fail without a TTY; a login shell still loads ~/.zprofile / path_helper / brew shellenv.
    if (dirs.length === 0) dirs = readShellPath(shell, "-lc");
  }
  shellPath = { shell, dirs, at: Date.now() };
  return dirs;
}

export function startConnectorProcess(command: string, args: string[], options: {
  cwd?: string | undefined;
  env?: Record<string, string> | undefined;
  detached?: boolean;
}) {
  const env = baseEnvironment();
  return spawn(command, args, {
    cwd: options.cwd, detached: options.detached ?? false, env: { ...env, ...options.env },
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Superseded status lines kept in a connector's own record file, which is rewritten whole on every report. */
const MAX_TRANSIENT_REPORTS = 100;
/**
 * Keys of one-off facts ("started", "working:1") must stay: they stop the same fact from being reported again.
 * Screen snapshots are keyed by time and unkeyed lines by a random id, so an old one can never recur.
 */
const TRANSIENT_KEY = /^(?:screen:\d+:\d+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
function pruneTransientReports(record: { assignmentId: string; reports: Report[] }) {
  const transient = record.reports.filter(r => isPlainProgress(r) && TRANSIENT_KEY.test(r.id.slice(record.assignmentId.length + 1)));
  if (transient.length <= MAX_TRANSIENT_REPORTS) return;
  const drop = new Set(transient.slice(0, -MAX_TRANSIENT_REPORTS));
  record.reports = record.reports.filter(r => !drop.has(r));
}

const durableRecordVersion = new Map<string, number>();

export class DurableRecords<T extends { assignmentId: string; reports: Report[] }> {
  readonly directory: string;
  private cache = new Map<string, { value: T; version: number }>();
  private paths = new Map<string, string>();
  constructor(dataDir: string, name: string) {
    // Records written before connectors replaced executors keep their files.
    const legacy = join(dataDir, "executors"), root = join(dataDir, "connectors");
    if (existsSync(legacy) && !existsSync(root)) renameSync(legacy, root);
    this.directory = join(root, name.replace(/[^a-zA-Z0-9_-]/g, "_"));
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
  }
  path(id: string): string {
    let cached = this.paths.get(id);
    if (!cached) {
      cached = join(this.directory, `${createHash("sha256").update(id).digest("hex")}.json`);
      this.paths.set(id, cached);
    }
    return cached;
  }
  get(id: string): T | undefined {
    const filePath = this.path(id);
    const currentVersion = durableRecordVersion.get(filePath) ?? 0;
    const hit = this.cache.get(id);
    if (hit && hit.version === currentVersion) return hit.value;
    try {
      const loaded = readJson(filePath) as T;
      this.cache.set(id, { value: loaded, version: currentVersion });
      return loaded;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  put(record: T): void {
    const filePath = this.path(record.assignmentId);
    writePrivateJson(filePath, record);
    const nextVersion = (durableRecordVersion.get(filePath) ?? 0) + 1;
    durableRecordVersion.set(filePath, nextVersion);
    this.cache.set(record.assignmentId, { value: record, version: nextVersion });
  }
  report(record: T, input: Omit<Report, "id" | "assignmentId" | "createdAt">, key?: string): Report {
    const id = `${record.assignmentId}:${key ?? randomUUID()}`;
    const previous = record.reports.find((report) => report.id === id);
    if (previous) return previous;
    const report: Report = { ...input, id, assignmentId: record.assignmentId, createdAt: Date.now() };
    const kept = record.reports;
    record.reports = [...kept, report];
    pruneTransientReports(record);
    try {
      this.put(record);
    } catch (error) {
      record.reports = kept;
      throw error;
    }
    return report;
  }
  after(record: T, cursor?: string): Report[] {
    if (!cursor) return record.reports;
    const index = record.reports.findIndex((report) => report.id === cursor);
    // Unknown cursors intentionally replay; the ledger also deduplicates report ids.
    return record.reports.slice(index + 1);
  }
}

/** Serializes a single assignment without blocking unrelated assignments. */
export class KeyedSerial {
  private queues = new Map<string, Promise<unknown>>();
  async run<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(action);
    this.queues.set(key, next);
    try { return await next; } finally { if (this.queues.get(key) === next) this.queues.delete(key); }
  }
}
