import type { Attention, Bot, Message, Snapshot } from "../protocol.ts";
import type { ControlPacket, DirectoryEntry, PeerBotView } from "./types.ts";

// The prefix includes the authenticated host. Ledger IDs stay untouched on the owner.
export function peerId(host: string, id: string): string {
  return `peer/${encodeURIComponent(host)}/${id}`;
}

export function ownerId(host: string, id: string): string {
  const prefix = peerId(host, "");
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

export function directoryBot(b: Bot): Bot {
  return {
    id: b.id, threadId: b.threadId, name: b.name, color: b.color, shape: b.shape,
    instructions: "", folders: [], workspace: "", modelConfigId: "",
    ...(b.createdAt !== undefined ? { createdAt: b.createdAt } : {}),
    ...(b.hidden ? { hidden: true } : {}),
    ...(b.pinned !== undefined ? { pinned: b.pinned } : {}),
    ...(b.pinnedAt !== undefined ? { pinnedAt: b.pinnedAt } : {}),
    ...(b.lastReplyAt !== undefined ? { lastReplyAt: b.lastReplyAt } : {}),
    ...(b.supervisor !== undefined ? { supervisor: b.supervisor } : {}),
    ...(b.homeHostId !== undefined ? { homeHostId: b.homeHostId } : {}),
    ...(b.ownerEpoch !== undefined ? { ownerEpoch: b.ownerEpoch } : {}),
    ...(b.placement !== undefined ? { placement: b.placement } : {}),
    ...(b.migratable !== undefined ? { migratable: b.migratable } : {}),
    ...(b.ownershipStatus !== undefined ? { ownershipStatus: b.ownershipStatus } : {}),
    ...(b.runningWorkCount !== undefined ? { runningWorkCount: b.runningWorkCount } : {}),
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
  return { kind: "directory.page", requestId, canCreate: true, previewVersion: 1, seq: view.seq, label: view.hostLabel,
    bots: view.bots.map(({ id, threadId, name, color, shape, createdAt, pinned, pinnedAt, lastReplyAt, supervisor, ownerEpoch, migratable, runningWorkCount, hidden }) => ({
      id, threadId, name, color, shape, ...(hidden ? { hidden } : {}),
      ...previewEntry(previews.get(threadId)), ...(createdAt !== undefined ? { createdAt } : {}),
      ...(pinned !== undefined ? { pinned } : {}), ...(pinnedAt !== undefined ? { pinnedAt } : {}),
      ...(lastReplyAt !== undefined ? { lastReplyAt } : {}), ...(supervisor ? { supervisor } : {}),
      ...(ownerEpoch !== undefined ? { ownerEpoch } : {}), ...(migratable ? { migratable } : {}), ...(runningWorkCount ? { runningWorkCount } : {}),
    })) };
}
function previewEntry(message?: Message): Pick<DirectoryEntry, "preview"> {
  if (!message) return {};
  const text = (message.text || (message.images?.length ? "图片" : "")).replace(/\s+/g, " ").slice(0, 160);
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
    ...(m.author.kind === "bot" ? { author: { ...m.author, id: bot.id } } : {}) };
}

export function peerAttention(host: string, bot: Bot, a: Attention): Attention {
  return { ...a, id: peerId(host, a.id), botId: bot.id, threadId: bot.threadId };
}

export function runningCounts(works: Snapshot["works"]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const work of works) if (work.state === "open" && work.phase === "running") {
    counts.set(work.ownerBotId, (counts.get(work.ownerBotId) ?? 0) + 1);
  }
  return counts;
}
