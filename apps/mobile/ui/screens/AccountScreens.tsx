import { Scroll, signal, Text, token, View } from "nsh";
import { Icon } from "../../../desktop/ui/components/Icon";
import { Pressable } from "../../../desktop/ui/components/Pressable";
import { resolveUserBloub, type BloubAvatarPreset, type BloubPhase1MaterialId } from "../../../desktop/ui/theme/avatar";
import * as m from "../client";
import { MobileBloubPicker } from "../components/MobileBloubPicker";
import * as voice from "../voice";
import {
  languageLabels,
  providerInfo,
  providerLabel,
  validateEndpoint,
  voiceProviders,
  voiceReady,
  type ProviderSettings,
  type VoiceConfig,
  type VoiceProvider,
} from "../voice-config";
import { Action, bottomInset, Field, Label, Notice, safeBottom, safeLeft, safeRight, Segment, small, TopBar, UserAvatar } from "./shared";

const reason = (e: unknown) => e instanceof Error ? e.message : String(e);

function VoiceSection() {
  const c = () => voice.voiceConfig();
  const status = () => !c().provider ? "未配置" : voiceReady(c()) ? providerLabel(c().provider) : "缺少 API Key";
  return <View class="gap-2"><Label text="语音输入"/>
    <View class="rounded-card border border-edge bg-card">
      <Pressable class="min-h-[52px] flex-row items-center gap-3 rounded-card px-4 active:bg-chip" testID="mobile-voice-settings"
        accessibilityLabel={`语音识别，${status()}`} onPress={() => { m.alert.set(""); m.page.set("voice"); }}>
        <Icon name="mic" size={20} color={token("muted-foreground")}/>
        <Text class="min-w-0 flex-1 line-clamp-1 text-label text-foreground">语音识别</Text>
        <Text class={`shrink-0 text-meta ${voiceReady(c()) ? "text-muted-foreground" : "text-faint-foreground"}`}>{status()}</Text>
        <Icon name="chevronRight" size={16} color={token("faint-foreground")}/></Pressable>
    </View></View>;
}

export function AccountPage() {
  const email = () => m.session()?.credentials.email ?? "";
  const editingAvatar = signal(false);
  const savingAvatar = signal(false);
  const currentUserPreset = (): BloubAvatarPreset => {
    const resolved = resolveUserBloub(m.accountAvatarSeed(), m.userAvatar());
    const mat: BloubPhase1MaterialId =
      resolved.material === "sticker" || resolved.material === "matrix" ? resolved.material : "flat";
    return {
      shape: resolved.shape,
      color: resolved.color,
      expression: resolved.expression,
      material: mat,
    };
  };
  const draftAvatar = signal<BloubAvatarPreset>(currentUserPreset());
  const toggleEditor = () => {
    if (!editingAvatar()) draftAvatar.set(currentUserPreset());
    editingAvatar.set(!editingAvatar());
  };
  const saveAvatar = async () => {
    if (savingAvatar()) return;
    savingAvatar.set(true);
    try {
      const ok = await m.savePersonalAvatar(draftAvatar());
      if (ok) editingAvatar.set(false);
    } finally {
      savingAvatar.set(false);
    }
  };
  const resetAvatar = async () => {
    if (savingAvatar()) return;
    savingAvatar.set(true);
    try {
      const ok = await m.savePersonalAvatar(null);
      if (ok) {
        draftAvatar.set(currentUserPreset());
        editingAvatar.set(false);
      }
    } finally {
      savingAvatar.set(false);
    }
  };
  return <View class="flex-1 bg-background"><TopBar title="我的设置"/>
    <Scroll class="flex-1" contentClass="gap-5 pt-2" contentStyle={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight(), paddingBottom: safeBottom() + 24 }}>
      <View class="items-center gap-1.5 pb-1">
        <Pressable
          role="button"
          accessibilityLabel="定制个人 Bloub 头像"
          testID="mobile-account-avatar"
          onPress={toggleEditor}
          class="mb-1.5 h-[76px] w-[76px] items-center justify-center rounded-full active:bg-chip"
        >
          <UserAvatar
            name={m.accountAvatarLabel()}
            seed={m.accountAvatarSeed()}
            avatar={editingAvatar() ? draftAvatar() : (m.userAvatar() ?? undefined)}
            size={72}
          />
        </Pressable>
        <Text class="text-heading font-semibold text-foreground">{email()}</Text>
        <Text class="text-meta text-muted-foreground">{m.session()?.credentials.coordinatorUrl}</Text>
      </View>
      <View class="gap-2">
        <Label text="个人头像" />
        <View class="rounded-card border border-edge bg-card">
          <Pressable
            class="min-h-[52px] flex-row items-center gap-3 rounded-card px-4 active:bg-chip"
            testID="mobile-user-avatar-toggle"
            accessibilityLabel="定制个人 Bloub 头像"
            onPress={toggleEditor}
          >
            <Icon name="skill" size={20} color={token("muted-foreground")} />
            <Text class="min-w-0 flex-1 line-clamp-1 text-label text-foreground">定制个人 Bloub 头像</Text>
            <Text class="shrink-0 text-meta text-muted-foreground">{m.userAvatar() ? "已定制" : "默认"}</Text>
            <Icon name={editingAvatar() ? "chevronUp" : "chevronRight"} size={16} color={token("faint-foreground")} />
          </Pressable>
        </View>
        <If when={editingAvatar()}>
          <View class="gap-3">
            <MobileBloubPicker
              testIdPrefix="mobile-user-avatar"
              shape={draftAvatar().shape}
              color={draftAvatar().color}
              expression={draftAvatar().expression}
              material={draftAvatar().material}
              disabled={savingAvatar()}
              hint="定制你的个人 Bloub 形象，点头像可互动"
              onChange={(next) => draftAvatar.set(next)}
            />
            <View class="flex-row gap-2">
              <View class="flex-1">
                <Action
                  label={savingAvatar() ? "保存中…" : "保存头像"}
                  disabled={savingAvatar()}
                  testID="mobile-user-avatar-save"
                  press={() => { void saveAvatar(); }}
                />
              </View>
              <If when={Boolean(m.userAvatar())}>
                <Action
                  label="恢复默认"
                  tone="neutral"
                  disabled={savingAvatar()}
                  testID="mobile-user-avatar-reset"
                  press={() => { void resetAvatar(); }}
                />
              </If>
            </View>
          </View>
        </If>
      </View>
      <VoiceSection/>
      <View class="gap-2"><Label text="设备"/>
        <View class="rounded-card border border-edge bg-card px-4">
          <View class="min-h-[52px] flex-row items-center gap-3"><Icon name="smartphone" size={20} color={token("muted-foreground")}/>
            <Text class="min-w-0 flex-1 line-clamp-1 text-label text-foreground">{m.session()?.identity.label}</Text><Text class={small}>本机</Text></View>
          <Each of={m.devices().filter(h => h.hostId !== m.session()?.identity.hostId)} key={h => h.hostId}>{h =>
            <View class="min-h-[52px] flex-row items-center gap-3"><Icon name={h().platform === "android" ? "smartphone" : "monitor"} size={20} color={token("muted-foreground")}/>
              <Text class="min-w-0 flex-1 line-clamp-1 text-label text-foreground">{h().label}</Text>
              <View class={`h-2 w-2 rounded-full ${h().online ? "bg-online" : "bg-offline"}`}/><Text class={small}>{h().online ? "在线" : "离线"}</Text></View>}</Each>
        </View></View>
      <Notice/><Action label="退出登录" tone="outline" disabled={m.sending() || m.working()} press={() => { void m.logout(); }} /></Scroll></View>;
}

/** The recognition service: a draft of provider, key, model, address and language, applied only by 保存. */
export function VoicePage() {
  const saved = voice.voiceConfig();
  const provider = signal<VoiceProvider>(saved.provider || "xiaomi");
  const drafts = signal(Object.fromEntries(voiceProviders.map(({ id }) => [id, { ...saved.providers[id], apiKey: "" }])) as Record<VoiceProvider, ProviderSettings>);
  const language = signal(saved.language);
  const busy = signal<"" | "save" | "test">(""), passed = signal("");
  const draft = () => drafts()[provider()];
  const edit = (patch: Partial<ProviderSettings>) => { drafts.set({ ...drafts(), [provider()]: { ...draft(), ...patch } }); passed.set(""); };
  const hasKey = () => !!voice.voiceConfig().providers[provider()].apiKey;
  const info = () => providerInfo(provider());
  const compose = (): VoiceConfig => {
    const current = voice.voiceConfig(), id = provider(), d = draft();
    const next = { apiKey: d.apiKey.trim() || current.providers[id].apiKey, model: d.model.trim(), endpoint: validateEndpoint(d.endpoint) };
    if (!next.model && !info().upload) throw new Error("请填写模型名称");
    if (!next.apiKey) throw new Error("请填写 API Key");
    return { ...current, provider: id, language: language(), providers: { ...current.providers, [id]: next } };
  };
  const run = async (kind: "save" | "test") => {
    if (busy()) return;
    m.alert.set(""); passed.set("");
    let next: VoiceConfig;
    try { next = compose(); } catch (e) { m.alert.set(reason(e)); return; }
    busy.set(kind);
    try {
      if (kind === "test") { await voice.transcribe(next, voice.silentWav()); passed.set(`${info().label} 连接成功`); }
      else { await voice.saveVoiceConfig(next); m.back(); }
    } catch (e) { m.alert.set(kind === "save" ? "保存失败，请重试" : reason(e)); }
    finally { busy.set(""); }
  };
  return <View class="flex-1 bg-background"><TopBar title="语音识别"/>
    <Scroll class="flex-1" contentClass="gap-5 pt-2" keyboardShouldPersistTaps="handled"
      contentStyle={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight(), paddingBottom: bottomInset() + 24 }}>
      <View class="gap-2"><Label text="识别服务"/>
        <Segment options={voiceProviders} value={provider()} set={v => { provider.set(v); passed.set(""); m.alert.set(""); }} testID="mobile-voice-provider" disabled={!!busy()}/></View>
      <View class="gap-2"><Label text="API Key"/>
        <Field label={hasKey() ? "已保存，留空保持不变" : `${info().label} API Key`} value={draft().apiKey} set={v => edit({ apiKey: v })} masked/></View>
      <If when={!info().upload}><View class="gap-2"><Label text="模型"/><Field label="模型名称" value={draft().model} set={v => edit({ model: v })} max={64}/>
        <View class="flex-row flex-wrap gap-2 px-1"><Each of={info().models} key={id => id}>{id => <Pressable accessibilityLabel={`使用 ${id()}`}
          class={`min-h-9 justify-center rounded-full border px-3 ${draft().model === id() ? "border-primary bg-card" : "border-edge bg-card"}`} onPress={() => edit({ model: id() })}>
          <Text class="text-meta text-foreground">{id()}</Text></Pressable>}</Each></View></View></If>
      <View class="gap-2"><Label text="服务地址"/><Field label="服务地址" value={draft().endpoint} set={v => edit({ endpoint: v })} max={200}/>
        <View class="flex-row flex-wrap gap-2 px-1"><Each of={info().endpoints} key={e => e.url}>{e => <Pressable accessibilityLabel={`使用${e().label}地址`}
          class={`min-h-9 justify-center rounded-full border px-3 ${draft().endpoint === e().url ? "border-primary bg-card" : "border-edge bg-card"}`} onPress={() => edit({ endpoint: e().url })}>
          <Text class="text-meta text-foreground">{e().label}</Text></Pressable>}</Each></View></View>
      <If when={!info().upload}><View class="gap-2"><Label text="识别语言"/>
        <Segment options={languageLabels} value={language()} set={v => { language.set(v); passed.set(""); }} testID="mobile-voice-language"/></View></If>
      <View class="gap-3 pt-1">
        <Action label={busy() === "save" ? "正在保存…" : "保存"} disabled={!!busy()} press={() => { void run("save"); }} testID="mobile-voice-save"/>
        <Action label={busy() === "test" ? "正在测试…" : "测试连接"} tone="neutral" disabled={!!busy()} press={() => { void run("test"); }} testID="mobile-voice-test"/>
      </View>
      <If when={passed()}>{v => <Text testID="mobile-voice-passed" role="text" class="px-1 text-body text-feedback-success">{v()}</Text>}</If>
      <Notice/>
    </Scroll></View>;
}

export function CreateScreen() {
  const can = () => m.connected() && !!m.owner(m.selectedHost())?.available && !!m.owner(m.selectedHost())?.canCreate;
  return <View class="flex-1 bg-background"><TopBar title="新建 Bot"/>
    <Scroll class="flex-1" contentClass="gap-5 pt-2" keyboardShouldPersistTaps="handled"
      contentStyle={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight(), paddingBottom: bottomInset() + 24 }}>
      <View class="gap-2"><Label text="名字"/><Field label="Bot 名字" value={m.name()} set={v => m.name.set(v)} max={24}/></View>
      <View class="gap-2">
        <Label text="Bloub 头像" />
        <MobileBloubPicker
          testIdPrefix="mobile-create-avatar"
          shape={m.createAvatar().shape}
          color={m.createAvatar().color}
          expression={m.createAvatar().expression}
          material={m.createAvatar().material}
          disabled={m.sending()}
          onChange={(next) => m.createAvatar.set(next)}
        />
      </View>
      <View class="gap-2"><Label text="归属电脑"/>
        <Each of={m.hosts()} key={h => h.hostId}>{h => <Pressable accessibilityLabel={h().label} disabled={!h().available || !h().canCreate || m.sending()}
          onPress={() => m.selectedHost.set(h().hostId)} class={`min-h-[52px] flex-row items-center gap-3 rounded-field border px-4 ${h().hostId === m.selectedHost() ? "border-primary bg-card" : "border-edge bg-card"}`}>
          <Icon name="monitor" size={20} color={token("muted-foreground")}/>
          <Text class="min-w-0 flex-1 line-clamp-1 text-label font-semibold text-foreground">{h().label}</Text>
          <If when={h().hostId === m.selectedHost() && h().available && h().canCreate} else={<Text class={small}>{!h().online ? "离线" : !h().available ? "正在同步" : !h().canCreate ? "需更新电脑端" : ""}</Text>}>
            <Icon name="check" size={18} strokeWidth={2.2}/></If></Pressable>}</Each>
        <If when={m.hosts().length === 0}><Text class="px-1 text-body text-muted-foreground">没有可用的电脑</Text></If>
      </View>
      <Action label={m.sending() ? "正在创建…" : m.pending()?.call.method === "create" ? "重试创建" : "创建"} disabled={m.sending() || !can() || !m.name().trim()} press={() => { void m.submit("create"); }}/>
      <Notice />
    </Scroll></View>;
}
