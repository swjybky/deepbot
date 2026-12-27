import { resolve, sep } from "node:path";
import {
  CHAT_RECENT_WINDOW,
  type Attention,
  type Bot,
  type EventPayload,
  type Message,
  type ShareAttentionPlaceholder,
  type Snapshot,
  type ThreadHistorySummary,
} from "../protocol.ts";
import type { ControlPacket } from "./types.ts";

export type ThreadDelta = Extract<EventPayload, { type: "thread.delta" }>;

export type ThreadDeltaTarget = {
  messages: Message[];
  attentions?: Attention[];
  attentionPlaceholders?: ShareAttentionPlaceholder[];
  typing: Record<string, boolean>;
  chatActivity?: Record<string, Snapshot["chatActivity"] extends Record<string, infer V> | undefined ? V : never>;
  chatTools?: Snapshot["chatTools"];
  errors: Record<string, string>;
  threadHistory?: Record<string, ThreadHistorySummary>;
};

export type PeerThreadWindow = ThreadDeltaTarget & {
  botId: string;
  epoch: number;
  lastUsed: number;
  attentions: Attention[];
  proof?: { limit: number; digest: string };
};

export function basenameSafe(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function isPreviewReply(packet: ControlPacket): boolean {
  return (
    packet.kind === "preview.meta" ||
    packet.kind === "preview.done" ||
    packet.kind === "preview.lease" ||
    packet.kind === "preview.error" ||
    packet.kind === "preview.inspect.res"
  );
}

export function safeJoinedPath(root: string, rel: string): string | undefined {
  const cleanRoot = resolve(root);
  const candidate = resolve(cleanRoot, rel);
  if (candidate === cleanRoot || !candidate.startsWith(`${cleanRoot}${sep}`)) {
    return undefined;
  }
  return candidate;
}

export function mergePeerAttentions(current: readonly Attention[], next: readonly Attention[]): Attention[] {
  const byId = new Map<string, Attention>();
  for (const a of current) byId.set(a.id, a);
  for (const a of next) byId.set(a.id, a);
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
}

export function mergePlaceholders(
  current: readonly ShareAttentionPlaceholder[] = [],
  next: readonly ShareAttentionPlaceholder[],
): ShareAttentionPlaceholder[] {
  const byId = new Map(current.map(card => [card.id, card]));
  for (const card of next) byId.set(card.id, card);
  return [...byId.values()];
}

/** Raises a Bot's reply time (and optional unread count) from an owner delta. Older or replayed deltas leave it unchanged. */
export function applyReplyTime(
  target: { bots: Bot[] },
  threadId: string,
  at: number | undefined,
  nextUnreadCount?: number,
): boolean {
  const index = target.bots.findIndex((b) => b.threadId === threadId);
  if (index < 0) return false;
  const current = target.bots[index]!;
  const raisedReply = at !== undefined && (current.lastReplyAt ?? 0) < at;
  const normalizedUnread = nextUnreadCount !== undefined && nextUnreadCount > 0 ? nextUnreadCount : undefined;
  const changedUnread = nextUnreadCount !== undefined && current.unreadCount !== normalizedUnread && (raisedReply || at === undefined || at >= (current.lastReplyAt ?? 0));
  if (!raisedReply && !changedUnread) return false;
  target.bots = target.bots.map((b, i) => {
    if (i !== index) return b;
    const next = { ...b, ...(raisedReply ? { lastReplyAt: at } : {}) };
    if (changedUnread) {
      if (normalizedUnread !== undefined) next.unreadCount = normalizedUnread;
      else delete next.unreadCount;
    }
    return next;
  });
  return true;
}

export function applyThreadDeltaToTarget(
  target: ThreadDeltaTarget,
  event: ThreadDelta,
): void {
  const existingIdx = new Map<string, number>();
  const mergedMessages = [...target.messages];
  for (let i = 0; i < mergedMessages.length; i++) existingIdx.set(mergedMessages[i]!.id, i);
  for (const m of event.messages) {
    const idx = existingIdx.get(m.id);
    if (idx === undefined) {
      existingIdx.set(m.id, mergedMessages.length);
      mergedMessages.push(m);
    } else {
      mergedMessages[idx] = m;
    }
  }
  const others: Message[] = [];
  const threadMsgs: Message[] = [];
  for (const m of mergedMessages) {
    if (m.threadId === event.threadId) threadMsgs.push(m);
    else others.push(m);
  }
  target.messages = others.concat(threadMsgs.slice(-CHAT_RECENT_WINDOW));
  if (event.attentions?.length && target.attentions) {
    target.attentions = mergePeerAttentions(target.attentions, event.attentions);
  }
  if (event.attentionPlaceholders?.length) {
    target.attentionPlaceholders = mergePlaceholders(target.attentionPlaceholders, event.attentionPlaceholders);
  }
  target.typing = { ...target.typing, [event.threadId]: event.typing };
  if (event.chatActivity) {
    target.chatActivity = { ...target.chatActivity, [event.threadId]: event.chatActivity };
  } else if (target.chatActivity) {
    const nextAct = { ...target.chatActivity };
    delete nextAct[event.threadId];
    target.chatActivity = nextAct;
  }
  if (event.chatTools) {
    target.chatTools = { ...target.chatTools, [event.threadId]: event.chatTools };
  } else if (target.chatTools?.[event.threadId]) {
    const nextTools = { ...target.chatTools };
    delete nextTools[event.threadId];
    target.chatTools = nextTools;
  }
  const nextErrors = { ...target.errors };
  if (event.error) nextErrors[event.threadId] = event.error;
  else delete nextErrors[event.threadId];
  target.errors = nextErrors;
  if (event.threadHistory) {
    target.threadHistory = { ...(target.threadHistory ?? {}), [event.threadId]: event.threadHistory };
  }
}

export function computeSnapshotDeltas(
  prev: Snapshot | undefined,
  next: Snapshot,
  subscriptions: Set<string>,
): EventPayload[] {
  if (!prev || !subscriptions.size) return [];
  const deltas: EventPayload[] = [];

  for (const thread of next.threads) {
    if (!subscriptions.has(thread.id)) continue;
    const nextMsgs = next.messages.filter((m) => m.threadId === thread.id);
    const prevMsgs = prev.messages.filter((m) => m.threadId === thread.id);
    const prevAtts = prev.attentions.filter((a) => a.threadId === thread.id);
    const nextAtts = next.attentions.filter((a) => a.threadId === thread.id);
    const prevTyping = Boolean(prev.typing[thread.id]);
    const nextTyping = Boolean(next.typing[thread.id]);
    const prevAct = prev.chatActivity?.[thread.id];
    const nextAct = next.chatActivity?.[thread.id];
    const prevTools = prev.chatTools?.[thread.id];
    const nextTools = next.chatTools?.[thread.id];
    const prevErr = prev.errors[thread.id];
    const nextErr = next.errors[thread.id];
    const msgChanged =
      nextMsgs.length !== prevMsgs.length ||
      nextMsgs.at(-1)?.id !== prevMsgs.at(-1)?.id ||
      nextMsgs.at(-1)?.text !== prevMsgs.at(-1)?.text;
    const prevAttMap = new Map(prevAtts.map((a) => [a.id, JSON.stringify(a)]));
    const attChanged =
      nextAtts.length !== prevAtts.length ||
      nextAtts.some((a) => prevAttMap.get(a.id) !== JSON.stringify(a));
    const toolsChanged = JSON.stringify(prevTools ?? null) !== JSON.stringify(nextTools ?? null);
    const bot = next.bots.find((b) => b.threadId === thread.id);
    if (msgChanged || attChanged || prevTyping !== nextTyping || prevAct !== nextAct || toolsChanged || prevErr !== nextErr) {
      const recentMessages = nextMsgs.slice(-10);
      const recentAttIds = new Set(recentMessages.map((m) => m.attentionId).filter((id): id is string => Boolean(id)));
      const deltaAttentions = nextAtts.filter(
        (a) => a.state === "open" || prevAttMap.get(a.id) !== JSON.stringify(a) || recentAttIds.has(a.id),
      );
      deltas.push({
        type: "thread.delta",
        threadId: thread.id,
        messages: recentMessages,
        typing: nextTyping,
        ...(nextAct ? { chatActivity: nextAct } : {}),
        ...(nextTools ? { chatTools: nextTools } : {}),
        ...(nextErr ? { error: nextErr } : {}),
        ...(deltaAttentions.length ? { attentions: deltaAttentions } : {}),
        ...(bot?.lastReplyAt === undefined ? {} : { lastReplyAt: bot.lastReplyAt }),
        ...(bot?.unreadCount === undefined ? {} : { unreadCount: bot.unreadCount }),
      });
    }
  }

  return deltas;
}
