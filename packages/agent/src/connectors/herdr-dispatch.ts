import type { Brief, DispatchCapabilities, Report, SessionRef, WorkInputDelivery } from "../protocol.ts";
import type { DispatchInput, DispatchPort, HerdrPermissionInput, HerdrPermissionResponse } from "./port.ts";
import { briefText, DispatchInputUnconfirmed } from "./port.ts";
import { DurableRecords, KeyedSerial } from "./support.ts";
import type { HerdrConnector } from "./herdr.ts";
import { HerdrInputNotWritten, prepareAgyInput, type AgyInput } from "./herdr-input.ts";
import { ADDRESS, DEEPBOT_LABEL, hcError, hcFailure, isHcUnsettledStartupError, parseJson, selectWindowSpace, shellInForeground } from "./herdr.ts";
import { findAgentCommand, herdrAgentStatuses, isAgyProgram, readHerdrMachineConfig, remoteHerdrId, resolveLaunch, type HerdrConfig, type HerdrMachineConfig, type HerdrPathContext } from "./herdr-agents.ts";
import { extraDirsForLaunch, resolveSpaceMatch, withAddDirsForHerdr, type HerdrSpaceView } from "./herdr-bridge-client.ts";
import { classifyHerdrStartupScreen, type HerdrStartupClassifyOptions, type HerdrStartupScreenClassification } from "./herdr-startup.ts";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { errorMessage, isRecord } from "../wire-values.ts";

type PendingStartupInput = {
  inputId: string;
  text: string;
  requireAgent: boolean;
};

/**
 * What DeepBot remembers about one dispatched Herdr agent. `deliveredTurn` is hc's turn when the latest input went in;
 * the agent has answered it once its turn moves past that and it stops working.
 */
type HerdrRecord = {
  assignmentId: string;
  brief: Brief;
  reports: Report[];
  ref?: SessionRef;
  agent: string;
  model?: string;
  thinkingLevel?: string;
  terminal?: string;
  where?: string;
  spaceId?: string;
  spaceName?: string;
  launchCwd?: string;
  extraDirs?: string[];
  extraDirsInBrief?: boolean;
  worktreeBranch?: string;
  /** Each input (the brief, then every send) opens a round; one ready per round. */
  round: number;
  deliveredTurn: number;
  antigravityPid?: number;
  sawWorking: boolean;
  readyRound?: number;
  activeBlockKey?: string;
  activeDisconnectKey?: string;
  blockedCount?: number;
  pendingStartupInput?: PendingStartupInput;
  inputs: string[];
  /** A crash or ambiguous response may leave either write in flight. Replaying it would duplicate input. */
  unconfirmedInputs?: { inputId: string; reason: string }[];
  cancelled: boolean;
  ended: boolean;
};

const HERDR_KEY_PATTERN = /^[a-z0-9+_-]{1,16}$/i;
const SINGLE_CHAR_OPTION_PATTERN = /^[0-9a-zA-Z]$/;
const MAX_HERDR_KEYS = 20;
const MAX_HERDR_TEXT = 2000;

export type HerdrPermissionCommand =
  | { kind: "keys"; keys: string[]; actionSummary: string }
  | { kind: "send"; text: string; actionSummary: string };

function validateHerdrKey(raw: string): string {
  const key = raw.trim();
  if (!key || key.startsWith("-") || !HERDR_KEY_PATTERN.test(key)) {
    throw new Error(`无效的 Herdr 按键名称：${raw}`);
  }
  return key;
}

function optionCommand(rawOption: string): HerdrPermissionCommand {
  const option = rawOption.trim();
  if (SINGLE_CHAR_OPTION_PATTERN.test(option)) {
    return { kind: "keys", keys: [option], actionSummary: `按键 ${option}` };
  }
  if (option.length > MAX_HERDR_TEXT) {
    throw new Error(`Herdr 发送文本长度不能超过 ${MAX_HERDR_TEXT} 字符`);
  }
  return {
    kind: "send",
    text: option,
    actionSummary: `输入「${option.slice(0, 40)}${option.length > 40 ? "…" : ""}」`,
  };
}

export function resolveHerdrPermissionCommand(input: HerdrPermissionInput): HerdrPermissionCommand {
  if (input.keys !== undefined) {
    if (input.keys.length > MAX_HERDR_KEYS) {
      throw new Error(`Herdr 按键数量不能超过 ${MAX_HERDR_KEYS} 个`);
    }
    if (input.keys.length > 0) {
      const keys = input.keys.map(validateHerdrKey);
      return { kind: "keys", keys, actionSummary: `按键 ${keys.join(" ")}` };
    }
  }
  if (input.text !== undefined) {
    if (input.text.length > MAX_HERDR_TEXT) {
      throw new Error(`Herdr 发送文本长度不能超过 ${MAX_HERDR_TEXT} 字符`);
    }
    if (input.text.trim().length > 0) {
      const preview = input.text.trim();
      return {
        kind: "send",
        text: input.text,
        actionSummary: `输入「${preview.slice(0, 40)}${preview.length > 40 ? "…" : ""}」`,
      };
    }
  }
  if (input.decision === "select") {
    const options = (input.options ?? []).map((item) => item.trim()).filter(Boolean);
    if (options.length > 0) {
      if (options.length === 1 && SINGLE_CHAR_OPTION_PATTERN.test(options[0]!)) {
        return { kind: "keys", keys: [options[0]!], actionSummary: `按键 ${options[0]!}` };
      }
      const joined = options.join(",");
      if (joined.length > MAX_HERDR_TEXT) {
        throw new Error(`Herdr 发送文本长度不能超过 ${MAX_HERDR_TEXT} 字符`);
      }
      return {
        kind: "send",
        text: joined,
        actionSummary: `多选「${joined.slice(0, 40)}${joined.length > 40 ? "…" : ""}」`,
      };
    }
    if (input.option?.trim()) {
      return optionCommand(input.option);
    }
    throw new Error("decision 为 select 时必须提供 option、options、keys 或 text 之一");
  }
  if (input.decision === "approve") {
    if (input.option?.trim()) return optionCommand(input.option);
    return { kind: "keys", keys: ["enter"], actionSummary: "按键 enter" };
  }
  if (input.decision === "reject") {
    if (input.option?.trim()) return optionCommand(input.option);
    return { kind: "keys", keys: ["esc"], actionSummary: "按键 esc" };
  }
  throw new Error(`不支持的 Herdr 权限决定：${String(input.decision)}`);
}

/** Polls run every 750 ms; hc is asked at most this often per assignment. */
const OBSERVE_MS = 2_500;
/** Slightly wider polling cadence for remote machines to reduce SSH/federation traffic. */
const REMOTE_OBSERVE_MS = 3_500;
/** While an agent works, its screen tail is posted as progress at most this often. */
const SCREEN_MS = 90_000;
const READY_LINES = 80;
const MAX_REPORT = 6_000;
/** How long a new agent may take to appear and become ready in its tab (Herdr types its command into a shell first). */
const BOOT_MS = 60_000;
/** Extra retry budget when herdr-core refuses `hc send` without typing because startup output has not settled yet. */
const SETTLE_RETRY_MS = 30_000;
/** Brief post-shell wait when an initial `hc wait` returned before the agent replaced the tab's shell. */
const POST_SHELL_WAIT_MS = 5_000;
/** Max automatic startup keypress actions (e.g. target-folder trust navigate+confirm or dismissible welcome banner) per dispatch start. */
const MAX_STARTUP_ACTIONS = 6;
/** Brief settle window before sending the first key to a newly observed folder trust dialog (clears TUI startup input guards like Claude Code's 150ms remount). */
const FOLDER_TRUST_SETTLE_MS = 350;
/** Brief pause after sending folder-trust navigation keys so the TUI repaints before we re-verify focus. */
const FOLDER_TRUST_POST_NAVIGATE_MS = 180;
/** Backoff before retrying a folder-trust navigation key when focus bounced back to the default cancel option. */
const FOLDER_TRUST_NAV_RETRY_MS = 300;
/** Max navigation attempts for the exact same folder-trust screen before failing closed (never sends Enter on unverified focus). */
const MAX_FOLDER_TRUST_NAV_ATTEMPTS = 3;
/** Grace window before force-sending over a startup ready banner still falsely flagged as blocked. */
const READY_BANNER_GRACE_MS = 1_200;
/** Max wait for the screen/status to advance after sending a startup confirmation/dismiss key. */
const STARTUP_TRANSITION_MS = 6_000;
/** Max brief rechecks when `hc send` returns exit code 9 before `hc get` status has synced to `blocked`. */
const MAX_CODE9_UNSYNCED_RECHECKS = 2;

type StartupBlockedCategory = Extract<HerdrStartupScreenClassification, { kind: "manual_blocked" }>["category"];
type StartupPromptState = {
  actionsUsed: number;
  lastActionFingerprint?: string;
  lastActionAt: number;
  folderTrustSeenAt?: number;
  sameFingerprintAttempts: number;
};

class HerdrStartupBlocked extends Error {
  readonly category: StartupBlockedCategory;
  readonly reason: string;
  readonly screen?: string;
  constructor(category: StartupBlockedCategory, reason: string, screen?: string) {
    super(reason);
    this.category = category;
    this.reason = reason;
    if (screen !== undefined) this.screen = screen;
  }
}

class HerdrUnsettledStartupTimeout extends Error {}

type ObserveFailureKind = "not_found" | "needs_login" | "disconnected" | "timeout" | "other";
class HerdrObserveError extends Error {
  readonly kind: ObserveFailureKind;
  constructor(kind: ObserveFailureKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

/** `shell`: the terminal is back at this shell with no agent in front, so anything sent would run as commands. */
type Observed = { raw: Record<string, unknown>; state?: string; status?: string; agent?: string; kind?: string; message?: string; turn: number; exitCode?: number | null; where?: string; cwd?: string; shell?: string };

export class HerdrDispatch implements DispatchPort {
  readonly id: string;
  readonly machine: string | undefined;
  private readonly connector: HerdrConnector;
  private readonly dataDir: string;
  private store: DurableRecords<HerdrRecord> | undefined;
  private readonly serial = new KeyedSerial();
  private readonly observedAt = new Map<string, number>();
  private readonly screenAt = new Map<string, number>();
  private readonly observeMs: number;
  private readonly bootMs: number;
  constructor(connector: HerdrConnector, dataDir: string, observeMs?: number, bootMs = BOOT_MS, machine?: string) {
    this.connector = connector;
    this.dataDir = dataDir;
    this.machine = machine;
    this.id = machine ? remoteHerdrId(machine) : "herdr";
    this.observeMs = observeMs ?? (machine ? REMOTE_OBSERVE_MS : OBSERVE_MS);
    this.bootMs = bootMs;
  }
  get name(): string {
    return this.machine ? this.connector.machineDisplayName(this.machine) : "Herdr";
  }
  config(): HerdrConfig {
    if (this.machine) {
      return readHerdrMachineConfig(this.connector.config(), this.machine, this.connector.pathContext);
    }
    return this.connector.effectiveConfig();
  }
  get pathContext(): HerdrPathContext | undefined {
    return this.connector.pathContext;
  }
  machineConfig(): HerdrMachineConfig | undefined {
    if (!this.machine) return undefined;
    try { return this.connector.config().machines?.[this.machine]; }
    catch { return undefined; }
  }
  machineHost(): string | undefined {
    return this.machine ? this.connector.getCachedMachine(this.machine)?.host : undefined;
  }
  agentStatuses() {
    return herdrAgentStatuses(this.config(), this.connector.pathContext, Boolean(this.machine));
  }
  private machineTag(): string {
    return this.machine ? `[${this.machine}] ` : "";
  }
  /** Created on first dispatch, so the tool-only connector never touches the data directory. */
  private get records() { return this.store ??= new DurableRecords<HerdrRecord>(this.dataDir, this.id); }

  capabilities(): DispatchCapabilities {
    return { steer: true, cancel: true, reattach: true, permissionRelay: false, stream: false };
  }
  async available(): Promise<{ available: boolean; reason?: string }> {
    let base: HerdrConfig;
    try { base = this.connector.config(); }
    catch (error) { return { available: false, reason: errorMessage(error) }; }
    const hcBin = this.connector.resolveHc(base);
    if (!hcBin) return { available: false, reason: `未找到 ${base.hc}，请先安装 Herdr` };
    const server = await this.connector.run(hcBin, ["server", "status", "--json"], 10_000);
    if (server.code !== 0) return { available: false, reason: `herdr-core 不可用：${hcError(server)}` };
    if (!this.machine) return { available: true };
    if (base.machines?.[this.machine]?.enabled === false) {
      return { available: false, reason: `已在配置中禁用远端机器 ${this.machine}` };
    }
    const views = await this.connector.listMachines(true);
    const view = views.find(item => item.name === this.machine);
    if (!view) return { available: false, reason: `未在 herdr-core 中找到远端机器 ${this.machine}` };
    if (view.state === "needs_login") {
      return { available: false, reason: `远端机器 ${this.machine} 需要重新登录认证，请执行 hc machine login ${this.machine}` };
    }
    if (view.state === "connecting") {
      return { available: false, reason: `远端机器 ${this.machine} 正在连接中${view.why ? `（${view.why}）` : ""}` };
    }
    if (view.state !== "connected") {
      return { available: false, reason: `远端机器 ${this.machine} 当前不可达${view.why ? `（${view.why}）` : ""}` };
    }
    return { available: true };
  }

  async start(input: { assignmentId: string; brief: Brief }): Promise<SessionRef> {
    return this.serial.run(input.assignmentId, async () => {
      const existing = this.records.get(input.assignmentId);
      if (existing?.ref) return existing.ref;
      const remote = Boolean(this.machine);
      if (!remote) {
        await this.connector.ensureAgentCatalog(input.brief.herdrAgent, input.brief.cwd).catch(() => {});
      }
      const config = this.config();
      const fallbackProfiles = remote ? this.connector.config().agents : undefined;
      const launch = resolveLaunch(
        config,
        input.brief.herdrAgent,
        input.brief.herdrModel,
        true,
        this.connector.pathContext,
        remote,
        fallbackProfiles,
        input.brief.herdrThinkingLevel,
      );
      let record: HerdrRecord = existing ?? {
        assignmentId: input.assignmentId, brief: input.brief, reports: [], agent: launch.profile.id,
        ...(launch.model ? { model: launch.model } : {}),
        ...(launch.thinkingLevel ? { thinkingLevel: launch.thinkingLevel } : {}),
        round: 0, deliveredTurn: 0, sawWorking: false, inputs: [], cancelled: false, ended: false,
      };
      this.records.put(record);
      const label = `${launch.name}${launch.model ? ` · ${launch.model}` : ""}${launch.thinkingLevel ? ` · ${launch.thinkingLevel}` : ""}`;
      const preferWindow = !launch.unlisted && (remote || launch.profile.installed !== false);
      const terminal = record.terminal ?? await this.launch(config, record, launch.argv, `${input.brief.botName} · ${label}`.slice(0, 64), preferWindow);
      record = { ...this.records.get(input.assignmentId)!, terminal };
      this.records.put(record);
      // Wait for the agent to boot, resolve safe startup prompts (e.g. target folder trust or welcome banner),
      // and leave any initial shell or working state before the first send.
      const startupInputId = `start:${input.assignmentId}`;
      const baseStartupText = briefText(input.assignmentId, input.brief);
      const startupText = record.extraDirsInBrief && record.extraDirs?.length
        ? `${baseStartupText}\n\n当前空间关联目录：\n${record.extraDirs.map((dir) => `- ${dir}`).join("\n")}`
        : baseStartupText;
      const requireAgent = launch.unlisted;
      let startupBlocked: HerdrStartupBlocked | undefined;
      try {
        await this.connector.terminalInput.run(terminal, async () => {
          const startupState = await this.waitForReady(config, terminal, launch.name, requireAgent, record);
          await this.deliver(config, record, startupInputId, startupText, { requireAgent, startup: true, startupState });
        });
      } catch (error) {
        if (error instanceof HerdrStartupBlocked) {
          startupBlocked = error;
        } else {
          throw error;
        }
      }
      record = this.records.get(input.assignmentId)!;
      const observed = await this.observe(config, terminal).catch(() => undefined);
      if (observed?.agent === "antigravity" && isRecord(observed.raw.foreground) && typeof observed.raw.foreground.pid === "number") {
        record.antigravityPid = observed.raw.foreground.pid;
      }
      const remoteCwd = remote ? (observed?.cwd || input.brief.cwd || undefined) : undefined;
      record.ref = {
        assignee: this.id,
        id: input.assignmentId,
        conversationId: terminal,
        ...(remoteCwd ? { remoteCwd } : {}),
      };
      if (observed?.where) record.where = observed.where;
      if (startupBlocked && !record.inputs.includes(startupInputId)) {
        record.pendingStartupInput = {
          inputId: startupInputId,
          text: startupText,
          requireAgent,
        };
      }
      this.records.put(record);
      const targetLabel = this.machine ? `远端 Herdr（${this.machine}）` : "Herdr";
      const spaceSuffix = record.spaceName ? ` · 空间「${record.spaceName}」` : "";
      const worktreeSuffix = record.worktreeBranch ? ` · worktree ${record.worktreeBranch}` : "";
      const startedText = startupBlocked
        ? `已在 ${targetLabel}${spaceSuffix}${worktreeSuffix} 启动 ${label}（${terminal}${record.where ? `，${record.where}` : ""}），正在等待处理启动弹窗（${startupBlocked.reason}），处理后将自动发送任务指令`
        : `已在 ${targetLabel}${spaceSuffix}${worktreeSuffix} 启动 ${label}（${terminal}${record.where ? `，${record.where}` : ""}）`;
      this.records.report(record, { kind: "progress", text: startedText }, "started");
      return record.ref;
    });
  }

  /** Stable `herdr.space` label per workspace folder so embedded Herdr groups Bot tasks cleanly by project. */
  private spaceLabelFor(cwd: string): string {
    const clean = cwd.replace(/\/+$/, "");
    const base = (clean ? basename(clean) : this.machine || "workspace")
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "workspace";
    const key = `${this.machine ?? "local"}:${clean || "~"}`;
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 8);
    return `deepbot-${base}-${hash}`;
  }

  /** Unlisted and uninstalled selections go to Core directly, so it can return the actual spawn error. */
  private async launch(config: HerdrConfig, record: HerdrRecord, argv: [string, ...string[]], name: string, preferWindow: boolean): Promise<string> {
    const cwd = record.brief.cwd.trim();
    const appBin = preferWindow && !this.connector.internalOnly ? this.connector.resolveApp(config) : undefined;
    const window = !!appBin && (await this.connector.run(appBin, ["status"], 10_000)).code === 0;
    let terminal: string | undefined;
    if (window) {
      const spaces = await this.connector.listWindowSpaces(appBin!);
      const spaceId = spaces ? selectWindowSpace(spaces, this.machine, cwd) : undefined;
      if (this.machine) {
        const created = spaceId
          ? await this.connector.app(config, "tab.new", {
              space: spaceId,
              name,
              argv,
              ...(cwd ? { folder: cwd } : {}),
              focus: false,
            })
          : await this.connector.app(config, "space.new", {
              name: `DeepBot · ${this.machine}`,
              machine: this.machine,
              tab: name,
              argv,
              ...(cwd ? { folder: cwd } : {}),
              focus: false,
            });
        terminal = isRecord(created) && typeof created.terminal === "string" ? created.terminal : undefined;
      } else {
        // Explicitly target a local space (or create a local space with machine:"") so an active remote space in Herdr never hijacks local dispatch.
        const created = spaceId
          ? await this.connector.app(config, "tab.new", { space: spaceId, name, argv, folder: cwd, focus: false })
          : await this.connector.app(config, "space.new", { name: "DeepBot", machine: "", tab: name, argv, folder: cwd, focus: false });
        terminal = isRecord(created) && typeof created.terminal === "string" ? created.terminal : undefined;
      }
    } else if (this.connector.bridgeClient) {
      // Embedded Herdr mode backed by herdr-bridge: reuse existing spaces or create a real space,
      // support optional git worktree isolation, and pass mounted extraDirs (--add-dir).
      const bridge = this.connector.bridgeClient;
      const snap = await bridge.ensureOnline();
      const homeDir = this.connector.pathContext?.homeDir ?? this.connector.pathContext?.env?.HOME;
      let targetSpace: HerdrSpaceView | undefined;
      const tempShells: string[] = [];
      const explicitSpace = record.brief.herdrSpace?.trim();
      if (explicitSpace) {
        const resolved = resolveSpaceMatch(snap.spaces, {
          space: explicitSpace,
          ...(this.machine ? { machine: this.machine } : {}),
          ...(homeDir ? { homeDir } : {}),
        });
        if (resolved.ambiguous?.length) {
          throw new Error(`存在多个同名 Herdr 空间「${explicitSpace}」，请改用空间 ID：${resolved.ambiguous.map((s) => `${s.name}(${s.id})`).join("、")}`);
        }
        if (!resolved.matched) {
          throw new Error(`指定的 Herdr 空间不存在或不在目标机器上：${explicitSpace}`);
        }
        targetSpace = resolved.matched;
      } else if (cwd) {
        const resolved = resolveSpaceMatch(snap.spaces, {
          cwd,
          ...(this.machine ? { machine: this.machine } : {}),
          ...(homeDir ? { homeDir } : {}),
        });
        targetSpace = resolved.matched;
      }
      if (!targetSpace) {
        const safeBotId = record.brief.botId?.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
        const botWorkspace = this.dataDir && safeBotId ? join(this.dataDir, "bots", safeBotId, "workspace") : undefined;
        const isBotWorkspace = Boolean(botWorkspace && cwd && cwd.replace(/\/+$/, "") === botWorkspace.replace(/\/+$/, ""));
        const spaceName = isBotWorkspace
          ? record.brief.botName?.trim() || "DeepBot"
          : cwd
            ? basename(cwd.replace(/\/+$/, "")) || "workspace"
            : this.machine
              ? `DeepBot · ${this.machine}`
              : record.brief.botName?.trim() || "DeepBot";
        const createdSpace = await bridge.createSpace({
          name: spaceName,
          folder: cwd || (this.machine ? "~" : homeDir || "/tmp"),
          ...(record.brief.herdrExtraDirs?.length ? { extraDirs: record.brief.herdrExtraDirs } : {}),
          ...(this.machine ? { machine: this.machine } : {}),
        });
        if (createdSpace.terminal) tempShells.push(createdSpace.terminal);
        targetSpace = {
          id: createdSpace.workspaceId,
          spaceKey: createdSpace.spaceKey,
          name: createdSpace.name,
          folder: createdSpace.folder,
          extraDirs: createdSpace.extraDirs,
          ...(this.machine ? { machine: this.machine } : {}),
          panes: [],
          counts: { total: 0, working: 0, blocked: 0, done: 0, idle: 0 },
        };
      }

      let launchCwd = cwd || targetSpace.folder || "";
      let worktreeBranch: string | undefined;
      if (record.brief.herdrWorktree) {
        const wt = await bridge.createWorktreeTab({
          workspaceId: targetSpace.id,
          ...(launchCwd ? { cwd: launchCwd } : {}),
        });
        if (wt.worktreePath) launchCwd = wt.worktreePath;
        if (wt.branch) worktreeBranch = wt.branch;
        if (wt.terminal) tempShells.push(wt.terminal);
      }

      const launchExtraDirs = extraDirsForLaunch(targetSpace, launchCwd, homeDir);
      const { argv: finalArgv, appliedViaFlag } = withAddDirsForHerdr(record.agent, argv, launchExtraDirs);
      const [program, ...args] = finalArgv;
      const spaceLabel = `herdr.space=${targetSpace.spaceKey}`;
      const runArgs = this.machine
        ? [
            "run", "--bg", "--json", "--on", this.machine, "--no-parent", "--outlive-parent",
            ...(launchCwd ? ["--cwd", launchCwd] : []),
            "--label", `${DEEPBOT_LABEL}=1`,
            "--label", spaceLabel,
            "--", program, ...args,
          ]
        : [
            "run", "--bg", "--json", "--no-parent", "--outlive-parent",
            ...(launchCwd ? ["--cwd", launchCwd] : []),
            "--label", `${DEEPBOT_LABEL}=1`,
            "--label", spaceLabel,
            "--",
            findAgentCommand(program, this.connector.pathContext) ?? program, ...args,
          ];
      const started = parseJson(await this.connector.hc(config, runArgs, 30_000));
      terminal = isRecord(started) && typeof started.address === "string" ? started.address : undefined;
      if (terminal && ADDRESS.test(terminal)) {
        for (const tempShell of tempShells) {
          if (tempShell && tempShell !== terminal) {
            await this.connector.runHc(config, ["kill", "--json", "--", tempShell], 10_000).catch(() => undefined);
            await this.connector.runHc(config, ["rm", "--json", "--", tempShell], 10_000).catch(() => undefined);
          }
        }
        const saved = this.records.get(record.assignmentId) ?? record;
        saved.spaceId = targetSpace.id;
        saved.spaceName = targetSpace.name;
        saved.launchCwd = launchCwd;
        if (launchExtraDirs.length) saved.extraDirs = launchExtraDirs;
        if (!appliedViaFlag && launchExtraDirs.length) saved.extraDirsInBrief = true;
        if (worktreeBranch) saved.worktreeBranch = worktreeBranch;
        this.records.put(saved);
        this.connector.invalidateSpacesCache();
      }
    } else {
      // Not tied to DeepBot's lifetime: the agent keeps running if the sidecar restarts, and reattaches.
      // Attach `herdr.space` so DeepBot's embedded Herdr UI (core-snapshot.ts) surfaces it immediately.
      const [program, ...args] = argv;
      const spaceLabel = `herdr.space=${this.spaceLabelFor(cwd)}`;
      const runArgs = this.machine
        ? [
            "run", "--bg", "--json", "--on", this.machine, "--no-parent", "--outlive-parent",
            ...(cwd ? ["--cwd", cwd] : []),
            "--label", `${DEEPBOT_LABEL}=1`,
            "--label", spaceLabel,
            "--", program, ...args,
          ]
        : [
            "run", "--bg", "--json", "--no-parent", "--outlive-parent",
            "--cwd", cwd,
            "--label", `${DEEPBOT_LABEL}=1`,
            "--label", spaceLabel,
            "--",
            findAgentCommand(program, this.connector.pathContext) ?? program, ...args,
          ];
      const started = parseJson(await this.connector.hc(config, runArgs, 30_000));
      terminal = isRecord(started) && typeof started.address === "string" ? started.address : undefined;
    }
    if (!terminal || !ADDRESS.test(terminal)) throw new Error("Herdr 没有返回新终端的地址");
    if (this.machine) {
      if (!terminal.startsWith(`${this.machine}/`)) {
        throw new Error(`远端 Herdr（${this.machine}）派活未落到目标机器（实际终端 ${terminal}）`);
      }
    } else if (terminal.includes("/")) {
      throw new Error(`本机 Herdr 派活意外落到了远端终端（${terminal}），已中止投递`);
    }
    if (window) await this.connector.hc(config, ["label", "--", terminal, `${DEEPBOT_LABEL}=1`], 10_000).catch(() => undefined);
    return terminal;
  }

  private pollDelay(remainingMs: number): number {
    return Math.max(1, Math.min(remainingMs, Math.min(1_000, Math.max(20, this.observeMs))));
  }

  private retryDelay(attempt: number, remainingMs: number): number {
    const base = this.observeMs > 0 ? Math.min(1_000, Math.max(20, 400 * attempt)) : 20;
    return Math.max(1, Math.min(remainingMs, base));
  }

  private async waitHc(config: HerdrConfig, terminal: string, budgetMs: number) {
    if (budgetMs <= 0) return;
    const seconds = Math.max(1, Math.ceil(budgetMs / 1_000));
    const ready = await this.connector.runHc(
      config,
      ["wait", "--timeout", String(seconds), "--json", "--", terminal],
      (seconds + 15) * 1_000,
    );
    if (ready.code !== 0 && ready.code !== 124) throw new Error(hcError(ready));
  }

  private async failWithScreen(
    config: HerdrConfig,
    terminal: string,
    message: string,
    ErrorCtor: new (msg: string) => Error = Error,
  ): Promise<never> {
    const screen = await this.screen(config, terminal, 12);
    throw new ErrorCtor(`${message}${screen ? `\n\n${screen}` : ""}`);
  }

  private async waitWhileWorking(config: HerdrConfig, terminal: string, deadline: number, pauseMs: number) {
    const beforeWait = Date.now();
    await this.waitHc(config, terminal, deadline - beforeWait);
    if (Date.now() - beforeWait < 50 && Date.now() < deadline) {
      await delay(Math.max(1, Math.min(deadline - Date.now(), pauseMs)));
    }
  }

  private startupClassifyOptions(record: HerdrRecord, allowFolderTrust = true): HerdrStartupClassifyOptions {
    const homeDir = this.connector.pathContext?.homeDir;
    const allowedSafeRoots: string[] = [];
    if (this.dataDir) {
      const safeBotId = record.brief.botId?.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
      if (safeBotId) {
        allowedSafeRoots.push(join(this.dataDir, "bots", safeBotId, "workspace"));
      }
      allowedSafeRoots.push(join(this.dataDir, "shared"));
    }
    return {
      allowFolderTrust: allowFolderTrust && !this.machine && record.brief.permissions.files !== false,
      ...(homeDir ? { homeDir } : {}),
      ...(allowedSafeRoots.length ? { allowedSafeRoots } : {}),
    };
  }

  private blockedError(terminal: string, reason: string, screen?: string): Error {
    const detail = reason.trim() || "权限或提问";
    return new Error(`${terminal} 正在等你在 Herdr 里处理（${detail}），处理后再发${screen ? `\n\n${screen}` : ""}`);
  }

  private startupWindowMs(capMs: number, divisor: number): number {
    return Math.min(capMs, Math.max(80, Math.floor(this.bootMs / divisor)));
  }

  private folderTrustSettleMs(): number {
    if (this.observeMs <= 0) return 0;
    return Math.min(FOLDER_TRUST_SETTLE_MS, Math.max(80, Math.floor(this.bootMs / 10)));
  }

  private folderTrustPostNavigateMs(remainingMs: number): number {
    const base = this.observeMs > 0 ? Math.min(FOLDER_TRUST_POST_NAVIGATE_MS, this.observeMs) : 20;
    return Math.max(1, Math.min(remainingMs, base));
  }

  private folderTrustNavRetryMs(): number {
    if (this.observeMs <= 0) return 20;
    return Math.min(FOLDER_TRUST_NAV_RETRY_MS, Math.max(80, Math.floor(this.bootMs / 10)));
  }

  private async advanceStartupPrompt(
    config: HerdrConfig,
    terminal: string,
    classification: Extract<HerdrStartupScreenClassification, { kind: "folder_trust" | "dismissible_banner" }>,
    visibleScreen: string,
    state: StartupPromptState,
    deadline: number,
    transitionGraceMs: number,
  ): Promise<void> {
    const category: StartupBlockedCategory = classification.kind === "folder_trust" ? "permission" : "unknown";
    const now = Date.now();
    if (classification.kind === "folder_trust") {
      state.folderTrustSeenAt ??= now;
      const settleMs = this.folderTrustSettleMs();
      const seenElapsed = now - state.folderTrustSeenAt;
      const remaining = deadline - now;
      if (settleMs > 0 && seenElapsed < settleMs && remaining > 0) {
        await delay(Math.max(1, Math.min(remaining, settleMs - seenElapsed)));
        return;
      }
    }

    const phaseTag = classification.kind === "folder_trust" ? `:${classification.phase}` : "";
    const fingerprint = `${classification.kind}${phaseTag}:${visibleScreen}`;
    const isFolderTrustNavigate = classification.kind === "folder_trust" && classification.phase === "navigate";

    if (fingerprint === state.lastActionFingerprint) {
      const elapsed = Date.now() - state.lastActionAt;
      const remaining = deadline - Date.now();
      if (
        isFolderTrustNavigate &&
        state.sameFingerprintAttempts < MAX_FOLDER_TRUST_NAV_ATTEMPTS &&
        state.actionsUsed < MAX_STARTUP_ACTIONS
      ) {
        const retryWaitMs = this.folderTrustNavRetryMs();
        if (elapsed < retryWaitMs && remaining > 0) {
          await delay(Math.max(1, Math.min(remaining, retryWaitMs - elapsed)));
          return;
        }
      } else {
        if (elapsed < transitionGraceMs && remaining > 0) {
          await delay(this.pollDelay(Math.min(remaining, transitionGraceMs - elapsed)));
          return;
        }
        throw new HerdrStartupBlocked(category, classification.reason, visibleScreen);
      }
    } else {
      state.sameFingerprintAttempts = 0;
    }
    if (state.actionsUsed >= MAX_STARTUP_ACTIONS) {
      throw new HerdrStartupBlocked(category, classification.reason, visibleScreen);
    }
    const result = await this.connector.runHc(config, ["keys", "--json", "--", terminal, ...classification.keys], 30_000);
    if (result.code !== 0) {
      throw new Error(hcError(result));
    }
    state.actionsUsed += 1;
    state.lastActionFingerprint = fingerprint;
    state.sameFingerprintAttempts += 1;
    state.lastActionAt = Date.now();
    const remaining = deadline - Date.now();
    if (remaining > 0) {
      await delay(isFolderTrustNavigate ? this.folderTrustPostNavigateMs(remaining) : this.pollDelay(remaining));
    }
  }

  /** Wait until the agent is in front of its tab and no longer in a startup `working` or auto-resolvable startup state. */
  private async waitForReady(
    config: HerdrConfig,
    terminal: string,
    name: string,
    requireAgent: boolean,
    record: HerdrRecord,
  ): Promise<StartupPromptState> {
    const deadline = Date.now() + this.bootMs;
    await this.waitHc(config, terminal, this.bootMs);

    let sawShell = false;
    let waitedAfterShell = false;
    const startupState: StartupPromptState = {
      actionsUsed: 0,
      lastActionAt: 0,
      sameFingerprintAttempts: 0,
    };
    let readyBannerSince: number | undefined;
    const readyBannerGraceMs = this.startupWindowMs(READY_BANNER_GRACE_MS, 5);
    const transitionGraceMs = this.startupWindowMs(STARTUP_TRANSITION_MS, 4);
    const readinessResult = (): StartupPromptState => ({ ...startupState });

    for (;;) {
      const observed = await this.observe(config, terminal);
      if (observed.state && observed.state !== "live") {
        await this.failWithScreen(
          config,
          terminal,
          `${name} 在 ${terminal} 里启动后就退出了${observed.exitCode != null ? `（退出码 ${observed.exitCode}）` : ""}，任务没有发出。`,
        );
      }
      if (observed.shell) {
        sawShell = true;
        readyBannerSince = undefined;
        if (Date.now() >= deadline) {
          await this.failWithScreen(config, terminal, `${name} 没有在 ${terminal} 里运行（前台是 ${observed.shell}），任务没有发出。`);
        }
        await delay(this.pollDelay(deadline - Date.now()));
        continue;
      }
      if (requireAgent && !observed.agent) {
        readyBannerSince = undefined;
        if (Date.now() >= deadline) {
          await this.failWithScreen(config, terminal, `${name} 没有在 ${terminal} 里运行（Herdr 未识别到智能体），任务没有发出。`);
        }
        await delay(this.pollDelay(deadline - Date.now()));
        continue;
      }
      // If initial `hc wait` returned while the tab was still at its shell and the agent has not reported yet,
      // wait briefly after handoff so OSC 7501 agents (like Codex) can report ready before we send.
      if (sawShell && !observed.status && !waitedAfterShell && Date.now() < deadline) {
        waitedAfterShell = true;
        await this.waitHc(config, terminal, Math.min(POST_SHELL_WAIT_MS, deadline - Date.now()));
        continue;
      }
      if (observed.status === "working") {
        readyBannerSince = undefined;
        if (Date.now() >= deadline) {
          await this.failWithScreen(config, terminal, `${name} 在 ${terminal} 里启动超时（仍处于 working 状态），任务没有发出。`);
        }
        await this.waitWhileWorking(config, terminal, deadline, this.pollDelay(deadline - Date.now()));
        continue;
      }
      if (observed.turn === 0 && (observed.status === "blocked" || !observed.status)) {
        const visibleScreen = await this.screen(config, terminal, 0);
        const classification = classifyHerdrStartupScreen(
          observed,
          visibleScreen,
          record.launchCwd || record.brief.cwd,
          this.startupClassifyOptions(record),
        );
        if (classification.kind === "folder_trust" || classification.kind === "dismissible_banner") {
          readyBannerSince = undefined;
          await this.advanceStartupPrompt(config, terminal, classification, visibleScreen, startupState, deadline, transitionGraceMs);
          continue;
        }
        if (observed.status === "blocked" && classification.kind === "ready_banner") {
          const now = Date.now();
          readyBannerSince ??= now;
          const graceRemaining = readyBannerGraceMs - (now - readyBannerSince);
          if (graceRemaining > 0 && now < deadline) {
            await delay(this.pollDelay(Math.min(deadline - now, graceRemaining)));
            continue;
          }
          return readinessResult();
        }
        if (observed.status === "blocked" && classification.kind === "manual_blocked") {
          throw new HerdrStartupBlocked(classification.category, classification.reason, visibleScreen);
        }
        if (
          !observed.status &&
          classification.kind === "manual_blocked" &&
          (classification.category === "auth" ||
            classification.category === "terms" ||
            classification.category === "untrusted_path")
        ) {
          throw new HerdrStartupBlocked(classification.category, classification.reason, visibleScreen);
        }
      }
      return readinessResult();
    }
  }

  private saveInputReceipt(record: HerdrRecord, inputId: string, result?: string | { confirmed: WorkInputDelivery }) {
    const remaining = (record.unconfirmedInputs ?? []).filter(input => input.inputId !== inputId);
    if (typeof result === "string") remaining.push({ inputId, reason: result });
    if (remaining.length) record.unconfirmedInputs = remaining;
    else delete record.unconfirmedInputs;
    if (typeof result === "object") {
      const text = result.confirmed === "queue" ? "补充已在 Antigravity 排队" : "补充已发送至 Antigravity 当前轮";
      this.records.report(record, { kind: "progress", text }, `input:${inputId}`);
    } else this.records.put(record);
  }

  /** Paste one input and remember the turn it went in at. Never into a shell: each line would run as a command. */
  private async deliver(
    config: HerdrConfig,
    record: HerdrRecord,
    inputId: string,
    text: string,
    options: { requireAgent?: boolean; startup?: boolean; startupState?: StartupPromptState; delivery?: WorkInputDelivery } = {},
  ) {
    if (record.inputs.includes(inputId)) {
      if (record.pendingStartupInput?.inputId === inputId) {
        const current = this.records.get(record.assignmentId);
        if (current?.pendingStartupInput?.inputId === inputId) {
          delete current.pendingStartupInput;
          this.records.put(current);
        }
      }
      return;
    }
    const { requireAgent = false, startup = false } = options;
    const terminal = record.terminal!;
    const settleDeadline = Date.now() + Math.min(this.bootMs, SETTLE_RETRY_MS);
    const unsettledTimeoutMessage = `Herdr 终端（${terminal}）启动超时：终端输出尚未稳定（任务内容未写入）。`;
    const transitionGraceMs = this.startupWindowMs(STARTUP_TRANSITION_MS, 4);
    const startupState: StartupPromptState = options.startupState
      ? { ...options.startupState }
      : { actionsUsed: 0, lastActionAt: 0, sameFingerprintAttempts: 0 };
    let attempt = 0;
    let forceNextStartupSend = false;
    let code9UnsyncedRechecks = 0;
    let result: { code: number; stdout: string; stderr: string };
    let agyInput: AgyInput | undefined;
    const expectedAgy = !startup && (record.antigravityPid !== undefined || isAgyProgram(record.agent));
    const notWritten = (error: unknown) => {
      const reason = `补充没有写入：${errorMessage(error)}`;
      this.saveInputReceipt(record, inputId, reason);
      return new DispatchInputUnconfirmed(reason);
    };
    for (;;) {
      if (this.records.get(record.assignmentId)?.cancelled) throw new Error("Herdr 派工已取消");
      const observed = await this.observe(config, terminal).catch(error => {
        if (expectedAgy && options.delivery === "immediate") throw notWritten(error);
        throw error;
      });
      if (expectedAgy) {
        const foreground = observed.raw.foreground;
        if (observed.state !== "live" || observed.agent !== "antigravity" || !isRecord(foreground) || !isAgyProgram(foreground.name)
          || (record.antigravityPid !== undefined && foreground.pid !== record.antigravityPid)) {
          throw notWritten(new Error("原派工的 Antigravity 已不在终端前台"));
        }
      }
      if (observed.state && observed.state !== "live") {
        await this.failWithScreen(
          config,
          terminal,
          `Herdr 里的智能体（${terminal}）已退出${observed.exitCode != null ? `（退出码 ${observed.exitCode}）` : ""}，内容没有发出，需要重新派工。`,
        );
      }
      if (observed.shell) throw new Error(`Herdr 里的智能体（${terminal}）已退出，终端回到了 ${observed.shell}，内容没有发出，需要重新派工`);
      if (requireAgent && !observed.agent) throw new Error(`Herdr 未在 ${terminal} 识别到智能体，任务没有发出`);

      let forceStartupSend = forceNextStartupSend;
      forceNextStartupSend = false;
      if (observed.status === "blocked" || (startup && observed.turn === 0 && !observed.status)) {
        if (observed.status === "blocked" && !startup) {
          const blocked = this.blockedError(terminal, "权限或提问");
          const foreground = observed.raw.foreground;
          if (options.delivery === "immediate" && (expectedAgy || observed.agent === "antigravity"
            || (isRecord(foreground) && isAgyProgram(foreground.name)))) throw notWritten(blocked);
          throw blocked;
        }
        if (observed.status === "blocked" && observed.turn !== 0) {
          throw new HerdrStartupBlocked("unknown", "权限或提问");
        }
        const visibleScreen = await this.screen(config, terminal, 0);
        const classification = classifyHerdrStartupScreen(
          observed,
          visibleScreen,
          record.launchCwd || record.brief.cwd,
          this.startupClassifyOptions(record),
        );
        if (classification.kind === "folder_trust" || classification.kind === "dismissible_banner") {
          await this.advanceStartupPrompt(config, terminal, classification, visibleScreen, startupState, settleDeadline, transitionGraceMs);
          continue;
        }
        if (observed.status === "blocked") {
          if (classification.kind === "ready_banner") {
            forceStartupSend = true;
          } else {
            throw new HerdrStartupBlocked(classification.category, classification.reason, visibleScreen);
          }
        } else if (
          classification.kind === "manual_blocked" &&
          (classification.category === "auth" ||
            classification.category === "terms" ||
            classification.category === "untrusted_path")
        ) {
          throw new HerdrStartupBlocked(classification.category, classification.reason, visibleScreen);
        }
      }

      if ((attempt > 0 || startup) && observed.status === "working") {
        const remaining = settleDeadline - Date.now();
        if (remaining <= 0) await this.failWithScreen(config, terminal, unsettledTimeoutMessage, HerdrUnsettledStartupTimeout);
        await this.waitWhileWorking(config, terminal, settleDeadline, this.retryDelay(Math.max(1, attempt), remaining));
        continue;
      }
      if (!startup) {
        try { agyInput = await prepareAgyInput(this.connector, config, terminal, observed.raw, options.delivery ?? "queue"); }
        catch (error) {
          if (options.delivery === "immediate") throw notWritten(error);
          throw error;
        }
      }
      if (agyInput) {
        this.saveInputReceipt(record, inputId, "补充的正文发送结果未确认，已停止自动重发");
        try { result = await agyInput.send(text); }
        catch (error) {
          const reason = errorMessage(error);
          const retry = error instanceof HerdrInputNotWritten && options.delivery !== "immediate";
          this.saveInputReceipt(record, inputId, retry ? undefined : reason);
          if (retry) throw error;
          throw new DispatchInputUnconfirmed(reason);
        }
      } else {
        const sendArgs = forceStartupSend
          ? ["send", "--force", "--json", "--", terminal, text]
          : ["send", "--json", "--", terminal, text];
        result = await this.connector.runHc(config, sendArgs, 90_000);
      }
      if (result.code === 9) {
        if (startup && !forceStartupSend) {
          const afterBlocked = await this.observe(config, terminal);
          if (afterBlocked.state && afterBlocked.state !== "live") {
            await this.failWithScreen(
              config,
              terminal,
              `Herdr 里的智能体（${terminal}）已退出${afterBlocked.exitCode != null ? `（退出码 ${afterBlocked.exitCode}）` : ""}，内容没有发出，需要重新派工。`,
            );
          }
          if (afterBlocked.shell) {
            throw new Error(`Herdr 里的智能体（${terminal}）已退出，终端回到了 ${afterBlocked.shell}，内容没有发出，需要重新派工`);
          }
          if (afterBlocked.status === "working") {
            const remaining = settleDeadline - Date.now();
            if (remaining > 0) {
              await this.waitWhileWorking(config, terminal, settleDeadline, this.pollDelay(remaining));
              continue;
            }
            await this.failWithScreen(config, terminal, unsettledTimeoutMessage, HerdrUnsettledStartupTimeout);
          }
          if (afterBlocked.turn === 0) {
            const visibleScreen = await this.screen(config, terminal, 0);
            const classification = classifyHerdrStartupScreen(
              afterBlocked,
              visibleScreen,
              record.brief.cwd,
              this.startupClassifyOptions(record),
            );
            if (classification.kind === "folder_trust" || classification.kind === "dismissible_banner") {
              // Handle directly even if `hc get` status has not synced to "blocked" yet.
              await this.advanceStartupPrompt(config, terminal, classification, visibleScreen, startupState, settleDeadline, transitionGraceMs);
              continue;
            }
            if (classification.kind === "ready_banner") {
              const remaining = settleDeadline - Date.now();
              if (remaining > 0) {
                forceNextStartupSend = true;
                continue;
              }
            }
            if (
              classification.kind === "manual_blocked" &&
              afterBlocked.status !== "blocked" &&
              classification.category === "unknown" &&
              code9UnsyncedRechecks < MAX_CODE9_UNSYNCED_RECHECKS
            ) {
              const remaining = settleDeadline - Date.now();
              if (remaining > 0) {
                code9UnsyncedRechecks += 1;
                await delay(this.pollDelay(remaining));
                continue;
              }
            }
            throw new HerdrStartupBlocked(
              classification.kind === "manual_blocked" ? classification.category : "unknown",
              classification.kind === "manual_blocked" ? classification.reason : "权限或提问",
              visibleScreen,
            );
          }
          throw new HerdrStartupBlocked("unknown", "权限或提问");
        }
        if (startup) {
          throw new HerdrStartupBlocked("unknown", "权限或提问");
        }
        throw this.blockedError(terminal, "权限或提问");
      }
      if (result.code === 0) break;
      if (!isHcUnsettledStartupError(result)) throw new Error(hcError(result));
      attempt += 1;
      const remaining = settleDeadline - Date.now();
      if (remaining <= 0) await this.failWithScreen(config, terminal, unsettledTimeoutMessage, HerdrUnsettledStartupTimeout);
      await delay(this.retryDelay(attempt, remaining));
    }
    const sent = parseJson(result.stdout);
    const current = this.records.get(record.assignmentId)!;
    current.inputs.push(inputId);
    current.round += 1;
    current.sawWorking = isRecord(sent) && sent.started === true;
    current.deliveredTurn = isRecord(sent) && typeof sent.turn === "number" ? sent.turn : current.deliveredTurn;
    delete current.activeBlockKey;
    if (current.pendingStartupInput?.inputId === inputId) {
      delete current.pendingStartupInput;
    }
    if (agyInput) {
      const unconfirmed = options.delivery === "immediate" ? "正文已提交，但立即送达未确认" : "正文已提交，但排队未确认";
      this.saveInputReceipt(current, inputId, unconfirmed);
      let confirmed: WorkInputDelivery | undefined;
      try {
        confirmed = await agyInput.confirm(text, sent);
      } catch (error) {
        const reason = `${unconfirmed}：${errorMessage(error)}`;
        this.saveInputReceipt(current, inputId, reason);
        throw new DispatchInputUnconfirmed(reason);
      }
      this.saveInputReceipt(current, inputId, confirmed ? { confirmed } : undefined);
    } else {
      this.records.put(current);
    }
  }

  async send(session: SessionRef, input: DispatchInput): Promise<void> {
    await this.serial.run(session.id, async () => {
      const record = this.require(session);
      const previousError = record.unconfirmedInputs?.find(previous => previous.inputId === input.inputId);
      if (previousError) throw new DispatchInputUnconfirmed(previousError.reason);
      if (record.inputs.includes(input.inputId)) return;
      if (record.cancelled) throw new Error("Herdr 派工已取消");
      if (record.ended) throw new Error(`Herdr 里的智能体（${record.terminal}）已退出，需要重新派工`);
      if (record.pendingStartupInput) {
        if (record.inputs.includes(record.pendingStartupInput.inputId)) {
          delete record.pendingStartupInput;
          this.records.put(record);
        } else {
          throw this.blockedError(record.terminal!, "启动弹窗待处理，首条任务指令尚未发出");
        }
      }
      await this.connector.terminalInput.run(record.terminal!, () =>
        this.deliver(this.connector.config(), record, input.inputId, input.text, { delivery: input.delivery ?? "queue" }));
    });
  }

  async cancel(session: SessionRef, reason: string): Promise<void> {
    await this.serial.run(session.id, async () => {
      const record = this.records.get(session.id);
      if (!record || record.cancelled) return;
      record.cancelled = true;
      this.records.put(record);
      if (record.terminal && !record.ended) {
        const config = this.connector.config();
        await this.connector.runHc(config, ["interrupt", "--json", "--", record.terminal], 30_000);
        const killed = await this.connector.runHc(config, ["kill", "--json", "--", record.terminal], 30_000);
        // Already gone or finished is stopped too; anything else means the agent may still be running.
        if (killed.code !== 0 && killed.code !== 3 && killed.code !== 11) {
          record.cancelled = false;
          this.records.put(record);
          throw new Error(hcError(killed));
        }
      }
      if (record.pendingStartupInput !== undefined) {
        delete record.pendingStartupInput;
        this.records.put(record);
      }
      this.records.report(record, { kind: "progress", text: `已停止：${reason}` }, "cancelled");
    });
  }

  /** The record is the session; a closed tab or exited agent is reported by `events`, never silently relaunched. */
  async reattach(session: SessionRef): Promise<"alive" | "lost"> {
    const record = this.records.get(session.id);
    return record?.ref?.assignee === this.id ? "alive" : "lost";
  }

  async isSettled(session: SessionRef): Promise<boolean> {
    const record = this.records.get(session.id);
    if (!record?.terminal || record.ended || record.cancelled) return true;
    const observed = await this.observe(this.connector.config(), record.terminal).catch(() => undefined);
    if (!observed || observed.state !== "live" || !!observed.shell) return true;
    if (record.pendingStartupInput) return false;
    return observed.status !== "working";
  }

  async respondHerdrPermission(session: SessionRef, input: HerdrPermissionInput): Promise<HerdrPermissionResponse> {
    if (this.machine) {
      return {
        ok: false,
        status: "unsupported",
        error: `远端 Herdr（${this.machine}）首期强制人工审批，不支持 Bot 代审，请由用户本人处理`,
      };
    }
    const command = resolveHerdrPermissionCommand(input);
    return this.serial.run(session.id, async () => {
      const record = this.records.get(session.id);
      if (!record?.terminal || record.cancelled || record.ended) {
        return { ok: false, status: "ended", error: "Herdr 派工不存在或已结束，无法处理权限请求" };
      }
      const config = this.connector.config();
      let observed: Observed;
      try {
        observed = await this.observe(config, record.terminal);
      } catch (error) {
        if (/not_found|no terminal|不存在/i.test(errorMessage(error))) {
          return { ok: false, status: "ended", error: `Herdr 终端 ${record.terminal} 已不存在或已关闭` };
        }
        return { ok: false, status: "failed", error: errorMessage(error) };
      }
      if ((observed.state && observed.state !== "live") || observed.shell) {
        return {
          ok: false,
          status: "ended",
          error: observed.shell
            ? `Herdr 终端（${record.terminal}）前台已回到 ${observed.shell}，绝不向 shell 发送按键`
            : `Herdr 终端（${record.terminal}）已结束，无法处理权限请求`,
        };
      }
      if (observed.status !== "blocked") {
        return {
          ok: false,
          status: "not_blocked",
          error: "Herdr 终端当前未处于等待权限审批状态（可能已被用户处理或已继续执行）",
        };
      }
      if (observed.kind === "auth") {
        return {
          ok: false,
          status: "unsupported",
          error: "登录认证请求不能由 Bot 代审，请转交用户到 Herdr 完成",
        };
      }
      const argv = command.kind === "keys"
        ? ["keys", "--json", "--", record.terminal, ...command.keys]
        : ["send", "--force", "--json", "--", record.terminal, command.text];
      const result = await this.connector.runHc(config, argv, 30_000);
      if (result.code !== 0) {
        return { ok: false, status: "failed", error: hcError(result) };
      }
      const current = this.records.get(record.assignmentId);
      if (current && current.activeBlockKey !== undefined) {
        delete current.activeBlockKey;
        this.records.put(current);
      }
      this.observedAt.delete(session.id);
      const screenAfter = await this.screen(config, record.terminal, 20).catch(() => "");
      return {
        ok: true,
        status: "submitted",
        terminal: record.terminal,
        actionSummary: command.actionSummary,
        ...(screenAfter ? { screenAfter } : {}),
      };
    });
  }

  async *events(session: SessionRef, cursor?: string): AsyncIterable<Report> {
    const now = Date.now();
    if (now - (this.observedAt.get(session.id) ?? 0) >= this.observeMs) {
      this.observedAt.set(session.id, now);
      await this.serial.run(session.id, () => this.track(session));
    }
    const record = this.records.get(session.id);
    if (record) yield* this.records.after(record, cursor);
  }

  /** Turn the terminal's current state into reports, each at most once. */
  private async track(session: SessionRef) {
    const record = this.records.get(session.id);
    if (!record?.terminal || record.cancelled || record.ended) return;
    const config = this.config();
    const tag = this.machineTag();
    let observed: Observed;
    try { observed = await this.observe(config, record.terminal); }
    catch (error) {
      const isNotFound = error instanceof HerdrObserveError
        ? error.kind === "not_found"
        : /not_found|no terminal|不存在/i.test(errorMessage(error));
      if (isNotFound) {
        record.ended = true;
        delete record.activeDisconnectKey;
        delete record.pendingStartupInput;
        this.records.put(record);
        this.records.report(record, { kind: "failed", text: `${tag}Herdr 里的终端 ${record.terminal} 已不存在（标签页可能被关闭），需要重新派工` }, "gone");
        return;
      }
      if (this.machine) {
        const failureKind = error instanceof HerdrObserveError ? error.kind : "other";
        const machineView = (await this.connector.listMachines(true).catch(() => [])).find(item => item.name === this.machine);
        const state = machineView?.state && machineView.state !== "connected"
          ? machineView.state
          : failureKind === "needs_login"
            ? "needs_login"
            : failureKind === "disconnected" || failureKind === "timeout"
              ? "unreachable"
              : undefined;
        if (state) {
          const disconnectKey = `disconnect:${record.round}:${state}`;
          if (record.activeDisconnectKey !== disconnectKey) {
            record.activeDisconnectKey = disconnectKey;
            this.records.put(record);
          }
          const detail = machineView?.why || errorMessage(error);
          const text = state === "needs_login"
            ? `[${this.machine}] 远端机器需要重新登录认证，请执行 hc machine login ${this.machine}，认证完成后将自动恢复跟踪（终端 ${record.terminal}）。`
            : state === "connecting"
              ? `[${this.machine}] 远端机器正在重连，恢复后将继续跟踪（终端 ${record.terminal}）。`
              : `[${this.machine}] 远端机器暂时不可达（${detail}），原终端 ${record.terminal} 仍保留，重连后将自动恢复跟踪。`;
          this.records.report(record, { kind: "blocked", text }, disconnectKey);
          return;
        }
      }
      throw error;
    }
    if (record.activeDisconnectKey) {
      delete record.activeDisconnectKey;
      this.records.put(record);
      this.records.report(
        record,
        { kind: "progress", text: `${tag}远端机器已恢复连接，继续跟踪终端 ${record.terminal}` },
        `reconnected:${record.round}:${observed.turn}`,
      );
    }
    if (this.machine && observed.cwd && record.ref && !record.ref.remoteCwd) {
      record.ref = { ...record.ref, remoteCwd: observed.cwd };
      this.records.put(record);
    }
    const where = observed.where ?? record.where ?? record.terminal;
    if (observed.state && observed.state !== "live") {
      record.ended = true;
      delete record.activeBlockKey;
      delete record.pendingStartupInput;
      this.records.put(record);
      const screen = await this.screen(config, record.terminal, 40);
      if (record.readyRound === record.round && (observed.exitCode ?? 0) === 0)
        this.records.report(record, { kind: "progress", text: `${tag}智能体已退出（${where}）` }, "exited");
      else
        this.records.report(record, { kind: "failed", text: `${tag}智能体已退出${observed.exitCode != null ? `（退出码 ${observed.exitCode}）` : ""}，没有完成这一轮。\n\n${screen}` }, "exited");
      return;
    }
    // The agent quit but the tab lives on at its shell: hc still says "live", so this is the only sign it is gone.
    if (observed.shell) {
      record.ended = true;
      delete record.activeBlockKey;
      delete record.pendingStartupInput;
      this.records.put(record);
      const screen = await this.screen(config, record.terminal, 40);
      if (record.readyRound === record.round)
        this.records.report(record, { kind: "progress", text: `${tag}智能体已退出（${where}）` }, "exited");
      else
        this.records.report(record, { kind: "failed", text: `${tag}${record.agent} 已退出，终端回到了 ${observed.shell}（${where}），这一轮没有完成，需要重新派工。\n\n${screen}` }, "exited");
      return;
    }
    if (record.pendingStartupInput) {
      const pending = record.pendingStartupInput;
      if (record.inputs.includes(pending.inputId)) {
        delete record.pendingStartupInput;
        this.records.put(record);
      } else {
        if (observed.status === "blocked") {
          let readyBanner = false;
          if (observed.turn === 0) {
            const visibleScreen = await this.screen(config, record.terminal, 0);
            const classification = classifyHerdrStartupScreen(
              observed,
              visibleScreen,
              record.brief.cwd,
              this.startupClassifyOptions(record, false),
            );
            readyBanner = classification.kind === "ready_banner";
          }
          if (!readyBanner) {
            await this.reportBlocked(config, record, observed, where);
            return;
          }
        } else if (observed.status === "working") {
          if (record.activeBlockKey !== undefined) {
            delete record.activeBlockKey;
            this.records.put(record);
          }
          this.records.report(
            record,
            { kind: "progress", text: `${tag}${record.agent} 正在继续启动（${where}），就绪后将自动发送任务指令` },
            "startup-resuming",
          );
          return;
        } else if (observed.status === "error") {
          const screen = await this.screen(config, record.terminal, 30);
          this.records.report(
            record,
            { kind: "blocked", text: `${tag}${record.agent} 报告了错误（${where}）。${observed.message ?? ""}\n\n${screen}` },
            `error:${record.round}:${observed.turn}`,
          );
          return;
        } else if (pending.requireAgent && !observed.agent) {
          return;
        } else if (!observed.status && observed.turn === 0) {
          const visibleScreen = await this.screen(config, record.terminal, 0);
          const classification = classifyHerdrStartupScreen(
            observed,
            visibleScreen,
            record.brief.cwd,
            this.startupClassifyOptions(record, false),
          );
          if (
            classification.kind === "manual_blocked" &&
            (classification.category === "auth" ||
              classification.category === "terms" ||
              classification.category === "untrusted_path")
          ) {
            await this.reportBlocked(config, record, observed, where, classification.reason, visibleScreen);
            return;
          }
        }
        if (record.activeBlockKey !== undefined) {
          delete record.activeBlockKey;
          this.records.put(record);
        }
        try {
          await this.connector.terminalInput.run(record.terminal, () =>
            this.deliver(config, record, pending.inputId, pending.text, { requireAgent: pending.requireAgent, startup: true }));
        } catch (error) {
          if (error instanceof HerdrStartupBlocked) {
            const after = await this.observe(config, record.terminal).catch(() => observed);
            await this.reportBlocked(config, this.records.get(session.id) ?? record, after, where, error.reason, error.screen);
            return;
          }
          const latest = this.records.get(session.id);
          if (!latest || latest.cancelled || latest.ended) return;
          const after = await this.observe(config, record.terminal).catch(() => undefined);
          if (!after || (after.state && after.state !== "live") || after.shell) {
            latest.ended = true;
            delete latest.activeBlockKey;
            delete latest.pendingStartupInput;
            this.records.put(latest);
            const screen = after ? await this.screen(config, record.terminal, 40) : "";
            const message = errorMessage(error);
            this.records.report(
              latest,
              { kind: "failed", text: `${tag}${message}${screen && !message.includes(screen) ? `\n\n${screen}` : ""}` },
              "exited",
            );
            return;
          }
          if (error instanceof HerdrUnsettledStartupTimeout) {
            latest.ended = true;
            delete latest.activeBlockKey;
            delete latest.pendingStartupInput;
            this.records.put(latest);
            this.records.report(latest, { kind: "failed", text: `${tag}${errorMessage(error)}` }, "startup-timeout");
            return;
          }
          throw error;
        }
        const delivered = this.records.get(session.id)!;
        this.records.report(
          delivered,
          { kind: "progress", text: `${tag}启动受阻已解除，已自动发送任务指令（${where}）` },
          `startup-delivered:${pending.inputId}`,
        );
        return;
      }
    }
    if (observed.status !== "blocked" && record.activeBlockKey !== undefined) {
      delete record.activeBlockKey;
      this.records.put(record);
    }
    const answered = observed.turn > record.deliveredTurn || record.sawWorking;
    if (observed.status === "working") {
      if (!record.sawWorking) {
        record.sawWorking = true;
        this.records.put(record);
      }
      this.records.report(record, { kind: "progress", text: `${tag}${record.agent} 正在工作（${where}）` }, `working:${record.round}`);
      const last = this.screenAt.get(session.id) ?? 0;
      if (Date.now() - last >= SCREEN_MS) {
        this.screenAt.set(session.id, Date.now());
        const screen = await this.screen(config, record.terminal, 12);
        if (screen) this.records.report(record, { kind: "progress", text: screen }, `screen:${record.round}:${Math.floor(Date.now() / SCREEN_MS)}`);
      }
    } else if (observed.status === "blocked") {
      if (
        record.round <= 1 &&
        !record.sawWorking &&
        observed.turn === 0 &&
        observed.turn === record.deliveredTurn
      ) {
        const visibleScreen = await this.screen(config, record.terminal, 0);
        const classification = classifyHerdrStartupScreen(
          observed,
          visibleScreen,
          record.brief.cwd,
          this.startupClassifyOptions(record, false),
        );
        if (classification.kind === "ready_banner") {
          return;
        }
      }
      await this.reportBlocked(config, record, observed, where);
    } else if (observed.status === "error") {
      const screen = await this.screen(config, record.terminal, 30);
      this.records.report(record, { kind: "blocked", text: `${tag}${record.agent} 报告了错误（${where}）。${observed.message ?? ""}\n\n${screen}` }, `error:${record.round}:${observed.turn}`);
    } else if ((observed.status === "done" || observed.status === "idle") && answered && record.readyRound !== record.round) {
      const screen = await this.screen(config, record.terminal, READY_LINES);
      record.readyRound = record.round;
      record.sawWorking = false;
      this.records.put(record);
      this.records.report(record, {
        kind: "ready",
        text: `${tag}${record.agent} 完成了这一轮（${where}）。以下是终端最后的输出，完整过程可在 Herdr 里查看：\n\n${screen}`,
        evidence: [{ text: screen }],
      }, `ready:${record.round}`);
    }
  }

  private async reportBlocked(
    config: HerdrConfig,
    record: HerdrRecord,
    observed: Observed,
    where: string,
    overrideReason?: string,
    overrideScreen?: string,
  ) {
    const tag = this.machineTag();
    if (!record.activeBlockKey) {
      const nextCount = (record.blockedCount ?? 0) + 1;
      record.blockedCount = nextCount;
      const baseKey = `blocked:${record.round}:${observed.turn}:${observed.kind ?? ""}`;
      record.activeBlockKey = nextCount === 1 ? baseKey : `${baseKey}:${nextCount}`;
      this.records.put(record);
    }
    const isPermission = observed.status === "blocked" && observed.kind === "permission";
    const screen = overrideScreen ?? await this.screen(config, record.terminal!, isPermission ? 36 : 20);
    const why = isPermission
      ? "请求权限"
      : observed.kind === "question"
        ? "在提问"
        : observed.kind === "auth"
          ? "需要登录"
          : overrideReason || "需要人处理";
    const manualHint = this.machine && isPermission ? "（远端机器首期需人工审批）" : "";
    const detail = observed.message || (overrideReason && overrideReason !== why ? overrideReason : undefined);
    this.records.report(record, {
      kind: "blocked",
      text: `${tag}${record.agent} ${why}${manualHint}，请到 Herdr 的「${where}」处理，处理后会继续。${detail ? `\n${detail}` : ""}\n\n${screen}`,
      ...(isPermission
        ? {
            herdrPermission: {
              terminal: record.terminal!,
              agent: record.agent,
              ...(this.machine ? { machine: this.machine } : {}),
              ...(where ? { where } : {}),
              ...(observed.message ? { message: observed.message } : {}),
            },
          }
        : {}),
    }, record.activeBlockKey);
  }

  private async observe(config: HerdrConfig, terminal: string): Promise<Observed> {
    const result = await this.connector.runHc(config, ["get", "--json", "--", terminal], 15_000);
    if (result.code !== 0) {
      const failure = hcFailure(result);
      const detail = hcError(result);
      const rawKind = typeof failure?.kind === "string" ? failure.kind.toLowerCase() : "";
      if (result.code === 3 || rawKind === "not_found") {
        throw new HerdrObserveError("not_found", `not_found ${detail}`);
      }
      if (result.code === 124 || /timeout|timed out|超时/i.test(detail)) {
        throw new HerdrObserveError("timeout", detail);
      }
      if (rawKind === "needs_login" || rawKind === "auth" || /needs_login|login|authentication/i.test(detail)) {
        throw new HerdrObserveError("needs_login", detail);
      }
      if (
        rawKind === "unreachable" ||
        rawKind === "disconnected" ||
        rawKind === "unavailable" ||
        rawKind === "connecting" ||
        /unreachable|disconnect|offline|ssh|transport|connection refused|broken pipe/i.test(detail)
      ) {
        throw new HerdrObserveError("disconnected", detail);
      }
      throw new HerdrObserveError("other", detail);
    }
    const value = parseJson(result.stdout);
    if (!isRecord(value)) throw new Error("herdr-core 返回的终端信息无效");
    const status = isRecord(value.status) ? value.status : {};
    const labels = isRecord(value.labels) ? value.labels : {};
    const foreground = isRecord(value.foreground) ? value.foreground : {};
    const cwd = typeof foreground.cwd === "string" && foreground.cwd.trim()
      ? foreground.cwd.trim()
      : typeof value.cwd === "string" && value.cwd.trim()
        ? value.cwd.trim()
        : undefined;
    return {
      raw: value,
      ...(typeof value.state === "string" ? { state: value.state } : {}),
      ...(typeof status.state === "string" ? { status: status.state } : {}),
      ...(typeof status.app === "string" && status.app ? { agent: status.app } : {}),
      ...(typeof status.kind === "string" ? { kind: status.kind } : {}),
      ...(typeof status.msg === "string" && status.msg ? { message: status.msg } : {}),
      turn: typeof value.turn === "number" ? value.turn : 0,
      exitCode: typeof value.exit_code === "number" ? value.exit_code : null,
      ...(typeof labels.where === "string" ? { where: labels.where } : {}),
      ...(cwd ? { cwd } : {}),
      ...(shellInForeground(value) ? { shell: shellInForeground(value)! } : {}),
    };
  }

  /** The screen's last lines, trimmed for a report. Pass 0 to return all visible screen lines. */
  private async screen(config: HerdrConfig, terminal: string, lines: number): Promise<string> {
    const result = await this.connector.runHc(config, ["read", "--lines", String(lines), "--", terminal], 20_000);
    if (result.code !== 0) return "";
    // hc appends its own notes ("[hc] only its screen: …"); full-screen apps pad with blank rows.
    const filtered = result.stdout.split("\n").map(line => line.trimEnd())
      .filter(line => line && !line.startsWith("[hc] "));
    const text = (lines > 0 ? filtered.slice(-lines) : filtered).join("\n");
    return text.length > MAX_REPORT ? `…${text.slice(-MAX_REPORT)}` : text;
  }

  private require(session: SessionRef): HerdrRecord {
    const record = this.records.get(session.id);
    if (!record?.terminal) throw new Error("找不到这次 Herdr 派工");
    return record;
  }
}
