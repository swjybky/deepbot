import type {
  DesktopVoiceModule as NativeDesktopVoiceModule,
  RecordedWav as NativeRecordedWav,
  VoiceCapability as NativeVoiceCapability,
  VoiceNativeEvent as NativeVoiceEvent,
} from "deepbot/native";

export interface VoiceCapability {
  supported: boolean;
  hasInputDevice: boolean;
  reason?: string;
  detail?: string;
}

export interface RecordedWav {
  wavBase64: string;
  durationMs: number;
}

export type DesktopVoiceNativeEvent =
  | { type: "level"; level: number }
  | { type: "limit_reached" }
  | { type: "interrupted"; reason?: string };

export interface DesktopVoiceTransport {
  probe(): Promise<VoiceCapability>;
  start(): Promise<void>;
  stop(): Promise<RecordedWav>;
  cancel(): Promise<void>;
  nextEvent?: () => Promise<DesktopVoiceNativeEvent | null>;
}

function normalizeCapability(raw: NativeVoiceCapability): VoiceCapability {
  return {
    supported: Boolean(raw.supported),
    hasInputDevice: Boolean(raw.hasInputDevice),
    ...(raw.reason ? { reason: raw.reason } : {}),
    ...(raw.detail ? { detail: raw.detail } : {}),
  };
}

function normalizeWav(raw: NativeRecordedWav): RecordedWav {
  return {
    wavBase64: typeof raw.wavBase64 === "string" ? raw.wavBase64 : "",
    durationMs: Number.isFinite(raw.durationMs) && raw.durationMs >= 0 ? Math.round(raw.durationMs) : 0,
  };
}

function normalizeEvent(raw: NativeVoiceEvent): DesktopVoiceNativeEvent | null {
  if (raw.kind === "level") {
    const level = typeof raw.level === "number" && Number.isFinite(raw.level) ? Math.min(1, Math.max(0, raw.level)) : 0;
    return { type: "level", level };
  }
  if (raw.kind === "limit_reached") {
    return { type: "limit_reached" };
  }
  if (raw.kind === "interrupted") {
    return { type: "interrupted", ...(raw.reason ? { reason: raw.reason } : {}) };
  }
  return null;
}

export function createNativeDesktopVoiceTransport(native: NativeDesktopVoiceModule): DesktopVoiceTransport {
  return {
    probe: async () => normalizeCapability(await native.probe()),
    start: async () => {
      await native.start();
    },
    stop: async () => normalizeWav(await native.stop()),
    cancel: async () => {
      await native.cancel();
    },
    nextEvent: async () => {
      while (true) {
        const raw = await native.nextEvent();
        if (!raw) return null;
        const normalized = normalizeEvent(raw);
        if (normalized) return normalized;
      }
    },
  };
}

export const noopDesktopVoiceTransport: DesktopVoiceTransport = {
  probe: async () => ({
    supported: false,
    hasInputDevice: false,
    reason: "audio-capture",
    detail: "当前环境不支持原生录音",
  }),
  start: async () => {
    throw new Error("audio-capture");
  },
  stop: async () => ({ wavBase64: "", durationMs: 0 }),
  cancel: async () => {},
};

let transport: DesktopVoiceTransport = noopDesktopVoiceTransport;
let eventLoopGeneration = 0;

export function getDesktopVoiceTransport(): DesktopVoiceTransport {
  return transport;
}

export function setDesktopVoiceTransport(next: DesktopVoiceTransport) {
  transport = next;
  eventLoopGeneration += 1;
}

export function resetDesktopVoiceTransport() {
  setDesktopVoiceTransport(noopDesktopVoiceTransport);
}

export async function probeDesktopVoice(): Promise<VoiceCapability> {
  try {
    return await transport.probe();
  } catch (error) {
    return {
      supported: false,
      hasInputDevice: false,
      reason: "audio-capture",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function startDesktopVoice(): Promise<void> {
  await transport.start();
}

export async function stopDesktopVoice(): Promise<RecordedWav> {
  return await transport.stop();
}

export async function cancelDesktopVoice(): Promise<void> {
  try {
    await transport.cancel();
  } catch {}
}

export function startDesktopVoiceEventLoop(
  onEvent: (event: DesktopVoiceNativeEvent) => void,
): () => void {
  const current = transport;
  const nextEvent = current.nextEvent;
  if (!nextEvent) return () => {};
  const generation = ++eventLoopGeneration;
  let active = true;

  void (async () => {
    while (active && generation === eventLoopGeneration) {
      try {
        const event = await nextEvent();
        if (!active || generation !== eventLoopGeneration || !event) break;
        onEvent(event);
      } catch {
        break;
      }
    }
  })();

  return () => {
    active = false;
  };
}

export interface DesktopVoiceStubOptions {
  capability?: VoiceCapability;
  startError?: string | null;
  stopError?: string | null;
  recording?: RecordedWav;
  startDelayMs?: number;
}

export interface DesktopVoiceStubHandle {
  transport: DesktopVoiceTransport;
  startCalls: number;
  stopCalls: number;
  cancelCalls: number;
  setStartError(code: string | null): void;
  setStopError(code: string | null): void;
  setRecording(recording: RecordedWav): void;
  emitEvent(event: DesktopVoiceNativeEvent | null): void;
}

/** Deterministic in-memory voice recorder stub for unit tests (fake audio source). */
export function createDesktopVoiceStubTransport(
  options: DesktopVoiceStubOptions = {},
): DesktopVoiceStubHandle {
  const capability: VoiceCapability = options.capability ?? { supported: true, hasInputDevice: true };
  let startError: string | null = options.startError ?? null;
  let stopError: string | null = options.stopError ?? null;
  let recording: RecordedWav = options.recording ?? { wavBase64: "", durationMs: 1200 };
  const startDelayMs = options.startDelayMs ?? 0;
  const queue: (DesktopVoiceNativeEvent | null)[] = [];
  let wake: ((event: DesktopVoiceNativeEvent | null) => void) | null = null;

  const handle: DesktopVoiceStubHandle = {
    transport: null as unknown as DesktopVoiceTransport,
    startCalls: 0,
    stopCalls: 0,
    cancelCalls: 0,
    setStartError(code) {
      startError = code;
    },
    setStopError(code) {
      stopError = code;
    },
    setRecording(next) {
      recording = next;
    },
    emitEvent(event) {
      if (wake) {
        const resolve = wake;
        wake = null;
        resolve(event);
      } else {
        queue.push(event);
      }
    },
  };

  handle.transport = {
    probe: async () => capability,
    start: async () => {
      handle.startCalls += 1;
      if (startDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, startDelayMs));
      }
      if (startError) throw new Error(startError);
    },
    stop: async () => {
      handle.stopCalls += 1;
      if (stopError) throw new Error(stopError);
      return recording;
    },
    cancel: async () => {
      handle.cancelCalls += 1;
    },
    nextEvent: () => {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      return new Promise(resolve => {
        wake = resolve;
      });
    },
  };

  return handle;
}
