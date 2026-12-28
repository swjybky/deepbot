import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildLocalTerminalProxyEnv,
  HerdrCoreSetup,
  HerdrCoreSource,
  startHerdrBridge,
} from "@deepbot/herdr-bridge";
import { HerdrConnector, herdrEnvironment } from "../src/connectors/herdr.ts";
import { HerdrBridgeClient } from "../src/connectors/herdr-bridge-client.ts";
import { resolveEffectiveProxyEnv, resetSystemProxyCacheForTest } from "../src/runtime/system-proxy.ts";

const GNOME_PROXY_17891 = [
  "org.gnome.system.proxy mode 'manual'",
  "org.gnome.system.proxy use-same-proxy true",
  "org.gnome.system.proxy ignore-hosts ['localhost', '127.0.0.1', '192.168.0.0/16']",
  "org.gnome.system.proxy.http host '127.0.0.1'",
  "org.gnome.system.proxy.http port 17891",
].join("\n");

const GNOME_PROXY_27892_NO_SOCKS = [
  "org.gnome.system.proxy mode 'manual'",
  "org.gnome.system.proxy use-same-proxy false",
  "org.gnome.system.proxy ignore-hosts ['10.0.0.0/8']",
  "org.gnome.system.proxy.http host '127.0.0.1'",
  "org.gnome.system.proxy.http port 27892",
  "org.gnome.system.proxy.https host '127.0.0.1'",
  "org.gnome.system.proxy.https port 27892",
  "org.gnome.system.proxy.socks host ''",
  "org.gnome.system.proxy.socks port 0",
].join("\n");

const GNOME_PROXY_OFF = "org.gnome.system.proxy mode 'none'\n";

test("buildLocalTerminalProxyEnv injects active proxy with loopback NO_PROXY and clears stale keys when disabled", () => {
  const active = buildLocalTerminalProxyEnv({
    HTTP_PROXY: "http://127.0.0.1:17891",
    http_proxy: "http://127.0.0.1:17891",
    HTTPS_PROXY: "http://127.0.0.1:17891",
    https_proxy: "http://127.0.0.1:17891",
    NO_PROXY: "192.168.0.0/16",
  });
  assert.equal(active.HTTP_PROXY, "http://127.0.0.1:17891");
  assert.equal(active.http_proxy, "http://127.0.0.1:17891");
  assert.equal(active.HTTPS_PROXY, "http://127.0.0.1:17891");
  assert.equal(active.https_proxy, "http://127.0.0.1:17891");
  // Unused protocol proxy keys are explicitly cleared so stale core env cannot leak through.
  assert.equal(active.ALL_PROXY, "");
  assert.equal(active.all_proxy, "");
  assert.equal(active.NO_PROXY, "192.168.0.0/16,localhost,127.0.0.1,::1");
  assert.equal(active.no_proxy, "192.168.0.0/16,localhost,127.0.0.1,::1");
  assert.equal(active.NODE_USE_ENV_PROXY, "1");

  const disabled = buildLocalTerminalProxyEnv({ HOME: "/tmp/home" });
  assert.deepEqual(disabled, {
    HTTP_PROXY: "",
    http_proxy: "",
    HTTPS_PROXY: "",
    https_proxy: "",
    ALL_PROXY: "",
    all_proxy: "",
    NO_PROXY: "",
    no_proxy: "",
    NODE_USE_ENV_PROXY: "",
  });
});

test("HerdrCoreSetup dynamically resolves current system proxy env on start/restart", async () => {
  resetSystemProxyCacheForTest();
  let gnomeOutput = GNOME_PROXY_17891;
  const capturedEnvs: (NodeJS.ProcessEnv | undefined)[] = [];

  const setup = new HerdrCoreSetup({
    platform: "linux",
    arch: "x64",
    home: "/tmp/fake-home",
    env: { HOME: "/tmp/fake-home", PATH: "/usr/bin", SHELL: "/bin/bash" },
    resolveEnv: () =>
      resolveEffectiveProxyEnv(
        { HOME: "/tmp/fake-home", PATH: "/usr/bin", SHELL: "/bin/bash" },
        { platform: "linux", exec: () => gnomeOutput },
      ),
    exists: (f) => f === "/tmp/fake-home/.local/bin/herdr-core",
    run: async (_file, _args, opts) => {
      capturedEnvs.push(opts.env);
      return { stdout: "", stderr: "" };
    },
  });

  // 1. Proxy enabled on port 17891
  assert.equal(await setup.start(), true);
  assert.equal(capturedEnvs[0]?.HTTP_PROXY, "http://127.0.0.1:17891");
  assert.equal(capturedEnvs[0]?.HTTPS_PROXY, "http://127.0.0.1:17891");
  assert.equal(capturedEnvs[0]?.ALL_PROXY, "http://127.0.0.1:17891");
  assert.equal(capturedEnvs[0]?.NO_PROXY, "localhost,127.0.0.1,192.168.0.0/16,::1");
  assert.equal(capturedEnvs[0]?.NODE_USE_ENV_PROXY, "1");

  // 2. Proxy port switched dynamically to 27892 without SOCKS
  gnomeOutput = GNOME_PROXY_27892_NO_SOCKS;
  assert.equal(await setup.start(), true);
  assert.equal(capturedEnvs[1]?.HTTP_PROXY, "http://127.0.0.1:27892");
  assert.equal(capturedEnvs[1]?.HTTPS_PROXY, "http://127.0.0.1:27892");
  assert.equal(capturedEnvs[1]?.ALL_PROXY, undefined);
  assert.equal(capturedEnvs[1]?.NO_PROXY, "10.0.0.0/8,localhost,127.0.0.1,::1");

  // 3. Proxy disabled -> no stale proxy vars passed when starting herdr-core
  gnomeOutput = GNOME_PROXY_OFF;
  assert.equal(await setup.start(), true);
  assert.equal(capturedEnvs[2]?.HTTP_PROXY, undefined);
  assert.equal(capturedEnvs[2]?.HTTPS_PROXY, undefined);
  assert.equal(capturedEnvs[2]?.ALL_PROXY, undefined);
  assert.equal(capturedEnvs[2]?.NODE_USE_ENV_PROXY, undefined);
});

test("HerdrCoreSource injects dynamic proxy env into local terminals only and never into remote machines", async () => {
  resetSystemProxyCacheForTest();
  let gnomeOutput = GNOME_PROXY_17891;
  const runCalls: Record<string, unknown>[] = [];
  let seq = 1;

  const spacesDoc = {
    spaces: [
      { id: "sp-local", name: "local", folder: "/work/local", tabs: [] },
      { id: "sp-remote", name: "remote", folder: "/srv/app", tabs: [] },
    ],
  };

  const fakeClient = {
    async call(method: string, params?: unknown) {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === "doc.get") {
        return { version: 1, value: spacesDoc };
      }
      if (method === "doc.put") {
        return { ok: true };
      }
      if (method === "terminal.list") {
        return {
          terminals: [
            {
              address: "vps1/t99",
              state: "live",
              cwd: "/srv/app",
              labels: { "herdr.space": "sp-remote" },
            },
          ],
        };
      }
      if (method === "machine.list") {
        return {
          machines: [{ name: "vps1", target: "ssh vps1" }],
        };
      }
      if (method === "terminal.run") {
        runCalls.push(p);
        const on = typeof p.on === "string" ? p.on : "";
        return { address: on ? `${on}/t${seq++}` : `t${seq++}` };
      }
      return {};
    },
  };

  const source = new HerdrCoreSource(fakeClient, {
    home: "/tmp/fake-home",
    appSocket: "/tmp/nonexistent-herdr-app.sock",
    platform: "linux",
    localShellEnv: () =>
      buildLocalTerminalProxyEnv(
        resolveEffectiveProxyEnv(
          { HOME: "/tmp/fake-home" },
          { platform: "linux", exec: () => gnomeOutput },
        ),
      ),
  });

  // 1. Local tab.create with system proxy ON (port 17891)
  await source.call("tab.create", { workspace_id: "hc:sp-local", cwd: "/work/local" });
  const localOn = runCalls.at(-1)!;
  assert.equal(localOn.on, undefined);
  assert.deepEqual(localOn.env, {
    HTTP_PROXY: "http://127.0.0.1:17891",
    http_proxy: "http://127.0.0.1:17891",
    HTTPS_PROXY: "http://127.0.0.1:17891",
    https_proxy: "http://127.0.0.1:17891",
    ALL_PROXY: "http://127.0.0.1:17891",
    all_proxy: "http://127.0.0.1:17891",
    NO_PROXY: "localhost,127.0.0.1,192.168.0.0/16,::1",
    no_proxy: "localhost,127.0.0.1,192.168.0.0/16,::1",
    NODE_USE_ENV_PROXY: "1",
  });

  // 2. Remote tab.create while local system proxy is ON -> MUST NOT inject local proxy env
  await source.call("tab.create", { workspace_id: "hc:sp-remote", cwd: "/srv/app" });
  const remoteCall = runCalls.at(-1)!;
  assert.equal(remoteCall.on, "vps1");
  assert.equal("env" in remoteCall, false, `remote terminal.run must never receive local proxy env: ${JSON.stringify(remoteCall)}`);

  // 3. System proxy switches port -> local runLocalShell immediately picks up new port and clears ALL_PROXY
  gnomeOutput = GNOME_PROXY_27892_NO_SOCKS;
  await source.runLocalShell({
    cwd: "/work/local",
    labels: { "deepbot.started": "1", "herdr.space": "sp-local" },
    noParent: true,
    outliveParent: true,
  });
  const localSwitched = runCalls.at(-1)!;
  assert.equal(localSwitched.no_parent, true);
  assert.equal(localSwitched.outlive_parent, true);
  assert.deepEqual(localSwitched.env, {
    HTTP_PROXY: "http://127.0.0.1:27892",
    http_proxy: "http://127.0.0.1:27892",
    HTTPS_PROXY: "http://127.0.0.1:27892",
    https_proxy: "http://127.0.0.1:27892",
    ALL_PROXY: "",
    all_proxy: "",
    NO_PROXY: "10.0.0.0/8,localhost,127.0.0.1,::1",
    no_proxy: "10.0.0.0/8,localhost,127.0.0.1,::1",
    NODE_USE_ENV_PROXY: "1",
  });

  // 4. System proxy turns OFF -> local openShell explicitly clears proxy keys so stale core env cannot persist
  gnomeOutput = GNOME_PROXY_OFF;
  await source.call("workspace.create", { cwd: "/work/new", label: "new" });
  const localOff = runCalls.at(-1)!;
  assert.deepEqual(localOff.env, {
    HTTP_PROXY: "",
    http_proxy: "",
    HTTPS_PROXY: "",
    https_proxy: "",
    ALL_PROXY: "",
    all_proxy: "",
    NO_PROXY: "",
    no_proxy: "",
    NODE_USE_ENV_PROXY: "",
  });
});

test("herdrEnvironment forwards proxy env vars with loopback NO_PROXY and omits them when proxy is disabled", () => {
  resetSystemProxyCacheForTest();
  const withSystemProxy = herdrEnvironment(
    "/usr/local/bin/hc",
    { NO_COLOR: "1" },
    { env: { HOME: "/tmp/home", PATH: "/usr/bin" } },
    (base) => resolveEffectiveProxyEnv(base, { platform: "linux", exec: () => GNOME_PROXY_17891 }),
  );
  assert.equal(withSystemProxy.HTTP_PROXY, "http://127.0.0.1:17891");
  assert.equal(withSystemProxy.HTTPS_PROXY, "http://127.0.0.1:17891");
  assert.equal(withSystemProxy.ALL_PROXY, "http://127.0.0.1:17891");
  assert.equal(withSystemProxy.NO_PROXY, "localhost,127.0.0.1,192.168.0.0/16,::1");
  assert.equal(withSystemProxy.no_proxy, "localhost,127.0.0.1,192.168.0.0/16,::1");
  assert.equal(withSystemProxy.NODE_USE_ENV_PROXY, "1");
  assert.equal(withSystemProxy.NO_COLOR, "1");

  const withoutProxy = herdrEnvironment(
    "/usr/local/bin/hc",
    undefined,
    { env: { HOME: "/tmp/home", PATH: "/usr/bin" } },
    (base) => resolveEffectiveProxyEnv(base, { platform: "linux", exec: () => GNOME_PROXY_OFF }),
  );
  assert.equal(withoutProxy.HTTP_PROXY, undefined);
  assert.equal(withoutProxy.HTTPS_PROXY, undefined);
  assert.equal(withoutProxy.ALL_PROXY, undefined);
  assert.equal(withoutProxy.NODE_USE_ENV_PROXY, undefined);
});

test("HerdrConnector.launchAgentInShell uses bridge /api/herdr/local-shell for local terminals and hc --on for remote machines", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-herdr-proxy-launch-"));
  const token = "local-shell-token";
  const bridgeRequests: Record<string, unknown>[] = [];
  const hcCalls: string[][] = [];

  const mockBridge = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.statusCode = 401;
      res.end("{}");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
    res.setHeader("content-type", "application/json");
    if (req.method === "POST" && url.pathname === "/api/herdr/local-shell") {
      bridgeRequests.push(body);
      res.end(JSON.stringify({ address: "t61" }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => mockBridge.listen(0, "127.0.0.1", () => resolve()));
  const port = (mockBridge.address() as { port: number }).port;

  try {
    const connector = new HerdrConnector({
      dataDir,
      internalOnly: true,
      bridge: { url: `http://127.0.0.1:${port}`, token },
      observeMs: 0,
      bootMs: 200,
      config: {
        hc: process.execPath,
        app: "/nonexistent/herdr-app",
        controlExisting: false,
        agents: [],
      },
      run: async (_bin, args) => {
        hcCalls.push(args);
        if (args[0] === "run") {
          const onIdx = args.indexOf("--on");
          const machine = onIdx >= 0 ? args[onIdx + 1] : undefined;
          return { code: 0, stdout: JSON.stringify({ address: machine ? `${machine}/t62` : "t60" }), stderr: "" };
        }
        if (args[0] === "send") return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
        return { code: 0, stdout: "{}", stderr: "" };
      },
    });

    // 1. Local launch goes through bridge /api/herdr/local-shell instead of hc run
    const localAddr = await connector.launchAgentInShell({
      config: connector.config(),
      argv: ["claude", "--model", "opus"],
      spaceKey: "sp-local",
      cwd: "/tmp/proj",
      bootMs: 200,
    });
    assert.equal(localAddr, "t61");
    assert.equal(bridgeRequests.length, 1);
    assert.deepEqual(bridgeRequests[0], {
      cwd: "/tmp/proj",
      labels: { "deepbot.started": "1", "herdr.space": "sp-local" },
      keep: true,
      no_parent: true,
      outlive_parent: true,
    });
    assert.equal(hcCalls.some((a) => a[0] === "run"), false, "local launch must not fall back to hc run when bridge supports local-shell");

    // 2. Remote launch bypasses local-shell bridge endpoint and uses hc run --on vps1
    const remoteAddr = await connector.launchAgentInShell({
      config: connector.config(),
      argv: ["claude"],
      spaceKey: "sp-remote",
      cwd: "/srv/app",
      machine: "vps1",
      bootMs: 200,
    });
    assert.equal(remoteAddr, "vps1/t62");
    assert.equal(bridgeRequests.length, 1, "remote launch must never call local-shell");
    const remoteRun = hcCalls.find((a) => a[0] === "run");
    assert.ok(remoteRun && remoteRun.includes("--on") && remoteRun.includes("vps1"));
  } finally {
    mockBridge.closeAllConnections();
    await new Promise<void>((resolve) => mockBridge.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("startHerdrBridge /api/herdr/local-shell rejects remote machine params and dynamically propagates proxy env to real isolated herdr-core", async (t) => {
  const hasCore = (() => {
    try {
      execFileSync("herdr-core", ["--version"], { stdio: "ignore", timeout: 3_000 });
      return true;
    } catch {
      return false;
    }
  })();

  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-herdr-proxy-e2e-"));
  const runtimeDir = mkdtempSync(join(tmpdir(), "deepbot-hc-isolated-"));
  const sock = join(runtimeDir, "proxy-e2e.sock");
  const prevSocket = process.env.HC_SOCKET;
  const prevSession = process.env.HC_SESSION;

  let gnomeOutput = GNOME_PROXY_17891;
  let bridge: Awaited<ReturnType<typeof startHerdrBridge>> | undefined;
  let coreStarted = false;

  const coreEnvForTest: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_RUNTIME_DIR: runtimeDir,
    XDG_STATE_HOME: runtimeDir,
    XDG_CONFIG_HOME: runtimeDir,
    HC_SOCKET: sock,
    HC_SESSION: "proxy-e2e",
    // Simulate a herdr-core originally started when proxy was on port 19999.
    HTTP_PROXY: "http://127.0.0.1:19999",
    HTTPS_PROXY: "http://127.0.0.1:19999",
    ALL_PROXY: "http://127.0.0.1:19999",
    NO_PROXY: "localhost,127.0.0.1,::1",
    NODE_USE_ENV_PROXY: "1",
  };

  try {
    if (hasCore) {
      execFileSync("herdr-core", ["server", "start"], { env: coreEnvForTest, stdio: "pipe", timeout: 10_000 });
      coreStarted = true;
      for (let i = 0; i < 40 && !existsSync(sock); i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(existsSync(sock), true, "isolated herdr-core socket should come up");
    }

    process.env.HC_SOCKET = sock;
    process.env.HC_SESSION = "proxy-e2e";

    bridge = await startHerdrBridge({
      dataDir,
      resolveProxyEnv: () =>
        resolveEffectiveProxyEnv(
          { HOME: process.env.HOME ?? "/tmp" },
          { platform: "linux", exec: () => gnomeOutput },
        ),
    });

    // Boundary guard: local-shell rejects any remote machine parameter
    const rejectRemote = await fetch(`${bridge.url}/api/herdr/local-shell`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bridge.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ machine: "vps1", cwd: "/tmp" }),
    });
    assert.equal(rejectRemote.status, 400);

    if (!hasCore) {
      t.diagnostic("herdr-core binary not installed; skipping live isolated daemon sub-check");
      return;
    }

    const client = new HerdrBridgeClient({ url: bridge.url, token: bridge.token });

    const inspectTerminalProxyEnv = async (cwd: string): Promise<Record<string, string>> => {
      const opened = await client.runLocalShell({
        cwd,
        labels: { "deepbot.started": "1", "herdr.space": "sp-e2e" },
      });
      assert.ok(opened?.address, "expected terminal address");
      const marker = `__PROXY_CHECK_${Date.now()}_${Math.random().toString(16).slice(2)}__`;
      const cmd = `printf '${marker}|%s|%s|%s|%s|%s|\\n' "$HTTP_PROXY" "$HTTPS_PROXY" "$ALL_PROXY" "$NO_PROXY" "$NODE_USE_ENV_PROXY"`;
      let sent = false;
      let lastSendError = "";
      for (let attempt = 0; attempt < 25; attempt++) {
        try {
          execFileSync("hc", ["send", "--json", "--", opened.address, cmd], {
            env: coreEnvForTest,
            stdio: "pipe",
            timeout: 5_000,
          });
          sent = true;
          break;
        } catch (err) {
          lastSendError = err instanceof Error ? String((err as { stderr?: Buffer | string }).stderr || err.message) : String(err);
          await new Promise((r) => setTimeout(r, 150));
        }
      }
      assert.equal(sent, true, `hc send should succeed on opened local shell (${opened.address}): ${lastSendError}`);

      let line: string | undefined;
      for (let attempt = 0; attempt < 30; attempt++) {
        const out = execFileSync("hc", ["read", "--lines", "120", "--", opened.address], {
          env: coreEnvForTest,
          encoding: "utf8",
          timeout: 5_000,
        });
        line = out.split(/\r?\n/).find((l) => l.includes(`${marker}|`) && !l.includes("printf"));
        if (line) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(line, `expected proxy env output with marker ${marker}`);
      const payload = line.slice(line.indexOf(`${marker}|`) + marker.length + 1);
      const [HTTP_PROXY = "", HTTPS_PROXY = "", ALL_PROXY = "", NO_PROXY = "", NODE_USE_ENV_PROXY = ""] = payload.split("|");
      return { HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, NO_PROXY, NODE_USE_ENV_PROXY };
    };

    // 1. Proxy ON (port 17891): overrides core's startup port 19999 and preserves loopback + ignore-hosts
    const onEnv = await inspectTerminalProxyEnv(runtimeDir);
    assert.equal(onEnv.HTTP_PROXY, "http://127.0.0.1:17891");
    assert.equal(onEnv.HTTPS_PROXY, "http://127.0.0.1:17891");
    assert.equal(onEnv.ALL_PROXY, "http://127.0.0.1:17891");
    assert.equal(onEnv.NO_PROXY, "localhost,127.0.0.1,192.168.0.0/16,::1");
    assert.equal(onEnv.NODE_USE_ENV_PROXY, "1");

    // 2. Proxy switches to port 27892 without SOCKS (without restarting herdr-core)
    gnomeOutput = GNOME_PROXY_27892_NO_SOCKS;
    const switchedEnv = await inspectTerminalProxyEnv(runtimeDir);
    assert.equal(switchedEnv.HTTP_PROXY, "http://127.0.0.1:27892");
    assert.equal(switchedEnv.HTTPS_PROXY, "http://127.0.0.1:27892");
    assert.equal(switchedEnv.ALL_PROXY, "");
    assert.equal(switchedEnv.NO_PROXY, "10.0.0.0/8,localhost,127.0.0.1,::1");
    assert.equal(switchedEnv.NODE_USE_ENV_PROXY, "1");

    // 3. Proxy turns OFF (without restarting herdr-core): stale proxy vars are completely cleared
    gnomeOutput = GNOME_PROXY_OFF;
    const offEnv = await inspectTerminalProxyEnv(runtimeDir);
    assert.equal(offEnv.HTTP_PROXY, "");
    assert.equal(offEnv.HTTPS_PROXY, "");
    assert.equal(offEnv.ALL_PROXY, "");
    assert.equal(offEnv.NODE_USE_ENV_PROXY, "");
  } finally {
    if (prevSocket === undefined) delete process.env.HC_SOCKET;
    else process.env.HC_SOCKET = prevSocket;
    if (prevSession === undefined) delete process.env.HC_SESSION;
    else process.env.HC_SESSION = prevSession;

    if (bridge) await bridge.close();
    if (coreStarted) {
      try {
        execFileSync("herdr-core", ["server", "stop"], { env: coreEnvForTest, stdio: "pipe", timeout: 5_000 });
      } catch {}
    }
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});
