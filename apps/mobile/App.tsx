import { cleanup, Clipboard, computed, effect, host, Image, Keyboard, keyboardFrame, lifecycle, mount, Overlay, Picker, safeArea, Scroll, signal, Text, token, untracked, View, type JSX, type ScrollRef } from "nsh";
import { Input, Popover, TextView } from "nsh/base";
import { BackHandler } from "nsh/mobile";
import { FileViewer } from "../desktop/ui/components/FileViewer";
import { linkPath, previewLinkKey } from "../../packages/agent/src/preview";
import { BotAvatar } from "../desktop/ui/components/BotAvatar";
import { Icon } from "../desktop/ui/components/Icon";
import { Pressable } from "../desktop/ui/components/Pressable";
import { PulsingDots } from "../desktop/ui/components/PulsingDots";
import { avatarShapes, botFill } from "../desktop/ui/theme/avatar";
import { CHAT_IMAGE_LIMIT, type ChatImage, type PanelTab } from "../../packages/agent/src/protocol";
import { preview } from "./ui/attachments";
import { MobileAttentionCard } from "./ui/AttentionCard";
import { buildMobileTimeline } from "./ui/attentions";
import { PeerPanel } from "../desktop/ui/components/PeerPanel";
import * as m from "./ui/client";
import { copyableText, createReplyDraft, resolveReplySummary } from "./ui/messages";
import { ReplyProgress } from "./ui/ReplyProgress";
import { hasBlockMarkdown, plainSummary } from "./ui/text";
import { activeWorkRows, applyActivityPanelResult, emptyActivityMenuState, type ActivityMenuState } from "./ui/activity-menu";
import * as voice from "./ui/voice";
import { languageLabels, providerInfo, providerLabel, validateEndpoint, voiceProviders, voiceReady, VOICE_MAX_MS,
  type ProviderSettings, type VoiceConfig, type VoiceProvider, type VoiceSendMode } from "./ui/voice-config";

const round = "h-11 w-11 shrink-0 items-center justify-center rounded-full border border-edge bg-card";
const bar = "h-16 shrink-0 flex-row items-center justify-between gap-2 px-4";
const pageTitle = "min-w-0 flex-1 line-clamp-1 text-center text-nav font-semibold text-foreground";
const text = "text-title font-semibold text-foreground";
const small = "text-meta text-muted-foreground";
const legacyPaste = (host.params as { legacyPaste?: boolean }).legacyPaste === true;
const safeTop = () => safeArea().top;
const safeBottom = () => safeArea().bottom;
const safeLeft = () => safeArea().left;
const safeRight = () => safeArea().right;
const bottomInset = () => Math.max(safeArea().bottom, keyboardFrame().height);
function HeaderBar(p: { children?: JSX.Element; testID?: string }) {
  return <View class="shrink-0" style={{ paddingTop: safeTop(), paddingLeft: safeLeft(), paddingRight: safeRight() }}>
    <View class={bar} testID={p.testID}>{p.children}</View>
  </View>;
}
function Avatar(p: { bot: m.BotItem; size: number }) {
  return <BotAvatar shape={avatarShapes.find(s => s.id === p.bot.shape)?.id ?? "jelly"} color={p.bot.color} size={p.size} />;
}
type CircleIcon = "plus" | "more" | "arrowLeft" | "close";
function Circle(p: { icon: CircleIcon; label: string; press: () => void; disabled?: boolean; testID?: string; floating?: boolean }) {
  return <Pressable class={`${round} ${p.floating ? "shadow-float" : ""}`} onPress={p.press} disabled={p.disabled} accessibilityLabel={p.label} testID={p.testID}>
    <Icon name={p.icon} size={22} /></Pressable>;
}
function Back(p: { floating?: boolean }) { return <Circle icon="arrowLeft" label="返回" press={m.back} floating={p.floating} />; }
/** A page's top bar: back, a centered title and an empty slot as wide as the back button. */
function TopBar(p: { title: string; testID?: string }) {
  return <HeaderBar testID={p.testID}><Back/><Text class={pageTitle}>{p.title}</Text><View class="w-11"/></HeaderBar>;
}
function Action(p: { label: string; press: () => void; disabled?: boolean; tone?: "primary" | "outline" | "neutral"; testID?: string }) {
  const outline = p.tone === "outline" || p.tone === "neutral";
  return <Pressable class={`min-h-11 items-center justify-center rounded-full px-5 ${outline ? "border border-edge bg-card" : p.disabled ? "bg-secondary" : "bg-primary"}`}
    accessibilityLabel={p.label} disabled={p.disabled} onPress={p.press} testID={p.testID}>
    <Text class={`text-label font-semibold ${p.tone === "outline" ? "text-destructive" : p.disabled ? "text-muted-foreground" : outline ? "text-foreground" : "text-primary-foreground"}`}>{p.label}</Text></Pressable>;
}
/** A pill of two or three choices, the selected one raised: the detail tabs' look at a smaller size. */
function Segment<T extends string>(p: { options: readonly { id: T; label: string }[]; value: T; set: (v: T) => void; testID: string; disabled?: boolean }) {
  return <View class="flex-row rounded-full bg-muted p-1" testID={p.testID}>
    <Each of={[...p.options]} key={o => o.id}>{o => <Pressable accessibilityLabel={o().label} selected={o().id === p.value} disabled={p.disabled}
      testID={`${p.testID}-${o().id}`} onPress={() => p.set(o().id)}
      class={`h-9 min-w-0 flex-1 items-center justify-center rounded-full px-2 ${o().id === p.value ? "bg-card shadow-float" : ""}`}>
      <Text class={`line-clamp-1 text-label ${o().id === p.value ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{o().label}</Text></Pressable>}</Each>
  </View>;
}
function Field(p: { value: string; set: (v: string) => void; label: string; max?: number; masked?: boolean; submit?: () => void }) {
  return <Input class="h-12 w-full rounded-field border border-input bg-card px-4 text-message text-foreground" value={p.value}
    onChange={e => p.set(e.value)} placeholder={p.label} accessibilityLabel={p.label} maxLength={p.max} masked={p.masked} onSubmit={p.submit} />;
}
function Label(p: { text: string }) { return <Text class="px-1 text-meta font-semibold text-muted-foreground">{p.text}</Text>; }
function Notice() {
  return <If when={m.alert()}>{v => <Text testID="mobile-notice" role="alert" class="px-4 py-2 text-body text-destructive">{v()}</Text>}</If>;
}
function SendButton(p: { sending: boolean; retry: boolean; disabled: boolean; accent: string; press: () => void }) {
  const isSending = computed(() => p.sending);
  const label = () => (p.sending ? "正在发送" : p.retry ? "重试" : "发送");
  const active = () => p.sending || !p.disabled;
  return <Pressable
    testID="mobile-chat-send"
    class="min-h-11 min-w-[72px] shrink-0 items-center justify-center rounded-full px-5"
    style={{ backgroundColor: active() ? botFill(p.accent) : token("secondary") }}
    accessibilityLabel={label()}
    disabled={p.disabled}
    onPress={p.press}>
    <If when={isSending()} else={
      <Text class={`text-label font-semibold ${p.disabled ? "text-muted-foreground" : "text-primary-foreground"}`}>{p.retry ? "重试" : "发送"}</Text>
    }>
      <View class="h-6 justify-center"><PulsingDots color={token("primary-foreground")} testID="mobile-sending-dot" /></View>
    </If>
  </Pressable>;
}
function Login() {
  const url = signal(m.hint().url), email = signal(m.hint().email), password = signal(""), invite = signal("");
  const registering = signal(false);
  const disabled = () => m.working() || !url().trim() || !email().trim() || !password() || (registering() && !invite().trim());
  const submit = () => { if (!disabled()) void m.login(url(), email(), password(), registering() ? invite() : ""); };
  return <Scroll class="flex-1 bg-background" contentClass="gap-3" keyboardShouldPersistTaps="handled"
    contentStyle={{ paddingTop: safeTop() + 48, paddingLeft: 20 + safeLeft(), paddingRight: 20 + safeRight(), paddingBottom: bottomInset() + 24 }}>
    <Text class="mb-4 text-display font-bold text-foreground">{registering() ? "注册账号" : "登录 DeepBot"}</Text>
    <Field value={url()} set={v => url.set(v)} label="协调服务地址" />
    <Field value={email()} set={v => email.set(v)} label="账号邮箱" />
    <Field value={password()} set={v => password.set(v)} label="账号口令" masked submit={submit} />
    <If when={registering()}><Field value={invite()} set={v => invite.set(v)} label="首次注册邀请码" submit={submit}/></If>
    <View class="pt-2"><Action label={m.working() ? "正在连接…" : registering() ? "注册并连接" : "登录并连接"} disabled={disabled()} press={submit} /></View>
    <Notice/><Pressable class="min-h-11 items-center justify-center" disabled={m.working()}
      onPress={() => { registering.set(!registering()); m.alert.set(""); }}>
      <Text class="text-label text-muted-foreground">{registering() ? "已有账号，去登录" : "使用邀请码注册"}</Text></Pressable>
  </Scroll>;
}
function time(value: number) {
  if (!value) return "";
  const d = new Date(value);
  return d.toDateString() === new Date().toDateString() ? d.getHours().toString().padStart(2, "0") + ":" + d.getMinutes().toString().padStart(2, "0")
    : (d.getMonth() + 1) + "/" + d.getDate();
}
/** Fades the messages passing under the floating chat header, so its buttons stay legible over long replies. */
function fade() {
  const solid = token("background"), clear = solid.slice(0, 7) + "00";
  return `linear-gradient(to bottom, ${solid} 0%, ${solid} 35%, ${clear} 100%)`;
}
/** What a Bot's row says under its name: the latest message, why there is none, or that its computer is away. */
function summary(b: m.BotItem) {
  if (!m.owner(b.hostId)?.available) return "电脑离线";
  return plainSummary(b.summary) || "暂无消息";
}
const key = (b: m.BotItem) => b.hostId + "/" + b.id;
function Home() {
  const pinned = computed(() => m.bots().filter(b => b.pinned).sort((a, b) => a.pinnedAt - b.pinnedAt));
  const others = computed(() => m.bots().filter(b => !b.pinned).sort((a, b) => b.time - a.time));
  return <View class="flex-1 bg-background">
    <HeaderBar testID="mobile-home-header"><Pressable class={round} testID="mobile-account" accessibilityLabel="我的设置" onPress={() => m.page.set("account")}>
      <Text class="text-[18px] font-bold text-foreground">{m.accountInitial()}</Text></Pressable>
      <Circle icon="plus" label="新建 Bot" testID="mobile-create-bot" press={m.create} /></HeaderBar><Notice />
    <If when={!!m.pending()}><View class="px-4 pb-2"><Action label="查看待确认操作" press={m.resume}/></View></If>
    <Scroll class="flex-1" contentStyle={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight(), paddingBottom: safeBottom() + 24 }}>
      <If when={pinned().length > 0}><View class="flex-row flex-wrap justify-center pb-3 pt-2" testID="mobile-pinned-bots">
        <Each of={pinned()} key={key}>{b => <Pressable class="w-[33.333%] items-center gap-1 rounded-card px-1.5 py-2 active:bg-chip"
          testID={`mobile-pinned-bot-${b().id}`} accessibilityLabel={`打开 ${b().name}`} onPress={() => m.chat(b())}>
          <Avatar bot={b()} size={76}/>
          <Text class="mt-1 w-full line-clamp-1 text-center text-title font-semibold text-foreground">{b().name}</Text>
          <Text class="w-full line-clamp-1 text-center text-caption text-muted-foreground">{summary(b())}</Text>
        </Pressable>}</Each></View></If>
      <Each of={others()} key={key}>{b => <Pressable class="min-h-[72px] flex-row items-center gap-3 rounded-card px-1 py-2 active:bg-chip"
        accessibilityLabel={`打开 ${b().name}`} onPress={() => m.chat(b())}>
        <Avatar bot={b()} size={48} /><View class="min-w-0 flex-1 gap-0.5"><View class="flex-row items-center gap-2">
          <Text class="min-w-0 flex-1 line-clamp-1 text-title font-semibold text-foreground">{b().name}</Text>
          <If when={!!b().summary}><Text class="shrink-0 text-caption text-muted-foreground">{time(b().time)}</Text></If>
        </View><Text class={`line-clamp-1 text-body ${b().summary && m.owner(b().hostId)?.available ? "text-muted-foreground" : "text-faint-foreground"}`}>{summary(b())}</Text></View>
      </Pressable>}</Each>
      <If when={m.bots().length === 0 && m.session() !== null}><Text class="mt-12 text-center text-label text-muted-foreground">{!m.connected() ? m.connectionMessage() : m.hosts().some(h => h.available) ? "暂无 Bot" : "等待电脑上线或更新 DeepBot"}</Text></If>
    </Scroll>
  </View>;
}
function AccountPage() {
  const email = () => m.session()?.credentials.email ?? "";
  return <View class="flex-1 bg-background"><TopBar title="我的设置"/>
    <Scroll class="flex-1" contentClass="gap-5 pt-2" contentStyle={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight(), paddingBottom: safeBottom() + 24 }}>
      <View class="items-center gap-1.5 pb-1">
        <View class="mb-1.5 h-[72px] w-[72px] items-center justify-center rounded-full border border-edge bg-chip">
          <Text class="text-[30px] font-semibold text-icon-foreground">{m.accountInitial()}</Text></View>
        <Text class="text-heading font-semibold text-foreground">{email()}</Text>
        <Text class="text-meta text-muted-foreground">{m.session()?.credentials.coordinatorUrl}</Text>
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
const sendModes = [{ id: "direct", label: "直接发送" }, { id: "confirm", label: "确认后发送" }] as const;
const reason = (e: unknown) => e instanceof Error ? e.message : String(e);
function VoiceSection() {
  const c = () => voice.voiceConfig();
  const status = () => !c().provider ? "未配置" : voiceReady(c()) ? providerLabel(c().provider) : "缺少 API Key";
  const setMode = (mode: VoiceSendMode) => {
    if (mode !== c().sendMode) void voice.saveVoiceConfig({ ...c(), sendMode: mode }).catch(() => m.alert.set("发送方式保存失败，请重试"));
  };
  return <View class="gap-2"><Label text="语音输入"/>
    <View class="rounded-card border border-edge bg-card">
      <Pressable class="min-h-[52px] flex-row items-center gap-3 rounded-card px-4 active:bg-chip" testID="mobile-voice-settings"
        accessibilityLabel={`语音识别，${status()}`} onPress={() => { m.alert.set(""); m.page.set("voice"); }}>
        <Icon name="mic" size={20} color={token("muted-foreground")}/>
        <Text class="min-w-0 flex-1 line-clamp-1 text-label text-foreground">语音识别</Text>
        <Text class={`shrink-0 text-meta ${voiceReady(c()) ? "text-muted-foreground" : "text-faint-foreground"}`}>{status()}</Text>
        <Icon name="chevronRight" size={16} color={token("faint-foreground")}/></Pressable>
      <View class="gap-2 px-4 pb-3.5 pt-1">
        <Text class="text-label text-foreground">发送方式</Text>
        <Segment options={sendModes} value={c().sendMode} set={setMode} testID="mobile-voice-send-mode"/>
        <Text class="text-meta text-muted-foreground">{c().sendMode === "direct" ? "识别成功后直接发给当前 Bot" : "识别文字填入输入框，可修改后再发送"}</Text>
      </View>
    </View></View>;
}
/** The recognition service: a draft of provider, key, model, address and language, applied only by 保存. */
function VoicePage() {
  const saved = voice.voiceConfig();
  const provider = signal<VoiceProvider>(saved.provider || "xiaomi");
  const drafts = signal<Record<VoiceProvider, ProviderSettings>>({ xiaomi: { ...saved.providers.xiaomi, apiKey: "" }, aliyun: { ...saved.providers.aliyun, apiKey: "" } });
  const language = signal(saved.language);
  const busy = signal<"" | "save" | "test">(""), passed = signal("");
  const draft = () => drafts()[provider()];
  const edit = (patch: Partial<ProviderSettings>) => { drafts.set({ ...drafts(), [provider()]: { ...draft(), ...patch } }); passed.set(""); };
  const hasKey = () => !!voice.voiceConfig().providers[provider()].apiKey;
  const info = () => providerInfo(provider());
  const compose = (): VoiceConfig => {
    const current = voice.voiceConfig(), id = provider(), d = draft();
    const next = { apiKey: d.apiKey.trim() || current.providers[id].apiKey, model: d.model.trim(), endpoint: validateEndpoint(d.endpoint) };
    if (!next.model) throw new Error("请填写模型名称");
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
      <View class="gap-2"><Label text="模型"/><Field label="模型名称" value={draft().model} set={v => edit({ model: v })} max={64}/>
        <View class="flex-row flex-wrap gap-2 px-1"><Each of={info().models} key={id => id}>{id => <Pressable accessibilityLabel={`使用 ${id()}`}
          class={`min-h-9 justify-center rounded-full border px-3 ${draft().model === id() ? "border-primary bg-card" : "border-edge bg-card"}`} onPress={() => edit({ model: id() })}>
          <Text class="text-meta text-foreground">{id()}</Text></Pressable>}</Each></View></View>
      <View class="gap-2"><Label text="服务地址"/><Field label="服务地址" value={draft().endpoint} set={v => edit({ endpoint: v })} max={200}/>
        <View class="flex-row flex-wrap gap-2 px-1"><Each of={info().endpoints} key={e => e.url}>{e => <Pressable accessibilityLabel={`使用${e().label}地址`}
          class={`min-h-9 justify-center rounded-full border px-3 ${draft().endpoint === e().url ? "border-primary bg-card" : "border-edge bg-card"}`} onPress={() => edit({ endpoint: e().url })}>
          <Text class="text-meta text-foreground">{e().label}</Text></Pressable>}</Each></View></View>
      <View class="gap-2"><Label text="识别语言"/>
        <Segment options={languageLabels} value={language()} set={v => { language.set(v); passed.set(""); }} testID="mobile-voice-language"/></View>
      <View class="gap-3 pt-1">
        <Action label={busy() === "save" ? "正在保存…" : "保存"} disabled={!!busy()} press={() => { void run("save"); }} testID="mobile-voice-save"/>
        <Action label={busy() === "test" ? "正在测试…" : "测试连接"} tone="neutral" disabled={!!busy()} press={() => { void run("test"); }} testID="mobile-voice-test"/>
      </View>
      <If when={passed()}>{v => <Text testID="mobile-voice-passed" role="text" class="px-1 text-body text-feedback-success">{v()}</Text>}</If>
      <Notice/>
    </Scroll></View>;
}
function Create() {
  const can = () => m.connected() && !!m.owner(m.selectedHost())?.available && !!m.owner(m.selectedHost())?.canCreate;
  return <View class="flex-1 bg-background"><TopBar title="新建 Bot"/>
    <Scroll class="flex-1" contentClass="gap-5 pt-2" keyboardShouldPersistTaps="handled"
      contentStyle={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight(), paddingBottom: bottomInset() + 24 }}>
      <View class="gap-2"><Label text="名字"/><Field label="Bot 名字" value={m.name()} set={v => m.name.set(v)} max={24}/></View>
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
function Attachment(p: { messageId: string; image: ChatImage }) {
  const source = signal(""), loading = signal(false);
  let mounted = true;
  cleanup(() => { mounted = false; });
  const load = async () => {
    if (loading()) return;
    if (m.owner(m.selected()?.hostId ?? "")?.preview) {
      m.showFile(p.image.name, { kind: "chatImage", messageId: p.messageId, imageId: p.image.id }); return;
    }
    loading.set(true);
    try { const uri = await m.loadImage(p.messageId, p.image); if (mounted) source.set(uri); }
    catch (e) { if (mounted) m.alert.set(e instanceof Error ? e.message : "图片读取失败"); }
    finally { if (mounted) loading.set(false); }
  };
  return <If when={source()} else={<Action label={loading() ? "正在读取图片…" : "查看图片"} disabled={loading()} press={() => { void load(); }} />}>
    {uri => <Image src={uri()} accessibilityLabel={p.image.name} class="h-[160px] w-[200px] object-contain"/>}</If>;
}
function MobileMessageBubble(props: {
  msg: m.Line;
  accent: string;
  replySummary?: string;
  onLongPress: (line: m.Line) => void;
}) {
  const isMine = computed(() => props.msg.mine);
  const hasReply = computed(() => !!props.replySummary);
  const hasWorkTitle = computed(() => !props.msg.mine && !!props.msg.workTitle);
  const hasText = computed(() => !!props.msg.text);
  const images = () => props.msg.images ?? [];
  return <View class={`w-full gap-1 ${isMine() ? "items-end" : "items-start"}`} testID={`mobile-message-row-${props.msg.id}`}>
    <If when={hasReply()}><View class="max-w-[78%] rounded-[14px] border border-edge bg-secondary px-3 py-1.5" testID={`mobile-message-reply-${props.msg.id}`}>
      <Text class="line-clamp-1 text-meta text-muted-foreground">{props.replySummary ?? ""}</Text>
    </View></If>
    <View
      testID={`mobile-message-${props.msg.id}`}
      onLongPress={() => props.onLongPress(props.msg)}
      class={`max-w-[85%] gap-2 rounded-bubble px-4 py-2.5 ${isMine() ? "self-end rounded-br-[6px]" : `self-start rounded-bl-[6px] bg-muted ${hasBlockMarkdown(props.msg.text) ? "w-[85%]" : ""}`}`}
      style={isMine() ? { backgroundColor: botFill(props.accent) } : {}}>
      <If when={hasWorkTitle()}><Text class="mb-0.5 text-caption font-semibold text-muted-foreground">{`事项 · ${props.msg.workTitle ?? ""}`}</Text></If>
      <Each of={images()} key={i => i.id}>{i => <Attachment image={i()} messageId={props.msg.id}/>}</Each>
      <If when={hasText()}><If when={isMine()} else={<TextView markdown={props.msg.text} links="report" onLinkPress={e => {
        const path = linkPath(e.url), messageId = props.msg.id, bot = m.selected(); if (!path || !bot) return;
        void previewLinkKey(e.url).then(linkKey => { if (m.selected()?.id === bot.id && m.selected()?.hostId === bot.hostId && m.page() === "chat")
          m.showFile(path.split(/[/\\]/).pop() || "文件", { kind: "messageLink", messageId, linkKey }); }).catch(() => m.alert.set("无法识别文件链接"));
      }} classes={{ root: "text-message font-medium text-foreground",
        paragraph: "text-message font-medium text-foreground", strong: "font-semibold", heading: "text-nav font-semibold text-foreground" }} />}>
        <Text class="text-message font-medium text-white">{props.msg.text}</Text></If></If>
    </View>
  </View>;
}
const voiceBars = Array.from({ length: 24 }, (_, i) => i);
function Chat() {
  let scroll: ScrollRef | undefined, follow = true, lastHeight = 0, offset = 0, geometry = "", viewport = 0;
  // The header floats over the messages: the content starts below it and ends a little above the composer.
  const header = 72, footer = 12;
  const topPad = () => safeTop() + header;
  // Scroll to the content's own end. A markdown reply can report a much taller first measure, and scrollToEnd
  // would keep that stale end, leaving the view far below the messages.
  const end = () => Math.max(0, topPad() + lastHeight + footer - viewport);
  const toEnd = () => { if (viewport && lastHeight) scroll?.scrollTo({ y: end(), animated: false }); else scroll?.scrollToEnd({ animated: false }); };
  let anchor: { first?: string; height: number; offset: number } | undefined;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  const opened = m.selected()!;
  const bot = () => m.selected() ?? opened;
  const writable = () => m.connected() && m.canUseBot(bot());
  const edit = () => m.composer();
  const images = () => edit()?.images() ?? [];
  const hasImages = computed(() => images().length > 0);
  const reply = () => edit()?.reply() ?? null;
  const hasReply = computed(() => !!reply());
  const retry = () => !!m.pendingSend(bot());
  const locked = () => !edit()?.ready() || m.sending() || retry();
  const menuTarget = signal<m.Line | null>(null);
  const menuOpen = computed(() => !!menuTarget());
  const toast = signal("");
  const toastOpen = computed(() => !!toast());
  const closeMenu = () => menuTarget.set(null);
  const showToast = (message: string) => {
    clearTimeout(toastTimer);
    toast.set(message);
    toastTimer = setTimeout(() => toast.set(""), 2000);
  };
  cleanup(() => clearTimeout(toastTimer));
  effect(() => { if (m.page() !== "chat") closeMenu(); });
  BackHandler.on("press", () => {
    if (!menuTarget()) return false;
    closeMenu();
    return true;
  });
  const quoteSelected = () => {
    const target = menuTarget();
    closeMenu();
    if (!target || locked()) return;
    edit()?.setReply(createReplyDraft(target));
  };
  const copySelected = () => {
    const target = menuTarget();
    closeMenu();
    if (!target) return;
    const body = copyableText(target);
    if (!body) { showToast("该消息没有可复制的文字"); return; }
    void Clipboard.writeText(body).then(() => showToast("已复制")).catch(() => m.alert.set("复制失败"));
  };
  const add = (getFiles: () => Promise<readonly File[]>) => {
    const target = edit();
    if (target && !locked()) void target.add(getFiles, () => m.composer() === target);
  };
  const canSendNow = () => writable() && !m.sending() && !retry() && !!edit()?.ready() && !edit()?.importing();
  const speech = voice.createVoiceInput({
    draft: () => m.page() === "chat" && !locked() ? edit() : null,
    onScreen: () => m.page() === "chat" || m.page() === "detail" ? m.composer() : null,
    canSend: canSendNow,
    send: () => { follow = true; void m.submit("send"); },
    error: message => m.alert.set(message),
    info: showToast,
    started: () => m.alert.set(""),
  });
  const voiceMode = computed(() => voice.composerMode() === "voice");
  const voiceBusy = computed(() => speech.phase() !== "idle");
  const recognizing = computed(() => speech.phase() === "recognizing");
  // A draft that already holds text (typed earlier, or a transcript that landed after leaving) opens in text mode, never hidden.
  let shownDraft: unknown;
  effect(() => {
    const d = edit();
    if (d?.ready() && d !== shownDraft) { shownDraft = d; if (untracked(() => d.text().trim())) untracked(() => voice.composerMode.set("text")); }
  });
  // The detail page covers the composer: a recording must not keep running under it.
  effect(() => { if (m.page() !== "chat") untracked(() => speech.leave()); });
  const toggleVoice = () => {
    if (voiceMode()) { voice.composerMode.set("text"); return; }
    if (!voiceReady(voice.voiceConfig())) { m.alert.set("请先在「我的设置」配置语音识别"); return; }
    m.alert.set(""); Keyboard.dismiss(); voice.composerMode.set("voice");
  };
  const clock = () => { const s = Math.floor(speech.elapsed() / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  const timeline = computed(() => buildMobileTimeline(m.messages(), m.attentions()));
  const older = async () => {
    if (m.loadingOlder()) return;
    follow = false;
    anchor = { first: timeline()[0]?.id, height: lastHeight, offset };
    await m.history(true);
    if (anchor && anchor.first === timeline()[0]?.id) anchor = undefined;
  };
  const contentLayout = (e: { bounds: { size: { height: number } } }) => {
    lastHeight = e.bounds.size.height;
    if (anchor) {
      if (anchor.first === timeline()[0]?.id) { anchor.height = lastHeight; return; }
      const y = Math.max(0, anchor.offset + lastHeight - anchor.height);
      anchor = undefined;
      scroll?.scrollTo({ y, animated: false });
    } else if (follow) toEnd();
  };
  return <View class="flex-1 bg-background" importantForAccessibility={m.page() === "detail" ? "no-hide-descendants" : "auto"}
    accessibilityElementsHidden={m.page() === "detail"}>
    <View class="min-h-0 flex-1">
      <Scroll class="absolute inset-0" contentStyle={{ paddingTop: topPad(), paddingBottom: footer, paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight() }}
        ref={n => scroll = n} keyboardDismissMode="on-drag"
        onLayout={e => { viewport = e.bounds.size.height; if (follow) toEnd(); }}
        testID="mobile-messages"
        onScroll={e => {
          offset = e.offset.y; viewport = e.size.height;
          if (lastHeight && offset > end() + 1) { toEnd(); return; }
          const next = `${e.size.width}:${e.size.height}:${e.contentSize.height}`;
          const nearEnd = (lastHeight ? end() : e.contentSize.height - e.size.height) - offset < 64;
          if (next !== geometry) {
            geometry = next;
            if (follow && !nearEnd) toEnd();
          } else if (!anchor) follow = nearEnd;
        }}>
        <View class="w-full gap-3" onLayout={contentLayout}>
        <If when={m.cursor() !== ""}><Pressable class="min-h-11 items-center justify-center" onPress={() => { void older(); }} accessibilityLabel="加载更早消息"><Text class={small}>{m.loadingOlder() ? "正在加载…" : "加载更早消息"}</Text></Pressable></If>
        <If when={!timeline().length && !m.cursor() && !m.progress().typing}><Text class="mt-10 text-center text-body text-faint-foreground">{writable() ? "还没有消息，发一条开始吧" : "正在读取会话…"}</Text></If>
        <Each of={timeline()} key={item => item.id}>{item => <>
          <If when={item().attention}>{att => <MobileAttentionCard attention={att()} accent={bot().color} writable={writable()} submitting={!!m.replyingAttention()[att().id]} onReply={(value, answers) => { void m.replyAttention(att().id, value, answers); }} />}</If>
          <If when={item().line}>{msg => <MobileMessageBubble msg={msg()} accent={bot().color} replySummary={resolveReplySummary(msg(), m.messages())} onLongPress={line => menuTarget.set(line)} />}</If>
        </>}</Each>
        <If when={m.progress().typing}><ReplyProgress progress={m.progress()} color={bot().color}/></If>
        </View>
      </Scroll>
      <If when={safeTop() > 0}><View class="absolute left-0 right-0 top-0" style={{ height: safeTop(), pointerEvents: "none", backgroundColor: token("background") }}/></If>
      <View class="absolute left-0 right-0 h-[72px]" style={{ top: safeTop(), pointerEvents: "none", backgroundImage: fade() }}/>
      <View class="absolute h-[72px] flex-row items-center gap-2 px-3" style={{ top: safeTop(), left: safeLeft(), right: safeRight(), pointerEvents: "box-none" }} testID="mobile-chat-header">
        <Back floating/>
        <View class="min-w-0 flex-1 items-center" style={{ pointerEvents: "box-none" }}>
          <Pressable class="h-11 max-w-full flex-row items-center gap-2 rounded-full border border-edge bg-card pl-1.5 pr-4 shadow-float active:bg-chip"
            accessibilityLabel="Bot 配置" testID="mobile-chat-config" onPress={() => m.showDetails("configuration")}>
            <Avatar bot={bot()} size={32}/><Text class="min-w-0 shrink line-clamp-1 text-title font-semibold text-foreground">{bot().name}</Text></Pressable></View>
        <ActivityMenu bot={bot()}/>
      </View>
    </View>
    <If when={!!m.threadError() || !writable()}><Text class="px-5 pt-1 text-meta text-muted-foreground">{!m.owner(bot().hostId)?.online ? "归属电脑离线" : !m.canUseBot(bot()) ? "等待归属电脑同步会话" : m.threadError()}</Text></If>
    <Notice/><View class="shrink-0 gap-2 pt-2" style={{ paddingLeft: 12 + safeLeft(), paddingRight: 12 + safeRight(), paddingBottom: bottomInset() + 12 }}>
      <If when={hasReply()}><View class="flex-row items-center gap-2 rounded-field border border-edge bg-card px-3 py-2" testID="mobile-draft-reply">
        <Text class="min-w-0 flex-1 line-clamp-1 text-meta text-muted-foreground">{`回复：${reply()?.text ?? ""}`}</Text>
        <Pressable class="h-8 w-8 shrink-0 items-center justify-center rounded-full" accessibilityLabel="取消引用" testID="mobile-draft-reply-clear" disabled={locked()} onPress={() => edit()?.setReply(null)}>
          <Icon name="close" size={16} />
        </Pressable>
      </View></If>
      <If when={hasImages()}><View class="flex-row flex-wrap gap-2 px-1" testID="mobile-draft-images">
        <Each of={images()} key={i => i.key}>{i => <View class="relative h-[72px] w-[72px] items-center justify-center rounded-control border border-edge bg-card">
          <Image src={preview(i())} accessibilityLabel={`待发送 ${i().name}`} class="h-16 w-16 rounded-[10px] object-contain"/>
          <Pressable class="absolute right-0 top-0 h-11 w-11 items-end" accessibilityLabel={`移除 ${i().name}`}
            disabled={locked() || edit()?.importing()} onPress={() => edit()?.remove(i().key)}>
            <View class="h-6 w-6 items-center justify-center rounded-full border border-edge bg-card"><Icon name="close" size={14}/></View>
          </Pressable></View>}</Each></View></If>
      <If when={voiceBusy()} else={<View class="flex-row items-end gap-2" testID="mobile-composer-row"><Circle icon="plus" label="添加图片" disabled={locked() || edit()?.importing() || images().length >= CHAT_IMAGE_LIMIT}
        press={() => add(async () => (await Picker.pickImages({ multiple: true, limit: CHAT_IMAGE_LIMIT - images().length, maxDimension: 2000 })).map(i => i.file))}/>
      <View class="relative min-w-0 flex-1 flex-row items-end">
      <If when={voiceMode()} else={<Input value={edit()?.text() ?? ""} onChange={e => { if (!locked()) edit()?.setText(e.value); }}
        onFocus={() => { follow = true; toEnd(); }}
        pasteBehavior={legacyPaste ? "report" : "insert"} onPaste={e => {
          if (locked()) return;
          // Earlier EditTexts coerce an image URI to text, replacing the selection even when that text is empty.
          if (legacyPaste && e.text) void host.call("composer.pasteText", e.text).catch(() => m.alert.set("无法粘贴文字"));
          if (e.files.length) add(async () => e.files);
          else if (e.uris.length) m.alert.set("请用「添加图片」选择这张图片");
        }}
        accessibilityLabel="消息" placeholder="发消息…" maxLength={12000} multiline readonly={locked()}
        class="min-h-11 max-h-[120px] min-w-0 flex-1 rounded-[22px] border border-input bg-card py-2.5 pl-4 pr-12 text-message text-foreground" />}>
        <Pressable testID="mobile-voice-talk" accessibilityLabel="点击说话" disabled={locked()} onPress={() => { Keyboard.dismiss(); void speech.start(); }}
          class="h-11 min-w-0 flex-1 flex-row items-center justify-center rounded-[22px] border border-input bg-card pl-12 pr-12 active:bg-chip">
          <Text class={`text-label font-semibold ${locked() ? "text-muted-foreground" : "text-foreground"}`}>点击说话</Text></Pressable>
      </If>
      <Pressable class="absolute bottom-0 right-0 h-11 w-11 items-center justify-center rounded-full" testID="mobile-voice-toggle"
        accessibilityLabel={voiceMode() ? "切换到文字输入" : "切换到语音输入"} disabled={locked()} onPress={toggleVoice}>
        <Icon name={voiceMode() ? "keyboard" : "mic"} size={20} color={token(locked() ? "faint-foreground" : "icon-foreground")}/></Pressable>
      </View>
      <SendButton
        sending={m.sending()}
        retry={retry()}
        disabled={m.sending() || !edit()?.ready() || edit()?.importing() || (!edit()?.text().trim() && !hasImages()) || !writable()}
        accent={bot().color}
        press={() => { follow = true; void m.submit("send"); }}
      />
    </View>}>
      <View class="flex-row items-center gap-2" testID="mobile-voice-bar">
        <Circle icon="close" label={recognizing() ? "取消识别" : "取消录音"} testID="mobile-voice-cancel" press={() => speech.cancel("已取消")}/>
        <View class="h-11 min-w-0 flex-1 flex-row items-center justify-center gap-3 rounded-[22px] border border-input bg-card px-4" role="text"
          accessibilityLabel={recognizing() ? "正在识别" : `正在录音 ${clock()}`} testID="mobile-voice-status">
          <If when={recognizing()} else={<>
            <View class="h-7 min-w-0 flex-1 flex-row items-center justify-center gap-[3px]" testID="mobile-voice-wave">
              <Each of={voiceBars} key={i => String(i)}>{i => <View class="w-[3px] rounded-full"
                style={{ height: 4 + Math.round((speech.levels()[i()] ?? 0) * 22), backgroundColor: botFill(bot().color) }}/>}</Each></View>
            <Text class="shrink-0 text-meta font-medium text-muted-foreground" testID="mobile-voice-clock">{`${clock()} / ${VOICE_MAX_MS / 60000}:00`}</Text></>}>
            <View class="h-6 justify-center"><PulsingDots color={botFill(bot().color)} testID="mobile-voice-recognizing"/></View>
            <Text class="text-label text-muted-foreground">正在识别</Text>
          </If>
        </View>
        <Pressable class="h-11 w-11 shrink-0 items-center justify-center rounded-full" testID="mobile-voice-done" accessibilityLabel="完成录音并识别"
          disabled={speech.phase() !== "recording"} onPress={() => { void speech.finish(); }}
          style={{ backgroundColor: speech.phase() === "recording" ? botFill(bot().color) : token("secondary") }}>
          <Icon name="check" size={22} strokeWidth={2.2} color={token(speech.phase() === "recording" ? "primary-foreground" : "muted-foreground")}/></Pressable>
      </View>
    </If></View>
    <If when={menuOpen()}><Overlay class="inset-0 items-center justify-center px-8" onPressOutside={closeMenu} onCancel={closeMenu}>
      <View class="absolute inset-0" style={{ backgroundColor: token("overlay") }} accessibilityLabel="关闭菜单" onPress={closeMenu} />
      <View testID="mobile-message-menu" class="w-full max-w-[260px] overflow-hidden rounded-bubble border border-edge bg-card">
        <Pressable testID="mobile-message-action-quote" accessibilityLabel="引用" class="min-h-[52px] items-center justify-center px-5 active:bg-secondary" onPress={quoteSelected}>
          <Text class="text-title font-medium text-foreground">引用</Text>
        </Pressable>
        <View class="h-[1px] bg-divider" />
        <Pressable testID="mobile-message-action-copy" accessibilityLabel="复制" class="min-h-[52px] items-center justify-center px-5 active:bg-secondary" onPress={copySelected}>
          <Text class="text-title font-medium text-foreground">复制</Text>
        </Pressable>
      </View>
    </Overlay></If>
    <If when={toastOpen()}><View class="absolute left-4 right-4 items-center" style={{ top: safeTop() + 72, pointerEvents: "none" }}>
      <View testID="mobile-copy-toast" class="rounded-full border border-edge bg-card px-4 py-2 shadow-float" style={{ pointerEvents: "none" }}>
        <Text class="text-body font-medium text-foreground">{toast()}</Text>
      </View>
    </View></If>
  </View>;
}
/** The three dots: current Bot's works and routines, read when opened and kept live while open. */
function ActivityMenu(p: { bot: m.BotItem }) {
  const open = signal(false);
  const scope = () => JSON.stringify([p.bot.hostId, p.bot.id, p.bot.epoch]);
  let last = scope();
  effect(() => { const next = scope(); if (next !== last) { last = next; untracked(() => open.set(false)); } });
  effect(() => { if (m.page() !== "chat") untracked(() => open.set(false)); });
  return <Popover open={open()} onOpenChange={e => open.set(e.open)} placement="bottom" align="end" offset={6} margin={12}
    popupClass="w-[300px] gap-1 rounded-sheet border border-edge bg-popover p-2 shadow-popover"
    trigger={<View class={`${round} shadow-float`} accessibilityLabel="事项与例行" role="button" testID="mobile-chat-activity">
      <Icon name="more" size={22}/></View>}>
    <ActivityList bot={p.bot} done={() => open.set(false)}/>
  </Popover>;
}
function ActivityList(p: { bot: m.BotItem; done: () => void }) {
  const state = signal<ActivityMenuState>(emptyActivityMenuState), loading = signal(true), error = signal("");
  const online = () => m.connected() && m.canUseBot(p.bot);
  let generation = 0, leave: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  function start() {
    const n = ++generation;
    clearTimeout(timer); leave?.(); leave = undefined;
    state.set(emptyActivityMenuState); error.set(""); loading.set(true);
    if (!online()) { loading.set(false); error.set("归属电脑离线"); return; }
    const read = m.panelReader(), watch = crypto.randomUUID();
    let version = "", wait = 700;
    leave = () => { void read({ watch, topic: "activity", close: true }).catch(() => {}); };
    void (async () => {
      for (;;) {
        try {
          const r = await read({ watch, topic: "activity", ...(version ? { after: version } : {}) });
          if (n !== generation) return;
          if (!r.version) throw new Error("事项订阅已失效");
          version = r.version; wait = 700;
          state.set(applyActivityPanelResult(state(), r));
          loading.set(false); error.set("");
        } catch (e) {
          if (n !== generation) return;
          loading.set(false); error.set(e instanceof Error ? e.message : String(e));
          await new Promise(resolve => { timer = setTimeout(resolve, wait); });
          wait = Math.min(6000, wait * 2);
          if (n !== generation || !online()) return;
        }
      }
    })();
  }
  let view = "";
  effect(() => { const next = JSON.stringify([p.bot.hostId, p.bot.id, p.bot.epoch, online()]); if (next !== view) { view = next; untracked(start); } });
  cleanup(() => { ++generation; clearTimeout(timer); leave?.(); });
  const works = () => activeWorkRows(state());
  const routines = () => state().routines;
  const moreRoutines = () => state().moreRoutines;
  return <View class="gap-1" testID="mobile-activity-list">
    <If when={loading()}><Text class="px-2 py-3 text-body text-muted-foreground">正在读取…</Text></If>
    <If when={!loading() && !!error()}><Text class="px-2 py-3 text-body text-destructive">{error()}</Text></If>
    <If when={!loading() && !error()}>
      <Scroll class="max-h-[380px]" contentClass="gap-1">
        <View class="gap-0.5" testID="mobile-activity-works">
          <View class="flex-row items-center justify-between px-2 pb-1 pt-1">
            <Text class="text-meta font-semibold text-muted-foreground">事项</Text>
            <If when={works().length > 0}><Text class="text-caption text-muted-foreground">{`${works().length} 件`}</Text></If>
          </View>
          <If when={!works().length}><Text class="px-2 py-2.5 text-body text-muted-foreground">暂无进行中的事项</Text></If>
          <Each of={works()} key={r => r.id}>{r => <Pressable class="min-h-11 flex-row items-center gap-2.5 rounded-control px-2 py-2 active:bg-chip"
            accessibilityLabel={r().title} testID={`mobile-activity-${r().id}`} onPress={() => { p.done(); m.showDetails("activity"); }}>
            <View class={`h-2 w-2 shrink-0 rounded-full ${r().state === "进行中" ? "bg-online" : "bg-offline"}`}/>
            <Text class="min-w-0 flex-1 line-clamp-2 text-label text-foreground">{r().title}</Text>
            <Text class="shrink-0 text-caption text-muted-foreground">{r().state ?? ""}</Text></Pressable>}</Each>
        </View>
        <View class="mx-2 my-1 h-[1px] bg-divider" />
        <View class="gap-0.5" testID="mobile-activity-routines">
          <View class="flex-row items-center justify-between px-2 pb-1 pt-1">
            <Text class="text-meta font-semibold text-muted-foreground">例行</Text>
            <If when={routines().length > 0}><Text class="text-caption text-muted-foreground">{`${routines().length}${moreRoutines() ? "+" : ""} 项`}</Text></If>
          </View>
          <If when={!routines().length}><Text class="px-2 py-2.5 text-body text-muted-foreground">暂无例行</Text></If>
          <Each of={routines().map((title, index) => ({ title, key: `${index}:${title}`, index }))} key={r => r.key}>{r => <Pressable
            class="min-h-11 flex-row items-center gap-2.5 rounded-control px-2 py-2 active:bg-chip"
            accessibilityLabel={r().title} testID={`mobile-routine-${r().index}`} onPress={() => { p.done(); m.showDetails("activity"); }}>
            <Icon name="clock" size={16} color={token("muted-foreground")}/>
            <Text class="min-w-0 flex-1 line-clamp-2 text-label text-foreground">{r().title}</Text>
          </Pressable>}</Each>
          <If when={moreRoutines()}><Pressable class="min-h-11 flex-row items-center justify-center rounded-control active:bg-chip"
            accessibilityLabel="查看全部例行" testID="mobile-routines-all" onPress={() => { p.done(); m.showDetails("activity"); }}>
            <Text class="text-meta font-medium text-muted-foreground">查看全部例行</Text></Pressable></If>
        </View>
      </Scroll>
    </If>
    <Pressable class="min-h-11 flex-row items-center justify-center gap-1 rounded-control active:bg-chip" accessibilityLabel="查看全部动态" testID="mobile-activity-all"
      onPress={() => { p.done(); m.showDetails("activity"); }}><Text class="text-label font-semibold text-foreground">查看全部动态</Text></Pressable>
  </View>;
}
const tabs: { key: PanelTab; label: string }[] = [{ key: "activity", label: "动态" }, { key: "library", label: "资料库" }, { key: "configuration", label: "配置" }];
function Detail() {
  const opened = m.selected()!;
  const bot = () => m.selected() ?? opened;
  return <View class="absolute inset-0 bg-background">
    <HeaderBar testID="mobile-detail-header"><Back/><View class="min-w-0 flex-1 flex-row items-center justify-center gap-2">
      <Avatar bot={bot()} size={30}/><Text class="min-w-0 shrink line-clamp-1 text-nav font-semibold text-foreground">{bot().name}</Text></View><View class="w-11"/></HeaderBar>
    <View class="shrink-0 pb-3 pt-1" style={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight() }}><View class="flex-row rounded-full bg-muted p-1">
      <Each of={tabs} key={t => t.key}>{t => <Pressable accessibilityLabel={t().label} testID={`mobile-tab-${t().key}`} selected={t().key === m.tab()}
        class={`h-10 flex-1 items-center justify-center rounded-full ${t().key === m.tab() ? "bg-card shadow-float" : ""}`} onPress={() => m.tab.set(t().key)}>
        <Text class={`text-label ${t().key === m.tab() ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{t().label}</Text></Pressable>}</Each></View></View>
    <Scroll class="flex-1" contentClass="gap-3" contentStyle={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight(), paddingBottom: safeBottom() + 24 }}>
      <Notice/><If when={lifecycle() === "active"}><PeerPanel scope={JSON.stringify([m.session()?.credentials.hostId, bot().hostId, bot().id, bot().epoch])}
        tab={m.tab()} online={m.connected() && m.canUseBot(bot())} reader={m.panelReader} registerBack={m.registerPanelBack}
        openFile={(id, name) => m.showFile(name, { kind: "artifact", artifactId: id })}/></If>
    </Scroll></View>;
}
function App() {
  const home = computed(() => m.page() === "home");
  const conversation = computed(() => m.page() === "chat" || m.page() === "detail");
  const details = computed(() => m.page() === "detail");
  BackHandler.on("press", m.back);
  void m.init();
  void voice.loadVoiceConfig();
  effect(() => { const foreground = lifecycle() === "active"; untracked(() => m.setActive(foreground)); });
  cleanup(() => m.setActive(false));
  return <View class="flex-1 bg-background" style={{ backgroundColor: token("background") }}>
    <View class="flex-1" style={{ pointerEvents: m.previewEntry() ? "none" : "auto" }}
      importantForAccessibility={m.previewEntry() ? "no-hide-descendants" : "auto"} accessibilityElementsHidden={!!m.previewEntry()}>
    <If when={m.page() === "login"}><Login /></If><If when={home()}><Home /></If><If when={m.page() === "account"}><AccountPage /></If><If when={m.page() === "voice"}><VoicePage /></If>
    <If when={m.page() === "create"}><Create /></If><If when={conversation()}><Chat /></If><If when={details()}><Detail /></If></View>
    <If when={m.previewEntry()}>{entry => <View class="absolute inset-0 bg-background" testID="mobile-file-view">
      <HeaderBar><Back/><Text class="min-w-0 flex-1 px-3 text-center line-clamp-1 text-nav font-semibold text-foreground">{entry().name}</Text><View class="w-11"/></HeaderBar>
      <Scroll class="flex-1" contentStyle={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight(), paddingBottom: 24 + safeBottom() }}>
        <FileViewer identity={JSON.stringify(entry().ref)} start={update => m.viewFile(entry().ref, update)} markdownImageSource={m.markdownImageSourceForParent(entry().ref)} /></Scroll></View>}</If>
  </View>;
}
mount(App);
