import type {
  DesktopVoiceModule as NativeDesktopVoiceModule,
  LocalVoiceModelCandidate as NativeLocalVoiceModelCandidate,
  LocalVoiceModelInfo as NativeLocalVoiceModelInfo,
  LocalVoiceScanResult as NativeLocalVoiceScanResult,
  LocalVoiceTestResult as NativeLocalVoiceTestResult,
  LocalVoiceTranscribeResult as NativeLocalVoiceTranscribeResult,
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

export interface LocalVoiceModelCandidate {
  path: string;
  fileName: string;
  displayName: string;
  architecture: string;
  sizeBytes: number;
  source: string;
}

export interface LocalVoiceScanResult {
  models: LocalVoiceModelCandidate[];
  runtimeAvailable: boolean;
  runtimePath?: string;
  runtimeDetail?: string;
  searchedDirs: string[];
}

export interface LocalVoiceModelInfo {
  valid: boolean;
  resolvedPath?: string;
  fileName?: string;
  displayName?: string;
  architecture?: string;
  sizeBytes?: number;
  runtimeAvailable: boolean;
  runtimePath?: string;
  errorCode?: string;
  message: string;
}

export interface LocalVoiceTestResult {
  ok: boolean;
  resolvedPath?: string;
  displayName?: string;
  architecture?: string;
  message: string;
}

export interface LocalVoiceTranscribeResult {
  ok: boolean;
  text?: string;
  message?: string;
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
  scanLocalModels?: () => Promise<LocalVoiceScanResult>;
  inspectLocalModel?: (path: string) => Promise<LocalVoiceModelInfo>;
  testLocalModel?: (path: string, language: string) => Promise<LocalVoiceTestResult>;
  transcribeLocal?: (path: string, wavBase64: string, language: string) => Promise<LocalVoiceTranscribeResult>;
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

function normalizeCandidate(raw: NativeLocalVoiceModelCandidate): LocalVoiceModelCandidate {
  return {
    path: typeof raw.path === "string" ? raw.path : "",
    fileName: typeof raw.fileName === "string" ? raw.fileName : "",
    displayName: typeof raw.displayName === "string" ? raw.displayName : "",
    architecture: typeof raw.architecture === "string" ? raw.architecture : "",
    sizeBytes: typeof raw.sizeBytes === "number" && Number.isFinite(raw.sizeBytes) ? raw.sizeBytes : 0,
    source: typeof raw.source === "string" ? raw.source : "voice-space",
  };
}

function normalizeScanResult(raw: NativeLocalVoiceScanResult): LocalVoiceScanResult {
  return {
    models: Array.isArray(raw.models) ? raw.models.map(normalizeCandidate) : [],
    runtimeAvailable: Boolean(raw.runtimeAvailable),
    ...(raw.runtimePath ? { runtimePath: raw.runtimePath } : {}),
    ...(raw.runtimeDetail ? { runtimeDetail: raw.runtimeDetail } : {}),
    searchedDirs: Array.isArray(raw.searchedDirs) ? raw.searchedDirs.filter(s => typeof s === "string") : [],
  };
}

function normalizeModelInfo(raw: NativeLocalVoiceModelInfo): LocalVoiceModelInfo {
  return {
    valid: Boolean(raw.valid),
    ...(raw.resolvedPath ? { resolvedPath: raw.resolvedPath } : {}),
    ...(raw.fileName ? { fileName: raw.fileName } : {}),
    ...(raw.displayName ? { displayName: raw.displayName } : {}),
    ...(raw.architecture ? { architecture: raw.architecture } : {}),
    ...(typeof raw.sizeBytes === "number" && Number.isFinite(raw.sizeBytes) ? { sizeBytes: raw.sizeBytes } : {}),
    runtimeAvailable: Boolean(raw.runtimeAvailable),
    ...(raw.runtimePath ? { runtimePath: raw.runtimePath } : {}),
    ...(raw.errorCode ? { errorCode: raw.errorCode } : {}),
    message: typeof raw.message === "string" ? raw.message : "",
  };
}

function normalizeTestResult(raw: NativeLocalVoiceTestResult): LocalVoiceTestResult {
  return {
    ok: Boolean(raw.ok),
    ...(raw.resolvedPath ? { resolvedPath: raw.resolvedPath } : {}),
    ...(raw.displayName ? { displayName: raw.displayName } : {}),
    ...(raw.architecture ? { architecture: raw.architecture } : {}),
    message: typeof raw.message === "string" ? raw.message : "",
  };
}

function normalizeTranscribeResult(raw: NativeLocalVoiceTranscribeResult): LocalVoiceTranscribeResult {
  return {
    ok: Boolean(raw.ok),
    ...(typeof raw.text === "string" ? { text: raw.text } : {}),
    ...(raw.message ? { message: raw.message } : {}),
  };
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
    scanLocalModels: async () => normalizeScanResult(await native.scanLocalModels()),
    inspectLocalModel: async (path) => normalizeModelInfo(await native.inspectLocalModel(path)),
    testLocalModel: async (path, language) => normalizeTestResult(await native.testLocalModel(path, language)),
    transcribeLocal: async (path, wavBase64, language) =>
      normalizeTranscribeResult(await native.transcribeLocal(path, wavBase64, language)),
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
  scanLocalModels: async () => ({
    models: [],
    runtimeAvailable: false,
    runtimeDetail: "当前环境不支持本地语音识别引擎",
    searchedDirs: [],
  }),
  inspectLocalModel: async () => ({
    valid: false,
    runtimeAvailable: false,
    errorCode: "unsupported_env",
    message: "当前环境不支持本地语音识别引擎",
  }),
  testLocalModel: async () => ({
    ok: false,
    message: "当前环境不支持本地语音识别引擎",
  }),
  transcribeLocal: async () => ({
    ok: false,
    message: "当前环境不支持本地语音识别引擎",
  }),
};

type DesktopVoiceEventListener = (event: DesktopVoiceNativeEvent) => void;

let transport: DesktopVoiceTransport = noopDesktopVoiceTransport;
let eventLoopGeneration = 0;
let eventLoopTransport: DesktopVoiceTransport | null = null;
let eventLoopRunning = false;
let legacyEventListener: DesktopVoiceEventListener | null = null;
const eventListeners = new Set<DesktopVoiceEventListener>();

export function getDesktopVoiceTransport(): DesktopVoiceTransport {
  return transport;
}

export function setDesktopVoiceTransport(next: DesktopVoiceTransport) {
  transport = next;
  eventLoopGeneration += 1;
  eventLoopTransport = null;
  eventLoopRunning = false;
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

export async function scanLocalVoiceModels(): Promise<LocalVoiceScanResult> {
  if (!transport.scanLocalModels) {
    return {
      models: [],
      runtimeAvailable: false,
      runtimeDetail: "当前环境不支持本地语音识别引擎",
      searchedDirs: [],
    };
  }
  try {
    return await transport.scanLocalModels();
  } catch (error) {
    return {
      models: [],
      runtimeAvailable: false,
      runtimeDetail: error instanceof Error ? error.message : String(error),
      searchedDirs: [],
    };
  }
}

export async function inspectLocalVoiceModel(path: string): Promise<LocalVoiceModelInfo> {
  if (!transport.inspectLocalModel) {
    return {
      valid: false,
      runtimeAvailable: false,
      errorCode: "unsupported_env",
      message: "当前环境不支持本地语音识别引擎",
    };
  }
  try {
    return await transport.inspectLocalModel(path);
  } catch (error) {
    return {
      valid: false,
      runtimeAvailable: false,
      errorCode: "inspect_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function testLocalVoiceModel(path: string, language: string): Promise<LocalVoiceTestResult> {
  if (!transport.testLocalModel) {
    return { ok: false, message: "当前环境不支持本地语音识别引擎" };
  }
  try {
    return await transport.testLocalModel(path, language);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export async function transcribeLocalVoice(
  path: string,
  wavBase64: string,
  language: string,
): Promise<LocalVoiceTranscribeResult> {
  if (!transport.transcribeLocal) {
    return { ok: false, message: "当前环境不支持本地语音识别引擎" };
  }
  try {
    return await transport.transcribeLocal(path, wavBase64, language);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

function ensureDesktopVoiceEventPump() {
  const current = transport;
  const nextEvent = current.nextEvent;
  if (!nextEvent) return;
  if (eventLoopRunning && eventLoopTransport === current) return;
  if (!legacyEventListener && eventListeners.size === 0) return;
  const generation = ++eventLoopGeneration;
  eventLoopTransport = current;
  eventLoopRunning = true;

  void (async () => {
    try {
      while (generation === eventLoopGeneration) {
        if (!legacyEventListener && eventListeners.size === 0) break;
        const event = await nextEvent();
        if (generation !== eventLoopGeneration || !event) break;
        legacyEventListener?.(event);
        for (const listener of [...eventListeners]) {
          listener(event);
        }
      }
    } catch {
      // Transport stream closed or errored.
    } finally {
      if (generation === eventLoopGeneration) {
        eventLoopRunning = false;
      }
    }
  })();
}

export function startDesktopVoiceEventLoop(
  onEvent: DesktopVoiceEventListener,
): () => void {
  legacyEventListener = onEvent;
  ensureDesktopVoiceEventPump();
  return () => {
    if (legacyEventListener === onEvent) {
      legacyEventListener = null;
    }
  };
}

export function subscribeDesktopVoiceEvents(
  onEvent: DesktopVoiceEventListener,
): () => void {
  eventListeners.add(onEvent);
  ensureDesktopVoiceEventPump();
  return () => {
    eventListeners.delete(onEvent);
  };
}

export interface DesktopVoiceStubOptions {
  capability?: VoiceCapability;
  startError?: string | null;
  stopError?: string | null;
  recording?: RecordedWav;
  startDelayMs?: number;
  localScan?: LocalVoiceScanResult;
  localInspect?: (path: string) => LocalVoiceModelInfo | Promise<LocalVoiceModelInfo>;
  localTest?: (path: string, language: string) => LocalVoiceTestResult | Promise<LocalVoiceTestResult>;
  localTranscribe?: (
    path: string,
    wavBase64: string,
    language: string,
  ) => LocalVoiceTranscribeResult | Promise<LocalVoiceTranscribeResult>;
}

export interface DesktopVoiceStubHandle {
  transport: DesktopVoiceTransport;
  startCalls: number;
  stopCalls: number;
  cancelCalls: number;
  localScanCalls: number;
  localInspectCalls: string[];
  localTestCalls: { path: string; language: string }[];
  localTranscribeCalls: { path: string; wavBase64: string; language: string }[];
  setStartError(code: string | null): void;
  setStopError(code: string | null): void;
  setRecording(recording: RecordedWav): void;
  setLocalScan(result: LocalVoiceScanResult): void;
  emitEvent(event: DesktopVoiceNativeEvent | null): void;
}

/** Deterministic in-memory voice recorder & local ASR stub for unit tests. */
export function createDesktopVoiceStubTransport(
  options: DesktopVoiceStubOptions = {},
): DesktopVoiceStubHandle {
  const capability: VoiceCapability = options.capability ?? { supported: true, hasInputDevice: true };
  let startError: string | null = options.startError ?? null;
  let stopError: string | null = options.stopError ?? null;
  let recording: RecordedWav = options.recording ?? { wavBase64: "", durationMs: 1200 };
  let localScan: LocalVoiceScanResult = options.localScan ?? {
    models: [],
    runtimeAvailable: true,
    runtimePath: "/usr/lib/voice-space/local-asr",
    searchedDirs: ["/home/user/.local/share/com.voicespace.desktop/models"],
  };
  const startDelayMs = options.startDelayMs ?? 0;
  const queue: (DesktopVoiceNativeEvent | null)[] = [];
  let wake: ((event: DesktopVoiceNativeEvent | null) => void) | null = null;

  const handle: DesktopVoiceStubHandle = {
    transport: null as unknown as DesktopVoiceTransport,
    startCalls: 0,
    stopCalls: 0,
    cancelCalls: 0,
    localScanCalls: 0,
    localInspectCalls: [],
    localTestCalls: [],
    localTranscribeCalls: [],
    setStartError(code) {
      startError = code;
    },
    setStopError(code) {
      stopError = code;
    },
    setRecording(next) {
      recording = next;
    },
    setLocalScan(next) {
      localScan = next;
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
    scanLocalModels: async () => {
      handle.localScanCalls += 1;
      return localScan;
    },
    inspectLocalModel: async (path) => {
      handle.localInspectCalls.push(path);
      if (options.localInspect) return await options.localInspect(path);
      const trimmed = path.trim();
      if (!trimmed) {
        return {
          valid: false,
          runtimeAvailable: localScan.runtimeAvailable,
          errorCode: "empty_path",
          message: "请先选择或填写本地语音模型路径",
        };
      }
      return {
        valid: true,
        resolvedPath: trimmed,
        fileName: trimmed.split(/[\\/]/).pop() ?? trimmed,
        displayName: "SenseVoice Small",
        architecture: "sensevoice",
        sizeBytes: 252_684_608,
        runtimeAvailable: true,
        runtimePath: "/usr/lib/voice-space/local-asr",
        message: "已就绪：SenseVoice Small（sensevoice）",
      };
    },
    testLocalModel: async (path, language) => {
      handle.localTestCalls.push({ path, language });
      if (options.localTest) return await options.localTest(path, language);
      return {
        ok: true,
        resolvedPath: path.trim(),
        displayName: "SenseVoice Small",
        architecture: "sensevoice",
        message: "本地模型就绪（SenseVoice Small），离线识别测试通过",
      };
    },
    transcribeLocal: async (path, wavBase64, language) => {
      handle.localTranscribeCalls.push({ path, wavBase64, language });
      if (options.localTranscribe) return await options.localTranscribe(path, wavBase64, language);
      return { ok: true, text: "本地模型识别结果" };
    },
  };

  return handle;
}
