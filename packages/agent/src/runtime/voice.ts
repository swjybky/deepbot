import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  VOICE_MAX_MS,
  VOICE_MAX_WAV_BYTES,
  VOICE_MIN_MS,
  VOICE_PROVIDERS,
  VOICE_TIMEOUT_MS,
  asrErrorMessage,
  buildAsrRequest,
  defaultDesktopVoiceConfig,
  desktopVoiceReady,
  isValidWavBytes,
  normalizeDesktopVoiceConfig,
  parseAsrResponse,
  providerInfo,
  silentWav,
  summarizeVoiceConfig,
  validateEndpoint,
  wavDurationMs,
  type DesktopVoiceConfig,
  type VoiceConfig,
  type VoiceConfigDraft,
  type VoiceConfigSummary,
} from "../voice-config.ts";
import { errorMessage } from "../wire-values.ts";
import { readHttpText } from "./http.ts";
import { readJson, writePrivateJson } from "./private-json.ts";

export type VoiceResultPayload = { ok: boolean; message: string };
export type VoiceTranscribePayload = { ok: boolean; text?: string; message?: string };

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_ASR_RESPONSE_BYTES = 1024 * 1024;
const ASR_RESPONSE_TOO_LARGE = "语音识别服务响应过大";

function decodeStrictWavBase64(wavBase64: string): Uint8Array {
  const trimmed = wavBase64.trim();
  if (!trimmed) throw new Error("录音数据为空，请重试");
  if (trimmed.length % 4 !== 0 || !BASE64_PATTERN.test(trimmed)) {
    throw new Error("录音音频编码无效");
  }
  const estimatedBytes = Math.floor((trimmed.length * 3) / 4);
  if (estimatedBytes > VOICE_MAX_WAV_BYTES + 3) {
    throw new Error("录音体积超出 4 MiB 上限，请缩短后重试");
  }
  const buf = Buffer.from(trimmed, "base64");
  if (buf.byteLength > VOICE_MAX_WAV_BYTES) {
    throw new Error("录音体积超出 4 MiB 上限，请缩短后重试");
  }
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  if (!isValidWavBytes(bytes)) {
    throw new Error("录音音频格式无效，仅支持标准 WAV 音频");
  }
  return bytes;
}

async function runCloudAsr(config: VoiceConfig, wavBase64: string, signal?: AbortSignal): Promise<string> {
  const request = buildAsrRequest(config, wavBase64);
  const timeout = AbortSignal.timeout(VOICE_TIMEOUT_MS);
  let response: Response;
  let text: string;
  try {
    response = await fetch(request.url, {
      method: "POST",
      headers: request.headers,
      body: request.body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    text = await readHttpText(response, MAX_ASR_RESPONSE_BYTES, ASR_RESPONSE_TOO_LARGE);
  } catch (error) {
    if (signal?.aborted) throw new Error("语音识别已取消");
    if (error instanceof Error && error.message === ASR_RESPONSE_TOO_LARGE) throw error;
    throw new Error(timeout.aborted ? "识别超时，请检查网络后重试" : "无法连接识别服务，请检查网络和服务地址");
  }
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = null; }
  if (!response.ok) throw new Error(asrErrorMessage(response.status, body));
  return parseAsrResponse(body);
}

/**
 * Protected local voice ASR store (`<dataDir>/voice.json`, mode 0600).
 * API keys live solely in this file and in memory here; they never enter snapshots, SQLite ledger,
 * multihost sync, or logs.
 */
export class VoiceSettings {
  readonly path: string;
  private config: DesktopVoiceConfig;

  private constructor(path: string, config: DesktopVoiceConfig) {
    this.path = path;
    this.config = config;
  }

  static open(dataDir: string): VoiceSettings {
    const path = join(dataDir, "voice.json");
    if (!existsSync(path)) {
      return new VoiceSettings(path, defaultDesktopVoiceConfig());
    }
    try {
      chmodSync(path, 0o600);
    } catch {
      // Best effort on filesystems that do not support POSIX chmod.
    }
    try {
      const raw = readJson(path);
      return new VoiceSettings(path, normalizeDesktopVoiceConfig(raw));
    } catch {
      process.stderr.write("[voice] voice.json invalid or unreadable, falling back to default voice config\n");
      return new VoiceSettings(path, defaultDesktopVoiceConfig());
    }
  }

  summary(): VoiceConfigSummary {
    return summarizeVoiceConfig(this.config);
  }

  mergeDraft(draft: VoiceConfigDraft): DesktopVoiceConfig {
    const base = normalizeDesktopVoiceConfig(this.config);
    const providers = { ...base.providers };
    for (const id of VOICE_PROVIDERS) {
      const patch = draft.providers?.[id];
      if (!patch) continue;
      const prev = base.providers[id];
      const nextKey = typeof patch.apiKey === "string" && patch.apiKey.trim() ? patch.apiKey.trim() : prev.apiKey;
      const nextModel =
        typeof patch.model === "string" && patch.model.trim() ? patch.model.trim() : prev.model;
      const nextEndpoint =
        typeof patch.endpoint === "string" && patch.endpoint.trim() ? patch.endpoint.trim() : prev.endpoint;
      providers[id] = { apiKey: nextKey, model: nextModel, endpoint: nextEndpoint };
    }
    const nextLocalPath =
      typeof draft.local?.modelPath === "string" ? draft.local.modelPath.trim() : base.local.modelPath;
    return normalizeDesktopVoiceConfig({
      version: 1,
      provider: draft.provider,
      language: draft.language ?? base.language,
      providers,
      local: { modelPath: nextLocalPath },
    });
  }

  private validateForUse(config: DesktopVoiceConfig): void {
    for (const id of VOICE_PROVIDERS) {
      const p = config.providers[id];
      if (p.endpoint.trim()) {
        p.endpoint = validateEndpoint(p.endpoint);
      }
    }
    if (!config.provider) return;
    if (config.provider === "local") {
      const modelPath = config.local.modelPath.trim();
      if (!modelPath) {
        throw new Error("请先选择本地语音模型路径");
      }
      if (modelPath.includes("\0")) {
        throw new Error("本地语音模型路径包含无效字符");
      }
      config.local.modelPath = modelPath;
      return;
    }
    const active = config.providers[config.provider];
    active.endpoint = validateEndpoint(active.endpoint);
    if (!active.apiKey) {
      throw new Error("请先填写语音识别 API Key");
    }
    if (!providerInfo(config.provider).upload && !active.model.trim()) {
      throw new Error("请填写语音识别模型名称");
    }
  }

  save(draft: VoiceConfigDraft): VoiceConfigSummary {
    const next = this.mergeDraft(draft);
    this.validateForUse(next);
    writePrivateJson(this.path, next);
    try {
      chmodSync(this.path, 0o600);
    } catch {}
    this.config = next;
    return this.summary();
  }

  async test(draft: VoiceConfigDraft, signal?: AbortSignal): Promise<VoiceResultPayload> {
    try {
      const candidate = this.mergeDraft(draft);
      if (!candidate.provider) {
        return { ok: false, message: "请先选择语音识别服务" };
      }
      this.validateForUse(candidate);
      if (candidate.provider === "local") {
        return { ok: false, message: "本地语音模型测试请在桌面端本地引擎中执行" };
      }
      const cloudConfig: VoiceConfig = {
        version: 1,
        provider: candidate.provider,
        language: candidate.language,
        providers: candidate.providers,
      };
      await runCloudAsr(cloudConfig, silentWav(), signal);
      return { ok: true, message: `${providerInfo(candidate.provider).label} 连接成功` };
    } catch (error) {
      return { ok: false, message: errorMessage(error, "语音识别连接测试失败") };
    }
  }

  async transcribe(wavBase64: string, durationMs: number, signal?: AbortSignal): Promise<VoiceTranscribePayload> {
    if (!desktopVoiceReady(this.config)) {
      return { ok: false, message: "请先在「我的设置」配置语音识别" };
    }
    if (this.config.provider === "local") {
      return { ok: false, message: "当前已配置为本地语音模型，请通过桌面端本地引擎识别" };
    }
    let bytes: Uint8Array;
    try {
      bytes = decodeStrictWavBase64(wavBase64);
    } catch (error) {
      return { ok: false, message: errorMessage(error, "录音音频格式无效") };
    }
    const headerMs = wavDurationMs(bytes);
    const effectiveMs = headerMs > 0 ? headerMs : Math.round(durationMs);
    if (effectiveMs < VOICE_MIN_MS) {
      return { ok: false, message: "说话时间太短，请按住说话" };
    }
    if (effectiveMs > VOICE_MAX_MS + 1_000) {
      return { ok: false, message: "录音过长，请缩短后重试" };
    }
    try {
      const cloudConfig: VoiceConfig = {
        version: 1,
        provider: this.config.provider,
        language: this.config.language,
        providers: this.config.providers,
      };
      const text = await runCloudAsr(cloudConfig, wavBase64.trim(), signal);
      return { ok: true, text };
    } catch (error) {
      return { ok: false, message: errorMessage(error, "语音识别失败，请重试") };
    }
  }
}
