import { Animated, AnimatedValue, cleanup, Clipboard, computed, effect, fontScale, host, Image, Keyboard, keyboardFrame, lifecycle, mount, Overlay, PanResponder, Picker, reduceMotion, safeArea, Scroll, signal, Text, token, untracked, View, windowSize, type JSX, type ScrollRef, type ViewRef } from "nsh";
import { Input, Popover, Tab, Tabs, TextView, type Placement, type TextViewImage } from "nsh/base";
import { BackHandler } from "nsh/mobile";
import { FileViewer } from "../desktop/ui/components/FileViewer";
import { MarkdownImage } from "../desktop/ui/components/MarkdownImage";
import { linkPath, previewLinkKey } from "../../packages/agent/src/preview";
import { BotAvatar } from "../desktop/ui/components/BotAvatar";
import { Icon } from "../desktop/ui/components/Icon";
import { computeFlip, CONTINUOUS_EASE, DirectionalPane, measureRect, MOTION_MS, popoverAnchorStyle, popoverEdgeStyle, StaggerRow, type ScreenRect } from "../desktop/ui/components/motion";
import { Pressable } from "../desktop/ui/components/Pressable";
import { PulsingDots } from "../desktop/ui/components/PulsingDots";
import { avatarShapes, botFill } from "../desktop/ui/theme/avatar";
import { CHAT_FILE_LIMIT, CHAT_IMAGE_LIMIT, type ChatImage, type PanelTab } from "../../packages/agent/src/protocol";
import { preview } from "./ui/attachments";
import { MobileAttentionCard } from "./ui/AttentionCard";
import { buildMobileTimeline } from "./ui/attentions";
import { PeerPanel } from "../desktop/ui/components/PeerPanel";
import * as m from "./ui/client";
import { fitChatImageBox, INLINE_IMAGE_MAX_HEIGHT, inlineImageMaxWidth, type ChatImageState, type ImageDimensions } from "./ui/chat-images";
import { prepareMobileMarkdown } from "./ui/markdown-document";
import { markdownBubbleImageMaxWidth, resolveMessageImagePreview } from "./ui/markdown-preview";
import { computeMessageMenuLayout, copyableText, createReplyDraft, resolveReplySummary, type MessageMenuAnchor } from "./ui/messages";
import { ReplyProgress } from "./ui/ReplyProgress";
import { WorkOverview } from "./ui/WorkOverview";
import { watchWorkResults } from "./ui/work-results";
import { hasBlockMarkdown, plainSummary } from "./ui/text";
import { activeWorkRows, activityCountBadge, applyActivityPanelResult, emptyActivityMenuState, parseMobileRoutineRow, type ActivityMenuState } from "./ui/activity-menu";
import * as voice from "./ui/voice";
import { languageLabels, providerInfo, providerLabel, validateEndpoint, voiceProviders, voiceReady, VOICE_MAX_MS,
  type ProviderSettings, type VoiceConfig, type VoiceProvider } from "./ui/voice-config";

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
type CircleIcon = "plus" | "more" | "arrowLeft" | "close" | "waveform" | "keyboard";
function Circle(p: { icon: CircleIcon; label: string; press: () => void; disabled?: boolean; testID?: string; floating?: boolean }) {
  return <Pressable class={`${round} ${p.floating ? "shadow-float" : ""}`} onPress={p.press} disabled={p.disabled} accessibilityLabel={p.label} testID={p.testID}>
    <Icon name={p.icon} size={22} /></Pressable>;
}
function Back(p: { floating?: boolean }) { return <Circle icon="arrowLeft" label="返回" press={m.back} floating={p.floating} />; }
const chatStageProgress = new AnimatedValue(0);
const detailStageProgress = new AnimatedValue(0);

function AttachmentPicker(p: { files?: () => void; images?: () => void; testID: string; disabled: boolean }) {
  const open = signal(false);
  const placement = signal<Placement>("top");
  const choose = (pick: () => void) => { open.set(false); pick(); };
  return <Popover open={open() && !p.disabled} onOpenChange={event => open.set(event.open && !p.disabled)}
    onPosition={event => placement.set(event.placement)}
    placement="top" align="end" offset={6} margin={12}
    trigger={<View class={`${round} ${p.disabled ? "opacity-50" : ""}`} role="button" accessibilityLabel="添加附件"
      accessibilityState={{ disabled: p.disabled }} testID={p.testID}><Icon name="plus" size={22}/></View>}
    popupClass="w-[160px] gap-1 rounded-card border border-edge bg-popover p-2 shadow-popover"
    popupStyle={popoverAnchorStyle(placement(), "end", MOTION_MS.mobile.popover)}
    popupStartingStyle={popoverEdgeStyle(placement())}
    popupEndingStyle={popoverEdgeStyle(placement())}>
    <If when={!!p.files}><StaggerRow index={0} baseDelay={85} stepMs={MOTION_MS.mobile.stagger}><Pressable class="min-h-11 flex-row items-center gap-2 rounded-control px-3 active:bg-chip"
      accessibilityLabel="添加文件" testID="mobile-attachment-file" onPress={() => choose(p.files!)}>
      <Icon name="file" size={18}/><Text class="text-label text-foreground">添加文件</Text>
    </Pressable></StaggerRow></If>
    <If when={!!p.images}><StaggerRow index={1} baseDelay={85} stepMs={MOTION_MS.mobile.stagger}><Pressable class="min-h-11 flex-row items-center gap-2 rounded-control px-3 active:bg-chip"
      accessibilityLabel="添加图片" testID="mobile-attachment-image" onPress={() => choose(p.images!)}>
      <Icon name="image" size={18}/><Text class="text-label text-foreground">添加图片</Text>
    </Pressable></StaggerRow></If>
  </Popover>;
}
function ChatFileLabel(p: { name: string; remove?: () => void; disabled?: boolean }) {
  return <View class="max-w-full min-w-0 flex-row items-center gap-2 self-start rounded-control border border-edge bg-card px-2.5 py-1" testID="mobile-chat-file">
    <Icon name="file" size={17}/>
    <Text class="min-w-0 shrink line-clamp-1 text-body text-foreground">{p.name}</Text>
    <If when={!!p.remove}><Pressable class="h-10 w-10 shrink-0 items-center justify-center rounded-full active:bg-chip"
      accessibilityLabel={`移除 ${p.name}`} testID="mobile-draft-remove-file" disabled={p.disabled} onPress={() => p.remove?.()}>
      <Icon name="close" size={16}/>
    </Pressable></If>
  </View>;
}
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
/** A pill of two or three choices, the selected one raised with a native sliding spring pill. */
function Segment<T extends string>(p: { options: readonly { id: T; label: string }[]; value: T; set: (v: T) => void; testID: string; disabled?: boolean }) {
  return <Tabs class="flex-row rounded-full bg-muted p-1" indicatorClass="inset-y-1 rounded-full bg-card shadow-float" testID={p.testID}>
    <Each of={[...p.options]} key={o => o.id}>{o => <Tab accessibilityLabel={o().label} selected={o().id === p.value} disabled={p.disabled}
      testID={`${p.testID}-${o().id}`} onPress={() => p.set(o().id)}
      class="h-9 min-w-0 flex-1 items-center justify-center rounded-full px-2">
      <Text class={`line-clamp-1 text-label ${o().id === p.value ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{o().label}</Text></Tab>}</Each>
  </Tabs>;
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
function summary(b: m.BotItem) {
  if (m.homeOwnerOffline(b)) return "电脑离线";
  return plainSummary(b.summary) || (b.share ? `${b.share.ownerName} 分享` : "暂无消息");
}
const key = (b: m.BotItem) => b.hostId + "/" + b.id;
function Home(p: { obscured?: boolean }) {
  const pinned = computed(() => m.homeBots().filter(b => b.pinned).sort((a, b) => a.pinnedAt - b.pinnedAt));
  const others = computed(() => m.homeBots().filter(b => !b.pinned).sort((a, b) => b.time - a.time));
  const connecting = computed(m.homeConnecting);
  const openBotFrom = (bot: m.BotItem, node: ViewRef | undefined) => {
    void measureRect(node).then(rect => {
      m.chatSourceRect.set(rect);
      m.chat(bot);
    });
  };
  const homeScale = chatStageProgress.interpolate({ inputRange: [0, 1], outputRange: [1, 0.96], extrapolate: "clamp" });
  const homeDim = chatStageProgress.interpolate({ inputRange: [0, 1], outputRange: [0, 0.18], extrapolate: "clamp" });
  return <View class="flex-1 bg-background"
    importantForAccessibility={p.obscured ? "no-hide-descendants" : "auto"}
    accessibilityElementsHidden={!!p.obscured}
    style={{ pointerEvents: p.obscured ? "none" : "auto", ...(reduceMotion() ? {} : { transform: [{ scale: homeScale }] }) }}>
    <HeaderBar testID="mobile-home-header">
      <WorkOverview
        accountButton={<Pressable class={round} testID="mobile-account" accessibilityLabel="我的设置" onPress={() => m.page.set("account")}>
          <Text class="text-[18px] font-bold text-foreground">{m.accountInitial()}</Text>
        </Pressable>}
        createButton={<Circle icon="plus" label="新建 Bot" testID="mobile-create-bot" press={m.create} />}>
        <View class="min-w-0 flex-1">
          <If when={connecting()}><Text testID="mobile-home-connecting" class="line-clamp-1 text-center text-label text-muted-foreground">正在连接</Text></If>
        </View>
      </WorkOverview>
    </HeaderBar><Notice />
    <If when={!!m.pending()}><View class="px-4 pb-2"><Action label="查看待确认操作" press={m.resume}/></View></If>
    <Scroll class="flex-1" contentStyle={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight(), paddingBottom: safeBottom() + 24 }}>
      <If when={pinned().length > 0}><View class="flex-row flex-wrap justify-center pb-[7.5px] pt-2" testID="mobile-pinned-bots">
        <Each of={pinned()} key={key}>{b => {
          const unread = computed(() => m.hasUnreadReply(b()));
          let itemRef: ViewRef | undefined;
          return <View ref={n => { itemRef = n; }} class="w-[33.333%]">
            <Pressable class="w-full items-center gap-1 rounded-card px-1.5 py-1 active:bg-chip"
              testID={`mobile-pinned-bot-${b().id}`} accessibilityLabel={`打开 ${b().name}${unread() ? "，有未读消息" : ""}`} disabled={b().restored} onPress={() => openBotFrom(b(), itemRef)}>
              <View class="relative">
                <Avatar bot={b()} size={88}/>
                <If when={unread()}><View class="absolute right-0 top-0 h-3.5 w-3.5 items-center justify-center rounded-full bg-background" style={{ pointerEvents: "none" }}>
                  <View class="h-2.5 w-2.5 rounded-full bg-primary"/>
                </View></If>
              </View>
              <Text class="w-full line-clamp-1 text-center text-meta font-medium text-foreground">{b().name}</Text>
            </Pressable>
          </View>;
        }}</Each></View></If>
      <Each of={others()} key={key}>{b => {
        let rowRef: ViewRef | undefined;
        return <View ref={n => { rowRef = n; }}>
          <Pressable class="min-h-[84px] flex-row items-center gap-3.5 rounded-card px-1.5 py-3 active:bg-chip"
            accessibilityLabel={`打开 ${b().name}`} disabled={b().restored} onPress={() => openBotFrom(b(), rowRef)}>
            <Avatar bot={b()} size={56} /><View class="min-w-0 flex-1 gap-1"><View class="flex-row items-center gap-2">
              <Text class="min-w-0 flex-1 line-clamp-1 text-subhead font-semibold text-foreground">{b().name}</Text>
              <If when={!!b().summary}><Text class="shrink-0 text-meta text-muted-foreground">{time(b().time)}</Text></If>
            </View><Text class={`line-clamp-1 text-message ${b().summary && !m.homeOwnerOffline(b()) ? "text-muted-foreground" : "text-faint-foreground"}`}>{summary(b())}</Text></View>
          </Pressable>
        </View>;
      }}</Each>
      <If when={!connecting() && m.homeBots().length === 0 && m.session() !== null}><Text class="mt-12 text-center text-label text-muted-foreground">{m.hosts().some(h => h.available) ? "暂无 Bot" : "等待电脑上线或更新 DeepBot"}</Text></If>
    </Scroll>
    <If when={p.obscured && !reduceMotion()}>
      <View class="absolute inset-0 bg-black" style={{ pointerEvents: "none", opacity: homeDim }} />
    </If>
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
function Attachment(p: {
  bot: m.BotItem;
  messageId: string;
  createdAt: number;
  image: ChatImage;
  maxWidth: number;
  maxHeight: number;
  imageOnly: boolean;
  singlePureImage: boolean;
  mine: boolean;
  online: boolean;
  onLongPress: (e: { pagePosition: { y: number } }) => void;
}) {
  const state = signal<ChatImageState>({ status: "loading" });
  const natural = signal<ImageDimensions | null>(null);
  const attempt = signal(0);
  let loadedKey = "";

  effect(() => {
    const bot = p.bot;
    const messageId = p.messageId;
    const image = p.image;
    const online = p.online;
    const retryAttempt = attempt();
    const key = `${bot.hostId}:${bot.id}:${messageId}:${image.id}`;
    if (loadedKey === key && untracked(state).status === "ready") return;
    const cached = m.getCachedChatImage(bot, image.id);
    if (cached) {
      loadedKey = key;
      untracked(() => {
        if (cached.dimensions) natural.set(cached.dimensions);
        state.set({ status: "ready", entry: cached });
      });
      return;
    }
    if (!online) {
      untracked(() => {
        natural.set(null);
        state.set({ status: "loading" });
      });
      return;
    }
    void retryAttempt;
    loadedKey = "";
    let active = true;
    let stopLoad: (() => void) | undefined;
    untracked(() => {
      natural.set(null);
      stopLoad = m.loadChatImageInline(bot, messageId, image, p.createdAt, next => {
        if (!active) return;
        if (next.status === "ready") {
          loadedKey = key;
          if (next.entry.dimensions) natural.set(next.entry.dimensions);
        } else if (next.status === "error") {
          loadedKey = "";
        }
        state.set(next);
      });
    });
    return () => {
      active = false;
      stopLoad?.();
    };
  });

  const box = computed(() =>
    fitChatImageBox(natural(), {
      maxWidth: p.maxWidth,
      maxHeight: p.maxHeight,
    }),
  );
  const radiusClass = () =>
    p.singlePureImage
      ? p.mine
        ? "rounded-bubble rounded-br-[6px]"
        : "rounded-bubble rounded-bl-[6px]"
      : "rounded-control";
  let thumbRef: ViewRef | undefined;
  const openPreview = () => {
    const uri = readyEntry()?.uri;
    void measureRect(thumbRef).then(rect => {
      m.showFile(p.image.name, { kind: "chatImage", messageId: p.messageId, imageId: p.image.id }, { sourceRect: rect, previewSrc: uri });
    });
  };
  const retry = () => {
    loadedKey = "";
    m.evictChatImage(p.bot, p.image.id);
    natural.set(null);
    state.set({ status: "loading" });
    attempt.set(untracked(attempt) + 1);
  };
  const readyEntry = () => {
    const s = state();
    return s.status === "ready" ? s.entry : null;
  };
  const errorMessage = () => {
    const s = state();
    return s.status === "error" ? s.message : "";
  };
  const shortId = () => p.image.id.slice(0, 8);

  return (
    <View class="max-w-full">
      <If when={readyEntry()}>
        {entry => (
          <View
            ref={n => { thumbRef = n; }}
            role="button"
            accessible
            accessibilityLabel={`放大图片 ${p.image.name}`}
            testID={`mobile-chat-image-${p.messageId}-${shortId()}`}
            onPress={openPreview}
            onLongPress={p.onLongPress}
            class={`overflow-hidden ${radiusClass()} ${p.imageOnly ? "border border-edge bg-card" : "bg-card"}`}
            style={{ width: box().width, height: box().height }}
          >
            <Image
              src={entry().uri}
              accessibilityLabel={p.image.name}
              fadeDuration={0}
              class="h-full w-full object-contain"
              onLoad={e => {
                if (e.size.width > 0 && e.size.height > 0) {
                  const dims = { width: e.size.width, height: e.size.height };
                  natural.set(dims);
                  m.updateChatImageDimensions(p.bot, p.image.id, dims);
                }
              }}
              onError={() => {
                loadedKey = "";
                m.evictChatImage(p.bot, p.image.id);
                natural.set(null);
                state.set({ status: "error", message: "无法解码此图片" });
              }}
            />
          </View>
        )}
      </If>
      <If when={errorMessage()}>
        {msg => (
          <View
            role="button"
            accessible
            accessibilityLabel={`重新加载图片 ${p.image.name}`}
            testID={`mobile-chat-image-error-${p.messageId}-${shortId()}`}
            onPress={retry}
            onLongPress={p.onLongPress}
            class={`items-center justify-center gap-1.5 px-3 py-3 ${radiusClass()} border border-edge bg-card`}
            style={{ width: Math.min(p.maxWidth, 200), minHeight: 112 }}
          >
            <Text class="text-center text-caption text-destructive">{msg()}</Text>
            <View class="rounded-full border border-edge bg-secondary px-3 py-1">
              <Text class="text-caption font-medium text-foreground">点击重试</Text>
            </View>
          </View>
        )}
      </If>
      <If when={state().status === "loading"}>
        <View
          accessible
          accessibilityLabel={p.online ? `正在加载图片 ${p.image.name}` : `等待连接后加载图片 ${p.image.name}`}
          testID={`mobile-chat-image-loading-${p.messageId}-${shortId()}`}
          onLongPress={p.onLongPress}
          class={`items-center justify-center gap-2 px-3 py-3 ${radiusClass()} border border-edge bg-secondary`}
          style={{ width: Math.min(p.maxWidth, 200), height: 150 }}
        >
          <If when={p.online}>
            <PulsingDots color={token("faint-foreground")} testID={`mobile-chat-image-dots-${p.messageId}-${shortId()}`} />
          </If>
          <Text class="text-center text-caption text-muted-foreground">
            {p.online ? "正在加载图片…" : "等待连接后加载图片"}
          </Text>
        </View>
      </If>
    </View>
  );
}
function MobileMessageBubble(props: {
  msg: m.Line;
  bot: m.BotItem;
  online: boolean;
  listWidth: number;
  accent: string;
  replySummary?: string;
  selected?: boolean;
  onLongPress: (line: m.Line, node: ViewRef | undefined, pressY: number) => void;
  resultRef: (node: ViewRef) => void;
  onGeometryChange: () => void;
}) {
  let bubbleRef: ViewRef | undefined;
  const isMine = computed(() => props.msg.mine);
  const isPerson = computed(() => isMine() || !!props.msg.authorName);
  const hasReply = computed(() => !!props.replySummary);
  const hasWorkTitle = computed(() => !props.msg.mine && !!props.msg.workTitle);
  const hasText = computed(() => !!props.msg.text);
  const images = () => props.msg.images ?? [];
  const files = () => props.msg.files ?? [];
  const hasImages = computed(() => images().length > 0);
  const hasFiles = computed(() => files().length > 0);
  const imageOnly = computed(() => hasImages() && !hasFiles() && !hasText() && !hasWorkTitle());
  const imageMaxWidth = computed(() => inlineImageMaxWidth(props.listWidth, imageOnly()));
  const ownerIdentity = computed(() => JSON.stringify([props.bot.hostId, props.bot.id, props.bot.epoch, props.msg.id]));
  const markdownImageSource = computed(() => {
    ownerIdentity();
    return m.markdownImageSourceForMessage(
      untracked(() => props.bot),
      untracked(() => props.msg.id),
    );
  });
  const markdownImageMaxWidth = computed(() => markdownBubbleImageMaxWidth(props.listWidth));
  const markdownText = computed(() => (isPerson() ? "" : props.msg.text));
  const preparedMarkdown = computed(() => (markdownText() ? prepareMobileMarkdown(markdownText()) : null));
  const readyMarkdownImages = new Set<string>();
  effect(() => {
    ownerIdentity();
    readyMarkdownImages.clear();
  });
  const bubbleClass = () => {
    if (imageOnly()) {
      return `max-w-[85%] gap-1.5 ${isMine() ? "self-end items-end" : "self-start items-start"}`;
    }
    const padding = hasImages() ? "p-2" : "px-4 py-2.5";
    return `max-w-[85%] gap-2 rounded-bubble ${padding} ${isMine() ? "self-end rounded-br-[6px]" : `self-start rounded-bl-[6px] bg-muted ${!isPerson() && hasBlockMarkdown(props.msg.text) ? "w-[85%]" : ""}`}`;
  };
  const bubbleStyle = () => ({
    ...(!imageOnly() && isMine() ? { backgroundColor: botFill(props.accent) } : {}),
    ...(props.selected ? { opacity: 0 } : {}),
  });
  return <View class={`w-full gap-1 ${isMine() ? "items-end" : "items-start"}`} testID={`mobile-message-row-${props.msg.id}`}>
    <If when={!!props.msg.authorName}><Text class="px-1 text-caption font-semibold text-muted-foreground">{props.msg.authorName}</Text></If>
    <If when={hasReply()}><View class="max-w-[78%] rounded-[14px] border border-edge bg-secondary px-3 py-1.5" testID={`mobile-message-reply-${props.msg.id}`}>
      <Text class="line-clamp-1 text-meta text-muted-foreground">{props.replySummary ?? ""}</Text>
    </View></If>
    <View
      ref={n => { bubbleRef = n; if (props.msg.kind === "result") props.resultRef(n); }}
      onLayout={props.onGeometryChange}
      testID={`mobile-message-${props.msg.id}`}
      onLongPress={e => props.onLongPress(props.msg, bubbleRef, e.pagePosition.y)}
      class={bubbleClass()}
      style={bubbleStyle()}>
      <If when={hasWorkTitle()}><Text class={`${hasImages() ? "mb-0.5 px-2 pt-0.5" : "mb-0.5"} text-caption font-semibold text-muted-foreground`}>{`事项 · ${props.msg.workTitle ?? ""}`}</Text></If>
      <If when={hasImages()}><View class="gap-1.5">
        <Each of={images()} key={i => i.id}>{i => <Attachment
          bot={props.bot}
          messageId={props.msg.id}
          createdAt={props.msg.time}
          image={i()}
          maxWidth={imageMaxWidth()}
          maxHeight={INLINE_IMAGE_MAX_HEIGHT}
          imageOnly={imageOnly()}
          singlePureImage={imageOnly() && images().length === 1}
          mine={isMine()}
          online={props.online}
          onLongPress={e => props.onLongPress(props.msg, bubbleRef, e.pagePosition.y)}
        />}</Each>
      </View></If>
      <If when={hasFiles()}><View class="min-w-0 gap-1.5">
        <Each of={files()} key="index">{file => <ChatFileLabel name={file().name}/>}</Each>
      </View></If>
      <If when={hasText()}><View class={hasImages() ? "px-2 pb-0.5" : undefined}><If when={isPerson()} else={<TextView
        markdown={preparedMarkdown()?.markdown}
        document={preparedMarkdown()?.document}
        testID={`mobile-message-markdown-${props.msg.id}`}
        links="report"
        renderImage={(image: TextViewImage) => (
          <MarkdownImage
            image={image}
            maxWidth={markdownImageMaxWidth()}
            maxHeight={INLINE_IMAGE_MAX_HEIGHT}
            source={markdownImageSource()}
            ready={props.online}
            onStateChange={(src, loaded) => {
              if (loaded) readyMarkdownImages.add(src);
              else readyMarkdownImages.delete(src);
            }}
          />
        )}
        onImagePress={({ image }) => {
          if (!readyMarkdownImages.has(image.src)) return;
          const messageId = props.msg.id, bot = m.selected();
          if (!bot) return;
          void resolveMessageImagePreview(messageId, image.src, image.alt).then(resolved => {
            if (resolved && m.selected()?.id === bot.id && m.selected()?.hostId === bot.hostId && m.page() === "chat") {
              m.showFile(resolved.name, resolved.source);
            }
          }).catch(() => m.alert.set("无法识别此图片引用"));
        }}
        onLinkPress={e => {
          const path = linkPath(e.url), messageId = props.msg.id, bot = m.selected(); if (!path || !bot) return;
          void previewLinkKey(e.url).then(linkKey => { if (m.selected()?.id === bot.id && m.selected()?.hostId === bot.hostId && m.page() === "chat")
            m.showFile(path.split(/[/\\]/).pop() || "文件", { kind: "messageLink", messageId, linkKey }); }).catch(() => m.alert.set("无法识别文件链接"));
        }}
        classes={{ root: "text-message font-medium text-foreground",
          paragraph: "text-message font-medium text-foreground", strong: "font-semibold", heading: "text-nav font-semibold text-foreground" }} />}>
        <Text class={`text-message font-medium ${isMine() ? "text-white" : "text-foreground"}`}>{props.msg.text}</Text></If></View></If>
    </View>
  </View>;
}
function FloatingMessagePreview(props: {
  msg: m.Line;
  accent: string;
  maxBubbleHeight: number;
  maxLines: number;
  truncated: boolean;
  previewText: string;
  onHeight: (height: number) => void;
}) {
  const isMine = computed(() => props.msg.mine);
  const isPerson = computed(() => isMine() || !!props.msg.authorName);
  const hasWorkTitle = computed(() => !props.msg.mine && !!props.msg.workTitle);
  const imageCount = computed(() => props.msg.images?.length ?? 0);
  const hasText = computed(() => !!props.msg.text);
  const isTruncated = computed(() => props.truncated);
  const displayPreview = () => props.previewText || props.msg.text;
  return <View
    testID="mobile-message-menu-preview"
    onLayout={e => props.onHeight(e.bounds.size.height)}
    class={`${isTruncated() ? "max-w-[82%]" : "max-w-[85%]"} gap-2 rounded-bubble px-4 py-2.5 shadow-popover ${isMine() ? "self-end rounded-br-[6px]" : `self-start rounded-bl-[6px] bg-muted ${!isTruncated() && hasBlockMarkdown(props.msg.text) ? "w-[85%]" : ""}`}`}
    android={{ elevation: 10 }}
    style={{
      maxHeight: props.maxBubbleHeight,
      overflow: "hidden",
      pointerEvents: "none",
      ...(isMine() ? { backgroundColor: botFill(props.accent) } : {}),
    }}
  >
    <If when={!!props.msg.authorName}><Text class="text-caption font-semibold text-muted-foreground">{props.msg.authorName}</Text></If>
    <If when={hasWorkTitle()}><Text class="mb-0.5 line-clamp-1 text-caption font-semibold text-muted-foreground">{`事项 · ${props.msg.workTitle ?? ""}`}</Text></If>
    <If when={imageCount() > 0}><View class="flex-row items-center gap-1.5">
      <Icon name="image" size={16} color={isMine() ? token("primary-foreground") : token("muted-foreground")} />
      <Text class={`text-meta font-medium ${isMine() ? "text-white" : "text-muted-foreground"}`}>{imageCount() > 1 ? `${imageCount()} 张图片` : "图片"}</Text>
    </View></If>
    <If when={hasText()}><If when={isTruncated()} else={
      <If when={isPerson()} else={<TextView markdown={props.msg.text} links="report" classes={{ root: "text-message font-medium text-foreground",
        paragraph: "text-message font-medium text-foreground", strong: "font-semibold", heading: "text-nav font-semibold text-foreground" }} />}>
        <Text class={`text-message font-medium ${isMine() ? "text-white" : "text-foreground"}`}>{props.msg.text}</Text>
      </If>
    }>
      <Text
        testID="mobile-message-menu-preview-text"
        style={{ numberOfLines: props.maxLines, textOverflow: "ellipsis" }}
        class={`text-message font-medium ${isMine() ? "text-white" : "text-foreground"}`}
      >
        {displayPreview()}
      </Text>
    </If></If>
  </View>;
}
const voiceBars = Array.from({ length: 24 }, (_, i) => i);
const composerLineHeight = 16 * 1.55; // text-message in mobile nsh.json
const composerVerticalPadding = 20;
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
  const draftText = () => edit()?.text() ?? "";
  const images = () => edit()?.images() ?? [];
  const files = () => edit()?.files() ?? [];
  const hasImages = computed(() => images().length > 0);
  const hasFiles = computed(() => files().length > 0);
  const hasAttachments = computed(() => hasImages() || hasFiles());
  const reply = () => edit()?.reply() ?? null;
  const hasReply = computed(() => !!reply());
  const retry = () => !!m.pendingSend(bot());
  const locked = () => !edit()?.ready() || m.sending() || retry();
  const hasText = computed(() => !!draftText().trim());
  const attachmentsOnly = computed(() => hasAttachments() && !hasText());
  const showSendInRow = computed(() => !attachmentsOnly() && (hasText() || m.sending() || retry()));
  const voiceMode = signal(false);
  const inputContentHeight = signal(0);
  const inputHeight = () => {
    const eightLines = composerVerticalPadding + 8 * composerLineHeight * fontScale();
    const available = windowSize().height - bottomInset() - topPad() - 24;
    return Math.max(44, Math.min(inputContentHeight() + composerVerticalPadding, eightLines, available));
  };
  const switchMode = () => {
    const nextVoiceMode = !voiceMode();
    if (nextVoiceMode) Keyboard.dismiss();
    voiceMode.set(nextVoiceMode);
  };
  const menuTarget = signal<m.Line | null>(null);
  const menuAnchor = signal<MessageMenuAnchor>({ top: 0, height: 0 });
  const menuPreviewHeight = signal(0);
  const menuCardHeight = signal(0);
  const menuForceTruncated = signal(false);
  const menuProgress = new AnimatedValue(0);
  let menuOpening = 0;
  let menuClosing = false;
  const menuOpen = computed(() => !!menuTarget());
  const activityOpen = signal(false);
  const toast = signal("");
  const toastOpen = computed(() => !!toast());
  const clearMenuState = () => {
    menuClosing = false;
    menuTarget.set(null);
    menuPreviewHeight.set(0);
    menuCardHeight.set(0);
    menuForceTruncated.set(false);
  };
  const closeMenu = (immediate = false) => {
    ++menuOpening;
    if (!menuTarget()) return;
    if (immediate || reduceMotion()) {
      menuProgress.set(0);
      clearMenuState();
      return;
    }
    if (menuClosing) return;
    menuClosing = true;
    const seq = menuOpening;
    void menuProgress.timing(0, { duration: 190, easing: CONTINUOUS_EASE }).then(({ finished }) => {
      if (finished && seq === menuOpening) clearMenuState();
    });
  };
  const openMenu = async (line: m.Line, node: ViewRef | undefined, pressY: number) => {
    const seq = ++menuOpening;
    menuClosing = false;
    const rect = await node?.measure().catch(() => null);
    if (seq !== menuOpening || m.page() !== "chat") return;
    menuAnchor.set(
      rect
        ? { top: rect.pagePosition.y, height: rect.bounds.size.height, left: rect.pagePosition.x, width: rect.bounds.size.width }
        : { top: Math.max(0, pressY - 40), height: 0 },
    );
    menuPreviewHeight.set(0);
    menuCardHeight.set(0);
    menuForceTruncated.set(false);
    menuProgress.set(0);
    menuTarget.set(line);
    const dur = reduceMotion() ? MOTION_MS.mobile.reduced : MOTION_MS.mobile.menu;
    void menuProgress.timing(1, { duration: dur, easing: CONTINUOUS_EASE });
  };
  const menuLayout = computed(() => {
    const target = menuTarget();
    if (!target) return null;
    return computeMessageMenuLayout({
      anchor: menuAnchor(),
      viewportHeight: windowSize().height,
      topInset: safeTop(),
      bottomInset: bottomInset(),
      hasWorkTitle: !target.mine && !!target.workTitle,
      imageCount: target.images?.length ?? 0,
      text: target.text || target.files?.map(file => file.name).join("\n") || "",
      markdown: !target.mine,
      measuredPreviewHeight: menuPreviewHeight(),
      measuredMenuHeight: menuCardHeight(),
      forceTruncated: menuForceTruncated(),
    });
  });
  const showToast = (message: string) => {
    clearTimeout(toastTimer);
    toast.set(message);
    toastTimer = setTimeout(() => toast.set(""), 2000);
  };
  cleanup(() => clearTimeout(toastTimer));
  effect(() => { if (m.page() !== "chat") closeMenu(true); });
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
  const pickImages = () => add(async () => (await Picker.pickImages({ multiple: true, limit: CHAT_IMAGE_LIMIT - images().length, maxDimension: 2000 })).map(i => i.file));
  const pickFiles = () => {
    const target = edit();
    if (target && !locked()) void target.addFiles(() => m.composer() === target);
  };
  const canSendNow = () => writable() && !locked() && !edit()?.importing();
  const sendDraft = () => { follow = true; void m.submit("send"); };
  const speech = voice.createVoiceInput({
    draft: () => m.page() === "chat" && !locked() ? edit() : null,
    onScreen: () => m.page() === "chat" || m.page() === "detail" ? m.composer() : null,
    canSend: () => m.page() === "chat" && !m.previewEntry() && lifecycle() === "active" && canSendNow(),
    send: sendDraft,
    filled: () => voiceMode.set(false),
    error: message => m.alert.set(message),
    info: showToast,
    started: () => m.alert.set(""),
  });
  const voiceBusy = computed(() => speech.phase() !== "idle");
  const recognizing = computed(() => speech.phase() === "recognizing");
  const tapRecording = computed(() => speech.phase() === "recording" && !speech.holding());
  const voicePanelVisible = computed(() => speech.phase() === "recording" || recognizing());
  const holdDisabled = () => locked() || voiceBusy();
  const canAddMore = () => files().length < CHAT_FILE_LIMIT || images().length < CHAT_IMAGE_LIMIT;
  const addDisabled = () => locked() || voiceBusy() || !!edit()?.importing() || !canAddMore();
  const addControl = (id: string) => <AttachmentPicker testID={id} disabled={addDisabled()}
    files={files().length < CHAT_FILE_LIMIT ? pickFiles : undefined} images={images().length < CHAT_IMAGE_LIMIT ? pickImages : undefined}/>;
  const sendControl = () => <SendButton sending={m.sending()} retry={retry()}
    disabled={m.sending() || voiceBusy() || !edit()?.ready() || edit()?.importing() || (!hasText() && !hasAttachments() && !retry()) || !writable()}
    accent={bot().color} press={sendDraft}/>;
  const holdLabel = () => speech.cancelling() ? "松开取消录音" : speech.holding() ? "正在录音" : "按住说话";
  // Pause direct delivery when a preview covers the chat or Android loses focus during recognition.
  effect(() => {
    if (m.page() !== "chat" || m.previewEntry() || (lifecycle() !== "active" && recognizing())) untracked(() => speech.leave());
  });
  const clock = () => { const s = Math.floor(speech.elapsed() / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  const timeline = computed(() => buildMobileTimeline(m.messages(), m.attentions()));
  const visibleResults = watchWorkResults({
    bot, scroll: () => scroll, headerHeight: topPad,
    visible: () => lifecycle() === "active" && m.page() === "chat" && !m.previewEntry() && !menuOpen() && !activityOpen() && !voicePanelVisible(),
  });
  const listWidth = signal(0);
  const draftKey = m.composer()!.key;
  let restoreScroll = m.chatScroll();
  const placeScroll = () => {
    if (restoreScroll && scroll && viewport && lastHeight) {
      const saved = restoreScroll;
      restoreScroll = undefined;
      follow = saved.follow || saved.firstId !== timeline()[0]?.id;
      if (!follow) {
        offset = Math.min(saved.offset, end());
        scroll.scrollTo({ y: offset, animated: false });
      }
    }
    if (!restoreScroll && follow) toEnd();
  };
  const rememberScroll = () => m.saveChatScroll(draftKey, { firstId: timeline()[0]?.id, offset, follow });
  const older = async () => {
    if (m.loadingOlder()) return;
    follow = false;
    anchor = { first: timeline()[0]?.id, height: lastHeight, offset };
    await m.history(true);
    if (anchor && anchor.first === timeline()[0]?.id) anchor = undefined;
  };
  const contentLayout = (e: { bounds: { size: { width: number; height: number } } }) => {
    visibleResults.schedule();
    const w = e.bounds.size.width;
    if (w > 0 && Math.abs(w - listWidth()) >= 1) listWidth.set(w);
    lastHeight = e.bounds.size.height;
    if (anchor) {
      if (anchor.first === timeline()[0]?.id) { anchor.height = lastHeight; return; }
      const y = Math.max(0, anchor.offset + lastHeight - anchor.height);
      anchor = undefined;
      offset = y;
      scroll?.scrollTo({ y, animated: false });
      rememberScroll();
    } else placeScroll();
  };
  let pillRef: ViewRef | undefined;
  const sourceRect = untracked(m.chatSourceRect);
  const win = untracked(windowSize);
  const pillTarget: ScreenRect = {
    x: Math.max(64, (win.width - 180) / 2),
    y: safeTop() + 14,
    width: 180,
    height: 44,
  };
  const pillFlip = sourceRect ? computeFlip(sourceRect, pillTarget) : null;
  const chatEnterX = chatStageProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [pillFlip ? 0 : Math.min(win.width, 360), 0],
    extrapolate: "clamp",
  });
  const chatEnterY = chatStageProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [pillFlip ? Math.max(-120, Math.min(240, pillFlip.dy * 0.25)) : 0, 0],
    extrapolate: "clamp",
  });
  const chatEnterScale = chatStageProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [pillFlip ? 0.94 : 1, 1],
    extrapolate: "clamp",
  });
  const chatBodyOpacity = chatStageProgress.interpolate({
    inputRange: [0.35, 1],
    outputRange: [0, 1],
    extrapolate: "clamp",
  });
  const pillStartScale = pillFlip ? Math.max(0.7, Math.min(1.45, pillFlip.uniformScale)) : 1;
  const pillShiftX = chatStageProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [pillFlip ? pillFlip.dx : 0, 0],
    extrapolate: "clamp",
  });
  const pillShiftY = chatStageProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [pillFlip ? pillFlip.dy : 0, 0],
    extrapolate: "clamp",
  });
  const pillScale = chatStageProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [pillStartScale, 1],
    extrapolate: "clamp",
  });
  const detailBackScale = detailStageProgress.interpolate({ inputRange: [0, 1], outputRange: [1, 0.94], extrapolate: "clamp" });
  const detailBackDim = detailStageProgress.interpolate({ inputRange: [0, 1], outputRange: [0, 0.3], extrapolate: "clamp" });

  effect(() => {
    const dur = reduceMotion() ? MOTION_MS.mobile.reduced : MOTION_MS.mobile.screen;
    chatStageProgress.set(0);
    const anim = Animated.timing(chatStageProgress, { toValue: 1, duration: dur, easing: CONTINUOUS_EASE });
    void anim.start();
    return () => { anim.stop(); };
  });
  cleanup(() => { chatStageProgress.set(0); m.chatSourceRect.set(null); });

  const edgeBack = PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => !reduceMotion() && m.page() === "chat" && !menuOpen() && g.dx > 12 && Math.abs(g.dx) > Math.abs(g.dy) * 1.4,
    onPanResponderMove: (_, g) => {
      const width = Math.max(1, windowSize().width);
      const next = Math.max(0, Math.min(1, 1 - Math.max(0, g.dx) / width));
      chatStageProgress.set(next);
    },
    onPanResponderRelease: (_, g) => {
      const width = Math.max(1, windowSize().width);
      if (g.dx > width * 0.28 || g.vx > 0.65) {
        void chatStageProgress.timing(0, { duration: 240, easing: CONTINUOUS_EASE }).then(({ finished }) => {
          if (finished && m.page() === "chat") m.back();
        });
      } else {
        void chatStageProgress.spring(1, { stiffness: 320, damping: 30, velocity: -g.vx });
      }
    },
    onPanResponderTerminate: () => {
      void chatStageProgress.spring(1, { stiffness: 320, damping: 30 });
    },
  });

  return <View class="absolute inset-0 bg-background" importantForAccessibility={m.page() === "detail" ? "no-hide-descendants" : "auto"}
    accessibilityElementsHidden={m.page() === "detail"}
    style={reduceMotion()
      ? { opacity: chatStageProgress }
      : { transform: [{ translateX: chatEnterX }, { translateY: chatEnterY }, { scale: chatEnterScale }, { scale: detailBackScale }] }}>
    <View class="min-h-0 flex-1">
      <View class="absolute inset-0" style={reduceMotion() ? undefined : { opacity: chatBodyOpacity }}>
      <Scroll class="absolute inset-0" contentStyle={{ paddingTop: topPad(), paddingBottom: footer, paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight() }}
        ref={n => { scroll = n; visibleResults.schedule(); }} keyboardDismissMode="on-drag"
        onLayout={e => { viewport = e.bounds.size.height; placeScroll(); visibleResults.schedule(); }}
        testID="mobile-messages"
        onScroll={e => {
          visibleResults.schedule();
          if (restoreScroll) return;
          offset = e.offset.y; viewport = e.size.height;
          if (lastHeight && offset > end() + 1) { toEnd(); return; }
          const next = `${e.size.width}:${e.size.height}:${e.contentSize.height}`;
          const nearEnd = (lastHeight ? end() : e.contentSize.height - e.size.height) - offset < 64;
          if (next !== geometry) {
            geometry = next;
            if (follow && !nearEnd) toEnd();
          } else if (!anchor) follow = nearEnd;
          if (!anchor) rememberScroll();
        }}>
        <View class="w-full gap-3" onLayout={contentLayout}>
        <If when={m.cursor() !== ""}><Pressable class="min-h-11 items-center justify-center" onPress={() => { void older(); }} accessibilityLabel="加载更早消息"><Text class={small}>{m.loadingOlder() ? "正在加载…" : "加载更早消息"}</Text></Pressable></If>
        <If when={!timeline().length && !m.cursor() && !m.progress().typing && (m.firstScreen() === "loading" || m.firstScreen() === "ready")}><Text class="mt-10 text-center text-body text-faint-foreground">{m.firstScreen() === "loading" ? "正在读取会话…" : "还没有消息，发一条开始吧"}</Text></If>
        <Each of={timeline()} key={item => item.id}>{item => <>
          <If when={item().attention}>{att => <MobileAttentionCard attention={att()} accent={bot().color} writable={writable()} submitting={!!m.replyingAttention()[att().id]} onReply={(value, answers) => { void m.replyAttention(att().id, value, answers); }} />}</If>
          <If when={item().line}>{msg => {
            const ref = visibleResults.register(() => msg().id);
            return <MobileMessageBubble msg={msg()} bot={bot()} online={writable()} listWidth={listWidth()} accent={bot().color}
              replySummary={resolveReplySummary(msg(), m.messages())} selected={menuTarget()?.id === msg().id}
              resultRef={ref} onGeometryChange={visibleResults.schedule} onLongPress={(line, node, pressY) => { void openMenu(line, node, pressY); }}/>;
          }}</If>
        </>}</Each>
        <If when={m.progress().typing}><ReplyProgress progress={m.progress()} color={bot().color}/></If>
        </View>
      </Scroll>
      </View>
      <If when={safeTop() > 0}><View class="absolute left-0 right-0 top-0" style={{ height: safeTop(), pointerEvents: "none", backgroundColor: token("background") }}/></If>
      <View class="absolute left-0 right-0 h-[72px]" style={{ top: safeTop(), pointerEvents: "none", backgroundImage: fade() }}/>
      <View class="absolute h-[72px] flex-row items-center gap-2 px-3" style={{ top: safeTop(), left: safeLeft(), right: safeRight(), pointerEvents: "box-none" }} testID="mobile-chat-header">
        <Back floating/>
        <View class="min-w-0 flex-1 items-center" style={{ pointerEvents: "box-none" }}>
          <View ref={n => { pillRef = n; }} style={reduceMotion() ? undefined : { transform: [{ translateX: pillShiftX }, { translateY: pillShiftY }, { scale: pillScale }] }}>
            <Pressable class="h-11 max-w-full flex-row items-center gap-2 rounded-full border border-edge bg-card pl-1.5 pr-4 shadow-float active:bg-chip"
              accessibilityLabel="Bot 配置" testID="mobile-chat-config" onPress={() => { void measureRect(pillRef).then(rect => { m.detailSourceRect.set(rect); m.showDetails("configuration"); }); }}>
              <Avatar bot={bot()} size={32}/><Text class="min-w-0 shrink line-clamp-1 text-title font-semibold text-foreground">{bot().name}</Text></Pressable>
          </View>
        </View>
        <ActivityMenu bot={bot()} open={activityOpen()} setOpen={value => activityOpen.set(value)}/>
      </View>
      <View class="absolute bottom-0 left-0 top-0 w-6" style={{ pointerEvents: m.page() === "chat" ? "auto" : "none" }} {...edgeBack.panHandlers} />
      <If when={voicePanelVisible()}><View class="absolute bottom-3 left-3 right-3" style={{ pointerEvents: speech.holding() ? "none" : "box-none" }}>
        <If when={recognizing()} else={
          <View
            testID="mobile-voice-bar"
            class={`gap-1.5 rounded-card border px-4 py-3 shadow-float ${speech.cancelling() ? "border-feedback-error bg-feedback-error-bg" : "border-edge bg-card"}`}
            style={{ pointerEvents: speech.holding() ? "none" : "box-none" }}
          >
            <View class="flex-row items-center gap-3">
              <View class="h-7 min-w-0 flex-1 flex-row items-center justify-center gap-[3px]" testID="mobile-voice-wave">
                <Each of={voiceBars} key={i => String(i)}>{i => <View class="w-[3px] rounded-full"
                  style={{ height: 4 + Math.round((speech.levels()[i()] ?? 0) * 22), backgroundColor: speech.cancelling() ? token("feedback-error") : botFill(bot().color) }}/>}</Each>
              </View>
              <Text class={`shrink-0 text-meta font-medium ${speech.cancelling() ? "text-feedback-error" : "text-muted-foreground"}`} testID="mobile-voice-clock"
                accessibilityLabel={speech.cancelling() ? "松开取消录音" : `正在录音 ${clock()}`}>
                {`${clock()} / ${VOICE_MAX_MS / 60000}:00`}
              </Text>
              <If when={tapRecording()}><Pressable class="h-11 w-11 shrink-0 items-center justify-center rounded-full active:bg-chip"
                testID="mobile-voice-recording-cancel" accessibilityLabel="取消录音" onPress={() => speech.cancel("已取消")}>
                <Icon name="close" size={18} color={token("icon-foreground")}/>
              </Pressable></If>
            </View>
            <Text testID="mobile-voice-hint" class={`text-center text-meta font-medium ${speech.cancelling() ? "text-feedback-error" : "text-muted-foreground"}`}>
              {speech.cancelling() ? "松开取消录音" : tapRecording() ? "点停止键结束录音" : "松开识别 · 上滑取消"}
            </Text>
          </View>
        }>
          <View testID="mobile-voice-bar" class="h-12 flex-row items-center gap-2 rounded-full border border-edge bg-card pl-4 pr-1 shadow-float">
            <View class="min-w-0 flex-1 flex-row items-center gap-2.5" testID="mobile-voice-status" role="text" accessibilityLabel="正在识别">
              <View class="h-6 justify-center"><PulsingDots color={botFill(bot().color)} testID="mobile-voice-recognizing"/></View>
              <Text testID="mobile-voice-hint" class="text-label text-muted-foreground">正在识别</Text>
            </View>
            <Pressable class="h-10 w-10 shrink-0 items-center justify-center rounded-full active:bg-chip" testID="mobile-voice-cancel" accessibilityLabel="取消识别"
              onPress={() => speech.cancel("已取消")}>
              <Icon name="close" size={18} color={token("icon-foreground")}/>
            </Pressable>
          </View>
        </If>
      </View></If>
    </View>
    <If when={!!m.threadError() || !writable()}><Text class="px-5 pt-1 text-meta text-muted-foreground">{!m.owner(bot().hostId)?.online ? "归属电脑离线" : !m.canUseBot(bot()) ? "等待归属电脑同步会话" : m.threadError()}</Text></If>
    <Notice/><View class="shrink-0 gap-2 pt-2" style={{ paddingLeft: 12 + safeLeft(), paddingRight: 12 + safeRight(), paddingBottom: bottomInset() + 12 }}>
      <If when={hasReply()}><View class="flex-row items-center gap-2 rounded-field border border-edge bg-card px-3 py-2" testID="mobile-draft-reply">
        <Text class="min-w-0 flex-1 line-clamp-1 text-meta text-muted-foreground">{`回复：${reply()?.text ?? ""}`}</Text>
        <Pressable class="h-8 w-8 shrink-0 items-center justify-center rounded-full" accessibilityLabel="取消引用" testID="mobile-draft-reply-clear" disabled={holdDisabled()} onPress={() => edit()?.setReply(null)}>
          <Icon name="close" size={16} />
        </Pressable>
      </View></If>
      <If when={hasAttachments()}><View class="flex-row items-end gap-2" testID="mobile-draft-attachments">
        <View class="min-w-0 flex-1 flex-row flex-wrap gap-2 px-1" testID="mobile-draft-images">
          <Each of={images()} key={i => i.key}>{i => <View class="relative h-[72px] w-[72px] items-center justify-center rounded-control border border-edge bg-card">
            <Image src={preview(i())} accessibilityLabel={`待发送 ${i().name}`} class="h-16 w-16 rounded-[10px] object-contain"/>
            <Pressable class="absolute right-0 top-0 h-11 w-11 items-end" accessibilityLabel={`移除 ${i().name}`}
              disabled={holdDisabled() || edit()?.importing()} onPress={() => edit()?.remove(i().key)}>
              <View class="h-6 w-6 items-center justify-center rounded-full border border-edge bg-card"><Icon name="close" size={14}/></View>
            </Pressable></View>}</Each>
          <Each of={files()} key={file => file.key}>{file => <ChatFileLabel name={file().name}
            disabled={holdDisabled() || edit()?.importing()} remove={() => edit()?.removeFile(file().key)}/>}</Each>
          <If when={hasText() && canAddMore()}><View class="self-center">{addControl("mobile-draft-add-image")}</View></If>
        </View>
        <If when={attachmentsOnly()}>{sendControl()}</If>
      </View></If>
      <View class="flex-row items-end gap-2" testID="mobile-composer-row">
        <Circle icon={voiceMode() ? "keyboard" : "waveform"} label={voiceMode() ? "切换到文字输入" : "切换到语音输入"}
          testID="mobile-voice-mode" disabled={voiceBusy()} press={switchMode}/>
        <If when={voiceMode()} else={<View class="min-h-11 min-w-0 flex-1 flex-row items-end rounded-[22px] border border-input bg-card">
          <Input
            value={draftText()}
            onChange={e => { if (!locked() && !voiceBusy()) edit()?.setText(e.value); }}
            onFocus={() => { follow = true; toEnd(); }}
            onContentSizeChange={({ size }) => inputContentHeight.set(size.height)}
            pasteBehavior={legacyPaste ? "report" : "insert"}
            onPaste={e => {
              if (locked() || voiceBusy()) return;
              // Earlier EditTexts coerce an image URI to text, replacing the selection even when that text is empty.
              if (legacyPaste && e.text) void host.call("composer.pasteText", e.text).catch(() => m.alert.set("无法粘贴文字"));
              if (e.files.length) add(async () => e.files);
              else if (e.uris.length) m.alert.set("请用「添加图片」选择这张图片");
            }}
            testID="mobile-chat-input" accessibilityLabel="消息" placeholder="发消息…" maxLength={12000} multiline submitBehavior="newline"
            readonly={holdDisabled()}
            class="min-w-0 flex-1 py-2.5 pl-4 pr-1 text-message text-foreground"
            style={{ height: inputHeight() }}
          />
          <Pressable class="h-11 w-11 shrink-0 items-center justify-center rounded-full active:bg-chip"
            testID="mobile-voice-tap" accessibilityLabel={tapRecording() ? "停止录音" : "语音转文字"}
            disabled={locked() || (voiceBusy() && !tapRecording())} onPress={() => { void speech.tapRecord(); }}>
            <Icon name={tapRecording() ? "stop" : "mic"} size={18} filled={tapRecording()}
              color={token(tapRecording() ? "feedback-error" : holdDisabled() ? "faint-foreground" : "icon-foreground")}/>
          </Pressable>
        </View>}>
          <View
            testID="mobile-voice-hold"
            role="button"
            accessible
            accessibilityLabel={holdLabel()}
            accessibilityState={{ disabled: holdDisabled(), busy: voiceBusy() }}
            class={`h-11 min-w-0 flex-1 items-center justify-center rounded-full border ${speech.cancelling() ? "border-feedback-error bg-feedback-error-bg" : "border-input bg-card"}`}
            style={{ pointerEvents: "box-only", ...(speech.holding() && !speech.cancelling() ? { backgroundColor: botFill(bot().color) } : {}) }}
            onStartShouldSetResponder={() => !holdDisabled()}
            onResponderTerminationRequest={() => false}
            onResponderGrant={e => { void speech.holdStart(e.pageY); return true; }}
            onResponderMove={e => speech.holdMove(e.pageY)}
            onResponderRelease={() => speech.holdRelease()}
            onResponderTerminate={() => speech.holdTerminate()}
          >
            <Text class={`text-label font-semibold ${speech.cancelling() ? "text-feedback-error" : speech.holding() ? "text-primary-foreground" : holdDisabled() ? "text-faint-foreground" : "text-foreground"}`}>
              {holdLabel()}
            </Text>
          </View>
        </If>
        <If when={showSendInRow()} else={addControl("mobile-chat-add-image")}>
          {sendControl()}
        </If>
      </View>
    </View>
    <If when={menuOpen()}><Overlay class="inset-0" onPressOutside={() => closeMenu()} onCancel={() => closeMenu()}>
      <View testID="mobile-message-menu-backdrop" class="absolute inset-0" style={{ backgroundColor: token("overlay"), opacity: menuProgress }} accessibilityLabel="关闭菜单" onPress={() => closeMenu()} />
      <If when={menuLayout()}>{layout => {
        const target = () => menuTarget()!;
        const anchorDy = () => menuAnchor().top - layout().top;
        const previewY = menuProgress.interpolate({ inputRange: [0, 1], outputRange: [anchorDy(), 0], extrapolate: "clamp" });
        const previewScale = menuProgress.interpolate({ inputRange: [0, 1], outputRange: [1, 1.02], extrapolate: "clamp" });
        const menuOpacity = menuProgress.interpolate({ inputRange: [0.25, 1], outputRange: [0, 1], extrapolate: "clamp" });
        const menuScale = menuProgress.interpolate({ inputRange: [0.15, 1], outputRange: [0.9, 1], extrapolate: "clamp" });
        const menuShiftY = menuProgress.interpolate({ inputRange: [0.15, 1], outputRange: [-6, 0], extrapolate: "clamp" });
        return <View
          style={{
            position: "absolute",
            top: layout().top,
            left: 16 + safeLeft(),
            right: 16 + safeRight(),
            pointerEvents: "box-none",
          }}
          class={`gap-2.5 ${target().mine ? "items-end" : "items-start"}`}
        >
          <View style={reduceMotion() ? { opacity: menuProgress } : { transform: [{ translateY: previewY }, { scale: previewScale }] }}>
            <FloatingMessagePreview
              msg={target()}
              accent={bot().color}
              maxBubbleHeight={layout().maxBubbleHeight}
              maxLines={layout().maxLines}
              truncated={layout().truncated}
              previewText={layout().previewText}
              onHeight={h => {
                if (h > layout().maxBubbleHeight + 2 && !menuForceTruncated()) menuForceTruncated.set(true);
                if (Math.abs(h - menuPreviewHeight()) > 1) menuPreviewHeight.set(h);
              }}
            />
          </View>
          <View
            testID="mobile-message-menu"
            onLayout={e => {
              const h = e.bounds.size.height;
              if (Math.abs(h - menuCardHeight()) > 1) menuCardHeight.set(h);
            }}
            class="w-[196px] max-w-full overflow-hidden rounded-sheet border border-edge bg-card shadow-popover"
            style={reduceMotion()
              ? { opacity: menuProgress }
              : {
                transformOrigin: target().mine ? "top right" : "top left",
                opacity: menuOpacity,
                transform: [{ translateY: menuShiftY }, { scale: menuScale }],
              }}
            android={{ elevation: 12 }}
          >
            <StaggerRow index={0} baseDelay={80} stepMs={MOTION_MS.mobile.stagger}>
              <Pressable
                testID="mobile-message-action-quote"
                accessibilityLabel="引用"
                class="min-h-[50px] flex-row items-center gap-3 px-4 active:bg-secondary"
                onPress={quoteSelected}
              >
                <Icon name="reply" size={18} color={token("foreground")} />
                <Text class="text-title font-medium text-foreground">引用</Text>
              </Pressable>
            </StaggerRow>
            <View class="mx-4 h-[1px] bg-divider" />
            <StaggerRow index={1} baseDelay={80} stepMs={MOTION_MS.mobile.stagger}>
              <Pressable
                testID="mobile-message-action-copy"
                accessibilityLabel="复制"
                class="min-h-[50px] flex-row items-center gap-3 px-4 active:bg-secondary"
                onPress={copySelected}
              >
                <Icon name="copy" size={18} color={token("foreground")} />
                <Text class="text-title font-medium text-foreground">复制</Text>
              </Pressable>
            </StaggerRow>
          </View>
        </View>;
      }}</If>
    </Overlay></If>
    <If when={toastOpen()}><View class="absolute left-4 right-4 items-center" style={{ top: safeTop() + 72, pointerEvents: "none" }}>
      <View testID="mobile-copy-toast" class="rounded-full border border-edge bg-card px-4 py-2 shadow-float" style={{ pointerEvents: "none" }}>
        <Text class="text-body font-medium text-foreground">{toast()}</Text>
      </View>
    </View></If>
    <If when={m.page() === "detail" && !reduceMotion()}>
      <View class="absolute inset-0 bg-black" style={{ pointerEvents: "none", opacity: detailBackDim }} />
    </If>
  </View>;
}
/** Top-right running-work count trigger: opens current Bot's works and routines, read when opened and kept live while open. */
function ActivityMenu(p: { bot: m.BotItem; open: boolean; setOpen: (value: boolean) => void }) {
  const scope = () => JSON.stringify([p.bot.hostId, p.bot.id, p.bot.epoch]);
  const placement = signal<Placement>("bottom");
  let last = scope();
  effect(() => { const next = scope(); if (next !== last) { last = next; untracked(() => p.setOpen(false)); } });
  effect(() => { if (m.page() !== "chat") untracked(() => p.setOpen(false)); });
  const badge = computed(() => activityCountBadge(p.bot, m.connected() && m.canUseBot(p.bot)));
  return <Popover open={p.open} onOpenChange={e => p.setOpen(e.open)} onPosition={e => placement.set(e.placement)} placement="bottom" align="end" offset={6} margin={12}
    popupClass="w-[300px] gap-1 rounded-sheet border border-edge bg-popover p-2 shadow-popover"
    popupStyle={popoverAnchorStyle(placement(), "end", MOTION_MS.mobile.popover)}
    popupStartingStyle={popoverEdgeStyle(placement())}
    popupEndingStyle={popoverEdgeStyle(placement())}
    trigger={<View
      class={`${round} shadow-float`}
      accessibilityLabel={badge().accessibilityLabel}
      role="button"
      testID="mobile-chat-activity">
      <Text
        style={{ fontVariant: "tabular-nums" }}
        class={`leading-none ${badge().text.length > 2 ? "text-meta" : "text-title"} ${badge().active ? "font-bold text-foreground" : "font-medium text-faint-foreground"}`}
        testID="mobile-chat-activity-count">
        {badge().text}
      </Text>
    </View>}>
    <ActivityList bot={p.bot} done={() => p.setOpen(false)}/>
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
          <Each of={works()} key={r => r.id}>{(r, index) => <StaggerRow index={index()} baseDelay={90} stepMs={MOTION_MS.mobile.stagger}><Pressable class="min-h-11 flex-row items-center gap-2.5 rounded-control px-2 py-2 active:bg-chip"
            accessibilityLabel={r().title} testID={`mobile-activity-${r().id}`} onPress={() => { p.done(); m.showDetails("activity"); }}>
            <View class={`h-2 w-2 shrink-0 rounded-full ${r().state === "进行中" ? "bg-online" : "bg-offline"}`}/>
            <Text class="min-w-0 flex-1 line-clamp-2 text-label text-foreground">{r().title}</Text>
            <Text class="shrink-0 text-caption text-muted-foreground">{r().state ?? ""}</Text></Pressable></StaggerRow>}</Each>
        </View>
        <View class="mx-2 my-1 h-[1px] bg-divider" />
        <View class="gap-0.5" testID="mobile-activity-routines">
          <View class="flex-row items-center justify-between px-2 pb-1 pt-1">
            <Text class="text-meta font-semibold text-muted-foreground">例行</Text>
            <If when={routines().length > 0}><Text class="text-caption text-muted-foreground">{`${routines().length}${moreRoutines() ? "+" : ""} 项`}</Text></If>
          </View>
          <If when={!routines().length}><Text class="px-2 py-2.5 text-body text-muted-foreground">暂无例行</Text></If>
          <Each of={routines().map((raw, index) => ({ ...parseMobileRoutineRow(raw), raw, key: `${index}:${raw}`, index }))} key={r => r.key}>{(r, index) => <StaggerRow index={index()} baseDelay={115} stepMs={MOTION_MS.mobile.stagger}><Pressable
            class="min-h-11 flex-row items-center gap-2.5 rounded-control px-2 py-2 active:bg-chip"
            accessibilityLabel={r().raw} testID={`mobile-routine-${r().index}`} onPress={() => { p.done(); m.showDetails("activity"); }}>
            <Icon name={r().kind === "work_done" ? "link" : "clock"} size={16} color={token("muted-foreground")}/>
            <View class="min-w-0 flex-1">
              <Text class="line-clamp-1 text-label text-foreground">{r().title}</Text>
              <If when={!!r().subtitle}><Text class="line-clamp-1 text-caption text-muted-foreground">{r().subtitle}</Text></If>
            </View>
          </Pressable></StaggerRow>}</Each>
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
  const tabDir = signal(1);
  const selectTab = (next: PanelTab) => {
    const prevIdx = tabs.findIndex(t => t.key === m.tab());
    const nextIdx = tabs.findIndex(t => t.key === next);
    if (nextIdx >= 0 && nextIdx !== prevIdx) tabDir.set(nextIdx > prevIdx ? 1 : -1);
    m.setDetailTab(next);
  };
  const readWork = (id: string) => {
    if (m.page() === "detail" && !m.previewEntry() && lifecycle() === "active") m.markWorkResultsSeen(bot(), new Set([id]));
  };
  const sourceRect = untracked(m.detailSourceRect);
  const win = untracked(windowSize);
  const fullTarget: ScreenRect = { x: 0, y: 0, width: win.width, height: win.height };
  const sheetFlip = sourceRect ? computeFlip(sourceRect, fullTarget) : null;
  const sheetTx = detailStageProgress.interpolate({ inputRange: [0, 1], outputRange: [sheetFlip ? sheetFlip.dx * 0.15 : 0, 0], extrapolate: "clamp" });
  const sheetTy = detailStageProgress.interpolate({ inputRange: [0, 1], outputRange: [sheetFlip ? Math.max(-220, Math.min(220, sheetFlip.dy * 0.25)) : 80, 0], extrapolate: "clamp" });
  const sheetScale = detailStageProgress.interpolate({ inputRange: [0, 1], outputRange: [0.82, 1], extrapolate: "clamp" });
  const contentOpacity = detailStageProgress.interpolate({ inputRange: [0.45, 1], outputRange: [0, 1], extrapolate: "clamp" });

  effect(() => {
    const dur = reduceMotion() ? MOTION_MS.mobile.reduced : MOTION_MS.mobile.screen;
    detailStageProgress.set(0);
    const anim = Animated.timing(detailStageProgress, { toValue: 1, duration: dur, easing: CONTINUOUS_EASE });
    void anim.start();
    return () => { anim.stop(); };
  });
  cleanup(() => { detailStageProgress.set(0); m.detailSourceRect.set(null); });

  const dismissDrag = PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => !reduceMotion() && g.dy > 10 && Math.abs(g.dy) > Math.abs(g.dx) * 1.2,
    onPanResponderMove: (_, g) => {
      const next = Math.max(0, Math.min(1, 1 - Math.max(0, g.dy) / 340));
      detailStageProgress.set(next);
    },
    onPanResponderRelease: (_, g) => {
      if (g.dy > 96 || g.vy > 0.7) {
        void detailStageProgress.timing(0, { duration: 240, easing: CONTINUOUS_EASE }).then(({ finished }) => {
          if (finished && m.page() === "detail") m.back();
        });
      } else {
        void detailStageProgress.spring(1, { stiffness: 320, damping: 30, velocity: -g.vy });
      }
    },
    onPanResponderTerminate: () => {
      void detailStageProgress.spring(1, { stiffness: 320, damping: 30 });
    },
  });

  return <View class="absolute inset-0 overflow-hidden bg-background"
    style={reduceMotion()
      ? { opacity: detailStageProgress }
      : { transform: [{ translateX: sheetTx }, { translateY: sheetTy }, { scale: sheetScale }] }}>
    <View {...dismissDrag.panHandlers}>
      <HeaderBar testID="mobile-detail-header"><Back/><View class="min-w-0 flex-1 flex-row items-center justify-center gap-2">
        <Avatar bot={bot()} size={30}/><Text class="min-w-0 shrink line-clamp-1 text-nav font-semibold text-foreground">{bot().name}</Text></View><View class="w-11"/></HeaderBar>
    </View>
    <View class="shrink-0 pb-3 pt-1" style={[{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight() }, reduceMotion() ? undefined : { opacity: contentOpacity }]}>
      <Tabs class="flex-row rounded-full bg-muted p-1" indicatorClass="inset-y-1 rounded-full bg-card shadow-float">
        <Each of={tabs} key={t => t.key}>{t => <Tab accessibilityLabel={t().label} testID={`mobile-tab-${t().key}`} selected={t().key === m.tab()}
          class="h-10 flex-1 items-center justify-center rounded-full" onPress={() => selectTab(t().key)}>
          <Text class={`text-label ${t().key === m.tab() ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{t().label}</Text></Tab>}</Each>
      </Tabs>
    </View>
    <Scroll class="flex-1" contentClass="gap-3" contentStyle={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight(), paddingBottom: safeBottom() + 24 }}>
      <View style={reduceMotion() ? undefined : { opacity: contentOpacity }}>
        <DirectionalPane keyValue={m.tab()} direction={tabDir()} distance={22} duration={MOTION_MS.mobile.tab} class="gap-3">
          <Notice/><If when={lifecycle() === "active"}><PeerPanel scope={JSON.stringify([m.session()?.credentials.hostId, bot().hostId, bot().id, bot().epoch])}
            tab={m.tab()} online={m.connected() && m.canUseBot(bot())} reader={m.panelReader} registerBack={m.registerPanelBack}
            workList={m.detailWorkList()} exitWorkList={() => m.setDetailTab("activity")} onWorkRead={bot().share ? readWork : undefined}
            canInspectRoutine={m.canInspectRoutine(bot())}
            openFile={(id, name) => m.showFile(name, { kind: "artifact", artifactId: id })}/></If>
        </DirectionalPane>
      </View>
    </Scroll></View>;
}
function FilePreviewOverlay(p: { entry: NonNullable<ReturnType<typeof m.previewEntry>> }) {
  const progress = new AnimatedValue(0);
  const win = untracked(windowSize);
  const target: ScreenRect = { x: 0, y: 0, width: win.width, height: win.height };
  const flip = p.entry.sourceRect ? computeFlip(p.entry.sourceRect, target) : null;
  const tx = progress.interpolate({ inputRange: [0, 1], outputRange: [flip ? flip.dx : 0, 0], extrapolate: "clamp" });
  const ty = progress.interpolate({ inputRange: [0, 1], outputRange: [flip ? flip.dy : 40, 0], extrapolate: "clamp" });
  const scale = progress.interpolate({ inputRange: [0, 1], outputRange: [flip ? Math.max(0.42, Math.min(0.88, flip.uniformScale)) : 0.94, 1], extrapolate: "clamp" });
  const chromeOpacity = progress.interpolate({ inputRange: [0.45, 1], outputRange: [0, 1], extrapolate: "clamp" });
  const dragDismiss = PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => !reduceMotion() && g.dy > 12 && Math.abs(g.dy) > Math.abs(g.dx) * 1.2,
    onPanResponderMove: (_, g) => {
      const next = Math.max(0, Math.min(1, 1 - Math.max(0, g.dy) / 340));
      progress.set(next);
    },
    onPanResponderRelease: (_, g) => {
      if (g.dy > 96 || g.vy > 0.7) {
        void progress.timing(0, { duration: 220, easing: CONTINUOUS_EASE }).then(({ finished }) => {
          if (finished && m.previewEntry()) m.back();
        });
      } else {
        void progress.spring(1, { stiffness: 320, damping: 30, velocity: -g.vy });
      }
    },
    onPanResponderTerminate: () => {
      void progress.spring(1, { stiffness: 320, damping: 30 });
    },
  });
  effect(() => {
    const dur = reduceMotion() ? MOTION_MS.mobile.reduced : MOTION_MS.mobile.sheet;
    progress.set(0);
    const anim = Animated.timing(progress, { toValue: 1, duration: dur, easing: CONTINUOUS_EASE });
    void anim.start();
    return () => { anim.stop(); };
  });
  return <View class="absolute inset-0 bg-background" testID="mobile-file-view" style={{ opacity: progress }}>
    <View style={reduceMotion() ? undefined : { opacity: chromeOpacity }} {...dragDismiss.panHandlers}>
      <HeaderBar><Back/><Text class="min-w-0 flex-1 px-3 text-center line-clamp-1 text-nav font-semibold text-foreground">{p.entry.name}</Text><View class="w-11"/></HeaderBar>
    </View>
    <View class="min-h-0 flex-1" style={reduceMotion() ? undefined : { transform: [{ translateX: tx }, { translateY: ty }, { scale }] }}>
      <Scroll class="flex-1" contentStyle={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight(), paddingBottom: 24 + safeBottom() }}>
        <FileViewer identity={JSON.stringify(p.entry.ref)} start={update => m.viewFile(p.entry.ref, update, p.entry.name)} markdownImageSource={m.markdownImageSourceForParent(p.entry.ref)} />
      </Scroll>
    </View>
  </View>;
}
function App() {
  const home = computed(() => m.page() === "home" || m.page() === "chat" || m.page() === "detail");
  const homeObscured = computed(() => m.page() === "chat" || m.page() === "detail");
  const conversation = computed(() => {
    const key = m.composer()?.key;
    return key && (m.page() === "chat" || m.page() === "detail") ? [key] : [];
  });
  const details = computed(() => m.page() === "detail");
  BackHandler.on("press", m.back);
  void m.init();
  void voice.loadVoiceConfig();
  effect(() => { const foreground = lifecycle() === "active"; untracked(() => m.setActive(foreground)); });
  cleanup(host.on("network.changed", m.networkChanged));
  cleanup(() => m.setActive(false));
  return <View class="flex-1 bg-background" style={{ backgroundColor: token("background") }}>
    <View class="flex-1" style={{ pointerEvents: m.previewEntry() ? "none" : "auto" }}
      importantForAccessibility={m.previewEntry() ? "no-hide-descendants" : "auto"} accessibilityElementsHidden={!!m.previewEntry()}>
    <If when={m.page() === "login"}><Login /></If><If when={home()}><Home obscured={homeObscured()} /></If><If when={m.page() === "account"}><AccountPage /></If><If when={m.page() === "voice"}><VoicePage /></If>
    <If when={m.page() === "create"}><Create /></If><Each of={conversation()} key={key => key}>{() => <Chat />}</Each><If when={details()}><Detail /></If></View>
    <If when={m.previewEntry()}>{entry => <FilePreviewOverlay entry={entry()} />}</If>
  </View>;
}
mount(App);
