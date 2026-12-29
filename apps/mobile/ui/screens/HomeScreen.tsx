import { computed, reduceMotion, Scroll, Text, token, View, type ViewRef } from "nsh";
import { measureRect } from "../../../desktop/ui/components/motion";
import { Pressable } from "../../../desktop/ui/components/Pressable";
import { UnreadBadge } from "../../../desktop/ui/components/UnreadBadge";
import { resolveWorkBadge, WorkBadge, workBadgeAccessibilityLabel } from "../../../desktop/ui/components/WorkBadge";
import * as m from "../client";
import { plainSummary } from "../text";
import { WorkOverview } from "../WorkOverview";
import { Action, Avatar, chatStageProgress, Circle, HeaderBar, Notice, round, safeBottom, safeLeft, safeRight, UserAvatar } from "./shared";

function time(value: number) {
  if (!value) return "";
  const d = new Date(value);
  return d.toDateString() === new Date().toDateString() ? d.getHours().toString().padStart(2, "0") + ":" + d.getMinutes().toString().padStart(2, "0")
    : (d.getMonth() + 1) + "/" + d.getDate();
}

function summary(b: m.BotItem) {
  if (m.homeOwnerOffline(b)) return "电脑离线";
  return plainSummary(b.summary) || (b.share ? `${b.share.ownerName} 分享` : "暂无消息");
}

const key = (b: m.BotItem) => b.hostId + "/" + b.id;

const homeWorkCount = (b: m.BotItem & { restored?: true }) =>
  m.homeOwnerOffline(b) || b.restored ? 0 : (b.runningWorkCount ?? 0);

const homeWorkText = (display: ReturnType<typeof resolveWorkBadge>) => {
  const label = workBadgeAccessibilityLabel(display);
  return label ? `，${label}` : "";
};

const homeMood = (b: m.BotItem, unread: boolean) =>
  m.homeOwnerOffline(b) ? "offline"
    : (b.runningWorkCount ?? 0) > 0 ? "working"
      : unread ? "attention"
        : "resting";

export function HomeScreen(p: { obscured?: boolean }) {
  const pinned = computed(() => m.homeBots().filter(b => b.pinned).sort((a, b) => a.pinnedAt - b.pinnedAt));
  const others = computed(() => m.homeBots().filter(b => !b.pinned).sort((a, b) => b.time - a.time));
  const connecting = computed(m.homeConnecting);
  const openBotFrom = (bot: m.BotItem, node: ViewRef | undefined) => {
    m.warmChat(bot);
    if (reduceMotion()) {
      m.chatSourceRect.set(null);
      m.chat(bot);
      return;
    }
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
          <UserAvatar name={m.accountAvatarLabel()} seed={m.accountAvatarSeed()} avatar={m.userAvatar() ?? undefined} size={32} />
        </Pressable>}
        createButton={<Circle icon="plus" label="新建 Bot" testID="mobile-create-bot" press={m.create} />}>
        <View class="min-w-0 flex-1">
          <If when={connecting()}><Text testID="mobile-home-connecting" class="line-clamp-1 text-center text-label text-muted-foreground">正在连接</Text></If>
        </View>
      </WorkOverview>
    </HeaderBar><Notice />
    <If when={!!m.pending()}><View class="px-4 pb-2"><Action label="查看待确认操作" press={m.resume}/></View></If>
    <Scroll class="flex-1" contentStyle={{ paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight(), paddingBottom: safeBottom() + 24 }}>
      <If when={pinned().length > 0}><View class="flex-row flex-wrap justify-center pb-[7.5px] pt-2.5" testID="mobile-pinned-bots">
        <Each of={pinned()} key={key}>{b => {
          const unreadCount = computed(() => m.unreadReplyCount(b()));
          const unread = () => unreadCount() > 0;
          const workBadge = computed(() => resolveWorkBadge(homeWorkCount(b()), "running"));
          const unreadText = () => unreadCount() > 99 ? "，超过 99 条未读" : unreadCount() > 0 ? `，${unreadCount()} 条未读` : "";
          let itemRef: ViewRef | undefined;
          return <View ref={n => { itemRef = n; }} class="w-[33.333%]">
            <Pressable class="w-full items-center gap-1 rounded-card px-1.5 py-1.5 active:bg-chip"
              testID={`mobile-pinned-bot-${b().id}`} accessibilityLabel={`打开 ${b().name}${homeWorkText(workBadge())}${unreadText()}`} disabled={b().restored} onPress={() => openBotFrom(b(), itemRef)}>
              <View class="relative">
                <Avatar bot={b()} size={88} mood={homeMood(b(), unread())}/>
                <WorkBadge display={workBadge()} size="lg" ringColor={token("background")} testID={`mobile-work-badge-${b().id}`} />
                <UnreadBadge count={unreadCount()} size="lg" ringColor={token("background")} testID={`mobile-unread-${b().id}`} />
              </View>
              <Text class="w-full line-clamp-1 text-center text-meta font-medium text-foreground">{b().name}</Text>
            </Pressable>
          </View>;
        }}</Each></View></If>
      <Each of={others()} key={key}>{b => {
        const unreadCount = computed(() => m.unreadReplyCount(b()));
        const unread = () => unreadCount() > 0;
        const workBadge = computed(() => resolveWorkBadge(homeWorkCount(b()), "running"));
        const unreadText = () => unreadCount() > 99 ? "，超过 99 条未读" : unreadCount() > 0 ? `，${unreadCount()} 条未读` : "";
        let rowRef: ViewRef | undefined;
        return <View ref={n => { rowRef = n; }}>
          <Pressable class="min-h-[84px] flex-row items-center gap-3.5 rounded-card px-1.5 py-3 active:bg-chip"
            accessibilityLabel={`打开 ${b().name}${homeWorkText(workBadge())}${unreadText()}`} disabled={b().restored} onPress={() => openBotFrom(b(), rowRef)}>
            <View class="relative">
              <Avatar bot={b()} size={56} mood={homeMood(b(), unread())} />
              <WorkBadge display={workBadge()} size="md" ringColor={token("background")} testID={`mobile-work-badge-${b().id}`} />
              <UnreadBadge count={unreadCount()} size="md" ringColor={token("background")} testID={`mobile-unread-${b().id}`} />
            </View><View class="min-w-0 flex-1 gap-1"><View class="flex-row items-center gap-2">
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
