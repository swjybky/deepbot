import { isRecord } from "../wire-values.ts";
import type { ConversationId, EntryRecord, Tx } from "@earendil-works/pi-durable";
import {
  CHAT_HISTORY_MAX_PAGE_SIZE,
  CHAT_HISTORY_PAGE_SIZE,
  CHAT_RECENT_WINDOW,
  type Attention,
  type Bot,
  type EventPayload,
  type HostedMessageImage,
  type Message,
  type MessageWorkRole,
  type Report,
  type ThreadHistorySummary,
  type ThreadRunState,
} from "../protocol.ts";
import {
  addMessage,
  changed,
  clearThreadActivity,
  copy,
  MessageArchivePageDoc,
  messageArchiveKey,
  replyPreviewText,
  type Ledger,
  type ThreadArchiveMeta,
} from "../work/ledger.ts";
import { extractMarkdownImageTargets } from "./preview-source.ts";
import {
  extractImagePathsFromText,
  extractProducedPathsFromToolCall,
  extractTurnEvidenceFromPiEntries,
  snapshotOutboundMarkdownImages,
} from "./outbound-images.ts";
import type { BridgeCallRecord } from "./bridge-mcp.ts";
import { ctx } from "./conversation-values.ts";
import { assertGuestThread, messageVisibleToGuest, shareUnavailable, type GuestPrincipal } from "../multihost/share-access.ts";
import type { DeepBotApp } from "./app.ts";

const MAX_RECENT_LEDGER_REQUESTS = 512;

type ThreadHistoryView = Pick<Ledger, "seq" | "messageArchives"> & {
  data: Pick<Ledger["data"], "threads" | "messages" | "attentions" | "typing" | "chatActivity" | "chatTools" | "errors">;
};

function threadAttentionsForPage(
  l: ThreadHistoryView,
  threadId: string,
  messages: readonly Message[],
  includeOpen: boolean,
): Attention[] {
  const referenced = new Set(messages.flatMap(m => [m.attentionId, m.attentionReplyTo]).filter((id): id is string => Boolean(id)));
  return copy(
    l.data.attentions.filter(
      a => a.threadId === threadId && ((includeOpen && a.state === "open") || referenced.has(a.id)),
    ),
  );
}

async function appendArchivedMessages(
  app: DeepBotApp,
  tx: Tx,
  threadId: string,
  meta: ThreadArchiveMeta,
  overflow: readonly Message[],
) {
  let idx = 0;
  while (idx < overflow.length) {
    const appendToLast = meta.chunkCount > 0 && meta.lastChunkSize < CHAT_HISTORY_PAGE_SIZE;
    const chunkIndex = appendToLast ? meta.chunkCount - 1 : meta.chunkCount;
    const take = appendToLast ? CHAT_HISTORY_PAGE_SIZE - meta.lastChunkSize : CHAT_HISTORY_PAGE_SIZE;
    const slice = overflow.slice(idx, idx + take);
    const chunkDoc = await tx.doc(
      MessageArchivePageDoc,
      app.root.id,
      messageArchiveKey(threadId, chunkIndex),
      null,
    );
    chunkDoc.messages = appendToLast ? [...copy(chunkDoc.messages), ...copy(slice)] : copy(slice);
    if (!appendToLast) meta.chunkCount += 1;
    meta.lastChunkSize = chunkDoc.messages.length;
    meta.archivedCount += slice.length;
    rememberChunkHints(app, threadId, chunkIndex, slice);
    idx += slice.length;
  }
}

export function rememberChunkHints(app: DeepBotApp, threadId: string, chunkIndex: number, messages: readonly Message[]) {
  if (app.messageChunkHint.size > 4096) app.messageChunkHint.clear();
  for (const m of messages) app.messageChunkHint.set(m.id, { threadId, chunkIndex });
}

export function syncThreadHistorySummary(l: Ledger) {
  const archived = l.messageArchives ?? {};
  const oldestLive = new Map<string, string>();
  const threadIds = new Set<string>();
  for (const t of l.data.threads) threadIds.add(t.id);
  for (const id of Object.keys(archived)) threadIds.add(id);
  for (const m of l.data.messages) {
    threadIds.add(m.threadId);
    if (!oldestLive.has(m.threadId)) oldestLive.set(m.threadId, m.id);
  }
  const next: Record<string, ThreadHistorySummary> = {};
  for (const threadId of threadIds) {
    const archivedCount = archived[threadId]?.archivedCount ?? 0;
    const oldestMessageId = oldestLive.get(threadId);
    next[threadId] = {
      hasMore: archivedCount > 0,
      archivedCount,
      ...(oldestMessageId ? { oldestMessageId } : {}),
    };
  }
  if (JSON.stringify(l.data.threadHistory ?? {}) !== JSON.stringify(next)) {
    l.data.threadHistory = next;
  }
}

export function pruneLedgerRequests(l: Ledger) {
  const keys = Object.keys(l.requests);
  if (keys.length <= MAX_RECENT_LEDGER_REQUESTS) return;
  const pinned = new Set<string>();
  for (const m of l.data.messages) pinned.add(m.requestId);
  let nonPinnedCount = 0;
  for (const key of keys) {
    if (key.startsWith("review:") || pinned.has(key)) pinned.add(key);
    else nonPinnedCount++;
  }
  if (nonPinnedCount <= MAX_RECENT_LEDGER_REQUESTS) return;
  let skip = nonPinnedCount - MAX_RECENT_LEDGER_REQUESTS;
  const nextRequests: Record<string, string> = {};
  for (const key of keys) {
    if (!pinned.has(key) && skip > 0) {
      skip--;
      continue;
    }
    nextRequests[key] = l.requests[key]!;
  }
  l.requests = nextRequests;
}

export async function archiveOverflowMessages(app: DeepBotApp, tx: Tx, l: Ledger) {
  let needsBackfill = false;
  for (const m of l.data.messages) {
    if (m.replyTo && m.replyText === undefined) {
      needsBackfill = true;
      break;
    }
  }
  const messages = needsBackfill ? l.data.messages.map((m) => copy(m)) : l.data.messages;
  if (needsBackfill) {
    const byThread = new Map<string, Map<string, Message>>();
    for (const m of messages) {
      let map = byThread.get(m.threadId);
      if (!map) {
        map = new Map();
        byThread.set(m.threadId, map);
      }
      map.set(m.id, m);
    }
    for (const m of messages) {
      if (!m.replyTo || m.replyText !== undefined) continue;
      const target = byThread.get(m.threadId)?.get(m.replyTo);
      const preview = target ? replyPreviewText(target) : undefined;
      if (preview) m.replyText = preview;
    }
  }
  const counts = new Map<string, number>();
  for (const m of messages) counts.set(m.threadId, (counts.get(m.threadId) ?? 0) + 1);
  const overflowByThread = new Map<string, Message[]>();
  for (const [threadId, count] of counts) {
    if (count > CHAT_RECENT_WINDOW) overflowByThread.set(threadId, []);
  }
  if (overflowByThread.size > 0) {
    const remainingOverflow = new Map<string, number>();
    for (const threadId of overflowByThread.keys()) {
      remainingOverflow.set(threadId, counts.get(threadId)! - CHAT_RECENT_WINDOW);
    }
    const kept: Message[] = [];
    for (const m of messages) {
      const rem = remainingOverflow.get(m.threadId) ?? 0;
      if (rem > 0) {
        overflowByThread.get(m.threadId)!.push(m);
        remainingOverflow.set(m.threadId, rem - 1);
      } else {
        kept.push(m);
      }
    }
    l.data.messages = copy(kept);
    const nextArchives: Record<string, ThreadArchiveMeta> = l.messageArchives
      ? copy(l.messageArchives)
      : {};
    for (const [threadId, overflow] of overflowByThread) {
      const meta: ThreadArchiveMeta = nextArchives[threadId]
        ? { ...nextArchives[threadId]! }
        : { chunkCount: 0, archivedCount: 0, lastChunkSize: 0 };
      await appendArchivedMessages(app, tx, threadId, meta, overflow);
      nextArchives[threadId] = meta;
    }
    l.messageArchives = nextArchives;
  } else if (needsBackfill) {
    l.data.messages = messages;
  }
  pruneLedgerRequests(l);
  syncThreadHistorySummary(l);
}

export async function archiveOverflowForThread(
  app: DeepBotApp,
  tx: Tx,
  l: Ledger,
  threadId: string,
): Promise<ThreadHistorySummary | undefined> {
  const indices: number[] = [];
  for (let i = 0; i < l.data.messages.length; i++) {
    if (l.data.messages[i]!.threadId === threadId) indices.push(i);
  }
  if (indices.length > CHAT_RECENT_WINDOW) {
    const overflowCount = indices.length - CHAT_RECENT_WINDOW;
    const overflowIndices = indices.slice(0, overflowCount);
    const overflow = overflowIndices.map((idx) => copy(l.data.messages[idx]!));
    if (overflow.some((m) => m.replyTo && m.replyText === undefined)) {
      const byId = new Map<string, Message>();
      for (const idx of indices) {
        const msg = l.data.messages[idx]!;
        byId.set(msg.id, msg);
      }
      for (const m of overflow) {
        if (!m.replyTo || m.replyText !== undefined) continue;
        const target = byId.get(m.replyTo);
        const preview = target ? replyPreviewText(target) : undefined;
        if (preview) m.replyText = preview;
      }
    }
    for (let i = overflowIndices.length - 1; i >= 0; i--) {
      l.data.messages.splice(overflowIndices[i]!, 1);
    }
    if (!l.messageArchives) l.messageArchives = {};
    if (!l.messageArchives[threadId]) {
      l.messageArchives[threadId] = { chunkCount: 0, archivedCount: 0, lastChunkSize: 0 };
    }
    await appendArchivedMessages(app, tx, threadId, l.messageArchives[threadId]!, overflow);
  }
  pruneLedgerRequests(l);
  const archivedCount = l.messageArchives?.[threadId]?.archivedCount ?? 0;
  const oldestMessageId = l.data.messages.find((m) => m.threadId === threadId)?.id;
  const summary: ThreadHistorySummary = {
    hasMore: archivedCount > 0,
    archivedCount,
    ...(oldestMessageId ? { oldestMessageId } : {}),
  };
  if (!l.data.threadHistory) l.data.threadHistory = {};
  const prev = l.data.threadHistory[threadId];
  if (
    !prev ||
    prev.hasMore !== summary.hasMore ||
    prev.archivedCount !== summary.archivedCount ||
    prev.oldestMessageId !== summary.oldestMessageId
  ) {
    l.data.threadHistory[threadId] = summary;
    return copy(summary);
  }
  return undefined;
}

export async function findMessage(app: DeepBotApp, messageId: string, threadId?: string): Promise<Message | undefined> {
  const l = await app.ledgerSnapshot();
  const live = l.data.messages.find(m => m.id === messageId && (threadId === undefined || m.threadId === threadId));
  if (live) return copy(live);
  const hint = app.messageChunkHint.get(messageId);
  if (hint && (threadId === undefined || hint.threadId === threadId)) {
    const chunk = await app.harness.snapshot(
      MessageArchivePageDoc,
      app.root.id,
      messageArchiveKey(hint.threadId, hint.chunkIndex),
      ctx,
    );
    const hit = chunk?.messages.find(m => m.id === messageId);
    if (hit) return copy(hit);
  }
  const archives = l.messageArchives ?? {};
  const entries = threadId !== undefined
    ? (archives[threadId] ? [[threadId, archives[threadId]!] as const] : [])
    : Object.entries(archives);
  for (const [tid, meta] of entries) {
    for (let chunkIndex = meta.chunkCount - 1; chunkIndex >= 0; chunkIndex--) {
      const chunk = await app.harness.snapshot(
        MessageArchivePageDoc,
        app.root.id,
        messageArchiveKey(tid, chunkIndex),
        ctx,
      );
      if (!chunk) continue;
      rememberChunkHints(app, tid, chunkIndex, chunk.messages);
      const hit = chunk.messages.find(m => m.id === messageId);
      if (hit) return copy(hit);
    }
  }
  return undefined;
}

export async function readThreadHistory(app: DeepBotApp, threadId: string, beforeMessageId?: string, limit?: number) {
  return historyFrom(app, await app.ledgerSnapshot(), threadId, beforeMessageId, limit);
}

export async function readPeerThreadHistory(
  app: DeepBotApp,
  threadId: string,
  beforeMessageId: string | undefined,
  limit: number,
  authorize: (bot: Bot | undefined, seq: number) => void,
  guest?: GuestPrincipal,
) {
  const board = app.board;
  if (board) {
    let authFailed = false;
    try {
      return await app.root.commit(async tx => {
        const { core, seq, bot } = await board.chatHeader(tx, threadId);
        try { authorize(bot ? copy(bot) : undefined, seq); } catch (e) { authFailed = true; throw e; }
        const data = await board.chatData(tx, threadId, core);
        return historyFrom(
          app,
          { seq, data, ...(core.messageArchives ? { messageArchives: core.messageArchives } : {}) },
          threadId,
          beforeMessageId,
          limit,
          chunkIndex => tx.doc(MessageArchivePageDoc, app.root.id, messageArchiveKey(threadId, chunkIndex), null),
          guest,
        );
      }, ctx);
    } catch (e) {
      if (authFailed) throw e;
      // If a narrow read can't establish the projection, retry from the legacy ledger, including ownership.
    }
  }
  const l = await app.ledgerSnapshot();
  authorize(l.data.bots.find(b => b.threadId === threadId), l.seq);
  return historyFrom(app, l, threadId, beforeMessageId, limit, undefined, guest);
}

async function historyFrom(
  app: DeepBotApp,
  l: ThreadHistoryView,
  threadId: string,
  beforeMessageId?: string,
  limit?: number,
  readChunk = (chunkIndex: number): Promise<{ readonly messages: readonly Message[] } | undefined> =>
    app.harness.snapshot(MessageArchivePageDoc, app.root.id, messageArchiveKey(threadId, chunkIndex), ctx),
  guest?: GuestPrincipal,
): Promise<{ messages: Message[]; hasMore: boolean; nextCursor?: string; attentions: Attention[]; seq: number; run?: ThreadRunState; runError?: string }> {
  if (!l.data.threads.some(t => t.id === threadId)) throw new Error("会话不存在");
  const pageSize = Math.min(
    CHAT_HISTORY_MAX_PAGE_SIZE,
    Math.max(1, limit !== undefined && Number.isFinite(limit) ? Math.trunc(limit) : CHAT_HISTORY_PAGE_SIZE),
  );
  const meta = l.messageArchives?.[threadId];
  const live = l.data.messages.filter(m => m.threadId === threadId);
  if (guest) {
    assertGuestThread(guest, guest.botId, threadId);
    let pastCursor = !beforeMessageId;
    const selected: Message[] = [];
    const scan = (messages: readonly Message[]) => {
      for (let index = messages.length - 1; index >= 0 && selected.length <= pageSize; index--) {
        const message = messages[index]!;
        if (!pastCursor) pastCursor = message.id === beforeMessageId && messageVisibleToGuest(guest, message, l.data.attentions);
        else if (messageVisibleToGuest(guest, message, l.data.attentions)) selected.push(message);
      }
    };
    scan(live);
    const hint = beforeMessageId && !pastCursor ? app.messageChunkHint.get(beforeMessageId) : undefined;
    const start = hint?.threadId === threadId && hint.chunkIndex < (meta?.chunkCount ?? 0) ? hint.chunkIndex : (meta?.chunkCount ?? 0) - 1;
    for (let index = start; index >= 0 && selected.length <= pageSize; index--) {
      if (!guest.active()) throw shareUnavailable();
      const page = await readChunk(index);
      if (!page) continue;
      rememberChunkHints(app, threadId, index, page.messages);
      scan(page.messages);
    }
    const messages = selected.slice(0, pageSize).reverse(), nextCursor = messages[0]?.id;
    return {
      messages: copy(messages),
      hasMore: selected.length > pageSize,
      ...(nextCursor ? { nextCursor } : {}),
      attentions: threadAttentionsForPage(l, threadId, messages, !beforeMessageId),
      seq: l.seq,
      ...(!beforeMessageId ? { run: { typing: Boolean(l.data.typing[threadId]) } } : {}),
    };
  }
  if (!beforeMessageId) {
    const slice = live.slice(-pageSize);
    const hasMore = live.length > slice.length || (meta?.archivedCount ?? 0) > 0;
    const chatActivity = l.data.chatActivity?.[threadId];
    const chatTools = l.data.chatTools?.[threadId];
    return {
      messages: copy(slice),
      hasMore,
      ...(slice[0] ? { nextCursor: slice[0].id } : {}),
      attentions: threadAttentionsForPage(l, threadId, slice, true),
      seq: l.seq,
      ...(l.data.errors[threadId] ? { runError: l.data.errors[threadId] } : {}),
      // The run state at this page's seq, so a viewer opening the chat mid-reply starts where the owner is.
      run: {
        typing: Boolean(l.data.typing[threadId]),
        ...(chatActivity ? { chatActivity } : {}),
        ...(chatTools ? { chatTools: copy(chatTools) } : {}),
      },
    };
  }
  let collected: Message[] = [];
  let foundCursor = false;
  const liveIdx = live.findIndex(m => m.id === beforeMessageId);
  if (liveIdx >= 0) {
    const olderLive = live.slice(0, liveIdx);
    if (olderLive.length >= pageSize) {
      const slice = olderLive.slice(olderLive.length - pageSize);
      const hasMore = olderLive.length > slice.length || (meta?.archivedCount ?? 0) > 0;
      return {
        messages: copy(slice),
        hasMore,
        ...(slice[0] ? { nextCursor: slice[0].id } : {}),
        attentions: threadAttentionsForPage(l, threadId, slice, false),
        seq: l.seq,
      };
    }
    collected = [...olderLive];
    foundCursor = true;
  }
  if (!meta || meta.chunkCount === 0) {
    return {
      messages: copy(collected),
      hasMore: false,
      ...(collected[0] ? { nextCursor: collected[0].id } : {}),
      attentions: threadAttentionsForPage(l, threadId, collected, false),
      seq: l.seq,
    };
  }
  const hint = !foundCursor ? app.messageChunkHint.get(beforeMessageId) : undefined;
  const startChunk = !foundCursor && hint && hint.threadId === threadId && hint.chunkIndex >= 0 && hint.chunkIndex < meta.chunkCount
    ? hint.chunkIndex
    : meta.chunkCount - 1;
  let hasMore = false;
  for (let chunkIndex = startChunk; chunkIndex >= 0; chunkIndex--) {
    const chunk = await readChunk(chunkIndex);
    if (!chunk) continue;
    rememberChunkHints(app, threadId, chunkIndex, chunk.messages);
    let candidates: readonly Message[];
    if (!foundCursor) {
      const pos = chunk.messages.findIndex(m => m.id === beforeMessageId);
      if (pos < 0) continue;
      foundCursor = true;
      candidates = chunk.messages.slice(0, pos);
    } else {
      candidates = chunk.messages;
    }
    const need = pageSize - collected.length;
    if (candidates.length >= need) {
      const slice = candidates.slice(candidates.length - need);
      collected = [...slice, ...collected];
      hasMore = candidates.length > need || chunkIndex > 0;
      break;
    }
    collected = [...candidates, ...collected];
    if (chunkIndex === 0) hasMore = false;
  }
  return {
    messages: copy(collected),
    hasMore,
    ...(collected[0] ? { nextCursor: collected[0].id } : {}),
    attentions: threadAttentionsForPage(l, threadId, collected, false),
    seq: l.seq,
  };
}

export async function searchThreadMessages(app: DeepBotApp, threadId: string, terms: readonly string[], limit: number): Promise<Message[]> {
  const l = await app.ledgerSnapshot();
  const matches = (m: Message) => !terms.length || terms.some(t =>
    m.text.toLowerCase().includes(t) || m.files?.some(file => file.name.toLowerCase().includes(t)));
  const found: Message[] = [];
  const live = l.data.messages.filter(m => m.threadId === threadId);
  for (let i = live.length - 1; i >= 0 && found.length < limit; i--) {
    if (matches(live[i]!)) found.push(copy(live[i]!));
  }
  const meta = l.messageArchives?.[threadId];
  if (meta && found.length < limit) {
    for (let chunkIndex = meta.chunkCount - 1; chunkIndex >= 0 && found.length < limit; chunkIndex--) {
      const chunk = await app.harness.snapshot(
        MessageArchivePageDoc,
        app.root.id,
        messageArchiveKey(threadId, chunkIndex),
        ctx,
      );
      if (!chunk) continue;
      rememberChunkHints(app, threadId, chunkIndex, chunk.messages);
      for (let i = chunk.messages.length - 1; i >= 0 && found.length < limit; i--) {
        if (matches(chunk.messages[i]!)) found.push(copy(chunk.messages[i]!));
      }
    }
  }
  return found;
}

export async function sayMessage(
  app: DeepBotApp,
  input: {
    botId: string;
    threadId: string;
    text: string;
    requestId: string;
    workId?: string;
    workTitle?: string;
    workRole?: MessageWorkRole;
    hostedImages?: Record<string, HostedMessageImage>;
  },
) {
  let deltaCandidateSeq: number | undefined;
  let commit:
    | { seq: number; coveredByDelta: boolean; delta: Extract<EventPayload, { type: "thread.delta" }> }
    | undefined;
  try {
    commit = await app.root.commit(tx => app.editLedger(tx, async (l) => {
      const seqBefore = l.seq;
      const m = addMessage(l, {
        threadId: input.threadId,
        author: { kind: "bot", id: input.botId },
        kind: "text",
        text: input.text,
        requestId: input.requestId,
        ...(input.workId
          ? {
              workId: input.workId,
              ...(input.workTitle ? { workTitle: input.workTitle } : {}),
              workRole: input.workRole ?? "receipt",
            }
          : {}),
        ...(input.hostedImages ? { hostedImages: input.hostedImages } : {}),
      });
      clearThreadActivity(l, input.threadId);
      const threadHistory = await archiveOverflowForThread(app, tx, l, input.threadId);
      const bot = l.data.bots.find(b => b.threadId === input.threadId);
      const nextAct = l.data.chatActivity?.[input.threadId];
      const nextTools = l.data.chatTools?.[input.threadId];
      const coveredByDelta = app.recordDeltaCommit(seqBefore, l.seq);
      if (coveredByDelta) deltaCandidateSeq = l.seq;
      return {
        seq: l.seq,
        coveredByDelta,
        delta: {
          type: "thread.delta" as const,
          threadId: input.threadId,
          messages: [copy(m)],
          typing: Boolean(l.data.typing[input.threadId]),
          ...(nextAct ? { chatActivity: nextAct } : {}),
          ...(nextTools ? { chatTools: copy(nextTools) } : {}),
          ...(threadHistory ? { threadHistory } : {}),
          ...(bot?.lastReplyAt === undefined ? {} : { lastReplyAt: bot.lastReplyAt }),
          ...(bot?.unreadCount === undefined ? {} : { unreadCount: bot.unreadCount }),
        },
      };
    }, false), ctx);
    app.board?.commitCache();
  } catch (error) {
    if (deltaCandidateSeq !== undefined) app.deltaSeqs.delete(deltaCandidateSeq);
    throw error;
  }
  if (commit) {
    if (commit.coveredByDelta) app.lastPublishedSeq = Math.max(app.lastPublishedSeq, commit.seq);
    app.emitAgentEvent({ ...commit.delta, seq: commit.seq });
  }
}

export async function reactToMessage(app: DeepBotApp, threadId: string, messageId: string, emoji: string) {
  let deltaCandidateSeq: number | undefined;
  let commit:
    | { seq: number; coveredByDelta: boolean; delta: Extract<EventPayload, { type: "thread.delta" }> }
    | undefined;
  try {
    commit = await app.mutateState(async (l, tx) => {
      const seqBefore = l.seq;
      const live = l.data.messages.find(m => m.id === messageId && m.threadId === threadId);
      if (live) {
        live.reactions = [...new Set([...(live.reactions ?? []), emoji])];
        clearThreadActivity(l, threadId);
        changed(l);
        const coveredByDelta = app.recordDeltaCommit(seqBefore, l.seq);
        if (coveredByDelta) deltaCandidateSeq = l.seq;
        const nextAct = l.data.chatActivity?.[threadId];
        const nextTools = l.data.chatTools?.[threadId];
        return {
          seq: l.seq,
          coveredByDelta,
          delta: {
            type: "thread.delta" as const,
            threadId,
            messages: [copy(live)],
            typing: Boolean(l.data.typing[threadId]),
            ...(nextAct ? { chatActivity: nextAct } : {}),
            ...(nextTools ? { chatTools: copy(nextTools) } : {}),
          },
        };
      }
      const meta = l.messageArchives?.[threadId];
      if (!meta || meta.chunkCount === 0) throw new Error("消息不存在");
      const hint = app.messageChunkHint.get(messageId);
      const tryIndices = [
        ...(hint && hint.threadId === threadId && hint.chunkIndex >= 0 && hint.chunkIndex < meta.chunkCount ? [hint.chunkIndex] : []),
        ...Array.from({ length: meta.chunkCount }, (_, idx) => meta.chunkCount - 1 - idx).filter(idx => !hint || hint.threadId !== threadId || idx !== hint.chunkIndex),
      ];
      for (const chunkIndex of tryIndices) {
        const chunk = await tx.doc(MessageArchivePageDoc, app.root.id, messageArchiveKey(threadId, chunkIndex), null);
        const archived = chunk.messages.find(m => m.id === messageId && m.threadId === threadId);
        if (archived) {
          chunk.messages = chunk.messages.map(m =>
            m.id === messageId ? { ...m, reactions: [...new Set([...(m.reactions ?? []), emoji])] } : m,
          );
          changed(l);
          return undefined;
        }
      }
      throw new Error("消息不存在");
    });
  } catch (error) {
    if (deltaCandidateSeq !== undefined) app.deltaSeqs.delete(deltaCandidateSeq);
    throw error;
  }
  if (commit) {
    if (commit.coveredByDelta) app.lastPublishedSeq = Math.max(app.lastPublishedSeq, commit.seq);
    app.emitAgentEvent({ ...commit.delta, seq: commit.seq });
  }
}

export async function prepareOutboundHostedImages(
  app: DeepBotApp,
  input: {
    botId: string;
    text: string;
    workId?: string;
    guestTriggered?: boolean;
    userMessageIds?: readonly string[];
    conversationId?: string;
    piEntries?: readonly EntryRecord[];
    bridgeCalls?: readonly BridgeCallRecord[];
    extraProducedPaths?: readonly string[];
    extraOutputTexts?: readonly string[];
  },
): Promise<Record<string, HostedMessageImage> | undefined> {
  if (extractMarkdownImageTargets(input.text).length === 0) return undefined;
  const l = await app.ledgerSnapshot();
  const bot = l.data.bots.find((b) => b.id === input.botId);
  if (!bot) return undefined;
  const work = input.workId ? l.data.works.find((w) => w.id === input.workId && w.ownerBotId === bot.id) : undefined;

  let guestTriggered = Boolean(
    input.guestTriggered || work?.guestTouched || (work?.requestedBy && work.requestedBy !== "me"),
  );
  if (!guestTriggered) {
    const sourceIds = new Set<string>([
      ...(input.userMessageIds ?? []),
      ...(l.activeSources?.[bot.threadId] ?? []),
    ]);
    for (const id of sourceIds) {
      const msg =
        l.data.messages.find((m) => m.id === id && m.threadId === bot.threadId) ??
        (await findMessage(app, id, bot.threadId));
      if (msg?.author.kind === "person" && msg.author.id !== "me") {
        guestTriggered = true;
        break;
      }
    }
  }

  const roots = [
    ...(work ? [work.cwd] : []),
    ...app.rootsOf(bot, l),
  ];
  const cwd = work?.cwd ?? bot.workspace;
  const producedPaths = new Set<string>();
  const outputTexts: string[] = [];

  if (!guestTriggered) {
    const collectReport = (report: Report) => {
      extractImagePathsFromText(report.text, producedPaths);
      outputTexts.push(report.text);
      for (const ev of report.evidence ?? []) {
        if (ev.path) producedPaths.add(ev.path);
      }
    };
    for (const p of input.extraProducedPaths ?? []) producedPaths.add(p);
    for (const t of input.extraOutputTexts ?? []) outputTexts.push(t);
    const referencedWorkIds = new Set<string>(work ? [work.id] : []);

    let piEntries = input.piEntries;
    if (!piEntries) {
      const rawCid =
        input.conversationId ??
        l.data.threads.find((t) => t.id === bot.threadId)?.conversationId;
      const cidNum = rawCid ? Number(rawCid) : Number.NaN;
      if (Number.isInteger(cidNum) && cidNum > 0) {
        const conv = await app.harness.conversation(cidNum as ConversationId, ctx).catch(() => undefined);
        if (conv) {
          const recent = await conv.entries({ order: "descending" }, 64, undefined, ctx).catch(() => undefined);
          if (recent?.items.length) piEntries = [...recent.items].reverse();
        }
      }
    }
    if (piEntries?.length) {
      const piEvidence = extractTurnEvidenceFromPiEntries(piEntries);
      for (const p of piEvidence.producedPaths) producedPaths.add(p);
      outputTexts.push(...piEvidence.outputTexts);
      for (const wid of piEvidence.referencedWorkIds) referencedWorkIds.add(wid);
    }

    const agyEvidence = app.agyRuntime.activeFrontTurnEvidence(bot.threadId);
    for (const p of agyEvidence.producedPaths) producedPaths.add(p);
    outputTexts.push(...agyEvidence.outputTexts);
    const calls = [...(input.bridgeCalls ?? []), ...agyEvidence.calls];
    for (const call of calls) {
      if (call.isError) continue;
      if (
        (call.name === "work_detail" || call.name === "work_log" || call.name === "work_review") &&
        typeof call.args.workId === "string"
      ) {
        referencedWorkIds.add(call.args.workId);
      }
      const extracted = extractProducedPathsFromToolCall({
        name: call.name,
        rawInput: call.args,
        output: call.outputText,
        isError: call.isError,
      });
      for (const p of extracted.paths) producedPaths.add(p);
      outputTexts.push(...extracted.outputTexts);
    }

    for (const refWorkId of referencedWorkIds) {
      const refWork = l.data.works.find((w) => w.id === refWorkId && w.ownerBotId === bot.id);
      if (!refWork || refWork.guestTouched || (refWork.requestedBy && refWork.requestedBy !== "me")) continue;
      if (!roots.includes(refWork.cwd)) roots.push(refWork.cwd);
      for (const art of l.data.artifacts) {
        if (art.workId === refWork.id && art.path) producedPaths.add(art.path);
      }
      const assignmentIds = new Set(
        l.data.assignments.filter((a) => a.workId === refWork.id).map((a) => a.id),
      );
      if (refWork.assignmentId) assignmentIds.add(refWork.assignmentId);
      for (const report of l.reports) {
        if (assignmentIds.has(report.assignmentId)) collectReport(report);
      }
      if (app.board && refWork.assignmentId) {
        const ready = await app.root
          .commit(async (tx) => {
            const report = await app.board!.ready(tx, refWork.assignmentId!);
            return report && copy(report);
          }, ctx)
          .catch(() => undefined);
        if (ready) collectReport(ready);
      }
      if (l.data.assignments.some((a) => a.workId === refWork.id && a.assignee === "self")) {
        const logs = (await app.executionLog(refWork.id).catch(() => ({ items: [] }))).items;
        for (const entry of logs) {
          const isErr = isRecord(entry.details) && entry.details.isError === true;
          const extracted = extractProducedPathsFromToolCall({
            name: entry.tool,
            ...(entry.kind === "call" ? { rawInput: entry.details } : { output: entry.details }),
            isError: isErr,
          });
          for (const p of extracted.paths) producedPaths.add(p);
          outputTexts.push(...extracted.outputTexts);
        }
      }
    }
  }

  return snapshotOutboundMarkdownImages({
    dataDir: app.options.dataDir,
    images: app.imageProcessor,
    text: input.text,
    cwd,
    roots,
    allowRoots: l.data.settings.permissions.files,
    guestTriggered,
    turnProducedPaths: [...producedPaths],
    turnOutputTexts: outputTexts,
  });
}
