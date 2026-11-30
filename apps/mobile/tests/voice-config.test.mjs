import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  asrErrorMessage, buildAsrRequest, defaultVoiceConfig, isVoiceCancelSlide, joinTranscript, normalizeVoiceConfig,
  parseAsrResponse, recorderErrorMessage, validateEndpoint, VOICE_CANCEL_SLIDE_PT, voiceDelivery, voiceReady,
  wavDurationMs,
} from "../ui/voice-config.ts";

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const configured = (provider, patch = {}) => {
  const c = defaultVoiceConfig();
  c.provider = provider;
  c.providers[provider] = { ...c.providers[provider], apiKey: "sk-test", ...patch };
  return c;
};

test("voice settings default to unconfigured confirm sending and survive missing or damaged vault data", () => {
  const empty = normalizeVoiceConfig(null);
  assert.deepEqual({ provider: empty.provider, sendMode: empty.sendMode, language: empty.language }, { provider: "", sendMode: "confirm", language: "auto" });
  assert.equal(voiceReady(empty), false);
  assert.equal(empty.providers.xiaomi.model, "mimo-v2.5-asr");
  assert.equal(empty.providers.aliyun.endpoint, "https://dashscope.aliyuncs.com/compatible-mode/v1");
  const odd = normalizeVoiceConfig({ provider: "baidu", sendMode: "later", language: "fr", providers: { aliyun: { apiKey: 7, model: " ", endpoint: "" } } });
  assert.equal(odd.provider, ""); assert.equal(odd.sendMode, "confirm"); assert.equal(odd.language, "auto");
  assert.deepEqual(odd.providers.aliyun, defaultVoiceConfig().providers.aliyun);
  const kept = normalizeVoiceConfig({ provider: "aliyun", sendMode: "direct", providers: { aliyun: { apiKey: "k", model: "qwen3-asr-flash-2025-09-08" } } });
  assert.equal(voiceReady(kept), true);
  assert.equal(kept.providers.aliyun.model, "qwen3-asr-flash-2025-09-08");
  assert.equal(kept.providers.xiaomi.apiKey, "");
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

test("transcripts, failures and delivery read in the user's words without echoing the key", () => {
  assert.equal(parseAsrResponse({ choices: [{ message: { content: " 你好 " } }] }), "你好");
  assert.equal(parseAsrResponse({ choices: [{ message: { content: [{ type: "text", text: "a" }, "b"] } }] }), "ab");
  assert.throws(() => parseAsrResponse({}), /无法读取/);
  // Bodies are the live answers of both services to an invalid key (2026-11-29).
  assert.match(asrErrorMessage(401, { error: { message: "Invalid API Key", code: "401", type: "invalid_key" } }), /API Key 无效/);
  assert.match(asrErrorMessage(401, { error: { code: "invalid_api_key", type: "invalid_request_error" } }), /API Key 无效/);
  assert.match(asrErrorMessage(429, null), /过于频繁/);
  assert.match(asrErrorMessage(503, null), /503/);
  assert.equal(asrErrorMessage(400, { error: { message: "audio too short" } }), "识别失败（400）：audio too short");
  assert.equal(voiceDelivery("direct", { text: "", images: 0 }), "send");
  assert.equal(voiceDelivery("direct", { text: " 草稿 ", images: 0 }), "fill");
  assert.equal(voiceDelivery("direct", { text: "", images: 1 }), "fill");
  assert.equal(voiceDelivery("confirm", { text: "", images: 0 }), "fill");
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

test("voice input is wired end to end and keys stay out of logs", () => {
  const app = readFileSync(join(mobileDir, "App.tsx"), "utf8");
  const java = readFileSync(join(mobileDir, "android-host/java/app/deepbot/mobile/VoiceRecorder.java"), "utf8");
  const activity = readFileSync(join(mobileDir, "android-host/java/app/deepbot/mobile/MainActivity.java"), "utf8");
  const manifest = readFileSync(join(mobileDir, "android-host/AndroidManifest.xml"), "utf8");
  const nsh = JSON.parse(readFileSync(join(mobileDir, "nsh.json"), "utf8"));
  for (const id of ["mobile-voice-hold", "mobile-voice-bar", "mobile-voice-hint", "mobile-voice-cancel", "mobile-voice-settings", "mobile-voice-send-mode", "mobile-voice-save", "mobile-voice-test"])
    assert.match(app, new RegExp(`testID="${id}"`), id);
  for (const prop of ["onStartShouldSetResponder", "onResponderGrant", "onResponderMove", "onResponderRelease", "onResponderTerminate"])
    assert.match(app, new RegExp(`\\b${prop}=`), prop);
  assert.doesNotMatch(app, /点击说话|mobile-voice-talk|mobile-voice-done/);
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
