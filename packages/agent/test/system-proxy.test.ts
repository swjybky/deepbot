import assert from "node:assert/strict";
import * as http from "node:http";
import { test } from "node:test";
import { buildAgyEnv } from "../src/runtime/agy-cli.ts";
import {
  applyProxyEnv,
  detectSystemProxy,
  mergeNoProxy,
  parseGnomeSystemProxy,
  parseMacScutilProxy,
  parseWindowsRegProxy,
  resetSystemProxyCacheForTest,
  resolveEffectiveProxyEnv,
  syncGlobalProxyFromEnv,
} from "../src/runtime/system-proxy.ts";

test("parseGnomeSystemProxy handles manual mode with use-same-proxy and http.enabled=false", () => {
  const output = [
    "org.gnome.system.proxy autoconfig-url 'http://127.0.0.1:36179/commands/pac'",
    "org.gnome.system.proxy ignore-hosts ['localhost', '127.0.0.1', '192.168.0.0/16', '::1']",
    "org.gnome.system.proxy mode 'manual'",
    "org.gnome.system.proxy use-same-proxy true",
    "org.gnome.system.proxy.http enabled false",
    "org.gnome.system.proxy.http host '127.0.0.1'",
    "org.gnome.system.proxy.http port 17891",
    "org.gnome.system.proxy.http use-authentication false",
    "org.gnome.system.proxy.https host '127.0.0.1'",
    "org.gnome.system.proxy.https port 17891",
    "org.gnome.system.proxy.socks host '127.0.0.1'",
    "org.gnome.system.proxy.socks port 17891",
  ].join("\n");

  assert.deepEqual(parseGnomeSystemProxy(output), {
    httpProxy: "http://127.0.0.1:17891",
    httpsProxy: "http://127.0.0.1:17891",
    allProxy: "http://127.0.0.1:17891",
    noProxy: ["localhost", "127.0.0.1", "192.168.0.0/16", "::1"],
  });

  // mode=none yields undefined even if stale host/port entries remain
  assert.equal(
    parseGnomeSystemProxy(output.replace("mode 'manual'", "mode 'none'")),
    undefined,
  );
});

test("parseGnomeSystemProxy handles distinct http/https/socks endpoints", () => {
  const output = [
    "org.gnome.system.proxy mode 'manual'",
    "org.gnome.system.proxy use-same-proxy false",
    "org.gnome.system.proxy ignore-hosts @as []",
    "org.gnome.system.proxy.http host 'proxy.local'",
    "org.gnome.system.proxy.http port 8080",
    "org.gnome.system.proxy.https host 'secure-proxy.local'",
    "org.gnome.system.proxy.https port 8443",
    "org.gnome.system.proxy.socks host 'socks.local'",
    "org.gnome.system.proxy.socks port 1080",
  ].join("\n");

  assert.deepEqual(parseGnomeSystemProxy(output), {
    httpProxy: "http://proxy.local:8080",
    httpsProxy: "http://secure-proxy.local:8443",
    allProxy: "socks5://socks.local:1080",
  });
});

test("parseMacScutilProxy parses enabled HTTP/HTTPS/SOCKS proxies and ExceptionsList", () => {
  const output = `
<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
}`;

  assert.deepEqual(parseMacScutilProxy(output), {
    httpProxy: "http://127.0.0.1:7890",
    httpsProxy: "http://127.0.0.1:7890",
    allProxy: "socks5://127.0.0.1:7891",
    noProxy: ["*.local", "169.254/16"],
  });

  assert.equal(parseMacScutilProxy("<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n}"), undefined);
});

test("parseWindowsRegProxy parses single and per-protocol ProxyServer plus ProxyOverride", () => {
  const single = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
    ProxyOverride    REG_SZ    *.corp.local;<local>
`;
  assert.deepEqual(parseWindowsRegProxy(single), {
    httpProxy: "http://127.0.0.1:7890",
    httpsProxy: "http://127.0.0.1:7890",
    allProxy: "http://127.0.0.1:7890",
    noProxy: ["*.corp.local"],
  });

  const split = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:8080;https=127.0.0.1:8443;socks=127.0.0.1:1080
`;
  assert.deepEqual(parseWindowsRegProxy(split), {
    httpProxy: "http://127.0.0.1:8080",
    httpsProxy: "http://127.0.0.1:8443",
    allProxy: "socks5://127.0.0.1:1080",
  });

  assert.equal(parseWindowsRegProxy("    ProxyEnable    REG_DWORD    0x0\n    ProxyServer    REG_SZ    127.0.0.1:7890"), undefined);
});

test("resolveEffectiveProxyEnv prioritizes explicit env vars, falls back to OS proxy dynamically, and guarantees loopback exclusion", () => {
  resetSystemProxyCacheForTest();
  let calls = 0;
  const gnomeEnabled = [
    "org.gnome.system.proxy mode 'manual'",
    "org.gnome.system.proxy use-same-proxy true",
    "org.gnome.system.proxy ignore-hosts ['10.0.0.0/8']",
    "org.gnome.system.proxy.http host '127.0.0.1'",
    "org.gnome.system.proxy.http port 17891",
  ].join("\n");

  // 1. Explicit env wins without invoking OS probe; loopback NO_PROXY and NODE_USE_ENV_PROXY=1 are injected.
  const explicit = resolveEffectiveProxyEnv(
    { HTTPS_PROXY: "http://10.0.0.2:3128", NO_PROXY: "internal.corp" },
    {
      platform: "linux",
      exec: () => {
        calls += 1;
        return gnomeEnabled;
      },
    },
  );
  assert.equal(calls, 0);
  assert.equal(explicit.HTTPS_PROXY, "http://10.0.0.2:3128");
  assert.equal(explicit.NODE_USE_ENV_PROXY, "1");
  assert.equal(explicit.NO_PROXY, "internal.corp,localhost,127.0.0.1,::1");
  assert.equal(explicit.no_proxy, "internal.corp,localhost,127.0.0.1,::1");

  // 2. Fallback to OS proxy when explicit env is absent (desktop icon launch).
  const fallback = resolveEffectiveProxyEnv(
    { HOME: "/tmp/home" },
    {
      platform: "linux",
      exec: () => {
        calls += 1;
        return gnomeEnabled;
      },
    },
  );
  assert.equal(calls, 1);
  assert.equal(fallback.HTTP_PROXY, "http://127.0.0.1:17891");
  assert.equal(fallback.http_proxy, "http://127.0.0.1:17891");
  assert.equal(fallback.HTTPS_PROXY, "http://127.0.0.1:17891");
  assert.equal(fallback.https_proxy, "http://127.0.0.1:17891");
  assert.equal(fallback.ALL_PROXY, "http://127.0.0.1:17891");
  assert.equal(fallback.NODE_USE_ENV_PROXY, "1");
  assert.equal(fallback.NO_PROXY, "10.0.0.0/8,localhost,127.0.0.1,::1");

  // 3. Runtime dynamic disable: when OS proxy turns off, fallback env clears proxy cleanly.
  const disabled = resolveEffectiveProxyEnv(
    { HOME: "/tmp/home" },
    {
      platform: "linux",
      exec: () => "org.gnome.system.proxy mode 'none'\n",
    },
  );
  assert.equal(disabled.HTTP_PROXY, undefined);
  assert.equal(disabled.HTTPS_PROXY, undefined);
  assert.equal(disabled.NODE_USE_ENV_PROXY, undefined);

  // 4. Respects explicit NODE_USE_ENV_PROXY=0 and DEEPBOT_DISABLE_SYSTEM_PROXY=1.
  const optedOut = applyProxyEnv({ HTTP_PROXY: "http://127.0.0.1:9999", NODE_USE_ENV_PROXY: "0" });
  assert.equal(optedOut.NODE_USE_ENV_PROXY, "0");
  assert.equal(mergeNoProxy(optedOut.NO_PROXY), "localhost,127.0.0.1,::1");
  assert.equal(
    detectSystemProxy({
      platform: "linux",
      env: { DEEPBOT_DISABLE_SYSTEM_PROXY: "1" },
      exec: () => gnomeEnabled,
    }),
    undefined,
  );
});

test("buildAgyEnv forwards proxy, TLS CA, desktop bus, and Codex path vars with loopback NO_PROXY", () => {
  const env = buildAgyEnv({
    PATH: "/usr/bin",
    HOME: "/tmp/home",
    HTTPS_PROXY: "http://127.0.0.1:17891",
    SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
    SSL_CERT_DIR: "/etc/ssl/certs",
    NODE_EXTRA_CA_CERTS: "/tmp/extra-ca.pem",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    XDG_RUNTIME_DIR: "/run/user/1000",
    CODEX_PATH: "/usr/local/bin/codex",
    SECRET_TOKEN: "must-not-leak",
  });

  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:17891");
  assert.equal(env.NODE_USE_ENV_PROXY, "1");
  assert.equal(env.NO_PROXY, "localhost,127.0.0.1,::1");
  assert.equal(env.no_proxy, "localhost,127.0.0.1,::1");
  assert.equal(env.SSL_CERT_FILE, "/etc/ssl/certs/ca-certificates.crt");
  assert.equal(env.SSL_CERT_DIR, "/etc/ssl/certs");
  assert.equal(env.NODE_EXTRA_CA_CERTS, "/tmp/extra-ca.pem");
  assert.equal(env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/user/1000/bus");
  assert.equal(env.XDG_RUNTIME_DIR, "/run/user/1000");
  assert.equal(env.CODEX_PATH, "/usr/local/bin/codex");
  assert.equal(env.SECRET_TOKEN, undefined);

  // Without proxy vars, NODE_USE_ENV_PROXY and NO_PROXY are not artificially injected.
  const noProxyEnv = buildAgyEnv({ PATH: "/usr/bin", HOME: "/tmp/home" });
  assert.equal(noProxyEnv.NODE_USE_ENV_PROXY, undefined);
  assert.equal(noProxyEnv.NO_PROXY, undefined);
});

test("syncGlobalProxyFromEnv keeps loopback traffic bypassing an unreachable proxy", async () => {
  resetSystemProxyCacheForTest();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("loopback-direct");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  try {
    const effective = applyProxyEnv({
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
    });
    syncGlobalProxyFromEnv(effective);
    const response = await fetch(`http://127.0.0.1:${address.port}/`);
    assert.equal(await response.text(), "loopback-direct");
  } finally {
    resetSystemProxyCacheForTest();
    server.close();
  }
});
