import type { HerdrRun } from "../../src/connectors/herdr.ts";

// A stand-in herdr-core: terminals with hc's state, status, turn and labels. `app` is the agent hc detects (null: none),
// `foreground` the process in front: a terminal whose agent quit is back at its shell.
type FakeTerminal = { state: string; status: string; kind?: string; message?: string; turn: number; labels: Record<string, string>; exit?: number; reason?: string; screen: string;
  app: string | null; foreground: string; records?: Record<string, { state: string; kind?: string; app?: string }> };
export function fakeHerdr(window = true, initial: Partial<FakeTerminal> = {}) {
  const terminals = new Map<string, FakeTerminal>();
  const calls: string[][] = [];
  const sent: { terminal: string; text: string; force?: boolean }[] = [];
  const keysSent: { terminal: string; keys: string[] }[] = [];
  let next = 9;
  const create = () => {
    const address = `t${next++}`;
    terminals.set(address, { state: "live", status: "idle", turn: 0, labels: { where: "deepbot / 任务" }, screen: "booting", app: "claude", foreground: "claude", ...initial });
    return address;
  };
  const run: HerdrRun = async (_bin, args) => {
    calls.push(args);
    const ok = (value: unknown) => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" });
    const target = args.at(-1)!;
    const missing = { code: 3, stdout: "", stderr: JSON.stringify({ error: { kind: "not_found", message: `no terminal ${target}` } }) };
    switch (args[0]) {
      case "status": return window ? ok({}) : { code: 1, stdout: "", stderr: "no window" };
      case "server": return ok({ version: "0.1.22" });
      case "ls": return args.includes("--json")
        ? ok({ terminals: [...terminals].filter(([, terminal]) => args.includes("--all") || terminal.state === "live")
          .map(([address, terminal]) => ({ address, state: terminal.state, status: terminal.app ? terminal.status : undefined,
            agent: terminal.app, exit_code: terminal.exit, reason: terminal.reason })) })
        : ok({ spaces: [] });
      case "do": return args[1] === "tab.new" ? ok({ pane: "p1", terminal: create() }) : ok({});
      case "run": return ok({ address: create() });
      case "label": {
        const terminal = terminals.get(args[2]!);
        for (const pair of args.slice(3)) { const [key, value] = pair.split("="); terminal!.labels[key!] = value!; }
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
        return ok({ sent: true, keys });
      }
      case "get": {
        const terminal = terminals.get(target);
        if (!terminal) return missing;
        return ok({ address: target, state: terminal.state, turn: terminal.turn, exit_code: terminal.exit ?? null, labels: terminal.labels, reason: terminal.reason,
          status: terminal.app ? { state: terminal.status, app: terminal.app, ...(terminal.kind ? { kind: terminal.kind } : {}), ...(terminal.message ? { msg: terminal.message } : {}) } : null,
          ...(terminal.records ? { records: terminal.records } : {}),
          foreground: { name: terminal.foreground, argv: [terminal.foreground] } });
      }
      case "read": return terminals.has(target) ? ok(`\n\n${terminals.get(target)!.screen}   \n\n[hc] only its screen: it is working\n`) : missing;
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
  return { terminals, calls, sent, keysSent, run };
}
