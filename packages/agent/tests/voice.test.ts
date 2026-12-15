import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  VOICE_MAX_MS,
  VOICE_MAX_WAV_BYTES,
  VOICE_MIN_MS,
  silentWav,
  wavDurationMs,
} from "../../../apps/shared/voice-config.ts";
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
