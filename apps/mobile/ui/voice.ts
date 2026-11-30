import { cleanup, computed, host, signal } from "nsh";
import type { ChatDraft } from "./drafts.ts";
import { readVoice, saveVoice } from "./storage.ts";
import {
  asrErrorMessage, buildAsrRequest, defaultVoiceConfig, isVoiceCancelSlide, joinTranscript, normalizeVoiceConfig,
  parseAsrResponse, recorderErrorMessage, voiceDelivery, voiceReady, VOICE_MIN_MS, VOICE_TIMEOUT_MS,
  type VoiceConfig,
} from "./voice-config.ts";

export const voiceConfig = signal<VoiceConfig>(defaultVoiceConfig());
let loaded: Promise<void> | undefined;
export function loadVoiceConfig() {
  return loaded ??= readVoice().then(v => { voiceConfig.set(normalizeVoiceConfig(v)); }).catch(() => { loaded = undefined; });
}
export async function saveVoiceConfig(next: VoiceConfig) {
  await saveVoice(next);
  voiceConfig.set(next);
}

const reason = (e: unknown) => e instanceof Error ? e.message : String(e);
/** Calls one of the cloud services with a WAV; resolves with its transcript, or rejects in the user's words. */
export async function transcribe(config: VoiceConfig, wavBase64: string, signal?: AbortSignal) {
  const request = buildAsrRequest(config, wavBase64);
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), VOICE_TIMEOUT_MS);
  const stop = () => timeout.abort();
  signal?.addEventListener("abort", stop);
  let response: Response;
  try {
    response = await fetch(request.url, { method: "POST", headers: request.headers, body: request.body, signal: timeout.signal });
  } catch {
    if (signal?.aborted) throw new DOMException("cancelled", "AbortError");
    throw new Error(timeout.signal.aborted ? "识别超时，请检查网络后重试" : "无法连接识别服务，请检查网络和服务地址");
  } finally { clearTimeout(timer); signal?.removeEventListener("abort", stop); }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new Error(asrErrorMessage(response.status, body));
  return parseAsrResponse(body);
}

/** One second of 16 kHz silence: enough for a service to check the key and the model without hearing anyone. */
export function silentWav() {
  const samples = 16000, bytes = new Uint8Array(44 + samples * 2), view = new DataView(bytes.buffer);
  const tag = (at: number, s: string) => { for (let i = 0; i < 4; i++) bytes[at + i] = s.charCodeAt(i); };
  tag(0, "RIFF"); view.setUint32(4, 36 + samples * 2, true); tag(8, "WAVE"); tag(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); tag(36, "data"); view.setUint32(40, samples * 2, true);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export type VoicePhase = "idle" | "starting" | "recording" | "recognizing";
type HoldOutcome = "active" | "released" | "cancelled" | "terminated";
type Recording = { audio: string; durationMs: number };
type Session = {
  generation: number;
  draft: ChatDraft;
  config: VoiceConfig;
  requestedAt: number;
  hold: HoldOutcome;
  startY?: number;
  abort?: AbortController;
};

/**
 * The chat composer's hold-to-talk voice input: hold to record, slide up to cancel, release to recognize,
 * then either send directly or fill the editable draft. Every step checks its generation, so a cancel,
 * gesture interruption or late answer never sends twice or into another Bot.
 */
export function createVoiceInput(p: {
  /** The open chat's draft, when it is ready. */
  draft: () => ChatDraft | null;
  /** The draft of the chat on screen, if any; a late transcript for the same Bot goes there. */
  onScreen: () => ChatDraft | null;
  /** Whether a transcript may leave through the existing send now (connected, not sending, no unconfirmed send). */
  canSend: () => boolean;
  send: () => void;
  error: (message: string) => void;
  info: (message: string) => void;
  /** Recording began: earlier feedback (a permission refusal) no longer applies. */
  started?: () => void;
}) {
  const phase = signal<VoicePhase>("idle"), elapsed = signal(0), levels = signal<number[]>(Array(24).fill(0));
  const cancelling = signal(false), activeHold = signal(false);
  const holding = computed(() => activeHold() && phase() === "recording");
  let generation = 0, session: Session | undefined, ticker: ReturnType<typeof setInterval> | undefined, startedAt = 0;
  const stopTicker = () => { clearInterval(ticker); ticker = undefined; };
  const reset = () => { stopTicker(); activeHold.set(false); cancelling.set(false); elapsed.set(0); levels.set(Array(24).fill(0)); phase.set("idle"); };

  host.on<number>("voice.level", v => { if (phase() === "recording") levels.set([...levels().slice(1), Math.max(0, Math.min(1, Number(v) || 0))]); });
  host.on("voice.limit", () => {
    if (phase() !== "recording") return;
    if (cancelling()) { cancel("已取消"); return; }
    if (session && session.generation === generation) session.hold = "released";
    activeHold.set(false);
    p.info("已达到 60 秒上限，正在识别");
    void finish();
  });
  host.on("voice.interrupted", () => { if (phase() === "starting" || phase() === "recording") cancel("录音已中断"); });

  async function holdStart(pageY?: number) {
    if (phase() !== "idle") return;
    const config = voiceConfig(), draft = p.draft();
    if (!voiceReady(config)) { p.error("请先在「我的设置」配置语音识别"); return; }
    if (!draft?.ready()) return;
    const n = ++generation;
    const s: Session = {
      generation: n,
      draft,
      config,
      requestedAt: Date.now(),
      hold: "active",
      ...(typeof pageY === "number" && Number.isFinite(pageY) ? { startY: pageY } : {}),
    };
    session = s;
    cancelling.set(false);
    activeHold.set(true);
    phase.set("starting");
    try { await host.call("voice.start", null, { timeout: 0 }); }
    catch (e) {
      if (n === generation) { session = undefined; reset(); p.error(recorderErrorMessage(reason(e))); }
      return;
    }
    if (n !== generation || session !== s) { void host.call("voice.cancel").catch(() => {}); return; }
    if (s.hold !== "active") {
      ++generation; session = undefined; reset();
      void host.call("voice.cancel").catch(() => {});
      if (s.hold === "cancelled") p.info("已取消");
      else if (Date.now() - s.requestedAt >= 400) p.info("麦克风权限已开启，请按住麦克风说话");
      else if (s.hold === "released") p.info("说话时间太短，请按住麦克风");
      else p.info("录音已中断");
      return;
    }
    startedAt = Date.now(); elapsed.set(0); phase.set("recording");
    p.started?.();
    ticker = setInterval(() => elapsed.set(Date.now() - startedAt), 250);
  }

  function holdMove(pageY: number) {
    const s = session;
    if (!s || s.generation !== generation || s.hold !== "active") return;
    if (phase() !== "starting" && phase() !== "recording") return;
    if (!Number.isFinite(pageY)) return;
    if (s.startY === undefined) { s.startY = pageY; return; }
    cancelling.set(isVoiceCancelSlide(s.startY, pageY));
  }

  function holdRelease() {
    const s = session;
    if (!s || s.generation !== generation || s.hold !== "active") return;
    if (phase() === "starting") {
      s.hold = cancelling() ? "cancelled" : "released";
      activeHold.set(false);
      cancelling.set(false);
      return;
    }
    if (phase() === "recording") {
      if (cancelling()) { cancel("已取消"); return; }
      s.hold = "released";
      activeHold.set(false);
      void finish();
    }
  }

  function holdTerminate() {
    const s = session;
    if (!s || s.generation !== generation || s.hold !== "active") return;
    if (phase() === "starting") {
      s.hold = "terminated";
      activeHold.set(false);
      cancelling.set(false);
      return;
    }
    if (phase() === "recording") cancel("录音已中断");
  }

  async function finish() {
    const s = session;
    if (phase() !== "recording" || !s || s.generation !== generation) return;
    stopTicker(); activeHold.set(false); cancelling.set(false); phase.set("recognizing");
    let recording: Recording;
    try { recording = await host.call<Recording>("voice.stop", null, { timeout: 15000 }); }
    catch (e) { if (s.generation === generation) { ++generation; session = undefined; reset(); p.error(recorderErrorMessage(reason(e))); } return; }
    if (s.generation !== generation) return;
    if (!recording.audio || recording.durationMs < VOICE_MIN_MS) { ++generation; session = undefined; reset(); p.info("说话时间太短，请按住麦克风"); return; }
    s.abort = new AbortController();
    let transcript: string;
    try { transcript = await transcribe(s.config, recording.audio, s.abort.signal); }
    catch (e) {
      if (s.generation === generation) { ++generation; session = undefined; reset(); if (!(e instanceof DOMException && e.name === "AbortError")) p.error(reason(e)); }
      return;
    }
    if (s.generation !== generation) return;
    ++generation; session = undefined; reset();
    if (!transcript) { p.info("没有识别到文字"); return; }
    deliver(s, transcript);
  }

  function deliver(s: Session, transcript: string) {
    const shown = p.onScreen();
    // The same Bot reopened while recognizing has a fresh draft object for the same key: write there.
    const draft = shown?.key === s.draft.key ? shown : s.draft;
    const here = shown === draft;
    const content = { text: draft.text(), images: draft.images().length };
    if (here && voiceDelivery(s.config.sendMode, content) === "send" && p.canSend()) {
      draft.setText(transcript);
      p.send();
      return;
    }
    draft.setText(joinTranscript(draft.text(), transcript));
    if (!here) return;
    if (s.config.sendMode === "direct") p.info(content.text.trim() || content.images ? "已填入输入框，确认草稿后再发送" : "暂时无法发送，识别结果已填入输入框");
  }

  /** Stops whatever runs: recording is dropped, a recognition in flight is aborted and its answer ignored. */
  function cancel(message?: string) {
    const was = phase();
    if (was === "idle") return;
    ++generation; session?.abort?.abort(); session = undefined; reset();
    if (was === "starting" || was === "recording") void host.call("voice.cancel").catch(() => {});
    if (message) p.info(message);
  }

  /** Leaving the chat stops the microphone; a recognition already under way still lands in its own Bot's draft. */
  function leave() {
    const was = phase(), s = session;
    if (was === "starting" || was === "recording") { cancel(); return; }
    if (was === "recognizing" && s) s.config = { ...s.config, sendMode: "confirm" };
  }
  cleanup(leave);

  return { phase, elapsed, levels, holding, cancelling, holdStart, holdMove, holdRelease, holdTerminate, cancel, leave };
}