import { RECENT_DONE_WORK_LIMIT, type Attention, type Bot, type DoneWorkRef, type Message, type Snapshot } from "../protocol.ts";
import { botPreview, doneWorkCount, nonNegativeTime, recentDoneWorkIds, unreadCount } from "../wire.ts";
import type { ControlPacket, DirectoryEntry, PeerBotView } from "./types.ts";

// The prefix includes the authenticated host. Ledger IDs stay untouched on the owner.
export function peerId(host: string, id: string): string {
  return `peer/${encodeURIComponent(host)}/${id}`;
}

export function ownerId(host: string, id: string): string {
  const prefix = peerId(host, "");
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

// Directory packets are decoded separately from the desktop wire. Ignore malformed or
// incomplete summaries without dropping the Bot or its running count.
export function doneSummary(b: Pick<Bot, "doneWorkCount" | "recentDoneWorkIds">) {
  const count = b.doneWorkCount, recent = b.recentDoneWorkIds;
  return doneWorkCount(count) && recentDoneWorkIds(recent) && recent.length === Math.min(count, RECENT_DONE_WORK_LIMIT) &&
    new Set(recent.map(work => work.id)).size === recent.length ? { doneWorkCount: count, recentDoneWorkIds: recent } : {};
}

export function previewSummary(b: Pick<Bot, "preview">): Pick<Bot, "preview"> {
  return botPreview(b.preview) ? { preview: { text: b.preview.text.slice(0, 160), time: b.preview.time } } : {};
}

export function readSummary(
  b: Pick<Bot, "readAt" | "markedUnread" | "unreadCount" | "seenDoneWorkIds">,
): Pick<Bot, "readAt" | "markedUnread" | "unreadCount" | "seenDoneWorkIds"> {
  return {
    ...(nonNegativeTime(b.readAt) ? { readAt: b.readAt } : {}),
    ...(b.markedUnread === true ? { markedUnread: true } : {}),
    ...(unreadCount(b.unreadCount) && b.unreadCount > 0 ? { unreadCount: b.unreadCount } : {}),
    ...(Array.isArray(b.seenDoneWorkIds) && b.seenDoneWorkIds.every((id) => typeof id === "string")
      ? { seenDoneWorkIds: [...new Set(b.seenDoneWorkIds)] }
      : {}),
  };
}

export function directoryBot(b: Bot): Bot {
  return {
    id: b.id, threadId: b.threadId, name: b.name, color: b.color, shape: b.shape,
    ...(b.avatarStyle !== undefined ? { avatarStyle: b.avatarStyle } : {}),
    ...(b.avatarExpression !== undefined ? { avatarExpression: b.avatarExpression } : {}),
    ...(b.avatarMaterial !== undefined ? { avatarMaterial: b.avatarMaterial } : {}),
    ...(b.avatarView !== undefined ? { avatarView: b.avatarView } : {}),
    ...(b.avatarImage !== undefined ? { avatarImage: b.avatarImage } : {}),
    instructions: "", folders: [], workspace: "", modelConfigId: "",
    ...(b.createdAt !== undefined ? { createdAt: b.createdAt } : {}),
    ...(b.hidden ? { hidden: true } : {}),
    ...(b.pinned !== undefined ? { pinned: b.pinned } : {}),
    ...(b.pinnedAt !== undefined ? { pinnedAt: b.pinnedAt } : {}),
    ...(b.lastReplyAt !== undefined ? { lastReplyAt: b.lastReplyAt } : {}),
    ...readSummary(b),
    ...previewSummary(b),
    ...(b.supervisor !== undefined ? { supervisor: b.supervisor } : {}),
    ...(b.homeHostId !== undefined ? { homeHostId: b.homeHostId } : {}),
    ...(b.ownerEpoch !== undefined ? { ownerEpoch: b.ownerEpoch } : {}),
    ...(b.placement !== undefined ? { placement: b.placement } : {}),
    ...(b.migratable !== undefined ? { migratable: b.migratable } : {}),
    ...(b.ownershipStatus !== undefined ? { ownershipStatus: b.ownershipStatus } : {}),
    ...(b.runningWorkCount !== undefined ? { runningWorkCount: b.runningWorkCount } : {}),
    ...doneSummary(b),
  };
}

export function emptyDirectory(hostId: string, hostLabel: string, seq: number, bots: Bot[]): PeerBotView {
  return { hostId, hostLabel, seq, bots, threads: bots.map(b => ({ id: b.threadId, kind: "dm",
    members: [{ kind: "bot", id: b.id }], conversationId: "" })), messages: [], works: [], assignments: [],
    attentions: [], artifacts: [], rules: [], routines: [], memories: [], typing: {}, errors: {} };
}

export function compactDirectory(view: PeerBotView, requestId: string, messages?: Message[]): Extract<ControlPacket, { kind: "directory.page" }> {
  const previews = new Map<string, Message>();
  for (const m of messages ?? []) previews.set(m.threadId, m);
  return { kind: "directory.page", requestId, canCreate: true, previewVersion: 1, panelVersion: 2, routineVersion: 2, fileTransferVersion: 1, seq: view.seq, label: view.hostLabel,
    bots: view.bots.map(b => {
      const { id, threadId, name, color, shape, avatarStyle, avatarExpression, avatarMaterial, avatarView, avatarImage, createdAt, pinned, pinnedAt, lastReplyAt, supervisor, ownerEpoch, migratable, runningWorkCount, hidden } = b;
      return {
        id, threadId, name, color, shape,
        ...(avatarStyle !== undefined ? { avatarStyle } : {}),
        ...(avatarExpression !== undefined ? { avatarExpression } : {}),
        ...(avatarMaterial !== undefined ? { avatarMaterial } : {}),
        ...(avatarView !== undefined ? { avatarView } : {}),
        ...(avatarImage !== undefined ? { avatarImage } : {}),
        ...(hidden ? { hidden } : {}),
        ...previewEntry(previews.get(threadId)), ...(createdAt !== undefined ? { createdAt } : {}),
        ...(pinned !== undefined ? { pinned } : {}), ...(pinnedAt !== undefined ? { pinnedAt } : {}),
        ...(lastReplyAt !== undefined ? { lastReplyAt } : {}), ...readSummary(b), ...(supervisor ? { supervisor } : {}),
        ...(ownerEpoch !== undefined ? { ownerEpoch } : {}), ...(migratable ? { migratable } : {}), ...(runningWorkCount ? { runningWorkCount } : {}),
        ...doneSummary(b),
      };
    }) };
}
function previewEntry(message?: Message): Pick<DirectoryEntry, "preview"> {
  if (!message) return {};
  const text = (message.text || message.files?.[0]?.name || (message.images?.length ? "图片" : "")).replace(/\s+/g, " ").slice(0, 160);
  return { preview: { text, time: message.createdAt } };
}
export function expandDirectory(hostId: string, label: string, seq: number, entries: DirectoryEntry[]) {
  return emptyDirectory(hostId, label, seq, entries.map(b => ({ ...b, homeHostId: hostId,
    instructions: "", folders: [], workspace: "", modelConfigId: "", placement: "active" })));
}

export function receiveDirectory(host: string, view: PeerBotView, localLegacy: ReadonlySet<string> = new Set()): PeerBotView {
  const bots = view.bots.filter(b => (!b.homeHostId || b.homeHostId === host) && b.placement !== "archived_out" &&
    b.ownershipStatus !== "fenced_out" && b.ownershipStatus !== "promoted_superseded").map(b => ({
    ...directoryBot(b), id: b.migratable && !localLegacy.has(b.id) ? b.id : peerId(host, b.id),
    threadId: b.migratable && !localLegacy.has(b.threadId) ? b.threadId : peerId(host, b.threadId), homeHostId: host,
  }));
  return emptyDirectory(host, view.hostLabel, view.seq, bots);
}

export function peerMessage(host: string, bot: Bot, m: Message): Message {
  return { ...m, id: peerId(host, m.id), threadId: bot.threadId,
    ...(m.replyTo ? { replyTo: peerId(host, m.replyTo) } : {}),
    ...(m.attentionId && bot.share?.role === "guest" ? { attentionId: peerId(host, m.attentionId) } : {}),
    ...(m.author.kind === "bot" ? { author: { ...m.author, id: bot.id } } : {}) };
}

export function peerAttention(host: string, bot: Bot, a: Attention): Attention {
  return { ...a, id: peerId(host, a.id), botId: bot.id, threadId: bot.threadId };
}

export function runningCounts(works: Snapshot["works"]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const work of works) if (isRunningWork(work)) {
    counts.set(work.ownerBotId, (counts.get(work.ownerBotId) ?? 0) + 1);
  }
  return counts;
}

export const isRunningWork = (work: Pick<Snapshot["works"][number], "state" | "phase">) => work.state === "open" && work.phase === "running";
export const isDoneWork = (work: Pick<Snapshot["works"][number], "state" | "outcome">) => work.state === "ended" && work.outcome === "done";

export function doneCounts(works: Snapshot["works"]): Map<string, { doneWorkCount: number; recentDoneWorkIds: DoneWorkRef[] }> {
  const byBot = new Map<string, DoneWorkRef[]>();
  for (const work of works) if (isDoneWork(work)) {
    const refs = byBot.get(work.ownerBotId) ?? [];
    refs.push({ id: work.id, at: work.updatedAt });
    byBot.set(work.ownerBotId, refs);
  }
  return new Map([...byBot].map(([botId, refs]) => [botId, {
    doneWorkCount: refs.length,
    recentDoneWorkIds: refs.sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1)).slice(0, RECENT_DONE_WORK_LIMIT),
  }]));
}
