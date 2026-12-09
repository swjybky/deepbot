import { spawn } from "node:child_process";
import { HERDR_MACHINE_STATES, WORK_INPUT_DELIVERIES, type ConnectorStatus, type HerdrMachineState } from "../protocol.ts";
import type { Connector, ConnectorTool } from "./port.ts";
import { HerdrDispatch } from "./herdr-dispatch.ts";
import { prepareAgyInput, sameHerdrAddress } from "./herdr-input.ts";
import {
  HERDR_MACHINE_NAME,
  herdrAgentStatuses,
  herdrProcessPath,
  readHerdrConfig,
  readHerdrMachineConfig,
  remoteHerdrId,
  resolveHerdrBinary,
  resolveLaunch,
  type HerdrConfig,
  type HerdrPathContext,
} from "./herdr-agents.ts";
import { baseEnvironment, KeyedSerial, startConnectorProcess } from "./support.ts";
import { errorMessage, isRecord } from "../wire-values.ts";

type HerdrOutput = { code: number; stdout: string; stderr: string };
export type HerdrRun = (bin: string, args: string[], timeoutMs: number) => Promise<HerdrOutput>;

export type HerdrMachineView = {
  id: string;
  name: string;
  host?: string;
  state: HerdrMachineState;
  why?: string;
  keepsRunningAfterLogout?: boolean;
};

const MACHINE_LIST_TTL_MS = 4_000;
const MACHINE_STATES = new Set<string>(HERDR_MACHINE_STATES);

/** Beyond the base process variables, only what hc and herdr-app need to reach the person's core, SSH agent and window. */
const HERDR_VARIABLES = ["SHELL", "XDG_RUNTIME_DIR", "HC_SESSION", "HC_SOCKET", "HERDR_APP_HOME", "SSH_AUTH_SOCK", "DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS"];
const MAX_OUTPUT = 8_000_000;

function herdrEnvironment(bin: string, extra?: Record<string, string>, context?: HerdrPathContext): Record<string, string> {
  const source = context?.env ?? process.env;
  const env: Record<string, string> = baseEnvironment(source);
  for (const key of HERDR_VARIABLES) if (source[key] !== undefined) env[key] = source[key]!;
  const path = herdrProcessPath(bin, context);
  if (path) env.PATH = path;
  return { ...env, ...extra };
}

const createHerdrRun = (context?: HerdrPathContext): HerdrRun => (bin, args, timeoutMs) => new Promise(resolve => {
  const env = herdrEnvironment(bin, { NO_COLOR: "1" }, context);
  const child = startConnectorProcess(bin, args, { env });
  child.stdin.end();
  let stdout = "", stderr = "", settled = false;
  const finish = (code: number, extra = "") => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve({ code, stdout, stderr: stderr || extra });
  };
  const timer = setTimeout(() => { child.kill(); finish(124, `${bin} 超过 ${Math.round(timeoutMs / 1000)} 秒未返回`); }, timeoutMs);
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { if (stdout.length < MAX_OUTPUT) stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { if (stderr.length < MAX_OUTPUT) stderr += chunk; });
  child.on("error", error => finish(1, error.message));
  child.on("close", code => finish(code ?? 1));
});

const createHerdrLaunchApp = (context?: HerdrPathContext) => (bin: string): Promise<{ ok: boolean; error?: string }> => new Promise(resolve => {
  const env = herdrEnvironment(bin, undefined, context);
  let settled = false;
  const finish = (result: { ok: boolean; error?: string }) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve(result);
  };
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(bin, [], { env, detached: true, stdio: "ignore", windowsHide: true });
  } catch (error) {
    finish({ ok: false, error: errorMessage(error) });
    return;
  }
  child.once("error", error => finish({ ok: false, error: error.message }));
  child.once("exit", (code, signal) => {
    if (code === 0) finish({ ok: true });
    else finish({ ok: false, error: signal ? `进程被信号 ${signal} 终止` : `退出码 ${code ?? 1}` });
  });
  child.unref();
  const timer = setTimeout(() => finish({ ok: true }), 50);
});

/** Terminal addresses (`t7`, `vps/t3`) and names; never something hc could read as an option. */
export const ADDRESS = /^[A-Za-z0-9][A-Za-z0-9_./-]{0,96}$/;
/** Herdr space, tab and pane IDs (including remote space IDs like `100.76.248.119/sp...`). */
const HERDR_ID = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/)?[A-Za-z0-9][A-Za-z0-9_-]{0,96}$/;
const MAX_TEXT = 20_000;
const MAX_READ = 24_000;
export const DEEPBOT_LABEL = "deepbot.started";

const object = (properties: Record<string, object>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const text = (description: string) => ({ type: "string", description });

export type HerdrWindowSpace = {
  id: string;
  name?: string;
  folder?: string;
  /** Non-empty machine name for remote spaces; undefined for local spaces. */
  machine?: string;
  active: boolean;
};

/** Parse `herdr-app ls` space metadata; returns undefined when payload is missing or invalid. */
export function parseWindowSpaces(raw: unknown): HerdrWindowSpace[] | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.spaces)) return undefined;
  const out: HerdrWindowSpace[] = [];
  for (const item of raw.spaces) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()) continue;
    const id = item.id.trim();
    const rawMachine = typeof item.machine === "string" ? item.machine.trim() : "";
    const slash = id.indexOf("/");
    const inferredMachine = !rawMachine && slash > 0 ? id.slice(0, slash) : "";
    const machine = rawMachine || inferredMachine || undefined;
    const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : undefined;
    const folder = typeof item.folder === "string" && item.folder.trim() ? item.folder.trim() : undefined;
    out.push({
      id,
      ...(name ? { name } : {}),
      ...(folder ? { folder } : {}),
      ...(machine ? { machine } : {}),
      active: item.active === true,
    });
  }
  return out;
}

function normalizeFolderForMatch(folder: string): string {
  const trimmed = folder.trim();
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

function folderMatchScore(spaceFolder: string | undefined, targetCwd: string | undefined): number {
  if (!spaceFolder || !targetCwd?.trim()) return 0;
  const root = normalizeFolderForMatch(spaceFolder);
  const target = normalizeFolderForMatch(targetCwd);
  if (root === target) return root.length + 1;
  const prefix = root === "/" ? "/" : `${root}/`;
  return target.startsWith(prefix) ? root.length : 0;
}

function bestFolderMatch(spaces: readonly HerdrWindowSpace[], cwd?: string): HerdrWindowSpace | undefined {
  if (!cwd?.trim()) return undefined;
  let best: HerdrWindowSpace | undefined;
  let bestScore = 0;
  for (const space of spaces) {
    const score = folderMatchScore(space.folder, cwd);
    if (score > bestScore) {
      bestScore = score;
      best = space;
    }
  }
  return best;
}

/**
 * Pick an existing Herdr window space strictly belonging to the target machine (`undefined` = local machine).
 * Returns undefined when no space exists on that machine so callers create an explicit space with `space.new`.
 */
export function selectWindowSpace(
  spaces: readonly HerdrWindowSpace[],
  targetMachine: string | undefined,
  cwd?: string,
): string | undefined {
  if (targetMachine) {
    const remote = spaces.filter(space => space.machine === targetMachine);
    if (!remote.length) return undefined;
    return (
      remote.find(space => space.name === `DeepBot · ${targetMachine}`)
      ?? bestFolderMatch(remote, cwd)
      ?? remote.find(space => space.active)
      ?? remote[0]
    )?.id;
  }
  const local = spaces.filter(space => !space.machine && !space.id.includes("/"));
  if (!local.length) return undefined;
  return (
    local.find(space => space.active)
    ?? bestFolderMatch(local, cwd)
    ?? local.find(space => space.name === "DeepBot")
    ?? local[0]
  )?.id;
}

/** `observeMs`: how often a dispatched agent's terminal is checked; `bootMs`: how long a new agent may take to start (tests shorten both). */
export type HerdrOptions = {
  dataDir: string;
  config?: HerdrConfig;
  run?: HerdrRun;
  observeMs?: number;
  bootMs?: number;
  machineCacheMs?: number;
  launchApp?: (bin: string) => Promise<{ ok: boolean; error?: string }>;
  openTimeoutMs?: number;
  pathContext?: HerdrPathContext;
};

/**
 * Built-in Herdr tools: list and open spaces in the person's Herdr window, start configured agents there with a chosen
 * model, then talk to them through herdr-core. Everything a Bot starts is visible in the window.
 */
export class HerdrConnector implements Connector {
  readonly id = "herdr";
  /** Work dispatched to a Herdr agent: launched in the window when it is open, else in the background. */
  readonly dispatch: HerdrDispatch;
  private readonly options: HerdrOptions;
  readonly terminalInput = new KeyedSerial();
  private readonly closing = new KeyedSerial();
  private readonly opening = new KeyedSerial();
  private readonly remotePool = new Map<string, RemoteHerdrConnector>();
  private machineCache: { at: number; views: HerdrMachineView[] } | undefined;
  readonly machineCacheMs: number;
  onMachinesObserved?: (views: HerdrMachineView[]) => void | Promise<void>;
  readonly pathContext: HerdrPathContext | undefined;
  readonly run: HerdrRun;
  constructor(options: HerdrOptions) {
    this.options = options;
    this.pathContext = options.pathContext;
    this.machineCacheMs = options.machineCacheMs ?? (options.observeMs === 0 ? 0 : MACHINE_LIST_TTL_MS);
    this.run = options.run ?? createHerdrRun(options.pathContext);
    this.dispatch = new HerdrDispatch(this, options.dataDir, options.observeMs, options.bootMs);
  }
  config(): HerdrConfig { return this.options.config ?? readHerdrConfig(this.options.dataDir, this.pathContext); }
  resolveHc(config: HerdrConfig): string | undefined { return resolveHerdrBinary(config.hc, "hc", this.pathContext); }
  resolveApp(config: HerdrConfig): string | undefined { return resolveHerdrBinary(config.app, "app", this.pathContext); }
  runHc(config: HerdrConfig, args: string[], timeoutMs: number): Promise<HerdrOutput> {
    return this.run(this.resolveHc(config) ?? config.hc, args, timeoutMs);
  }
  machineDisplayName(machine: string): string {
    try {
      const alias = this.config().machines?.[machine]?.alias?.trim();
      if (alias) return alias;
    } catch { /* ignore invalid config here */ }
    return `Herdr · ${machine}`;
  }

  /**
   * Read connected remote machines from a running local herdr-core.
   * Checks `hc server status --json` first so we never cold-start an unstarted herdr-core.
   */
  async listMachines(forceRefresh = false): Promise<HerdrMachineView[]> {
    const now = Date.now();
    if (!forceRefresh && this.machineCache && now - this.machineCache.at < this.machineCacheMs) {
      return this.machineCache.views;
    }
    let config: HerdrConfig;
    try { config = this.config(); }
    catch { return []; }
    const hcBin = this.resolveHc(config);
    if (!hcBin) return [];
    const server = await this.run(hcBin, ["server", "status", "--json"], 5_000);
    if (server.code !== 0) {
      this.machineCache = { at: now, views: [] };
      return [];
    }
    const listed = await this.run(hcBin, ["machine", "ls", "--json"], 10_000);
    if (listed.code !== 0) {
      this.machineCache = { at: now, views: [] };
      return [];
    }
    const views = parseMachineViews(parseJson(listed.stdout));
    this.machineCache = { at: now, views };
    return views;
  }

  getCachedMachine(machine: string): HerdrMachineView | undefined {
    return this.machineCache?.views.find(view => view.name === machine);
  }

  ensureRemoteConnector(machine: string): RemoteHerdrConnector {
    let existing = this.remotePool.get(machine);
    if (!existing) {
      existing = new RemoteHerdrConnector(this, machine, this.options.dataDir, this.options.observeMs, this.options.bootMs);
      this.remotePool.set(machine, existing);
    }
    return existing;
  }

  /** Project every remote machine reported by herdr-core as an independent executor (`herdr:<machine>`). */
  async remoteConnectors(forceRefresh = false): Promise<RemoteHerdrConnector[]> {
    const views = await this.listMachines(forceRefresh);
    const result: RemoteHerdrConnector[] = [];
    for (const view of views) {
      const existing = this.ensureRemoteConnector(view.name);
      existing.updateView(view);
      result.push(existing);
    }
    return result;
  }

  /** Read once at startup, so it spawns nothing: starting hc could start a core. Tool calls report live state. */
  async status(): Promise<ConnectorStatus> {
    const base = { id: this.id, name: "Herdr", transport: "mcp" as const, builtin: true, description: "在 Herdr 桌面端管理空间并启动智能体" };
    let config: HerdrConfig;
    try { config = this.config(); }
    catch (error) { return { ...base, available: false, reason: errorMessage(error) }; }
    const hcBin = this.resolveHc(config);
    const desktopAvailable = !!this.resolveApp(config);
    const herdr = {
      controlExisting: config.controlExisting,
      desktopAvailable,
      agents: herdrAgentStatuses(config, this.pathContext),
    };
    const dispatch = this.dispatch.capabilities();
    if (!hcBin) return { ...base, available: false, reason: `未找到 ${config.hc}，请先安装 Herdr`, dispatch, herdr };
    if (!desktopAvailable) return { ...base, available: true, tools: TOOLS.length, reason: `未找到 ${config.app}，只能在后台运行智能体`, dispatch, herdr };
    return { ...base, available: true, tools: TOOLS.length, dispatch, herdr };
  }

  /** Launch or raise the Herdr desktop app and focus the given live terminal. */
  async openTerminal(terminal: string): Promise<void> {
    if (!ADDRESS.test(terminal)) throw new Error("Herdr 终端地址无效");
    await this.opening.run(terminal, () => this.openTerminalNow(terminal));
  }

  private async openTerminalNow(terminal: string): Promise<void> {
    const config = this.config();
    const appBin = this.resolveApp(config);
    const hcBin = this.resolveHc(config);
    if (!appBin) throw new Error(`未找到 Herdr 桌面端（${config.app}），请先安装 Herdr`);
    if (!hcBin) throw new Error(`未找到 ${config.hc}，请先安装 Herdr`);
    const lookup = await this.run(hcBin, ["get", "--json", "--", terminal], 10_000);
    if (lookup.code === 3 || hcFailure(lookup)?.kind === "not_found") {
      throw new Error(`Herdr 里的终端 ${terminal} 已不存在或已关闭`);
    }
    if (lookup.code !== 0) {
      throw new Error(`无法连接 Herdr 后台服务：${hcError(lookup)}`);
    }
    const info = parseJson(lookup.stdout);
    if (isRecord(info) && info.state !== "live") {
      throw new Error(`Herdr 里的终端 ${terminal} 已结束，无法跳转到对应标签页`);
    }

    const status = await this.run(appBin, ["status"], 5_000);
    const alreadyOpen = status.code === 0;
    if (!alreadyOpen) {
      const launchApp = this.options.launchApp ?? createHerdrLaunchApp(this.pathContext);
      const launched = await launchApp(appBin);
      if (!launched.ok) throw new Error(`无法唤起 Herdr 桌面端：${launched.error || "启动失败"}`);
      const timeoutMs = this.options.openTimeoutMs ?? 8_000;
      const deadline = Date.now() + timeoutMs;
      let ready = false;
      for (;;) {
        const probe = await this.run(appBin, ["status"], 3_000);
        if (probe.code === 0) { ready = true; break; }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise<void>(resolve => setTimeout(resolve, Math.min(150, remaining)));
      }
      if (!ready) throw new Error("唤起 Herdr 桌面端超时，请检查桌面环境或手动打开 Herdr");
    }

    let focused = await this.tryApp(appBin, "pane.focus", { terminal });
    if (!focused.ok) focused = await this.tryApp(appBin, "terminal.keep", { terminal, place: "tab" });
    if (!focused.ok) focused = await this.tryApp(appBin, "terminal.peek", { terminal });
    if (!focused.ok) throw new Error(`已打开 Herdr，但无法定位终端 ${terminal}：${focused.error}`);

    if (alreadyOpen) {
      const raised = await this.run(appBin, [], 5_000);
      if (raised.code !== 0) {
        const detail = (raised.stderr || raised.stdout).trim().slice(0, 400) || `退出码 ${raised.code}`;
        throw new Error(`已切换到终端 ${terminal}，但唤起 Herdr 窗口失败：${detail}`);
      }
    }
  }

  private async tryApp(appBin: string, command: string, args: Record<string, unknown>): Promise<{ ok: true } | { ok: false; error: string }> {
    const result = await this.run(appBin, ["do", command, JSON.stringify(args)], 10_000);
    const value = parseJson(result.stdout);
    if (isRecord(value) && typeof value.error === "string") return { ok: false, error: value.error };
    if (result.code !== 0) {
      return { ok: false, error: (result.stderr || result.stdout).trim().slice(0, 400) || `退出码 ${result.code}` };
    }
    return { ok: true };
  }

  async tools(): Promise<ConnectorTool[]> { return TOOLS; }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const config = this.config();
    switch (name) {
      case "herdr_overview": return this.overview(config, args.includeFinished === true);
      case "herdr_space_new": return this.app(config, "space.new", {
        name: requireText(args.name, "name", 64),
        ...optionalText(args, "folder", 1024), ...optionalText(args, "machine", 64),
        focus: args.focus === true,
      });
      case "herdr_space_close":
        // Without `confirmed`, Herdr asks the person in its own window before ending the space's terminals.
        return this.app(config, "space.close", { id: requireId(args.space, "space") });
      case "herdr_agent_start": return this.startAgent(config, args);
      case "herdr_agent_status": return slimTerminal(await this.hcJson(config, ["get", "--", requireAddress(args.terminal)]));
      case "herdr_agent_read": {
        const lines = boundedInt(args.lines, 80, 0, 400);
        const out = await this.hc(config, ["read", "--lines", String(lines), "--", requireAddress(args.terminal)], 20_000);
        return out.length > MAX_READ ? `…（前面已省略）\n${out.slice(-MAX_READ)}` : out;
      }
      case "herdr_agent_send": {
        const delivery = args.delivery === undefined ? "queue" : args.delivery;
        if (delivery !== "queue" && delivery !== "immediate") throw new Error("delivery 必须是 queue 或 immediate");
        const text = requireText(args.text, "text", MAX_TEXT);
        const requested = requireAddress(args.terminal);
        // Resolve names before taking the lock; dispatch and aliases must serialize against the same core address.
        const resolved = await this.hcJson(config, ["get", "--json", "--", requested]);
        let terminal = requested;
        if (isRecord(resolved) && typeof resolved.address === "string" && !sameHerdrAddress(requested, resolved.address)) {
          const name = requested.split("/").at(-1);
          if (resolved.name !== name) throw new Error("Herdr 返回的终端地址与目标不符");
          const prefix = requested.slice(0, requested.length - name!.length);
          const returned = requireAddress(resolved.address);
          if (returned.includes("/") && (!prefix || !returned.startsWith(prefix))) throw new Error("Herdr 返回的机器与目标不符");
          terminal = returned.includes("/") ? returned : prefix + returned;
        }
        return this.terminalInput.run(terminal, async () => {
          const info = await this.hcJson(config, ["get", "--json", "--", terminal]);
          if (!config.controlExisting && !startedByDeepBot(info)) throw new Error(`${terminal} 不是 DeepBot 启动的终端；如需操作已有终端，请在 connectors.json 的 herdr 中开启 controlExisting`);
          const shell = shellInForeground(info);
          if (shell) throw new Error(`${terminal} 里的智能体已退出，前台是 ${shell}；不会把内容发进 shell，请用 herdr_agent_start 重新启动智能体`);
          if (isRecord(info) && terminalStatus(info) === "blocked") throw new Error(`补充没有写入：${terminal} 正在等你在 Herdr 里处理权限或提问`);
          const agyInput = await prepareAgyInput(this, config, terminal, info, delivery).catch(error => {
            throw new Error(`补充没有写入：${errorMessage(error)}`);
          });
          if (agyInput) {
            const result = await agyInput.send(text);
            try { await agyInput.confirm(text, parseJson(result.stdout)); }
            catch (error) { throw new Error(`正文已提交，但${delivery === "immediate" ? "立即送达" : "排队"}未确认：${errorMessage(error)}`); }
          } else {
            await this.hc(config, ["send", "--", terminal, text], 70_000);
          }
          return { sent: true, terminal };
        });
      }
      case "herdr_agent_wait": {
        const terminal = requireAddress(args.terminal);
        const seconds = boundedInt(args.timeoutSeconds, 120, 5, 600);
        const waited = await this.runHc(config, ["wait", "--timeout", String(seconds), "--json", "--", terminal], (seconds + 15) * 1000);
        if (waited.code !== 0 && waited.code !== 124) throw new Error(hcError(waited));
        return { waited: parseJson(waited.stdout) ?? waited.stdout.trim(), terminal: slimTerminal(await this.hcJson(config, ["get", "--", terminal])) };
      }
      case "herdr_agent_interrupt": {
        const terminal = await this.controllable(config, requireAddress(args.terminal));
        return parseJson(await this.hc(config, ["interrupt", "--json", "--", terminal], 30_000)) ?? { interrupted: true };
      }
      case "herdr_agent_close": {
        const terminal = requireAddress(args.terminal);
        return this.closing.run(terminal, () => this.closeAgent(config, terminal));
      }
      default: throw new Error(`未知的 Herdr 工具：${name}`);
    }
  }

  async listWindowSpaces(appBin: string): Promise<HerdrWindowSpace[] | undefined> {
    const listed = await this.run(appBin, ["ls"], 10_000);
    if (listed.code !== 0) return undefined;
    return parseWindowSpaces(parseJson(listed.stdout));
  }

  private async overview(config: HerdrConfig, includeFinished: boolean) {
    const agents = herdrAgentStatuses(config, this.pathContext);
    const appBin = this.resolveApp(config);
    const listed = appBin ? await this.run(appBin, ["ls"], 10_000) : { code: 1, stdout: "", stderr: "" };
    const window = listed.code === 0 ? parseJson(listed.stdout) : undefined;
    const terminals = await this.hcJson(config, includeFinished ? ["ls", "--all", "--json"] : ["ls", "--json"]);
    const machines = await this.listMachines(true).catch(() => []);
    if (this.onMachinesObserved) {
      await Promise.resolve(this.onMachinesObserved(machines)).catch(() => {});
    }
    return {
      agents,
      ...(machines.length
        ? { machines: machines.map(machine => ({ ...machine, assignee: remoteHerdrId(machine.name) })) }
        : {}),
      window: window ?? { unavailable: "Herdr 桌面端未打开" },
      terminals: isRecord(terminals) && Array.isArray(terminals.terminals)
        ? terminals.terminals.map(terminal => slimTerminal(terminal, includeFinished))
        : terminals,
    };
  }

  private async closeAgent(config: HerdrConfig, terminal: string) {
    const lookup = await this.runHc(config, ["get", "--json", "--", terminal], 15_000);
    if (lookup.code !== 0) {
      if (lookup.code === 3 || hcFailure(lookup)?.kind === "not_found") return { terminal, outcome: "skipped", reason: "not_found" };
      return { terminal, outcome: "skipped", reason: "lookup_failed", detail: hcError(lookup) };
    }
    const current = parseJson(lookup.stdout);
    if (!isRecord(current)) return { terminal, outcome: "skipped", reason: "unknown_state" };
    // A name can be reused. Require the actual address, which is stable for this terminal on its core.
    if (current.address !== terminal) return { terminal, outcome: "skipped", reason: "address_mismatch" };
    const status = closeStatus(current);
    const policy = CLOSE_POLICY[status];
    if (!policy.closable) return { terminal, outcome: "skipped", reason: status };
    if (!config.controlExisting && !startedByDeepBot(current))
      return { terminal, outcome: "skipped", reason: "not_authorized" };

    // herdr-core's terminal.kill does not accept a state precondition yet, so live non-running terminals
    // (live_done / idle) rely on the fresh get above, then kill (which also closes the app tab/pane) and rm.
    if (policy.strategy === "kill_then_rm") {
      const killed = await this.runHc(config, ["kill", "--json", "--", terminal], 30_000);
      if (killed.code !== 0) {
        const killKind = hcFailure(killed)?.kind;
        if (killed.code === 3 || killKind === "not_found") return { terminal, outcome: "skipped", reason: "not_found" };
        if (killed.code !== 11 && killKind !== "finished") {
          return { terminal, outcome: "unconfirmed", reason: "kill_failed", detail: hcError(killed) };
        }
      }
    }

    const removed = await this.runHc(config, ["rm", "--json", "--", terminal], 15_000);
    if (removed.code === 0) {
      const receipt = parseJson(removed.stdout);
      if (isRecord(receipt) && receipt.removed === terminal) return { terminal, outcome: "closed", closeStatus: status };
      return { terminal, outcome: "unconfirmed", reason: "invalid_receipt" };
    }
    const kind = hcFailure(removed)?.kind;
    if (removed.code === 3 || kind === "not_found") return { terminal, outcome: "skipped", reason: "not_found" };
    if (kind === "live") {
      return policy.strategy === "kill_then_rm"
        ? { terminal, outcome: "unconfirmed", reason: "still_live", detail: hcError(removed) }
        : { terminal, outcome: "skipped", reason: "state_changed" };
    }
    return { terminal, outcome: "unconfirmed", reason: "remove_failed", detail: hcError(removed) };
  }

  private async startAgent(config: HerdrConfig, args: Record<string, unknown>) {
    const machine = args.machine === undefined ? undefined : requireMachine(args.machine);
    const space = args.space === undefined ? undefined : requireId(args.space, "space");
    const effectiveConfig = machine ? readHerdrMachineConfig(config, machine, this.pathContext) : config;
    const launch = resolveLaunch(
      effectiveConfig,
      requireText(args.agent, "agent", 96),
      typeof args.model === "string" ? args.model : undefined,
      Boolean(machine),
      this.pathContext,
      Boolean(machine),
      machine ? config.agents : undefined,
    );
    const tabName = typeof args.name === "string" && args.name.trim()
      ? args.name.trim().slice(0, 64)
      : `${launch.name}${launch.model ? ` · ${launch.model}` : ""}`;
    const folder = optionalText(args, "folder", 1024);
    const task = typeof args.task === "string" && args.task.trim() ? { task: requireText(args.task, "task", MAX_TEXT) } : {};
    const focus = args.focus === true;

    let created: unknown;
    if (space) {
      created = await this.app(config, "tab.new", {
        name: tabName,
        argv: launch.argv,
        space,
        ...folder,
        ...task,
        focus,
      });
    } else if (machine) {
      const appBin = this.resolveApp(config);
      const spaces = appBin ? await this.listWindowSpaces(appBin) : undefined;
      const targetSpace = spaces ? selectWindowSpace(spaces, machine, folder.folder) : undefined;
      created = targetSpace
        ? await this.app(config, "tab.new", { name: tabName, argv: launch.argv, space: targetSpace, ...folder, ...task, focus })
        : await this.app(config, "space.new", { name: `DeepBot · ${machine}`, machine, tab: tabName, argv: launch.argv, ...folder, ...task, focus });
    } else {
      const appBin = this.resolveApp(config);
      const spaces = appBin ? await this.listWindowSpaces(appBin) : undefined;
      const activeIsRemote = Boolean(spaces?.some(item => item.active && item.machine));
      const onlyRemoteSpaces = Boolean(spaces?.length && spaces.every(item => Boolean(item.machine)));
      if (spaces && (activeIsRemote || onlyRemoteSpaces)) {
        const localSpace = selectWindowSpace(spaces, undefined, folder.folder);
        created = localSpace
          ? await this.app(config, "tab.new", { name: tabName, argv: launch.argv, space: localSpace, ...folder, ...task, focus })
          : await this.app(config, "space.new", { name: "DeepBot", machine: "", tab: tabName, argv: launch.argv, ...folder, ...task, focus });
      } else {
        created = await this.app(config, "tab.new", { name: tabName, argv: launch.argv, ...folder, ...task, focus });
      }
    }
    const terminal = isRecord(created) && typeof created.terminal === "string" ? created.terminal : undefined;
    if (terminal && ADDRESS.test(terminal)) await this.hc(config, ["label", "--", terminal, `${DEEPBOT_LABEL}=1`], 10_000).catch(() => undefined);
    return { ...(isRecord(created) ? created : {}), agent: launch.profile.id, ...(launch.model ? { model: launch.model } : {}), argv: launch.argv };
  }

  /** Bots steer what they started unless the person opted into steering every terminal. */
  private async controllable(config: HerdrConfig, terminal: string) {
    if (config.controlExisting) return terminal;
    const info = await this.hcJson(config, ["get", "--", terminal]);
    if (!startedByDeepBot(info))
      throw new Error(`${terminal} 不是 DeepBot 启动的终端；如需操作已有终端，请在 connectors.json 的 herdr 中开启 controlExisting`);
    return terminal;
  }

  async app(config: HerdrConfig, command: string, args: Record<string, unknown>) {
    const appBin = this.resolveApp(config);
    if (!appBin) throw new Error(`未找到 ${config.app}`);
    const result = await this.run(appBin, ["do", command, JSON.stringify(args)], 20_000);
    const value = parseJson(result.stdout);
    if (isRecord(value) && typeof value.error === "string") throw new Error(`Herdr 拒绝操作：${value.error}`);
    if (result.code !== 0) throw new Error(`Herdr 桌面端不可用：${(result.stderr || result.stdout).trim().slice(0, 400) || `退出码 ${result.code}`}`);
    return value ?? result.stdout.trim();
  }
  async hc(config: HerdrConfig, args: string[], timeoutMs: number) {
    const hcBin = this.resolveHc(config);
    if (!hcBin) throw new Error(`未找到 ${config.hc}，请先安装 Herdr`);
    const result = await this.run(hcBin, args, timeoutMs);
    if (result.code !== 0) throw new Error(hcError(result));
    return result.stdout;
  }
  async hcJson(config: HerdrConfig, args: string[]) {
    const out = await this.hc(config, args, 15_000);
    return parseJson(out) ?? out.trim();
  }
}

/**
 * Lightweight executor proxy projecting one remote machine from local `herdr-core` as `herdr:<machine>`.
 * Shares the parent HerdrConnector's local `hc` / `herdr-app` bridge while isolating its dispatch records and status.
 */
export class RemoteHerdrConnector implements Connector {
  readonly id: string;
  readonly machine: string;
  readonly dispatch: HerdrDispatch;
  private readonly parent: HerdrConnector;
  private view: HerdrMachineView | undefined;

  constructor(parent: HerdrConnector, machine: string, dataDir: string, observeMs?: number, bootMs?: number) {
    this.parent = parent;
    this.machine = machine;
    this.id = remoteHerdrId(machine);
    this.dispatch = new HerdrDispatch(parent, dataDir, observeMs, bootMs, machine);
  }

  get name(): string {
    return this.parent.machineDisplayName(this.machine);
  }

  updateView(view: HerdrMachineView | undefined) {
    this.view = view;
  }

  async status(): Promise<ConnectorStatus> {
    const base = {
      id: this.id,
      name: this.name,
      transport: "mcp" as const,
      builtin: true,
      description: `经本机 herdr-core 联邦连接到远端机器 ${this.machine}`,
    };
    let config: HerdrConfig;
    try { config = this.parent.config(); }
    catch (error) { return { ...base, available: false, reason: errorMessage(error) }; }
    const hcBin = this.parent.resolveHc(config);
    const desktopAvailable = !!this.parent.resolveApp(config);
    const machineCfg = config.machines?.[this.machine];
    const machineHerdrConfig = readHerdrMachineConfig(config, this.machine, this.parent.pathContext);
    const agents = herdrAgentStatuses(machineHerdrConfig, this.parent.pathContext, true);
    const view = this.view ?? this.parent.getCachedMachine(this.machine);
    const state = view?.state;
    const herdr: NonNullable<ConnectorStatus["herdr"]> = {
      controlExisting: config.controlExisting,
      desktopAvailable,
      agents,
      machine: this.machine,
      ...(view?.id ? { machineId: view.id } : {}),
      ...(state ? { machineState: state } : {}),
      ...(view?.host ? { machineHost: view.host } : {}),
      ...(view?.why ? { machineWhy: view.why } : {}),
      ...(view?.keepsRunningAfterLogout !== undefined ? { keepsRunningAfterLogout: view.keepsRunningAfterLogout } : {}),
      ...(machineCfg?.defaultFolder ? { defaultFolder: machineCfg.defaultFolder } : {}),
    };
    const dispatch = this.dispatch.capabilities();
    if (!hcBin) {
      return { ...base, available: false, reason: `未找到 ${config.hc}，请先安装 Herdr`, dispatch, herdr };
    }
    if (machineCfg?.enabled === false) {
      return { ...base, available: false, reason: `已在配置中禁用远端机器 ${this.machine}`, dispatch, herdr };
    }
    if (!view) {
      return { ...base, available: false, reason: `未在 herdr-core 中找到远端机器 ${this.machine}`, dispatch, herdr };
    }
    if (view.state === "needs_login") {
      return {
        ...base,
        available: false,
        reason: `远端机器 ${this.machine} 需要重新登录认证，请在 Herdr 桌面端或终端执行 hc machine login ${this.machine}`,
        dispatch,
        herdr,
      };
    }
    if (view.state === "connecting") {
      return {
        ...base,
        available: false,
        reason: `正在连接远端机器 ${this.machine}${view.why ? `（${view.why}）` : ""}`,
        dispatch,
        herdr,
      };
    }
    if (view.state !== "connected") {
      return {
        ...base,
        available: false,
        reason: `远端机器 ${this.machine} 当前不可达${view.why ? `（${view.why}）` : ""}`,
        dispatch,
        herdr,
      };
    }
    const hint = view.keepsRunningAfterLogout === false
      ? `提示：远端机器 ${this.machine} 未开启常驻（linger），退出登录后后台终端可能被系统终止`
      : !desktopAvailable
        ? `未找到 ${config.app}，只能在远端后台运行智能体`
        : undefined;
    return { ...base, available: true, ...(hint ? { reason: hint } : {}), dispatch, herdr };
  }
}

function parseMachineViews(raw: unknown): HerdrMachineView[] {
  const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.machines) ? raw.machines : [];
  const out: HerdrMachineView[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!isRecord(item)) continue;
    if (item.local === true) continue;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!name || !HERDR_MACHINE_NAME.test(name) || seen.has(name)) continue;
    seen.add(name);
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : name;
    const rawState = typeof item.state === "string" ? item.state.trim() : "";
    const state: HerdrMachineState = MACHINE_STATES.has(rawState) ? (rawState as HerdrMachineState) : "unreachable";
    const host = typeof item.host === "string" && item.host.trim()
      ? item.host.trim()
      : typeof item.target === "string" && item.target.trim()
        ? item.target.trim()
        : typeof item.ssh_host === "string" && item.ssh_host.trim()
          ? item.ssh_host.trim()
          : undefined;
    const why = typeof item.why === "string" && item.why.trim()
      ? item.why.trim()
      : typeof item.reason === "string" && item.reason.trim()
        ? item.reason.trim()
        : undefined;
    const keepsRunningAfterLogout = typeof item.keeps_running_after_logout === "boolean"
      ? item.keeps_running_after_logout
      : typeof item.keepsRunningAfterLogout === "boolean"
        ? item.keepsRunningAfterLogout
        : undefined;
    out.push({
      id,
      name,
      state,
      ...(host ? { host } : {}),
      ...(why ? { why } : {}),
      ...(keepsRunningAfterLogout !== undefined ? { keepsRunningAfterLogout } : {}),
    });
  }
  return out;
}

const SHELLS = new Set(["bash", "zsh", "sh", "dash", "fish", "nu", "ksh", "tcsh", "csh", "pwsh"]);
/**
 * The shell a terminal is at when no agent runs in it, e.g. "bash"; undefined while an agent (or anything else) is in
 * front. hc names the detected agent in `status.app` (`agent` in `hc ls`) and the front process in `foreground.name`.
 * Herdr starts agents by typing their command into a shell, so a new tab is briefly at its shell too.
 */
export function shellInForeground(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const status = isRecord(value.status) ? value.status : {};
  const foreground = isRecord(value.foreground) ? value.foreground : {};
  const app = typeof status.app === "string" ? status.app : typeof value.agent === "string" ? value.agent : undefined;
  if (app && !SHELLS.has(app)) return undefined;
  const front = app ?? (typeof foreground.name === "string" ? foreground.name : undefined);
  return front && SHELLS.has(front) ? front : undefined;
}

export function parseJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}
export function hcFailure(result: HerdrOutput) {
  const parsed = parseJson(result.stderr);
  return isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
}
/** Whether herdr-core refused `hc send` without typing because startup output has not settled yet. */
export function isHcUnsettledStartupError(result: HerdrOutput): boolean {
  if (result.code === 0) return false;
  const failure = hcFailure(result);
  if (failure) {
    if (failure.kind !== undefined && failure.kind !== "unavailable") return false;
    return typeof failure.message === "string"
      && /is still starting:\s*its output has not settled|output has not settled/i.test(failure.message);
  }
  return /is still starting:\s*its output has not settled/i.test(result.stderr);
}
export function hcError(result: HerdrOutput) {
  const failure = hcFailure(result);
  if (failure) {
    const { message, hint } = failure;
    return `herdr-core：${typeof message === "string" ? message : "操作失败"}${typeof hint === "string" && hint ? `（${hint}）` : ""}`;
  }
  return `herdr-core：${(result.stderr || result.stdout).trim().slice(0, 400) || `退出码 ${result.code}`}`;
}

function startedByDeepBot(value: unknown) {
  return isRecord(value) && isRecord(value.labels) && value.labels[DEEPBOT_LABEL] === "1";
}

function terminalStatus(value: Record<string, unknown>) {
  const status = isRecord(value.status) ? value.status.state : value.status;
  return typeof status === "string" ? status : null;
}

export type HerdrCloseStatus =
  | "eligible"
  | "not_completed"
  | "live_done"
  | "idle"
  | "working"
  | "blocked"
  | "error"
  | "unknown_state";

type ClosePolicy =
  | { closable: false; strategy: "skip" }
  | { closable: true; strategy: "rm" | "kill_then_rm" };

const CLOSE_POLICY: Record<HerdrCloseStatus, ClosePolicy> = {
  eligible: { closable: true, strategy: "rm" },
  not_completed: { closable: true, strategy: "rm" },
  live_done: { closable: true, strategy: "kill_then_rm" },
  idle: { closable: true, strategy: "kill_then_rm" },
  working: { closable: false, strategy: "skip" },
  blocked: { closable: false, strategy: "skip" },
  error: { closable: false, strategy: "skip" },
  unknown_state: { closable: false, strategy: "skip" },
};

function normalizeAgentStatus(status: string | null): string | null {
  return status === "running" ? "working" : status;
}

function recordStatuses(value: Record<string, unknown>): string[] {
  if (!isRecord(value.records)) return [];
  const out: string[] = [];
  for (const entry of Object.values(value.records)) {
    if (isRecord(entry) && typeof entry.state === "string") {
      const normalized = normalizeAgentStatus(entry.state);
      if (normalized) out.push(normalized);
    }
  }
  return out;
}

/** Classify whether a terminal is idle/ended enough to clean up, while protecting working, blocked, error and unknown states. */
export function closeStatus(value: Record<string, unknown>): HerdrCloseStatus {
  const status = normalizeAgentStatus(terminalStatus(value));
  const subStatuses = value.state === "live" ? recordStatuses(value) : [];
  if (status === "blocked" || subStatuses.includes("blocked")) return "blocked";
  if (status === "working" || subStatuses.includes("working")) return "working";
  if (status === "error" || subStatuses.includes("error")) return "error";
  if (value.state === "live") {
    if (status === "done") return "live_done";
    if (status === "idle") return "idle";
    return "unknown_state";
  }
  if (value.state === "finished") {
    if (value.status != null && status !== "done") return "unknown_state";
    return value.reason === "exited" && value.exit_code === 0 ? "eligible" : "not_completed";
  }
  return "unknown_state";
}

/** The parts of a terminal record a Bot needs to follow an agent. */
function slimTerminal(value: unknown, includeCloseStatus = false) {
  if (!isRecord(value)) return value;
  const labels = isRecord(value.labels) ? value.labels : {};
  const foreground = isRecord(value.foreground) ? value.foreground : {};
  const status = isRecord(value.status) ? value.status : {};
  const close = includeCloseStatus ? closeStatus(value) : undefined;
  return {
    // `hc get` nests status and labels; `hc ls` flattens them into `status`, `agent` and `where`.
    terminal: value.address, name: value.name ?? null, state: value.state,
    status: terminalStatus(value),
    app: status.app ?? value.agent ?? foreground.name ?? null,
    where: labels.where ?? value.where ?? null, cwd: foreground.cwd ?? value.cwd ?? null,
    exitCode: value.exit_code ?? null,
    // The shortened hc list rows omit labels. Cleanup checks ownership with a fresh get.
    ...(close ? { closeStatus: close, closable: CLOSE_POLICY[close].closable } : { startedByDeepBot: startedByDeepBot(value) }),
  };
}
function requireText(value: unknown, field: string, max: number) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`缺少 ${field}`);
  if (value.length > max) throw new Error(`${field} 超过 ${max} 个字符`);
  return value;
}
function optionalText(args: Record<string, unknown>, field: string, max: number) {
  return typeof args[field] === "string" && args[field].trim() ? { [field]: requireText(args[field], field, max) } : {};
}
function requireAddress(value: unknown) {
  if (typeof value !== "string" || !ADDRESS.test(value)) throw new Error("terminal 必须是终端地址或名称，例如 t7");
  return value;
}
function requireId(value: unknown, field: string) {
  if (typeof value !== "string" || value.includes("..") || !HERDR_ID.test(value)) throw new Error(`${field} 必须是 herdr_overview 返回的 ID`);
  return value;
}
function requireMachine(value: unknown) {
  if (typeof value !== "string" || !HERDR_MACHINE_NAME.test(value.trim())) throw new Error("machine 必须是 hc machine ls 中的有效机器名");
  return value.trim();
}
function boundedInt(value: unknown, fallback: number, min: number, max: number) {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
}

const TOOLS: ConnectorTool[] = [
  { name: "herdr_overview", description: "列出可启动的 Herdr 智能体、窗口里的空间、标签页和终端，以及 Herdr Core 里的终端地址和状态。清理时传 includeFinished: true。", inputSchema: object({
    includeFinished: { type: "boolean", description: "同时列出已退出的终端，并附带 closeStatus 与 closable。closable 为 true（closeStatus 为 eligible、not_completed、live_done、idle）表示当前不在执行，可用地址逐个调用 herdr_agent_close 清理，权限以关闭回执为准；working、blocked、error、unknown_state 会被严格保护跳过。" },
  }) },
  { name: "herdr_space_new", description: "在 Herdr 桌面端新建一个空间。默认不切换用户当前看到的空间。", inputSchema: object({
    name: text("空间名称"), folder: text("空间内终端的起始目录（绝对路径）"), machine: text("hc machine ls 中的机器名，省略为本机"), focus: { type: "boolean", description: "是否立刻切换过去，默认 false" },
  }, ["name"]) },
  { name: "herdr_space_close", description: "关闭一个 Herdr 空间并结束其中所有终端。Herdr 会在窗口里先请用户确认。", inputSchema: object({ space: text("herdr_overview 返回的空间 ID") }, ["space"]) },
  { name: "herdr_agent_start", description: "在 Herdr 里新开标签页启动 herdr_overview 列出的一个智能体，可指定机器、模型和第一条任务。返回终端地址，之后用它发送、读取、等待。只用于临时操作：要交给 Herdr 完成的事情用 work_start（本机 assignee 为 herdr，远端机器为 herdr:<machine>，可带 herdrAgent、herdrModel），事项会显示在动态里并由后台跟踪和取回结果。work_start 失败时如实告诉用户，不要用本工具代替。", inputSchema: object({
    agent: text("herdr_overview 中的智能体 ID"), model: text("模型名，省略时用智能体默认模型"), task: text("启动后发给智能体的第一条任务"),
    space: text("放入的空间 ID，省略为本机空间"), machine: text("hc machine ls 中的远端机器名，省略为本机"), folder: text("工作目录（绝对路径）"), name: text("标签页名称"), focus: { type: "boolean", description: "是否切到新标签页，默认 false" },
  }, ["agent"]) },
  { name: "herdr_agent_status", description: "查看一个终端的状态：working、idle、done、blocked、error 或已结束。blocked 表示需要用户处理。", inputSchema: object({ terminal: text("终端地址，例如 t7") }, ["terminal"]) },
  { name: "herdr_agent_read", description: "读取终端屏幕和最近的历史输出，用于查看智能体的进展和结果。", inputSchema: object({ terminal: text("终端地址"), lines: { type: "integer", description: "历史行数，默认 80，最多 400；0 只读当前屏幕" } }, ["terminal"]) },
  { name: "herdr_agent_send", description: "给 DeepBot 启动的智能体发一条消息（粘贴并回车）。智能体处于 blocked 时不会发送，需要用户在 Herdr 里处理。", inputSchema: object({ terminal: text("终端地址"), text: text("要发送的内容"), delivery: { type: "string", enum: WORK_INPUT_DELIVERIES, description: "默认 queue，按终端常规方式发送。immediate 将工作中的 Antigravity 的这条补充送入当前轮。" } }, ["terminal", "text"]) },
  { name: "herdr_agent_wait", description: "等待智能体停止工作或终端结束，超时后返回当前状态（不代表失败，可再次等待）。派给 Herdr 的事项由后台跟踪，不要用它在前台反复等待。", inputSchema: object({ terminal: text("终端地址"), timeoutSeconds: { type: "integer", description: "最长等待秒数，默认 120，最多 600" } }, ["terminal"]) },
  { name: "herdr_agent_interrupt", description: "中断 DeepBot 启动的智能体当前这一轮（不结束进程）。", inputSchema: object({ terminal: text("终端地址") }, ["terminal"]) },
  { name: "herdr_agent_close", description: "用户明确要求清理不在执行的 Herdr 终端/标签页时，按地址关闭并移除单个终端（自动关闭其桌面标签页/窗格并清除历史）。支持 eligible（正常退出）、not_completed（非正常退出）、live_done（已完成仍在线）和 idle（在线空闲）；关闭前会实时重查状态，严格保护 working（运行中）、blocked（等待审批/提问/登录交互）、error 和 unknown_state 不被误删。在线终端先核验再 kill 后 rm（herdr-core 暂不支持带状态条件的原子 kill）。outcome 为 closed 才计为已关闭，skipped 表示保留或已不存在，unconfirmed 表示关闭结果无法确认。", inputSchema: object({
    terminal: text("herdr_overview 返回的确切终端地址，例如 t7 或 office/t7"),
  }, ["terminal"]) },
];
