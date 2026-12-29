import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import {
  VOICE_MAX_MS,
  VOICE_MAX_WAV_BYTES,
  VOICE_MIN_MS,
  silentWav,
  wavDurationMs,
} from "../src/voice-config.ts";
import { VoiceSettings } from "../src/runtime/voice.ts";
import { decodeHostMessage, isAgentMessage } from "../src/wire.ts";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "deepbot-voice-test-"));
}

async function startFakeAsrServer(
  handler: (req: http.IncomingMessage, body: Buffer) => { status: number; json: unknown },
) {
  const requests: { url: string; method: string; headers: http.IncomingHttpHeaders; body: Buffer }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      requests.push({ url: req.url ?? "", method: req.method ?? "", headers: req.headers, body });
      const result = handler(req, body);
      res.writeHead(result.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result.json));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    bailianUrl: `http://127.0.0.1:${addr.port}/compatible-mode/v1`,
    requests,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

test("VoiceSettings persists 0600 voice.json, keeps keys out of summary, preserves keys on blank draft, and recovers from corrupt JSON", () => {
  const dir = makeTempDir();
  try {
    const initial = VoiceSettings.open(dir);
    assert.equal(initial.summary().provider, "");
    assert.equal(initial.summary().providers.xiaomi.hasApiKey, false);

    const saved = initial.save({
      provider: "xiaomi",
      language: "zh",
      providers: {
        xiaomi: { apiKey: "sk-secret-mimo-123", model: "mimo-v2.5-asr", endpoint: "https://api.xiaomimimo.com/v1" },
      },
    });
    assert.equal(saved.provider, "xiaomi");
    assert.equal(saved.language, "zh");
    assert.equal(saved.providers.xiaomi.hasApiKey, true);
    assert.equal(JSON.stringify(saved).includes("sk-secret-mimo-123"), false);

    // File must be 0600 on POSIX.
    const mode = statSync(join(dir, "voice.json")).mode & 0o777;
    assert.equal(mode, 0o600);

    // Reopen and update language/model with omitted/blank apiKey -> original key is preserved.
    const reopened = VoiceSettings.open(dir);
    const updated = reopened.save({
      provider: "xiaomi",
      language: "en",
      providers: { xiaomi: { apiKey: "", model: "mimo-v2.5-asr" } },
    });
    assert.equal(updated.language, "en");
    assert.equal(updated.providers.xiaomi.hasApiKey, true);
    const rawOnDisk = JSON.parse(readFileSync(join(dir, "voice.json"), "utf8"));
    assert.equal(rawOnDisk.providers.xiaomi.apiKey, "sk-secret-mimo-123");

    // Corrupt file falls back cleanly to default without throwing.
    writeFileSync(join(dir, "voice.json"), "{broken json", { mode: 0o600 });
    const recovered = VoiceSettings.open(dir);
    assert.equal(recovered.summary().provider, "");
    assert.equal(recovered.summary().providers.xiaomi.hasApiKey, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VoiceSettings transcribes via MiMo, Bailian, and DeepSeek against local 127.0.0.1 ASR server", async () => {
  const dir = makeTempDir();
  const fake = await startFakeAsrServer((req, body) => {
    if (req.url === "/v1/tools/asr") {
      assert.equal(req.headers.authorization, "Bearer sk-deepseek-key");
      assert.ok(body.includes(Buffer.from("speech.wav")));
      assert.ok(body.includes(Buffer.from("RIFF")));
      return { status: 200, json: { request_id: "r1", text: " 深度求索识别结果 " } };
    }
    const parsed = JSON.parse(body.toString("utf8"));
    if (req.url === "/v1/chat/completions") {
      assert.equal(req.headers["api-key"], "sk-mimo-key");
      assert.equal(parsed.model, "mimo-v2.5-asr");
      assert.deepEqual(parsed.asr_options, { language: "zh" });
      return { status: 200, json: { choices: [{ message: { content: " 小米识别结果 " } }] } };
    }
    if (req.url === "/compatible-mode/v1/chat/completions") {
      assert.equal(req.headers.authorization, "Bearer sk-bailian-key");
      assert.equal(parsed.model, "qwen3-asr-flash");
      return { status: 200, json: { choices: [{ message: { content: [{ type: "text", text: "百炼识别结果" }] } }] } };
    }
    return { status: 404, json: { error: { code: "ModelNotFound" } } };
  });

  try {
    const store = VoiceSettings.open(dir);
    const wav = silentWav(1200);
    assert.equal(wavDurationMs(new Uint8Array(Buffer.from(wav, "base64"))), 1200);

    // 1. MiMo
    store.save({
      provider: "xiaomi",
      language: "zh",
      providers: { xiaomi: { apiKey: "sk-mimo-key", model: "mimo-v2.5-asr", endpoint: fake.baseUrl } },
    });
    const r1 = await store.transcribe(wav, 1200);
    assert.deepEqual(r1, { ok: true, text: "小米识别结果" });

    // 2. Bailian (test without writing to disk first, then save & transcribe)
    const testRes = await store.test({
      provider: "aliyun",
      language: "auto",
      providers: { aliyun: { apiKey: "sk-bailian-key", model: "qwen3-asr-flash", endpoint: fake.bailianUrl } },
    });
    assert.equal(testRes.ok, true);
    assert.match(testRes.message, /阿里云百炼/);
    // `test()` must not overwrite stored provider (`xiaomi`).
    assert.equal(store.summary().provider, "xiaomi");

    store.save({
      provider: "aliyun",
      language: "auto",
      providers: { aliyun: { apiKey: "sk-bailian-key", model: "qwen3-asr-flash", endpoint: fake.bailianUrl } },
    });
    const r2 = await store.transcribe(wav, 1200);
    assert.deepEqual(r2, { ok: true, text: "百炼识别结果" });

    // 3. DeepSeek multipart upload
    store.save({
      provider: "deepseek",
      language: "auto",
      providers: { deepseek: { apiKey: "sk-deepseek-key", endpoint: fake.baseUrl } },
    });
    const r3 = await store.transcribe(wav, 1200);
    assert.deepEqual(r3, { ok: true, text: "深度求索识别结果" });
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VoiceSettings cancels a partial ASR response even after headers arrive", async () => {
  const dir = makeTempDir();
  const controller = new AbortController();
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"text":"');
    const cancel = setTimeout(() => controller.abort(), 100);
    const finish = setTimeout(() => res.end('late"}'), 1000);
    res.on("close", () => { clearTimeout(cancel); clearTimeout(finish); });
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const store = VoiceSettings.open(dir);
    store.save({
      provider: "xiaomi",
      providers: { xiaomi: { apiKey: "fixture", endpoint: `http://127.0.0.1:${addr.port}/v1` } },
    });
    const result = await store.transcribe(silentWav(1000), 1000, controller.signal);
    assert.deepEqual(result, { ok: false, message: "语音识别已取消" });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VoiceSettings rejects oversized ASR responses", async () => {
  const dir = makeTempDir();
  const fake = await startFakeAsrServer(() => ({ status: 200, json: { text: "x".repeat(1024 * 1024) } }));
  try {
    const store = VoiceSettings.open(dir);
    store.save({ provider: "xiaomi", providers: { xiaomi: { apiKey: "fixture", endpoint: fake.baseUrl } } });
    const result = await store.transcribe(silentWav(1000), 1000);
    assert.equal(result.ok, false);
    assert.match(result.message ?? "", /响应过大/);
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VoiceSettings enforces unconfigured, WAV format, duration bounds, 4 MiB cap, and maps HTTP error codes without leaking keys", async () => {
  const dir = makeTempDir();
  let statusToReturn = 401;
  let jsonToReturn: unknown = { error: { code: "InvalidApiKey", message: "bad key" } };
  const fake = await startFakeAsrServer(() => ({ status: statusToReturn, json: jsonToReturn }));

  try {
    const store = VoiceSettings.open(dir);

    // Unconfigured
    const unconf = await store.transcribe(silentWav(1000), 1000);
    assert.equal(unconf.ok, false);
    assert.match(unconf.message ?? "", /配置语音识别/);

    store.save({
      provider: "xiaomi",
      language: "auto",
      providers: { xiaomi: { apiKey: "sk-never-echo-me", model: "mimo-v2.5-asr", endpoint: fake.baseUrl } },
    });

    // Invalid base64 / non-WAV header
    const badBase64 = await store.transcribe("not!valid!base64", 1000);
    assert.equal(badBase64.ok, false);
    assert.match(badBase64.message ?? "", /编码无效/);

    const nonWav = await store.transcribe(Buffer.from("hello world not a wav").toString("base64"), 1000);
    assert.equal(nonWav.ok, false);
    assert.match(nonWav.message ?? "", /WAV/);

    // Too short (< 600ms)
    const shortWav = silentWav(VOICE_MIN_MS - 100);
    const tooShort = await store.transcribe(shortWav, VOICE_MIN_MS - 100);
    assert.equal(tooShort.ok, false);
    assert.match(tooShort.message ?? "", /太短/);

    // Over 4 MiB cap
    const huge = Buffer.alloc(VOICE_MAX_WAV_BYTES + 64);
    huge.write("RIFF", 0);
    huge.write("WAVE", 8);
    const tooBig = await store.transcribe(huge.toString("base64"), VOICE_MAX_MS);
    assert.equal(tooBig.ok, false);
    assert.match(tooBig.message ?? "", /4 MiB/);

    // HTTP 401 / 429 / 413 / 503 error mapping, zero key leakage
    const validWav = silentWav(1000);
    for (const [status, body, expected] of [
      [401, { error: { code: "InvalidApiKey" } }, /API Key 无效/],
      [429, null, /过于频繁/],
      [413, null, /录音过长/],
      [503, null, /503/],
    ] as const) {
      statusToReturn = status;
      jsonToReturn = body;
      const res = await store.transcribe(validWav, 1000);
      assert.equal(res.ok, false);
      assert.match(res.message ?? "", expected);
      assert.equal((res.message ?? "").includes("sk-never-echo-me"), false);
    }
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wire guards accept valid voice commands/events and reject malformed payloads", () => {
  const saveCmd = decodeHostMessage({
    type: "voice.config.save",
    requestId: "r-save",
    config: { provider: "xiaomi", language: "zh", providers: { xiaomi: { apiKey: "k" } } },
  });
  assert.equal(saveCmd.type, "voice.config.save");

  const transcribeCmd = decodeHostMessage({
    type: "voice.transcribe",
    requestId: "r-tx",
    wavBase64: silentWav(1000),
    durationMs: 1000,
  });
  assert.equal(transcribeCmd.type, "voice.transcribe");

  assert.throws(() => decodeHostMessage({
    type: "voice.transcribe",
    requestId: "r-bad",
    wavBase64: "abc",
    durationMs: -5,
  }));

  assert.equal(isAgentMessage({ type: "voice.result", requestId: "r1", ok: true, message: "ok", seq: 1 }), true);
  assert.equal(isAgentMessage({ type: "voice.transcribed", requestId: "r2", ok: true, text: "你好", seq: 2 }), true);
  assert.equal(isAgentMessage({ type: "voice.transcribed", requestId: "r3", ok: false, message: "失败", seq: 3 }), true);

  const localSaveCmd = decodeHostMessage({
    type: "voice.config.save",
    requestId: "r-local-save",
    config: {
      provider: "local",
      language: "auto",
      local: { modelPath: "/home/user/.local/share/com.voicespace.desktop/models/SenseVoiceSmall-Q8_0.gguf" },
    },
  });
  assert.equal(localSaveCmd.type, "voice.config.save");
});

test("VoiceSettings persists local offline model path, preserves cloud keys on switch, and rejects invalid local paths", async () => {
  const dir = makeTempDir();
  try {
    const store = VoiceSettings.open(dir);
    // First configure a cloud provider key.
    store.save({
      provider: "xiaomi",
      language: "zh",
      providers: { xiaomi: { apiKey: "sk-keep-cloud-key" } },
    });

    // Empty local model path is rejected.
    assert.throws(
      () => store.save({ provider: "local", language: "auto", local: { modelPath: "   " } }),
      /选择本地语音模型路径/,
    );
    // NUL byte in path is rejected.
    assert.throws(
      () => store.save({ provider: "local", local: { modelPath: "/tmp/a\0b.gguf" } }),
      /无效字符/,
    );

    // Save valid local model path.
    const modelPath = "/home/user/.local/share/com.voicespace.desktop/models/SenseVoiceSmall-Q8_0.gguf";
    const summary = store.save({
      provider: "local",
      language: "zh",
      local: { modelPath: `  ${modelPath}  ` },
    });
    assert.equal(summary.provider, "local");
    assert.equal(summary.language, "zh");
    assert.equal(summary.local?.modelPath, modelPath);
    assert.equal(summary.providers.xiaomi.hasApiKey, true);
    assert.equal(JSON.stringify(summary).includes("sk-keep-cloud-key"), false);

    // Reopen from disk -> local path and cloud key both preserved.
    const reopened = VoiceSettings.open(dir);
    assert.equal(reopened.summary().provider, "local");
    assert.equal(reopened.summary().local?.modelPath, modelPath);
    assert.equal(reopened.summary().providers.xiaomi.hasApiKey, true);

    // Sidecar cloud transcribe/test guards reject local provider instead of making any network request.
    const testRes = await reopened.test({ provider: "local", local: { modelPath } });
    assert.equal(testRes.ok, false);
    assert.match(testRes.message, /桌面端本地引擎/);
    const txRes = await reopened.transcribe(silentWav(1000), 1000);
    assert.equal(txRes.ok, false);
    assert.match(txRes.message ?? "", /桌面端本地引擎/);

    // Switching back to cloud preserves saved local path and cloud key.
    const backCloud = reopened.save({ provider: "xiaomi", language: "auto" });
    assert.equal(backCloud.provider, "xiaomi");
    assert.equal(backCloud.providers.xiaomi.hasApiKey, true);
    assert.equal(backCloud.local?.modelPath, modelPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sidecar main.ts accepts >1 MB voice.transcribe up to 4 MiB WAV while keeping 1 MB cap for regular commands", async () => {
  const root = makeTempDir();
  const dataDir = join(root, "data");
  const homeDir = join(root, "home");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const fake = await startFakeAsrServer((req, body) => {
    if (req.url === "/v1/chat/completions") {
      const parsed = JSON.parse(body.toString("utf8"));
      const dataUrl: string = parsed?.messages?.[0]?.content?.[0]?.input_audio?.data ?? "";
      const b64 = dataUrl.replace(/^data:audio\/wav;base64,/, "");
      const wavBytes = Buffer.from(b64, "base64");
      const ms = wavDurationMs(new Uint8Array(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength));
      return { status: 200, json: { choices: [{ message: { content: `识别成功:${ms}ms:${wavBytes.byteLength}` } }] } };
    }
    return { status: 404, json: { error: { code: "NotFound" } } };
  });

  const mainPath = resolve(import.meta.dirname, "../src/main.ts");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("DEEPBOT_")) delete env[key];
  Object.assign(env, {
    HOME: homeDir,
    XDG_CONFIG_HOME: homeDir,
    DEEPBOT_DATA_DIR: dataDir,
    DEEPBOT_PROVIDER: "openai",
    DEEPBOT_API: "openai-completions",
    DEEPBOT_MODEL: "test-model",
    DEEPBOT_BASE_URL: fake.baseUrl,
    DEEPBOT_API_KEY: "sk-test-model",
  });

  const child = spawn(process.execPath, [mainPath], {
    cwd: resolve(import.meta.dirname, "../../.."),
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });

  const events: Record<string, unknown>[] = [];
  const waiters: { match: (e: Record<string, unknown>) => boolean; resolve: (e: Record<string, unknown>) => void }[] = [];
  createInterface({ input: child.stdout }).on("line", line => {
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      events.push(ev);
      for (const w of [...waiters]) {
        if (w.match(ev)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(ev);
        }
      }
    } catch {}
  });

  const waitFor = (match: (e: Record<string, unknown>) => boolean, label: string, timeoutMs = 15_000) => {
    const existing = events.find(match);
    if (existing) return Promise.resolve(existing);
    return new Promise<Record<string, unknown>>((resolveEv, rejectEv) => {
      const waiter = {
        match,
        resolve: (e: Record<string, unknown>) => {
          clearTimeout(timer);
          resolveEv(e);
        },
      };
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(waiter);
        if (idx >= 0) waiters.splice(idx, 1);
        rejectEv(new Error(`timeout waiting for ${label}; stderr=${stderr.slice(-1000)}`));
      }, timeoutMs);
      waiters.push(waiter);
    });
  };

  const send = (cmd: Record<string, unknown>) => {
    child.stdin.write(JSON.stringify(cmd) + "\n");
  };

  try {
    await waitFor(e => e.type === "ready" || e.type === "fatal", "ready");
    assert.equal(events.some(e => e.type === "fatal"), false, stderr);

    send({
      type: "voice.config.save",
      requestId: "cfg-1",
      config: {
        provider: "xiaomi",
        language: "zh",
        providers: { xiaomi: { apiKey: "sk-mimo-long", model: "mimo-v2.5-asr", endpoint: fake.baseUrl } },
      },
    });
    const cfgRes = await waitFor(e => e.requestId === "cfg-1" && e.type === "voice.result", "voice.config.save");
    assert.equal(cfgRes.ok, true);

    // 1. Short recording (< 1 MB) continues to work.
    const shortWav = silentWav(1200);
    assert.ok(shortWav.length < 1024 * 1024);
    send({ type: "voice.transcribe", requestId: "tx-short", wavBase64: shortWav, durationMs: 1200 });
    const shortRes = await waitFor(
      e => e.requestId === "tx-short" && (e.type === "voice.transcribed" || e.type === "error"),
      "short voice.transcribe",
    );
    assert.equal(shortRes.type, "voice.transcribed");
    assert.equal(shortRes.ok, true);
    assert.match(String(shortRes.text), /^识别成功:1200ms:/);

    // 2. Full 60s recording (~1.83 MiB raw WAV, ~2.44 MiB base64, well over 1 MB) must succeed.
    const longWav = silentWav(VOICE_MAX_MS);
    assert.ok(longWav.length > 2 * 1024 * 1024, "60s WAV base64 must exceed 2 MiB");
    send({ type: "voice.transcribe", requestId: "tx-long", wavBase64: longWav, durationMs: VOICE_MAX_MS });
    const longRes = await waitFor(
      e => e.requestId === "tx-long" && (e.type === "voice.transcribed" || e.type === "error"),
      "60s voice.transcribe",
    );
    assert.equal(longRes.type, "voice.transcribed", `unexpected response: ${JSON.stringify(longRes)}`);
    assert.equal(longRes.ok, true);
    assert.equal(longRes.text, `识别成功:60000ms:${44 + 16000 * 2 * 60}`);

    // 3. Oversized voice (> 4 MiB WAV) is still rejected with the 4 MiB limit error, not "命令超过 1 MB".
    const overVoiceLimit = Buffer.alloc(VOICE_MAX_WAV_BYTES + 512 * 1024);
    overVoiceLimit.write("RIFF", 0);
    overVoiceLimit.write("WAVE", 8);
    send({
      type: "voice.transcribe",
      requestId: "tx-too-big",
      wavBase64: overVoiceLimit.toString("base64"),
      durationMs: VOICE_MAX_MS,
    });
    const overVoiceRes = await waitFor(
      e => e.requestId === "tx-too-big" && (e.type === "voice.transcribed" || e.type === "error"),
      "oversized voice.transcribe",
    );
    assert.match(String(overVoiceRes.message ?? ""), /4 MiB/);
    assert.doesNotMatch(String(overVoiceRes.message ?? ""), /1 MB/);

    // 4. Ordinary non-audio commands over 1 MB must still be blocked by the 1 MB safety limit.
    send({
      type: "message.send",
      requestId: "msg-too-big",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "a".repeat(1024 * 1024 + 1024),
    });
    const oversizedCmdRes = await waitFor(
      e => e.requestId === "msg-too-big" && e.type === "error",
      "oversized message.send",
    );
    assert.equal(oversizedCmdRes.message, "命令超过 1 MB");

    // 5. Sidecar remains healthy after rejecting oversized commands.
    send({ type: "voice.transcribe", requestId: "tx-after", wavBase64: shortWav, durationMs: 1200 });
    const afterRes = await waitFor(
      e => e.requestId === "tx-after" && (e.type === "voice.transcribed" || e.type === "error"),
      "post-error voice.transcribe",
    );
    assert.equal(afterRes.type, "voice.transcribed");
    assert.equal(afterRes.ok, true);
  } finally {
    child.stdin.end();
    await new Promise<void>(resolveExit => {
      if (child.exitCode !== null) { resolveExit(); return; }
      const killer = setTimeout(() => child.kill("SIGTERM"), 5000);
      child.once("exit", () => { clearTimeout(killer); resolveExit(); });
    });
    await fake.close();
    rmSync(root, { recursive: true, force: true });
  }
});
