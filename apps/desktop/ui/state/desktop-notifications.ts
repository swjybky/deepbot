import { lifecycle, untracked } from "nsh";
import type { ReadonlyDeep, Snapshot } from "../../../../packages/agent/src/protocol";
import { guestViewerMayAnswer } from "../../../../packages/agent/src/wire-values";
import {
  sendDesktopNotification,
  startDesktopNotificationActivationLoop,
  type DesktopNotificationPayload,
  type DesktopNotificationResult,
} from "../services/desktop-notifications";
import {
  type PetDeliveryResult,
  type PetNotificationEvent,
  type PetNotificationKind,
} from "../services/desktop-pet";
import { currentBotId } from "./bots";
import {
  connectDesktopPetEvents,
  deliverPetNotification,
  openBotChatFromNotification,
  petAvailability,
  reportDesktopPetRuntimeFailure,
  type PetAvailability,
} from "./desktop-pet";
import { isFocusDndActive, preferences } from "./preferences";
import {
  subscribeRuntimeTransitions,
  type Attention,
  type Message,
  type RuntimeBot,
  type RuntimeTransition,
  type Work,
} from "./runtime";
import { modalCoversChat } from "./ui";
import { excludedOwnership } from "./work-seen";

export type AppLifecycle = "active" | "inactive" | "background";

export interface NotificationVisibility {
  lifecycle: AppLifecycle;
  currentBotId: string;
  modalCoversChat: boolean;
}

export interface NotificationSettings {
  enabled: boolean;
  onlyWhenInactive: boolean;
  focusDnd?: boolean;
  mutedBotIds?: ReadonlySet<string>;
}

export type NotificationCandidateKind = PetNotificationKind;
export type NotificationEvent = PetNotificationEvent;
export type NotificationCandidate = NotificationEvent;

export type SuppressionReason =
  | "disabled"
  | "focus_dnd"
  | "bot_muted"
  | "window_active"
  | "focused_thread"
  | "throttled";

export type NotificationPolicyChannelConstraint = "pet_only";

export type NotificationDecision =
  | { notify: true; constraint?: NotificationPolicyChannelConstraint }
  | { notify: false; reason: SuppressionReason };

export interface NotificationRoutePlan {
  pet: boolean;
  system: boolean;
  fallbackToSystemOnPetFailure: boolean;
}

export interface RoutedNotification {
  event: NotificationEvent;
  route: NotificationRoutePlan;
  constraint?: NotificationPolicyChannelConstraint;
}

export interface NotificationDeliveryDeps {
  getAvailability: () => PetAvailability;
  onPetFailure: (reason: string) => void;
  sendPet: (event: NotificationEvent) => Promise<PetDeliveryResult>;
  sendSystem: (payload: DesktopNotificationPayload) => Promise<DesktopNotificationResult>;
}

export interface NotificationDeliveryOutcome {
  event: NotificationEvent;
  route: NotificationRoutePlan;
  petAttempted: boolean;
  petDelivered: boolean;
  systemDelivered: boolean;
  fellBackToSystem: boolean;
}

type SnapshotView = ReadonlyDeep<Snapshot>;
type SeenAttentionLevel = "baseline" | "ask" | "approval";

export const DEFAULT_MESSAGE_COOLDOWN_MS = 3_000;
const WORK_MESSAGE_COALESCE_MS = 10_000;
const MAX_HISTORICAL_IDS = 2_000;
const DISABLED_PET: PetAvailability = { status: "disabled" };

// Only evict IDs outside the live snapshot. A fixed FIFO can evict every ID in
// turn while scanning the same large snapshot, replaying all of its approvals.
function trimSeenHistory(seen: Set<string> | Map<string, SeenAttentionLevel>, live: readonly { id: string }[]) {
  if (seen.size <= live.length + MAX_HISTORICAL_IDS) return;
  const current = new Set(live.map(item => item.id));
  // Reclaim in batches so that a sliding chat window doesn't rescan on each delta.
  for (const id of seen.keys()) {
    if (!current.has(id)) seen.delete(id);
    if (seen.size <= current.size + MAX_HISTORICAL_IDS / 2) break;
  }
}

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return "…";
  return `${chars.slice(0, maxChars - 1).join("").trimEnd()}…`;
}

/** Strip markdown noise and collapse whitespace into a clean single-line notification summary. */
export function formatNotificationSummary(raw: string, maxChars = 140): string {
  const stripped = raw
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt: string) => alt.trim() || "[图片]")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(^|\n)\s{0,3}#{1,6}\s+/g, "$1")
    .replace(/(\*\*|__|\*|~~)/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return truncateChars(stripped, maxChars);
}

/**
 * Strip markdown noise while preserving meaningful line breaks so hovering a truncated
 * desktop pet bubble can reveal the full readable message body.
 */
export function formatNotificationFullText(raw: string, maxChars = 1600): string {
  const stripped = raw
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt: string) => alt.trim() || "[图片]")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(^|\n)\s{0,3}#{1,6}\s+/g, "$1")
    .replace(/(\*\*|__|\*|~~)/g, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(line => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
  return truncateChars(stripped, maxChars);
}

function optionalFullBody(summary: string, full: string): string | undefined {
  return full && full !== summary ? full : undefined;
}

export function summarizeMessageBody(message: Pick<Message, "text" | "images" | "files">): string {
  const text = formatNotificationSummary(message.text);
  if (text) return text;
  const imageCount = message.images?.length ?? 0;
  const fileCount = message.files?.length ?? 0;
  if (imageCount > 0 && fileCount > 0) return `发来了 ${imageCount} 张图片和 ${fileCount} 个文件`;
  if (imageCount > 0) return imageCount === 1 ? "发来了一张图片" : `发来了 ${imageCount} 张图片`;
  if (fileCount > 0) {
    const first = message.files?.[0]?.name?.trim();
    if (fileCount === 1 && first) return `发来了文件：${truncateChars(first, 60)}`;
    return `发来了 ${fileCount} 个文件`;
  }
  return "发来了一条新消息";
}

function fullMessageBody(message: Pick<Message, "text" | "images" | "files">, summary: string): string | undefined {
  const full = formatNotificationFullText(message.text);
  return optionalFullBody(summary, full);
}

function workDisplayTitle(work: Pick<Work, "title" | "goal">): string {
  const title = formatNotificationSummary(work.title, 48);
  if (title) return title;
  return formatNotificationSummary(work.goal, 48) || "后台事项";
}

function summarizeWorkBody(
  work: Pick<Work, "title" | "goal" | "progress" | "outcome">,
  deliveryMessage?: Pick<Message, "text" | "images" | "files">,
): string {
  const title = workDisplayTitle(work);
  if (deliveryMessage) {
    const delivery = summarizeMessageBody(deliveryMessage);
    if (delivery) return formatNotificationSummary(`「${title}」${delivery}`, 160);
  }
  const progress = formatNotificationSummary(work.progress, 120);
  if (progress && progress !== title) {
    return formatNotificationSummary(`「${title}」${progress}`, 160);
  }
  return work.outcome === "failed" ? `「${title}」执行失败` : `「${title}」已完成`;
}

function fullWorkBody(
  work: Pick<Work, "title" | "goal" | "progress" | "outcome">,
  summary: string,
  deliveryMessage?: Pick<Message, "text" | "images" | "files">,
): string | undefined {
  const title = workDisplayTitle(work);
  if (deliveryMessage) {
    const fullDelivery = formatNotificationFullText(deliveryMessage.text);
    if (fullDelivery) return optionalFullBody(summary, formatNotificationFullText(`「${title}」\n${fullDelivery}`));
  }
  const fullProgress = formatNotificationFullText(work.progress);
  if (fullProgress && fullProgress !== title) {
    return optionalFullBody(summary, formatNotificationFullText(`「${title}」\n${fullProgress}`));
  }
  return undefined;
}

function summarizeAttentionBody(attention: Attention, isApproval: boolean): string {
  const question = formatNotificationSummary(attention.question);
  if (question) return question;
  const actionDesc = attention.action?.description ? formatNotificationSummary(attention.action.description) : "";
  if (actionDesc) return actionDesc;
  return isApproval ? "有待审批的请求" : "需要你确认";
}

function fullAttentionBody(attention: Attention, summary: string): string | undefined {
  const fullQuestion = formatNotificationFullText(attention.question);
  if (fullQuestion) return optionalFullBody(summary, fullQuestion);
  const fullDesc = attention.action?.description ? formatNotificationFullText(attention.action.description) : "";
  return optionalFullBody(summary, fullDesc);
}

function approvalSubtitle(attention: Attention): string {
  switch (attention.remoteRequest?.executor?.kind) {
    case "t3":
      return "T3 Code 需要审批";
    case "opencode":
      return "OpenCode Dev 需要审批";
    case "herdr":
      return "Herdr 需要审批";
    case "acp":
      return "ACP 需要审批";
    default:
      return "需要审批";
  }
}

export function isApprovalAttention(attention: Attention | undefined): boolean {
  if (!attention || attention.state !== "open") return false;
  return (
    attention.kind === "approval" ||
    attention.kind === "external" ||
    attention.remoteRequest?.kind === "approval"
  );
}

function isRemoteBot(bot: RuntimeBot, localHostId?: string): boolean {
  return Boolean((bot.homeHostId && localHostId && bot.homeHostId !== localHostId) || bot.ownershipStatus === "remote_online");
}

function isNotifiableBot(bot: RuntimeBot | undefined): bot is RuntimeBot {
  return Boolean(bot && !bot.hidden && !excludedOwnership(bot));
}

function canViewerAnswerAttention(next: SnapshotView, bot: RuntimeBot, attention: Attention): boolean {
  if (bot.share?.role === "guest" && !guestViewerMayAnswer(next.account?.accountId, attention)) {
    return false;
  }
  return true;
}

function isBotReplyMessage(message: Message, bot: RuntimeBot): boolean {
  if (message.author.kind !== "bot") return false;
  const collab = message.collaboration;
  if (collab && collab.fromBotId !== bot.id) return false;
  return true;
}

function candidatePriority(kind: NotificationCandidateKind): number {
  switch (kind) {
    case "approval":
      return 4;
    case "work_done":
    case "work_failed":
      return 3;
    case "ask":
      return 2;
    case "message":
      return 1;
  }
}

function settingsSuppression(
  candidate: Pick<NotificationEvent, "kind" | "botId">,
  settings: NotificationSettings,
): SuppressionReason | undefined {
  if (!settings.enabled) return "disabled";
  if (settings.focusDnd) return "focus_dnd";
  if (candidate.kind !== "approval" && settings.mutedBotIds?.has(candidate.botId)) return "bot_muted";
  return undefined;
}

export function evaluateNotificationPolicy(
  candidate: Pick<NotificationEvent, "kind" | "botId">,
  visibility: NotificationVisibility,
  settings: NotificationSettings,
  lastMessageNotifiedAt: number | undefined,
  now: number,
  cooldownMs = DEFAULT_MESSAGE_COOLDOWN_MS,
): NotificationDecision {
  const reason = settingsSuppression(candidate, settings);
  if (reason) return { notify: false, reason };
  const focused =
    visibility.lifecycle === "active" &&
    !visibility.modalCoversChat &&
    visibility.currentBotId === candidate.botId;
  if (candidate.kind === "approval") {
    if (focused) return { notify: false, reason: "focused_thread" };
    if (settings.onlyWhenInactive && visibility.lifecycle === "active") {
      return { notify: true, constraint: "pet_only" };
    }
    return { notify: true };
  }
  if (settings.onlyWhenInactive && visibility.lifecycle === "active") {
    return { notify: false, reason: "window_active" };
  }
  if (focused) {
    return { notify: false, reason: "focused_thread" };
  }
  if (
    candidate.kind === "message" &&
    lastMessageNotifiedAt !== undefined &&
    now - lastMessageNotifiedAt < cooldownMs
  ) {
    return { notify: false, reason: "throttled" };
  }
  return { notify: true };
}

/** Pure channel routing matrix combining notification kind, pet availability, and policy constraints. */
export function routeNotification(
  event: Pick<NotificationEvent, "kind">,
  availability: PetAvailability,
  options?: { constraint?: NotificationPolicyChannelConstraint },
): NotificationRoutePlan {
  if (availability.status === "paused" && availability.reason === "focus_dnd") {
    return { pet: false, system: false, fallbackToSystemOnPetFailure: false };
  }
  const petOnly = options?.constraint === "pet_only";
  if (availability.status === "active") {
    if (petOnly) {
      return { pet: true, system: false, fallbackToSystemOnPetFailure: false };
    }
    if (event.kind === "approval") {
      return { pet: true, system: true, fallbackToSystemOnPetFailure: false };
    }
    return { pet: true, system: false, fallbackToSystemOnPetFailure: true };
  }
  if (petOnly) {
    return { pet: false, system: false, fallbackToSystemOnPetFailure: false };
  }
  return { pet: false, system: true, fallbackToSystemOnPetFailure: false };
}

const defaultDeliveryDeps: NotificationDeliveryDeps = {
  getAvailability: () => untracked(() => petAvailability()),
  onPetFailure: (reason) => reportDesktopPetRuntimeFailure(reason),
  sendPet: deliverPetNotification,
  sendSystem: sendDesktopNotification,
};

async function safeSendPet(
  sendPet: NotificationDeliveryDeps["sendPet"],
  event: NotificationEvent,
): Promise<PetDeliveryResult> {
  try {
    return await sendPet(event);
  } catch (error) {
    return { delivered: false, reason: error instanceof Error ? error.message : "exception" };
  }
}

async function safeSendSystem(
  sendSystem: NotificationDeliveryDeps["sendSystem"],
  payload: DesktopNotificationPayload,
): Promise<DesktopNotificationResult> {
  try {
    return await sendSystem(payload);
  } catch {
    return { delivered: false, backend: "error", reason: "exception" };
  }
}

/**
 * Executes a routed notification against pet and OS transports.
 * If pet delivery fails while active, trips the circuit breaker and immediately
 * replays the event to OS notifications when fallback is enabled.
 */
export async function deliverRoutedNotification(
  item: RoutedNotification,
  overrides?: Partial<NotificationDeliveryDeps>,
): Promise<NotificationDeliveryOutcome> {
  const deps: NotificationDeliveryDeps = { ...defaultDeliveryDeps, ...overrides };
  // Each activation publishes a fresh object, even if the backend hasn't changed.
  const target = deps.getAvailability();
  const reportFailure = (reason?: string) => {
    if (target === deps.getAvailability()) deps.onPetFailure(reason ?? "pet_delivery_failed");
  };
  const route = routeNotification(
    item.event,
    target,
    item.constraint ? { constraint: item.constraint } : undefined,
  );
  if (!route.pet && !route.system) {
    return {
      event: item.event,
      route,
      petAttempted: false,
      petDelivered: false,
      systemDelivered: false,
      fellBackToSystem: false,
    };
  }

  if (route.pet && route.system) {
    const [petResult, systemResult] = await Promise.all([
      safeSendPet(deps.sendPet, item.event),
      safeSendSystem(deps.sendSystem, item.event.payload),
    ]);
    if (!petResult.delivered) reportFailure(petResult.reason);
    return {
      event: item.event,
      route,
      petAttempted: true,
      petDelivered: petResult.delivered,
      systemDelivered: systemResult.delivered,
      fellBackToSystem: false,
    };
  }

  if (route.pet) {
    const petResult = await safeSendPet(deps.sendPet, item.event);
    if (petResult.delivered) {
      return {
        event: item.event,
        route,
        petAttempted: true,
        petDelivered: true,
        systemDelivered: false,
        fellBackToSystem: false,
      };
    }
    reportFailure(petResult.reason);
    // A mute or Focus DND may have started while the native send was pending.
    if (route.fallbackToSystemOnPetFailure && !settingsSuppression(item.event, currentSettings())) {
      const systemResult = await safeSendSystem(deps.sendSystem, item.event.payload);
      return {
        event: item.event,
        route,
        petAttempted: true,
        petDelivered: false,
        systemDelivered: systemResult.delivered,
        fellBackToSystem: true,
      };
    }
    return {
      event: item.event,
      route,
      petAttempted: true,
      petDelivered: false,
      systemDelivered: false,
      fellBackToSystem: false,
    };
  }

  const systemResult = await safeSendSystem(deps.sendSystem, item.event.payload);
  return {
    event: item.event,
    route,
    petAttempted: false,
    petDelivered: false,
    systemDelivered: systemResult.delivered,
    fellBackToSystem: false,
  };
}

// Owner-local work IDs can coincide on two machines. Include the conversation in
// the replacement tag, and the individual attempt only in the dismissible pet ID.
function workKey(threadId: string, workId: string): string {
  return `work:${workId.length}:${workId}:${threadId}`;
}

function workBubbleId(threadId: string, workId: string, attempt: string | number): string {
  return `${workKey(threadId, workId)}:${attempt}`;
}

/**
 * Stateful transition pipeline:
 * 1. Candidate normalization (dedup, 10s work-delivery coalesce, approval classification)
 * 2. Anti-disturb policy filtering
 * 3. Pet/system channel routing
 */
export class DesktopNotificationController {
  private initialized = false;
  private seenMessageIds = new Set<string>();
  private seenAttentionLevels = new Map<string, SeenAttentionLevel>();
  private workStates = new Map<string, Work["state"]>();
  private notifiedWorkEnds = new Map<string, { notifiedAt: number; updatedAt?: number }>();
  private remoteDoneWorkIds = new Map<string, Set<string>>();
  private lastMessageNotifiedAtByBot = new Map<string, number>();
  private readonly cooldownMs: number;

  constructor(options?: { cooldownMs?: number }) {
    this.cooldownMs = options?.cooldownMs ?? DEFAULT_MESSAGE_COOLDOWN_MS;
  }

  private claimAttentionNotification(attentionId: string, isApproval: boolean): boolean {
    const prior = this.seenAttentionLevels.get(attentionId);
    if (prior === "baseline" || prior === "approval") return false;
    if (prior === "ask" && !isApproval) return false;
    this.seenAttentionLevels.set(attentionId, isApproval ? "approval" : "ask");
    return true;
  }

  private seedBaseline(snapshot: SnapshotView) {
    this.initialized = true;
    this.seenMessageIds.clear();
    for (const message of snapshot.messages) this.seenMessageIds.add(message.id);
    this.seenAttentionLevels.clear();
    for (const attention of snapshot.attentions) this.seenAttentionLevels.set(attention.id, "baseline");
    this.workStates.clear();
    this.notifiedWorkEnds.clear();
    for (const work of snapshot.works) {
      this.workStates.set(workKey(work.threadId, work.id), work.state);
    }
    this.remoteDoneWorkIds.clear();
    const localHostId = snapshot.localHost?.hostId;
    for (const bot of snapshot.bots) {
      if (isRemoteBot(bot, localHostId) && bot.recentDoneWorkIds) {
        this.remoteDoneWorkIds.set(bot.id, new Set(bot.recentDoneWorkIds.map(item => item.id)));
      }
    }
  }

  private filterAndRoute(
    candidates: NotificationEvent[],
    visibility: NotificationVisibility,
    settings: NotificationSettings,
    availability: PetAvailability,
    now: number,
  ): RoutedNotification[] {
    const out: RoutedNotification[] = [];
    for (const candidate of candidates) {
      const decision = evaluateNotificationPolicy(
        candidate,
        visibility,
        settings,
        this.lastMessageNotifiedAtByBot.get(candidate.botId),
        now,
        this.cooldownMs,
      );
      if (!decision.notify) continue;
      const route = routeNotification(
        candidate,
        availability,
        decision.constraint ? { constraint: decision.constraint } : undefined,
      );
      if (!route.pet && !route.system) continue;
      this.lastMessageNotifiedAtByBot.set(candidate.botId, now);
      out.push({
        event: candidate,
        route,
        ...(decision.constraint ? { constraint: decision.constraint } : {}),
      });
    }
    return out;
  }

  private buildWorkCandidate(
    bot: RuntimeBot,
    work: Work,
    now: number,
    deliveryMessage?: Message,
  ): NotificationEvent {
    const done = work.outcome === "done";
    const body = summarizeWorkBody(work, deliveryMessage);
    const fullBody = fullWorkBody(work, body, deliveryMessage);
    return {
      id: workBubbleId(bot.threadId, work.id, work.assignmentId ?? work.revision),
      kind: done ? "work_done" : "work_failed",
      botId: bot.id,
      botName: bot.name,
      botColor: bot.color,
      threadId: bot.threadId,
      workId: work.id,
      createdAt: work.updatedAt || now,
      ...(fullBody ? { fullBody } : {}),
      payload: {
        title: bot.name,
        subtitle: done ? "事项已完成" : "事项执行失败",
        body,
        tag: workKey(bot.threadId, work.id),
        botId: bot.id,
        workId: work.id,
      },
    };
  }

  private buildAttentionCandidate(
    next: SnapshotView,
    bot: RuntimeBot,
    attention: Attention,
    now: number,
  ): NotificationEvent | null {
    if (attention.state !== "open") return null;
    if (!canViewerAnswerAttention(next, bot, attention)) return null;
    const isApproval = isApprovalAttention(attention);
    if (!this.claimAttentionNotification(attention.id, isApproval)) return null;
    const kind: NotificationCandidateKind = isApproval ? "approval" : "ask";
    const id = isApproval ? `approval:${attention.id}` : `ask:${attention.id}`;
    const body = summarizeAttentionBody(attention, isApproval);
    const fullBody = fullAttentionBody(attention, body);
    return {
      id,
      kind,
      botId: bot.id,
      botName: bot.name,
      botColor: bot.color,
      threadId: bot.threadId,
      ...(attention.workId ? { workId: attention.workId } : {}),
      attentionId: attention.id,
      createdAt: attention.createdAt || now,
      ...(fullBody ? { fullBody } : {}),
      payload: {
        title: bot.name,
        subtitle: isApproval ? approvalSubtitle(attention) : "需要你确认",
        body,
        tag: id,
        botId: bot.id,
        ...(attention.workId ? { workId: attention.workId } : {}),
      },
    };
  }

  private buildMessageCandidate(
    next: SnapshotView,
    bot: RuntimeBot,
    message: Message,
    attentionById: ReadonlyMap<string, Attention>,
    now: number,
  ): NotificationEvent | null {
    if (message.kind === "ask") {
      const attention = message.attentionId ? attentionById.get(message.attentionId) : undefined;
      if (attention && !canViewerAnswerAttention(next, bot, attention)) return null;
      const isApproval = isApprovalAttention(attention);
      if (message.attentionId && !this.claimAttentionNotification(message.attentionId, isApproval)) {
        return null;
      }
      if (isApproval && attention) {
        const body = formatNotificationSummary(message.text) || summarizeAttentionBody(attention, true);
        const fullBody = fullMessageBody(message, body) ?? fullAttentionBody(attention, body);
        const workId = message.workId ?? attention.workId;
        return {
          id: `approval:${attention.id}`,
          kind: "approval",
          botId: bot.id,
          botName: bot.name,
          botColor: bot.color,
          threadId: bot.threadId,
          ...(workId ? { workId } : {}),
          attentionId: attention.id,
          createdAt: message.createdAt || attention.createdAt || now,
          ...(fullBody ? { fullBody } : {}),
          payload: {
            title: bot.name,
            subtitle: approvalSubtitle(attention),
            body,
            tag: `approval:${attention.id}`,
            botId: bot.id,
            ...(workId ? { workId } : {}),
          },
        };
      }
      const askBody = summarizeMessageBody(message);
      const askFullBody = fullMessageBody(message, askBody);
      return {
        id: `ask:${message.id}`,
        kind: "ask",
        botId: bot.id,
        botName: bot.name,
        botColor: bot.color,
        threadId: bot.threadId,
        ...(message.workId ? { workId: message.workId } : {}),
        ...(message.attentionId ? { attentionId: message.attentionId } : {}),
        createdAt: message.createdAt || now,
        ...(askFullBody ? { fullBody: askFullBody } : {}),
        payload: {
          title: bot.name,
          subtitle: "需要你确认",
          body: askBody,
          tag: `ask:${message.id}`,
          botId: bot.id,
          ...(message.workId ? { workId: message.workId } : {}),
        },
      };
    }

    const workSubtitle = message.kind === "result" && message.workTitle?.trim()
      ? `事项「${truncateChars(message.workTitle.trim(), 28)}」已完成`
      : undefined;
    const isWorkResult = message.kind === "result";
    const body = summarizeMessageBody(message);
    const fullBody = fullMessageBody(message, body);
    let id = `msg:${message.id}`;
    if (isWorkResult && message.workId) {
      const work = next.works.find(w => w.id === message.workId && w.ownerBotId === bot.id);
      const done = bot.recentDoneWorkIds?.find(item => item.id === message.workId);
      id = workBubbleId(bot.threadId, message.workId, work?.assignmentId ?? work?.revision ?? done?.at ?? message.id);
      // A subscribed peer's result delta can beat the directory containing its completion.
      if (!work && !done && isRemoteBot(bot, next.localHost?.hostId)) {
        this.notifiedWorkEnds.set(workKey(bot.threadId, message.workId), { notifiedAt: now });
      }
    }
    return {
      id,
      kind: isWorkResult ? "work_done" : "message",
      botId: bot.id,
      botName: bot.name,
      botColor: bot.color,
      threadId: bot.threadId,
      ...(message.workId ? { workId: message.workId } : {}),
      createdAt: message.createdAt || now,
      ...(fullBody ? { fullBody } : {}),
      payload: {
        title: bot.name,
        ...(workSubtitle ? { subtitle: workSubtitle } : {}),
        body,
        tag: message.workId && isWorkResult ? workKey(bot.threadId, message.workId) : `bot:${bot.id}:message`,
        botId: bot.id,
        ...(message.workId ? { workId: message.workId } : {}),
      },
    };
  }

  private isRecentlyNotifiedWork(message: Message, now: number): boolean {
    if (!message.workId || (message.kind !== "result" && message.kind !== "notice")) return false;
    const end = this.notifiedWorkEnds.get(workKey(message.threadId, message.workId));
    return end !== undefined && now - end.notifiedAt <= WORK_MESSAGE_COALESCE_MS;
  }

  private claimWorkEnd(work: Work, now: number): boolean {
    const key = workKey(work.threadId, work.id);
    const prior = this.workStates.get(key);
    this.workStates.set(key, work.state);
    if (work.state === "open") {
      this.notifiedWorkEnds.delete(key);
      return false;
    }
    if ((work.outcome !== "done" && work.outcome !== "failed") || prior === "ended") return false;
    return this.claimCompletion(key, work.updatedAt, now);
  }

  private claimCompletion(key: string, updatedAt: number, now: number): boolean {
    const previous = this.notifiedWorkEnds.get(key);
    if (previous?.updatedAt === updatedAt) return false;
    this.notifiedWorkEnds.set(key, { notifiedAt: now, updatedAt });
    // A provisional entry has only the arrival time of the companion result message.
    return !previous || previous.updatedAt !== undefined || now - previous.notifiedAt > WORK_MESSAGE_COALESCE_MS;
  }

  private mergeBotBatch(
    candidates: NotificationEvent[],
    approvals: NotificationEvent[],
    approvalBotIds: ReadonlySet<string>,
    perBot: ReadonlyMap<string, NotificationEvent>,
  ) {
    for (const approval of approvals) candidates.push(approval);
    for (const [botId, candidate] of perBot.entries()) {
      if (!approvalBotIds.has(botId)) candidates.push(candidate);
    }
  }

  private extractSnapshotCandidates(
    prev: SnapshotView,
    next: SnapshotView,
    flags: { isInitial: boolean; isReconnect: boolean },
    now: number,
  ): NotificationEvent[] {
    if (!this.initialized || flags.isInitial || flags.isReconnect) {
      this.seedBaseline(next);
      return [];
    }

    const botById = new Map<string, RuntimeBot>();
    const botByThreadId = new Map<string, RuntimeBot>();
    for (const bot of next.bots) {
      botById.set(bot.id, bot);
      botByThreadId.set(bot.threadId, bot);
    }
    const attentionById = new Map<string, Attention>(next.attentions.map(item => [item.id, item]));
    const prevBotIds = new Set(prev.bots.map(bot => bot.id));

    // Collect newly arrived messages first so work completion can enrich its body with the matching delivery reply.
    const newMessages: Message[] = [];
    for (const message of next.messages) {
      if (!this.seenMessageIds.has(message.id)) {
        this.seenMessageIds.add(message.id);
        newMessages.push(message);
      }
    }
    const deliveryByWorkId = new Map<string, Message>();
    for (const message of newMessages) {
      if (message.workId && (message.kind === "result" || message.kind === "notice")) {
        deliveryByWorkId.set(workKey(message.threadId, message.workId), message);
      }
    }

    const candidates: NotificationEvent[] = [];
    for (const work of next.works) {
      if (!this.claimWorkEnd(work, now)) continue;
      const bot = botById.get(work.ownerBotId);
      if (isNotifiableBot(bot)) {
        candidates.push(this.buildWorkCandidate(bot, work, now, deliveryByWorkId.get(workKey(work.threadId, work.id))));
      }
    }

    // Track remote Bot done work completions when full Work rows are not synced locally.
    const localHostId = next.localHost?.hostId;
    for (const bot of next.bots) {
      if (!isRemoteBot(bot, localHostId) || !bot.recentDoneWorkIds) continue;
      const seen = this.remoteDoneWorkIds.get(bot.id);
      const nextIds = new Set(bot.recentDoneWorkIds.map(item => item.id));
      if (!seen || !prevBotIds.has(bot.id)) {
        this.remoteDoneWorkIds.set(bot.id, nextIds);
        continue;
      }
      this.remoteDoneWorkIds.set(bot.id, nextIds);
      if (!isNotifiableBot(bot)) continue;
      for (const item of bot.recentDoneWorkIds) {
        const key = workKey(bot.threadId, item.id);
        // A reopened remote work leaves the recent-done window, then returns with a new completion time.
        if (seen.has(item.id) || !this.claimCompletion(key, item.at, now)) continue;
        candidates.push({
          id: workBubbleId(bot.threadId, item.id, item.at),
          kind: "work_done",
          botId: bot.id,
          botName: bot.name,
          botColor: bot.color,
          threadId: bot.threadId,
          workId: item.id,
          createdAt: item.at || now,
          payload: {
            title: bot.name,
            subtitle: "事项已完成",
            body: "后台事项已完成，点击查看结果",
            tag: key,
            botId: bot.id,
            workId: item.id,
          },
        });
      }
    }

    // Coalesce multiple non-approval messages per Bot while preserving every distinct approval.
    const approvals: NotificationEvent[] = [];
    const approvalBotIds = new Set<string>();
    const perBotMessage = new Map<string, NotificationEvent>();
    for (const message of newMessages) {
      if (this.isRecentlyNotifiedWork(message, now)) continue;
      const bot = botByThreadId.get(message.threadId);
      if (!isNotifiableBot(bot)) continue;
      if (!isBotReplyMessage(message, bot)) continue;
      const nextCandidate = this.buildMessageCandidate(next, bot, message, attentionById, now);
      if (!nextCandidate) continue;
      if (nextCandidate.kind === "approval") {
        approvals.push(nextCandidate);
        approvalBotIds.add(bot.id);
        continue;
      }
      const existing = perBotMessage.get(bot.id);
      if (!existing || candidatePriority(nextCandidate.kind) >= candidatePriority(existing.kind)) {
        perBotMessage.set(bot.id, nextCandidate);
      }
    }

    // Pick up newly opened attentions that arrived without a companion ask message.
    for (const attention of next.attentions) {
      if (attention.state !== "open") continue;
      const bot = botById.get(attention.botId) ?? botByThreadId.get(attention.threadId);
      if (!isNotifiableBot(bot)) continue;
      const candidate = this.buildAttentionCandidate(next, bot, attention, now);
      if (!candidate) continue;
      if (candidate.kind === "approval") {
        approvals.push(candidate);
        approvalBotIds.add(bot.id);
      } else {
        const existing = perBotMessage.get(bot.id);
        if (!existing || candidatePriority(candidate.kind) >= candidatePriority(existing.kind)) {
          perBotMessage.set(bot.id, candidate);
        }
      }
    }

    this.mergeBotBatch(candidates, approvals, approvalBotIds, perBotMessage);
    trimSeenHistory(this.seenMessageIds, next.messages);
    trimSeenHistory(this.seenAttentionLevels, next.attentions);
    return candidates;
  }

  private extractThreadDeltaCandidates(
    next: SnapshotView,
    deltaMessages: readonly Message[],
    deltaAttentions: readonly Attention[] | undefined,
    now: number,
  ): NotificationEvent[] {
    if (!this.initialized) return [];
    if (deltaMessages.length === 0 && (!deltaAttentions || deltaAttentions.length === 0)) return [];
    const botById = new Map<string, RuntimeBot>();
    const botByThreadId = new Map<string, RuntimeBot>();
    for (const bot of next.bots) {
      botById.set(bot.id, bot);
      botByThreadId.set(bot.threadId, bot);
    }
    const attentionById = new Map<string, Attention>(next.attentions.map(item => [item.id, item]));
    const approvals: NotificationEvent[] = [];
    const approvalBotIds = new Set<string>();
    const perBot = new Map<string, NotificationEvent>();

    for (const message of deltaMessages) {
      if (this.seenMessageIds.has(message.id)) continue;
      this.seenMessageIds.add(message.id);
      if (this.isRecentlyNotifiedWork(message, now)) continue;
      const bot = botByThreadId.get(message.threadId);
      if (!isNotifiableBot(bot)) continue;
      if (!isBotReplyMessage(message, bot)) continue;
      const candidate = this.buildMessageCandidate(next, bot, message, attentionById, now);
      if (!candidate) continue;
      if (candidate.kind === "approval") {
        approvals.push(candidate);
        approvalBotIds.add(bot.id);
        continue;
      }
      const existing = perBot.get(bot.id);
      if (!existing || candidatePriority(candidate.kind) >= candidatePriority(existing.kind)) {
        perBot.set(bot.id, candidate);
      }
    }

    if (deltaAttentions) {
      for (const attention of deltaAttentions) {
        if (attention.state !== "open") continue;
        const bot = botById.get(attention.botId) ?? botByThreadId.get(attention.threadId);
        if (!isNotifiableBot(bot)) continue;
        const candidate = this.buildAttentionCandidate(next, bot, attention, now);
        if (!candidate) continue;
        if (candidate.kind === "approval") {
          approvals.push(candidate);
          approvalBotIds.add(bot.id);
        } else {
          const existing = perBot.get(bot.id);
          if (!existing || candidatePriority(candidate.kind) >= candidatePriority(existing.kind)) {
            perBot.set(bot.id, candidate);
          }
        }
      }
    }

    const candidates: NotificationEvent[] = [];
    this.mergeBotBatch(candidates, approvals, approvalBotIds, perBot);
    trimSeenHistory(this.seenMessageIds, next.messages);
    trimSeenHistory(this.seenAttentionLevels, next.attentions);
    return candidates;
  }

  private extractWorkUpdatedCandidates(
    next: SnapshotView,
    work: Work,
    now: number,
  ): NotificationEvent[] {
    if (!this.initialized) return [];
    if (!this.claimWorkEnd(work, now)) return [];
    const bot = next.bots.find(item => item.id === work.ownerBotId);
    if (!isNotifiableBot(bot)) return [];
    return [this.buildWorkCandidate(bot, work, now)];
  }

  private extractAttentionOpenedCandidates(
    next: SnapshotView,
    attention: Attention,
    now: number,
  ): NotificationEvent[] {
    if (!this.initialized || attention.state !== "open") return [];
    const bot = next.bots.find(item => item.id === attention.botId)
      ?? next.bots.find(item => item.threadId === attention.threadId);
    if (!isNotifiableBot(bot)) return [];
    const candidate = this.buildAttentionCandidate(next, bot, attention, now);
    trimSeenHistory(this.seenAttentionLevels, next.attentions);
    return candidate ? [candidate] : [];
  }

  planTransition(
    transition: RuntimeTransition,
    visibility: NotificationVisibility,
    settings: NotificationSettings,
    availability: PetAvailability = DISABLED_PET,
    now = Date.now(),
  ): RoutedNotification[] {
    let candidates: NotificationEvent[] = [];
    if (transition.kind === "snapshot") {
      candidates = this.extractSnapshotCandidates(
        transition.previous,
        transition.next,
        { isInitial: transition.isInitial, isReconnect: transition.isReconnect },
        now,
      );
    } else if (transition.kind === "thread.delta") {
      candidates = this.extractThreadDeltaCandidates(
        transition.next,
        transition.messages,
        transition.attentions,
        now,
      );
    } else if (transition.kind === "work.updated") {
      candidates = this.extractWorkUpdatedCandidates(transition.next, transition.work, now);
    } else if (transition.kind === "attention.opened") {
      candidates = this.extractAttentionOpenedCandidates(transition.next, transition.attention, now);
    }
    return this.filterAndRoute(candidates, visibility, settings, availability, now);
  }

  handleSnapshot(
    prev: SnapshotView,
    next: SnapshotView,
    flags: { isInitial: boolean; isReconnect: boolean },
    visibility: NotificationVisibility,
    settings: NotificationSettings,
    now = Date.now(),
  ): DesktopNotificationPayload[] {
    const candidates = this.extractSnapshotCandidates(prev, next, flags, now);
    return this.filterAndRoute(candidates, visibility, settings, DISABLED_PET, now).map(item => item.event.payload);
  }

  handleThreadDelta(
    next: SnapshotView,
    deltaMessages: readonly Message[],
    visibility: NotificationVisibility,
    settings: NotificationSettings,
    now = Date.now(),
    deltaAttentions?: readonly Attention[],
  ): DesktopNotificationPayload[] {
    const candidates = this.extractThreadDeltaCandidates(next, deltaMessages, deltaAttentions, now);
    return this.filterAndRoute(candidates, visibility, settings, DISABLED_PET, now).map(item => item.event.payload);
  }

  handleWorkUpdated(
    next: SnapshotView,
    work: Work,
    visibility: NotificationVisibility,
    settings: NotificationSettings,
    now = Date.now(),
  ): DesktopNotificationPayload[] {
    const candidates = this.extractWorkUpdatedCandidates(next, work, now);
    return this.filterAndRoute(candidates, visibility, settings, DISABLED_PET, now).map(item => item.event.payload);
  }

  handleAttentionOpened(
    next: SnapshotView,
    attention: Attention,
    visibility: NotificationVisibility,
    settings: NotificationSettings,
    now = Date.now(),
  ): DesktopNotificationPayload[] {
    const candidates = this.extractAttentionOpenedCandidates(next, attention, now);
    return this.filterAndRoute(candidates, visibility, settings, DISABLED_PET, now).map(item => item.event.payload);
  }
}

const controller = new DesktopNotificationController();
let connected = false;

function currentVisibility(): NotificationVisibility {
  return untracked(() => ({
    lifecycle: lifecycle(),
    currentBotId: currentBotId(),
    modalCoversChat: modalCoversChat(),
  }));
}

function currentSettings(): NotificationSettings {
  return untracked(() => {
    const prefs = preferences();
    return {
      enabled: prefs.desktopNotifications,
      onlyWhenInactive: prefs.desktopNotificationsOnlyWhenInactive,
      focusDnd: isFocusDndActive(prefs.focusDndUntil),
      mutedBotIds: new Set(prefs.mutedNotificationBotIds),
    };
  });
}

function dispatchTransition(transition: RuntimeTransition) {
  const visibility = currentVisibility();
  const settings = currentSettings();
  const availability = untracked(() => petAvailability());
  const planned = controller.planTransition(transition, visibility, settings, availability);
  for (const item of planned) {
    void deliverRoutedNotification(item);
  }
}

export function handleNotificationActivation(activation: { botId?: string | null; workId?: string | null }) {
  openBotChatFromNotification(activation.botId);
}

/** Wire runtime transitions, OS notification activations, and pet window fallback events once per app mount. */
export function connectDesktopNotifications() {
  if (connected) return;
  connected = true;
  subscribeRuntimeTransitions(dispatchTransition);
  startDesktopNotificationActivationLoop(handleNotificationActivation);
  connectDesktopPetEvents();
}
