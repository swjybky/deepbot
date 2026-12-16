import { batch, effect, signal, untracked } from "nsh";
import {
  VOICE_MAX_MS,
  VOICE_MIN_MS,
  recorderErrorMessage,
  voiceSummaryReady,
  type VoiceLanguage,
} from "../../../../shared/voice-config";
import { transcribeVoice as defaultTranscribeVoice } from "../../services/agent";
import {
  cancelDesktopVoice,
  getDesktopVoiceTransport,
  startDesktopVoice,
  stopDesktopVoice,
  subscribeDesktopVoiceEvents,
  transcribeLocalVoice as defaultTranscribeLocalVoice,
  type DesktopVoiceNativeEvent,
  type DesktopVoiceTransport,
} from "../../services/desktop-voice";
import { currentBotId } from "../../state/bots";
import { voicePhase as petVoicePhase } from "../../state/desktop-voice";
import { notify, type FeedbackLevel } from "../../state/feedback";
import { connected, runtime } from "../../state/runtime";
import {
  appendComposerDraft,
  openModal,
  requestComposerFocus,
  settingsSection,
} from "../../state/ui";

export type ComposerVoicePhase = "idle" | "starting" | "recording" | "recognizing";

export interface ComposerVoiceTarget {
  id: string;
  disabledReason?: string;
}

export type ComposerVoiceTranscribeFn = (
  wavBase64: string,
  durationMs: number,
) => Promise<{ ok: boolean; text?: string; message?: string }>;

export type ComposerLocalVoiceTranscribeFn = (
  modelPath: string,
  wavBase64: string,
  language: VoiceLanguage,
) => Promise<{ ok: boolean; text?: string; message?: string }>;

export const COMPOSER_VOICE_WAVE_BARS = 5;
const EMPTY_LEVELS: readonly number[] = Array(COMPOSER_VOICE_WAVE_BARS).fill(0);
const FEEDBACK_ID = "composer-voice";
const TICK_INTERVAL_MS = 150;

/** Formats recording duration as `m:ss` (e.g. `0:00`, `0:12`, `1:00`). */
export function formatVoiceDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

interface ActiveSession {
  generation: number;
  botId: string;
  startedAt: number;
}

const phase = signal<ComposerVoicePhase>("idle");
const elapsedMs = signal(0);
const levels = signal<readonly number[]>(EMPTY_LEVELS);
const targetBotId = signal("");

let generation = 0;
let session: ActiveSession | null = null;
let ticker: ReturnType<typeof setInterval> | null = null;
let unsubscribeEvents: (() => void) | null = null;
let subscribedTransport: DesktopVoiceTransport | null = null;
let disconnectWatcherInstalled = false;
let wasConnected = false;

let transcriber: ComposerVoiceTranscribeFn = defaultTranscribeVoice;
let localTranscriber: ComposerLocalVoiceTranscribeFn = defaultTranscribeLocalVoice;

export function composerVoicePhase(): ComposerVoicePhase {
  return phase();
}

export function composerVoiceElapsedMs(): number {
  return elapsedMs();
}

export function composerVoiceLevels(): readonly number[] {
  return levels();
}

export function composerVoiceTargetBotId(): string {
  return targetBotId();
}

export function setComposerVoiceTranscriber(fn: ComposerVoiceTranscribeFn) {
  transcriber = fn;
}

export function resetComposerVoiceTranscriber() {
  transcriber = defaultTranscribeVoice;
}

export function setComposerLocalVoiceTranscriber(fn: ComposerLocalVoiceTranscribeFn) {
  localTranscriber = fn;
}

export function resetComposerLocalVoiceTranscriber() {
  localTranscriber = defaultTranscribeLocalVoice;
}

function stopTicker() {
  if (ticker !== null) {
    clearInterval(ticker);
    ticker = null;
  }
}

function resetState() {
  stopTicker();
  batch(() => {
    phase.set("idle");
    elapsedMs.set(0);
    levels.set(EMPTY_LEVELS);
    targetBotId.set("");
  });
}

function reasonText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isDisconnectReason(message: string): boolean {
  return /已退出|断开|发送失败|未连接|disconnect/i.test(message);
}

function ensureVoiceSubscriptions() {
  const current = getDesktopVoiceTransport();
  if (!unsubscribeEvents || subscribedTransport !== current) {
    unsubscribeEvents?.();
    subscribedTransport = current;
    unsubscribeEvents = subscribeDesktopVoiceEvents(handleNativeEvent);
  }
  if (!disconnectWatcherInstalled) {
    disconnectWatcherInstalled = true;
    wasConnected = untracked(connected);
    effect(() => {
      const nowConnected = connected();
      const isLocal = untracked(() => runtime().voiceConfig?.provider === "local");
      if (wasConnected && !nowConnected && untracked(phase) === "recognizing" && !isLocal) {
        ++generation;
        session = null;
        resetState();
        notify("error", "连接已断开，请重试", FEEDBACK_ID);
      }
      wasConnected = nowConnected;
    });
  }
}

function handleNativeEvent(event: DesktopVoiceNativeEvent) {
  if (!session) return;
  if (event.type === "level") {
    if (untracked(phase) === "recording") {
      const clamped = Math.min(1, Math.max(0, Number(event.level) || 0));
      levels.set([...untracked(levels).slice(1), clamped]);
    }
    return;
  }
  if (event.type === "limit_reached") {
    if (untracked(phase) !== "recording") return;
    notify("info", "已达到 60 秒上限，正在识别", FEEDBACK_ID);
    void finishRecording();
    return;
  }
  if (event.type === "interrupted") {
    const cur = untracked(phase);
    if (cur === "starting" || cur === "recording") {
      const msg = event.reason ? recorderErrorMessage(event.reason) : "录音已中断";
      cancelComposerVoiceSession(msg, "error");
    }
  }
}

/** Cancels an active composer recording/recognition session if one is running. */
export function cancelComposerVoiceSession(message?: string, level: FeedbackLevel = "info") {
  const was = untracked(phase);
  if (was === "idle" && !session) return;
  ++generation;
  session = null;
  resetState();
  if (was === "starting" || was === "recording") {
    void cancelDesktopVoice();
  }
  if (message) {
    notify(level, message, FEEDBACK_ID);
  }
}

async function finishRecording(): Promise<void> {
  const active = session;
  if (!active || untracked(phase) !== "recording" || active.generation !== generation) return;

  stopTicker();
  batch(() => {
    levels.set(EMPTY_LEVELS);
    phase.set("recognizing");
  });

  let recorded: { wavBase64: string; durationMs: number };
  try {
    recorded = await stopDesktopVoice();
  } catch (error) {
    if (active.generation === generation && session === active) {
      ++generation;
      session = null;
      resetState();
      notify("error", recorderErrorMessage(reasonText(error)), FEEDBACK_ID);
    }
    return;
  }

  if (active.generation !== generation || session !== active) return;

  if (!recorded.wavBase64 || recorded.durationMs < VOICE_MIN_MS) {
    ++generation;
    session = null;
    resetState();
    notify("info", "说话时间太短，请重新录音", FEEDBACK_ID);
    return;
  }

  if (recorded.durationMs > VOICE_MAX_MS + 1_000) {
    ++generation;
    session = null;
    resetState();
    notify("warning", "录音过长，请缩短后重试", FEEDBACK_ID);
    return;
  }

  const voiceCfg = untracked(() => runtime().voiceConfig);
  const useLocal = voiceCfg?.provider === "local";

  if (!useLocal && !untracked(connected)) {
    ++generation;
    session = null;
    resetState();
    notify("error", "连接已断开，请重试", FEEDBACK_ID);
    return;
  }

  let result: { ok: boolean; text?: string; message?: string };
  try {
    if (useLocal) {
      const modelPath = voiceCfg.local?.modelPath?.trim() ?? "";
      if (!modelPath) {
        result = { ok: false, message: "未配置本地语音模型，请前往「我的设置 → 通用」配置" };
      } else {
        result = await localTranscriber(modelPath, recorded.wavBase64, voiceCfg.language);
      }
    } else {
      result = await transcriber(recorded.wavBase64, recorded.durationMs);
    }
  } catch (error) {
    if (active.generation === generation && session === active) {
      ++generation;
      session = null;
      resetState();
      const raw = reasonText(error);
      const msg = !useLocal && isDisconnectReason(raw) ? "连接已断开，请重试" : raw || "语音识别失败，请重试";
      notify("error", msg, FEEDBACK_ID);
    }
    return;
  }

  if (active.generation !== generation || session !== active) return;

  ++generation;
  session = null;
  resetState();

  if (!result.ok) {
    notify("error", result.message || "语音识别失败，请重试", FEEDBACK_ID);
    return;
  }

  const transcript = (result.text ?? "").trim();
  if (!transcript) {
    notify("info", "没有识别到文字", FEEDBACK_ID);
    return;
  }

  // Always insert into the originating Bot's draft without auto-sending so the user can review or edit.
  appendComposerDraft(active.botId, transcript);
  if (untracked(currentBotId) === active.botId) {
    requestComposerFocus();
  }
}

/** Toggles click-to-record voice input in the desktop chat composer. */
export async function toggleComposerVoice(target: ComposerVoiceTarget | undefined): Promise<void> {
  ensureVoiceSubscriptions();
  const cur = untracked(phase);

  if (cur === "recording") {
    await finishRecording();
    return;
  }
  if (cur === "starting") {
    cancelComposerVoiceSession();
    return;
  }
  if (cur === "recognizing") {
    return;
  }

  if (untracked(petVoicePhase) !== "idle") {
    notify("info", "桌面宠物正在语音输入，请稍候", FEEDBACK_ID);
    return;
  }

  if (!target || !target.id) {
    notify("warning", "当前没有可输入消息的对话", FEEDBACK_ID);
    return;
  }

  if (target.disabledReason) {
    notify("warning", target.disabledReason, FEEDBACK_ID);
    return;
  }

  const voiceConfig = untracked(() => runtime().voiceConfig);
  if (!voiceSummaryReady(voiceConfig)) {
    notify("warning", "尚未配置语音识别服务，请先在「我的设置 → 通用」配置", FEEDBACK_ID, {
      action: {
        label: "前往设置",
        testID: "composer-voice-open-settings",
        onPress: () => {
          settingsSection.set("general");
          openModal("settings");
        },
      },
    });
    return;
  }

  const gen = ++generation;
  const active: ActiveSession = {
    generation: gen,
    botId: target.id,
    startedAt: Date.now(),
  };
  session = active;

  batch(() => {
    targetBotId.set(target.id);
    elapsedMs.set(0);
    levels.set(EMPTY_LEVELS);
    phase.set("starting");
  });

  try {
    await startDesktopVoice();
  } catch (error) {
    if (gen === generation && session === active) {
      ++generation;
      session = null;
      resetState();
      notify("error", recorderErrorMessage(reasonText(error)), FEEDBACK_ID);
    }
    return;
  }

  if (gen !== generation || session !== active) {
    void cancelDesktopVoice();
    return;
  }

  active.startedAt = Date.now();
  batch(() => {
    elapsedMs.set(0);
    phase.set("recording");
  });
  stopTicker();
  ticker = setInterval(() => {
    if (session === active && untracked(phase) === "recording") {
      elapsedMs.set(Math.min(VOICE_MAX_MS, Date.now() - active.startedAt));
    }
  }, TICK_INTERVAL_MS);
}

/** Test-only reset for isolated composer voice tests. */
export function resetComposerVoiceStateForTests() {
  ++generation;
  session = null;
  resetState();
  unsubscribeEvents?.();
  unsubscribeEvents = null;
  subscribedTransport = null;
  transcriber = defaultTranscribeVoice;
  localTranscriber = defaultTranscribeLocalVoice;
}
