import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { CoreTerminal } from "./alma/electron/herdr/core-snapshot";
import type { HerdrHub } from "./alma/electron/herdr/hub";
import type { MiniExpressApp } from "./shims/express";

interface TerminalBackend {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
}
interface DockService extends TerminalBackend {
  hub: Pick<HerdrHub, "backends" | "join">;
  core: {
    client: TerminalBackend;
    runDockShell(cwd: string, owner: string, workspace: string, id: string): Promise<CoreTerminal>;
  } | null;
}

type Job = { name: string; pid?: number | undefined };
type Shell = {
  owner: string;
  backend: { core: true; address: string; label: string } | { core: false; tab: string };
  prompted?: Job | undefined;
};

const str = (value: unknown) => typeof value === "string" ? value.trim() : "";
const missing = (error: unknown) => ["not_found", "pane_not_found", "tab_not_found"].includes((error as { code?: string })?.code ?? "");

function foreground(shellPid?: number | null, job?: { pid?: number; name?: string; argv?: string[] } | null): Job | null {
  if (job?.pid && job.pid === shellPid) return null;
  const name = job?.name || basename(job?.argv?.[0] || "");
  return { name: name || "未知前台进程", pid: job?.pid };
}

// Core samples the foreground asynchronously. Right after spawn or a command
// change it may be absent or still describe the previous job. Linux exposes
// the controlling tty's current foreground process group in /proc stat field 8.
async function currentJob(t: CoreTerminal) {
  if (process.platform === "linux" && !t.address.includes("/") && t.pid) {
    const stat = await readFile(`/proc/${t.pid}/stat`, "utf8").catch(() => "");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const group = Number(fields[5]);
    if (group > 0 && group !== Number(fields[2])) {
      const name = await readFile(`/proc/${group}/comm`, "utf8").catch(() => "");
      return { name: name.trim() || "未知前台进程", pid: group };
    }
    if (group === t.pid) {
      const name = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      if (t.argv?.length && name !== basename(t.argv[0]!).slice(0, 15)) return { name, pid: group };
      return null;
    }
  }
  return foreground(t.pid, t.foreground);
}

export function registerTerminalRoutes(app: MiniExpressApp, service: DockService | null) {
  if (!service) return { async dispose() {} };
  const { core, hub } = service;
  const legacy = service;
  // Only a shell created by this bridge may be closed. A restarted Core can reuse its short address.
  const shells = new Map<string, Shell>();
  let disposed = false;

  async function inspect(pane: string, shell: Shell): Promise<Job | null | "gone"> {
    const target = shell.backend;
    try {
      if (target.core) {
        const t = await core!.client.call("terminal.get", { terminal: target.address }) as CoreTerminal;
        if (t.labels?.["deepbot.dock"] !== target.label || (t.state && t.state !== "live")) return "gone";
        return currentJob(t);
      }
      const { process_info: info } = await legacy.call("pane.process_info", { pane_id: pane }) as {
        process_info?: { shell_pid?: number; foreground_process_group_id?: number; foreground_processes?: Job[] };
      };
      const jobs = info?.foreground_processes;
      return foreground(info?.shell_pid, jobs?.find(job => job.pid === info?.foreground_process_group_id) ?? jobs?.[0]);
    } catch (error) {
      if (missing(error)) return "gone";
      throw error;
    }
  }

  async function close(pane: string, shell: Shell, job: Job | null | "gone") {
    const target = shell.backend;
    if (job !== "gone") {
      try {
        if (target.core) await core!.client.call("terminal.kill", { terminal: target.address });
        else await legacy.call("tab.close", { tab_id: target.tab });
      } catch (error) {
        // With rm=true the holder can remove the record before kill returns.
        if (!missing(error)) throw error;
      }
    }
    if (shells.get(pane) === shell) shells.delete(pane);
  }

  app.post("/api/herdr/terminal/spawn", async (req, res) => {
    if (disposed) throw new Error("终端服务不可用");
    const body = req.body as Record<string, unknown>;
    const owner = str(body?.owner);
    const workspace = str(body?.workspaceId);
    const cwd = str(body?.cwd);
    let pane: string;
    let shell: Shell;
    if ((owner || workspace).startsWith("hc:") || (!owner && !workspace && hub.backends().core)) {
      if (!core) throw new Error("Herdr Core 不可用");
      const label = randomUUID();
      const { address } = await core.runDockShell(cwd, owner, workspace, label);
      pane = "hc:" + address;
      shell = { owner, backend: { core: true, address, label } };
    } else {
      const result = await legacy.call(workspace ? "tab.create" : "workspace.create", {
        ...(workspace ? { workspace_id: workspace } : {}), ...(cwd ? { cwd } : {}), focus: false,
      }) as { tab?: { tab_id?: string }; root_pane?: { pane_id?: string; tab_id?: string } };
      pane = str(result.root_pane?.pane_id);
      const tab = str(result.tab?.tab_id ?? result.root_pane?.tab_id);
      if (!pane || !tab) throw new Error("旧版 Herdr 未返回终端标识");
      shell = { owner, backend: { core: false, tab } };
    }
    shells.set(pane, shell);
    if (disposed || req.rawReq?.aborted) {
      await close(pane, shell, await inspect(pane, shell));
      return;
    }
    res.json({ pane });
  });

  app.get("/api/herdr/terminal/fg", async (req, res) => {
    const pane = str(req.query.pane);
    const shell = shells.get(pane);
    if (!shell) return res.status(404).json({ error: "不是侧边终端" });
    const job = await inspect(pane, shell);
    shell.prompted = job && job !== "gone" ? job : undefined;
    res.json({ process: shell.prompted?.name ?? null });
  });

  app.post("/api/herdr/terminal/close", async (req, res) => {
    const body = req.body as Record<string, unknown>;
    const pane = str(body?.pane);
    const shell = shells.get(pane);
    if (!shell) return res.status(404).json({ error: "不是侧边终端" });
    const job = await inspect(pane, shell);
    if (job && job !== "gone" && (job.name !== body.confirm || shell.prompted?.name !== job.name || job.pid !== shell.prompted.pid)) {
      shell.prompted = job;
      return res.json({ closed: false, process: job.name });
    }
    await close(pane, shell, job);
    res.json({ closed: true, process: null });
  });

  // Core owns the parent/child lifetime even if the app is down. Legacy tabs need explicit disposal.
  const subscription = hub.join(message => {
    if (message.type !== "snapshot" || !shells.size) return;
    const panes = (message.snapshot as { panes?: { pane_id: string }[] })?.panes;
    if (!panes) return;
    const live = new Set(panes.map(p => p.pane_id));
    for (const [pane, shell] of shells) {
      if (!shell.owner || live.has(shell.owner)) continue;
      if (shell.backend.core) {
        if (hub.backends().core) shells.delete(pane);
      } else if (hub.backends().herdr) {
        void close(pane, shell, null).catch(() => {});
      }
    }
  });

  return {
    async dispose() {
      disposed = true;
      subscription.leave();
      await Promise.allSettled([...shells].map(async ([pane, shell]) => close(pane, shell, await inspect(pane, shell))));
    },
  };
}
