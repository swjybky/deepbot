import { AnimatedValue, computed, keyboardFrame, safeArea, signal, Text, token, View, type JSX } from "nsh";
import { Input, Popover, Tab, Tabs, type Placement } from "nsh/base";
import { BotAvatar, type AvatarMood } from "../../../desktop/ui/components/BotAvatar";
import { UserAvatar } from "../../../desktop/ui/components/UserAvatar";
import { Icon } from "../../../desktop/ui/components/Icon";
import { popoverAnchorStyle, popoverEdgeStyle, StaggerRow } from "../../../desktop/ui/components/motion";
import { Pressable } from "../../../desktop/ui/components/Pressable";
import { PulsingDots } from "../../../desktop/ui/components/PulsingDots";
import { botFill, resolveBloubShape } from "../../../desktop/ui/theme/avatar";
import * as m from "../client";

export { UserAvatar };

export const round = "h-11 w-11 shrink-0 items-center justify-center rounded-full border border-edge bg-card";
export const bar = "h-16 shrink-0 flex-row items-center justify-between gap-2 px-4";
export const pageTitle = "min-w-0 flex-1 line-clamp-1 text-center text-nav font-semibold text-foreground";
export const small = "text-meta text-muted-foreground";
export const safeTop = () => safeArea().top;
export const safeBottom = () => safeArea().bottom;
export const safeLeft = () => safeArea().left;
export const safeRight = () => safeArea().right;
export const bottomInset = () => Math.max(safeArea().bottom, keyboardFrame().height);

export const MOBILE_MOTION_MS = {
  screen: 240,
  sheet: 220,
  popover: 180,
  menu: 180,
  tab: 200,
  close: 180,
  stagger: 16,
  reduced: 120,
} as const;
export const chatStageProgress = new AnimatedValue(0);
export const detailStageProgress = new AnimatedValue(0);

export function HeaderBar(p: { children?: JSX.Element; testID?: string }) {
  return <View class="shrink-0" style={{ paddingTop: safeTop(), paddingLeft: safeLeft(), paddingRight: safeRight() }}>
    <View class={bar} testID={p.testID}>{p.children}</View>
  </View>;
}

export function Avatar(p: { bot: m.BotItem; size: number; mood?: AvatarMood }) {
  return (
    <BotAvatar
      shape={resolveBloubShape(p.bot.shape, p.bot.id)}
      color={p.bot.color}
      style={p.bot.avatarStyle}
      expression={p.bot.avatarExpression}
      material={p.bot.avatarMaterial}
      view={p.bot.avatarView}
      image={p.bot.avatarImage}
      size={p.size}
      mood={p.mood}
      seed={p.bot.id}
    />
  );
}

export type CircleIcon = "plus" | "more" | "arrowLeft" | "close" | "waveform" | "keyboard";

export function Circle(p: { icon: CircleIcon; label: string; press: () => void; disabled?: boolean; testID?: string; floating?: boolean }) {
  return <Pressable class={`${round} ${p.floating ? "shadow-float" : ""}`} onPress={p.press} disabled={p.disabled} accessibilityLabel={p.label} testID={p.testID}>
    <Icon name={p.icon} size={22} /></Pressable>;
}

export function Back(p: { floating?: boolean }) {
  return <Circle icon="arrowLeft" label="返回" press={m.back} floating={p.floating} />;
}

export function AttachmentPicker(p: { files?: () => void; images?: () => void; testID: string; disabled: boolean }) {
  const open = signal(false);
  const placement = signal<Placement>("top");
  const choose = (pick: () => void) => { open.set(false); pick(); };
  return <Popover open={open() && !p.disabled} onOpenChange={event => open.set(event.open && !p.disabled)}
    onPosition={event => placement.set(event.placement)}
    placement="top" align="end" offset={6} margin={12}
    trigger={<View class={`${round} ${p.disabled ? "opacity-50" : ""}`} role="button" accessibilityLabel="添加附件"
      accessibilityState={{ disabled: p.disabled }} testID={p.testID}><Icon name="plus" size={22}/></View>}
    popupClass="w-[160px] gap-1 rounded-card border border-edge bg-popover p-2 shadow-popover"
    popupStyle={popoverAnchorStyle(placement(), "end", MOBILE_MOTION_MS.popover)}
    popupStartingStyle={popoverEdgeStyle(placement())}
    popupEndingStyle={popoverEdgeStyle(placement())}>
    <If when={!!p.files}><StaggerRow index={0} baseDelay={24} stepMs={MOBILE_MOTION_MS.stagger}><Pressable class="min-h-11 flex-row items-center gap-2 rounded-control px-3 active:bg-chip"
      accessibilityLabel="添加文件" testID="mobile-attachment-file" onPress={() => choose(p.files!)}>
      <Icon name="file" size={18}/><Text class="text-label text-foreground">添加文件</Text>
    </Pressable></StaggerRow></If>
    <If when={!!p.images}><StaggerRow index={1} baseDelay={24} stepMs={MOBILE_MOTION_MS.stagger}><Pressable class="min-h-11 flex-row items-center gap-2 rounded-control px-3 active:bg-chip"
      accessibilityLabel="添加图片" testID="mobile-attachment-image" onPress={() => choose(p.images!)}>
      <Icon name="image" size={18}/><Text class="text-label text-foreground">添加图片</Text>
    </Pressable></StaggerRow></If>
  </Popover>;
}

export function ChatFileLabel(p: { name: string; remove?: () => void; disabled?: boolean }) {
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
export function TopBar(p: { title: string; testID?: string }) {
  return <HeaderBar testID={p.testID}><Back/><Text class={pageTitle}>{p.title}</Text><View class="w-11"/></HeaderBar>;
}

export function Action(p: { label: string; press: () => void; disabled?: boolean; tone?: "primary" | "outline" | "neutral"; testID?: string }) {
  const outline = p.tone === "outline" || p.tone === "neutral";
  return <Pressable class={`min-h-11 items-center justify-center rounded-full px-5 ${outline ? "border border-edge bg-card" : p.disabled ? "bg-secondary" : "bg-primary"}`}
    accessibilityLabel={p.label} disabled={p.disabled} onPress={p.press} testID={p.testID}>
    <Text class={`text-label font-semibold ${p.tone === "outline" ? "text-destructive" : p.disabled ? "text-muted-foreground" : outline ? "text-foreground" : "text-primary-foreground"}`}>{p.label}</Text></Pressable>;
}

/** A pill of two or three choices, the selected one raised with a native sliding spring pill. */
export function Segment<T extends string>(p: { options: readonly { id: T; label: string }[]; value: T; set: (v: T) => void; testID: string; disabled?: boolean }) {
  return <Tabs class="flex-row rounded-full bg-muted p-1" indicatorClass="inset-y-1 rounded-full bg-card shadow-float" testID={p.testID}>
    <Each of={[...p.options]} key={o => o.id}>{o => <Tab accessibilityLabel={o().label} selected={o().id === p.value} disabled={p.disabled}
      testID={`${p.testID}-${o().id}`} onPress={() => p.set(o().id)}
      class="h-9 min-w-0 flex-1 items-center justify-center rounded-full px-2">
      <Text class={`line-clamp-1 text-label ${o().id === p.value ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{o().label}</Text></Tab>}</Each>
  </Tabs>;
}

export function Field(p: { value: string; set: (v: string) => void; label: string; max?: number; masked?: boolean; submit?: () => void }) {
  return <Input class="h-12 w-full rounded-field border border-input bg-card px-4 text-message text-foreground" value={p.value}
    onChange={e => p.set(e.value)} placeholder={p.label} accessibilityLabel={p.label} maxLength={p.max} masked={p.masked} onSubmit={p.submit} />;
}

export function Label(p: { text: string }) {
  return <Text class="px-1 text-meta font-semibold text-muted-foreground">{p.text}</Text>;
}

export function Notice() {
  return <If when={m.alert()}>{v => <Text testID="mobile-notice" role="alert" class="px-4 py-2 text-body text-destructive">{v()}</Text>}</If>;
}

export function SendButton(p: { sending: boolean; retry: boolean; disabled: boolean; accent: string; press: () => void }) {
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
