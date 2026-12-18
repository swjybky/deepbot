import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { readMobileAppSource } from "./app-source.mjs";
import { fileURLToPath } from "node:url";
import {
  asrErrorMessage, buildAsrRequest, defaultVoiceConfig, isVoiceCancelSlide, joinTranscript, normalizeVoiceConfig,
  parseAsrResponse, recorderErrorMessage, silentWav, validateEndpoint, VOICE_CANCEL_SLIDE_PT, VOICE_MAX_MS, voiceReady,
  wavDurationMs,
} from "../ui/voice-config.ts";

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const configured = (provider, patch = {}) => {
  const c = defaultVoiceConfig();
  c.provider = provider;
  c.providers[provider] = { ...c.providers[provider], apiKey: "sk-test", ...patch };
  return c;
};

test("voice settings preserve service details and ignore the legacy sending preference", () => {
  const empty = normalizeVoiceConfig(null);
  assert.deepEqual({ provider: empty.provider, language: empty.language }, { provider: "", language: "auto" });
  assert.equal(voiceReady(empty), false);
  assert.equal(empty.providers.xiaomi.model, "mimo-v2.5-asr");
  assert.equal(empty.providers.aliyun.endpoint, "https://dashscope.aliyuncs.com/compatible-mode/v1");
  const odd = normalizeVoiceConfig({ provider: "baidu", sendMode: "later", language: "fr", providers: { aliyun: { apiKey: 7, model: " ", endpoint: "" } } });
  assert.equal(odd.provider, ""); assert.equal(odd.language, "auto");
  assert.deepEqual(odd.providers.aliyun, defaultVoiceConfig().providers.aliyun);
  for (const sendMode of ["direct", "confirm"]) {
    const saved = { provider: "aliyun", language: "zh", providers: { aliyun: { apiKey: "k", model: "qwen3-asr-flash-2025-09-08" } } };
    const kept = normalizeVoiceConfig({ ...saved, sendMode });
    assert.equal("sendMode" in kept, false);
    assert.equal(voiceReady(kept), true);
    assert.equal(kept.providers.aliyun.model, saved.providers.aliyun.model);
    assert.equal(kept.language, saved.language);
    assert.equal(kept.providers.xiaomi.apiKey, "");
  }
});

test("Xiaomi MiMo and Bailian requests follow each official OpenAI-compatible format", () => {
  const xiaomi = buildAsrRequest(configured("xiaomi"), "QUJD");
  assert.equal(xiaomi.url, "https://api.xiaomimimo.com/v1/chat/completions");
  assert.deepEqual(xiaomi.headers, { "Content-Type": "application/json", "api-key": "sk-test" });
  assert.deepEqual(JSON.parse(xiaomi.body), {
    model: "mimo-v2.5-asr", stream: false, asr_options: { language: "auto" },
    messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "data:audio/wav;base64,QUJD" } }] }],
  });
  const zh = configured("aliyun", { endpoint: "https://ws-1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/" });
  const aliyun = buildAsrRequest(zh, "QUJD");
  assert.equal(aliyun.url, "https://ws-1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions");
  assert.equal(aliyun.headers.Authorization, "Bearer sk-test");
  assert.equal("asr_options" in JSON.parse(aliyun.body), false);
  zh.language = "zh";
  assert.deepEqual(JSON.parse(buildAsrRequest(zh, "QUJD").body).asr_options, { language: "zh" });
  assert.throws(() => buildAsrRequest(defaultVoiceConfig(), "x"), /配置语音识别/);
  assert.throws(() => buildAsrRequest(configured("xiaomi", { apiKey: "" }), "x"), /API Key/);
});

test("DeepSeek uploads the WAV to /tools/asr with no model or language and reads its text", async () => {
  const c = configured("deepseek");
  c.language = "zh";
  assert.equal(c.providers.deepseek.model, "");
  assert.equal(voiceReady(c), true);
  const r = buildAsrRequest(c, "QUJD");
  assert.equal(r.url, "https://api.deepseek.com/v1/tools/asr");
  assert.deepEqual(r.headers, { Authorization: "Bearer sk-test" });
  assert.deepEqual([...r.body.keys()], ["file"]);
  const file = r.body.get("file");
  assert.equal(file.name, "speech.wav");
  assert.equal(file.type, "audio/wav");
  assert.equal(await file.text(), "ABC");
  assert.equal(buildAsrRequest(configured("deepseek", { endpoint: "https://api.deepseek.com/v1/tools/asr" }), "QUJD").url, r.url);
  assert.equal(parseAsrResponse({ request_id: "r", text: " 今天天气怎么样 ", duration_ms: 3200 }), "今天天气怎么样");
  assert.equal(normalizeVoiceConfig({ provider: "deepseek", providers: { deepseek: { apiKey: "k" } } }).provider, "deepseek");
  const nsh = JSON.parse(readFileSync(join(mobileDir, "nsh.json"), "utf8"));
  assert.ok(nsh.capabilities.network.http.some(rule => rule.host === "*" && rule.methods?.includes("POST") && rule.paths?.includes("/v1/tools/asr")));
});

test("service addresses are HTTPS roots nsh.json grants; plain HTTP only reaches this device", () => {
  assert.equal(validateEndpoint(" https://api.xiaomimimo.com/v1/chat/completions "), "https://api.xiaomimimo.com/v1");
  assert.equal(validateEndpoint("http://127.0.0.1:29891/v1"), "http://127.0.0.1:29891/v1");
  assert.throws(() => validateEndpoint("http://api.xiaomimimo.com/v1"), /HTTPS/);
  assert.throws(() => validateEndpoint("http://localhost:9/v1"), /HTTPS/);
  assert.throws(() => validateEndpoint("https://api.xiaomimimo.com/v2"), /\/v1/);
  assert.throws(() => validateEndpoint("https://u:p@api.xiaomimimo.com/v1"), /账号/);
  assert.throws(() => validateEndpoint("not a url"), /格式/);
  const nsh = JSON.parse(readFileSync(join(mobileDir, "nsh.json"), "utf8"));
  const posts = nsh.capabilities.network.http.filter(r => r.methods?.includes("POST")).flatMap(r => r.paths ?? []);
  for (const root of ["/v1", "/compatible-mode/v1"]) assert.ok(posts.includes(root + "/chat/completions"), root);
});

test("transcripts and failures read in the user's words without echoing the key", () => {
  assert.equal(parseAsrResponse({ choices: [{ message: { content: " 你好 " } }] }), "你好");
  assert.equal(parseAsrResponse({ choices: [{ message: { content: [{ type: "text", text: "a" }, "b"] } }] }), "ab");
  assert.throws(() => parseAsrResponse({}), /无法读取/);
  // Bodies are the live answers of both services to an invalid key (2026-11-29).
  assert.match(asrErrorMessage(401, { error: { message: "Invalid API Key", code: "401", type: "invalid_key" } }), /API Key 无效/);
  assert.match(asrErrorMessage(401, { error: { code: "invalid_api_key", type: "invalid_request_error" } }), /API Key 无效/);
  assert.match(asrErrorMessage(429, null), /过于频繁/);
  assert.match(asrErrorMessage(503, null), /503/);
  assert.equal(asrErrorMessage(400, { error: { message: "audio too short" } }), "识别失败（400）：audio too short");
  assert.equal(joinTranscript("", "你好"), "你好");
  assert.equal(joinTranscript("草稿 ", "你好"), "草稿你好");
  assert.equal(joinTranscript("hello", "world"), "hello world");
  assert.match(recorderErrorMessage("blocked"), /系统设置/);
  assert.match(recorderErrorMessage("not-allowed"), /麦克风权限/);
  assert.match(recorderErrorMessage("anything"), /录音失败/);
  assert.equal(isVoiceCancelSlide(600, 600), false);
  assert.equal(isVoiceCancelSlide(600, 600 - (VOICE_CANCEL_SLIDE_PT - 1)), false);
  assert.equal(isVoiceCancelSlide(600, 600 - VOICE_CANCEL_SLIDE_PT), true);
  assert.equal(isVoiceCancelSlide(600, 640), false);
  assert.equal(isVoiceCancelSlide(Number.NaN, 500), false);
});

test("WAV durations read from the header the Android recorder writes", () => {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.write("WAVE", 8); header.writeUInt32LE(32000, 28); header.writeUInt32LE(48000, 40);
  assert.equal(wavDurationMs(new Uint8Array(header)), 1500);
  assert.equal(wavDurationMs(new Uint8Array(10)), 0);
});

test("60s WAV (>1 MB raw and >2 MiB base64) builds complete MiMo JSON and DeepSeek upload requests on mobile", async () => {
  const wav60s = silentWav(VOICE_MAX_MS);
  const expectedBytes = 44 + 16000 * 2 * (VOICE_MAX_MS / 1000);
  assert.ok(wav60s.length > 2 * 1024 * 1024);

  const mimo = buildAsrRequest(configured("xiaomi"), wav60s);
  assert.equal(JSON.parse(mimo.body).messages[0].content[0].input_audio.data, "data:audio/wav;base64," + wav60s);

  const deepseek = buildAsrRequest(configured("deepseek"), wav60s);
  const uploaded = deepseek.body.get("file");
  assert.equal(uploaded.size, expectedBytes);
  assert.equal(wavDurationMs(new Uint8Array(await uploaded.arrayBuffer())), VOICE_MAX_MS);
});

test("voice input is wired end to end and keys stay out of logs", () => {
  const app = readMobileAppSource(mobileDir);
  const java = readFileSync(join(mobileDir, "android-host/java/app/deepbot/mobile/VoiceRecorder.java"), "utf8");
  const activity = readFileSync(join(mobileDir, "android-host/java/app/deepbot/mobile/MainActivity.java"), "utf8");
  const manifest = readFileSync(join(mobileDir, "android-host/AndroidManifest.xml"), "utf8");
  const nsh = JSON.parse(readFileSync(join(mobileDir, "nsh.json"), "utf8"));
  for (const id of ["mobile-voice-mode", "mobile-voice-hold", "mobile-voice-tap", "mobile-voice-bar", "mobile-voice-hint", "mobile-voice-cancel", "mobile-voice-recording-cancel", "mobile-voice-settings", "mobile-voice-save", "mobile-voice-test"])
    assert.match(app, new RegExp(`testID="${id}"`), id);
  for (const prop of ["onStartShouldSetResponder", "onResponderGrant", "onResponderMove", "onResponderRelease", "onResponderTerminate"])
    assert.match(app, new RegExp(`\\b${prop}=`), prop);
  assert.doesNotMatch(app, /发送方式|mobile-voice-send-mode/);
  assert.match(app, /<TopBar title="我的设置"\/>/);
  assert.match(app, /accessibilityLabel="我的设置"/);
  for (const name of ["voice.start", "voice.stop", "voice.cancel", "voice.settings"]) {
    assert.ok(nsh.capabilities.host.includes(name), name);
    assert.match(activity, new RegExp(`\\\\"${name.replace(".", "\\.")}\\\\"`), name);
    assert.match(java, new RegExp(`"${name.replace(".", "\\.")}"`), name);
  }
  assert.match(manifest, /android\.permission\.RECORD_AUDIO/);
  assert.match(readFileSync(join(mobileDir, "android-host/java/app/deepbot/mobile/Vault.java"), "utf8"), /name\.equals\("voice"\)/);
  for (const file of ["ui/voice.ts", "ui/voice-config.ts"]) assert.doesNotMatch(readFileSync(join(mobileDir, file), "utf8"), /console\./, file);
  assert.doesNotMatch(java, /\bLog\.|printStackTrace|FileOutputStream/);
});
