import { Animated, AnimatedValue, cleanup, Clipboard, computed, effect, fontScale, host, Image, Keyboard, lifecycle, Overlay, PanResponder, Picker, reduceMotion, Scroll, signal, Text, token, untracked, View, windowSize, type ScrollRef, type ViewRef } from "nsh";
import { Input } from "nsh/base";
import { BackHandler } from "nsh/mobile";
import { CHAT_FILE_LIMIT, CHAT_IMAGE_LIMIT } from "../../../../packages/agent/src/protocol";
import { Icon } from "../../../desktop/ui/components/Icon";
import { computeFlip, CONTINUOUS_EASE, measureRect, StaggerRow, type ScreenRect } from "../../../desktop/ui/components/motion";
import { Pressable } from "../../../desktop/ui/components/Pressable";
import { PulsingDots } from "../../../desktop/ui/components/PulsingDots";
import { botFill } from "../../../desktop/ui/theme/avatar";
import { preview } from "../attachments";
import { MobileAttentionCard } from "../AttentionCard";
import { buildMobileTimeline } from "../attentions";
import * as m from "../client";
import { computeMessageMenuLayout, copyableText, createReplyDraft, resolveMessageWorkBadge, resolveReplySummary, type MessageMenuAnchor } from "../messages";
import { ReplyProgress } from "../ReplyProgress";
import * as voice from "../voice";
import { VOICE_MAX_MS } from "../voice-config";
import { watchWorkResults } from "../work-results";
import { ActivityMenu } from "./ActivityMenu";
import { FloatingMessagePreview, MobileMessageBubble } from "./MessageBubble";
import { AttachmentPicker, Avatar, Back, bottomInset, ChatFileLabel, chatStageProgress, Circle, detailStageProgress, MOBILE_MOTION_MS, Notice, safeLeft, safeRight, safeTop, SendButton, small } from "./shared";

const legacyPaste = (host.params as { legacyPaste?: boolean }).legacyPaste === true;
const voiceBars = Array.from({ length: 24 }, (_, i) => i);
const composerLineHeight = 16 * 1.55; // text-message in mobile nsh.json
const composerVerticalPadding = 20;

/** Fades the messages passing under the floating chat header, so its buttons stay legible over long replies. */
function fade() {
  const solid = token("background"), clear = solid.slice(0, 7) + "00";
  return `linear-gradient(to bottom, ${solid} 0%, ${solid} 35%, ${clear} 100%)`;
}

export function ChatScreen() {
  let scroll: ScrollRef | undefined, follow = true, lastHeight = 0, offset = 0, geometry = "", viewport = 0, programmaticToEnd = false;
  // The header floats over the messages: the content starts below it and ends a little above the composer.
  const header = 72, footer = 12;
  const topPad = () => safeTop() + header;
  // Scroll to the content's own end. A markdown reply can report a much taller first measure, and scrollToEnd
  // would keep that stale end, leaving the view far below the messages.
  const end = () => Math.max(0, topPad() + lastHeight + footer - viewport);
  const toEnd = () => { programmaticToEnd = true; if (viewport && lastHeight) scroll?.scrollTo({ y: end(), animated: false }); else scroll?.scrollToEnd({ animated: false }); };
  let anchor: { first?: string; height: number; offset: number } | undefined;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  const opened = m.selected()!;
  const bot = () => m.selected() ?? opened;
  const writable = computed(() => m.connected() && m.canUseBot(bot()));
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
  const messagesById = computed(() => {
    const map = new Map<string, m.Line>();
    for (const line of m.messages()) map.set(line.id, line);
    return map;
  });
  const menuTargetId = signal<string | null>(null);
  const menuTarget = computed(() => {
    const id = menuTargetId();
    return id ? (messagesById().get(id) ?? null) : null;
  });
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
    menuTargetId.set(null);
    menuPreviewHeight.set(0);
    menuCardHeight.set(0);
    menuForceTruncated.set(false);
  };
  const closeMenu = (immediate = false) => {
    ++menuOpening;
    if (!menuTargetId()) return;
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
    menuTargetId.set(line.id);
    const dur = reduceMotion() ? MOBILE_MOTION_MS.reduced : MOBILE_MOTION_MS.menu;
    void menuProgress.timing(1, { duration: dur, easing: CONTINUOUS_EASE });
  };
  const menuLayout = computed(() => {
    const target = menuTarget();
    if (!target) return null;
    const workBadge = resolveMessageWorkBadge(target);
    return computeMessageMenuLayout({
      anchor: menuAnchor(),
      viewportHeight: windowSize().height,
      topInset: safeTop(),
      bottomInset: bottomInset(),
      hasWorkTitle: workBadge !== null,
      ...(workBadge ? { workRole: workBadge.role } : {}),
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
  const sendDraft = () => { m.markCurrentChatRead(); follow = true; void m.submit("send"); };
  const speech = voice.createVoiceInput({
    draft: () => m.page() === "chat" && !locked() ? edit() : null,
    onScreen: () => m.page() === "chat" || m.page() === "detail" ? m.composer() : null,
    canSend: () => m.page() === "chat" && !m.previewEntry() && !m.fileLinkDialog() && lifecycle() === "active" && canSendNow(),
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
    if (m.page() !== "chat" || m.previewEntry() || m.fileLinkDialog() || (lifecycle() !== "active" && recognizing())) untracked(() => speech.leave());
  });
  const clock = () => { const s = Math.floor(speech.elapsed() / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  const timeline = computed(() => buildMobileTimeline(m.messages(), m.attentions()));
  const visibleResults = watchWorkResults({
    bot, scroll: () => scroll, headerHeight: topPad,
    visible: () => lifecycle() === "active" && m.page() === "chat" && !m.previewEntry() && !m.fileLinkDialog() && !menuOpen() && !activityOpen() && !voicePanelVisible(),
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
    m.markCurrentChatRead();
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
    inputRange: [0.05, 0.7],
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
    const dur = reduceMotion() ? MOBILE_MOTION_MS.reduced : MOBILE_MOTION_MS.screen;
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
        void chatStageProgress.timing(0, { duration: MOBILE_MOTION_MS.close, easing: CONTINUOUS_EASE }).then(({ finished }) => {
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
      <View class="absolute inset-0" style={reduceMotion() ? undefined : { opacity: chatBodyOpacity }}
        focusable={false} onTouchStartCapture={() => m.markCurrentChatRead()} onPress={() => m.markCurrentChatRead()} onPressDown={() => m.markCurrentChatRead()}>
      <Scroll class="absolute inset-0" contentStyle={{ paddingTop: topPad(), paddingBottom: footer, paddingLeft: 16 + safeLeft(), paddingRight: 16 + safeRight() }}
        ref={n => { scroll = n; visibleResults.schedule(); }} keyboardDismissMode="on-drag"
        onLayout={e => { viewport = e.bounds.size.height; placeScroll(); visibleResults.schedule(); }}
        testID="mobile-messages"
        onScrollDragStart={() => { programmaticToEnd = false; m.markCurrentChatRead(); }}
        onScroll={e => {
          visibleResults.schedule();
          if (restoreScroll) return;
          const prevOffset = offset;
          offset = e.offset.y; viewport = e.size.height;
          if (lastHeight && offset > end() + 1) { toEnd(); return; }
          const next = `${e.size.width}:${e.size.height}:${e.contentSize.height}`;
          const nearEnd = (lastHeight ? end() : e.contentSize.height - e.size.height) - offset < 64;
          if (next !== geometry) {
            geometry = next;
            if (follow && !nearEnd) toEnd();
          } else if (programmaticToEnd && nearEnd) {
            programmaticToEnd = false;
          } else if (!anchor) {
            programmaticToEnd = false;
            follow = nearEnd;
            if (Math.abs(offset - prevOffset) > 0.5) m.markCurrentChatRead();
          }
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
              replySummary={resolveReplySummary(msg(), messagesById())} selected={menuTargetId() === msg().id}
              resultRef={ref} onLongPress={(line, node, pressY) => { void openMenu(line, node, pressY); }}/>;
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
              accessibilityLabel="Bot 配置" testID="mobile-chat-config" onPress={() => {
                if (reduceMotion()) { m.detailSourceRect.set(null); m.showDetails("configuration"); return; }
                void measureRect(pillRef).then(rect => { m.detailSourceRect.set(rect); m.showDetails("configuration"); });
              }}>
              <Avatar bot={bot()} size={32} mood={m.progress().typing || (bot().runningWorkCount ?? 0) > 0 ? "working" : "awake"}/><Text class="min-w-0 shrink line-clamp-1 text-title font-semibold text-foreground">{bot().name}</Text></Pressable>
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
    <Notice/><View class="shrink-0 gap-2 pt-2" style={{ paddingLeft: 12 + safeLeft(), paddingRight: 12 + safeRight(), paddingBottom: bottomInset() + 12 }} onTouchStartCapture={() => m.markCurrentChatRead()}>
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
            onChange={e => { if (!locked() && !voiceBusy()) { edit()?.setText(e.value); m.markCurrentChatRead(); } }}
            onFocus={() => { follow = true; toEnd(); m.markCurrentChatRead(); }}
            onPressDown={() => m.markCurrentChatRead()}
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
            <StaggerRow index={0} baseDelay={24} stepMs={MOBILE_MOTION_MS.stagger}>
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
            <StaggerRow index={1} baseDelay={24} stepMs={MOBILE_MOTION_MS.stagger}>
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
