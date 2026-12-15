// Voice input settings and the cloud speech recognition requests they make. Pure: Node and NSH import it directly.
// MiMo and Bailian take one WAV in an OpenAI-compatible chat completion; DeepSeek takes it as a multipart upload:
// - Xiaomi MiMo: https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/audio/Speech-Recognition
// - Alibaba Cloud Model Studio (Bailian) Qwen-ASR: https://help.aliyun.com/zh/model-studio/qwen-asr-api-reference
// - DeepSeek: https://api-docs.deepseek.com/guides/asr/ (`POST /v1/tools/asr`, field `file`, no model, language detected)

export const VOICE_PROVIDERS = ["xiaomi", "aliyun", "deepseek"] as const;
export type VoiceProvider = (typeof VOICE_PROVIDERS)[number];
export const DESKTOP_VOICE_PROVIDERS = ["xiaomi", "aliyun", "deepseek", "local"] as const;
export type DesktopVoiceProvider = (typeof DESKTOP_VOICE_PROVIDERS)[number];
export const VOICE_LANGUAGES = ["auto", "zh", "en"] as const;
export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number];

export type ProviderSettings = { apiKey: string; model: string; endpoint: string };
export type LocalVoiceSettings = { modelPath: string };
export type VoiceConfig = {
  version: 1;
  /** The service in use; "" until the user saves one. */
  provider: VoiceProvider | "";
  language: VoiceLanguage;
  /** Each provider keeps its own key, so switching back does not ask for it again. */
  providers: Record<VoiceProvider, ProviderSettings>;
};
export type DesktopVoiceConfig = {
  version: 1;
  provider: DesktopVoiceProvider | "";
  language: VoiceLanguage;
  providers: Record<VoiceProvider, ProviderSettings>;
  local: LocalVoiceSettings;
};

/** Public, secret-free voice configuration summary safe for snapshots and UI state. */
export type VoiceProviderSummary = { model: string; endpoint: string; hasApiKey: boolean };
export type LocalVoiceSummary = { modelPath: string };
export type VoiceConfigSummary = {
  provider: DesktopVoiceProvider | "";
  language: VoiceLanguage;
  providers: Record<VoiceProvider, VoiceProviderSummary>;
  local?: LocalVoiceSummary;
};

export type VoiceProviderDraft = { apiKey?: string; model?: string; endpoint?: string };
export type LocalVoiceDraft = { modelPath?: string };
export type VoiceConfigDraft = {
  provider: DesktopVoiceProvider | "";
  language?: VoiceLanguage;
  providers?: Partial<Record<VoiceProvider, VoiceProviderDraft>>;
  local?: LocalVoiceDraft;
};

/** `upload`: the WAV goes to `<endpoint>/tools/asr` as a file, so there is no model to name and no language to pick. */
export const voiceProviders: {
  id: VoiceProvider;
  label: string;
  models: string[];
  endpoints: { label: string; url: string }[];
  upload?: true;
}[] = [
  {
    id: "xiaomi",
    label: "小米 MiMo",
    models: ["mimo-v2.5-asr"],
    endpoints: [
      { label: "按量付费", url: "https://api.xiaomimimo.com/v1" },
      { label: "Token Plan", url: "https://token-plan-cn.xiaomimimo.com/v1" },
    ],
  },
  {
    id: "aliyun",
    label: "阿里云百炼",
    models: ["qwen3-asr-flash"],
    endpoints: [
      { label: "北京", url: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
      { label: "新加坡", url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1" },
    ],
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    models: [],
    upload: true,
    endpoints: [{ label: "官方", url: "https://api.deepseek.com/v1" }],
  },
];

export const providerInfo = (id: VoiceProvider) => voiceProviders.find(p => p.id === id)!;
export const providerLabel = (id: VoiceProvider | "") => (id ? providerInfo(id).label : "未配置");
export const desktopVoiceProviders: { id: DesktopVoiceProvider; label: string; local?: true }[] = [
  ...voiceProviders.map(p => ({ id: p.id as DesktopVoiceProvider, label: p.label })),
  { id: "local", label: "本地模型", local: true },
];
export const isCloudVoiceProvider = (id: unknown): id is VoiceProvider => voiceProviders.some(p => p.id === id);
export const isDesktopVoiceProvider = (id: unknown): id is DesktopVoiceProvider =>
  id === "local" || isCloudVoiceProvider(id);
export const desktopProviderLabel = (id: DesktopVoiceProvider | "") =>
  id === "local" ? "本地模型" : providerLabel(id);
export const languageLabels: { id: VoiceLanguage; label: string }[] = [
  { id: "auto", label: "自动" },
  { id: "zh", label: "中文" },
  { id: "en", label: "英文" },
];

/** The longest recording kept: 60 s of 16 kHz mono PCM is under 2 MiB, inside every service's limit (DeepSeek: 8 MiB, 120 s). */
export const VOICE_MAX_MS = 60_000;
/** Shorter than this is a tap, not speech: neither service is called. */
export const VOICE_MIN_MS = 600;
export const VOICE_TIMEOUT_MS = 30_000;
/** Maximum accepted decoded WAV payload bytes (4 MiB hard cap on backend boundary). */
export const VOICE_MAX_WAV_BYTES = 4 * 1024 * 1024;
/** Sliding up / dragging away by at least this many points while holding enters the cancel zone. */
export const VOICE_CANCEL_SLIDE_PT = 64;

export function isVoiceCancelSlide(startY: number, currentY: number): boolean {
  return Number.isFinite(startY) && Number.isFinite(currentY) && startY - currentY >= VOICE_CANCEL_SLIDE_PT;
}

const defaults = (id: VoiceProvider): ProviderSettings => ({
  apiKey: "",
  model: providerInfo(id).models[0] ?? "",
  endpoint: providerInfo(id).endpoints[0]!.url,
});

export const defaultVoiceConfig = (): VoiceConfig => ({
  version: 1,
  provider: "",
  language: "auto",
  providers: Object.fromEntries(voiceProviders.map(p => [p.id, defaults(p.id)])) as Record<VoiceProvider, ProviderSettings>,
});

export const defaultDesktopVoiceConfig = (): DesktopVoiceConfig => ({
  ...defaultVoiceConfig(),
  local: { modelPath: "" },
});

const isProvider = (v: unknown): v is VoiceProvider => voiceProviders.some(p => p.id === v);

const text = (v: unknown, fallback: string) => (typeof v === "string" && v.trim() ? v.trim() : fallback);

/** Reads what the vault / protected file holds: missing, older or damaged fields take their defaults. */
export function normalizeVoiceConfig(raw: unknown): VoiceConfig {
  const base = defaultVoiceConfig();
  if (!raw || typeof raw !== "object") return base;
  const v = raw as Partial<VoiceConfig> & { providers?: Partial<Record<VoiceProvider, Partial<ProviderSettings>>> };
  const providers = { ...base.providers };
  for (const { id } of voiceProviders) {
    const p = v.providers?.[id];
    providers[id] = {
      apiKey: typeof p?.apiKey === "string" ? p.apiKey : "",
      model: text(p?.model, base.providers[id].model),
      endpoint: text(p?.endpoint, base.providers[id].endpoint),
    };
  }
  return {
    version: 1,
    provider: isProvider(v.provider) ? v.provider : "",
    language: v.language === "zh" || v.language === "en" ? v.language : "auto",
    providers,
  };
}

/** Reads desktop voice config including optional local offline model path. */
export function normalizeDesktopVoiceConfig(raw: unknown): DesktopVoiceConfig {
  const base = normalizeVoiceConfig(raw);
  const v =
    raw && typeof raw === "object"
      ? (raw as Partial<DesktopVoiceConfig> & { local?: Partial<LocalVoiceSettings> })
      : undefined;
  const modelPath = typeof v?.local?.modelPath === "string" ? v.local.modelPath.trim() : "";
  return {
    ...base,
    provider: isDesktopVoiceProvider(v?.provider) ? v.provider : "",
    local: { modelPath },
  };
}

/** Whether cloud voice input can run: a service chosen, with its key. */
export const voiceReady = (c: VoiceConfig) => !!c.provider && !!c.providers[c.provider].apiKey;

/** Whether desktop voice input can run: either a cloud service with key or a local model path. */
export const desktopVoiceReady = (c: DesktopVoiceConfig) => {
  if (!c.provider) return false;
  if (c.provider === "local") return Boolean(c.local.modelPath.trim());
  return Boolean(c.providers[c.provider].apiKey);
};

/** Strips all API keys to produce a snapshot-safe summary. */
export function summarizeVoiceConfig(c: VoiceConfig | DesktopVoiceConfig): VoiceConfigSummary {
  const localPath = "local" in c && typeof c.local?.modelPath === "string" ? c.local.modelPath.trim() : "";
  return {
    provider: c.provider,
    language: c.language,
    providers: {
      xiaomi: {
        model: c.providers.xiaomi.model,
        endpoint: c.providers.xiaomi.endpoint,
        hasApiKey: !!c.providers.xiaomi.apiKey,
      },
      aliyun: {
        model: c.providers.aliyun.model,
        endpoint: c.providers.aliyun.endpoint,
        hasApiKey: !!c.providers.aliyun.apiKey,
      },
      deepseek: {
        model: c.providers.deepseek.model,
        endpoint: c.providers.deepseek.endpoint,
        hasApiKey: !!c.providers.deepseek.apiKey,
      },
    },
    ...(localPath || c.provider === "local" ? { local: { modelPath: localPath } } : {}),
  };
}

/** Whether a snapshot's secret-free voice summary indicates voice recognition is ready. */
export function voiceSummaryReady(s: VoiceConfigSummary | undefined): boolean {
  if (!s || !s.provider) return false;
  if (s.provider === "local") return Boolean(s.local?.modelPath?.trim());
  return Boolean(s.providers[s.provider]?.hasApiKey);
}

/** Human-readable file size for local voice model display. */
export function formatModelBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

/** Extracts the basename from a POSIX or Windows file path for concise status labels. */
export function voiceModelBasename(modelPath: string): string {
  const trimmed = modelPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

/** The roots nsh.json lets the mobile app POST `/chat/completions` (and, under `/v1`, `/tools/asr`) under. */
const ENDPOINT_PATHS = ["/v1", "/compatible-mode/v1"];

/**
 * HTTPS to any host (Bailian's workspace domains included); plain HTTP only to 127.0.0.1, a local test double.
 * The path must be one of `/v1` or `/compatible-mode/v1`.
 */
export function validateEndpoint(value: string) {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("服务地址格式不正确");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1")) {
    throw new Error("服务地址须使用 HTTPS");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("服务地址不能包含账号、查询参数或锚点");
  }
  const path = url.pathname.replace(/\/+$/, "").replace(/\/(chat\/completions|tools\/asr)$/, "");
  if (!ENDPOINT_PATHS.includes(path)) throw new Error("服务地址须以 /v1 或 /compatible-mode/v1 结尾");
  return url.origin + path;
}

export type AsrRequest = { url: string; headers: Record<string, string>; body: string | FormData };

/** The request that transcribes one WAV recording (base64, no data: prefix). */
export function buildAsrRequest(c: VoiceConfig, wavBase64: string): AsrRequest {
  if (!c.provider) throw new Error("请先在「我的设置」配置语音识别");
  const p = c.providers[c.provider];
  if (!p.apiKey) throw new Error("请先填写语音识别 API Key");
  const root = validateEndpoint(p.endpoint);
  if (providerInfo(c.provider).upload) {
    const binary = atob(wavBase64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "audio/wav" }), "speech.wav");
    // fetch writes the multipart Content-Type with its boundary.
    return { url: root + "/tools/asr", headers: { Authorization: "Bearer " + p.apiKey }, body: form };
  }
  const url = root + "/chat/completions";
  const auth: Record<string, string> =
    c.provider === "xiaomi" ? { "api-key": p.apiKey } : { Authorization: "Bearer " + p.apiKey };
  const asrOptions =
    c.provider === "xiaomi" ? { language: c.language } : c.language === "auto" ? {} : { language: c.language };
  return {
    url,
    headers: { "Content-Type": "application/json", ...auth },
    body: JSON.stringify({
      model: p.model,
      messages: [
        {
          role: "user",
          content: [{ type: "input_audio", input_audio: { data: "data:audio/wav;base64," + wavBase64 } }],
        },
      ],
      stream: false,
      ...(Object.keys(asrOptions).length ? { asr_options: asrOptions } : {}),
    }),
  };
}

/** The transcript: DeepSeek's `text`, or a completion's string or text parts of a content array. */
export function parseAsrResponse(json: unknown): string {
  const resultText = (json as { text?: unknown })?.text;
  if (typeof resultText === "string") return resultText.trim();
  const content = (json as { choices?: { message?: { content?: unknown } }[] })?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map(c => (typeof c === "string" ? c : typeof c?.text === "string" ? c.text : ""))
      .join("")
      .trim();
  }
  throw new Error("识别服务返回了无法读取的结果");
}

/** A user-facing reason for a failed recognition, without echoing the request or the key. */
export function asrErrorMessage(status: number, body: unknown) {
  const detail = (body as { error?: { message?: unknown; code?: unknown }; message?: unknown; code?: unknown }) ?? {};
  const code = String(detail.error?.code ?? detail.code ?? "");
  if (status === 401 || status === 403 || /invalid.?api.?key|unauthori[sz]ed|InvalidApiKey/i.test(code)) {
    return "语音识别 API Key 无效或无权使用该模型";
  }
  if (status === 404 || /model.?not.?found|ModelNotFound/i.test(code)) {
    return "识别模型不存在，请检查模型名称和服务地址";
  }
  if (status === 429) return "识别请求过于频繁或额度不足，请稍后再试";
  if (status === 413) return "录音过长，请缩短后重试";
  if (status >= 500) return `识别服务暂时不可用（${status}）`;
  const message =
    typeof detail.error?.message === "string"
      ? detail.error.message
      : typeof detail.message === "string"
        ? detail.message
        : "";
  return `识别失败（${status}）` + (message ? "：" + message.slice(0, 120) : "");
}

/** The draft text after a transcript joins it: appended after what the user already typed. */
export function joinTranscript(draft: string, transcript: string) {
  const head = draft.replace(/\s+$/, "");
  if (!head) return transcript;
  return (
    head +
    (/[　-〿一-鿿＀-￯]$/.test(head) || /^[　-〿一-鿿＀-￯]/.test(transcript) ? "" : " ") +
    transcript
  );
}

/** Recorder failures from native hosts (Android / Desktop), in clear user-facing words. */
export function recorderErrorMessage(code: string) {
  switch (code) {
    case "not-allowed":
      return "需要麦克风权限才能语音输入";
    case "blocked":
      return "麦克风权限已关闭，请在系统设置中允许 DeepBot 使用麦克风";
    case "audio-capture":
      return "麦克风被占用或不可用";
    case "busy":
      return "正在录音";
    default:
      return "录音失败，请重试";
  }
}

/** Checks whether bytes start with a valid RIFF/WAVE header of at least 44 bytes. */
export function isValidWavBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 44) return false;
  return (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  );
}

/** A WAV's duration from its header (16-bit PCM), or 0 when the bytes are not one. */
export function wavDurationMs(bytes: Uint8Array) {
  if (!isValidWavBytes(bytes)) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const byteRate = view.getUint32(28, true);
  const dataSize = view.getUint32(40, true);
  return byteRate ? Math.round((dataSize / byteRate) * 1000) : 0;
}

/** One second of 16 kHz mono 16-bit PCM silence: enough for a service to check the key and model without hearing anyone. */
export function silentWav(durationMs = 1000) {
  const clampedMs = Math.max(100, Math.min(VOICE_MAX_MS, Math.round(durationMs)));
  const samples = Math.round((16000 * clampedMs) / 1000);
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const tag = (at: number, s: string) => {
    for (let i = 0; i < 4; i++) bytes[at + i] = s.charCodeAt(i);
  };
  tag(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, samples * 2, true);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
