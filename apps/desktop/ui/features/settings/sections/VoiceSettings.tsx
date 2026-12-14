import { effect, signal, Text, untracked, View } from "nsh";
import type { VoiceConfigDraft, VoiceConfigSummary, VoiceLanguage, VoiceProvider } from "../../../../../shared/voice-config";
import {
  defaultVoiceConfig,
  languageLabels,
  providerInfo,
  providerLabel,
  validateEndpoint,
  voiceProviders,
  voiceSummaryReady,
} from "../../../../../shared/voice-config";
import { Button, Card, FormField, Pressable, SectionLabel, SegmentedTabs, TextField } from "../../../components";
import { saveVoiceConfig, testVoiceConfig } from "../../../services/agent";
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
 * Cloud ASR configuration for desktop pet hold-to-talk (MiMo / Bailian / DeepSeek).
 * API keys are sent solely via `voice.config.save` / `voice.config.test` to the sidecar's
 * 0600 `voice.json` store and never touch preferences, snapshots, or logs.
 */
export function VoiceSettings() {
  const initialSummary = untracked(() => runtime().voiceConfig);
  const provider = signal<VoiceProvider>(initialSummary?.provider || "xiaomi");
  const language = signal<VoiceLanguage>(initialSummary?.language ?? "auto");
  const drafts = signal<Record<VoiceProvider, ProviderDraft>>(buildInitialDrafts(initialSummary));
  const dirty = signal(false);
  const busy = signal<"" | "save" | "test">("");
  const feedback = signal<{ kind: "success" | "error"; text: string } | null>(null);

  effect(() => {
    const summary = runtime().voiceConfig;
    if (!summary || untracked(dirty)) return;
    untracked(() => {
      if (summary.provider) provider.set(summary.provider);
      language.set(summary.language);
      drafts.set(buildInitialDrafts(summary));
    });
  });

  const savedSummary = () => runtime().voiceConfig;
  const info = () => providerInfo(provider());
  const draft = () => drafts()[provider()];
  const hasSavedKey = () => Boolean(savedSummary()?.providers[provider()]?.hasApiKey);

  const editDraft = (patch: Partial<ProviderDraft>) => {
    dirty.set(true);
    feedback.set(null);
    const id = provider();
    drafts.set({ ...drafts(), [id]: { ...drafts()[id], ...patch } });
  };

  const composeDraft = (): { payload: VoiceConfigDraft; normalizedEndpoint: string } => {
    const id = provider();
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

  const run = async (kind: "save" | "test") => {
    if (busy()) return;
    feedback.set(null);
    let built: { payload: VoiceConfigDraft; normalizedEndpoint: string };
    try {
      built = composeDraft();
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
        const id = provider();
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

  const statusText = () => {
    const s = savedSummary();
    if (voiceSummaryReady(s)) {
      return `当前服务：${providerLabel(s!.provider)} · 已配置密钥`;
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
            items={voiceProviders.map((p) => ({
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

        <If when={!info().upload}>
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
            label={busy() === "test" ? "正在测试…" : "测试连接"}
            variant="secondary"
            size="sm"
            disabled={!!busy()}
            onPress={() => {
              void run("test");
            }}
            testID="settings-voice-test"
          />
        </View>

        <If when={feedback()}>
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
