import { signal } from "nsh";
import type { ChatFile, ChatFileUpload, ChatImageUpload } from "../../../../packages/agent/src/protocol";
import { clearPendingImagePreviews, registerPendingImagePreviews } from "./chat-images";
import { command, forgetCommand, type Message } from "./runtime";

export type PendingSendImage = ChatImageUpload & {
  id: string;
  mimeType: string;
  size: number;
  src: string;
};
export type PendingSendFile = ChatFile & ChatFileUpload;

type AttachmentSend = {
  botId: string;
  threadId: string;
  text: string;
  replyTo?: string;
  replyText?: string;
  workId?: string;
  images: readonly PendingSendImage[];
  files: readonly PendingSendFile[];
};
export type PendingSend = AttachmentSend & {
  clientKey: string;
  requestId: string;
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

function sendAttachments(params: AttachmentSend, requestId?: string) {
  const images = params.images.map(({ name, data }) => ({ name, data }));
  return command({
    botId: params.botId,
    threadId: params.threadId,
    text: params.text,
    ...(params.files.length ? {
      type: "message.send-files" as const,
      files: params.files.map(({ name, data }) => ({ name, data })),
      ...(images.length ? { images } : {}),
    } : { type: "message.send-images" as const, images }),
    ...(params.replyTo === undefined ? {} : { replyTo: params.replyTo }),
    ...(params.workId === undefined ? {} : { workId: params.workId }),
  }, requestId);
}

export function stageAttachmentSend(params: AttachmentSend): string {
  const clientKey = `send-${++nextClientSeq}`;
  const reqId = sendAttachments(params);
  registerPendingImagePreviews(reqId, params.images.map((item) => item.src));
  rememberClientKey(reqId, clientKey);
  const entry: PendingSend = {
    clientKey,
    requestId: reqId,
    ...params,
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
  const removed = current.filter((item) => persisted.has(item.requestId));
  if (removed.length) {
    pendingSends.set(current.filter((item) => !persisted.has(item.requestId)));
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
  const { error: _error, ...retry } = target;
  pendingSends.set(
    current.map((item) =>
      item.requestId === reqId ? { ...retry, status: "sending" } : item,
    ),
  );
  registerPendingImagePreviews(reqId, target.images.map(item => item.src));
  return sendAttachments(target, reqId);
}

export function discardPendingSend(reqId: string) {
  forgetCommand(reqId);
  const current = pendingSends();
  const next = current.filter((item) => item.requestId !== reqId);
  if (next.length !== current.length) pendingSends.set(next);
  clearPendingImagePreviews(reqId);
}

export function pendingSendsForThread(threadId: string): readonly PendingSend[] {
  if (!threadId) return [];
  return pendingSends().filter((item) => item.threadId === threadId);
}

export function clearPendingThreadSends(threadId: string) {
  for (const item of pendingSendsForThread(threadId)) discardPendingSend(item.requestId);
}

export function rowKeyForMessage(message: Pick<Message, "id" | "requestId">): string {
  const clientKey = message.requestId ? requestClientKeys.get(message.requestId) : undefined;
  return clientKey ? `send:${clientKey}` : `message:${message.id}`;
}
