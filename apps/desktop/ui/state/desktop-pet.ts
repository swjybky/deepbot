import { computed, effect, lifecycle, signal, untracked } from "nsh";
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
  setDesktopPetFullscreenWatch,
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
  type PetWorkItem,
  type PetWorkOverviewKind,
  type PetWorkStatusState,
} from "../services/desktop-pet";
import { avatarShapes, type AvatarShape } from "../theme/avatar";
import { bots, currentBotId } from "./bots";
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
import {
  PetBubbleQueue,
  PetTaskReminderController,
  isTaskReminderBubbleId,
} from "./pet-bubbles";
import {
  FOCUS_DND_ALWAYS,
  clearFocusDnd,
  formatFocusDndRemaining,
  isFocusDndActive,
  preferences,
  setPreference,
} from "./preferences";
import {
  hasCurrentSnapshot,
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
import { workOverview, type WorkOverviewRow } from "./work-overview";
import { excludedOwnership, markAllDoneWorksSeen, markDoneWorksSeen, unseenDoneWorkIds } from "./work-seen";

export type {
  PetBackend,
  PetBotOption,
  PetBubbleRenderState,
  PetCapability,
  PetMood,
  PetRenderState,
  PetSavedPosition,
  PetUnavailableReason,
  PetWorkItem,
  PetWorkOverviewKind,
  PetWorkStatusState,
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

export interface PetAvailabilityInputs {
  enabled: boolean;
  capability: PetCapability;
  runtimeFailure?: { reason: PetUnavailableReason; detail?: string } | null;
  focusDndActive: boolean;
  focusDndUntil?: number | null;
  hideOnFullscreen: boolean;
  fullscreenActive: boolean;
  manualHide: { active: boolean; until?: number };
}

export interface PetFullscreenWatchInputs {
  enabled: boolean;
  hideOnFullscreen: boolean;
  capabilitySupported: boolean;
  hasRuntimeFailure: boolean;
  focusDndActive: boolean;
  manualHideActive: boolean;
}

const TRANSIENT_ERROR_MS = 3_000;
const TRANSIENT_CELEBRATE_MS = 2_500;
const MANUAL_HIDE_30M_MS = 30 * 60_000;
const MANUAL_HIDE_1H_MS = 60 * 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_000;

const availability = signal<PetAvailability>({ status: "disabled" });
const capability = signal<PetCapability>({ supported: false, reason: "native_unavailable" });
const capabilityProbed = signal(false);
const transientMood = signal<"error" | "celebrate" | null>(null);
const bubbleRevision = signal(0);
const taskReminderRevision = signal(0);
const workPanelOpen = signal(false);
const fullscreenActive = signal(false);
const manualHideState = signal<{ active: boolean; until?: number }>({ active: false });
const runtimeFailure = signal<{ reason: PetUnavailableReason; detail?: string } | null>(null);
const focusDndRevision = signal(0);

const bubbleQueue = new PetBubbleQueue();
const taskReminder = new PetTaskReminderController();
let stopEventLoop: (() => void) | null = null;
let eventLoopTransport: DesktopPetTransport | null = null;
let stopRuntimeSub: (() => void) | null = null;
let transientTimer: ReturnType<typeof setTimeout> | null = null;
let bubbleExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let taskReminderTimer: ReturnType<typeof setTimeout> | null = null;
let focusDndTimer: ReturnType<typeof setTimeout> | null = null;
let manualHideTimer: ReturnType<typeof setTimeout> | null = null;
let connected = false;
let windowShown = false;
let lastHideOnClose: boolean | null = null;
let lastFullscreenWatch: boolean | null = null;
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

export function currentPetBubbles(): PetBubbleRenderState[] {
  bubbleRevision();
  return bubbleQueue.renderStack().bubbles;
}

export function currentPetBubbleOverflow(): { count: number; summary?: string } {
  bubbleRevision();
  const stack = bubbleQueue.renderStack();
  return {
    count: stack.overflowCount,
    ...(stack.overflowSummary ? { summary: stack.overflowSummary } : {}),
  };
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
 * Pure pet availability resolver (design doc 1.3 & 7.3):
 * combines user enable toggle, host capability, runtime circuit breaker,
 * Focus DND, manual temporary hide, and fullscreen auto-hide.
 */
export function resolveDesiredPetAvailability(inputs: PetAvailabilityInputs): PetAvailability {
  if (!inputs.enabled) return { status: "disabled" };
  if (!inputs.capability.supported) {
    return {
      status: "unavailable",
      reason: inputs.capability.reason,
      ...(inputs.capability.detail ? { detail: inputs.capability.detail } : {}),
    };
  }
  if (inputs.runtimeFailure) {
    return {
      status: "unavailable",
      reason: inputs.runtimeFailure.reason,
      ...(inputs.runtimeFailure.detail ? { detail: inputs.runtimeFailure.detail } : {}),
    };
  }
  if (inputs.focusDndActive && inputs.hideOnFullscreen) {
    return {
      status: "paused",
      reason: "focus_dnd",
      ...(typeof inputs.focusDndUntil === "number" && inputs.focusDndUntil > 0
        ? { until: inputs.focusDndUntil }
        : {}),
    };
  }
  if (inputs.manualHide.active) {
    return {
      status: "paused",
      reason: "manual_hide",
      ...(inputs.manualHide.until !== undefined ? { until: inputs.manualHide.until } : {}),
    };
  }
  if (inputs.fullscreenActive && inputs.hideOnFullscreen) {
    return { status: "paused", reason: "fullscreen" };
  }
  return { status: "active", backend: inputs.capability.backend };
}

/** Pure policy: keep native fullscreen watcher running only while pet can enter/exit fullscreen pause. */
export function shouldWatchDesktopFullscreen(inputs: PetFullscreenWatchInputs): boolean {
  return (
    inputs.enabled &&
    inputs.hideOnFullscreen &&
    inputs.capabilitySupported &&
    !inputs.hasRuntimeFailure &&
    !inputs.focusDndActive &&
    !inputs.manualHideActive
  );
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
  now = Date.now(),
): string {
  if (state.status === "active") {
    return `运行中 · ${petBackendLabel(state.backend)}`;
  }
  if (state.status === "paused") {
    if (state.reason === "focus_dnd") {
      const rem = state.until ? formatFocusDndRemaining(state.until, now) : "";
      return rem ? `已暂停 · 专注模式隐藏（${rem}）` : "已暂停 · 专注模式隐藏";
    }
    if (state.reason === "fullscreen") return "已暂停 · 全屏自动隐藏";
    if (state.until && state.until > now) {
      const mins = Math.max(1, Math.ceil((state.until - now) / 60_000));
      return `已暂停 · 已临时隐藏（剩余约 ${mins} 分钟）`;
    }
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

function syncFullscreenWatchIfChanged(enabled: boolean) {
  if (lastFullscreenWatch === null && !enabled) {
    lastFullscreenWatch = false;
    return;
  }
  if (lastFullscreenWatch === enabled) return;
  lastFullscreenWatch = enabled;
  void setDesktopPetFullscreenWatch(enabled);
}

function clearFocusDndTimer() {
  if (focusDndTimer) {
    clearTimeout(focusDndTimer);
    focusDndTimer = null;
  }
}

function clearManualHideTimer() {
  if (manualHideTimer) {
    clearTimeout(manualHideTimer);
    manualHideTimer = null;
  }
}

function scheduleManualHideExpiry(until: number) {
  clearManualHideTimer();
  const remaining = until - Date.now();
  if (remaining <= 0) {
    manualHideState.set({ active: false });
    return;
  }
  manualHideTimer = setTimeout(() => {
    manualHideTimer = null;
    if (Date.now() >= until) {
      manualHideState.set({ active: false });
    } else {
      scheduleManualHideExpiry(until);
    }
  }, Math.min(remaining, MAX_TIMER_DELAY_MS));
}

function scheduleFocusDndExpiry(until: number | null) {
  clearFocusDndTimer();
  if (until === null || until === FOCUS_DND_ALWAYS || !Number.isFinite(until)) return;
  const remaining = until - Date.now();
  if (remaining <= 0) {
    clearFocusDnd();
    focusDndRevision.set(untracked(focusDndRevision) + 1);
    return;
  }
  focusDndTimer = setTimeout(() => {
    focusDndTimer = null;
    if (Date.now() >= until) {
      clearFocusDnd();
      focusDndRevision.set(untracked(focusDndRevision) + 1);
    } else {
      scheduleFocusDndExpiry(until);
    }
  }, Math.min(remaining, MAX_TIMER_DELAY_MS));
}

export function pauseDesktopPetTemporarily(durationMs?: number, now = Date.now()) {
  cancelPetVoiceSession();
  const until =
    typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
      ? now + durationMs
      : undefined;
  manualHideState.set(until !== undefined ? { active: true, until } : { active: true });
  if (until !== undefined) {
    scheduleManualHideExpiry(until);
  } else {
    clearManualHideTimer();
  }
  if (!connected) {
    pauseDesktopPet("manual_hide", until);
  }
}

export function resumeDesktopPet() {
  clearManualHideTimer();
  manualHideState.set({ active: false });
  if (!connected) {
    const cap = untracked(capability);
    if (untracked(() => preferences().desktopPetEnabled) && cap.supported) {
      activateDesktopPet(cap.backend);
    }
  }
}

export function isDesktopFullscreenActive(): boolean {
  return fullscreenActive();
}

function clearBubbleExpiryTimer() {
  if (bubbleExpiryTimer) {
    clearTimeout(bubbleExpiryTimer);
    bubbleExpiryTimer = null;
  }
}

function clearTaskReminderTimer() {
  if (taskReminderTimer) {
    clearTimeout(taskReminderTimer);
    taskReminderTimer = null;
  }
}

function scheduleTaskReminderTimer(now = Date.now()) {
  clearTaskReminderTimer();
  const nextAt = taskReminder.nextTickAt();
  if (nextAt === null) return;
  const delayMs = Math.max(0, Math.min(nextAt - now, MAX_TIMER_DELAY_MS));
  taskReminderTimer = setTimeout(() => {
    taskReminderTimer = null;
    const tickNow = Date.now();
    if (taskReminder.tick(tickNow)) {
      taskReminderRevision.set(untracked(taskReminderRevision) + 1);
    }
    scheduleTaskReminderTimer(tickNow);
  }, delayMs);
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
  clearTaskReminderTimer();
  bubbleQueue.clear();
  taskReminder.clear();
  workPanelOpen.set(false);
  runtimeFailure.set({ reason: "window_init_failed", ...(detail ? { detail } : {}) });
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

const petAvatars = new Map<string, AvatarShape>(avatarShapes.map((shape) => [shape.id, shape]));

export interface PetSelectableBotLike extends PetBadgeBotLike {
  readonly name: string;
  readonly color: string;
  readonly shape?: string | undefined;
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
  shapeFor: (bot: T) => string | undefined = (bot) => bot.shape,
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
    avatar: petAvatars.get(shapeFor(bot) ?? "") ?? null,
    unread: isBotUnread(bot),
    ...(bot.readOnlyReason ? { disabledReason: bot.readOnlyReason } : {}),
  }));
}

export function resolvePetTargetBot(
  savedTargetBotId: string,
  options: readonly PetBotOption[],
): PetBotOption | undefined {
  const saved = savedTargetBotId.trim();
  return options.find((opt) => opt.id === saved && !opt.disabledReason)
    ?? options.find((opt) => !opt.disabledReason);
}

export const petBotOptions = computed(() => {
  // The sidebar substitutes a flower for unknown shapes. The pet keeps its classic silhouette.
  const rawShapes = new Map(rtBots().map((bot) => [bot.id, bot.shape]));
  return buildPetBotOptions(bots(), isUnread, (bot) => rawShapes.get(bot.id));
});

export function petTargetBot(requestedId?: string): PetBotOption | undefined {
  const options = petBotOptions();
  const requested = requestedId?.trim();
  return options.find((opt) => opt.id === requested)
    ?? resolvePetTargetBot(preferences().desktopPetTargetBotId, options);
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

const MAX_PET_WORK_ITEMS = 50;

function compactWorkText(raw: string | undefined, maxChars: number): string {
  const cleaned = (raw ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

/**
 * Pure task list builder for the desktop pet's floating "进行中" & "已完成未看" popups.
 * Aligns 100% with `workOverview()` visibility/ownership rules and `unseenDoneWorkIds()`.
 */
export function buildPetWorkItems(
  overview: { available: boolean; running: readonly WorkOverviewRow[]; done: readonly WorkOverviewRow[] },
  works: readonly Work[],
  unseenIdsForBot: (botId: string) => ReadonlyMap<string, number>,
): { runningItems: PetWorkItem[]; unseenItems: PetWorkItem[] } {
  if (!overview.available) return { runningItems: [], unseenItems: [] };

  const workById = new Map<string, Work>();
  const localRunningByBot = new Map<string, Work[]>();
  for (const work of works) {
    workById.set(work.id, work);
    if (work.state === "open" && work.phase === "running") {
      const list = localRunningByBot.get(work.ownerBotId) ?? [];
      list.push(work);
      localRunningByBot.set(work.ownerBotId, list);
    }
  }

  const runningEntries: { item: PetWorkItem; sortAt: number }[] = [];
  for (const row of overview.running) {
    const localWorks = localRunningByBot.get(row.id) ?? [];
    if (localWorks.length > 0) {
      for (const work of localWorks) {
        const title = compactWorkText(work.title, 48) || compactWorkText(work.goal, 48) || "后台任务";
        const progress = compactWorkText(work.progress, 48);
        const subtitle = row.hostLabel
          ? (progress && progress !== title ? `${row.hostLabel} · ${progress}` : row.hostLabel)
          : (progress && progress !== title ? progress : undefined);
        runningEntries.push({
          sortAt: work.updatedAt || work.createdAt || 0,
          item: {
            id: work.id,
            workId: work.id,
            botId: row.id,
            botName: row.name,
            botColor: row.color,
            title,
            ...(subtitle ? { subtitle } : {}),
          },
        });
      }
    } else if (row.count > 0) {
      runningEntries.push({
        sortAt: row.createdAt || 0,
        item: {
          id: `remote-running:${row.id}`,
          botId: row.id,
          botName: row.name,
          botColor: row.color,
          title: `正在进行 ${row.count} 个任务`,
          ...(row.hostLabel ? { subtitle: row.hostLabel } : {}),
        },
      });
    }
  }
  runningEntries.sort((a, b) => b.sortAt - a.sortAt || (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0));

  const unseenEntries: { item: PetWorkItem; sortAt: number }[] = [];
  for (const row of overview.done) {
    if (row.unseen <= 0) continue;
    const unseenMap = unseenIdsForBot(row.id);
    for (const [workId, at] of unseenMap) {
      const work = workById.get(workId);
      const title = compactWorkText(work?.title, 48) || compactWorkText(work?.goal, 48) || "已完成任务";
      const subtitle = row.hostLabel || undefined;
      unseenEntries.push({
        sortAt: work?.updatedAt || at || 0,
        item: {
          id: workId,
          workId,
          botId: row.id,
          botName: row.name,
          botColor: row.color,
          title,
          ...(subtitle ? { subtitle } : {}),
        },
      });
    }
  }
  unseenEntries.sort((a, b) => b.sortAt - a.sortAt || (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0));

  return {
    runningItems: runningEntries.slice(0, MAX_PET_WORK_ITEMS).map((e) => e.item),
    unseenItems: unseenEntries.slice(0, MAX_PET_WORK_ITEMS).map((e) => e.item),
  };
}

function currentFocusedBotId(): string {
  const active = typeof lifecycle === "function" ? lifecycle() === "active" : true;
  if (!active || modalCoversChat()) return "";
  return currentBotId();
}

function computeCurrentRenderState(now = Date.now()): PetRenderState {
  bubbleRevision();
  taskReminderRevision();
  focusDndRevision();
  const prefs = preferences();
  const dnd = !prefs.desktopNotifications || isFocusDndActive(prefs.focusDndUntil, now);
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
  const works = rtWorks();
  const hasWorkingWork = works.some(
    (work: Work) =>
      work.state === "open" &&
      (work.phase === "queued" || work.phase === "running" || work.phase === "review") &&
      botById.has(work.ownerBotId),
  );

  const curVoicePhase = voicePhase();
  const voice = petVoiceRenderState();
  const mood = derivePetMood({
    recording: Boolean(voice && (voice.phase === "starting" || voice.phase === "recording")),
    recognizing: curVoicePhase === "recognizing",
    hasPendingApproval: badges.pendingApprovalCount > 0,
    transientMood: transientMood(),
    hasWorkingActivity: hasWorkingBot || hasWorkingWork,
    dnd,
  });

  const overview = workOverview();
  const { runningItems, unseenItems } = buildPetWorkItems(overview, works, unseenDoneWorkIds);
  const workStatus: PetWorkStatusState = {
    available: overview.available,
    runningCount: overview.runningTotal,
    unseenCount: overview.unseenTotal,
    runningItems,
    unseenItems,
  };
  const botOptions = petBotOptions();
  const target = petTargetBot();
  const bubbleStack = bubbleQueue.renderStack();

  const isActivePet = untracked(availability).status === "active";
  const panelOpen = workPanelOpen();
  taskReminder.sync(
    {
      active: isActivePet,
      dnd,
      suppressed: bubbleStack.bubbles.length > 0 || Boolean(voice) || panelOpen,
      runningCount: workStatus.runningCount,
      unseenCount: workStatus.unseenCount,
    },
    now,
  );
  scheduleTaskReminderTimer(now);

  const reminderBubble = bubbleStack.bubbles.length === 0 ? taskReminder.renderBubble() : undefined;
  const effectiveBubbles =
    bubbleStack.bubbles.length > 0
      ? bubbleStack.bubbles
      : reminderBubble
        ? [reminderBubble]
        : [];

  return {
    mood,
    dnd,
    ...(target ? { targetBotId: target.id, targetBotName: target.name, targetBotColor: target.color } : {}),
    botOptions,
    badgeCount: badges.unreadBotCount,
    approvalBadgeCount: badges.pendingApprovalCount,
    workStatus,
    ...(effectiveBubbles.length > 0 ? { bubbles: effectiveBubbles } : {}),
    ...(bubbleStack.overflowCount > 0 ? { bubbleOverflowCount: bubbleStack.overflowCount } : {}),
    ...(bubbleStack.overflowSummary ? { bubbleOverflowSummary: bubbleStack.overflowSummary } : {}),
    ...(voice ? { voice } : {}),
  };
}

function renderStateKey(state: PetRenderState): string {
  const bubbleKey = (state.bubbles ?? [])
    .map((b) =>
      [
        b.id,
        b.kind,
        b.botId,
        b.botName,
        b.botColor,
        b.badgeLabel ?? "",
        b.body,
        b.fullBody ?? "",
        b.count,
        b.moreSummary ?? "",
        b.workId ?? "",
        b.attentionId ?? "",
        b.persistent ? 1 : 0,
      ].join("\u001f"),
    )
    .join("\u001e");
  const overflowKey = `${state.bubbleOverflowCount ?? 0}:${state.bubbleOverflowSummary ?? ""}`;
  const optionsKey = (state.botOptions ?? [])
    .map((o) => `${o.id}\u001e${o.name}\u001e${o.color}\u001e${o.avatar?.id ?? ""}\u001e${o.unread ? 1 : 0}\u001e${o.disabledReason ?? ""}`)
    .join("\u001d");
  const v = state.voice;
  const voiceKey = v
    ? `${v.phase}\u001f${Math.floor(v.elapsedMs / 250)}\u001f${Math.round(v.level * 20)}\u001f${v.cancelling ? 1 : 0}`
    : "";
  const ws = state.workStatus;
  const workItemKey = (items?: readonly PetWorkItem[]) =>
    (items ?? [])
      .map((item) => `${item.id}\u001f${item.workId ?? ""}\u001f${item.botId}\u001f${item.botName}\u001f${item.botColor}\u001f${item.title}\u001f${item.subtitle ?? ""}`)
      .join("\u001e");
  const workKey = ws
    ? `${ws.available ? 1 : 0}:${ws.runningCount}:${ws.unseenCount}:${workItemKey(ws.runningItems)}|${workItemKey(ws.unseenItems)}`
    : "";
  return `${state.mood}|${state.dnd ? 1 : 0}|${state.targetBotId ?? ""}|${state.targetBotName ?? ""}|${state.targetBotColor ?? ""}|${optionsKey}|${state.badgeCount}|${state.approvalBadgeCount}|${workKey}|${overflowKey}|${bubbleKey}|${voiceKey}`;
}

export function dismissPetBubble(bubbleId?: string, now = Date.now()) {
  if (bubbleId && isTaskReminderBubbleId(bubbleId)) {
    if (!taskReminder.dismiss(bubbleId, now)) return;
    scheduleTaskReminderTimer(now);
    taskReminderRevision.set(untracked(taskReminderRevision) + 1);
    return;
  }
  const dismissedReminder = !bubbleId && taskReminder.dismiss(undefined, now);
  if (dismissedReminder) {
    scheduleTaskReminderTimer(now);
    taskReminderRevision.set(untracked(taskReminderRevision) + 1);
  }
  if (!bubbleQueue.dismiss(bubbleId, now)) return;
  scheduleBubbleExpiryTimer(now);
  bubbleRevision.set(untracked(bubbleRevision) + 1);
}

export function setPetBubbleHovered(hovered: boolean, now = Date.now(), bubbleId?: string) {
  if (bubbleId && isTaskReminderBubbleId(bubbleId)) {
    if (!taskReminder.setHovered(hovered, now, bubbleId)) return;
    scheduleTaskReminderTimer(now);
    return;
  }
  if (!bubbleId && taskReminder.setHovered(hovered, now)) {
    scheduleTaskReminderTimer(now);
  }
  if (!bubbleQueue.setHovered(hovered, now, bubbleId)) return;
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
  const dnd = untracked(() => !preferences().desktopNotifications || isFocusDndActive(preferences().focusDndUntil, now));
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

function bringMainWindowToFront() {
  void focusDesktopMainWindow();
  // On Linux Wayland+Xwayland, native `focusMainWindow()` broadcasts an X11 startup notification
  // and activates the main Wayland window via `set_startup_id`; calling `Window.orderFront()` here
  // would emit a redundant `_TIME0` present on Wayland that can override that activation token.
  const avail = untracked(availability);
  const handledByLinuxNative = avail.status === "active" && avail.backend.startsWith("linux-");
  if (desktopAvailable && !handledByLinuxNative) {
    try {
      Window.orderFront();
    } catch {}
  }
}

/**
 * Shared notification click-to-chat navigation used by both desktop pet bubbles and OS notifications:
 * restores/focuses the main window, closes any covering modal (such as settings or work detail),
 * switches directly to the notifying Bot's chat thread (marking it read), and scrolls to bottom.
 */
export function openBotChatFromNotification(botId?: string | null): boolean {
  bringMainWindowToFront();
  const targetId = botId?.trim();
  if (!targetId) return false;
  const exists = untracked(() => bots().some((b) => b.id === targetId));
  if (!exists) return false;
  if (untracked(modal) !== null) closeModal();
  openBot(targetId);
  requestChatScrollToBottom();
  return true;
}

/**
 * Click-to-jump handler for desktop pet notification bubbles:
 * voice settings hints jump to General Settings; all Bot notifications (including work completions
 * and approvals) focus the main window and land directly on the Bot's chat page.
 */
export function handlePetBubbleClick(event: {
  bubbleId: string;
  botId: string;
  workId?: string;
  attentionId?: string;
}) {
  dismissPetBubble(event.bubbleId);
  if (isTaskReminderBubbleId(event.bubbleId)) {
    return;
  }
  if (event.bubbleId.startsWith("voice:settings:")) {
    bringMainWindowToFront();
    settingsSection.set("general");
    openModal("settings");
    return;
  }
  openBotChatFromNotification(event.botId);
}

/**
 * Updates the pet's independent target Bot without switching the main window's active chat
 * or clearing unread state (Section 4.3). Ignores hidden, missing, or read-only Bots.
 */
export function selectPetTargetBot(botId: string): boolean {
  const trimmed = botId.trim();
  if (!trimmed) return false;
  const options = untracked(petBotOptions);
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
  bringMainWindowToFront();
  const target = untracked(() => petTargetBot(event?.botId));
  if (!target || target.disabledReason) return null;
  if (untracked(modal) !== null) closeModal();
  openBot(target.id);
  requestComposerFocus({ returnToHidden: event?.wasMainHidden === true });
  requestChatScrollToBottom();
  return target.id;
}

/**
 * Click handler for one concrete task row inside the pet-side "进行中" / "已完成未看" task list:
 * brings the main window to front, closes any covering modal, marks an unseen item seen,
 * switches to the owning Bot, and opens that specific local work's detail dialog when available.
 */
export function handlePetWorkItemClick(event: {
  kind: PetWorkOverviewKind;
  botId: string;
  workId?: string;
}): boolean {
  workPanelOpen.set(false);
  bringMainWindowToFront();
  const targetBotId = event.botId.trim();
  if (!targetBotId) return false;
  const exists = untracked(() => bots().some((b) => b.id === targetBotId));
  if (!exists) return false;
  const targetWorkId = event.workId?.trim();
  if (event.kind === "unseen" && targetWorkId) {
    markDoneWorksSeen(targetBotId, new Set([targetWorkId]));
  }
  if (untracked(modal) !== null) closeModal();
  const hasLocalWork = Boolean(
    targetWorkId && untracked(() => rtWorks().some((w) => w.id === targetWorkId)),
  );
  openBot(targetBotId, hasLocalWork ? undefined : event.kind === "running" ? "running" : "done");
  requestChatScrollToBottom();
  if (hasLocalWork && targetWorkId) {
    setInfoPanel(true);
    openWorkDetail(targetWorkId);
  }
  return true;
}

/** Dismisses one unseen completed work directly from the pet's task list without focusing the main window. */
export function handlePetWorkUnseenDismiss(event: { botId: string; workId: string }): void {
  const botId = event.botId.trim();
  const workId = event.workId.trim();
  if (!botId || !workId) return;
  markDoneWorksSeen(botId, new Set([workId]));
}

/** Clears every unseen completed work directly from the pet's task list without focusing the main window. */
export function handlePetWorkUnseenClearAll(): number {
  return markAllDoneWorksSeen();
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
  if (event.type === "fullscreen_changed") {
    fullscreenActive.set(event.active);
    if (event.active && untracked(() => preferences().desktopPetHideOnFullscreen)) {
      cancelPetVoiceSession();
    }
    return;
  }
  if (event.type === "pet_double_clicked") {
    bringMainWindowToFront();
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
    setPetBubbleHovered(event.hovered, Date.now(), event.bubbleId);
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
    void handlePetVoiceHoldStart(untracked(() => petTargetBot(event.botId)));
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
  if (event.type === "work_panel_changed") {
    workPanelOpen.set(event.open);
    return;
  }
  if (event.type === "work_item_clicked") {
    handlePetWorkItemClick(event);
    return;
  }
  if (event.type === "work_unseen_dismissed") {
    handlePetWorkUnseenDismiss(event);
    return;
  }
  if (event.type === "work_unseen_clear_all") {
    handlePetWorkUnseenClearAll();
    return;
  }
  if (event.type === "context_action") {
    if (event.action === "show_main") {
      bringMainWindowToFront();
    } else if (event.action === "pause_30m") {
      pauseDesktopPetTemporarily(MANUAL_HIDE_30M_MS);
    } else if (event.action === "pause_1h") {
      pauseDesktopPetTemporarily(MANUAL_HIDE_1H_MS);
    } else if (event.action === "pause_manual") {
      pauseDesktopPetTemporarily();
    } else if (event.action === "open_settings") {
      bringMainWindowToFront();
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

  // Keep timed Focus DND auto-expiry active even if the desktop pet itself is disabled.
  effect(() => {
    const until = preferences().focusDndUntil;
    scheduleFocusDndExpiry(until);
  });

  // Remember the first usable target, including after deletion. Incoming replies reorder
  // unpinned Bots, so resolving an empty preference on each render would switch the pet.
  effect(() => {
    const prefs = preferences();
    if (!prefs.desktopPetEnabled || !hasCurrentSnapshot()) return;
    const target = petTargetBot();
    if (target && target.id !== prefs.desktopPetTargetBotId) {
      setPreference("desktopPetTargetBotId", target.id);
    }
  });

  // Sync window visibility, fullscreen watch, and availability whenever capability, toggle,
  // Focus DND, manual hide, or fullscreen state changes.
  effect(() => {
    const ready = capabilityProbed();
    const cap = capability();
    const prefs = preferences();
    focusDndRevision();
    const fsActive = fullscreenActive();
    const manualHide = manualHideState();
    const failure = runtimeFailure();
    if (!ready) return;

    const focusDndActive = isFocusDndActive(prefs.focusDndUntil);
    if (!prefs.desktopPetEnabled) {
      if (failure) runtimeFailure.set(null);
      if (manualHide.active) {
        clearManualHideTimer();
        manualHideState.set({ active: false });
      }
      if (fsActive) fullscreenActive.set(false);
    }

    syncFullscreenWatchIfChanged(
      shouldWatchDesktopFullscreen({
        enabled: prefs.desktopPetEnabled,
        hideOnFullscreen: prefs.desktopPetHideOnFullscreen,
        capabilitySupported: cap.supported,
        hasRuntimeFailure: Boolean(prefs.desktopPetEnabled && failure),
        focusDndActive,
        manualHideActive: prefs.desktopPetEnabled && manualHide.active,
      }),
    );

    const desired = resolveDesiredPetAvailability({
      enabled: prefs.desktopPetEnabled,
      capability: cap,
      runtimeFailure: prefs.desktopPetEnabled ? failure : null,
      focusDndActive,
      focusDndUntil: prefs.focusDndUntil,
      hideOnFullscreen: prefs.desktopPetHideOnFullscreen,
      fullscreenActive: prefs.desktopPetEnabled ? fsActive : false,
      manualHide: prefs.desktopPetEnabled ? manualHide : { active: false },
    });

    if (desired.status !== "active") {
      syncGeneration += 1;
      lastSentStateKey = "";
      clearBubbleExpiryTimer();
      clearTaskReminderTimer();
      bubbleQueue.clear();
      taskReminder.clear();
      workPanelOpen.set(false);
      if (windowShown) {
        cancelPetVoiceSession();
        windowShown = false;
        void hideDesktopPetWindow();
      }
      setPetAvailability(desired);
      return;
    }

    if (windowShown && untracked(availability).status === "active") {
      return;
    }

    const gen = ++syncGeneration;
    const initialRender = untracked(computeCurrentRenderState);
    const savedPos = untracked(() => preferences().desktopPetPosition);
    void showDesktopPetWindow(initialRender, savedPos).then((res) => {
      if (gen !== syncGeneration) return;
      if (res.ok) {
        windowShown = true;
        lastSentStateKey = renderStateKey(initialRender);
        activateDesktopPet(desired.backend);
      } else {
        windowShown = false;
        lastSentStateKey = "";
        const failReason = (res.reason as PetUnavailableReason | undefined) ?? "window_init_failed";
        runtimeFailure.set({ reason: failReason, ...(res.detail ? { detail: res.detail } : {}) });
        markDesktopPetUnavailable(failReason, res.detail);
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
  clearTaskReminderTimer();
  clearFocusDndTimer();
  clearManualHideTimer();
  bubbleQueue.clear();
  taskReminder.clear();
  connected = false;
  windowShown = false;
  lastHideOnClose = null;
  lastFullscreenWatch = null;
  lastSentStateKey = "";
  syncGeneration += 1;
  transientMood.set(null);
  bubbleRevision.set(0);
  taskReminderRevision.set(0);
  workPanelOpen.set(false);
  fullscreenActive.set(false);
  manualHideState.set({ active: false });
  runtimeFailure.set(null);
  focusDndRevision.set(0);
  capability.set({ supported: false, reason: "native_unavailable" });
  capabilityProbed.set(false);
  availability.set({ status: "disabled" });
}
