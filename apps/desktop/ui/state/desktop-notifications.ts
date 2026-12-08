import { lifecycle, untracked } from "nsh";
import { isAvailable as desktopAvailable, Window } from "nsh/desktop";
import type { ReadonlyDeep, Snapshot } from "../../../../packages/agent/src/protocol";
import {
  sendDesktopNotification,
  startDesktopNotificationActivationLoop,
  type DesktopNotificationPayload,
} from "../services/desktop-notifications";
import { bots, currentBotId } from "./bots";
import { preferences } from "./preferences";
import {
  subscribeRuntimeTransitions,
  type Message,
  type RuntimeBot,
  type RuntimeTransition,
  type Work,
} from "./runtime";
import { modalCoversChat, openBot } from "./ui";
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
  mutedBotIds?: ReadonlySet<string>;
}

export type NotificationCandidateKind = "message" | "ask" | "work_done" | "work_failed";

export interface NotificationCandidate {
  kind: NotificationCandidateKind;
  botId: string;
  workId?: string;
  payload: DesktopNotificationPayload;
}

export type SuppressionReason = "disabled" | "bot_muted" | "window_active" | "focused_thread" | "throttled";

export type NotificationDecision =
  | { notify: true }
  | { notify: false; reason: SuppressionReason };

type SnapshotView = ReadonlyDeep<Snapshot>;

export const DEFAULT_MESSAGE_COOLDOWN_MS = 3_000;
const WORK_MESSAGE_COALESCE_MS = 10_000;
const MAX_SEEN_MESSAGE_IDS = 2_000;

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

function isRemoteBot(bot: RuntimeBot, localHostId?: string): boolean {
  return Boolean((bot.homeHostId && localHostId && bot.homeHostId !== localHostId) || bot.ownershipStatus === "remote_online");
}

function isNotifiableBot(bot: RuntimeBot | undefined): bot is RuntimeBot {
  return Boolean(bot && !bot.hidden && !excludedOwnership(bot));
}

function isBotReplyMessage(message: Message, bot: RuntimeBot): boolean {
  if (message.author.kind !== "bot") return false;
  const collab = message.collaboration;
  if (collab && collab.fromBotId !== bot.id) return false;
  return true;
}

function candidatePriority(kind: NotificationCandidateKind): number {
  switch (kind) {
    case "work_done":
    case "work_failed":
      return 3;
    case "ask":
      return 2;
    case "message":
      return 1;
  }
}

export function evaluateNotificationPolicy(
  candidate: Pick<NotificationCandidate, "kind" | "botId">,
  visibility: NotificationVisibility,
  settings: NotificationSettings,
  lastMessageNotifiedAt: number | undefined,
  now: number,
  cooldownMs = DEFAULT_MESSAGE_COOLDOWN_MS,
): NotificationDecision {
  if (!settings.enabled) return { notify: false, reason: "disabled" };
  if (settings.mutedBotIds?.has(candidate.botId)) {
    return { notify: false, reason: "bot_muted" };
  }
  if (settings.onlyWhenInactive && visibility.lifecycle === "active") {
    return { notify: false, reason: "window_active" };
  }
  if (
    visibility.lifecycle === "active" &&
    !visibility.modalCoversChat &&
    visibility.currentBotId === candidate.botId
  ) {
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

type TrackedWork = { state: Work["state"]; outcome?: Work["outcome"]; phase: Work["phase"] };

/**
 * Stateful transition tracker that converts live sidecar snapshots/deltas/work updates into
 * deduplicated, anti-disturb-filtered desktop notification payloads.
 */
export class DesktopNotificationController {
  private initialized = false;
  private seenMessageIds = new Set<string>();
  private workStates = new Map<string, TrackedWork>();
  private notifiedWorkEnds = new Map<string, number>();
  private remoteDoneWorkIds = new Map<string, Set<string>>();
  private lastMessageNotifiedAtByBot = new Map<string, number>();
  private readonly cooldownMs: number;

  constructor(options?: { cooldownMs?: number }) {
    this.cooldownMs = options?.cooldownMs ?? DEFAULT_MESSAGE_COOLDOWN_MS;
  }

  private rememberMessageId(id: string) {
    if (this.seenMessageIds.has(id)) return;
    if (this.seenMessageIds.size >= MAX_SEEN_MESSAGE_IDS) {
      const oldest = this.seenMessageIds.values().next().value;
      if (oldest !== undefined) this.seenMessageIds.delete(oldest);
    }
    this.seenMessageIds.add(id);
  }

  private seedBaseline(snapshot: SnapshotView) {
    this.initialized = true;
    this.seenMessageIds.clear();
    for (const message of snapshot.messages) this.rememberMessageId(message.id);
    this.workStates.clear();
    for (const work of snapshot.works) {
      this.workStates.set(work.id, { state: work.state, outcome: work.outcome, phase: work.phase });
    }
    this.remoteDoneWorkIds.clear();
    const localHostId = snapshot.localHost?.hostId;
    for (const bot of snapshot.bots) {
      if (isRemoteBot(bot, localHostId) && bot.recentDoneWorkIds) {
        this.remoteDoneWorkIds.set(bot.id, new Set(bot.recentDoneWorkIds.map(item => item.id)));
      }
    }
  }

  private filterCandidates(
    candidates: NotificationCandidate[],
    visibility: NotificationVisibility,
    settings: NotificationSettings,
    now: number,
  ): DesktopNotificationPayload[] {
    const out: DesktopNotificationPayload[] = [];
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
      this.lastMessageNotifiedAtByBot.set(candidate.botId, now);
      out.push(candidate.payload);
    }
    return out;
  }

  private buildWorkCandidate(
    bot: RuntimeBot,
    work: Work,
    deliveryMessage?: Message,
  ): NotificationCandidate {
    const done = work.outcome === "done";
    return {
      kind: done ? "work_done" : "work_failed",
      botId: bot.id,
      workId: work.id,
      payload: {
        title: bot.name,
        subtitle: done ? "事项已完成" : "事项执行失败",
        body: summarizeWorkBody(work, deliveryMessage),
        tag: `work:${work.id}`,
        botId: bot.id,
        workId: work.id,
      },
    };
  }

  private buildMessageCandidate(bot: RuntimeBot, message: Message): NotificationCandidate {
    if (message.kind === "ask") {
      return {
        kind: "ask",
        botId: bot.id,
        ...(message.workId ? { workId: message.workId } : {}),
        payload: {
          title: bot.name,
          subtitle: "需要你确认",
          body: summarizeMessageBody(message),
          tag: `ask:${message.id}`,
          botId: bot.id,
          ...(message.workId ? { workId: message.workId } : {}),
        },
      };
    }
    const workSubtitle = message.kind === "result" && message.workTitle?.trim()
      ? `事项「${truncateChars(message.workTitle.trim(), 28)}」已完成`
      : undefined;
    return {
      kind: message.kind === "result" ? "work_done" : "message",
      botId: bot.id,
      ...(message.workId ? { workId: message.workId } : {}),
      payload: {
        title: bot.name,
        ...(workSubtitle ? { subtitle: workSubtitle } : {}),
        body: summarizeMessageBody(message),
        tag: message.workId && message.kind === "result" ? `work:${message.workId}` : `bot:${bot.id}:message`,
        botId: bot.id,
        ...(message.workId ? { workId: message.workId } : {}),
      },
    };
  }

  private isRecentlyNotifiedWork(workId: string | undefined, now: number): boolean {
    if (!workId) return false;
    const at = this.notifiedWorkEnds.get(workId);
    if (at === undefined) return false;
    return now - at <= WORK_MESSAGE_COALESCE_MS;
  }

  handleSnapshot(
    prev: SnapshotView,
    next: SnapshotView,
    flags: { isInitial: boolean; isReconnect: boolean },
    visibility: NotificationVisibility,
    settings: NotificationSettings,
    now = Date.now(),
  ): DesktopNotificationPayload[] {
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
    const prevBotIds = new Set(prev.bots.map(bot => bot.id));

    // Collect newly arrived messages first so work completion can enrich its body with the matching delivery reply.
    const newMessages: Message[] = [];
    for (const message of next.messages) {
      if (!this.seenMessageIds.has(message.id)) {
        this.rememberMessageId(message.id);
        newMessages.push(message);
      }
    }
    const deliveryByWorkId = new Map<string, Message>();
    for (const message of newMessages) {
      if (message.workId && (message.kind === "result" || message.kind === "notice")) {
        deliveryByWorkId.set(message.workId, message);
      }
    }

    const candidates: NotificationCandidate[] = [];
    const endedWorkIdsInBatch = new Set<string>();

    for (const work of next.works) {
      const prior = this.workStates.get(work.id);
      this.workStates.set(work.id, { state: work.state, outcome: work.outcome, phase: work.phase });
      if (work.state === "open") {
        this.notifiedWorkEnds.delete(work.id);
        continue;
      }
      if (
        work.state === "ended" &&
        (work.outcome === "done" || work.outcome === "failed") &&
        prior?.state !== "ended" &&
        !this.notifiedWorkEnds.has(work.id)
      ) {
        this.notifiedWorkEnds.set(work.id, now);
        endedWorkIdsInBatch.add(work.id);
        const bot = botById.get(work.ownerBotId);
        if (isNotifiableBot(bot)) {
          candidates.push(this.buildWorkCandidate(bot, work, deliveryByWorkId.get(work.id)));
        }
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
        if (seen.has(item.id) || this.notifiedWorkEnds.has(item.id)) continue;
        this.notifiedWorkEnds.set(item.id, now);
        endedWorkIdsInBatch.add(item.id);
        candidates.push({
          kind: "work_done",
          botId: bot.id,
          workId: item.id,
          payload: {
            title: bot.name,
            subtitle: "事项已完成",
            body: "后台事项已完成，点击查看结果",
            tag: `work:${item.id}`,
            botId: bot.id,
            workId: item.id,
          },
        });
      }
    }

    // Coalesce multiple new messages per Bot in a single snapshot to the highest-priority / latest one.
    const perBotMessage = new Map<string, NotificationCandidate>();
    for (const message of newMessages) {
      if (message.workId && (endedWorkIdsInBatch.has(message.workId) || this.isRecentlyNotifiedWork(message.workId, now))) {
        if (message.kind === "result" || message.kind === "notice") continue;
      }
      const bot = botByThreadId.get(message.threadId);
      if (!isNotifiableBot(bot)) continue;
      if (!isBotReplyMessage(message, bot)) continue;
      const nextCandidate = this.buildMessageCandidate(bot, message);
      const existing = perBotMessage.get(bot.id);
      if (!existing || candidatePriority(nextCandidate.kind) >= candidatePriority(existing.kind)) {
        perBotMessage.set(bot.id, nextCandidate);
      }
    }
    for (const candidate of perBotMessage.values()) candidates.push(candidate);

    return this.filterCandidates(candidates, visibility, settings, now);
  }

  handleThreadDelta(
    next: SnapshotView,
    deltaMessages: readonly Message[],
    visibility: NotificationVisibility,
    settings: NotificationSettings,
    now = Date.now(),
  ): DesktopNotificationPayload[] {
    if (!this.initialized || deltaMessages.length === 0) return [];
    const botByThreadId = new Map(next.bots.map(bot => [bot.threadId, bot]));
    const perBot = new Map<string, NotificationCandidate>();

    for (const message of deltaMessages) {
      if (this.seenMessageIds.has(message.id)) continue;
      this.rememberMessageId(message.id);
      if (
        message.workId &&
        (message.kind === "result" || message.kind === "notice") &&
        this.isRecentlyNotifiedWork(message.workId, now)
      ) {
        continue;
      }
      const bot = botByThreadId.get(message.threadId);
      if (!isNotifiableBot(bot)) continue;
      if (!isBotReplyMessage(message, bot)) continue;
      const candidate = this.buildMessageCandidate(bot, message);
      const existing = perBot.get(bot.id);
      if (!existing || candidatePriority(candidate.kind) >= candidatePriority(existing.kind)) {
        perBot.set(bot.id, candidate);
      }
    }

    return this.filterCandidates([...perBot.values()], visibility, settings, now);
  }

  handleWorkUpdated(
    next: SnapshotView,
    work: Work,
    visibility: NotificationVisibility,
    settings: NotificationSettings,
    now = Date.now(),
  ): DesktopNotificationPayload[] {
    if (!this.initialized) return [];
    const prior = this.workStates.get(work.id);
    this.workStates.set(work.id, { state: work.state, outcome: work.outcome, phase: work.phase });
    if (work.state === "open") {
      this.notifiedWorkEnds.delete(work.id);
      return [];
    }
    if (
      work.state !== "ended" ||
      (work.outcome !== "done" && work.outcome !== "failed") ||
      prior?.state === "ended" ||
      this.notifiedWorkEnds.has(work.id)
    ) {
      return [];
    }
    this.notifiedWorkEnds.set(work.id, now);
    const bot = next.bots.find(item => item.id === work.ownerBotId);
    if (!isNotifiableBot(bot)) return [];
    return this.filterCandidates([this.buildWorkCandidate(bot, work)], visibility, settings, now);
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
      mutedBotIds: new Set(prefs.mutedNotificationBotIds),
    };
  });
}

function dispatchTransition(transition: RuntimeTransition) {
  const visibility = currentVisibility();
  const settings = currentSettings();
  let payloads: DesktopNotificationPayload[] = [];
  if (transition.kind === "snapshot") {
    payloads = controller.handleSnapshot(
      transition.previous,
      transition.next,
      { isInitial: transition.isInitial, isReconnect: transition.isReconnect },
      visibility,
      settings,
    );
  } else if (transition.kind === "thread.delta") {
    payloads = controller.handleThreadDelta(
      transition.next,
      transition.messages,
      visibility,
      settings,
    );
  } else if (transition.kind === "work.updated") {
    payloads = controller.handleWorkUpdated(
      transition.next,
      transition.work,
      visibility,
      settings,
    );
  }
  for (const payload of payloads) {
    void sendDesktopNotification(payload);
  }
}

export function handleNotificationActivation(activation: { botId?: string | null; workId?: string | null }) {
  if (desktopAvailable) {
    try { Window.orderFront(); } catch {}
  }
  const botId = activation.botId?.trim();
  if (!botId) return;
  const exists = untracked(() => bots().some(bot => bot.id === botId));
  if (exists) openBot(botId);
}

/** Wire runtime transitions and OS notification click activations once per app mount. */
export function connectDesktopNotifications() {
  if (connected) return;
  connected = true;
  subscribeRuntimeTransitions(dispatchTransition);
  startDesktopNotificationActivationLoop(handleNotificationActivation);
}
