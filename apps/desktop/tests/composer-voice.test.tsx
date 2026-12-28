import { expect, open, test } from "nsh/test";
import { emptySnapshot } from "../../../packages/agent/src/defaults";
import type { AgentMessage, HostMessage, Snapshot, VoiceConfigSummary } from "../../../packages/agent/src/protocol";
import { silentWav, VOICE_MAX_MS, VOICE_MIN_MS } from "../../shared/voice-config";
import {
  COMPOSER_VOICE_WAVE_BARS,
  cancelComposerVoiceSession,
  composerVoiceLevels,
  composerVoicePhase,
  formatVoiceDuration,
  resetComposerLocalVoiceTranscriber,
  resetComposerVoiceStateForTests,
  resetComposerVoiceTranscriber,
  setComposerLocalVoiceTranscriber,
  setComposerVoiceTranscriber,
  toggleComposerVoice,
} from "../ui/features/chat/composer-voice";
import { setAgentTransport, type AgentTransport } from "../ui/services/agent";
import {
  createDesktopVoiceStubTransport,
  resetDesktopVoiceTransport,
  setDesktopVoiceTransport,
} from "../ui/services/desktop-voice";
import {
  connectDesktopVoiceEvents,
  handlePetVoiceHoldStart,
  resetDesktopVoiceStateForTests,
  voicePhase as petVoicePhase,
} from "../ui/state/desktop-voice";
import { dismissFeedback, feedbackActionFor, feedbackEntries, type Feedback } from "../ui/state/feedback";
import { connectAgent } from "../ui/state/runtime";
import { closeModal, composerDraftAppend, modal, openBot, settingsSection } from "../ui/state/ui";

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

const shot = async (app: Awaited<ReturnType<typeof open>>, path: string) => {
  try {
    await app.screenshot(path);
  } catch (error) {
    if (!String(error).includes("a screenshot needs a real platform")) throw error;
  }
};

function clearFeedbacks() {
  for (const entry of [...feedbackEntries()]) {
    dismissFeedback(entry.id);
  }
}

function latestFeedback() {
  const entry = feedbackEntries().at(-1);
  if (!entry) return undefined;
  return { ...(entry.value as Feedback), action: feedbackActionFor(entry.id) };
}

function makeConfiguredSummary(provider: "xiaomi" | "aliyun" | "deepseek" = "xiaomi"): VoiceConfigSummary {
  return {
    provider,
    language: "zh",
    providers: {
      xiaomi: { model: "mimo-v2.5-asr", endpoint: "https://api.xiaomimimo.com/v1", hasApiKey: provider === "xiaomi" },
      aliyun: { model: "qwen3-asr-flash", endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1", hasApiKey: provider === "aliyun" },
      deepseek: { model: "", endpoint: "https://api.deepseek.com/v1", hasApiKey: provider === "deepseek" },
    },
  };
}

function makeFakeAgent() {
  const sent: HostMessage[] = [];
  const queue: (string | null)[] = [];
  let wake: ((line: string | null) => void) | null = null;
  let seq = 1;

  const push = (msg: AgentMessage | null) => {
    const line = msg ? JSON.stringify(msg) : null;
    if (wake) {
      const resolve = wake;
      wake = null;
      resolve(line);
    } else {
      queue.push(line);
    }
  };

  const transport: AgentTransport = {
    start() {},
    send(line: string) {
      try {
        const parsed = JSON.parse(line) as HostMessage;
        sent.push(parsed);
        if (parsed.requestId && parsed.type !== "sync") {
          push({ type: "ack", requestId: parsed.requestId, seq: seq++ });
        }
      } catch {}
    },
    next() {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      return new Promise((resolve) => {
        wake = resolve;
      });
    },
  };

  return {
    sent,
    transport,
    clearSent() {
      sent.length = 0;
    },
    emitSnapshot(voiceConfig?: VoiceConfigSummary) {
      const snap: Snapshot = {
        ...emptySnapshot(),
        bots: [
          {
            id: "xiaocai",
            threadId: "dm:xiaocai",
            name: "小菜",
            shape: "flower",
            color: "#9EC5A7",
            pinned: true,
            instructions: "",
            modelConfigId: "default",
            folders: [],
            workspace: "/tmp/xiaocai",
          },
          {
            id: "xiaobo",
            threadId: "dm:xiaobo",
            name: "小波",
            shape: "jelly",
            color: "#6A2CF0",
            instructions: "",
            modelConfigId: "default",
            folders: [],
            workspace: "/tmp/xiaobo",
          },
        ],
        ...(voiceConfig ? { voiceConfig } : {}),
      };
      push({ type: "ready", version: 2, storage: "/tmp/test", seq: seq++ });
      push({ type: "snapshot", snapshot: snap, seq: seq++ });
    },
    disconnect() {
      push({ type: "fatal", message: "本机服务已退出，请重新连接", seq: seq++ });
    },
  };
}

const sharedAgent = makeFakeAgent();
let sharedAgentStarted = false;
function ensureSharedAgent() {
  sharedAgent.clearSent();
  if (!sharedAgentStarted) {
    sharedAgentStarted = true;
    setAgentTransport(sharedAgent.transport);
    connectAgent();
  }
  return sharedAgent;
}

test("formatVoiceDuration formats milliseconds into m:ss clock strings", () => {
  expect(formatVoiceDuration(0)).toBe("0:00");
  expect(formatVoiceDuration(999)).toBe("0:00");
  expect(formatVoiceDuration(1_000)).toBe("0:01");
  expect(formatVoiceDuration(9_500)).toBe("0:09");
  expect(formatVoiceDuration(60_000)).toBe("1:00");
  expect(formatVoiceDuration(-500)).toBe("0:00");
  expect(formatVoiceDuration(Number.NaN)).toBe("0:00");
});

test("composer voice guides unconfigured users to General Settings and handles recorder / ASR error states", async () => {
  const agent = ensureSharedAgent();
  const voiceStub = createDesktopVoiceStubTransport({ recording: { wavBase64: silentWav(1200), durationMs: 1200 } });
  setDesktopVoiceTransport(voiceStub.transport);

  try {
    clearFeedbacks();
    closeModal();
    agent.emitSnapshot(); // unconfigured voiceConfig
    await flush();

    // 1. Unconfigured ASR -> does not open mic, shows warning toast with action to open Settings -> General.
    await toggleComposerVoice({ id: "xiaocai" });
    expect(voiceStub.startCalls).toBe(0);
    expect(composerVoicePhase()).toBe("idle");
    const unconfigured = latestFeedback();
    expect(unconfigured?.level).toBe("warning");
    expect(unconfigured?.message).toContain("尚未配置语音识别服务");
    expect(unconfigured?.action?.label).toBe("前往设置");
    unconfigured?.action?.onPress();
    expect(modal()).toBe("settings");
    expect(settingsSection()).toBe("general");
    closeModal();

    // 2. Configure cloud ASR -> recorder failure surfaces clear message.
    agent.emitSnapshot(makeConfiguredSummary("xiaomi"));
    await flush();
    for (const [code, expected] of [
      ["audio-capture", "麦克风被占用或不可用"],
      ["not-allowed", "需要麦克风权限才能语音输入"],
      ["blocked", "系统设置"],
      ["busy", "正在录音"],
    ] as const) {
      clearFeedbacks();
      voiceStub.setStartError(code);
      await toggleComposerVoice({ id: "xiaocai" });
      expect(composerVoicePhase()).toBe("idle");
      expect(latestFeedback()?.level).toBe("error");
      expect(latestFeedback()?.message).toContain(expected);
    }
    voiceStub.setStartError(null);

    // 3. Too short (< VOICE_MIN_MS) -> does not call ASR, shows clear prompt.
    let asrCalls = 0;
    setComposerVoiceTranscriber(async () => {
      asrCalls += 1;
      return { ok: true, text: "不应调用" };
    });
    voiceStub.setRecording({ wavBase64: silentWav(300), durationMs: VOICE_MIN_MS - 100 });
    await toggleComposerVoice({ id: "xiaocai" });
    expect(composerVoicePhase()).toBe("recording");
    await toggleComposerVoice({ id: "xiaocai" });
    expect(composerVoicePhase()).toBe("idle");
    expect(asrCalls).toBe(0);
    expect(latestFeedback()?.message).toContain("说话时间太短");

    // 4. Over-length recording -> rejects before ASR.
    voiceStub.setRecording({ wavBase64: silentWav(1000), durationMs: VOICE_MAX_MS + 2_000 });
    await toggleComposerVoice({ id: "xiaocai" });
    await toggleComposerVoice({ id: "xiaocai" });
    expect(composerVoicePhase()).toBe("idle");
    expect(asrCalls).toBe(0);
    expect(latestFeedback()?.message).toContain("录音过长");

    // 5. Empty transcript -> informs user without appending or sending.
    const seqBefore = composerDraftAppend().seq;
    voiceStub.setRecording({ wavBase64: silentWav(1200), durationMs: 1200 });
    setComposerVoiceTranscriber(async () => ({ ok: true, text: "   " }));
    await toggleComposerVoice({ id: "xiaocai" });
    await toggleComposerVoice({ id: "xiaocai" });
    expect(composerVoicePhase()).toBe("idle");
    expect(composerDraftAppend().seq).toBe(seqBefore);
    expect(latestFeedback()?.message).toContain("没有识别到文字");
    expect(agent.sent.filter((c) => c.type === "message.send").length).toBe(0);
  } finally {
    resetComposerVoiceStateForTests();
    resetComposerVoiceTranscriber();
    resetDesktopVoiceTransport();
    clearFeedbacks();
    closeModal();
  }
});

test("composer voice records, updates rolling waveform levels, transcribes via cloud or local model, inserts draft without sending, and stays isolated from pet", async () => {
  const agent = ensureSharedAgent();
  const wav = silentWav(1500);
  const voiceStub = createDesktopVoiceStubTransport({ recording: { wavBase64: wav, durationMs: 1500 } });
  setDesktopVoiceTransport(voiceStub.transport);

  try {
    clearFeedbacks();
    agent.emitSnapshot(makeConfiguredSummary("xiaomi"));
    openBot("xiaocai");
    await flush();

    // 1. Cloud ASR: click start -> level events update 5-bar waveform -> click stop -> inserts into draft, never auto-sends.
    let resolveCloud!: (res: { ok: boolean; text?: string; message?: string }) => void;
    setComposerVoiceTranscriber(() => new Promise((r) => { resolveCloud = r; }));

    await toggleComposerVoice({ id: "xiaocai" });
    expect(composerVoicePhase()).toBe("recording");
    expect(petVoicePhase()).toBe("idle");

    voiceStub.emitEvent({ type: "level", level: 0.3 });
    voiceStub.emitEvent({ type: "level", level: 0.85 });
    await flush();
    expect(composerVoiceLevels().length).toBe(COMPOSER_VOICE_WAVE_BARS);
    expect(composerVoiceLevels().slice(-2)).toEqual([0.3, 0.85]);

    const stopPromise = toggleComposerVoice({ id: "xiaocai" });
    await flush(2);
    expect(composerVoicePhase()).toBe("recognizing");
    expect(petVoicePhase()).toBe("idle");

    resolveCloud({ ok: true, text: "云端识别填入输入框" });
    await stopPromise;
    expect(composerVoicePhase()).toBe("idle");
    expect(composerDraftAppend().botId).toBe("xiaocai");
    expect(composerDraftAppend().text).toBe("云端识别填入输入框");
    expect(agent.sent.filter((c) => c.type === "message.send").length).toBe(0);

    // 2. Local offline GGUF model: calls local transcriber directly without cloud ASR.
    const modelPath = "/models/SenseVoiceSmall-Q8_0.gguf";
    agent.emitSnapshot({
      provider: "local",
      language: "zh",
      providers: {
        xiaomi: { model: "mimo-v2.5-asr", endpoint: "https://api.xiaomimimo.com/v1", hasApiKey: false },
        aliyun: { model: "qwen3-asr-flash", endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1", hasApiKey: false },
        deepseek: { model: "", endpoint: "https://api.deepseek.com/v1", hasApiKey: false },
      },
      local: { modelPath },
    });
    await flush();

    let cloudCalls = 0;
    const localCalls: { modelPath: string; wavBase64: string; language: string }[] = [];
    setComposerVoiceTranscriber(async () => {
      cloudCalls += 1;
      return { ok: true, text: "不应调用云端" };
    });
    setComposerLocalVoiceTranscriber(async (path, audio, language) => {
      localCalls.push({ modelPath: path, wavBase64: audio, language });
      return { ok: true, text: "本地离线转写结果" };
    });

    await toggleComposerVoice({ id: "xiaobo" });
    expect(composerVoicePhase()).toBe("recording");
    await toggleComposerVoice({ id: "xiaobo" });
    expect(composerVoicePhase()).toBe("idle");
    expect(cloudCalls).toBe(0);
    expect(localCalls).toEqual([{ modelPath, wavBase64: wav, language: "zh" }]);
    expect(composerDraftAppend().botId).toBe("xiaobo");
    expect(composerDraftAppend().text).toBe("本地离线转写结果");
    expect(agent.sent.filter((c) => c.type === "message.send").length).toBe(0);

    // 3. 60s limit_reached auto-finishes and writes to draft; interrupted cancels cleanly.
    await toggleComposerVoice({ id: "xiaocai" });
    voiceStub.emitEvent({ type: "limit_reached" });
    await flush();
    expect(composerVoicePhase()).toBe("idle");
    expect(composerDraftAppend().botId).toBe("xiaocai");

    await toggleComposerVoice({ id: "xiaocai" });
    voiceStub.emitEvent({ type: "interrupted", reason: "audio-capture" });
    await flush();
    expect(composerVoicePhase()).toBe("idle");
    expect(latestFeedback()?.level).toBe("error");
    expect(latestFeedback()?.message).toContain("麦克风被占用或不可用");

    // 4. Mutual exclusion: when pet voice is active, composer politely refuses without stealing mic.
    connectDesktopVoiceEvents();
    const startBefore = voiceStub.startCalls;
    await handlePetVoiceHoldStart({
      id: "xiaobo",
      name: "小波",
      color: "#6A2CF0",
      avatar: { shape: "cloud", expression: "natural", material: "flat", view: "auto" },
      unread: false,
    });
    expect(petVoicePhase()).toBe("recording");
    await toggleComposerVoice({ id: "xiaocai" });
    expect(composerVoicePhase()).toBe("idle");
    expect(voiceStub.startCalls).toBe(startBefore + 1);
    expect(latestFeedback()?.message).toContain("桌面宠物正在语音输入");
  } finally {
    cancelComposerVoiceSession();
    resetComposerVoiceStateForTests();
    resetComposerVoiceTranscriber();
    resetComposerLocalVoiceTranscriber();
    resetDesktopVoiceStateForTests();
    resetDesktopVoiceTransport();
    clearFeedbacks();
  }
});

test("Composer UI renders mic button beside send, expands recording capsule with timer/waveform, writes transcript to draft without auto-sending, and guides unconfigured users", async () => {
  // 1. Unconfigured voice -> clicking mic shows warning toast with shortcut to General Settings.
  const unconfiguredApp = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 800,
    platform: "linux",
    host: { params: { composerVoiceStub: true } },
  });
  await unconfiguredApp.waitFor("id:composer-voice");
  await unconfiguredApp.waitFor("id:composer-send");

  await unconfiguredApp.press("id:composer-voice");
  await unconfiguredApp.waitFor("id:composer-voice-open-settings");
  expect(unconfiguredApp.texts().some((t) => t.includes("尚未配置语音识别服务"))).toBe(true);

  await unconfiguredApp.press("id:composer-voice-open-settings");
  await unconfiguredApp.waitFor("id:settings");
  await unconfiguredApp.waitFor("id:settings-voice-status");

  // 2. Configured voice -> click mic expands capsule with 0:00 timer & waveform + "正在识别..." placeholder; click again writes transcript into input without sending.
  const configuredApp = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 800,
    platform: "linux",
    host: {
      params: {
        composerVoiceStub: true,
        voiceConfigured: "xiaomi",
        voiceTranscript: "请帮我汇总今天的会议纪要",
      },
    },
  });

  await configuredApp.waitFor("id:composer-voice");
  await configuredApp.press("id:composer-voice");
  await configuredApp.waitFor("id:composer-voice-capsule");
  await configuredApp.waitFor("id:composer-voice-timer");
  await configuredApp.waitFor("id:composer-voice-wave");
  expect(configuredApp.texts().some((t) => t === "0:00" || /^0:0\d$/.test(t))).toBe(true);

  await configuredApp.host.send("voice-level", 0.25);
  await configuredApp.host.send("voice-level", 0.65);
  await configuredApp.host.send("voice-level", 0.9);
  await configuredApp.host.send("voice-level", 0.5);
  await configuredApp.host.send("voice-level", 0.35);
  await configuredApp.wait(120);
  await shot(configuredApp, "/tmp/deepbot-composer-voice-recording.png");

  await configuredApp.press("id:composer-voice");
  await configuredApp.waitFor("id:composer-voice-capsule", { state: "gone" });
  await configuredApp.waitUntil(
    () => configuredApp.value("id:composer-input") === "请帮我汇总今天的会议纪要",
    { timeout: 5000 },
  );
  await shot(configuredApp, "/tmp/deepbot-composer-voice-transcribed.png");

  // Must NOT auto-send after recognition: user can review/edit and send manually.
  const commandsBeforeSend = JSON.parse(configuredApp.storage()["commands"] ?? "[]") as Array<{ type: string }>;
  expect(commandsBeforeSend.filter((c) => c.type === "message.send").length).toBe(0);
  expect(configuredApp.enabled("id:composer-send")).toBe(true);

  // Appending a second voice input joins cleanly with existing draft text.
  await configuredApp.press("id:composer-voice");
  await configuredApp.waitFor("id:composer-voice-capsule");
  await configuredApp.press("id:composer-voice");
  await configuredApp.waitFor("id:composer-voice-capsule", { state: "gone" });
  await configuredApp.waitUntil(
    () => configuredApp.value("id:composer-input") === "请帮我汇总今天的会议纪要请帮我汇总今天的会议纪要",
    { timeout: 5000 },
  );
  const commandsStillUnsent = JSON.parse(configuredApp.storage()["commands"] ?? "[]") as Array<{ type: string }>;
  expect(commandsStillUnsent.filter((c) => c.type === "message.send").length).toBe(0);

  // Switching Bot in sidebar while recording cancels cleanly.
  await configuredApp.press("id:composer-voice");
  await configuredApp.waitFor("id:composer-voice-capsule");
  await configuredApp.press("text:另一个 Bot");
  await configuredApp.waitFor("id:composer-voice-capsule", { state: "gone" });
});

test("composer voice handles cancel while starting and sidecar disconnect during cloud recognition", async () => {
  const agent = ensureSharedAgent();
  let resolveStart!: () => void;
  const baseStub = createDesktopVoiceStubTransport({ recording: { wavBase64: silentWav(1200), durationMs: 1200 } });
  const slowStartTransport = {
    ...baseStub.transport,
    start: () => new Promise<void>((resolve) => { resolveStart = resolve; }),
  };
  setDesktopVoiceTransport(slowStartTransport);

  try {
    clearFeedbacks();
    agent.emitSnapshot(makeConfiguredSummary("xiaomi"));
    await flush();

    // 1. Clicking again while starting cancels immediately and tears down native capture once start resolves.
    const startPromise = toggleComposerVoice({ id: "xiaocai" });
    await flush(2);
    expect(composerVoicePhase()).toBe("starting");
    await toggleComposerVoice({ id: "xiaocai" });
    expect(composerVoicePhase()).toBe("idle");
    resolveStart();
    await startPromise;
    await flush();
    expect(composerVoicePhase()).toBe("idle");
    expect(baseStub.cancelCalls).toBeGreaterThanOrEqual(1);

    // 2. Sidecar disconnect during cloud recognition resets to idle, reports error, and drops late result.
    setDesktopVoiceTransport(baseStub.transport);
    let resolveLate!: (res: { ok: boolean; text?: string; message?: string }) => void;
    setComposerVoiceTranscriber(() => new Promise((r) => { resolveLate = r; }));
    const seqBefore = composerDraftAppend().seq;

    await toggleComposerVoice({ id: "xiaocai" });
    expect(composerVoicePhase()).toBe("recording");
    const stopPromise = toggleComposerVoice({ id: "xiaocai" });
    await flush(2);
    expect(composerVoicePhase()).toBe("recognizing");

    agent.disconnect();
    await flush();
    expect(composerVoicePhase()).toBe("idle");
    const voiceToast = feedbackEntries().find((e) => e.id === "composer-voice")?.value as Feedback | undefined;
    expect(voiceToast?.level).toBe("error");
    expect(voiceToast?.message).toContain("连接已断开");

    resolveLate({ ok: true, text: "断线后的迟到结果" });
    await stopPromise;
    await flush();
    expect(composerDraftAppend().seq).toBe(seqBefore);
  } finally {
    resetComposerVoiceStateForTests();
    resetComposerVoiceTranscriber();
    resetDesktopVoiceTransport();
    clearFeedbacks();
  }
});
