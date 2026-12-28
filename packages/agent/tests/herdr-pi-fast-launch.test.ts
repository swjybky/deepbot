import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FastLaunchCoordinator, startHerdrBridge } from "@deepbot/herdr-bridge";

function hasBin(bin: string): boolean {
  const res = spawnSync("which", [bin], { encoding: "utf8", timeout: 5_000 });
  return res.status === 0;
}

test("FastLaunchCoordinator returns starting after tab.create, retries shell/prompt warming, preserves FIFO order, and disposes cleanly", async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let startAttempts = 0;
  let promptAttempts = 0;
  let kickCount = 0;

  const coord = new FastLaunchCoordinator({
    shellRetryMs: 10,
    promptRetryMs: 10,
    randHex: () => "abcd1234",
    kickHub: () => {
      kickCount += 1;
    },
    callRpc: async (method, params) => {
      calls.push({ method, params });
      if (method === "tab.create") {
        return { status: 200, body: { result: { root_pane: { pane_id: "hc:pi-unit-1" } } } };
      }
      if (method === "agent.start") {
        startAttempts += 1;
        if (startAttempts < 3) {
          return {
            status: 200,
            body: { error: { code: "unavailable", message: "pane hc:pi-unit-1 is not an available shell" } },
          };
        }
        return { status: 200, body: { result: { ok: true } } };
      }
      if (method === "agent.prompt") {
        promptAttempts += 1;
        if (promptAttempts === 1) {
          return {
            status: 200,
            body: { error: { code: "agent_not_ready", message: "pi is still starting" } },
          };
        }
        return { status: 200, body: { result: { accepted: params.text } } };
      }
      return { status: 200, body: { result: {} } };
    },
  });

  try {
    const res = await coord.launch({
      id: "unit-fast-1",
      workspace_id: "hc:ws1",
      cwd: "/tmp/proj",
      worktree: false,
      agent: "pi",
      prompt: "",
      fast_open: true,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { state: "starting", pane_id: "hc:pi-unit-1" });
    assert.equal(coord.shouldCoordinatePrompt("hc:pi-unit-1"), true);

    // Idempotent duplicate launch id does not create a second tab.
    const dup = await coord.launch({
      id: "unit-fast-1",
      workspace_id: "hc:ws1",
      agent: "pi",
      prompt: "",
      fast_open: true,
    });
    assert.equal(dup.body.pane_id, "hc:pi-unit-1");
    assert.equal(calls.filter((c) => c.method === "tab.create").length, 1);

    // Send two early prompts while agent.start is still retrying shell readiness.
    const [p1, p2] = await Promise.all([
      coord.coordinatePrompt({ target: "hc:pi-unit-1", text: "first msg" }),
      coord.coordinatePrompt({ target: "hc:pi-unit-1", text: "second msg" }),
    ]);
    assert.equal(p1.status, 200);
    assert.deepEqual(p1.body, { result: { accepted: "first msg" } });
    assert.deepEqual(p2.body, { result: { accepted: "second msg" } });
    assert.equal(coord.statusForPane("hc:pi-unit-1").state, "ready");
    assert.equal(startAttempts, 3);
    assert.ok(kickCount >= 1);

    const promptOrder = calls
      .filter((c) => c.method === "agent.prompt")
      .map((c) => c.params.text);
    assert.deepEqual(promptOrder, ["first msg", "first msg", "second msg"]);
  } finally {
    coord.dispose();
  }
});

test("FastLaunchCoordinator cancelPane and dispose abort background boot and unblock early prompts immediately", async () => {
  const coord = new FastLaunchCoordinator({
    shellRetryMs: 5_000,
    callRpc: async (method) => {
      if (method === "tab.create") {
        return { status: 200, body: { result: { root_pane: { pane_id: "hc:pi-cancel-1" } } } };
      }
      return {
        status: 200,
        body: { error: { code: "unavailable", message: "pane hc:pi-cancel-1 is not an available shell" } },
      };
    },
  });

  try {
    const res = await coord.launch({
      id: "unit-cancel-1",
      workspace_id: "hc:ws1",
      agent: "pi",
      prompt: "",
      fast_open: true,
    });
    assert.equal(res.body.state, "starting");

    const waitingPrompt = coord.coordinatePrompt({ target: "hc:pi-cancel-1", text: "hello" });
    // Yield once so background boot enters the 5s retry sleep, then cancel immediately.
    await new Promise((r) => setTimeout(r, 15));
    const t0 = performance.now();
    coord.cancelPane("hc:pi-cancel-1");
    const promptOut = await waitingPrompt;
    const elapsed = performance.now() - t0;

    assert.ok(elapsed < 500, `cancelPane should unblock waiting prompt immediately, took ${Math.round(elapsed)}ms`);
    assert.equal((promptOut.body.error as { code?: string })?.code, "cancelled");
    assert.equal(coord.statusForPane("hc:pi-cancel-1").state, "idle");
  } finally {
    coord.dispose();
  }
});

test("POST /api/herdr/launch with fast_open returns starting immediately for pi and coordinates early agent.prompt", async (t) => {
  if (!hasBin("herdr-core") || !hasBin("pi")) {
    t.skip("requires local herdr-core and pi binaries");
    return;
  }

  const tmp = mkdtempSync(join(tmpdir(), "deepbot-pi-fast-test-"));
  const rtDir = join(tmp, "rt");
  const stateDir = join(tmp, "state");
  const cfgDir = join(tmp, "cfg");
  const dataDir = join(tmp, "data");
  const wsDir = join(tmp, "ws");
  mkdirSync(join(rtDir, "herdr-core"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const prevEnv = {
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    HC_SESSION: process.env.HC_SESSION,
    HC_SOCKET: process.env.HC_SOCKET,
    HC_TERMINAL_SOCKET: process.env.HC_TERMINAL_SOCKET,
    HC_TERMINAL_ID: process.env.HC_TERMINAL_ID,
    HC_RUNTIME: process.env.HC_RUNTIME,
  };
  process.env.XDG_RUNTIME_DIR = rtDir;
  process.env.XDG_STATE_HOME = stateDir;
  process.env.XDG_CONFIG_HOME = cfgDir;
  process.env.HC_SESSION = `pifast-${process.pid}`;
  process.env.HC_SOCKET = join(rtDir, "herdr-core", `pifast-${process.pid}.sock`);
  delete process.env.HC_TERMINAL_SOCKET;
  delete process.env.HC_TERMINAL_ID;
  delete process.env.HC_RUNTIME;

  let bridge: Awaited<ReturnType<typeof startHerdrBridge>> | null = null;
  try {
    const started = spawnSync("herdr-core", ["server", "start"], {
      env: process.env,
      stdio: "ignore",
      timeout: 15_000,
    });
    assert.equal(started.status, 0, "herdr-core server start failed");

    bridge = await startHerdrBridge({ dataDir });
    const headers = {
      authorization: `Bearer ${bridge.token}`,
      "content-type": "application/json",
      connection: "close",
    };
    const fetchJson = async (url: string, init?: RequestInit) => {
      const res = await fetch(url, {
        ...init,
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    // Wait until hub connects to isolated herdr-core
    let online = false;
    for (let i = 0; i < 50; i++) {
      const { json: info } = await fetchJson(`${bridge.url}/api/herdr/info`);
      if (info.online === true) {
        online = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(online, true, "herdr bridge should become online");

    const { json: wsJson } = await fetchJson(`${bridge.url}/api/herdr/rpc`, {
      method: "POST",
      body: JSON.stringify({ method: "workspace.create", params: { cwd: wsDir, label: "pi-fast-ws" } }),
    });
    const workspaceId = ((wsJson.result as { workspace?: { workspace_id?: string } } | undefined)?.workspace?.workspace_id) ?? "";
    assert.ok(workspaceId, "expected workspace_id");

    // 1. fast_open launch returns almost immediately after tab.create without blocking on pi boot
    const t0 = performance.now();
    const launchRes = await fetchJson(`${bridge.url}/api/herdr/launch`, {
      method: "POST",
      body: JSON.stringify({
        id: `fast-test-${Date.now()}`,
        workspace_id: workspaceId,
        cwd: wsDir,
        worktree: false,
        agent: "pi",
        prompt: "",
        fast_open: true,
      }),
    });
    const launchDt = performance.now() - t0;
    assert.equal(launchRes.status, 200, `expected 200 from /api/herdr/launch, got ${launchRes.status}`);
    const launchJson = launchRes.json as { state?: string; pane_id?: string };
    assert.equal(launchJson.state, "starting");
    assert.ok(typeof launchJson.pane_id === "string" && launchJson.pane_id.length > 0, "expected pane_id");
    assert.ok(launchDt < 500, `expected fast_open launch to return quickly (<500ms), took ${Math.round(launchDt)}ms`);

    // 2. launch-status reports starting -> ready as background boot completes
    let finalState = "";
    for (let i = 0; i < 80; i++) {
      const stRes = await fetchJson(
        `${bridge.url}/api/herdr/launch-status?pane=${encodeURIComponent(launchJson.pane_id!)}`
      );
      assert.equal(stRes.status, 200);
      const stJson = stRes.json as { state?: string; error?: string };
      finalState = stJson.state ?? "";
      if (finalState === "ready" || finalState === "failed") break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(finalState, "ready", `expected background pi boot to reach ready, got ${finalState}`);

    // 3. Second pane: sending agent.prompt immediately while still booting waits cleanly instead of failing
    const launchRes2 = await fetchJson(`${bridge.url}/api/herdr/launch`, {
      method: "POST",
      body: JSON.stringify({
        id: `fast-prompt-test-${Date.now()}`,
        workspace_id: workspaceId,
        cwd: wsDir,
        worktree: false,
        agent: "pi",
        prompt: "",
        fast_open: true,
      }),
    });
    assert.equal(launchRes2.status, 200);
    const launchJson2 = launchRes2.json as { state?: string; pane_id?: string };
    assert.equal(launchJson2.state, "starting");
    assert.ok(launchJson2.pane_id);

    const promptRes = await fetchJson(`${bridge.url}/api/herdr/rpc`, {
      method: "POST",
      body: JSON.stringify({
        method: "agent.prompt",
        params: { target: launchJson2.pane_id, text: "/help" },
      }),
    });
    assert.equal(promptRes.status, 200);
    const promptJson = promptRes.json as { error?: { code?: string; message?: string }; result?: unknown };
    assert.equal(
      promptJson.error,
      undefined,
      `early agent.prompt while pi boots should wait and succeed, got: ${JSON.stringify(promptJson.error)}`
    );
  } finally {
    try {
      await bridge?.close();
    } catch {}
    spawnSync("herdr-core", ["server", "stop"], { env: process.env, stdio: "ignore", timeout: 10_000 });
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});
