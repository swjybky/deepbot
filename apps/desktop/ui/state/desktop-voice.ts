import { batch, Clipboard, effect, signal, untracked } from "nsh";
import { isAvailable as desktopAvailable, Window } from "nsh/desktop";
import {
  VOICE_MAX_MS,
  VOICE_MIN_MS,
  recorderErrorMessage,
  voiceSummaryReady,
  type VoiceLanguage,
} from "../../../shared/voice-config";
import { transcribeVoice as defaultTranscribeVoice } from "../services/agent";
import { focusDesktopMainWindow, type PetBotOption, type PetVoicePhase, type PetVoiceRenderState } from "../services/desktop-pet";
import {
  cancelDesktopVoice,
  getDesktopVoiceTransport,
  startDesktopVoice,
  startDesktopVoiceEventLoop,
  stopDesktopVoice,
  transcribeLocalVoice as defaultTranscribeLocalVoice,
  type DesktopVoiceNativeEvent,
  type DesktopVoiceTransport,
} from "../services/desktop-voice";
import { bots } from "./bots";
import { notify } from "./feedback";
import { preferences } from "./preferences";
import { command, connected, hasCurrentSnapshot, requestStatus, runtime } from "./runtime";
import {
  appendComposerDraft,
  closeModal,
  modal,
  openBot,
  requestChatScrollToBottom,
  requestComposerFocus,
} from "./ui";

export type VoiceTranscribeFn = (
  wavBase64: string,
  durationMs: number,
) => Promise<{ ok: boolean; text?: string; message?: string }>;

export type LocalVoiceTranscribeFn = (
  modelPath: string,
  wavBase64: string,
  language: VoiceLanguage,
) => Promise<{ ok: boolean; text?: string; message?: string }>;

export interface PetVoiceFeedbackOptions {
  idPrefix?: string;
  ttlMs?: number;
  badgeLabel?: string;
}

export type PetVoiceFeedbackHandler = (
  bot: { id: string; name: string; color: string },
  message: string,
  options?: PetVoiceFeedbackOptions,
) => void;

type PendingHoldOutcome = "active" | "released" | "cancelled";

interface ActiveVoiceSession {
  generation: number;
  target: PetBotOption;
  holdOutcome: PendingHoldOutcome;
  startedAt: number;
}

const DEFAULT_BOT_FALLBACK = { id: "", name: "DeepBot", color: "#6A2CF0" };
const TICK_INTERVAL_MS = 150;
const ERROR_TOAST_TTL_MS = 4_000;
const RECEIPT_TOAST_TTL_MS = 4_000;

const phase = signal<PetVoicePhase>("idle");
const holdReleasedWhileStarting = signal(false);
const elapsedMs = signal(0);
const level = signal(0);
const cancelling = signal(false);
const lockedTargetBotId = signal("");
const pendingReceipts = signal<readonly {
  id: string;
  generation: number;
  target: PetBotOption;
  transcript: string;
}[]>([]);

let generation = 0;
let session: ActiveVoiceSession | null = null;
let ticker: ReturnType<typeof setInterval> | null = null;
let stopVoiceEventLoop: (() => void) | null = null;
let voiceEventLoopTransport: DesktopVoiceTransport | null = null;
let watchersInstalled = false;
let wasConnected = false;

let transcriber: VoiceTranscribeFn = defaultTranscribeVoice;
let localTranscriber: LocalVoiceTranscribeFn = defaultTranscribeLocalVoice;
let feedbackHandler: PetVoiceFeedbackHandler | null = null;

export function voicePhase(): PetVoicePhase {
  return phase();
}

export function voiceElapsedMs(): number {
  return elapsedMs();
}

export function voiceLevel(): number {
  return level();
}

export function voiceCancelling(): boolean {
  return cancelling();
}

export function voiceLockedTargetBotId(): string {
  return lockedTargetBotId();
}

/** Render payload pushed to the native pet window; omitted while idle or already released before stream start. */
export function petVoiceRenderState(): PetVoiceRenderState | undefined {
  const cur = phase();
  if (cur === "idle") return undefined;
  if (cur === "starting" && holdReleasedWhileStarting()) return undefined;
  return {
    phase: cur,
    elapsedMs: elapsedMs(),
    level: level(),
    cancelling: cancelling(),
  };
}

export function setPetVoiceFeedbackHandler(handler: PetVoiceFeedbackHandler | null) {
  feedbackHandler = handler;
}

export function setVoiceTranscriber(fn: VoiceTranscribeFn) {
  transcriber = fn;
}

export function resetVoiceTranscriber() {
  transcriber = defaultTranscribeVoice;
}

export function setLocalVoiceTranscriber(fn: LocalVoiceTranscribeFn) {
  localTranscriber = fn;
}

export function resetLocalVoiceTranscriber() {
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
    holdReleasedWhileStarting.set(false);
    elapsedMs.set(0);
    level.set(0);
    cancelling.set(false);
    lockedTargetBotId.set("");
  });
}

function emitFeedback(
  bot: { id: string; name: string; color: string } | undefined,
  message: string,
  options?: PetVoiceFeedbackOptions,
) {
  feedbackHandler?.(bot ?? DEFAULT_BOT_FALLBACK, message, options);
}

function reasonText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isDisconnectReason(message: string): boolean {
  return /已退出|断开|发送失败|未连接|disconnect/i.test(message);
}

function summarizeTranscript(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= 32) return singleLine;
  return `${singleLine.slice(0, 32)}…`;
}

function focusMainWindowBestEffort() {
  void focusDesktopMainWindow();
  if (desktopAvailable) {
    try {
      Window.orderFront();
    } catch {}
  }
}

function offerTranscriptCopy(target: PetBotOption, transcript: string, uncertain = false) {
  focusMainWindowBestEffort();
  const message = uncertain
    ? `无法确认 ${target.name} 是否收到语音，请核实后再发送`
    : `${target.name} 已不可用，语音未发送`;
  notify("error", message, "pet-voice-unsent", {
    action: {
      label: "复制转写",
      onPress: () => {
        void Clipboard.writeText(transcript).then(
          () => notify("success", "已复制转写"),
          () => notify("error", "转写复制失败"),
        );
      },
    },
  });
  emitFeedback(target, `${message}，可在主窗口复制转写`, { idPrefix: "voice:error" });
}

function watchSendReceipts() {
  const pending = pendingReceipts();
  if (!pending.length) return;
  const waiting = pending.filter(receipt => {
    const status = requestStatus(receipt.id);
    if (status?.status === "pending") return true;
    const { target, transcript } = receipt;
    untracked(() => {
      if (!status) {
        // A revoked share can drop a command after it reached the owner but before acknowledgement.
        offerTranscriptCopy(target, transcript, true);
      } else if (status.status === "failed") {
        if (!bots().some(b => b.id === target.id && !b.hidden)) {
          offerTranscriptCopy(target, transcript);
          return;
        }
        appendComposerDraft(target.id, transcript);
        emitFeedback(target, `发送失败，转写已放回 ${target.name} 的草稿`, { idPrefix: "voice:error" });
      } else if (status.status === "succeeded" && receipt.generation === generation) {
        emitFeedback(target, `已发给 ${target.name}：${summarizeTranscript(transcript)}`, {
          idPrefix: "voice:sent", ttlMs: RECEIPT_TOAST_TTL_MS, badgeLabel: "语音已发送",
        });
      }
    });
    return false;
  });
  if (waiting.length !== pending.length) pendingReceipts.set(waiting);
}

function deliverTranscript(target: PetBotOption, transcript: string) {
  const live = untracked(bots).find(b => b.id === target.id && !b.hidden);
  if (!live) return offerTranscriptCopy(target, transcript);
  const autoSend = untracked(() => preferences().desktopPetVoiceAutoSend);
  if (autoSend && untracked(hasCurrentSnapshot) && live.threadId && !live.readOnlyReason) {
    const threadId = live.threadId;
    const id = command({ type: "message.send", botId: live.id, threadId, text: transcript });
    // The transport replays unacknowledged commands. Only an explicit rejection is safe to restore as a draft.
    pendingReceipts.set([...untracked(pendingReceipts), { id, generation, target, transcript }]);
    emitFeedback(target, `正在发给 ${live.name}，等待确认`, { idPrefix: "voice:pending" });
    return;
  }

  // Auto-send disabled, or target Bot became read-only / disconnected: preserve transcript in composer draft.
  focusMainWindowBestEffort();
  if (untracked(modal) !== null) closeModal();
  openBot(live.id);
  appendComposerDraft(live.id, transcript);
  requestComposerFocus();
  requestChatScrollToBottom();
  const notice = autoSend
    ? live.readOnlyReason
      ? `${live.readOnlyReason}，识别结果已填入输入框`
      : "暂时无法发送，识别结果已填入输入框"
    : "识别完成，已填入输入框，请确认后发送";
  emitFeedback(
    { id: live.id, name: live.name, color: live.color },
    notice,
    { idPrefix: "voice:draft", ttlMs: ERROR_TOAST_TTL_MS, badgeLabel: "语音识别" },
  );
}

/** Starts hold-to-talk for the locked target Bot (or surfaces clear actionable feedback). */
export async function handlePetVoiceHoldStart(target: PetBotOption | undefined): Promise<void> {
  if (untracked(phase) !== "idle") return;

  if (!target) {
    emitFeedback(DEFAULT_BOT_FALLBACK, "暂无可发送消息的 Bot", {
      idPrefix: "voice:error",
      ttlMs: ERROR_TOAST_TTL_MS,
      badgeLabel: "无法录音",
    });
    return;
  }

  if (target.disabledReason) {
    emitFeedback(target, target.disabledReason, {
      idPrefix: "voice:error",
      ttlMs: ERROR_TOAST_TTL_MS,
      badgeLabel: "暂不可发送",
    });
    return;
  }

  const voiceConfig = untracked(() => runtime().voiceConfig);
  if (!voiceSummaryReady(voiceConfig)) {
    emitFeedback(target, "未配置语音识别，点击前往设置", {
      idPrefix: "voice:settings",
      ttlMs: ERROR_TOAST_TTL_MS,
      badgeLabel: "未配置语音",
    });
    return;
  }

  const gen = ++generation;
  const active: ActiveVoiceSession = {
    generation: gen,
    target,
    holdOutcome: "active",
    startedAt: Date.now(),
  };
  session = active;

  batch(() => {
    lockedTargetBotId.set(target.id);
    holdReleasedWhileStarting.set(false);
    cancelling.set(false);
    level.set(0);
    elapsedMs.set(0);
    phase.set("starting");
  });

  try {
    await startDesktopVoice();
  } catch (error) {
    if (gen === generation && session === active) {
      ++generation;
      session = null;
      resetState();
      emitFeedback(target, recorderErrorMessage(reasonText(error)), {
        idPrefix: "voice:error",
        ttlMs: ERROR_TOAST_TTL_MS,
        badgeLabel: "录音失败",
      });
    }
    return;
  }

  if (gen !== generation || session !== active) {
    void cancelDesktopVoice();
    return;
  }

  if (active.holdOutcome !== "active") {
    ++generation;
    session = null;
    resetState();
    void cancelDesktopVoice();
    if (active.holdOutcome === "cancelled") {
      emitFeedback(target, "已取消录音", { idPrefix: "voice:cancelled", ttlMs: 2_000 });
    } else {
      emitFeedback(target, "说话时间太短，请按住说话", {
        idPrefix: "voice:short",
        ttlMs: ERROR_TOAST_TTL_MS,
      });
    }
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

/** Tracks whether the pointer is currently in the >= 64px drag-away cancel zone. */
export function handlePetVoiceCancelZone(nextCancelling: boolean) {
  const cur = untracked(phase);
  if (cur !== "starting" && cur !== "recording") return;
  if (untracked(cancelling) !== nextCancelling) {
    cancelling.set(nextCancelling);
  }
}

/** Ends or cancels an active hold-to-talk gesture. */
export function handlePetVoiceHoldEnd(cancelled: boolean): Promise<void> {
  const active = session;
  const cur = untracked(phase);
  if (!active) return Promise.resolve();

  const shouldCancel = cancelled || untracked(cancelling);
  if (cur === "starting") {
    active.holdOutcome = shouldCancel ? "cancelled" : "released";
    batch(() => {
      holdReleasedWhileStarting.set(true);
      cancelling.set(false);
    });
    return Promise.resolve();
  }

  if (cur === "recording") {
    if (shouldCancel) {
      cancelPetVoiceSession("已取消录音");
      return Promise.resolve();
    }
    return finishPetVoiceRecording();
  }

  return Promise.resolve();
}

export function cancelPetVoiceSession(message?: string) {
  const was = untracked(phase);
  const target = session?.target;
  if (was === "idle" && !session) return;
  ++generation;
  session = null;
  resetState();
  if (was === "starting" || was === "recording") {
    void cancelDesktopVoice();
  }
  if (message) {
    emitFeedback(target, message, { idPrefix: "voice:cancelled", ttlMs: 2_500 });
  }
}

async function finishPetVoiceRecording(): Promise<void> {
  const active = session;
  if (!active || untracked(phase) !== "recording" || active.generation !== generation) return;

  stopTicker();
  batch(() => {
    cancelling.set(false);
    level.set(0);
    phase.set("recognizing");
  });
  emitFeedback(active.target, "正在识别中…", {
    idPrefix: "voice:recognizing",
    ttlMs: 30_000,
    badgeLabel: "识别中",
  });

  let recorded: { wavBase64: string; durationMs: number };
  try {
    recorded = await stopDesktopVoice();
  } catch (error) {
    if (active.generation === generation && session === active) {
      ++generation;
      session = null;
      resetState();
      emitFeedback(active.target, recorderErrorMessage(reasonText(error)), {
        idPrefix: "voice:error",
        ttlMs: ERROR_TOAST_TTL_MS,
        badgeLabel: "录音失败",
      });
    }
    return;
  }

  if (active.generation !== generation || session !== active) return;

  if (!recorded.wavBase64 || recorded.durationMs < VOICE_MIN_MS) {
    ++generation;
    session = null;
    resetState();
    emitFeedback(active.target, "说话时间太短，请按住说话", {
      idPrefix: "voice:short",
      ttlMs: ERROR_TOAST_TTL_MS,
    });
    return;
  }

  if (recorded.durationMs > VOICE_MAX_MS + 1_000) {
    ++generation;
    session = null;
    resetState();
    emitFeedback(active.target, "录音过长，请缩短后重试", {
      idPrefix: "voice:long",
      ttlMs: ERROR_TOAST_TTL_MS,
    });
    return;
  }

  const voiceCfg = untracked(() => runtime().voiceConfig);
  const useLocal = voiceCfg?.provider === "local";

  if (!useLocal && !untracked(connected)) {
    ++generation;
    session = null;
    resetState();
    emitFeedback(active.target, "连接已断开，请重试", {
      idPrefix: "voice:error",
      ttlMs: ERROR_TOAST_TTL_MS,
      badgeLabel: "识别失败",
    });
    return;
  }

  let result: { ok: boolean; text?: string; message?: string };
  try {
    if (useLocal) {
      const modelPath = voiceCfg.local?.modelPath?.trim() ?? "";
      if (!modelPath) {
        result = { ok: false, message: "未配置本地语音模型，请前往「我的设置」配置" };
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
      const userMsg = !useLocal && isDisconnectReason(raw) ? "连接已断开，请重试" : raw || "语音识别失败，请重试";
      emitFeedback(active.target, userMsg, {
        idPrefix: "voice:error",
        ttlMs: ERROR_TOAST_TTL_MS,
        badgeLabel: "识别失败",
      });
    }
    return;
  }

  if (active.generation !== generation || session !== active) return;

  ++generation;
  session = null;
  resetState();

  if (!result.ok) {
    emitFeedback(active.target, result.message || "语音识别失败，请重试", {
      idPrefix: "voice:error",
      ttlMs: ERROR_TOAST_TTL_MS,
      badgeLabel: "识别失败",
    });
    return;
  }

  const transcript = (result.text ?? "").trim();
  if (!transcript) {
    emitFeedback(active.target, "没有识别到文字", {
      idPrefix: "voice:empty",
      ttlMs: ERROR_TOAST_TTL_MS,
    });
    return;
  }

  deliverTranscript(active.target, transcript);
}

export function handleDesktopVoiceNativeEvent(event: DesktopVoiceNativeEvent) {
  if (event.type === "level") {
    if (untracked(phase) === "recording") {
      level.set(Math.min(1, Math.max(0, Number(event.level) || 0)));
    }
    return;
  }
  if (event.type === "limit_reached") {
    if (untracked(phase) !== "recording") return;
    if (untracked(cancelling)) {
      cancelPetVoiceSession("已取消录音");
      return;
    }
    emitFeedback(session?.target, "已达到 60 秒上限，正在识别", {
      idPrefix: "voice:limit",
      ttlMs: 2_500,
    });
    void finishPetVoiceRecording();
    return;
  }
  if (event.type === "interrupted") {
    const cur = untracked(phase);
    if (cur === "starting" || cur === "recording") {
      const msg = event.reason ? recorderErrorMessage(event.reason) : "录音已中断";
      cancelPetVoiceSession(msg);
    }
  }
}

export function connectDesktopVoiceEvents(): () => void {
  const current = getDesktopVoiceTransport();
  if (!stopVoiceEventLoop || voiceEventLoopTransport !== current) {
    stopVoiceEventLoop?.();
    voiceEventLoopTransport = current;
    stopVoiceEventLoop = startDesktopVoiceEventLoop(handleDesktopVoiceNativeEvent);
  }
  if (!watchersInstalled) {
    watchersInstalled = true;
    effect(watchSendReceipts);
    wasConnected = untracked(connected);
    effect(() => {
      const nowConnected = connected();
      const isLocal = untracked(() => runtime().voiceConfig?.provider === "local");
      if (wasConnected && !nowConnected && untracked(phase) === "recognizing" && !isLocal) {
        const target = session?.target;
        ++generation;
        session = null;
        resetState();
        emitFeedback(target, "连接已断开，请重试", {
          idPrefix: "voice:error",
          ttlMs: ERROR_TOAST_TTL_MS,
          badgeLabel: "识别失败",
        });
      }
      wasConnected = nowConnected;
    });
  }
  return () => {
    stopVoiceEventLoop?.();
    stopVoiceEventLoop = null;
    voiceEventLoopTransport = null;
  };
}

/** Test-only reset to keep isolated desktop voice tests deterministic. */
export function resetDesktopVoiceStateForTests() {
  ++generation;
  pendingReceipts.set([]);
  session = null;
  resetState();
  stopVoiceEventLoop?.();
  stopVoiceEventLoop = null;
  voiceEventLoopTransport = null;
  transcriber = defaultTranscribeVoice;
  localTranscriber = defaultTranscribeLocalVoice;
}
