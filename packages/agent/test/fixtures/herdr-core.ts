import type { HerdrRun } from "../../src/connectors/herdr.ts";

// A stand-in herdr-core: terminals with hc's state, status, turn and labels. `app` is the agent hc detects (null: none),
// `foreground` the process in front: a terminal whose agent quit is back at its shell.
type FakeTerminal = {
  state: string;
  status: string;
  kind?: string;
  message?: string;
  turn: number;
  labels: Record<string, string>;
  exit?: number;
  reason?: string;
  screen: string;
  app: string | null;
  foreground: string;
  pid?: number;
  rootPid?: number;
  argv?: string[];
  rootArgv?: string[];
  keep?: boolean;
  awaitingShellLaunch?: boolean;
  cwd?: string;
  records?: Record<string, { state: string; kind?: string; app?: string }>;
};
export type FakeHerdrMachine = {
  id?: string;
  name: string;
  host?: string;
  state: "connecting" | "connected" | "needs_login" | "unreachable";
  why?: string;
  keeps_running_after_logout?: boolean;
};
export type FakeHerdrSpace = {
  id: string;
  name: string;
  machine?: string | null;
  folder?: string;
  active?: boolean;
};
export type FakeHerdrOptions = {
  serverRunning?: boolean;
  machines?: FakeHerdrMachine[];
  spaces?: FakeHerdrSpace[];
  remoteCwd?: string;
  /** Simulate remote host rejecting local-only folders (e.g. `/home/swj/...` on a macOS remote). */
  rejectRemoteFolder?: (machine: string, folder: string) => boolean;
};
export function fakeHerdr(window = true, initial: Partial<FakeTerminal> = {}, options: FakeHerdrOptions = {}) {
  const terminals = new Map<string, FakeTerminal>();
  const calls: string[][] = [];
  const sent: { terminal: string; text: string; force?: boolean }[] = [];
  const launchedCommands: { terminal: string; command: string }[] = [];
  const keysSent: { terminal: string; keys: string[] }[] = [];
  const machines: FakeHerdrMachine[] = [...(options.machines ?? [])];
  const spaces: FakeHerdrSpace[] = [...(options.spaces ?? [])];
  const failGet = new Map<string, { code: number; kind?: string; message: string }>();
  const state = { serverRunning: options.serverRunning ?? true, window };
  let next = 9;
  let nextSpace = 1;
  const create = (machine?: string, cwd?: string, opts?: { shellOnly?: boolean; keep?: boolean; labels?: Record<string, string> }) => {
    const address = machine ? `${machine}/t${next++}` : `t${next++}`;
    const defaultCwd = cwd ?? (machine ? (options.remoteCwd ?? "/home/ubuntu") : undefined);
    const baseLabels = {
      where: machine ? `DeepBot · ${machine} / 任务` : "deepbot / 任务",
      ...(opts?.labels ?? {}),
    };
    if (opts?.shellOnly) {
      terminals.set(address, {
        state: "live",
        status: "",
        turn: 0,
        labels: baseLabels,
        screen: "$ ",
        app: "bash",
        foreground: "bash",
        rootPid: 1000,
        pid: 1000,
        rootArgv: ["/bin/bash"],
        argv: ["/bin/bash"],
        keep: opts.keep === true,
        awaitingShellLaunch: true,
        ...(defaultCwd ? { cwd: defaultCwd } : {}),
      });
      return address;
    }
    terminals.set(address, {
      state: "live",
      status: "idle",
      turn: 0,
      labels: baseLabels,
      screen: "booting",
      app: "claude",
      foreground: "claude",
      ...(opts?.keep ? { keep: true } : {}),
      ...(defaultCwd ? { cwd: defaultCwd } : {}),
      ...initial,
    });
    return address;
  };
  const run: HerdrRun = async (_bin, args) => {
    calls.push(args);
    const ok = (value: unknown) => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
    const target = args.at(-1)!;
    const missing = { code: 3, stdout: "", stderr: JSON.stringify({ error: { kind: "not_found", message: `no terminal ${target}` } }) };
    switch (args[0]) {
      case "status": return state.window ? ok({}) : { code: 1, stdout: "", stderr: "no window" };
      case "server": return state.serverRunning ? ok({ version: "0.1.22" }) : { code: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "unavailable", message: "herdr-core is not running" } }) };
      case "machine":
        if (args[1] === "ls") {
          return ok({
            machines: machines.map(m => ({
              id: m.id ?? `m-${m.name}`,
              name: m.name,
              ...(m.host ? { host: m.host } : {}),
              state: m.state,
              ...(m.why ? { why: m.why } : {}),
              ...(m.keeps_running_after_logout !== undefined ? { keeps_running_after_logout: m.keeps_running_after_logout } : {}),
            })),
          });
        }
        return ok({});
      case "ls": return args.includes("--json")
        ? ok({
            terminals: [...terminals].filter(([, terminal]) => args.includes("--all") || terminal.state === "live")
              .map(([address, terminal]) => ({
                address,
                state: terminal.state,
                status: terminal.app && terminal.status ? terminal.status : undefined,
                agent: terminal.app,
                exit_code: terminal.exit,
                reason: terminal.reason,
                ...(terminal.cwd ? { cwd: terminal.cwd } : {}),
              })),
          })
        : ok({ spaces });
      case "do": {
        let payload: Record<string, unknown> = {};
        try { payload = JSON.parse(args[2] ?? "{}") as Record<string, unknown>; } catch { /* ignore */ }
        if (args[1] === "space.new") {
          const rawMachine = typeof payload.machine === "string" ? payload.machine.trim() : "";
          const machine = rawMachine || undefined;
          const folder = typeof payload.folder === "string" ? payload.folder : undefined;
          if (machine && folder && options.rejectRemoteFolder?.(machine, folder)) {
            return ok({ error: 'cannot start a terminal: terminal.run: cannot start "sh": No such file or directory (os error 2) (check the program name and cwd)' });
          }
          const spaceId = `s${nextSpace++}`;
          spaces.push({
            id: spaceId,
            name: typeof payload.name === "string" ? payload.name : spaceId,
            ...(machine ? { machine } : { machine: null }),
            ...(folder ? { folder } : {}),
            active: spaces.length === 0 || payload.focus === true,
          });
          return ok({ space: spaceId, pane: "p1", terminal: create(machine, folder) });
        }
        if (args[1] === "tab.new") {
          const spaceId = typeof payload.space === "string" ? payload.space : undefined;
          // Mirror real herdr-app: omitting `space` targets the currently active space.
          const space = spaceId
            ? spaces.find(s => s.id === spaceId)
            : spaces.find(s => s.active) ?? spaces[0];
          const spaceMachine = typeof space?.machine === "string" && space.machine.trim() ? space.machine.trim() : undefined;
          const folder = typeof payload.folder === "string" ? payload.folder : undefined;
          if (spaceMachine && folder && options.rejectRemoteFolder?.(spaceMachine, folder)) {
            return ok({ error: 'cannot start a terminal: terminal.run: cannot start "sh": No such file or directory (os error 2) (check the program name and cwd)' });
          }
          return ok({ pane: "p1", terminal: create(spaceMachine, folder) });
        }
        return ok({});
      }
      case "run": {
        const onIdx = args.indexOf("--on");
        const machine = onIdx >= 0 ? args[onIdx + 1] : undefined;
        const cwdIdx = args.indexOf("--cwd");
        const cwd = cwdIdx >= 0 ? args[cwdIdx + 1] : undefined;
        const labels: Record<string, string> = {};
        for (let i = 1; i < args.length; i += 1) {
          if (args[i] === "--label" && typeof args[i + 1] === "string") {
            const pair = args[i + 1]!;
            const eq = pair.indexOf("=");
            if (eq > 0) labels[pair.slice(0, eq)] = pair.slice(eq + 1);
            i += 1;
          }
        }
        const shellOnly = !args.includes("--");
        return ok({ address: create(machine, cwd, { shellOnly, keep: args.includes("--keep"), labels }) });
      }
      case "label": {
        const terminal = terminals.get(args[2]!);
        if (terminal) {
          for (const pair of args.slice(3)) { const [key, value] = pair.split("="); terminal.labels[key!] = value!; }
        }
        return ok({});
      }
      case "wait": return ok({ ended: false, reason: "status" });
      case "send": {
        const sep = args.indexOf("--");
        const address = sep >= 0 ? args[sep + 1]! : args[3]!;
        const text = sep >= 0 ? args[sep + 2]! : args[4]!;
        const force = args.slice(1, sep >= 0 ? sep : undefined).includes("--force");
        const terminal = terminals.get(address);
        if (!terminal) return missing;
        if (terminal.awaitingShellLaunch) {
          launchedCommands.push({ terminal: address, command: text });
          terminal.awaitingShellLaunch = false;
          Object.assign(terminal, {
            state: "live",
            status: "idle",
            screen: "booting",
            app: "claude",
            foreground: "claude",
            pid: 1001,
            argv: [initial.foreground ?? "claude"],
            ...initial,
            labels: { ...terminal.labels, ...(initial.labels ?? {}) },
            rootPid: terminal.rootPid ?? 1000,
            rootArgv: terminal.rootArgv ?? ["/bin/bash"],
          });
          return ok({ turn: terminal.turn, started: null, status: null });
        }
        const condition = args.indexOf("--if");
        if (condition >= 0) {
          const status = args[condition + 1];
          if (status !== "idle" && status !== "working") return { code: 2, stdout: "", stderr: "possible values: idle, working" };
          if (terminal.status !== status) return { code: 9, stdout: "", stderr: JSON.stringify({ error: { kind: "status_mismatch", message: "nothing was typed" } }) };
        }
        if (terminal.status === "blocked" && !force) return { code: 9, stdout: "", stderr: JSON.stringify({ error: { kind: "blocked", message: "blocked" } }) };
        sent.push({ terminal: address, text, ...(force ? { force: true } : {}) });
        if (force && terminal.status === "blocked") {
          terminal.status = "working";
          delete terminal.kind;
          delete terminal.message;
        }
        return ok({ turn: terminal.turn, started: false, status: terminal.status });
      }
      case "keys": {
        const sep = args.indexOf("--");
        const address = sep >= 0 ? args[sep + 1]! : args[3]!;
        const keys = sep >= 0 ? args.slice(sep + 2) : args.slice(4);
        const terminal = terminals.get(address);
        if (!terminal) return missing;
        keysSent.push({ terminal: address, keys });
        if (terminal.status === "blocked") {
          terminal.status = "working";
          delete terminal.kind;
          delete terminal.message;
        }
        return ok({ status: terminal.status, turn: terminal.turn });
      }
      case "get": {
        const forcedFailure = failGet.get(target);
        if (forcedFailure) {
          return {
            code: forcedFailure.code,
            stdout: "",
            stderr: JSON.stringify({
              error: {
                ...(forcedFailure.kind ? { kind: forcedFailure.kind } : {}),
                message: forcedFailure.message,
              },
            }),
          };
        }
        const terminal = terminals.get(target);
        if (!terminal) return missing;
        return ok({
          address: target,
          state: terminal.state,
          turn: terminal.turn,
          ...(terminal.rootPid !== undefined ? { pid: terminal.rootPid } : {}),
          ...(terminal.rootArgv ? { argv: terminal.rootArgv } : {}),
          ...(terminal.keep !== undefined ? { keep: terminal.keep } : {}),
          exit_code: terminal.exit ?? null,
          labels: terminal.labels,
          reason: terminal.reason,
          status: terminal.app && terminal.status ? { state: terminal.status, app: terminal.app, ...(terminal.kind ? { kind: terminal.kind } : {}), ...(terminal.message ? { msg: terminal.message } : {}) } : null,
          ...(terminal.records ? { records: terminal.records } : {}),
          foreground: { pid: terminal.pid ?? 1001, name: terminal.foreground, argv: terminal.argv ?? [terminal.foreground], ...(terminal.cwd ? { cwd: terminal.cwd } : {}) },
        });
      }
      case "read": {
        const terminal = terminals.get(target);
        if (!terminal) return missing;
        return args.includes("--json")
          ? ok({ how: "screen", complete: true, text: terminal.screen })
          : ok(`\n\n${terminal.screen}   \n\n[hc] only its screen: it is working\n`);
      }
      case "interrupt": return ok({ interrupted: true });
      case "rm": {
        const terminal = terminals.get(target);
        if (!terminal) return missing;
        if (terminal.state === "live")
          return { code: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "live", message: "still running" } }) };
        terminals.delete(target);
        return ok({ removed: target });
      }
      case "kill": {
        const terminal = terminals.get(target);
        if (!terminal) return missing;
        terminal.state = "finished";
        terminal.reason = "killed";
        terminal.status = "";
        terminal.app = null;
        return ok({ address: target, state: terminal.state, reason: terminal.reason });
      }
      default: return ok({});
    }
  };
  return { terminals, calls, sent, launchedCommands, keysSent, machines, spaces, failGet, state, run };
}
