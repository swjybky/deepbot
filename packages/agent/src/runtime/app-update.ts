/** Manual updates from GitHub Releases. Only the process that owns the desktop's stdio runs these commands. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, open, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { UpdateState } from "../protocol.ts";
import { errorMessage, isRecord } from "../wire-values.ts";

const RELEASE_API = "https://api.github.com/repos/swjybky/deepbot/releases/latest";
const DOWNLOADS = "https://github.com/swjybky/deepbot/releases/download/";
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const MAX_BYTES = 500 * 1024 * 1024;
const CHECK_TIMEOUT_MS = 20_000;
const STALL_TIMEOUT_MS = 30_000;
const PROGRESS_MS = 250;
const WORK_PREFIX = "update-";

type Build = { version: string; target: string };
type Package = { version: string; name: string; bytes: number; sha256: string; url: string; notesUrl: string };

/** Starts `$3` once the desktop `$1` and its Agent `$2` have exited, or gives up after a minute. */
const RESTART = `i=0
while kill -0 "$1" 2>/dev/null || kill -0 "$2" 2>/dev/null; do
  i=$((i + 1))
  [ "$i" -ge 300 ] && exit 1
  sleep 0.2
done
exec "$3"`;

/** Written next to the Agent by the packaging scripts. Missing when running from source. */
function installedBuild(path: string): Build | undefined {
  if (!existsSync(path)) return undefined;
  const info: unknown = JSON.parse(readFileSync(path, "utf8"));
  return isRecord(info) && typeof info.version === "string" && VERSION.test(info.version) && typeof info.target === "string"
    ? { version: info.version, target: info.target } : undefined;
}

export function newerVersion(candidate: string, current: string): boolean {
  const a = candidate.split(".").map(Number), b = current.split(".").map(Number);
  const index = a.findIndex((part, i) => part !== b[i]);
  return index >= 0 && a[index]! > b[index]!;
}

/** A test server is accepted on this computer only. */
function releaseSource(override: string | undefined): { api: string; downloads: string } {
  if (!override) return { api: RELEASE_API, downloads: DOWNLOADS };
  const url = new URL(override);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("DEEPBOT_RELEASE_API 只能指向本机");
  return { api: url.href, downloads: `${url.origin}/` };
}

function selectPackage(release: unknown, target: string, downloads: string): Package {
  const tag = isRecord(release) && typeof release.tag_name === "string" ? release.tag_name : "";
  const version = tag.replace(/^v/, "");
  if (!isRecord(release) || !VERSION.test(version) || !Array.isArray(release.assets)) throw new Error("发布信息格式不对");
  const matches = release.assets.filter((asset): asset is Record<string, unknown> =>
    isRecord(asset) && typeof asset.name === "string" && new RegExp(`^DeepBot-${version.replaceAll(".", "\\.")}-${target}[.-][\\w.-]+$`).test(asset.name));
  const asset = matches[0];
  if (matches.length !== 1 || !asset) throw new Error(`新版本 ${version} 没有适合这台电脑的安装包`);
  const digest = typeof asset.digest === "string" ? /^sha256:([0-9a-f]{64})$/.exec(asset.digest)?.[1] : undefined;
  if (asset.state !== "uploaded" || !digest || typeof asset.size !== "number" || !(asset.size > 0 && asset.size <= MAX_BYTES) ||
      typeof asset.browser_download_url !== "string" || !asset.browser_download_url.startsWith(downloads)) {
    throw new Error(`新版本 ${version} 的安装包信息不完整，请稍后再试`);
  }
  const notes = typeof release.html_url === "string" && release.html_url.startsWith("https://github.com/") ? release.html_url : "";
  return { version, name: asset.name as string, bytes: asset.size, sha256: digest, url: asset.browser_download_url, notesUrl: notes };
}

function run(command: string, args: string[], signal: AbortSignal): Promise<void> {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(DEEPBOT_|NODE_OPTIONS$|NODE_PATH$)/.test(key)) delete env[key];
  return new Promise((done, fail) => {
    const child = spawn(command, args, { env, signal, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (data: string) => { stderr = (stderr + data).slice(-2000); });
    child.on("error", fail);
    child.on("close", code => code === 0 ? done() : fail(new Error(stderr.trim().split("\n").at(-1) || `${command} 退出码 ${code}`)));
  });
}

export class AppUpdater {
  private readonly dataDir: string;
  private readonly emit: (state: UpdateState) => void;
  private readonly build: Build | undefined;
  private readonly closed = new AbortController();
  private found: Package | undefined;
  private busy = false;
  state: UpdateState;

  constructor(options: { dataDir: string; emit: (state: UpdateState) => void; buildInfo?: string }) {
    this.dataDir = options.dataDir;
    this.emit = options.emit;
    // Three levels up is deepbot-runtime for a bundled file in agent/dist/app.
    const beside = resolve(dirname(fileURLToPath(import.meta.url)), "../../../build-info.json");
    this.build = installedBuild(options.buildInfo ?? process.env.DEEPBOT_BUILD_INFO ?? beside);
    this.state = { phase: "idle", ...(this.build ? { currentVersion: this.build.version } : {}) };
  }

  /** Sends the current state again. */
  report(): void {
    this.emit(this.state);
  }

  /** Progress and failures arrive as `update.state` events. */
  async command(type: "update.check" | "update.install" | "update.restart"): Promise<void> {
    if (!this.build || this.busy) return this.report();
    this.busy = true;
    try {
      if (type === "update.check") await this.check(this.build);
      else if (type === "update.install") await this.install(this.build);
      else this.restart();
    } catch (error) {
      if (!this.closed.signal.aborted) this.set({ phase: "error", message: errorMessage(error) });
    } finally { this.busy = false; }
  }

  close(): void {
    this.closed.abort();
  }

  private set(change: Omit<UpdateState, "currentVersion">): void {
    this.state = { currentVersion: this.build!.version, ...change };
    this.emit(this.state);
  }

  private describe(found: Package) {
    const install = process.platform === "linux" && this.build!.target.startsWith("linux-");
    return { latestVersion: found.version, bytes: found.bytes, method: install ? "install" as const : "download" as const,
      ...(install ? {} : { downloadUrl: found.url }), ...(found.notesUrl ? { notesUrl: found.notesUrl } : {}) };
  }

  private async check(build: Build): Promise<void> {
    if (this.state.phase === "installed") return this.emit(this.state);
    this.found = undefined;
    this.set({ phase: "checking" });
    const { api, downloads } = releaseSource(process.env.DEEPBOT_RELEASE_API);
    let response: Response;
    try {
      response = await fetch(api, {
        headers: { accept: "application/vnd.github+json", "user-agent": "DeepBot", "x-github-api-version": "2022-11-28" },
        signal: AbortSignal.any([this.closed.signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]),
      });
    } catch (error) { throw new Error("连不上 GitHub，请检查网络或代理后重试", { cause: error }); }
    if (response.status === 404) throw new Error("还没有发布过版本");
    if (response.status === 403 || response.status === 429) throw new Error("GitHub 限制了访问次数，请过一会儿再试");
    if (!response.ok) throw new Error(`GitHub 返回 ${response.status}，请稍后再试`);
    const release: unknown = await response.json();
    const tag = isRecord(release) && typeof release.tag_name === "string" ? release.tag_name.replace(/^v/, "") : "";
    if (VERSION.test(tag) && !newerVersion(tag, build.version)) return this.set({ phase: "latest", latestVersion: tag });
    this.found = selectPackage(release, build.target, downloads);
    this.set({ phase: "available", ...this.describe(this.found) });
  }

  private async install(build: Build): Promise<void> {
    const found = this.found;
    if (!found || this.describe(found).method !== "install") throw new Error("请先检查更新");
    const cache = join(this.dataDir, "cache");
    await mkdir(cache, { recursive: true });
    // An update cut off by a crash leaves its folder behind.
    for (const name of await readdir(cache)) if (name.startsWith(WORK_PREFIX)) await rm(join(cache, name), { recursive: true, force: true });
    const work = await mkdtemp(join(cache, WORK_PREFIX));
    try {
      const archive = join(work, "package");
      await this.download(found, archive);
      this.set({ phase: "installing", latestVersion: found.version });
      const unpacked = join(work, "unpacked");
      await mkdir(unpacked);
      await run("tar", ["-xf", archive, "-C", unpacked, "--no-same-owner"], this.closed.signal);
      const folder = join(unpacked, `DeepBot-${found.version}-${build.target}`);
      const contents = installedBuild(join(folder, "app/deepbot-runtime/build-info.json"));
      if (contents?.version !== found.version || contents.target !== build.target) throw new Error("安装包内容和发布信息不一致，已停止更新");
      await run("bash", [join(folder, "install.sh")], this.closed.signal);
      this.set({ phase: "installed", latestVersion: found.version });
    } finally { await rm(work, { recursive: true, force: true }); }
  }

  private async download(found: Package, path: string): Promise<void> {
    const stalled = new AbortController();
    const timer = setTimeout(() => stalled.abort(), STALL_TIMEOUT_MS);
    const file = await open(path, "wx", 0o600);
    const hash = createHash("sha256");
    let received = 0, reported = 0;
    const report = () => {
      reported = Date.now();
      this.set({ phase: "downloading", latestVersion: found.version, received, bytes: found.bytes });
    };
    try {
      report();
      const response = await fetch(found.url, { headers: { "user-agent": "DeepBot" }, signal: AbortSignal.any([this.closed.signal, stalled.signal]) });
      if (!response.ok || !response.body) throw new Error(`下载失败，服务器返回 ${response.status}`);
      for await (const chunk of response.body) {
        timer.refresh();
        received += chunk.length;
        if (received > found.bytes) throw new Error("下载的文件比发布的大，已停止更新");
        hash.update(chunk);
        await file.write(chunk);
        if (Date.now() - reported >= PROGRESS_MS) report();
      }
      if (received !== found.bytes || hash.digest("hex") !== found.sha256) throw new Error("下载的文件校验不通过，请重新检查更新");
    } catch (error) {
      if (stalled.signal.aborted) throw new Error("下载中断，请检查网络后重试", { cause: error });
      throw error;
    } finally {
      clearTimeout(timer);
      await file.close();
    }
  }

  private restart(): void {
    const { phase, latestVersion } = this.state;
    if (phase !== "installed" || !latestVersion) throw new Error("还没有装好新版本");
    const app = join(homedir(), ".local/opt/DeepBot/current/DeepBot");
    if (!existsSync(app)) throw new Error("找不到新版本，请从应用菜单打开 DeepBot");
    spawn("sh", ["-c", RESTART, "deepbot-restart", String(process.ppid), String(process.pid), app],
      { detached: true, stdio: "ignore", cwd: homedir() }).unref();
    // The desktop closes itself when it sees this phase.
    this.set({ phase: "restarting", latestVersion });
  }
}
