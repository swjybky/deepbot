import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { MiniExpressApp } from "../src/shims/express.ts";
import { registerTerminalRoutes } from "../src/terminal-routes.ts";

const route = "/api/herdr/terminal/";

async function dock(t: TestContext) {
  const app = new MiniExpressApp();
  const killed: string[] = [];
  let labels: Record<string, string> = {};
  let foreground = { name: "bash", pid: 31 };
  const terminal = () => ({ address: "remote/t3", pid: 31, foreground, labels });
  const registry = registerTerminalRoutes(app, {
    hub: { backends: () => ({ core: true, herdr: false }), join: () => ({ initial: [], leave() {} }) },
    async call() { throw new Error("must stay on the remote Core"); },
    core: {
      async runDockShell(cwd, owner, workspace, id) {
        assert.deepEqual([cwd, owner, workspace], ["/work", "hc:remote/t1", "hc:w"]);
        labels["deepbot.dock"] = id;
        return terminal();
      },
      client: {
        async call(method, params) {
          if (method === "terminal.get") return terminal();
          assert.equal(method, "terminal.kill");
          killed.push(String(params.terminal));
        },
      },
    },
  });
  t.after(() => registry.dispose());
  const { body } = await app.callJson("POST", route + "spawn", { cwd: "/work", owner: "hc:remote/t1", workspaceId: "hc:w" });
  assert.equal(body.pane, "hc:remote/t3");
  return {
    fg: async () => (await app.callJson("GET", route + "fg", undefined, { pane: String(body.pane) })).body.process,
    close: async (confirm?: string) => (await app.callJson("POST", route + "close", { pane: body.pane, confirm })).body,
    run(pid: number) { foreground = { name: "sleep", pid }; },
    reuse() { labels = {}; },
    app, killed,
  };
}

test("close checks the live process again, even for a replacement with the same name", async t => {
  const shell = await dock(t);
  assert.equal(await shell.fg(), null);
  shell.run(32);
  assert.deepEqual(await shell.close(), { closed: false, process: "sleep" });
  assert.equal(await shell.fg(), "sleep");
  shell.run(33);
  assert.deepEqual(await shell.close("sleep"), { closed: false, process: "sleep" });
  assert.deepEqual(shell.killed, []);
  assert.equal((await shell.close("sleep")).closed, true);
  assert.deepEqual(shell.killed, ["remote/t3"]);
});

test("the pinned agent and reused addresses are never killed by the shell endpoint", async t => {
  const shell = await dock(t);
  assert.equal((await shell.app.callJson("POST", route + "close", { pane: "hc:remote/t1" })).status, 404);
  shell.reuse();
  assert.equal((await shell.close()).closed, true);
  assert.deepEqual(shell.killed, []);
});

test("idle shell closes immediately and is no longer owned", async t => {
  const shell = await dock(t);
  assert.equal((await shell.close()).closed, true);
  assert.deepEqual(shell.killed, ["remote/t3"]);
  assert.ok((await shell.close()).error);
});

test("a legacy tab is reclaimed only on an online owner removal", async () => {
  const app = new MiniExpressApp();
  const removed: unknown[] = [];
  let online = false;
  let snapshot!: (ids: string[]) => void;
  const routes = registerTerminalRoutes(app, {
    core: null,
    hub: {
      backends: () => ({ core: false, herdr: online }),
      join(listener) {
        snapshot = ids => listener({ type: "snapshot", snapshot: { panes: ids.map(pane_id => ({ pane_id })) } });
        return { initial: [], leave() {} };
      },
    },
    async call(method, params) {
      if (method === "tab.create") return { root_pane: { pane_id: "s" }, tab: { tab_id: "tab" } };
      if (method === "pane.process_info") return { process_info: { shell_pid: 3, foreground_processes: [{ pid: 4, argv: ["/usr/bin/vim"] }] } };
      if (method === "tab.close") removed.push(params.tab_id);
    },
  });
  try {
    await app.callJson("POST", route + "spawn", { owner: "a", workspaceId: "w" });
    assert.equal((await app.callJson("GET", route + "fg", undefined, { pane: "s" })).body.process, "vim");
    snapshot([]);
    online = true;
    snapshot(["a"]);
    assert.deepEqual(removed, []);
    snapshot([]);
    assert.deepEqual(removed, ["tab"]);
  } finally {
    await routes.dispose();
  }
});
