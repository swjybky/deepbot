import { signal } from "nsh";
import type { ChatFile, ChatFileUpload, ChatImageUpload, Command } from "../../../../packages/agent/src/protocol";
import { guestRequestId } from "../../../../packages/agent/src/shared/guest-request";
import { clearPendingImagePreviews, registerPendingImagePreviews } from "./chat-images";
import { command, forgetCommand, requestId, type Message } from "./runtime";

export type PendingSendImage = ChatImageUpload & {
  id: string;
  mimeType: string;
  size: number;
  src: string;
};
export type PendingSendFile = ChatFile & ChatFileUpload;

export type StagedSendParams = {
  botId: string;
  threadId: string;
  grantId?: string;
  text: string;
  replyTo?: string;
  replyText?: string;
  workId?: string;
  images?: readonly PendingSendImage[];
  files?: readonly PendingSendFile[];
  /** Floor timestamp (e.g. latest message in thread) so new sends never sort above existing rows under clock skew. */
  minCreatedAt?: number;
};

export type PendingSend = {
  clientKey: string;
  clientSeq: number;
  requestId: string;
  persistedRequestId: string;
  botId: string;
  threadId: string;
  text: string;
  replyTo?: string;
  replyText?: string;
  workId?: string;
  images: readonly PendingSendImage[];
  files: readonly PendingSendFile[];
  createdAt: number;
  status: "sending" | "failed";
  error?: string;
};

type ClientSendMeta = Pick<PendingSend, "clientKey" | "clientSeq" | "requestId">;

const MAX_CLIENT_KEY_MAP = 256;
const pendingSends = signal<readonly PendingSend[]>([]);
const requestClientMeta = new Map<string, ClientSendMeta>();
const pendingEntrances = new Map<string, string>();
let nextClientSeq = 0;
let lastStagedAt = 0;
let entranceConsumedCount = 0;

function rememberClientMeta(reqId: string, meta: ClientSendMeta) {
  if (requestClientMeta.has(reqId)) requestClientMeta.delete(reqId);
  requestClientMeta.set(reqId, meta);
  while (requestClientMeta.size > MAX_CLIENT_KEY_MAP) {
    const oldest = requestClientMeta.keys().next();
    if (oldest.done) break;
    requestClientMeta.delete(oldest.value);
  }
}

function recordPendingEntrance(rowKey: string, threadId: string) {
  pendingEntrances.set(rowKey, threadId);
  while (pendingEntrances.size > MAX_CLIENT_KEY_MAP) {
    const oldest = pendingEntrances.keys().next();
    if (oldest.done) break;
    pendingEntrances.delete(oldest.value);
  }
}

function buildSendCommand(entry: Pick<PendingSend, "botId" | "threadId" | "text" | "replyTo" | "workId" | "images" | "files">): Command {
  const base = {
    botId: entry.botId,
    threadId: entry.threadId,
    text: entry.text,
    ...(entry.replyTo === undefined ? {} : { replyTo: entry.replyTo }),
    ...(entry.workId === undefined ? {} : { workId: entry.workId }),
  };
  if (entry.files.length) {
    const images = entry.images.map(({ name, data }) => ({ name, data }));
    return {
      ...base,
      type: "message.send-files",
      files: entry.files.map(({ name, data }) => ({ name, data })),
      ...(images.length ? { images } : {}),
    };
  }
  if (entry.images.length) {
    return {
      ...base,
      type: "message.send-images",
      images: entry.images.map(({ name, data }) => ({ name, data })),
    };
  }
  return {
    ...base,
    type: "message.send",
  };
}

export function stageMessageSend(params: StagedSendParams): string {
  const clientSeq = ++nextClientSeq;
  const clientKey = `send-${clientSeq}`;
  const reqId = requestId();
  const persistedRequestId = params.grantId ? guestRequestId(params.grantId, reqId) : reqId;
  const images = params.images ?? [];
  const files = params.files ?? [];
  const createdAt = Math.max(
    Date.now(),
    lastStagedAt + 1,
    params.minCreatedAt !== undefined ? params.minCreatedAt + 1 : 0,
  );
  lastStagedAt = createdAt;

  rememberClientMeta(persistedRequestId, { clientKey, clientSeq, requestId: reqId });
  recordPendingEntrance(`send:${clientKey}`, params.threadId);
  if (images.length) {
    registerPendingImagePreviews(reqId, images.map((item) => item.src));
  }

  const entry: PendingSend = {
    clientKey,
    clientSeq,
    requestId: reqId,
    persistedRequestId,
    botId: params.botId,
    threadId: params.threadId,
    text: params.text,
    ...(params.replyTo === undefined ? {} : { replyTo: params.replyTo }),
    ...(params.replyText === undefined ? {} : { replyText: params.replyText }),
    ...(params.workId === undefined ? {} : { workId: params.workId }),
    images,
    files,
    createdAt,
    status: "sending",
  };

  // Stage optimistic state before dispatching so synchronous transport disconnects can transition this entry to failed.
  pendingSends.set([...pendingSends(), entry]);
  command(buildSendCommand(entry), reqId);
  return reqId;
}

export function reconcilePendingSends(messages: readonly Message[]) {
  const current = pendingSends();
  if (!current.length) return;
  const persisted = new Set<string>();
  for (const m of messages) {
    if (m.requestId) persisted.add(m.requestId);
  }
  const removed = current.filter((item) => persisted.has(item.persistedRequestId));
  if (removed.length) {
    pendingSends.set(current.filter((item) => !persisted.has(item.persistedRequestId)));
    for (const item of removed) {
      if (item.images.length) {
        const reqId = item.requestId;
        setTimeout(() => clearPendingImagePreviews(reqId), 15_000);
      }
    }
  }
}

export function failPendingSend(reqId: string, error: string) {
  const current = pendingSends();
  if (!current.some((item) => item.requestId === reqId)) return;
  pendingSends.set(
    current.map((item) =>
      item.requestId === reqId
        ? { ...item, status: "failed", error }
        : item,
    ),
  );
}

export function failSendingOnDisconnect() {
  const current = pendingSends();
  if (!current.some((item) => item.status === "sending")) return;
  pendingSends.set(
    current.map((item) =>
      item.status === "sending"
        ? { ...item, status: "failed", error: "连接已断开，请重连后重试" }
        : item,
    ),
  );
}

export function retryPendingSend(reqId: string): string | undefined {
  const current = pendingSends();
  const target = current.find((item) => item.requestId === reqId && item.status === "failed");
  if (!target) return undefined;
  const { error: _error, ...retry } = target;
  pendingSends.set(
    current.map((item) =>
      item.requestId === reqId ? { ...retry, status: "sending" } : item,
    ),
  );
  if (target.images.length) {
    registerPendingImagePreviews(reqId, target.images.map((item) => item.src));
  }
  return command(buildSendCommand(target), reqId);
}

export function discardPendingSend(reqId: string) {
  forgetCommand(reqId);
  const current = pendingSends();
  const target = current.find((item) => item.requestId === reqId);
  if (target) {
    pendingEntrances.delete(`send:${target.clientKey}`);
  }
  const next = current.filter((item) => item.requestId !== reqId);
  if (next.length !== current.length) pendingSends.set(next);
  clearPendingImagePreviews(reqId);
}

export function pendingSendsForThread(threadId: string): readonly PendingSend[] {
  if (!threadId) return [];
  return pendingSends().filter((item) => item.threadId === threadId);
}

export function clearPendingThreadSends(threadId: string) {
  clearThreadSendEntrances(threadId);
  for (const item of pendingSendsForThread(threadId)) discardPendingSend(item.requestId);
}

export function clientRequestId(message: Pick<Message, "requestId">): string {
  return requestClientMeta.get(message.requestId)?.requestId ?? message.requestId;
}

export function rowKeyForMessage(message: Pick<Message, "id" | "requestId">): string {
  const meta = message.requestId ? requestClientMeta.get(message.requestId) : undefined;
  return meta ? `send:${meta.clientKey}` : `message:${message.id}`;
}

export function sendSeqForMessage(message: Pick<Message, "requestId">): number | undefined {
  return message.requestId ? requestClientMeta.get(message.requestId)?.clientSeq : undefined;
}

export function consumeSendEntrance(rowKey: string): boolean {
  if (!pendingEntrances.delete(rowKey)) return false;
  entranceConsumedCount += 1;
  return true;
}

export function consumedSendEntranceCount(): number {
  return entranceConsumedCount;
}

export function hasPendingEntrance(rowKey: string): boolean {
  return pendingEntrances.has(rowKey);
}

export function clearThreadSendEntrances(threadId: string) {
  if (!threadId || !pendingEntrances.size) return;
  for (const [key, tid] of [...pendingEntrances.entries()]) {
    if (tid === threadId) pendingEntrances.delete(key);
  }
}

export function resetPendingSendsForTests() {
  for (const item of pendingSends()) {
    forgetCommand(item.requestId);
    clearPendingImagePreviews(item.requestId);
  }
  pendingSends.set([]);
  requestClientMeta.clear();
  pendingEntrances.clear();
  nextClientSeq = 0;
  lastStagedAt = 0;
  entranceConsumedCount = 0;
}
