import { test, expect } from "nsh/test";
import type { DesktopVoiceModule } from "deepbot/native";
import { emptySnapshot } from "../../../packages/agent/src/defaults";
import type { AgentMessage, HostMessage, Snapshot, VoiceConfigSummary } from "../../../packages/agent/src/protocol";
import { silentWav, VOICE_MAX_MS, VOICE_MIN_MS } from "../../shared/voice-config";
import { setAgentTransport, type AgentTransport } from "../ui/services/agent";
import {
  createDesktopPetStubTransport,
  resetDesktopPetTransport,
  setDesktopPetTransport,
} from "../ui/services/desktop-pet";
import {
  createDesktopVoiceStubTransport,
  createNativeDesktopVoiceTransport,
  resetDesktopVoiceTransport,
  setDesktopVoiceTransport,
} from "../ui/services/desktop-voice";
import { currentBotId } from "../ui/state/bots";
import {
  connectDesktopPet,
  currentPetBubble,
  handleDesktopPetWindowEvent,
  refreshDesktopPetCapability,
  resetDesktopPetState,
  selectPetTargetBot,
} from "../ui/state/desktop-pet";
import {
  connectDesktopVoiceEvents,
  petVoiceRenderState,
  resetDesktopVoiceStateForTests,
  resetLocalVoiceTranscriber,
  resetVoiceTranscriber,
  setLocalVoiceTranscriber,
  setVoiceTranscriber,
  voicePhase,
} from "../ui/state/desktop-voice";
import { preferences, setPreference } from "../ui/state/preferences";
import { dismissFeedback, feedbackActionFor } from "../ui/state/feedback";
import { connectAgent, requestPending } from "../ui/state/runtime";
import { closeModal, composerDraftAppend, modal, openBot, settingsSection } from "../ui/state/ui";

async function flush(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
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
  let delaySend = false;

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
        if (delaySend && parsed.type === "message.send") return;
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
    delayMessageAck(value: boolean) { delaySend = value; },
    rejectMessage(requestId: string) {
      push({ type: "error", requestId, seq: seq++, message: "发送被拒绝" });
    },
    emitSnapshot(voiceConfig?: VoiceConfigSummary, hideXiaobo = false, shared = false) {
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
            ...(shared ? {
              ownershipStatus: "remote_online" as const,
              share: { role: "guest" as const, grantId: "grant", ownerAccountId: "owner", ownerName: "分享者", hostLabel: "远端" },
            } : {}),
            hidden: hideXiaobo,
            threadId: "dm:xiaobo",
            name: "小波",
            shape: "jelly",
            color: "#6A2CF0",
            instructions: "",
            modelConfigId: "default",
            folders: [],
            workspace: "/tmp/xiaobo",
          },
          {
            id: "offline-bot",
            threadId: "dm:offline-bot",
            name: "离线Bot",
            shape: "circle",
            color: "#999999",
            ownershipStatus: "remote_offline",
            instructions: "",
            modelConfigId: "default",
            folders: [],
            workspace: "/tmp/offline",
          },
        ],
        ...(voiceConfig ? { voiceConfig } : {}),
      };
      push({ type: "ready", version: 2, storage: "/tmp/test", seq: seq++ });
      push({ type: "snapshot", snapshot: snap, seq: seq++ });
    },
    revokeShare() {
      push({ type: "snapshot", snapshot: emptySnapshot(), seq: seq++ });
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

function resetAllPrefs() {
  setPreference("desktopNotifications", true);
  setPreference("desktopPetEnabled", false);
  setPreference("desktopPetVoiceAutoSend", true);
  setPreference("desktopPetTargetBotId", "");
  setPreference("desktopPetPosition", null);
  closeModal();
}

test("native DesktopVoice adapter normalizes capability, recorded WAV, level clamping, and lifecycle events", async () => {
  const nativeEvents = [
    { kind: "unknown", level: null, reason: null },
    { kind: "level", level: 1.7, reason: null },
    { kind: "level", level: -0.4, reason: null },
    { kind: "limit_reached", level: null, reason: null },
    { kind: "interrupted", level: null, reason: "audio-capture" },
    null,
  ];
  let idx = 0;
  const fakeNative: DesktopVoiceModule = {
    probe: async () => ({ supported: true, hasInputDevice: true, reason: null, detail: null }),
    start: async () => {},
    stop: async () => ({ wavBase64: silentWav(1000), durationMs: 1000.4 }),
    cancel: async () => {},
    nextEvent: async () => nativeEvents[idx++] ?? null,
    scanLocalModels: async () => ({
      models: [
        {
          path: "/models/SenseVoiceSmall-Q8_0.gguf",
          fileName: "SenseVoiceSmall-Q8_0.gguf",
          displayName: "SenseVoice Small",
          architecture: "sensevoice",
          sizeBytes: 252684608,
          source: "voice-space",
        },
      ],
      runtimeAvailable: true,
      runtimePath: "/usr/lib/voice-space/local-asr",
      runtimeDetail: null,
      searchedDirs: ["/models"],
    }),
    inspectLocalModel: async (path) => ({
      valid: true,
      resolvedPath: path,
      fileName: "SenseVoiceSmall-Q8_0.gguf",
      displayName: "SenseVoice Small",
      architecture: "sensevoice",
      sizeBytes: 252684608,
      runtimeAvailable: true,
      runtimePath: "/usr/lib/voice-space/local-asr",
      errorCode: null,
      message: "已就绪",
    }),
    testLocalModel: async (path) => ({
      ok: true,
      resolvedPath: path,
      displayName: "SenseVoice Small",
      architecture: "sensevoice",
      message: "本地模型就绪",
    }),
    transcribeLocal: async () => ({ ok: true, text: "离线识别成功", message: null }),
  };

  const adapted = createNativeDesktopVoiceTransport(fakeNative);
  expect(await adapted.probe()).toEqual({ supported: true, hasInputDevice: true });
  expect((await adapted.stop()).durationMs).toBe(1000);
  expect(await adapted.nextEvent!()).toEqual({ type: "level", level: 1 });
  expect(await adapted.nextEvent!()).toEqual({ type: "level", level: 0 });
  expect(await adapted.nextEvent!()).toEqual({ type: "limit_reached" });
  expect(await adapted.nextEvent!()).toEqual({ type: "interrupted", reason: "audio-capture" });
  expect(await adapted.nextEvent!()).toBeNull();
  expect((await adapted.scanLocalModels!()).models[0]?.displayName).toBe("SenseVoice Small");
  expect((await adapted.inspectLocalModel!("/models/SenseVoiceSmall-Q8_0.gguf")).valid).toBe(true);
  expect((await adapted.testLocalModel!("/models/SenseVoiceSmall-Q8_0.gguf", "auto")).ok).toBe(true);
  expect(await adapted.transcribeLocal!("/models/SenseVoiceSmall-Q8_0.gguf", silentWav(1000), "zh")).toEqual({
    ok: true,
    text: "离线识别成功",
  });
});

test("hold-to-talk shows actionable hint when ASR is unconfigured and opens General Settings on click", async () => {
  const agent = ensureSharedAgent();
  const petStub = createDesktopPetStubTransport();
  const voiceStub = createDesktopVoiceStubTransport({ recording: { wavBase64: silentWav(1200), durationMs: 1200 } });
  setDesktopPetTransport(petStub.transport);
  setDesktopVoiceTransport(voiceStub.transport);
  connectDesktopPet();
  connectDesktopVoiceEvents();

  try {
    resetAllPrefs();
    agent.emitSnapshot(); // unconfigured voiceConfig
    setPreference("desktopPetEnabled", true);
    await refreshDesktopPetCapability();
    await flush();

    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();

    expect(voiceStub.startCalls).toBe(0);
    expect(voicePhase()).toBe("idle");
    const bubble = currentPetBubble();
    expect(bubble?.kind).toBe("voice_toast");
    expect(bubble?.id.startsWith("voice:settings:")).toBe(true);
    expect(bubble?.body).toContain("未配置语音识别");

    // Clicking the unconfigured toast opens Settings -> General.
    handleDesktopPetWindowEvent({
      type: "bubble_clicked",
      bubbleId: bubble!.id,
      botId: "xiaobo",
    });
    await flush();
    expect(modal()).toBe("settings");
    expect(settingsSection()).toBe("general");
  } finally {
    resetDesktopVoiceStateForTests();
    resetVoiceTranscriber();
    resetDesktopVoiceTransport();
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetAllPrefs();
  }
});

test("hold-to-talk handles microphone unavailable, permission denied, too-short, and over-limit durations cleanly", async () => {
  const agent = ensureSharedAgent();
  const petStub = createDesktopPetStubTransport();
  const voiceStub = createDesktopVoiceStubTransport({ recording: { wavBase64: silentWav(1000), durationMs: 1000 } });
  let transcribeCalls = 0;
  setVoiceTranscriber(async () => {
    transcribeCalls += 1;
    return { ok: true, text: "不应调用" };
  });
  setDesktopPetTransport(petStub.transport);
  setDesktopVoiceTransport(voiceStub.transport);
  connectDesktopPet();
  connectDesktopVoiceEvents();

  try {
    resetAllPrefs();
    agent.emitSnapshot(makeConfiguredSummary("xiaomi"));
    setPreference("desktopPetEnabled", true);
    await refreshDesktopPetCapability();
    await flush();

    // 1. Microphone unavailable / permission denied / busy error messages.
    for (const [code, expected] of [
      ["audio-capture", "麦克风被占用或不可用"],
      ["not-allowed", "需要麦克风权限才能语音输入"],
      ["blocked", "系统设置"],
      ["busy", "正在录音"],
    ] as const) {
      voiceStub.setStartError(code);
      handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
      await flush();
      expect(voicePhase()).toBe("idle");
      expect(currentPetBubble()?.body).toContain(expected);
    }
    voiceStub.setStartError(null);

    // 2. Too short (< 600ms) -> never calls ASR, shows clear prompt.
    voiceStub.setRecording({ wavBase64: silentWav(400), durationMs: VOICE_MIN_MS - 200 });
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();
    expect(voicePhase()).toBe("recording");
    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: false });
    await flush();
    expect(voicePhase()).toBe("idle");
    expect(transcribeCalls).toBe(0);
    expect(currentPetBubble()?.body).toContain("说话时间太短");

    // 3. Over length (> 60s + 1s guard) -> never calls ASR, shows over-length prompt.
    voiceStub.setRecording({ wavBase64: silentWav(1000), durationMs: VOICE_MAX_MS + 2_000 });
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();
    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: false });
    await flush();
    expect(voicePhase()).toBe("idle");
    expect(transcribeCalls).toBe(0);
    expect(currentPetBubble()?.body).toContain("录音过长");

    // 4. Drag-away cancel zone cancels mic without calling ASR.
    voiceStub.setRecording({ wavBase64: silentWav(1200), durationMs: 1200 });
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();
    handleDesktopPetWindowEvent({ type: "voice_hold_cancel_zone", cancelling: true });
    await flush();
    expect(petVoiceRenderState()?.cancelling).toBe(true);
    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: true });
    await flush();
    expect(voiceStub.cancelCalls).toBeGreaterThanOrEqual(1);
    expect(transcribeCalls).toBe(0);
    expect(voicePhase()).toBe("idle");
    expect(currentPetBubble()?.body).toContain("已取消录音");
  } finally {
    resetDesktopVoiceStateForTests();
    resetVoiceTranscriber();
    resetDesktopVoiceTransport();
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetAllPrefs();
  }
});

test("hold-to-talk locks target Bot at press time, updates recording/recognizing moods, sends to locked Bot, and falls back to draft when auto-send is off", async () => {
  const agent = ensureSharedAgent();
  const petStub = createDesktopPetStubTransport();
  const wav = silentWav(1500);
  const voiceStub = createDesktopVoiceStubTransport({ recording: { wavBase64: wav, durationMs: 1500 } });
  let resolveAsr!: (res: { ok: boolean; text?: string; message?: string }) => void;
  setVoiceTranscriber(() => new Promise((r) => { resolveAsr = r; }));

  setDesktopPetTransport(petStub.transport);
  setDesktopVoiceTransport(voiceStub.transport);
  connectDesktopPet();
  connectDesktopVoiceEvents();

  try {
    resetAllPrefs();
    agent.emitSnapshot(makeConfiguredSummary("deepseek"));
    openBot("xiaocai");
    setPreference("desktopPetEnabled", true);
    selectPetTargetBot("xiaobo");
    await refreshDesktopPetCapability();
    await flush();

    // Without an explicit native ID the hold must still lock to the pet, not the main chat.
    handleDesktopPetWindowEvent({ type: "voice_hold_start" });
    await flush();
    expect(voicePhase()).toBe("recording");
    voiceStub.emitEvent({ type: "level", level: 0.72 });
    await flush();
    expect(petStub.updateCalls.at(-1)?.mood).toBe("recording");
    expect(petStub.updateCalls.at(-1)?.voice?.level).toBe(0.72);

    // Release -> enters recognizing mood.
    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: false });
    await flush();
    expect(voicePhase()).toBe("recognizing");
    expect(petStub.updateCalls.at(-1)?.mood).toBe("recognizing");

    // Switching pet target mid-recognition must NOT redirect the in-flight transcript.
    selectPetTargetBot("xiaocai");
    resolveAsr({ ok: true, text: "帮我检查构建状态" });
    await flush();

    expect(voicePhase()).toBe("idle");
    const sendCmd = agent.sent.find((c) => c.type === "message.send");
    expect(sendCmd).toBeDefined();
    expect(sendCmd && "botId" in sendCmd ? sendCmd.botId : "").toBe("xiaobo");
    expect(sendCmd && "threadId" in sendCmd ? sendCmd.threadId : "").toBe("dm:xiaobo");
    expect(sendCmd && "text" in sendCmd ? sendCmd.text : "").toBe("帮我检查构建状态");
    expect(currentPetBubble()?.body).toContain("已发给 小波");
    expect(currentBotId()).toBe("xiaocai");

    // With desktopPetVoiceAutoSend = false -> fills composer draft instead of auto-sending.
    setPreference("desktopPetVoiceAutoSend", false);
    const sendCountBefore = agent.sent.filter((c) => c.type === "message.send").length;
    setVoiceTranscriber(async () => ({ ok: true, text: "先放草稿里确认" }));
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();
    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: false });
    await flush();

    expect(agent.sent.filter((c) => c.type === "message.send").length).toBe(sendCountBefore);
    expect(composerDraftAppend().botId).toBe("xiaobo");
    expect(composerDraftAppend().text).toBe("先放草稿里确认");
    expect(currentPetBubble()?.body).toContain("已填入输入框");
  } finally {
    resetDesktopVoiceStateForTests();
    resetVoiceTranscriber();
    resetDesktopVoiceTransport();
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetAllPrefs();
  }
});

test("hold-to-talk waits for acknowledgement and preserves a rejected message in its own draft", async () => {
  const agent = ensureSharedAgent();
  const petStub = createDesktopPetStubTransport();
  const voiceStub = createDesktopVoiceStubTransport({ recording: { wavBase64: silentWav(1200), durationMs: 1200 } });
  setDesktopPetTransport(petStub.transport);
  setDesktopVoiceTransport(voiceStub.transport);
  connectDesktopPet();
  connectDesktopVoiceEvents();
  try {
    resetAllPrefs();
    agent.delayMessageAck(true);
    agent.emitSnapshot(makeConfiguredSummary());
    setPreference("desktopPetEnabled", true);
    await refreshDesktopPetCapability();
    await flush();
    setVoiceTranscriber(async () => ({ ok: true, text: "待确认的转写" }));
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();
    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: false });
    await flush();
    const send = agent.sent.find(c => c.type === "message.send");
    expect(send).toBeDefined();
    const beforeAck = currentPetBubble()?.body;
    agent.rejectMessage(send!.requestId);
    await flush();
    expect(beforeAck).toContain("等待确认");
    expect(composerDraftAppend().botId).toBe("xiaobo");
    expect(composerDraftAppend().text).toBe("待确认的转写");
    expect(currentPetBubble()?.body).toContain("发送失败");
    expect(agent.sent.filter(c => c.type === "message.send").length).toBe(1);
  } finally {
    agent.delayMessageAck(false);
    resetDesktopVoiceStateForTests();
    resetDesktopVoiceTransport();
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetAllPrefs();
  }
});

test("revoking a share before voice acknowledgement clears the pending request and preserves a copy option", async () => {
  const agent = ensureSharedAgent();
  const petStub = createDesktopPetStubTransport();
  const voiceStub = createDesktopVoiceStubTransport({ recording: { wavBase64: silentWav(1200), durationMs: 1200 } });
  setDesktopPetTransport(petStub.transport);
  setDesktopVoiceTransport(voiceStub.transport);
  connectDesktopPet();
  connectDesktopVoiceEvents();
  try {
    resetAllPrefs();
    agent.delayMessageAck(true);
    agent.emitSnapshot(makeConfiguredSummary(), false, true);
    setPreference("desktopPetEnabled", true);
    await refreshDesktopPetCapability();
    await flush();
    setVoiceTranscriber(async () => ({ ok: true, text: "等待远端确认" }));
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();
    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: false });
    await flush();
    const send = agent.sent.find(c => c.type === "message.send")!;
    expect(requestPending(send.requestId)).toBe(true);
    agent.revokeShare();
    await flush();
    expect(requestPending(send.requestId)).toBe(false);
    expect(feedbackActionFor("pet-voice-unsent")?.label).toBe("复制转写");
    expect(agent.sent.filter(c => c.type === "message.send").length).toBe(1);
  } finally {
    dismissFeedback("pet-voice-unsent");
    agent.delayMessageAck(false);
    resetDesktopVoiceStateForTests();
    resetDesktopVoiceTransport();
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetAllPrefs();
  }
});

test("hold-to-talk offers a copy action instead of claiming a draft when its target disappears", async () => {
  const agent = ensureSharedAgent();
  const petStub = createDesktopPetStubTransport();
  const voiceStub = createDesktopVoiceStubTransport({ recording: { wavBase64: silentWav(1200), durationMs: 1200 } });
  setDesktopPetTransport(petStub.transport);
  setDesktopVoiceTransport(voiceStub.transport);
  connectDesktopPet();
  connectDesktopVoiceEvents();
  try {
    resetAllPrefs();
    agent.emitSnapshot(makeConfiguredSummary());
    setPreference("desktopPetEnabled", true);
    await refreshDesktopPetCapability();
    await flush();
    const draftSeq = composerDraftAppend().seq;
    setVoiceTranscriber(async () => ({ ok: true, text: "请保留这段转写" }));
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();
    agent.emitSnapshot(makeConfiguredSummary(), true);
    await flush();
    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: false });
    await flush();
    expect(agent.sent.filter(c => c.type === "message.send").length).toBe(0);
    expect(composerDraftAppend().seq).toBe(draftSeq);
    expect(currentPetBubble()?.body).toContain("未发送");
    expect(feedbackActionFor("pet-voice-unsent")?.label).toBe("复制转写");
  } finally {
    dismissFeedback("pet-voice-unsent");
    resetDesktopVoiceStateForTests();
    resetDesktopVoiceTransport();
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetAllPrefs();
  }
});

test("hold-to-talk handles ASR failure, 60s limit auto-transcribe, and sidecar disconnect without retrying or double-sending", async () => {
  const agent = ensureSharedAgent();
  const petStub = createDesktopPetStubTransport();
  const voiceStub = createDesktopVoiceStubTransport({ recording: { wavBase64: silentWav(1200), durationMs: 1200 } });
  setDesktopPetTransport(petStub.transport);
  setDesktopVoiceTransport(voiceStub.transport);
  connectDesktopPet();
  connectDesktopVoiceEvents();

  try {
    resetAllPrefs();
    agent.emitSnapshot(makeConfiguredSummary("aliyun"));
    setPreference("desktopPetEnabled", true);
    await refreshDesktopPetCapability();
    await flush();

    // 1. ASR failure error message.
    setVoiceTranscriber(async () => ({ ok: false, message: "语音识别 API Key 无效或无权使用该模型" }));
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();
    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: false });
    await flush();
    expect(voicePhase()).toBe("idle");
    expect(currentPetBubble()?.body).toContain("API Key 无效");
    expect(agent.sent.filter((c) => c.type === "message.send").length).toBe(0);

    // 1b. Empty transcript -> clear message, never sends.
    setVoiceTranscriber(async () => ({ ok: true, text: "   " }));
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();
    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: false });
    await flush();
    expect(voicePhase()).toBe("idle");
    expect(currentPetBubble()?.body).toContain("没有识别到文字");
    expect(agent.sent.filter((c) => c.type === "message.send").length).toBe(0);

    // 1c. Read-only target Bot -> rejected up front before starting microphone.
    const startCallsBefore = voiceStub.startCalls;
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "offline-bot" });
    await flush();
    expect(voiceStub.startCalls).toBe(startCallsBefore);
    expect(voicePhase()).toBe("idle");
    expect(currentPetBubble()?.kind).toBe("voice_toast");

    // 2. 60s limit_reached automatically finishes and transcribes.
    setVoiceTranscriber(async () => ({ ok: true, text: "六十秒自动发送" }));
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();
    voiceStub.emitEvent({ type: "limit_reached" });
    await flush();
    expect(voicePhase()).toBe("idle");
    expect(agent.sent.filter((c) => c.type === "message.send").length).toBe(1);

    // 3. Sidecar disconnect during recognition resets to idle, shows disconnect message, and discards late reply.
    let resolveLate!: (res: { ok: boolean; text?: string; message?: string }) => void;
    setVoiceTranscriber(() => new Promise((r) => { resolveLate = r; }));
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();
    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: false });
    await flush();
    expect(voicePhase()).toBe("recognizing");

    agent.disconnect();
    await flush();
    expect(voicePhase()).toBe("idle");
    expect(currentPetBubble()?.body).toContain("连接已断开");

    // Late resolution after disconnect must be completely dropped.
    resolveLate({ ok: true, text: "断线后的迟到消息" });
    await flush();
    expect(agent.sent.filter((c) => c.type === "message.send").length).toBe(1);
    expect(preferences().desktopPetVoiceAutoSend).toBe(true);
  } finally {
    resetDesktopVoiceStateForTests();
    resetVoiceTranscriber();
    resetDesktopVoiceTransport();
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetAllPrefs();
  }
});

test("hold-to-talk with local offline model transcribes locally without calling cloud ASR and handles local failures", async () => {
  const agent = ensureSharedAgent();
  const petStub = createDesktopPetStubTransport();
  const wav = silentWav(1400);
  const voiceStub = createDesktopVoiceStubTransport({
    recording: { wavBase64: wav, durationMs: 1400 },
  });
  setDesktopPetTransport(petStub.transport);
  setDesktopVoiceTransport(voiceStub.transport);
  connectDesktopPet();
  connectDesktopVoiceEvents();

  let cloudCalls = 0;
  const localCalls: { modelPath: string; wavBase64: string; language: string }[] = [];

  try {
    resetAllPrefs();
    const modelPath = "/home/user/.local/share/com.voicespace.desktop/models/SenseVoiceSmall-Q8_0.gguf";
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
    setPreference("desktopPetEnabled", true);
    await refreshDesktopPetCapability();
    await flush();

    setVoiceTranscriber(async () => {
      cloudCalls += 1;
      return { ok: true, text: "不应调用云端" };
    });
    setLocalVoiceTranscriber(async (path, wavBase64, language) => {
      localCalls.push({ modelPath: path, wavBase64, language });
      return { ok: true, text: "离线本地语音识别完成" };
    });

    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();
    expect(voicePhase()).toBe("recording");

    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: false });
    await flush();

    expect(voicePhase()).toBe("idle");
    expect(cloudCalls).toBe(0);
    expect(localCalls.length).toBe(1);
    expect(localCalls[0]).toEqual({ modelPath, wavBase64: wav, language: "zh" });

    const sentMsgs = agent.sent.filter((c) => c.type === "message.send");
    expect(sentMsgs.length).toBe(1);
    const firstSent = sentMsgs[0] as { type: string; botId?: string; threadId?: string; text?: string };
    expect(firstSent.botId).toBe("xiaobo");
    expect(firstSent.threadId).toBe("dm:xiaobo");
    expect(firstSent.text).toBe("离线本地语音识别完成");

    // Local model failure surfaces clear error and never sends a message.
    setLocalVoiceTranscriber(async () => ({
      ok: false,
      message: "本地模型路径不存在，请检查文件或目录是否已被移动或删除",
    }));
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();
    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: false });
    await flush();

    expect(voicePhase()).toBe("idle");
    expect(currentPetBubble()?.body).toContain("本地模型路径不存在");
    expect(agent.sent.filter((c) => c.type === "message.send").length).toBe(1);
    expect(cloudCalls).toBe(0);
  } finally {
    resetDesktopVoiceStateForTests();
    resetVoiceTranscriber();
    resetLocalVoiceTranscriber();
    resetDesktopVoiceTransport();
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetAllPrefs();
  }
});

test("releasing hold while microphone start is still pending immediately clears listening render state", async () => {
  const agent = ensureSharedAgent();
  const petStub = createDesktopPetStubTransport();
  let resolveStart!: () => void;
  const baseVoice = createDesktopVoiceStubTransport({ recording: { wavBase64: silentWav(1000), durationMs: 1000 } });
  const slowStartTransport = {
    ...baseVoice.transport,
    start: () => new Promise<void>((resolve) => { resolveStart = resolve; }),
  };

  setDesktopPetTransport(petStub.transport);
  setDesktopVoiceTransport(slowStartTransport);
  connectDesktopPet();
  connectDesktopVoiceEvents();

  try {
    resetAllPrefs();
    agent.emitSnapshot(makeConfiguredSummary("xiaomi"));
    setPreference("desktopPetEnabled", true);
    await refreshDesktopPetCapability();
    await flush();

    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush(2);
    expect(voicePhase()).toBe("starting");
    expect(petVoiceRenderState()?.phase).toBe("starting");
    expect(petStub.updateCalls.at(-1)?.mood).toBe("recording");

    // Release before audio stream finishes opening -> pet must leave listening animation immediately.
    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: false });
    await flush(2);
    expect(petVoiceRenderState()).toBeUndefined();
    expect(petStub.updateCalls.at(-1)?.mood).not.toBe("recording");

    // Once start eventually resolves, the released session stops/cancels cleanly.
    resolveStart();
    await flush();
    expect(voicePhase()).toBe("idle");
    expect(petStub.updateCalls.at(-1)?.mood).not.toBe("recording");
  } finally {
    resetDesktopVoiceStateForTests();
    resetVoiceTranscriber();
    resetDesktopVoiceTransport();
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetAllPrefs();
  }
});

test("starting a new voice hold clears any lingering previous voice_toast bubble immediately", async () => {
  const agent = ensureSharedAgent();
  const petStub = createDesktopPetStubTransport();
  const voiceStub = createDesktopVoiceStubTransport({
    recording: { wavBase64: silentWav(1200), durationMs: 1200 },
  });
  setVoiceTranscriber(async () => ({ ok: true, text: "第一条语音消息" }));
  setDesktopPetTransport(petStub.transport);
  setDesktopVoiceTransport(voiceStub.transport);
  connectDesktopPet();
  connectDesktopVoiceEvents();

  try {
    resetAllPrefs();
    agent.emitSnapshot(makeConfiguredSummary("xiaomi"));
    setPreference("desktopPetEnabled", true);
    await refreshDesktopPetCapability();
    await flush();

    // First hold succeeds and leaves a 4s voice:sent toast bubble visible.
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();
    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: false });
    await flush();
    expect(currentPetBubble()?.kind).toBe("voice_toast");
    expect(currentPetBubble()?.id.startsWith("voice:sent:")).toBe(true);

    // Starting a second hold right away must clear the stale voice_toast and enter recording cleanly.
    handleDesktopPetWindowEvent({ type: "voice_hold_start", botId: "xiaobo" });
    await flush();
    expect(voicePhase()).toBe("recording");
    expect(currentPetBubble()).toBeUndefined();
    expect(petStub.updateCalls.at(-1)?.mood).toBe("recording");
    expect(petStub.updateCalls.at(-1)?.bubbles).toBeUndefined();

    handleDesktopPetWindowEvent({ type: "voice_hold_end", cancelled: true });
    await flush();
  } finally {
    resetDesktopVoiceStateForTests();
    resetVoiceTranscriber();
    resetDesktopVoiceTransport();
    resetDesktopPetState();
    resetDesktopPetTransport();
    resetAllPrefs();
  }
});
