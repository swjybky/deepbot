import { platform } from "nsh";
import type { AgentMessage, Command, FileInspectResult, FilePreview, HostMessage, Message, PanelQuery, PanelResult, PreviewRef, PreviewUpdate, ReadonlyDeep, VoiceConfigDraft } from "../../../../packages/agent/src/protocol";
import { isAgentMessage } from "../../../../packages/agent/src/wire";
import { errorMessage, isRecord } from "../../../../packages/agent/src/wire-values";

/** Wire only. Domain state lives in state/runtime.ts. Injectable transport is also used by headless tests. */
export interface AgentTransport {
  start(): void;
  send(line: string): void;
  next(): Promise<string | null>;
  nextBatch?(maxLines: number): Promise<string[]>;
}

/**
 * Local stdio sidecar snapshots are same-origin trusted payloads. Full recursive schema checking
 * of 1000+ messages and 300+ works blocks QuickJS; verify top-level envelope & collections instead.
 */
function isFastSnapshotMessage(raw: unknown): raw is Extract<AgentMessage, { type: "snapshot" }> {
  if (!isRecord(raw) || raw.type !== "snapshot" || typeof raw.seq !== "number") return false;
  const s = raw.snapshot;
  return (
    isRecord(s) &&
    Array.isArray(s.bots) &&
    Array.isArray(s.threads) &&
    Array.isArray(s.messages) &&
    Array.isArray(s.works) &&
    Array.isArray(s.assignments) &&
    Array.isArray(s.attentions) &&
    Array.isArray(s.artifacts) &&
    Array.isArray(s.rules) &&
    Array.isArray(s.routines) &&
    Array.isArray(s.memories) &&
    Array.isArray(s.modelConfigs) &&
    Array.isArray(s.connectors) &&
    isRecord(s.settings) &&
    isRecord(s.typing) &&
    isRecord(s.errors)
  );
}
export interface MessageHistoryPage {
  threadId: string;
  messages: Message[];
  hasMore: boolean;
  nextCursor?: string;
}

let transport: AgentTransport;
let preferFileImages = false;
let consuming = false;
let initialSyncInFlight = false;
let resumeAfterEof: (() => void) | undefined;
let sequence = 0;
let listener: (event: AgentMessage) => void = () => {};
let batchListener: ((events: AgentMessage[]) => void) | undefined;
let connection: (ready: boolean, error: string) => void = () => {};
const pending = new Map<string, { line: string; threadId?: string; attentionId?: string }>();
type ShareResponse = Extract<AgentMessage, { type: `share.${string}` }>;
type ShareCommand = Extract<Command, { type: `share.${string}` }>;
type AgentError = Extract<AgentMessage, { type: "error" }>;
type PendingResponse = ShareResponse | Extract<AgentMessage, { type: "ack" | "error" | "message.image.loaded" | "message.history.loaded" | "panel.result" | "file.inspected" | "voice.result" | "voice.transcribed" }>;
type PendingCommand = ShareCommand | Extract<Command, { type: "artifact.open" | "message.image" | "message.open-file" | "message.reveal-file" | "message.history" | "panel.query" | "work.open-herdr" | "file.inspect" | "voice.config.save" | "voice.config.test" | "voice.transcribe" }>;
export type DownloadedFile = Pick<Extract<AgentMessage, { type: "file.downloaded" }>, "path" | "name" | "bytes" | "entryType">;
const pendingRequests = new Map<string, { receive: (event: PendingResponse) => void; fail: (reason: string) => void }>();
const previewReaders = new Map<string, PreviewUpdate>();
const activeDownloads = new Map<string, {
  onProgress?: (received: number, total: number) => void;
  resolve: (res: DownloadedFile) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  resetTimer: () => void;
}>();
const cancelledDownloads = new Set<string>();
const PREVIEW_CANCEL_TTL_MS = 30_000;
const cancelledPreviews = new Map<string, ReturnType<typeof setTimeout>>();

function markPreviewCancelled(id: string) {
  const existing = cancelledPreviews.get(id);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    if (cancelledPreviews.get(id) === timer) cancelledPreviews.delete(id);
  }, PREVIEW_CANCEL_TTL_MS);
  cancelledPreviews.set(id, timer);
}

function clearCancelledPreview(id: string) {
  const timer = cancelledPreviews.get(id);
  if (!timer) return;
  clearTimeout(timer);
  cancelledPreviews.delete(id);
}

export function viewFile(ref: PreviewRef, update: PreviewUpdate, options?: { delivery?: "file" | "data" }) {
  const id = requestId();
  const delivery = options?.delivery ?? (preferFileImages ? "file" : "data");
  const requestRef: PreviewRef = platform.os === "linux" && delivery === "file" &&
    (ref.source.kind === "artifact" || ref.source.kind === "messageLink") ? { ...ref, videoProfile: "linux" } : ref;
  let disposed = false;
  const timeout = setTimeout(() => {
    if (disposed) return;
    disposed = true;
    previewReaders.delete(id);
    markPreviewCancelled(id);
    try { transport.send(JSON.stringify({ type: "preview.release", requestId: requestId(), readId: id })); } catch { /* disconnected */ }
    update({ status: "error", message: "后台尚未响应文件预览，请更新或重试" });
  }, 185000);
  previewReaders.set(id, state => { if (state.status !== "loading") clearTimeout(timeout); update(state); });
  try { transport.send(JSON.stringify({ type: "preview.resolve", requestId: id, ref: requestRef, delivery })); }
  catch (e) {
    disposed = true;
    clearTimeout(timeout);
    previewReaders.delete(id);
    update({ status: "error", message: errorMessage(e) });
  }
  return () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timeout);
    previewReaders.delete(id);
    markPreviewCancelled(id);
    try { transport.send(JSON.stringify({ type: "preview.release", requestId: requestId(), readId: id })); } catch { /* disconnected */ }
  };
}
let serial = 0;

export function requestId() { return `desktop-${Date.now()}-${++serial}-${Math.random().toString(36).slice(2, 9)}`; }
export function setAgentTransport(value: AgentTransport) { transport = value; }
export function setPreferFileImages(value: boolean) { preferFileImages = value; }
export function subscribeAgent(
  onEvent: typeof listener,
  onConnection: typeof connection,
  onBatch?: (events: AgentMessage[]) => void,
) {
  listener = onEvent;
  batchListener = onBatch;
  connection = onConnection;
}

export function sendCommand(command: ReadonlyDeep<Command>, id = requestId()): string {
  const message: ReadonlyDeep<HostMessage> = { ...command, requestId: id };
  const line = JSON.stringify(message);
  pending.set(id, { line, ...("threadId" in command ? { threadId: command.threadId } : {}),
    ...(command.type === "attention.reply" ? { attentionId: command.attentionId } : {}) });
  try { transport.send(line); }
  catch (error) { disconnect(`发送失败，重连后将重试：${errorMessage(error)}`); }
  return id;
}

export function forgetThreadCommands(threadId: string, attentionIds: ReadonlySet<string>) {
  const forgotten: string[] = [];
  for (const [id, command] of pending) {
    if (command.threadId === threadId || (command.attentionId && attentionIds.has(command.attentionId))) {
      pending.delete(id);
      forgotten.push(id);
    }
  }
  return forgotten;
}

export function forgetCommand(id: string) {
  pending.delete(id);
}

function synchronize(sendSync = true) {
  if (sendSync) transport.send(JSON.stringify({ type: "sync", requestId: requestId(), afterSeq: sequence }));
  for (const { line } of pending.values()) transport.send(line);
}

function disconnect(reason: string) {
  initialSyncInFlight = false;
  for (const request of pendingRequests.values()) request.fail(reason);
  for (const update of previewReaders.values()) update({ status: "error", message: reason });
  for (const timer of cancelledPreviews.values()) clearTimeout(timer);
  cancelledPreviews.clear();
  for (const [id, entry] of [...activeDownloads.entries()]) {
    clearTimeout(entry.timer);
    activeDownloads.delete(id);
    entry.reject(new Error(reason));
  }
  connection(false, reason);
}

export async function startAgent() {
  if (consuming) {
    try {
      transport.start();
      synchronize(true);
      resumeAfterEof?.();
      resumeAfterEof = undefined;
    } catch (error) { disconnect(errorMessage(error)); }
    return;
  }
  consuming = true;
  connection(false, "正在连接");
  try {
    transport.start();
    // The Rust host may already own a running sidecar (e.g. a UI hot reload).
    // Request a snapshot immediately; a new process will also announce ready.
    initialSyncInFlight = true;
    synchronize(true);
    for (;;) {
      let lines: string[] | null;
      if (transport.nextBatch) {
        const chunk = await transport.nextBatch(64);
        lines = chunk.length ? chunk : null;
      } else {
        const line = await transport.next();
        lines = line === null ? null : [line];
      }
      if (lines === null) {
        disconnect("本机服务已退出，请重新连接");
        // A closed transport must not spin. Keep this consumer's lifetime and
        // wait until an explicit reconnect starts the next transport session.
        await new Promise<void>((resolve) => { resumeAfterEof = resolve; });
        continue;
      }
      const parsed: AgentMessage[] = [];
      for (const line of lines) {
        let raw: unknown;
        try { raw = JSON.parse(line); } catch { continue; }
        if (isFastSnapshotMessage(raw)) {
          parsed.push(raw);
          continue;
        }
        if (!isAgentMessage(raw)) continue;
        parsed.push(raw);
      }
      // If multiple full snapshots arrived in the same batch, older ones are superseded.
      let lastSnapshotIdx = -1;
      for (let i = parsed.length - 1; i >= 0; i--) {
        if (parsed[i]!.type === "snapshot") {
          lastSnapshotIdx = i;
          break;
        }
      }
      const toDispatch: AgentMessage[] = [];
      for (let i = 0; i < parsed.length; i++) {
        let event = parsed[i]!;
        if (event.type === "snapshot" && i < lastSnapshotIdx) continue;
        if (event.type === "preview.progress" || event.type === "preview.ready" || event.type === "preview.invalidated" ||
            (event.type === "error" && event.requestId && (previewReaders.has(event.requestId) || cancelledPreviews.has(event.requestId)))) {
          const id = event.requestId;
          const update = id ? previewReaders.get(id) : undefined;
          if (update) {
            if (event.type === "preview.progress") update({ status: "loading", received: event.received, total: event.total });
            else if (event.type === "preview.ready") update({ status: "ready", file: event.file });
            else update({ status: "error", message: event.message, ...(event.type === "error" && event.code ? { code: event.code } : {}) });
          } else if (id && cancelledPreviews.has(id) && event.type !== "preview.progress") {
            clearCancelledPreview(id);
          }
          continue;
        }
        if (
          event.type === "file.download.progress" ||
          event.type === "file.downloaded" ||
          (event.type === "error" && event.requestId && (activeDownloads.has(event.requestId) || cancelledDownloads.has(event.requestId)))
        ) {
          const id = event.requestId;
          const entry = id ? activeDownloads.get(id) : undefined;
          if (entry && id) {
            sequence = Math.max(sequence, event.seq);
            if (event.type === "file.download.progress") {
              entry.resetTimer();
              entry.onProgress?.(event.received, event.total);
            } else {
              clearTimeout(entry.timer);
              activeDownloads.delete(id);
              if (event.type === "file.downloaded") {
                entry.resolve({
                  path: event.path,
                  name: event.name,
                  bytes: event.bytes,
                  entryType: event.entryType,
                });
              } else {
                entry.reject(new Error(event.message));
              }
            }
          } else if (id && cancelledDownloads.has(id) && (event.type === "file.downloaded" || event.type === "error")) {
            cancelledDownloads.delete(id);
          }
          continue;
        }
        if (event.type === "ready") {
          connection(true, "");
          synchronize(!initialSyncInFlight);
        }
        if (event.type === "snapshot") {
          initialSyncInFlight = false;
          connection(true, "");
        }
        if (
          event.type === "message.image.loaded" ||
          event.type === "message.history.loaded" || event.type === "panel.result" ||
          event.type === "file.inspected" ||
          event.type === "voice.result" || event.type === "voice.transcribed" ||
          event.type === "share.created" || event.type === "share.inspected" || event.type === "share.redeemed" ||
          event.type === "share.revoked" || event.type === "share.listed" ||
          event.type === "ack" ||
          event.type === "error"
        ) {
          const pendingRequest = event.requestId ? pendingRequests.get(event.requestId) : undefined;
          if (pendingRequest) {
            sequence = Math.max(sequence, event.seq);
            pendingRequest.receive(event);
            if (event.type !== "share.revoked") continue;
          }
        }
        if (event.type === "ack") pending.delete(event.requestId);
        if (event.type === "error") {
          if (event.message === "未知的协议命令") event = { ...event, message: "DeepBot 后台尚未加载此操作，请重启应用后重试" };
          if (event.requestId) pending.delete(event.requestId);
          connection(true, event.message);
        }
        if (event.type === "fatal") {
          // The Rust queue survives Node generations. Its EOF notification is a
          // disconnect, not the end of this desktop consumer: keep next() active
          // so a reconnect can deliver the replacement process's ready/snapshot.
          disconnect(event.message);
          continue;
        }
        sequence = Math.max(sequence, event.seq ?? 0);
        toDispatch.push(event);
      }
      if (toDispatch.length === 1) listener(toDispatch[0]!);
      else if (toDispatch.length > 1) {
        if (batchListener) batchListener(toDispatch);
        else for (const ev of toDispatch) listener(ev);
      }
    }
  } catch (error) { disconnect(errorMessage(error)); }
  finally { consuming = false; }
}

export class ShareRequestError extends Error {
  constructor(readonly event: AgentError) { super(event.message); }
}

function requestCommand(command: PendingCommand, shareResponse?: ShareResponse["type"]): Promise<PendingResponse> {
  const id = requestId();
  return new Promise((resolve, reject) => {
    const timeoutMessage = shareResponse
      ? "未收到共享操作结果，请重试"
      : command.type === "work.open-herdr"
        ? "打开 Herdr 超时，请重试"
        : command.type === "file.inspect"
          ? "获取文件信息超时，请重试"
          : command.type === "voice.transcribe" || command.type === "voice.config.test"
            ? "识别超时，请检查网络后重试"
            : command.type === "voice.config.save"
              ? "保存语音识别配置超时，请重试"
              : "后台没有返回文件结果，请重试";
    const timeoutMs =
      command.type === "voice.transcribe" || command.type === "voice.config.test"
        ? 35_000
        : command.type === "work.open-herdr" || command.type === "file.inspect"
          ? 20_000
          : 15_000;
    const timer = setTimeout(() => fail(timeoutMessage), timeoutMs);
    const finish = () => { clearTimeout(timer); pendingRequests.delete(id); };
    const fail = (reason: string) => { finish(); reject(new Error(reason)); };
    pendingRequests.set(id, {
      fail,
      receive(event) {
        if (event.type === "error") {
          if (shareResponse) { finish(); reject(new ShareRequestError(event)); }
          else fail(event.message);
          return;
        }
        if (shareResponse && event.type !== shareResponse) return;
        if (
          event.type === "ack" &&
          (command.type === "message.image" ||
            command.type === "message.history" ||
            command.type === "panel.query" ||
            command.type === "file.inspect" ||
            command.type === "voice.config.save" ||
            command.type === "voice.config.test" ||
            command.type === "voice.transcribe")
        ) {
          return;
        }
        finish();
        resolve(event);
      },
    });
    try { transport.send(JSON.stringify({ ...command, requestId: id })); }
    catch (error) { fail(errorMessage(error)); }
  });
}

export async function requestShare<T extends ShareResponse["type"]>(command: ShareCommand, expected: T): Promise<Extract<ShareResponse, { type: T }>> {
  const matches = (event: PendingResponse): event is Extract<ShareResponse, { type: T }> => event.type === expected;
  const event = await requestCommand(command, expected);
  if (!matches(event)) throw new Error("后台没有返回共享操作结果");
  return event;
}

async function requestFile(command: Extract<PendingCommand, { type: "artifact.open" | "message.image" }>): Promise<FilePreview | undefined> {
  const event = await requestCommand(command);
  return event.type === "message.image.loaded" ? event.file : undefined;
}

export async function openArtifactFile(artifactId: string) {
  await requestFile({ type: "artifact.open", artifactId });
}

export async function openMessageFile(messageId: string, path: string, type: "message.open-file" | "message.reveal-file" = "message.open-file") {
  await requestCommand({ type, messageId, path });
}

export async function openWorkHerdrTerminal(workId: string): Promise<void> {
  await requestCommand({ type: "work.open-herdr", workId });
}

export async function readMessageImage(messageId: string, imageId: string, options?: { forceData?: boolean }): Promise<string> {
  const file = await requestFile({
    type: "message.image",
    messageId,
    imageId,
    ...(preferFileImages && !options?.forceData ? { delivery: "file" as const } : {}),
  });
  if (file?.kind !== "image" || !file.image) throw new Error("无法读取消息图片");
  return file.image;
}

export async function readMessageHistory(threadId: string, beforeMessageId?: string, limit?: number): Promise<MessageHistoryPage> {
  const event = await requestCommand({
    type: "message.history",
    threadId,
    ...(beforeMessageId !== undefined ? { beforeMessageId } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  if (event.type !== "message.history.loaded") throw new Error("后台没有返回历史消息");
  return {
    threadId: event.threadId,
    messages: event.messages,
    hasMore: event.hasMore,
    ...(event.nextCursor !== undefined ? { nextCursor: event.nextCursor } : {}),
  };
}

export async function readPeerPanel(botId: string, query: PanelQuery): Promise<PanelResult> {
  const event = await requestCommand({ type: "panel.query", botId, query });
  if (event.type !== "panel.result") throw new Error("电脑没有返回页面内容");
  return event.panel;
}

export async function inspectFile(ref: PreviewRef): Promise<FileInspectResult> {
  const event = await requestCommand({ type: "file.inspect", ref });
  if (event.type !== "file.inspected") throw new Error("后台没有返回文件信息");
  return event.info;
}

export async function saveVoiceConfig(config: VoiceConfigDraft): Promise<{ ok: boolean; message: string }> {
  const event = await requestCommand({ type: "voice.config.save", config });
  if (event.type !== "voice.result") throw new Error("后台没有返回语音配置结果");
  return { ok: event.ok, message: event.message };
}

export async function testVoiceConfig(config: VoiceConfigDraft): Promise<{ ok: boolean; message: string }> {
  const event = await requestCommand({ type: "voice.config.test", config });
  if (event.type !== "voice.result") throw new Error("后台没有返回语音连接测试结果");
  return { ok: event.ok, message: event.message };
}

/**
 * Sends a recorded WAV to the local sidecar for cloud ASR transcription.
 * Uses `pendingRequests` (never `pending` replay queue), so a sidecar disconnect fails immediately
 * and never replays stale voice messages after reconnect.
 */
export async function transcribeVoice(
  wavBase64: string,
  durationMs: number,
): Promise<{ ok: boolean; text?: string; message?: string }> {
  const event = await requestCommand({ type: "voice.transcribe", wavBase64, durationMs });
  if (event.type !== "voice.transcribed") throw new Error("后台没有返回语音识别结果");
  return {
    ok: event.ok,
    ...(event.text !== undefined ? { text: event.text } : {}),
    ...(event.message !== undefined ? { message: event.message } : {}),
  };
}

const DOWNLOAD_TIMEOUT_MS = 305_000;

export function downloadFile(
  ref: PreviewRef,
  destinationPath: string,
  onProgress?: (received: number, total: number) => void,
): { promise: Promise<DownloadedFile>; cancel: () => void } {
  const id = requestId();
  let settled = false;
  let cancelFn = () => {};

  const promise = new Promise<DownloadedFile>((resolve, reject) => {
    const startTimer = () => setTimeout(() => {
      const entry = activeDownloads.get(id);
      if (!entry) return;
      activeDownloads.delete(id);
      settled = true;
      cancelledDownloads.add(id);
      setTimeout(() => cancelledDownloads.delete(id), 30_000);
      try { transport.send(JSON.stringify({ type: "file.download.cancel", requestId: requestId(), downloadId: id })); } catch { /* disconnected */ }
      reject(new Error("文件下载超时，请重试"));
    }, DOWNLOAD_TIMEOUT_MS);

    const entry = {
      ...(onProgress ? { onProgress } : {}),
      resolve: (res: DownloadedFile) => {
        if (settled) return;
        settled = true;
        resolve(res);
      },
      reject: (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      },
      timer: startTimer(),
      resetTimer: () => {
        clearTimeout(entry.timer);
        entry.timer = startTimer();
      },
    };
    activeDownloads.set(id, entry);

    cancelFn = () => {
      if (settled) return;
      settled = true;
      clearTimeout(entry.timer);
      activeDownloads.delete(id);
      cancelledDownloads.add(id);
      setTimeout(() => cancelledDownloads.delete(id), 30_000);
      try {
        transport.send(JSON.stringify({ type: "file.download.cancel", requestId: requestId(), downloadId: id }));
      } catch {
        /* disconnected */
      }
      reject(new Error("下载已取消"));
    };

    try {
      transport.send(JSON.stringify({ type: "file.download", requestId: id, ref, destinationPath }));
    } catch (error) {
      clearTimeout(entry.timer);
      activeDownloads.delete(id);
      settled = true;
      reject(new Error(errorMessage(error)));
    }
  });

  return { promise, cancel: cancelFn };
}
