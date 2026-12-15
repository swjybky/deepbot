import { effect, signal, Text, untracked, View } from "nsh";
import type {
  DesktopVoiceProvider,
  VoiceConfigDraft,
  VoiceConfigSummary,
  VoiceLanguage,
  VoiceProvider,
} from "../../../../../shared/voice-config";
import {
  defaultVoiceConfig,
  desktopProviderLabel,
  desktopVoiceProviders,
  formatModelBytes,
  isCloudVoiceProvider,
  languageLabels,
  providerInfo,
  validateEndpoint,
  voiceModelBasename,
  voiceProviders,
  voiceSummaryReady,
} from "../../../../../shared/voice-config";
import { Button, Card, FormField, Pressable, SectionLabel, SegmentedTabs, TextField } from "../../../components";
import { saveVoiceConfig, testVoiceConfig } from "../../../services/agent";
import {
  inspectLocalVoiceModel,
  scanLocalVoiceModels,
  testLocalVoiceModel,
  type LocalVoiceModelInfo,
  type LocalVoiceScanResult,
} from "../../../services/desktop-voice";
import { pickFile, pickFolder } from "../../../services/folder-picker";
import { notify } from "../../../state/feedback";
import { runtime } from "../../../state/runtime";

type ProviderDraft = { apiKey: string; model: string; endpoint: string };

function buildInitialDrafts(summary?: VoiceConfigSummary): Record<VoiceProvider, ProviderDraft> {
  const base = defaultVoiceConfig();
  return Object.fromEntries(
    voiceProviders.map(({ id }) => {
      const s = summary?.providers[id];
      return [
        id,
        {
          apiKey: "",
          model: s?.model || base.providers[id].model,
          endpoint: s?.endpoint || base.providers[id].endpoint,
        },
      ];
    }),
  ) as Record<VoiceProvider, ProviderDraft>;
}

/**
 * Desktop voice ASR configuration for pet hold-to-talk:
 * supports cloud providers (MiMo / Bailian / DeepSeek) and local offline GGUF models
 * (auto-discovering Voice Space models with manual file/directory selection fallback).
 */
export function VoiceSettings() {
  const initialSummary = untracked(() => runtime().voiceConfig);
  const provider = signal<DesktopVoiceProvider>(initialSummary?.provider || "xiaomi");
  const language = signal<VoiceLanguage>(initialSummary?.language ?? "auto");
  const drafts = signal<Record<VoiceProvider, ProviderDraft>>(buildInitialDrafts(initialSummary));
  const localPath = signal<string>(initialSummary?.local?.modelPath ?? "");
  const dirty = signal(false);
  const busy = signal<"" | "save" | "test" | "scan" | "inspect" | "pick">("");
  const feedback = signal<{ kind: "success" | "error"; text: string } | null>(null);
  const scanResult = signal<LocalVoiceScanResult | null>(null);
  const localInspection = signal<LocalVoiceModelInfo | null>(null);
  let scanGeneration = 0;
  let inspectGeneration = 0;
  let scannedOnce = false;

  effect(() => {
    const summary = runtime().voiceConfig;
    if (!summary || untracked(dirty)) return;
    untracked(() => {
      if (summary.provider) provider.set(summary.provider);
      language.set(summary.language);
      drafts.set(buildInitialDrafts(summary));
      localPath.set(summary.local?.modelPath ?? "");
    });
  });

  const savedSummary = () => runtime().voiceConfig;
  const isLocal = () => provider() === "local";
  const cloudProvider = (): VoiceProvider => {
    const current = provider();
    return isCloudVoiceProvider(current) ? current : "xiaomi";
  };
  const info = () => providerInfo(cloudProvider());
  const draft = () => drafts()[cloudProvider()];
  const hasSavedKey = () => Boolean(savedSummary()?.providers[cloudProvider()]?.hasApiKey);

  const editDraft = (patch: Partial<ProviderDraft>) => {
    dirty.set(true);
    feedback.set(null);
    const id = cloudProvider();
    drafts.set({ ...drafts(), [id]: { ...drafts()[id], ...patch } });
  };

  const inspectPath = async (rawPath: string, applyResolved = false): Promise<LocalVoiceModelInfo> => {
    const gen = ++inspectGeneration;
    const result = await inspectLocalVoiceModel(rawPath);
    if (gen === inspectGeneration) {
      localInspection.set(result);
      if (applyResolved && result.resolvedPath && result.resolvedPath !== untracked(localPath)) {
        localPath.set(result.resolvedPath);
      }
    }
    return result;
  };

  const triggerScan = async (force = false) => {
    if (!force && scannedOnce) return;
    scannedOnce = true;
    const gen = ++scanGeneration;
    if (busy() === "") busy.set("scan");
    try {
      const res = await scanLocalVoiceModels();
      if (gen !== scanGeneration) return;
      scanResult.set(res);
      const currentPath = untracked(localPath).trim();
      if (!currentPath && res.models.length > 0) {
        const preferred = res.models[0]!.path;
        localPath.set(preferred);
        await inspectPath(preferred, true);
      } else if (currentPath) {
        await inspectPath(currentPath, false);
      }
    } finally {
      if (gen === scanGeneration && untracked(busy) === "scan") {
        busy.set("");
      }
    }
  };

  effect(() => {
    if (provider() === "local") {
      void untracked(() => triggerScan(false));
    }
  });

  const composeCloudDraft = (): { payload: VoiceConfigDraft; normalizedEndpoint: string } => {
    const id = cloudProvider();
    const current = draft();
    const normalizedEndpoint = validateEndpoint(current.endpoint);
    const model = current.model.trim();
    const apiKey = current.apiKey.trim();
    if (!info().upload && !model) {
      throw new Error("请填写语音识别模型名称");
    }
    if (!apiKey && !hasSavedKey()) {
      throw new Error("请先填写语音识别 API Key");
    }
    return {
      normalizedEndpoint,
      payload: {
        provider: id,
        language: language(),
        providers: {
          [id]: {
            ...(apiKey ? { apiKey } : {}),
            ...(info().upload ? {} : { model }),
            endpoint: normalizedEndpoint,
          },
        },
      },
    };
  };

  const runLocal = async (kind: "save" | "test") => {
    if (busy()) return;
    feedback.set(null);
    const rawPath = localPath().trim();
    if (!rawPath) {
      const msg = "请先选择或填写本地语音模型路径";
      localInspection.set({
        valid: false,
        runtimeAvailable: scanResult()?.runtimeAvailable ?? false,
        errorCode: "empty_path",
        message: msg,
      });
      feedback.set({ kind: "error", text: msg });
      notify("error", msg);
      return;
    }

    busy.set(kind);
    try {
      if (kind === "test") {
        const res = await testLocalVoiceModel(rawPath, language());
        if (res.resolvedPath) {
          localPath.set(res.resolvedPath);
        }
        await inspectPath(res.resolvedPath ?? rawPath, false);
        if (!res.ok) {
          feedback.set({ kind: "error", text: res.message });
          notify("error", res.message);
          return;
        }
        feedback.set({ kind: "success", text: res.message });
        notify("success", res.message);
        return;
      }

      const inspected = await inspectPath(rawPath, true);
      if (!inspected.valid || !inspected.resolvedPath) {
        const msg = inspected.message || "本地语音模型校验失败";
        feedback.set({ kind: "error", text: msg });
        notify("error", msg);
        return;
      }

      const res = await saveVoiceConfig({
        provider: "local",
        language: language(),
        local: { modelPath: inspected.resolvedPath },
      });
      if (!res.ok) {
        feedback.set({ kind: "error", text: res.message });
        notify("error", res.message);
        return;
      }
      localPath.set(inspected.resolvedPath);
      dirty.set(false);
      feedback.set({ kind: "success", text: res.message });
      notify("success", res.message);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      feedback.set({ kind: "error", text: msg });
      notify("error", msg);
    } finally {
      busy.set("");
    }
  };

  const run = async (kind: "save" | "test") => {
    if (isLocal()) {
      await runLocal(kind);
      return;
    }
    if (busy()) return;
    feedback.set(null);
    let built: { payload: VoiceConfigDraft; normalizedEndpoint: string };
    try {
      built = composeCloudDraft();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      feedback.set({ kind: "error", text: msg });
      notify("error", msg);
      return;
    }

    busy.set(kind);
    try {
      const res = kind === "test" ? await testVoiceConfig(built.payload) : await saveVoiceConfig(built.payload);
      if (!res.ok) {
        feedback.set({ kind: "error", text: res.message });
        notify("error", res.message);
        return;
      }
      if (kind === "save") {
        const id = cloudProvider();
        drafts.set({
          ...drafts(),
          [id]: { ...drafts()[id], apiKey: "", endpoint: built.normalizedEndpoint },
        });
        dirty.set(false);
      }
      feedback.set({ kind: "success", text: res.message });
      notify("success", res.message);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      feedback.set({ kind: "error", text: msg });
      notify("error", msg);
    } finally {
      busy.set("");
    }
  };

  const handlePickLocal = async (mode: "file" | "folder") => {
    if (busy()) return;
    feedback.set(null);
    busy.set("pick");
    try {
      const picked =
        mode === "file"
          ? await pickFile("选择本地语音识别模型（GGUF）", ["gguf"])
          : await pickFolder("选择本地语音识别模型目录");
      if (!picked) return;
      dirty.set(true);
      localPath.set(picked);
      const inspected = await inspectPath(picked, true);
      if (!inspected.valid) {
        feedback.set({ kind: "error", text: inspected.message });
        notify("error", inspected.message);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      feedback.set({ kind: "error", text: msg });
      notify("error", msg);
    } finally {
      busy.set("");
    }
  };

  const handleValidateLocal = async () => {
    if (busy()) return;
    feedback.set(null);
    busy.set("inspect");
    try {
      await inspectPath(localPath(), true);
    } finally {
      busy.set("");
    }
  };

  const visibleFeedback = () => {
    const fb = feedback();
    if (!fb) return null;
    if (isLocal() && fb.text === localInspection()?.message) return null;
    return fb;
  };

  const statusText = () => {
    const s = savedSummary();
    if (voiceSummaryReady(s)) {
      if (s!.provider === "local") {
        const name = voiceModelBasename(s!.local?.modelPath ?? "");
        return `当前服务：本地模型 · ${name || "已配置"}（离线）`;
      }
      return `当前服务：${desktopProviderLabel(s!.provider)} · 已配置密钥`;
    }
    return "当前服务：未配置（保存后可在桌面宠物环形菜单按住说话）";
  };

  return (
    <>
      <SectionLabel title="语音识别" />
      <Card>
        <Text testID="settings-voice-status" class="text-caption text-muted-foreground">
          {statusText()}
        </Text>

        <View class="gap-1.5">
          <Text class="text-caption text-muted-foreground">识别服务</Text>
          <SegmentedTabs
            align="start"
            items={desktopVoiceProviders.map((p) => ({
              value: p.id,
              label: p.label,
              testID: `settings-voice-provider-${p.id}`,
            }))}
            value={provider()}
            onChange={(next) => {
              if (busy()) return;
              provider.set(next);
              feedback.set(null);
            }}
          />
        </View>

        <If when={isLocal()}>
          <View class="gap-3" testID="settings-voice-local-panel">
            <View class="gap-1.5" testID="settings-voice-local-scan">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-caption text-muted-foreground">自动发现（Voice Space 本地模型）</Text>
                <Button
                  label={busy() === "scan" ? "扫描中…" : "重新扫描"}
                  variant="secondary"
                  size="sm"
                  disabled={!!busy()}
                  onPress={() => {
                    void triggerScan(true);
                  }}
                  testID="settings-voice-local-rescan"
                />
              </View>

              <If when={scanResult() && scanResult()!.models.length > 0}>
                <View class="gap-1.5">
                  <Each of={scanResult()?.models ?? []} key={(m) => m.path}>
                    {(model, idx) => {
                      const active = () => localPath().trim() === model().path;
                      const sizeLabel = () => formatModelBytes(model().sizeBytes);
                      return (
                        <Pressable
                          onPress={() => {
                            dirty.set(true);
                            feedback.set(null);
                            localPath.set(model().path);
                            void inspectPath(model().path, true);
                          }}
                          accessibilityLabel={`使用本地模型 ${model().displayName}`}
                          testID={`settings-voice-local-candidate-${idx()}`}
                          class={`rounded-lg border px-3 py-2 ${
                            active() ? "border-primary bg-chip" : "border-edge bg-card hover:bg-secondary"
                          }`}
                        >
                          <View class="flex-row items-center justify-between gap-2">
                            <Text class="text-body font-semibold text-foreground">{model().displayName}</Text>
                            <Text class="text-caption text-muted-foreground">
                              {`${model().architecture}${sizeLabel() ? ` · ${sizeLabel()}` : ""}`}
                            </Text>
                          </View>
                          <Text class="text-caption text-muted-foreground">{model().path}</Text>
                        </Pressable>
                      );
                    }}
                  </Each>
                </View>
              </If>

              <If when={scanResult() && scanResult()!.models.length === 0}>
                <Text testID="settings-voice-local-empty" class="text-caption text-muted-foreground">
                  未在默认位置扫描到 Voice Space 本地模型，请手动选择本地 GGUF 模型文件或模型目录
                </Text>
              </If>

              <If when={scanResult() && !scanResult()!.runtimeAvailable && Boolean(scanResult()!.runtimeDetail)}>
                <Text testID="settings-voice-local-runtime-warning" class="text-caption text-destructive">
                  {scanResult()!.runtimeDetail}
                </Text>
              </If>
            </View>

            <View class="gap-1.5">
              <FormField
                label="本地模型路径"
                hint="选择 Voice Space 已下载的 GGUF 模型文件（如 SenseVoiceSmall-Q8_0.gguf）或所在目录，识别全程离线不联网"
              >
                <TextField
                  value={localPath()}
                  onChange={(value) => {
                    dirty.set(true);
                    feedback.set(null);
                    localInspection.set(null);
                    localPath.set(value);
                  }}
                  placeholder="例如 /home/user/.local/share/com.voicespace.desktop/models/SenseVoiceSmall-Q8_0.gguf"
                  accessibilityLabel="本地语音模型路径"
                  maxLength={512}
                  monospace
                  testID="settings-voice-local-path"
                />
              </FormField>
              <View class="flex-row flex-wrap items-center gap-2">
                <Button
                  label="选择模型文件"
                  variant="secondary"
                  size="sm"
                  disabled={!!busy()}
                  onPress={() => {
                    void handlePickLocal("file");
                  }}
                  testID="settings-voice-local-pick-file"
                />
                <Button
                  label="选择目录"
                  variant="secondary"
                  size="sm"
                  disabled={!!busy()}
                  onPress={() => {
                    void handlePickLocal("folder");
                  }}
                  testID="settings-voice-local-pick-folder"
                />
                <Button
                  label={busy() === "inspect" ? "校验中…" : "校验路径"}
                  variant="secondary"
                  size="sm"
                  disabled={!!busy()}
                  onPress={() => {
                    void handleValidateLocal();
                  }}
                  testID="settings-voice-local-validate"
                />
              </View>
            </View>

            <If when={localInspection()}>
              {(ins) => (
                <Text
                  testID="settings-voice-local-validation"
                  class={`text-caption ${ins().valid ? "text-feedback-success" : "text-destructive"}`}
                >
                  {ins().message}
                </Text>
              )}
            </If>
          </View>
        </If>

        <If when={!isLocal()}>
          <FormField label="API Key" hint="密钥仅保存在本机 0600 私有配置文件，绝不写入通用偏好、快照或日志">
            <TextField
              value={draft().apiKey}
              onChange={(value) => editDraft({ apiKey: value })}
              placeholder={hasSavedKey() ? "已保存，留空保持不变" : `填写 ${info().label} API Key`}
              accessibilityLabel="语音识别 API Key"
              masked
              monospace
              testID="settings-voice-api-key"
            />
          </FormField>

          <If when={!info().upload}>
            <View class="gap-1.5">
              <FormField label="模型名称">
                <TextField
                  value={draft().model}
                  onChange={(value) => editDraft({ model: value })}
                  placeholder="例如 mimo-v2.5-asr"
                  accessibilityLabel="语音识别模型名称"
                  maxLength={64}
                  monospace
                  testID="settings-voice-model"
                />
              </FormField>
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={info().models} key={(m) => m}>
                  {(model) => (
                    <Pressable
                      onPress={() => editDraft({ model: model() })}
                      accessibilityLabel={`使用模型 ${model()}`}
                      testID={`settings-voice-model-preset-${model()}`}
                      class={`rounded-full border px-2.5 py-1 ${
                        draft().model === model() ? "border-primary bg-chip" : "border-edge bg-card hover:bg-secondary"
                      }`}
                    >
                      <Text class="text-caption text-foreground">{model()}</Text>
                    </Pressable>
                  )}
                </Each>
              </View>
            </View>
          </If>

          <View class="gap-1.5">
            <FormField label="服务地址">
              <TextField
                value={draft().endpoint}
                onChange={(value) => editDraft({ endpoint: value })}
                placeholder="https://…/v1"
                accessibilityLabel="语音识别服务地址"
                maxLength={200}
                monospace
                testID="settings-voice-endpoint"
              />
            </FormField>
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={info().endpoints} key={(ep) => ep.url}>
                {(ep) => (
                  <Pressable
                    onPress={() => editDraft({ endpoint: ep().url })}
                    accessibilityLabel={`使用${ep().label}地址`}
                    testID={`settings-voice-endpoint-preset-${ep().label}`}
                    class={`rounded-full border px-2.5 py-1 ${
                      draft().endpoint === ep().url ? "border-primary bg-chip" : "border-edge bg-card hover:bg-secondary"
                    }`}
                  >
                    <Text class="text-caption text-foreground">{ep().label}</Text>
                  </Pressable>
                )}
              </Each>
            </View>
          </View>
        </If>

        <If when={isLocal() || !info().upload}>
          <View class="gap-1.5">
            <Text class="text-caption text-muted-foreground">识别语言</Text>
            <SegmentedTabs
              align="start"
              items={languageLabels.map((l) => ({
                value: l.id,
                label: l.label,
                testID: `settings-voice-lang-${l.id}`,
              }))}
              value={language()}
              onChange={(next) => {
                if (busy()) return;
                dirty.set(true);
                language.set(next);
                feedback.set(null);
              }}
            />
          </View>
        </If>

        <View class="flex-row items-center gap-2 pt-1">
          <Button
            label={busy() === "save" ? "正在保存…" : "保存"}
            variant="primary"
            size="sm"
            disabled={!!busy()}
            onPress={() => {
              void run("save");
            }}
            testID="settings-voice-save"
          />
          <Button
            label={busy() === "test" ? "正在测试…" : isLocal() ? "测试识别" : "测试连接"}
            variant="secondary"
            size="sm"
            disabled={!!busy()}
            onPress={() => {
              void run("test");
            }}
            testID="settings-voice-test"
          />
        </View>

        <If when={visibleFeedback()}>
          {(fb) => (
            <Text
              testID="settings-voice-feedback"
              class={`text-caption ${fb().kind === "success" ? "text-feedback-success" : "text-destructive"}`}
            >
              {fb().text}
            </Text>
          )}
        </If>
      </Card>
    </>
  );
}
