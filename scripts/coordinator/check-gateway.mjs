import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request } from "node:https";

const [origin, release] = process.argv.slice(2);
const base = new URL(origin);
assert(base.protocol === "https:" && !base.username && !base.password && base.pathname === "/" &&
  !base.search && !base.hash && release, "用法：node check-gateway.mjs https://现有中继域名 目标版本");

async function endpoint(path, method, status, check) {
  const response = await fetch(new URL(path, base), {
    method, redirect: "error", signal: AbortSignal.timeout(8000),
    ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: "{}" } : {}),
  });
  assert.equal(response.status, status, path + " HTTP " + response.status);
  assert(check(await response.json()), path + " 返回的版本或业务码不符");
  console.log(method, path, status);
}

function upgradeRoute(path) {
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, base), {
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64") },
      signal: AbortSignal.timeout(8000),
    }, res => {
      res.resume();
      if (res.statusCode !== 401 && res.statusCode !== 403) {
        reject(new Error(path + " 未带票据应答 401/403，实际 " + res.statusCode));
        return;
      }
      console.log("Upgrade", path, res.statusCode, "未带票据");
      resolve();
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      reject(new Error(path + " 意外接受了无票据连接"));
    });
    req.on("error", reject);
    req.end();
  });
}

await endpoint("/health", "GET", 200, r => r.ok && r.releaseVersion === release && r.version === 1);
await endpoint("/api/v1/auth/challenge", "POST", 400, r => r.code === "MISSING_FIELD");
await endpoint("/api/v1/ws-ticket", "POST", 401, r => r.code === "UNAUTHORIZED");
for (const lane of ["control", "bulk"]) await upgradeRoute("/ws/v1/" + lane);
