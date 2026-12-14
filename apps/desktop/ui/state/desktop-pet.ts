import { effect, lifecycle, signal, untracked } from "nsh";
import { isAvailable as desktopAvailable, Window } from "nsh/desktop";
import { guestViewerMayAnswer } from "../../../../packages/agent/src/wire-values";
import {
  focusDesktopMainWindow,
  getDesktopPetTransport,
  hideDesktopPetWindow,
  probeDesktopPet,
  quitDesktopApp,
  resetDesktopPetPosition,
  sendDesktopPetNotification,
  setMainWindowHideOnClose,
  showDesktopPetWindow,
  startDesktopPetEventLoop,
  updateDesktopPetWindow,
  type DesktopPetTransport,
  type PetBackend,
  type PetBotOption,
  type PetBubbleRenderState,
  type PetCapability,
  type PetDeliveryResult,
  type PetMood,
  type PetNativeWindowEvent,
  type PetNotificationEvent,
  type PetRenderState,
  type PetSavedPosition,
  type PetUnavailableReason,
} from "../services/desktop-pet";
import { bots, currentBot, currentBotId } from "./bots";
import {
  cancelPetVoiceSession,
  connectDesktopVoiceEvents,
  handlePetVoiceCancelZone,
  handlePetVoiceHoldEnd,
  handlePetVoiceHoldStart,
  petVoiceRenderState,
  setPetVoiceFeedbackHandler,
  voicePhase,
} from "./desktop-voice";
import { PetBubbleQueue } from "./pet-bubbles";
import { preferences, setPreference } from "./preferences";
import {
  hydrated,
  rtAccount,
  rtAttentions,
  rtBots,
  rtChatActivity,
  rtTyping,
  rtWorks,
  subscribeRuntimeTransitions,
  type Attention,
  type RuntimeBot,
  type RuntimeTransition,
  type Work,
} from "./runtime";
import {
  closeModal,
  infoTab,
  modal,
  modalCoversChat,
  openBot,
  openModal,
  openWorkDetail,
  requestChatScrollToBottom,
  requestComposerFocus,
  setInfoPanel,
  settingsSection,
} from "./ui";
import { isUnread } from "./unread";
import { excludedOwnership } from "./work-seen";

export type {
  PetBackend,
  PetBotOption,
  PetBubbleRenderState,
  PetCapability,
  PetMood,
  PetRenderState,
  PetSavedPosition,
  PetUnavailableReason,
} from "../services/desktop-pet";

export type PetPauseReason =
  | "manual_hide"
  | "focus_dnd"
  | "fullscreen";

export type PetAvailability =
  | { status: "unavailable"; reason: PetUnavailableReason; detail?: string }
  | { status: "disabled" }
  | { status: "paused"; reason: PetPauseReason; until?: number }
  | { status: "active"; backend: PetBackend };

export interface PetMoodInputs {
  recording?: boolean;
  recognizing?: boolean;
  hasPendingApproval: boolean;
  transientMood: "error" | "celebrate" | null;
  hasWorkingActivity: boolean;
  dnd: boolean;
}

export interface PetBadgeCounts {
  unreadBotCount: number;
  pendingApprovalCount: number;
  unreadBotIds: Set<string>;
  openApprovalAttentionIds: Set<string>;
}

const TRANSIENT_ERROR_MS = 3_000;
const TRANSIENT_CELEBRATE_MS = 2_500;

const availability = signal<PetAvailability>({ status: "disabled" });
const capability = signal<PetCapability>({ supported: false, reason: "native_unavailable" });
const capabilityProbed = signal(false);
const transientMood = signal<"error" | "celebrate" | null>(null);
const bubbleRevision = signal(0);

const bubbleQueue = new PetBubbleQueue();
let stopEventLoop: (() => void) | null = null;
let eventLoopTransport: DesktopPetTransport | null = null;
let stopRuntimeSub: (() => void) | null = null;
let transientTimer: ReturnType<typeof setTimeout> | null = null;
let bubbleExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let connected = false;
let windowShown = false;
let lastHideOnClose: boolean | null = null;
let lastSentStateKey = "";
let syncGeneration = 0;

export function petAvailability(): PetAvailability {
  return availability();
}

export function petCapability(): PetCapability {
  return capability();
}

export function petCapabilityReady(): boolean {
  return capabilityProbed();
}

export function isPetActive(
  state: PetAvailability = availability(),
): state is Extract<PetAvailability, { status: "active" }> {
  return state.status === "active";
}

export function currentPetBubble(): PetBubbleRenderState | undefined {
  bubbleRevision();
  return bubbleQueue.renderState();
}

/**
 * Pure policy: closing the main window hides instead of quitting ONLY when the user enabled the
 * pet AND the pet window is currently active. Default (disabled) and degraded environments keep
 * normal quit-on-close behavior.
 */
export function shouldHideMainWindowOnClose(
  petEnabled: boolean,
  state: PetAvailability,
): boolean {
  return petEnabled && state.status === "active";
}

/**
 * Single priority state machine (design doc 2.5):
 * recording > recognizing > approval > error > celebrate > working > dnd > idle.
 */
export function derivePetMood(inputs: PetMoodInputs): PetMood {
  if (inputs.recording) return "recording";
  if (inputs.recognizing) return "recognizing";
  if (!inputs.dnd && inputs.hasPendingApproval) return "approval";
  if (!inputs.dnd && inputs.transientMood === "error") return "error";
  if (!inputs.dnd && inputs.transientMood === "celebrate") return "celebrate";
  if (inputs.hasWorkingActivity) return "working";
  if (inputs.dnd) return "dnd";
  return "idle";
}

export function petBackendLabel(backend: PetBackend): string {
  switch (backend) {
    case "linux-xwayland":
      return "Linux Xwayland 悬浮模式";
    case "linux-x11":
      return "Linux X11 悬浮模式";
    case "macos-nspanel":
      return "macOS 悬浮面板";
    case "windows-layered":
      return "Windows 透明悬浮层";
  }
}

export function petUnavailableDescription(reason: PetUnavailableReason, detail?: string): string {
  if (detail && detail.trim()) return detail.trim();
  switch (reason) {
    case "wayland_without_xwayland":
      return "纯 Wayland 会话未启用 Xwayland，已自动降级为系统通知";
    case "x11_no_compositor":
      return "当前 X11 会话未运行合成器，已自动降级为系统通知";
    case "unsupported_platform":
      return "当前平台暂不支持桌面宠物，已自动降级为系统通知";
    case "window_init_failed":
      return "宠物窗口初始化或运行异常，已自动降级为系统通知";
    case "native_unavailable":
      return "当前运行环境无原生桌面窗口能力，已自动降级为系统通知";
  }
}

export function petStatusSummary(
  state: PetAvailability = availability(),
  cap: PetCapability = capability(),
): string {
  if (state.status === "active") {
    return `运行中 · ${petBackendLabel(state.backend)}`;
  }
  if (state.status === "paused") {
    if (state.reason === "focus_dnd") return "已暂停 · 专注模式隐藏";
    if (state.reason === "fullscreen") return "已暂停 · 全屏自动隐藏";
    return "已暂停 · 已临时隐藏";
  }
  if (state.status === "unavailable") {
    return `不可用 · ${petUnavailableDescription(state.reason, state.detail)}`;
  }
  if (!cap.supported) {
    return `不可用 · ${petUnavailableDescription(cap.reason, cap.detail)}`;
  }
  return `未开启 · 可用（${petBackendLabel(cap.backend)}）`;
}

function syncHideOnCloseIfChanged(enabled: boolean) {
  if (lastHideOnClose === enabled) return;
  lastHideOnClose = enabled;
  void setMainWindowHideOnClose(enabled);
}

function clearBubbleExpiryTimer() {
  if (bubbleExpiryTimer) {
    clearTimeout(bubbleExpiryTimer);
    bubbleExpiryTimer = null;
  }
}

function scheduleBubbleExpiryTimer(now = Date.now()) {
  clearBubbleExpiryTimer();
  const nextAt = bubbleQueue.nextExpiryAt();
  if (nextAt === null) return;
  const delayMs = Math.max(0, nextAt - now);
  bubbleExpiryTimer = setTimeout(() => {
    bubbleExpiryTimer = null;
    if (bubbleQueue.tick(Date.now())) {
      bubbleRevision.set(untracked(bubbleRevision) + 1);
    }
    scheduleBubbleExpiryTimer();
  }, delayMs);
}

export function setPetAvailability(next: PetAvailability) {
  availability.set(next);
  syncHideOnCloseIfChanged(
    shouldHideMainWindowOnClose(untracked(() => preferences().desktopPetEnabled), next),
  );
}

export function activateDesktopPet(backend: PetBackend) {
  setPetAvailability({ status: "active", backend });
}

export function pauseDesktopPet(reason: PetPauseReason, until?: number) {
  setPetAvailability({
    status: "paused",
    reason,
    ...(until !== undefined ? { until } : {}),
  });
}

export function disableDesktopPet() {
  setPetAvailability({ status: "disabled" });
}

export function markDesktopPetUnavailable(reason: PetUnavailableReason, detail?: string) {
  setPetAvailability({
    status: "unavailable",
    reason,
    ...(detail ? { detail } : {}),
  });
}

/**
 * Circuit-breaker transition when an active/paused pet window fails at runtime.
 * Keeps an explicitly disabled pet disabled so off-by-default users never flip state.
 */
export function reportDesktopPetRuntimeFailure(detail?: string) {
  const current = availability();
  if (current.status === "disabled") return;
  windowShown = false;
  lastSentStateKey = "";
  clearBubbleExpiryTimer();
  bubbleQueue.clear();
  markDesktopPetUnavailable("window_init_failed", detail);
}

export function triggerPetTransientMood(kind: "error" | "celebrate") {
  if (transientTimer) {
    clearTimeout(transientTimer);
    transientTimer = null;
  }
  transientMood.set(kind);
  const duration = kind === "error" ? TRANSIENT_ERROR_MS : TRANSIENT_CELEBRATE_MS;
  transientTimer = setTimeout(() => {
    transientTimer = null;
    transientMood.set(null);
  }, duration);
}

function isApprovalAttentionRecord(attention: Attention): boolean {
  if (attention.state !== "open") return false;
  return (
    attention.kind === "approval" ||
    attention.kind === "external" ||
    attention.remoteRequest?.kind === "approval"
  );
}

export interface PetBadgeBotLike {
  readonly id: string;
  readonly threadId?: string | undefined;
  readonly hidden?: boolean | undefined;
  readonly placement?: RuntimeBot["placement"] | undefined;
  readonly ownershipStatus?: RuntimeBot["ownershipStatus"] | undefined;
  readonly share?: RuntimeBot["share"] | undefined;
}

export interface PetSelectableBotLike extends PetBadgeBotLike {
  readonly name: string;
  readonly color: string;
  readonly pinned?: boolean | undefined;
  readonly pinnedAt?: number | undefined;
  readonly createdAt?: number | undefined;
  readonly lastReplyAt?: number | undefined;
  readonly readOnlyReason?: string | undefined;
}

/**
 * Pure Bot picker list aligned 100% with sidebar ordering (Section 4.2):
 * pinnedBots (oldest pin first), then non-hidden active Bots by recent activity;
 * hidden / excluded-ownership Bots are filtered out; read-only Bots remain visible with `disabledReason`.
 */
export function buildPetBotOptions<T extends PetSelectableBotLike>(
  allBots: readonly T[],
  isBotUnread: (bot: T) => boolean,
): PetBotOption[] {
  const visible = allBots.filter((b) => !b.hidden && !excludedOwnership(b));
  const pinned = visible
    .filter((b) => b.pinned)
    .sort((a, b) => (a.pinnedAt ?? 0) - (b.pinnedAt ?? 0));
  const activityAt = (b: T) => Math.max(b.createdAt ?? 0, b.lastReplyAt ?? 0);
  const others = visible
    .filter((b) => !b.pinned)
    .sort((a, b) => activityAt(b) - activityAt(a));

  return [...pinned, ...others].map((bot) => ({
    id: bot.id,
    name: bot.name,
    color: bot.color,
    unread: isBotUnread(bot),
    ...(bot.readOnlyReason ? { disabledReason: bot.readOnlyReason } : {}),
  }));
}

/**
 * Resolves the pet's independent target Bot (Section 4.3):
 * 1. Explicit persisted `savedTargetBotId` when present and sendable (not read-only).
 * 2. Fallback to the main window's `currentMainBotId` when present and sendable.
 * 3. First sendable Bot in picker order, or first Bot overall if all are read-only.
 */
export function resolvePetTargetBot(
  savedTargetBotId: string,
  currentMainBotId: string,
  options: readonly PetBotOption[],
): PetBotOption | undefined {
  const sendable = (opt: PetBotOption) => !opt.disabledReason;
  const saved = savedTargetBotId.trim();
  if (saved) {
    const match = options.find((opt) => opt.id === saved);
    if (match && sendable(match)) return match;
  }
  const current = currentMainBotId.trim();
  if (current) {
    const match = options.find((opt) => opt.id === current);
    if (match && sendable(match)) return match;
  }
  return options.find(sendable) ?? options[0];
}

export function petBotOptions(): PetBotOption[] {
  return buildPetBotOptions(bots(), isUnread);
}

export function petTargetBot(): PetBotOption | undefined {
  return resolvePetTargetBot(
    preferences().desktopPetTargetBotId,
    currentBot().id,
    petBotOptions(),
  );
}

/**
 * Pure badge computation aligned 100% with sidebar `unread.ts` and mute/approval rules (Section 3.3):
 * - `pendingApprovalCount`: open approval attentions across active, non-hidden bots viewer may answer (pierces per-bot mute).
 * - `unreadBotCount`: active, non-hidden, non-muted bots where `isBotUnread(bot)` is true.
 */
export function computePetBadgeCounts<T extends PetBadgeBotLike>(
  activeBots: readonly T[],
  attentions: readonly Attention[],
  mutedBotIds: ReadonlySet<string>,
  isBotUnread: (bot: T) => boolean,
  accountId?: string,
): PetBadgeCounts {
  const eligibleBots = activeBots.filter((b) => !b.hidden && !excludedOwnership(b));
  const botById = new Map<string, T>(eligibleBots.map((b) => [b.id, b]));
  const botByThreadId = new Map<string, T>();
  for (const b of eligibleBots) {
    if (b.threadId) botByThreadId.set(b.threadId, b);
  }

  const openApprovalAttentionIds = new Set<string>();
  for (const att of attentions) {
    if (!isApprovalAttentionRecord(att)) continue;
    const bot = botById.get(att.botId) ?? botByThreadId.get(att.threadId);
    if (!bot) continue;
    if (bot.share?.role === "guest" && !guestViewerMayAnswer(accountId, att)) continue;
    openApprovalAttentionIds.add(att.id);
  }

  const unreadBotIds = new Set<string>();
  for (const bot of eligibleBots) {
    if (mutedBotIds.has(bot.id)) continue;
    if (isBotUnread(bot)) unreadBotIds.add(bot.id);
  }

  return {
    unreadBotCount: unreadBotIds.size,
    pendingApprovalCount: openApprovalAttentionIds.size,
    unreadBotIds,
    openApprovalAttentionIds,
  };
}

function currentFocusedBotId(): string {
  const active = typeof lifecycle === "function" ? lifecycle() === "active" : true;
  if (!active || modalCoversChat()) return "";
  return currentBotId();
}

function computeCurrentRenderState(now = Date.now()): PetRenderState {
  bubbleRevision();
  const prefs = preferences();
  const dnd = !prefs.desktopNotifications;
  const mutedBotIds = new Set(prefs.mutedNotificationBotIds);
  const uiBots = bots();
  const activeRuntimeBots = rtBots().filter((b: RuntimeBot) => !b.hidden && !excludedOwnership(b));
  const botById = new Map<string, RuntimeBot>(activeRuntimeBots.map((b) => [b.id, b]));
  const accountId = rtAccount()?.accountId;
  const attentions = rtAttentions();

  const badges = computePetBadgeCounts(uiBots, attentions, mutedBotIds, isUnread, accountId);

  // Reconcile queued bubbles against current unread state, open approvals, mute rules, and DND.
  if (
    bubbleQueue.reconcile(
      {
        unreadBotIds: badges.unreadBotIds,
        openApprovalAttentionIds: badges.openApprovalAttentionIds,
        mutedBotIds,
        focusedBotId: currentFocusedBotId(),
        hydrated: hydrated(),
        dnd,
      },
      now,
    )
  ) {
    scheduleBubbleExpiryTimer(now);
  }

  const typing = rtTyping();
  const chatActivity = rtChatActivity();
  const hasWorkingBot = activeRuntimeBots.some((bot) => {
    if (chatActivity && chatActivity[bot.threadId]) return true;
    return Boolean(typing[bot.threadId]);
  });
  const hasWorkingWork = rtWorks().some(
    (work: Work) =>
      work.state === "open" &&
      (work.phase === "queued" || work.phase === "running" || work.phase === "review") &&
      botById.has(work.ownerBotId),
  );

  const curVoicePhase = voicePhase();
  const voice = petVoiceRenderState();
  const mood = derivePetMood({
    recording: curVoicePhase === "starting" || curVoicePhase === "recording",
    recognizing: curVoicePhase === "recognizing",
    hasPendingApproval: badges.pendingApprovalCount > 0,
    transientMood: transientMood(),
    hasWorkingActivity: hasWorkingBot || hasWorkingWork,
    dnd,
  });

  const botOptions = buildPetBotOptions(uiBots, isUnread);
  const target = resolvePetTargetBot(prefs.desktopPetTargetBotId, currentBot().id, botOptions);
  const fallbackColor = target?.color ?? currentBot().color;
  const bubble = bubbleQueue.renderState();
  return {
    mood,
    dnd,
    ...(target ? { targetBotId: target.id, targetBotName: target.name } : {}),
    ...(fallbackColor ? { targetBotColor: fallbackColor } : {}),
    botOptions,
    badgeCount: badges.unreadBotCount,
    approvalBadgeCount: badges.pendingApprovalCount,
    ...(bubble ? { bubble } : {}),
    ...(voice ? { voice } : {}),
  };
}

function renderStateKey(state: PetRenderState): string {
  const b = state.bubble;
  const bubbleKey = b
    ? [
        b.id,
        b.kind,
        b.botId,
        b.botName,
        b.botColor,
        b.badgeLabel ?? "",
        b.body,
        b.count,
        b.moreSummary ?? "",
        b.workId ?? "",
        b.attentionId ?? "",
        b.persistent ? 1 : 0,
      ].join("\u001f")
    : "";
  const optionsKey = (state.botOptions ?? [])
    .map((o) => `${o.id}\u001e${o.name}\u001e${o.color}\u001e${o.unread ? 1 : 0}\u001e${o.disabledReason ?? ""}`)
    .join("\u001d");
  const v = state.voice;
  const voiceKey = v
    ? `${v.phase}\u001f${Math.floor(v.elapsedMs / 250)}\u001f${Math.round(v.level * 20)}\u001f${v.cancelling ? 1 : 0}`
    : "";
  return `${state.mood}|${state.dnd ? 1 : 0}|${state.targetBotId ?? ""}|${state.targetBotName ?? ""}|${state.targetBotColor ?? ""}|${optionsKey}|${state.badgeCount}|${state.approvalBadgeCount}|${bubbleKey}|${voiceKey}`;
}

export function dismissPetBubble(bubbleId?: string) {
  if (!bubbleQueue.dismiss(bubbleId)) return;
  scheduleBubbleExpiryTimer();
  bubbleRevision.set(untracked(bubbleRevision) + 1);
}

export function setPetBubbleHovered(hovered: boolean, now = Date.now()) {
  if (!bubbleQueue.setHovered(hovered, now)) return;
  scheduleBubbleExpiryTimer(now);
}

/**
 * Delivers a routed notification event to the active desktop pet:
 * enqueues it into `PetBubbleQueue` and pushes the merged `PetRenderState`
 * (bubble + badge + mood) to the native pet window.
 */
export async function deliverPetNotification(
  event: PetNotificationEvent,
  now = Date.now(),
): Promise<PetDeliveryResult> {
  const transport = getDesktopPetTransport();
  if (!transport.update) {
    return sendDesktopPetNotification(event);
  }
  const dnd = untracked(() => !preferences().desktopNotifications);
  if (!dnd) {
    const changed = bubbleQueue.enqueue(event, now);
    if (changed) {
      scheduleBubbleExpiryTimer(now);
      bubbleRevision.set(untracked(bubbleRevision) + 1);
    }
  }
  const render = untracked(() => computeCurrentRenderState(now));
  lastSentStateKey = renderStateKey(render);
  const res = await updateDesktopPetWindow(render);
  return {
    delivered: res.ok,
    ...(res.reason ? { reason: res.reason } : {}),
  };
}

/**
 * Click-to-jump handler (Section 3.4):
 * restores/focuses main window, closes blocking modal, opens target Bot (marking read so badge clears),
 * scrolls to bottom for approval/ask/message cards, or opens Activity + WorkDetail for work notifications.
 */
export function handlePetBubbleClick(event: {
  bubbleId: string;
  botId: string;
  workId?: string;
  attentionId?: string;
}) {
  dismissPetBubble(event.bubbleId);
  void focusDesktopMainWindow();
  if (desktopAvailable) {
    try {
      Window.orderFront();
    } catch {}
  }
  if (event.bubbleId.startsWith("voice:settings:")) {
    settingsSection.set("general");
    openModal("settings");
    return;
  }
  const botId = event.botId?.trim();
  if (!botId) return;
  const exists = untracked(() => bots().some((b) => b.id === botId));
  if (!exists) return;
  if (untracked(modal) !== null) closeModal();
  openBot(botId);
  if (event.attentionId) {
    requestChatScrollToBottom();
    return;
  }
  if (event.workId) {
    const hasLocalWork = untracked(() => rtWorks().some((w) => w.id === event.workId));
    infoTab.set("activity");
    setInfoPanel(true);
    if (hasLocalWork) {
      openWorkDetail(event.workId);
    }
    return;
  }
  requestChatScrollToBottom();
}

/**
 * Updates the pet's independent target Bot without switching the main window's active chat
 * or clearing unread state (Section 4.3). Ignores hidden, missing, or read-only Bots.
 */
export function selectPetTargetBot(botId: string): boolean {
  const trimmed = botId.trim();
  if (!trimmed) return false;
  const options = untracked(() => buildPetBotOptions(bots(), isUnread));
  const match = options.find((opt) => opt.id === trimmed);
  if (!match || match.disabledReason) return false;
  setPreference("desktopPetTargetBotId", match.id);
  return true;
}

/**
 * Main-window quick input handler (Section 5.3):
 * focuses/unhides main window, closes blocking modal, switches to the pet's target Bot
 * (marking it read so its unread badge & bubble reconcile naturally), and focuses the native Composer.
 */
export function handlePetQuickInput(event?: {
  botId?: string;
  wasMainHidden?: boolean;
}): string | null {
  void focusDesktopMainWindow();
  if (desktopAvailable) {
    try {
      Window.orderFront();
    } catch {}
  }
  const options = untracked(() => buildPetBotOptions(bots(), isUnread));
  const requestedId = event?.botId?.trim() ?? "";
  const explicit = requestedId ? options.find((opt) => opt.id === requestedId && !opt.disabledReason) : undefined;
  const target =
    explicit ??
    resolvePetTargetBot(
      untracked(() => preferences().desktopPetTargetBotId),
      untracked(() => currentBot().id),
      options,
    );
  if (!target) return null;
  if (untracked(modal) !== null) closeModal();
  openBot(target.id);
  requestComposerFocus({ returnToHidden: event?.wasMainHidden === true });
  requestChatScrollToBottom();
  return target.id;
}

/**
 * Enqueues a low-priority voice feedback bubble (unconfigured hint, recorder/ASR error,
 * or sent receipt) without ever preempting an active business or approval notification bubble.
 */
export function showPetVoiceToast(
  bot: { id: string; name: string; color: string },
  message: string,
  options?: { idPrefix?: string; ttlMs?: number; badgeLabel?: string },
  now = Date.now(),
) {
  if (bubbleQueue.enqueueVoiceToast(bot, message, now, options)) {
    scheduleBubbleExpiryTimer(now);
    bubbleRevision.set(untracked(bubbleRevision) + 1);
  }
}

setPetVoiceFeedbackHandler((bot, message, options) => {
  showPetVoiceToast(bot, message, options);
});

export function handleDesktopPetWindowEvent(event: PetNativeWindowEvent) {
  if (event.type === "window_lost") {
    cancelPetVoiceSession();
    reportDesktopPetRuntimeFailure(event.reason ?? "window_lost");
    return;
  }
  if (event.type === "position_changed") {
    setPreference("desktopPetPosition", event.position);
    return;
  }
  if (event.type === "pet_double_clicked") {
    void focusDesktopMainWindow();
    return;
  }
  if (event.type === "bubble_clicked") {
    handlePetBubbleClick(event);
    return;
  }
  if (event.type === "bubble_dismissed") {
    dismissPetBubble(event.bubbleId);
    return;
  }
  if (event.type === "bubble_hover_changed") {
    setPetBubbleHovered(event.hovered);
    return;
  }
  if (event.type === "target_bot_selected") {
    selectPetTargetBot(event.botId);
    return;
  }
  if (event.type === "quick_input_requested") {
    handlePetQuickInput(event);
    return;
  }
  if (event.type === "voice_hold_start") {
    void handlePetVoiceHoldStart(event.botId);
    return;
  }
  if (event.type === "voice_hold_cancel_zone") {
    handlePetVoiceCancelZone(event.cancelling);
    return;
  }
  if (event.type === "voice_hold_end") {
    void handlePetVoiceHoldEnd(event.cancelled);
    return;
  }
  if (event.type === "context_action") {
    if (event.action === "show_main") {
      void focusDesktopMainWindow();
    } else if (event.action === "open_settings") {
      void focusDesktopMainWindow();
      settingsSection.set("general");
      openModal("settings");
    } else if (event.action === "quit") {
      void quitDesktopApp();
    }
  }
}

export function connectDesktopPetEvents(): () => void {
  const current = getDesktopPetTransport();
  if (!stopEventLoop || eventLoopTransport !== current) {
    stopEventLoop?.();
    eventLoopTransport = current;
    stopEventLoop = startDesktopPetEventLoop(handleDesktopPetWindowEvent);
  }
  return () => {
    stopEventLoop?.();
    stopEventLoop = null;
    eventLoopTransport = null;
  };
}

export async function refreshDesktopPetCapability(): Promise<PetCapability> {
  const cap = await probeDesktopPet();
  capability.set(cap);
  capabilityProbed.set(true);
  return cap;
}

export async function resetDesktopPetLocation(): Promise<PetSavedPosition | null> {
  const next = await resetDesktopPetPosition();
  if (next) {
    setPreference("desktopPetPosition", next);
  }
  return next;
}

function handleRuntimeTransitionForMood(transition: RuntimeTransition) {
  if (transition.kind === "work.updated" && transition.work.state === "ended") {
    if (transition.work.outcome === "failed") {
      triggerPetTransientMood("error");
    } else if (transition.work.outcome === "done") {
      triggerPetTransientMood("celebrate");
    }
  }
}

/**
 * Syncs the native floating pet window with user preferences, environment capability,
 * unread/approval badges, notification bubbles, and global runtime mood/activity signals.
 */
export function connectDesktopPet() {
  if (connected) return;
  connected = true;
  connectDesktopPetEvents();
  connectDesktopVoiceEvents();
  stopRuntimeSub?.();
  stopRuntimeSub = subscribeRuntimeTransitions(handleRuntimeTransitionForMood);
  void refreshDesktopPetCapability();

  // Sync window visibility & availability whenever capability or user toggle changes.
  effect(() => {
    const ready = capabilityProbed();
    const cap = capability();
    const enabled = preferences().desktopPetEnabled;
    if (!ready) return;

    const gen = ++syncGeneration;
    if (!enabled) {
      lastSentStateKey = "";
      clearBubbleExpiryTimer();
      bubbleQueue.clear();
      if (windowShown) {
        windowShown = false;
        void hideDesktopPetWindow();
      }
      disableDesktopPet();
      return;
    }

    if (!cap.supported) {
      lastSentStateKey = "";
      clearBubbleExpiryTimer();
      bubbleQueue.clear();
      if (windowShown) {
        windowShown = false;
        void hideDesktopPetWindow();
      }
      markDesktopPetUnavailable(cap.reason, cap.detail);
      return;
    }

    const initialRender = untracked(computeCurrentRenderState);
    const savedPos = untracked(() => preferences().desktopPetPosition);
    void showDesktopPetWindow(initialRender, savedPos).then((res) => {
      if (gen !== syncGeneration) return;
      if (res.ok) {
        windowShown = true;
        lastSentStateKey = renderStateKey(initialRender);
        activateDesktopPet(cap.backend);
      } else {
        windowShown = false;
        lastSentStateKey = "";
        markDesktopPetUnavailable(
          (res.reason as PetUnavailableReason | undefined) ?? "window_init_failed",
          res.detail,
        );
      }
    });
  });

  // Push deduped mood/DND/target-bot/badge/bubble updates while pet window is active.
  effect(() => {
    const state = availability();
    if (state.status !== "active") return;
    const render = computeCurrentRenderState();
    const key = renderStateKey(render);
    if (key === lastSentStateKey) return;
    lastSentStateKey = key;
    void updateDesktopPetWindow(render).then((res) => {
      if (!res.ok && untracked(availability).status === "active") {
        reportDesktopPetRuntimeFailure(res.detail ?? res.reason ?? "update_failed");
      }
    });
  });
}

export function resetDesktopPetState() {
  stopEventLoop?.();
  stopEventLoop = null;
  eventLoopTransport = null;
  stopRuntimeSub?.();
  stopRuntimeSub = null;
  if (transientTimer) {
    clearTimeout(transientTimer);
    transientTimer = null;
  }
  clearBubbleExpiryTimer();
  bubbleQueue.clear();
  connected = false;
  windowShown = false;
  lastHideOnClose = null;
  lastSentStateKey = "";
  syncGeneration += 1;
  transientMood.set(null);
  bubbleRevision.set(0);
  capability.set({ supported: false, reason: "native_unavailable" });
  capabilityProbed.set(false);
  availability.set({ status: "disabled" });
}
