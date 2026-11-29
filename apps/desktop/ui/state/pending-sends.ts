import { signal } from "nsh";
import type { ChatImageUpload } from "../../../../packages/agent/src/protocol";
import { clearPendingImagePreviews, registerPendingImagePreviews } from "./chat-images";
import { command, type Message } from "./runtime";

export type PendingSendImage = ChatImageUpload & {
  id: string;
  mimeType: string;
  size: number;
  src: string;
};

export type PendingSend = {
  clientKey: string;
  requestId: string;
  botId: string;
  threadId: string;
  text: string;
  replyTo?: string;
  replyText?: string;
  workId?: string;
  images: readonly PendingSendImage[];
  createdAt: number;
  status: "sending" | "failed";
  error?: string;
};

const MAX_CLIENT_KEY_MAP = 256;
const pendingSends = signal<readonly PendingSend[]>([]);
const requestClientKeys = new Map<string, string>();
let nextClientSeq = 0;

function rememberClientKey(reqId: string, clientKey: string) {
  if (requestClientKeys.has(reqId)) requestClientKeys.delete(reqId);
  requestClientKeys.set(reqId, clientKey);
  while (requestClientKeys.size > MAX_CLIENT_KEY_MAP) {
    const oldest = requestClientKeys.keys().next();
    if (oldest.done) break;
    requestClientKeys.delete(oldest.value);
  }
}

export function stageImageSend(params: {
  botId: string;
  threadId: string;
  text: string;
  images: readonly PendingSendImage[];
  replyTo?: string;
  replyText?: string;
  workId?: string;
}): string {
  const clientKey = `send-${++nextClientSeq}`;
  const reqId = command({
    type: "message.send-images",
    botId: params.botId,
    threadId: params.threadId,
    text: params.text,
    images: params.images.map(({ name, data }) => ({ name, data })),
    ...(params.replyTo === undefined ? {} : { replyTo: params.replyTo }),
    ...(params.workId === undefined ? {} : { workId: params.workId }),
  });
  registerPendingImagePreviews(reqId, params.images.map((item) => item.src));
  rememberClientKey(reqId, clientKey);
  const entry: PendingSend = {
    clientKey,
    requestId: reqId,
    botId: params.botId,
    threadId: params.threadId,
    text: params.text,
    ...(params.replyTo === undefined ? {} : { replyTo: params.replyTo }),
    ...(params.replyText === undefined ? {} : { replyText: params.replyText }),
    ...(params.workId === undefined ? {} : { workId: params.workId }),
    images: params.images,
    createdAt: Date.now(),
    status: "sending",
  };
  pendingSends.set([...pendingSends(), entry]);
  return reqId;
}

export function reconcilePendingSends(messages: readonly Message[]) {
  const current = pendingSends();
  if (!current.length) return;
  const persisted = new Set<string>();
  for (const m of messages) {
    if (m.requestId) persisted.add(m.requestId);
  }
  const next = current.filter((item) => !persisted.has(item.requestId));
  if (next.length !== current.length) pendingSends.set(next);
}

export function failPendingSend(reqId: string, error: string) {
  const current = pendingSends();
  if (!current.some((item) => item.requestId === reqId && item.status === "sending")) return;
  pendingSends.set(
    current.map((item) =>
      item.requestId === reqId && item.status === "sending"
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
  const nextReqId = command({
    type: "message.send-images",
    botId: target.botId,
    threadId: target.threadId,
    text: target.text,
    images: target.images.map(({ name, data }) => ({ name, data })),
    ...(target.replyTo === undefined ? {} : { replyTo: target.replyTo }),
    ...(target.workId === undefined ? {} : { workId: target.workId }),
  });
  registerPendingImagePreviews(nextReqId, target.images.map((item) => item.src));
  clearPendingImagePreviews(reqId);
  rememberClientKey(nextReqId, target.clientKey);
  pendingSends.set(
    current.map((item) =>
      item.requestId === reqId
        ? {
            clientKey: item.clientKey,
            requestId: nextReqId,
            botId: item.botId,
            threadId: item.threadId,
            text: item.text,
            ...(item.replyTo === undefined ? {} : { replyTo: item.replyTo }),
            ...(item.replyText === undefined ? {} : { replyText: item.replyText }),
            ...(item.workId === undefined ? {} : { workId: item.workId }),
            images: item.images,
            createdAt: item.createdAt,
            status: "sending",
          }
        : item,
    ),
  );
  return nextReqId;
}

export function discardPendingSend(reqId: string) {
  const current = pendingSends();
  const next = current.filter((item) => item.requestId !== reqId);
  if (next.length !== current.length) pendingSends.set(next);
  clearPendingImagePreviews(reqId);
}

export function pendingSendsForThread(threadId: string): readonly PendingSend[] {
  if (!threadId) return [];
  return pendingSends().filter((item) => item.threadId === threadId);
}

export function rowKeyForMessage(message: Pick<Message, "id" | "requestId">): string {
  const clientKey = message.requestId ? requestClientKeys.get(message.requestId) : undefined;
  return clientKey ? `send:${clientKey}` : `message:${message.id}`;
}

/** Test-only reset for isolated runs. */
export function clearPendingSends() {
  pendingSends.set([]);
  requestClientKeys.clear();
  nextClientSeq = 0;
}
