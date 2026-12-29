import type { FileInspectResult, PreviewSource, PreviewRef, PreviewUpdate } from "../../../packages/agent/src/preview.ts";
import type { ScreenRect } from "../../desktop/ui/components/motion";
import { downloadSink, privateSink } from "./preview-store";
import { createMarkdownImageLoader, inlineImageSink } from "./markdown-preview.ts";
import { createChatImageStore, type CachedChatImage, type ChatImageState, type ImageDimensions } from "./chat-images.ts";
import { batch, computed, signal } from "nsh";
import {
  DEFAULT_BLOUB_COLOR,
  DEFAULT_BLOUB_EXPRESSION,
  DEFAULT_BLOUB_MATERIAL,
  DEFAULT_BLOUB_SHAPE,
  isBloubExpressionId,
  isBloubMaterialId,
  isBloubViewId,
  normalizeUserBloubAvatar,
  type BloubAvatarPreset,
  type UserBloubAvatar,
} from "../../../packages/agent/src/bloub-avatar.ts";
import { PEER_SYNC_VERSION, isSyncDigest, type Attention, type ChatImage, type EventPayload, type Message, type PanelQuery, type PanelTab, type RemoteAnswers, type ShareGrant } from "../../../packages/agent/src/protocol.ts";
import { grantPeer } from "../../../packages/agent/src/multihost/control-wire.ts";
import { readSummary } from "../../../packages/agent/src/multihost/peer-directory.ts";
import type { BotLeaseInfo, ControlPacket, DeviceDirectoryEntry, DirectoryEntry } from "../../../packages/agent/src/multihost/types.ts";
import { loginDevice, validateCoordinatorUrl } from "../../../packages/agent/src/multihost/device-session.ts";
import { guestViewerMayAnswer } from "../../../packages/agent/src/wire-values.ts";
import { mergeAttentions, type Line } from "./attentions.ts";
import { projectMessage } from "./messages.ts";
import { signChallenge, type Session } from "./crypto.ts";
import { DeviceRelay, coordinatorPost, type ReceivedShare } from "./relay.ts";
import { ChatDraft, flushActiveDrafts, type DraftContent } from "./drafts.ts";
import { ThreadCache, type CachedThread, type ScrollAnchor, type ThreadPreviewStamp } from "./thread-cache.ts";
import { BACKGROUND_GRACE_MS } from "./sync-config.ts";
import { applyDelta, applyHistory, idleProgress, type ReplyProgress } from "./reply-progress.ts";
import { clearDraft, clearPendingForHost, identityFor, pendingFor, readHomeDirectory, readUserAvatar, readWorkSeen, restore, saveCredentials, saveHint, saveHomeDirectory, saveUserAvatar, saveWorkSeen, scope, storePending, type Hint, type HomePreview, type Mutation, type Outbox } from "./storage";
import { markWorkSeen, seenKey, summarizeWork, syncWorkSeen, unseenWorkIds, workCounts, type WorkList, type WorkSeen } from "./work-overview.ts";

export type BotItem = DirectoryEntry & { hostId: string; epoch: number; summary: string; time: number; pinnedAt: number; share?: ShareGrant };
type HostAccess = Pick<DeviceDirectoryEntry, "hostId" | "label" | "online"> & { available: boolean; canCreate: boolean; panel: boolean; panelVersion?: 1 | 2; preview?: boolean; fileTransfer?: boolean };
type Peer = DeviceDirectoryEntry & HostAccess;
type SharedHost = HostAccess & { entry: ReceivedShare };
export type { Line };
type Screen = "loading" | "login" | "home" | "account" | "voice" | "create" | "chat" | "detail";
export const page = signal<Screen>("loading"), session = signal<Session | null>(null), hosts = signal<Peer[]>([]);
export const devices = signal<DeviceDirectoryEntry[]>([]);
export const hint = signal<Hint>({ url: "", email: "" });
export const bots = signal<BotItem[]>([]), selected = signal<BotItem | null>(null), messages = signal<Line[]>([]), attentions = signal<Attention[]>([]);
export const homeBots = signal<(BotItem & { restored?: true })[]>([]);
export const replyingAttention = signal<Record<string, boolean>>({});
export const chatSourceRect = signal<ScreenRect | null>(null);
export const detailSourceRect = signal<ScreenRect | null>(null);
export type PreviewEntry = {
  name: string;
  ref: PreviewRef;
  sourceRect?: ScreenRect | null;
  previewSrc?: string | undefined;
  inspect?: FileInspectResult | undefined;
};
export const previewEntry = signal<PreviewEntry | null>(null);
export function showFile(
  name: string,
  source: PreviewSource,
  options?: { sourceRect?: ScreenRect | null; previewSrc?: string | undefined; inspect?: FileInspectResult | undefined },
) {
  const b = selected();
  if (b) {
    previewEntry.set({
      name,
      ref: { ownerHostId: b.hostId, botId: b.id, ownerEpoch: b.epoch, source },
      ...(options?.sourceRect !== undefined ? { sourceRect: options.sourceRect } : {}),
      ...(options?.previewSrc !== undefined ? { previewSrc: options.previewSrc } : {}),
      ...(options?.inspect !== undefined ? { inspect: options.inspect } : {}),
    });
  }
}
export type FileLinkDialogState =
  | { phase: "inspecting"; name: string; ref: PreviewRef }
  | { phase: "ready"; name: string; ref: PreviewRef; info: FileInspectResult }
  | { phase: "downloading"; name: string; ref: PreviewRef; info: FileInspectResult; received: number; total: number }
  | { phase: "done"; name: string; ref: PreviewRef; info: FileInspectResult; savedPath: string }
  | { phase: "error"; name: string; ref: PreviewRef; info?: FileInspectResult; message: string };
export const fileLinkDialog = signal<FileLinkDialogState | null>(null);
let fileLinkSeq = 0;
let activeFileDownloadCancel: (() => void) | undefined;
function stopActiveFileDownload() {
  const cancel = activeFileDownloadCancel;
  activeFileDownloadCancel = undefined;
  cancel?.();
}
export function closeFileLinkDialog() {
  ++fileLinkSeq;
  stopActiveFileDownload();
  fileLinkDialog.set(null);
}
export function cancelFileLinkDownload() {
  closeFileLinkDialog();
}
export function openMessageFileLink(name: string, messageId: string, linkKey: string) {
  const bot = selected(), link = relay, h = bot ? owner(bot.hostId) : undefined;
  if (!bot) return;
  if (!link || !h?.available || !canUseBot(bot)) {
    alert.set("归属电脑离线");
    return;
  }
  const source: PreviewSource = { kind: "messageLink", messageId, linkKey };
  if (!h.fileTransfer) {
    showFile(name, source);
    return;
  }
  stopActiveFileDownload();
  const seq = ++fileLinkSeq;
  const ref: PreviewRef = { ownerHostId: bot.hostId, botId: bot.id, ownerEpoch: bot.epoch, source };
  fileLinkDialog.set({ phase: "inspecting", name, ref });
  void link.inspectFile(ref).then(
    info => {
      if (seq !== fileLinkSeq || fileLinkDialog()?.phase !== "inspecting") return;
      const current = selected();
      if (!current || current.hostId !== bot.hostId || current.id !== bot.id || current.epoch !== bot.epoch) {
        fileLinkDialog.set(null);
        return;
      }
      if (info.entryType === "file" && info.previewKind) {
        fileLinkDialog.set(null);
        showFile(info.name, ref.source, { inspect: info });
        return;
      }
      fileLinkDialog.set({ phase: "ready", name: info.name, ref, info });
    },
    e => {
      if (seq !== fileLinkSeq || fileLinkDialog()?.phase !== "inspecting") return;
      fileLinkDialog.set({ phase: "error", name, ref, message: reason(e) });
    },
  );
}
export function startFileLinkDownload() {
  const dlg = fileLinkDialog();
  const info = dlg && (dlg.phase === "ready" || dlg.phase === "error") ? dlg.info : undefined;
  if (!dlg || !info || !info.downloadable) return;
  const link = relay, h = owner(dlg.ref.ownerHostId);
  if (!link || !h?.available) {
    fileLinkDialog.set({ phase: "error", name: dlg.name, ref: dlg.ref, info, message: "归属电脑离线" });
    return;
  }
  if (!h.fileTransfer) {
    fileLinkDialog.set({ phase: "error", name: dlg.name, ref: dlg.ref, info, message: "请更新归属电脑以支持文件下载" });
    return;
  }
  stopActiveFileDownload();
  const seq = ++fileLinkSeq;
  fileLinkDialog.set({ phase: "downloading", name: dlg.name, ref: dlg.ref, info, received: 0, total: info.bytes });
  const { promise, cancel } = link.downloadFile(dlg.ref, downloadSink, (received, metaTotal) => {
    if (seq !== fileLinkSeq) return;
    const cur = fileLinkDialog();
    if (cur?.phase !== "downloading") return;
    fileLinkDialog.set({
      ...cur,
      received,
      total: metaTotal > 0 ? metaTotal : cur.total,
    });
  });
  activeFileDownloadCancel = cancel;
  void promise.then(
    viewed => {
      if (activeFileDownloadCancel === cancel) activeFileDownloadCancel = undefined;
      if (seq !== fileLinkSeq) return;
      fileLinkDialog.set({ phase: "done", name: dlg.name, ref: dlg.ref, info, savedPath: viewed.content });
    },
    e => {
      if (activeFileDownloadCancel === cancel) activeFileDownloadCancel = undefined;
      if (seq !== fileLinkSeq) return;
      const cur = fileLinkDialog();
      if (!cur || cur.phase !== "downloading") return;
      fileLinkDialog.set({ phase: "error", name: dlg.name, ref: dlg.ref, info, message: reason(e) });
    },
  );
}
export function downloadCurrentPreview() {
  const entry = previewEntry();
  if (!entry || !entry.inspect?.downloadable) return;
  const h = owner(entry.ref.ownerHostId);
  if (!relay || !h?.available) {
    fileLinkDialog.set({ phase: "error", name: entry.name, ref: entry.ref, info: entry.inspect, message: "归属电脑离线" });
    return;
  }
  if (!h.fileTransfer) {
    fileLinkDialog.set({ phase: "error", name: entry.name, ref: entry.ref, info: entry.inspect, message: "请更新归属电脑以支持文件下载" });
    return;
  }
  fileLinkDialog.set({ phase: "ready", name: entry.inspect.name, ref: entry.ref, info: entry.inspect });
  startFileLinkDownload();
}
export function viewFile(ref: PreviewRef, update: PreviewUpdate, name?: string) {
  if (ref.source.kind === "chatImage") {
    const cached = getCachedChatImage({ hostId: ref.ownerHostId, id: ref.botId }, ref.source.imageId);
    if (cached) {
      const fileName = (name || "图片").slice(0, 256);
      update({
        status: "ready",
        file: {
          meta: { name: fileName, kind: "image", mime: cached.mimeType, bytes: cached.bytes, originalBytes: cached.bytes, truncated: false, version: ref.source.imageId },
          content: cached.uri,
        },
      });
      return () => {};
    }
  }
  const h = owner(ref.ownerHostId);
  if (ref.source.kind === "chatImage" && relay && h?.available && !h.preview) {
    let cancelled = false;
    const { messageId, imageId } = ref.source;
    const fileName = (name || "图片").slice(0, 256);
    void relay.images.load(ref.ownerHostId, messageId, { id: imageId, name: fileName, mimeType: "image/png" }).then(
      uri => {
        if (cancelled) return;
        const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(uri);
        const payload = match?.[2] ?? "";
        const pad = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
        const bytes = payload ? (payload.length / 4) * 3 - pad : 0;
        const mime = match?.[1] ?? "image/png";
        update({
          status: "ready",
          file: {
            meta: { name: fileName, kind: "image", mime, bytes, originalBytes: bytes, truncated: false, version: imageId },
            content: uri,
          },
        });
      },
      e => { if (!cancelled) update({ status: "error", message: reason(e) }); },
    );
    return () => { cancelled = true; };
  }
  if (!relay || !h?.available || !h.preview) {
    update({ status: "error", message: h?.available ? "请更新归属电脑以预览文件" : "归属电脑离线" }); return () => {};
  }
  return relay.viewFile(ref, privateSink, update);
}
function viewInlineImage(ref: PreviewRef, update: PreviewUpdate) {
  const h = owner(ref.ownerHostId);
  if (!relay || !h?.available || !h.preview) {
    update({ status: "error", message: h?.available ? "请更新归属电脑以预览图片" : "归属电脑离线" }); return () => {};
  }
  return relay.viewFile(ref, inlineImageSink, update);
}
const inlineImages = createMarkdownImageLoader(viewInlineImage);
export function markdownImageSourceForParent(ref: PreviewRef) {
  return inlineImages.sourceForParent(ref);
}
export function markdownImageSourceForMessage(bot: Pick<BotItem, "hostId" | "id" | "epoch">, messageId: string) {
  return inlineImages.sourceForMessage({
    ownerHostId: bot.hostId,
    botId: bot.id,
    ownerEpoch: bot.epoch,
    messageId,
  });
}
export const cursor = signal(""), working = signal(false), alert = signal("");
export const sending = signal(false), pending = signal<Outbox | null>(null), composer = signal<ChatDraft | null>(null), name = signal("");
const defaultCreateAvatar = (): BloubAvatarPreset => ({
  shape: DEFAULT_BLOUB_SHAPE,
  color: DEFAULT_BLOUB_COLOR,
  expression: DEFAULT_BLOUB_EXPRESSION,
  material: DEFAULT_BLOUB_MATERIAL,
});
export const createAvatar = signal<BloubAvatarPreset>(defaultCreateAvatar());
export const userAvatar = signal<UserBloubAvatar | null>(null);
export const savingBotAvatar = signal(false);
/** The owner's reply progress for the open chat: the desktop's status words and this run's tool calls. */
export const progress = signal<ReplyProgress>(idleProgress);
export const threadError = signal(""), loadingOlder = signal(false), connected = signal(false);
export const firstScreen = signal<"loading" | "cached" | "ready" | "error">("loading");
export const selectedHost = signal(""), tab = signal<PanelTab>("activity");
export const detailWorkList = signal<WorkList | undefined>(undefined);
const sharedHosts = signal(new Map<string, SharedHost>());
const shareDirectoryReady = signal(false);
export const owner = (id: string): HostAccess | undefined => id.startsWith("share:") ? sharedHosts().get(id) : hosts().find(h => h.hostId === id);
const workSeen = signal<WorkSeen>({});
const pendingSeenWorks = signal<Record<string, readonly string[]>>({});
const pendingReadAt = signal<Record<string, number>>({});
const pendingClearedMark = signal<Record<string, boolean>>({});
export const workOverview = computed(() => {
  const pcs = hosts(), shares = sharedHosts(), pendingSeen = pendingSeenWorks();
  return summarizeWork(connected() ? bots() : [], owner, workSeen(), connected() && pcs.some(h => h.available),
    connected() && (pcs.some(h => !h.available) || [...shares.values()].some(h => !h.available)),
    bot => pendingSeen[seenKey(bot)]);
});
function setWorkSeen(c: Session["credentials"], next: WorkSeen) {
  if (workSeen() === next) return;
  workSeen.set(next);
  void saveWorkSeen(scope(c.coordinatorUrl, c.accountId), next).catch(() => {});
}
function sendBotRead(bot: BotItem, patch: { readAt?: number; markedUnread?: boolean; seenDoneWorkIds?: string[] }) {
  const link = relay;
  if (!link || !connected() || bot.share || !canUseBot(bot)) return;
  const requestId = uid();
  void link.request(bot.hostId, {
    kind: "command.fwd",
    requestId,
    expectedEpoch: bot.epoch,
    command: { type: "bot.read", requestId, botId: bot.id, ...patch },
  }).catch(() => {});
}
export function unseenWorkResults(bot: BotItem): ReadonlySet<string> {
  return connected() && owner(bot.hostId)?.available ? unseenWorkIds(bot, workSeen(), pendingSeenWorks()[seenKey(bot)]) : new Set();
}
export function markWorkResultsSeen(bot: BotItem, ids: ReadonlySet<string>) {
  const c = session()?.credentials;
  if (!c || !connected() || !canUseBot(bot)) return;
  if (bot.seenDoneWorkIds !== undefined && !bot.share) {
    const unseen = unseenWorkResults(bot);
    const newlySeen = [...ids].filter(id => unseen.has(id));
    if (!newlySeen.length) return;
    const key = seenKey(bot), cur = pendingSeenWorks();
    pendingSeenWorks.set({ ...cur, [key]: [...new Set([...(cur[key] ?? []), ...newlySeen])] });
    sendBotRead(bot, { seenDoneWorkIds: newlySeen });
    return;
  }
  setWorkSeen(c, markWorkSeen(bot, ids, workSeen()));
}
export const homeConnecting = () => !connected() || hosts().some(h => h.online && !h.available) ||
  (sharedHosts().size > 0 && (!shareDirectoryReady() || [...sharedHosts().values()].some(h => h.online && !h.available)));
export const homeOwnerOffline = (bot: BotItem) => (bot.share ? shareDirectoryReady() : connected()) && owner(bot.hostId)?.online === false;
const reason = (e: unknown) => e instanceof Error ? e.message : String(e);
const uid = () => crypto.randomUUID();
export function accountAvatarSeed() {
  const c = session()?.credentials;
  return c?.accountId || c?.email || "deepbot";
}
export function accountAvatarLabel() {
  const email = session()?.credentials.email?.trim();
  return email ? email.split("@", 1)[0] || email : "deepbot";
}
export function accountInitial() {
  return accountAvatarLabel().slice(0, 1).toUpperCase() || "D";
}
let relay: DeviceRelay | undefined, active = true, viewToken = 0, activation = 0;
let backgroundTimer: ReturnType<typeof setTimeout> | undefined;
const threadCache = new ThreadCache();
// The first directory sync seeds read positions for unsynced/shared Bots in this app session.
const readReplyTimes = new Map<string, number>();
const readReplyVersion = signal(0);
let openThread: CachedThread | undefined;
export const chatScroll = () => openThread?.scroll;
export function saveChatScroll(key: string, anchor: ScrollAnchor) {
  if (openThread?.draft.key === key) openThread.scroll = anchor;
}
function threadKey(c: Session["credentials"], b: Pick<BotItem, "hostId" | "id" | "threadId" | "epoch">) {
  return JSON.stringify([c.coordinatorUrl, c.accountId, b.hostId, b.id, b.threadId, b.epoch]);
}
function visibleThreadKey() {
  return active && page() === "chat" && !previewEntry() ? openThread?.draft.key : undefined;
}
function markRepliesRead(key: string, replyAt = 0) {
  const prev = readReplyTimes.get(key);
  const next = Math.max(prev ?? 0, replyAt);
  if (prev === next) return;
  readReplyTimes.set(key, next);
  readReplyVersion.set(readReplyVersion() + 1);
}
function openChatLatestBotReplyAt(bot: Pick<BotItem, "hostId" | "id" | "threadId" | "epoch" | "lastReplyAt">): number {
  let latest = bot.lastReplyAt ?? 0;
  const c = session()?.credentials;
  const cur = selected();
  if (c && cur && threadKey(c, cur) === threadKey(c, bot)) {
    for (const line of messages()) {
      if (!line.mine && line.time > latest) latest = line.time;
    }
  }
  return latest;
}
function openChatIncomingSince(bot: Pick<BotItem, "hostId" | "id" | "threadId" | "epoch">, since: number): number {
  const c = session()?.credentials;
  const cur = selected();
  if (!c || !cur || threadKey(c, cur) !== threadKey(c, bot)) return 0;
  let count = 0;
  for (const line of messages()) {
    if (!line.mine && line.time > since) count++;
  }
  return count;
}
function syncReadReply(c: Session["credentials"], bot: BotItem, replyAt = 0, clearMark = false) {
  const key = threadKey(c, bot);
  markRepliesRead(key, replyAt);
  if (bot.readAt === undefined || bot.share) return;
  const curRead = pendingReadAt();
  const effRead = Math.max(bot.readAt, curRead[key] ?? 0);
  const targetRead = Math.max(effRead, replyAt);
  const needsRead = targetRead > effRead;
  const curCleared = pendingClearedMark();
  const needsClear = clearMark && bot.markedUnread === true && !curCleared[key];
  if (targetRead > bot.readAt && curRead[key] !== targetRead) pendingReadAt.set({ ...curRead, [key]: targetRead });
  if (needsClear) pendingClearedMark.set({ ...curCleared, [key]: true });
  if (needsRead || needsClear) {
    sendBotRead(bot, { readAt: targetRead, ...(clearMark ? { markedUnread: false } : {}) });
  }
}
/** Marks the currently open chat read on explicit user interaction (tap, scroll, input focus/type/send). */
export function markCurrentChatRead() {
  const c = session()?.credentials;
  const bot = selected();
  if (!c || !bot || page() !== "chat") return;
  syncReadReply(c, bot, openChatLatestBotReplyAt(bot), true);
}
export function unreadReplyCount(bot: BotItem): number {
  readReplyVersion();
  const c = session()?.credentials;
  if (!c) return 0;
  const key = threadKey(c, bot);
  const latest = openChatLatestBotReplyAt(bot);
  if (bot.readAt !== undefined && !bot.share) {
    const effRead = Math.max(bot.readAt, pendingReadAt()[key] ?? 0);
    const effMarked = bot.markedUnread === true && !pendingClearedMark()[key];
    if (latest > effRead) {
      const loaded = openChatIncomingSince(bot, effRead);
      const ownerCount =
        effRead <= bot.readAt && typeof bot.unreadCount === "number" && bot.unreadCount > 0
          ? bot.unreadCount
          : 0;
      return Math.max(ownerCount, loaded, 1);
    }
    return effMarked ? 1 : 0;
  }
  const readAt = readReplyTimes.get(key);
  if (readAt !== undefined && latest > readAt) {
    const loaded = openChatIncomingSince(bot, readAt);
    const ownerCount =
      typeof bot.unreadCount === "number" && bot.unreadCount > 0 && !bot.share
        ? bot.unreadCount
        : 0;
    return Math.max(ownerCount, loaded, 1);
  }
  return 0;
}
export function hasUnreadReply(bot: BotItem) {
  return unreadReplyCount(bot) > 0;
}
let panelBack: (() => boolean) | undefined;
export const registerPanelBack = (back?: () => boolean) => { panelBack = back; };
const directories = new Map<string, { seq: number; bots: BotItem[]; signature?: string }>();
const requested = new Map<string, { requestId: string; waiting: boolean }>();
let savedHomeDirectory = "";
let leases = new Map<string, BotLeaseInfo>();
type ThreadDelta = Extract<EventPayload, { type: "thread.delta" }>;
type ThreadWatch = { id: string; ordinal: number; seq: number; windowSeq?: number; newer: { seq: number; event: ThreadDelta }[] };
type ThreadPrefetch = {
  key: string;
  hostId: string;
  threadId: string;
  epoch: number;
  isShare: boolean;
  digest?: string;
  preview: ThreadPreviewStamp;
  stream: ThreadWatch;
  promise: Promise<ControlPacket>;
  adopted: boolean;
  gapped: boolean;
};
const PREFETCH_BOT_LIMIT = 4;
let watch: ThreadWatch | undefined;
const prefetches = new Map<string, ThreadPrefetch>();
const failedPrefetches = new Map<string, string>();

function previewStamp(bot: Pick<BotItem, "summary" | "time" | "lastReplyAt">): ThreadPreviewStamp {
  return { summary: bot.summary, time: bot.time, lastReplyAt: bot.lastReplyAt ?? 0 };
}
function hasPreviewContent(stamp: ThreadPreviewStamp): boolean {
  return stamp.summary.length > 0 || stamp.lastReplyAt > 0;
}
function previewMatches(a: ThreadPreviewStamp | undefined, b: ThreadPreviewStamp): boolean {
  return !!a && a.summary === b.summary && a.time === b.time && a.lastReplyAt === b.lastReplyAt;
}
function previewKey(stamp: ThreadPreviewStamp): string {
  return JSON.stringify([stamp.summary, stamp.time, stamp.lastReplyAt]);
}
function createThread(key: string): CachedThread {
  const draft: ChatDraft = new ChatDraft(key, e => { if (composer() === draft) alert.set(reason(e)); });
  return { draft, messages: [], attentions: [], cursor: "", olderLoaded: false, loaded: false };
}

function chatImageScope(bot: Pick<BotItem, "hostId" | "id">): string {
  const c = session()?.credentials;
  return c ? `${scope(c.coordinatorUrl, c.accountId)}:${bot.hostId}:${bot.id}` : "";
}
const chatImages = createChatImageStore(async req => {
  const link = relay;
  const bot = bots().find(b => b.hostId === req.hostId && b.id === req.botId);
  if (!link || !bot || !canUseBot(bot)) throw new Error("归属电脑离线");
  return link.images.load(req.hostId, req.messageId, req.image);
});
export function getCachedChatImage(bot: Pick<BotItem, "hostId" | "id">, imageId: string): CachedChatImage | undefined {
  const s = chatImageScope(bot);
  return s ? chatImages.get(s, imageId) : undefined;
}
export function loadChatImageInline(bot: Pick<BotItem, "hostId" | "id">, messageId: string, image: ChatImage, priority: number, onUpdate: (state: ChatImageState) => void): () => void {
  const scopeKey = chatImageScope(bot);
  if (!scopeKey) {
    onUpdate({ status: "error", message: "未登录" });
    return () => {};
  }
  return chatImages.load({ scopeKey, hostId: bot.hostId, botId: bot.id, messageId, image, priority }, onUpdate);
}
export function evictChatImage(bot: Pick<BotItem, "hostId" | "id">, imageId: string): void {
  const s = chatImageScope(bot);
  if (s) chatImages.evict(s, imageId);
}
export function updateChatImageDimensions(bot: Pick<BotItem, "hostId" | "id">, imageId: string, dims: ImageDimensions): void {
  const s = chatImageScope(bot);
  if (s) chatImages.updateDimensions(s, imageId, dims);
}

function leaveChat() {
  void flushActiveDrafts();
  const bot = selected(), account = session(), thread = openThread;
  if (bot) {
    const scopeKey = chatImageScope(bot);
    if (scopeKey) chatImages.cancelScope(scopeKey);
  }
  if (thread && account && bot && bots().some(b => threadKey(account.credentials, b) === thread.draft.key)) {
    Object.assign(thread, { messages: messages(), attentions: attentions(), cursor: cursor() });
    threadCache.retain(thread);
  }
  openThread = undefined;
  closeFileLinkDialog();
  unwatch(); ++viewToken; loadingOlder.set(false);
}

export function back() {
  alert.set("");
  if (fileLinkDialog()) { closeFileLinkDialog(); return true; }
  if (previewEntry()) { previewEntry.set(null); return true; }
  if (page() === "detail") { if (panelBack?.()) return true; detailWorkList.set(undefined); page.set("chat"); return true; }
  if (page() === "voice") { page.set("account"); return true; }
  if (["chat", "create", "account"].includes(page())) {
    leaveChat();
    batch(() => { selected.set(null); composer.set(null); attentions.set([]); replyingAttention.set({}); page.set("home"); });
    schedulePrefetchAll();
    return true;
  }
  return false;
}
function unwatch() {
  const bot = selected();
  if (watch && bot) void relay?.send(bot.hostId, { kind: "thread.unwatch", threadId: bot.threadId }).catch(() => {});
  watch = undefined; progress.set(idleProgress);
}
export function setActive(value: boolean) {
  if (active === value) return;
  active = value;
  const wake = ++activation, link = relay;
  clearTimeout(backgroundTimer);
  if (!value) {
    void flushActiveDrafts();
    previewEntry.set(null);
    if (link) backgroundTimer = setTimeout(() => { if (!active && relay === link) link.stop(); }, BACKGROUND_GRACE_MS);
    return;
  }
  if (!link) return;
  link.resetBackoff();
  link.start();
  if (!connected()) return; // A fresh connection syncs directory then history itself.
  const token = viewToken, stream = watch;
  void link.probe().then(alive => {
    if (alive && active && activation === wake && relay === link && token === viewToken && watch === stream &&
      (!stream || stream.windowSeq !== undefined)) {
      if (selected()) void history();
      else schedulePrefetchAll();
    }
  });
}
export function networkChanged() {
  relay?.resetBackoff();
}
export async function init() {
  try {
    const saved = await restore();
    if (saved.hint) hint.set(saved.hint);
    if (saved.credentials) {
      const c = saved.credentials;
      await attach({ credentials: c, identity: await identityFor({ url: c.coordinatorUrl, email: c.email }, false) });
      return;
    }
    if (saved.upgraded) alert.set("连接方式已更新，请使用电脑上的账号登录");
  } catch (e) { alert.set(reason(e)); }
  page.set("login");
}

export async function login(url: string, email: string, password: string, inviteCode: string) {
  if (working() || session()) return;
  working.set(true); alert.set("");
  try {
    const location = { url: validateCoordinatorUrl(url), email: email.trim().toLowerCase() };
    const identity = await identityFor(location, true);
    const credentials = await loginDevice(identity, { coordinatorUrl: location.url, email: location.email, password, inviteCode },
      coordinatorPost(location.url), challenge => signChallenge(identity, challenge));
    await saveHint(location); hint.set(location);
    await saveCredentials(credentials);
    await attach({ credentials, identity });
  } catch (e) { alert.set(reason(e)); }
  finally { working.set(false); }
}
async function attach(account: Session) {
  const c = account.credentials;
  const accountScope = scope(c.coordinatorUrl, c.accountId);
  const [item, cached, seen, savedAvatar] = await Promise.all([
    pendingFor(accountScope),
    readHomeDirectory(accountScope).catch(() => []),
    readWorkSeen(accountScope).catch(() => ({})),
    readUserAvatar(accountScope).catch(() => null),
  ]);
  if (session()) resetAccount("");
  savedHomeDirectory = JSON.stringify(cached);
  batch(() => {
    homeBots.set(cached.map(bot => ({ ...bot, restored: true })));
    workSeen.set(seen);
    userAvatar.set(savedAvatar);
    session.set(account); pending.set(item); page.set("home");
  });
  relay = new DeviceRelay(account, {
    directory(peers, list) {
      if (session() !== account) return;
      leases = new Map(list.filter(l => l.accountId === c.accountId).map(l => [l.botId, l]));
      devices.set(peers);
      const pcs = peers.filter(d => d.platform !== "android");
      const online = new Set(pcs.filter(d => d.online).map(d => d.hostId));
      for (const id of requested.keys()) if (!online.has(id) && !sharedHosts().has(id)) requested.delete(id);
      for (const id of prefetches.keys()) if (!online.has(id) && !sharedHosts().has(id)) prefetches.delete(id);
      for (const id of directories.keys()) {
        if (sharedHosts().has(id)) continue;
        if (!pcs.some(d => d.hostId === id)) directories.delete(id);
        else if (!online.has(id)) directories.get(id)!.seq = -1;
      }
      batch(() => {
        hosts.set(pcs.map(d => {
          const prev = owner(d.hostId);
          return {
            ...d,
            available: d.online && !!prev?.available,
            canCreate: !!prev?.canCreate,
            preview: !!prev?.preview,
            fileTransfer: !!prev?.fileTransfer,
            panel: !!prev?.panel,
            ...(prev?.panelVersion ? { panelVersion: prev.panelVersion } : {}),
          };
        }));
        connected.set(true);
        updateBots();
      });
      if (selected() && !owner(selected()!.hostId)?.available) { watch = undefined; progress.set(idleProgress); }
      for (const pc of pcs) if (pc.online) discover(pc.hostId);
    },
    shares(received) { if (session() === account) updateShareDirectory(received); },
    shareRevoked(grant) {
      if (session() !== account) return;
      const id = grantPeer(grant.grantId), next = new Map(sharedHosts());
      next.delete(id);
      forgetSharedBot(id);
      batch(() => { sharedHosts.set(next); updateBots(); });
    },
    packet(host, packet) { if (session() === account) receive(host, packet); },
    disconnected() {
      if (session() !== account) return;
      requested.clear(); prefetches.clear(); failedPrefetches.clear(); watch = undefined;
      for (const d of directories.values()) d.seq = -1;
      batch(() => {
        connected.set(false); shareDirectoryReady.set(false); progress.set(idleProgress); loadingOlder.set(false);
        pendingSeenWorks.set({}); pendingReadAt.set({}); pendingClearedMark.set({});
        devices.set(devices().map(d => ({ ...d, online: false })));
        hosts.set(hosts().map(d => ({ ...d, online: false, available: false })));
        sharedHosts.set(new Map([...sharedHosts()].map(([id, host]) => [id, { ...host, online: false, available: false }])));
      });
    },
    revoked() { if (session() === account) void clearAccount("设备登录已失效，请重新登录"); },
  });
  if (active) relay.start();
}
export async function logout() {
  const account = session();
  if (!account || sending() || working()) return;
  working.set(true);
  try {
    const c = account.credentials;
    await clearAccount("");
    await coordinatorPost(c.coordinatorUrl)("/api/v1/auth/logout", {}, c.deviceToken).catch(() => {});
  } finally { working.set(false); }
}
function resetAccount(feedback: string) {
  clearTimeout(backgroundTimer);
  closeFileLinkDialog();
  ++viewToken; relay?.stop(); relay = undefined; watch = undefined; requested.clear(); prefetches.clear(); failedPrefetches.clear(); directories.clear(); leases.clear();
  chatImages.clear(); threadCache.clear(); readReplyTimes.clear(); readReplyVersion.set(readReplyVersion() + 1); openThread = undefined;
  batch(() => {
    sharedHosts.set(new Map());
    shareDirectoryReady.set(false); homeBots.set([]); workSeen.set({}); userAvatar.set(null); detailWorkList.set(undefined);
    pendingSeenWorks.set({}); pendingReadAt.set({}); pendingClearedMark.set({});
    session.set(null); selected.set(null); previewEntry.set(null); devices.set([]); hosts.set([]); bots.set([]); messages.set([]); attentions.set([]); replyingAttention.set({}); pending.set(null); progress.set(idleProgress);
    cursor.set(""); firstScreen.set("loading"); loadingOlder.set(false); connected.set(false); composer.set(null); name.set(""); createAvatar.set(defaultCreateAvatar()); savingBotAvatar.set(false); page.set("login"); alert.set(feedback);
  });
}
async function clearAccount(feedback: string) {
  const c = session()?.credentials;
  resetAccount(feedback);
  await Promise.all([
    saveCredentials(null),
    c && saveHomeDirectory(scope(c.coordinatorUrl, c.accountId), []).catch(() => {}),
  ]);
}

function forgetSharedBot(hostId: string) {
  const c = session()?.credentials;
  if (!c) return;
  const bot = directories.get(hostId)?.bots[0], item = pending();
  directories.delete(hostId);
  requested.delete(hostId);
  prefetches.delete(hostId);
  const keys = new Set<string>();
  if (bot) {
    keys.add(threadKey(c, bot));
    chatImages.clearScope(chatImageScope(bot));
  }
  if (item?.hostId === hostId && item.call.method === "send") {
    const { botId: id, threadId = `dm:${id}`, epoch } = item.call;
    keys.add(threadKey(c, { hostId, id, threadId, epoch }));
    pending.set(null);
  }
  for (const key of keys) {
    if (readReplyTimes.delete(key)) readReplyVersion.set(readReplyVersion() + 1);
    failedPrefetches.delete(key);
    const draft = openThread?.draft.key === key ? openThread.draft : threadCache.take(key)?.draft;
    void (draft ? draft.discard() : clearDraft(key)).catch(() => {});
  }
  // The write may already be queued in the vault while its pending state has yet to reach the UI.
  void clearPendingForHost(scope(c.coordinatorUrl, c.accountId), hostId).catch(() => {});
}

function updateShareDirectory(received: ReceivedShare[]) {
  const previous = sharedHosts(), next = new Map<string, SharedHost>();
  const item = pending();
  for (const entry of received) {
    const { grant, card, home } = entry;
    const id = grantPeer(grant.grantId), old = previous.get(id), prior = old?.entry.home;
    const sameHome = prior?.hostId === home.hostId && prior.ownerEpoch === home.ownerEpoch &&
      prior.boxPubKey === home.boxPubKey && prior.signPubKey === home.signPubKey;
    if ((prior && !sameHome) || (item?.hostId === id && item.call.method === "send" && item.call.epoch !== home.ownerEpoch)) forgetSharedBot(id);
    if (!directories.has(id)) {
      directories.set(id, { seq: -1, bots: [{
        id: grant.botId, threadId: `dm:${grant.botId}`, hostId: id, epoch: home.ownerEpoch,
        name: card.name, color: card.color, shape: card.shape,
        ...(card.avatarExpression ? { avatarExpression: card.avatarExpression } : {}),
        ...(card.avatarMaterial ? { avatarMaterial: card.avatarMaterial } : {}),
        ...(card.avatarView ? { avatarView: card.avatarView } : {}),
        share: grant, pinnedAt: 0, summary: "", time: grant.createdAt,
      }] });
    }
    if (!home.online) {
      requested.delete(id);
      prefetches.delete(id);
      directories.get(id)!.seq = -1;
    }
    next.set(id, { hostId: id, label: card.hostLabel, entry, online: home.online, canCreate: false,
      available: home.online && sameHome && !!old?.available, panel: sameHome && !!old?.panel,
      ...(sameHome && old?.panelVersion ? { panelVersion: old.panelVersion } : {}),
      preview: sameHome && !!old?.preview, fileTransfer: sameHome && !!old?.fileTransfer });
  }
  for (const id of previous.keys()) if (!next.has(id)) forgetSharedBot(id);
  if (item?.hostId.startsWith("share:") && !previous.has(item.hostId) && !next.has(item.hostId)) forgetSharedBot(item.hostId);
  batch(() => {
    sharedHosts.set(next);
    shareDirectoryReady.set(true);
    updateBots();
    const bot = selected();
    if (bot?.share && !owner(bot.hostId)?.available) {
      watch = undefined;
      progress.set(idleProgress);
      loadingOlder.set(false);
    }
  });
  for (const host of next.values()) if (host.online) discover(host.hostId);
}

function discover(id: string) {
  if (requested.has(id)) return;
  const attempt = { requestId: uid(), waiting: true };
  requested.set(id, attempt);
  void requestDirectory(id, attempt.requestId).then(() => { attempt.waiting = false; }).catch(() => {
    if (requested.get(id) !== attempt) return;
    setTimeout(() => {
      if (requested.get(id) !== attempt) return;
      requested.delete(id);
      if (owner(id)?.online) discover(id);
    }, 5000);
  });
}
function requestDirectory(host: string, requestId = uid()) {
  const signature = directories.get(host)?.signature;
  const isShare = sharedHosts().has(host);
  return relay!.request(host, {
    kind: "directory.sync.req",
    requestId,
    directoryVersion: 2,
    panelVersion: isShare ? 1 : 2,
    previewVersion: 1,
    ...(isShare ? {} : { routineVersion: 2 }),
    previews: true,
    syncVersion: PEER_SYNC_VERSION,
    ...(signature ? { known: { signature } } : {}),
  });
}
function matchesLease(b: BotItem) {
  const lease = b.migratable && leases.get(b.id);
  return !lease || (lease.homeHostId === b.hostId && lease.ownerEpoch === b.epoch && lease.placement === "active");
}
function updateHomeDirectory(rows: BotItem[], c: Session["credentials"] | undefined) {
  // Restored rows are for the homepage only. A live directory replaces all restored rows for that PC.
  const restored = homeBots().filter(b => b.restored && !directories.has(b.hostId) &&
    (!connected() || (!!owner(b.hostId) && matchesLease(b))));
  const next = [...rows, ...restored];
  homeBots.set(next);
  if (!connected() || !c) return;
  const cache: HomePreview[] = next.filter(b => !b.share).map(({ id, threadId, name, shape, color, avatarStyle, avatarExpression, avatarMaterial, avatarView, avatarImage, pinned, pinnedAt, migratable, hostId, epoch, summary, time }) =>
    ({
      id,
      threadId,
      name,
      shape,
      color,
      ...(avatarStyle ? { avatarStyle } : {}),
      ...(avatarExpression ? { avatarExpression } : {}),
      ...(avatarMaterial ? { avatarMaterial } : {}),
      ...(avatarView ? { avatarView } : {}),
      ...(avatarImage ? { avatarImage } : {}),
      pinned,
      pinnedAt,
      migratable,
      hostId,
      epoch,
      summary,
      time,
    }));
  const snapshot = JSON.stringify(cache);
  if (snapshot === savedHomeDirectory) return;
  savedHomeDirectory = snapshot;
  void saveHomeDirectory(scope(c.coordinatorUrl, c.accountId), cache).catch(() => {
    if (session()?.credentials === c && savedHomeDirectory === snapshot) savedHomeDirectory = "";
  });
}
function updateBots() {
  const rows = [...directories.values()].flatMap(d => d.bots).filter(matchesLease);
  const c = session()?.credentials;
  if (c) {
    const keys = new Set<string>();
    const rowByKey = new Map<string, BotItem>();
    const rowBySeenKey = new Map<string, BotItem>();
    for (const bot of rows) {
      const key = threadKey(c, bot);
      keys.add(key);
      rowByKey.set(key, bot);
      rowBySeenKey.set(seenKey(bot), bot);
      const stamp = previewStamp(bot);
      const cached = threadCache.peek(key);
      if (cached && !previewMatches(cached.syncedPreview, stamp) && (cached.syncedPreview !== undefined || hasPreviewContent(stamp))) {
        cached.stale = true;
        cached.windowDigest = undefined;
        failedPrefetches.delete(key);
      }
      if ((bot.readAt === undefined || bot.share) && !readReplyTimes.has(key)) {
        markRepliesRead(key, bot.lastReplyAt);
      }
    }
    const curPendingRead = pendingReadAt();
    let readChanged = false;
    const nextPendingRead: Record<string, number> = {};
    for (const [key, at] of Object.entries(curPendingRead)) {
      const bot = rowByKey.get(key);
      if (bot && bot.readAt !== undefined && at > bot.readAt) nextPendingRead[key] = at;
      else readChanged = true;
    }
    if (readChanged) pendingReadAt.set(nextPendingRead);

    const curCleared = pendingClearedMark();
    let clearChanged = false;
    const nextCleared: Record<string, boolean> = {};
    for (const [key, cleared] of Object.entries(curCleared)) {
      const bot = rowByKey.get(key);
      if (cleared && bot?.markedUnread === true) nextCleared[key] = true;
      else clearChanged = true;
    }
    if (clearChanged) pendingClearedMark.set(nextCleared);

    const curPendingSeen = pendingSeenWorks();
    let seenChanged = false;
    const nextPendingSeen: Record<string, readonly string[]> = {};
    for (const [key, ids] of Object.entries(curPendingSeen)) {
      const bot = rowBySeenKey.get(key);
      if (!bot || bot.seenDoneWorkIds === undefined || !bot.recentDoneWorkIds) { seenChanged = true; continue; }
      const recent = new Set(bot.recentDoneWorkIds.map(w => w.id));
      const synced = new Set(bot.seenDoneWorkIds);
      const remaining = ids.filter(id => recent.has(id) && !synced.has(id));
      if (remaining.length) nextPendingSeen[key] = remaining;
      if (remaining.length !== ids.length) seenChanged = true;
    }
    if (seenChanged) pendingSeenWorks.set(nextPendingSeen);

    threadCache.retainKeys(keys);
    for (const key of failedPrefetches.keys()) if (!keys.has(key)) failedPrefetches.delete(key);
    if (connected()) setWorkSeen(c, syncWorkSeen(workSeen(), rows, owner, ({ hostId, leasedBotId }) => {
      const host = owner(hostId);
      if (hostId.startsWith("share:")) return !shareDirectoryReady() || !!host;
      const lease = leasedBotId && leases.get(leasedBotId);
      return !!(lease && lease.placement !== "archived_out") || !!host && !host.available;
    }));
  }
  bots.set(rows);
  updateHomeDirectory(rows, c);
  const opened = previewEntry();
  if (opened && !rows.some(b => b.id === opened.ref.botId && b.hostId === opened.ref.ownerHostId && b.epoch === opened.ref.ownerEpoch)) previewEntry.set(null);
  const dlg = fileLinkDialog();
  if (dlg && !rows.some(b => b.id === dlg.ref.botId && b.hostId === dlg.ref.ownerHostId && b.epoch === dlg.ref.ownerEpoch)) closeFileLinkDialog();
  const old = selected();
  if (!old) return;
  const current = rows.find(b => b.hostId === old.hostId && b.id === old.id);
  if (!current) {
    if (watch) { unwatch(); ++viewToken; loadingOlder.set(false); }
    // A restarting owner advertises its device before it finishes verifying the Bot leases.
    // Keep the open chat read-only while its fresh directory catches up.
    if (!owner(old.hostId) || !matchesLease(old)) {
      leaveChat();
      batch(() => {
        selected.set(null); composer.set(null); messages.set([]); attentions.set([]); replyingAttention.set({}); cursor.set(""); page.set("home");
        if (old.share) alert.set(`${old.share.ownerName}已停止分享「${old.name}」`);
      });
    }
    return;
  }
  if (current.epoch !== old.epoch || current.threadId !== old.threadId) { openChat(current, undefined, false); return; }
  selected.set(current);
}
export function canUseBot(bot: BotItem) {
  return !!owner(bot.hostId)?.available && bots().some(b => b.hostId === bot.hostId && b.id === bot.id && b.epoch === bot.epoch);
}
export function canInspectRoutine(bot: BotItem) {
  return !bot.share && owner(bot.hostId)?.panelVersion === 2;
}
function receiveSharedBot(id: string, packet: Extract<ControlPacket, { kind: "share.directory.res" }>) {
  const current = sharedHosts().get(id), directory = directories.get(id), row = directory?.bots[0], bot = packet.bot;
  if (!current?.online || !directory || !row || bot?.id !== row.id || bot.threadId !== row.threadId ||
    bot.ownerEpoch !== row.epoch || !Number.isSafeInteger(packet.seq) || packet.seq < 0 || packet.seq < directory.seq ||
    typeof bot.name !== "string" || typeof bot.shape !== "string" || typeof bot.color !== "string") return;
  const { name, color, shape, avatarStyle, avatarExpression, avatarMaterial, avatarView, avatarImage, lastReplyAt } = bot;
  const createdAt = Number.isFinite(bot.createdAt) ? bot.createdAt : row.createdAt;
  const hasPanel = packet.panelVersion === 1 || packet.panelVersion === 2;
  const {
    avatarStyle: _oldStyle,
    avatarExpression: _oldExpr,
    avatarMaterial: _oldMat,
    avatarView: _oldView,
    avatarImage: _oldImg,
    ...baseRow
  } = row;
  directory.seq = packet.seq;
  directory.bots = [{
    ...baseRow,
    name,
    color,
    shape,
    ...(typeof avatarStyle === "string" && avatarStyle ? { avatarStyle } : {}),
    ...(isBloubExpressionId(avatarExpression) ? { avatarExpression } : {}),
    ...(isBloubMaterialId(avatarMaterial) ? { avatarMaterial } : {}),
    ...(isBloubViewId(avatarView) ? { avatarView } : {}),
    ...(typeof avatarImage === "string" && avatarImage ? { avatarImage } : {}),
    createdAt,
    ...workCounts(bot, hasPanel),
    lastReplyAt,
    time: Math.max(row.time, lastReplyAt ?? 0),
  }];
  const next = new Map(sharedHosts()).set(id, {
    ...current,
    available: true,
    preview: packet.previewVersion === 1,
    fileTransfer: packet.fileTransferVersion === 1,
    panel: hasPanel,
    ...(packet.panelVersion ? { panelVersion: packet.panelVersion } : {}),
  });
  batch(() => { sharedHosts.set(next); updateBots(); });
  syncHostAfterDirectory(id, packet.seq);
}

function syncHostAfterDirectory(host: string, seq: number) {
  const current = selected();
  if (current?.hostId === host) {
    if (!watch) { void history(); return; }
    if (watch.windowSeq !== undefined && openThread && seq > watch.seq) {
      const stamp = previewStamp(current);
      const latestLoadedTime = messages().at(-1)?.time ?? 0;
      if (hasPreviewContent(stamp) && !previewMatches(openThread.syncedPreview, stamp) &&
        (stamp.time > latestLoadedTime || stamp.lastReplyAt > latestLoadedTime)) {
        openThread.stale = true;
        openThread.windowDigest = undefined;
        void history();
      }
    }
    return;
  }
  schedulePrefetch(host);
}

function schedulePrefetchAll() {
  if (!active || !connected() || !session() || !relay) return;
  const hostIds = new Set(bots().map(b => b.hostId));
  for (const hostId of hostIds) schedulePrefetch(hostId);
}

function pickPrefetchCandidate(hostId: string): BotItem | undefined {
  const c = session()?.credentials;
  if (!c) return undefined;
  const hostBots = bots().filter(b => b.hostId === hostId && canUseBot(b));
  const recentTop = new Set(
    hostBots.filter(b => hasPreviewContent(previewStamp(b)))
      .sort((a, b) => Math.max(b.time, b.lastReplyAt ?? 0) - Math.max(a.time, a.lastReplyAt ?? 0))
      .slice(0, PREFETCH_BOT_LIMIT)
      .map(b => b.id),
  );
  let best: { bot: BotItem; tier: number; sortTime: number } | undefined;
  for (const bot of hostBots) {
    const stamp = previewStamp(bot);
    if (!hasPreviewContent(stamp)) continue;
    const key = threadKey(c, bot);
    if (failedPrefetches.get(key) === previewKey(stamp)) continue;
    const cached = threadCache.peek(key);
    if (cached?.loaded && !cached.stale && previewMatches(cached.syncedPreview, stamp)) continue;
    const tier = cached?.stale ? 0 : hasUnreadReply(bot) ? 1 : recentTop.has(bot.id) ? 2 : -1;
    if (tier < 0) continue;
    const sortTime = Math.max(bot.time, bot.lastReplyAt ?? 0);
    if (!best || tier < best.tier || (tier === best.tier && sortTime > best.sortTime)) {
      best = { bot, tier, sortTime };
    }
  }
  return best?.bot;
}

function schedulePrefetch(hostId: string) {
  if (!active || !connected() || !session() || !relay || selected()?.hostId === hostId || prefetches.has(hostId) || !owner(hostId)?.available) return;
  const next = pickPrefetchCandidate(hostId);
  if (next) startPrefetch(next);
}

function startPrefetch(bot: BotItem) {
  const account = session(), link = relay;
  if (!account || !link || !canUseBot(bot) || selected()?.hostId === bot.hostId || prefetches.has(bot.hostId)) return;
  const c = account.credentials, key = threadKey(c, bot), stamp = previewStamp(bot);
  const cached = threadCache.peek(key);
  const digest = !cached?.stale && directories.get(bot.hostId)?.signature ? cached?.windowDigest : undefined;
  const stream: ThreadWatch = { id: uid(), ordinal: 0, seq: -1, newer: [] };
  const promise = link.request(bot.hostId, {
    kind: "command.fwd",
    requestId: uid(),
    expectedEpoch: bot.epoch,
    command: {
      type: "message.history",
      requestId: stream.id,
      threadId: bot.threadId,
      limit: 10,
      ...(digest ? { known: { digest } } : {}),
    },
  });
  const prefetch: ThreadPrefetch = {
    key,
    hostId: bot.hostId,
    threadId: bot.threadId,
    epoch: bot.epoch,
    isShare: Boolean(bot.share),
    ...(digest ? { digest } : {}),
    preview: stamp,
    stream,
    promise,
    adopted: false,
    gapped: false,
  };
  prefetches.set(bot.hostId, prefetch);
  const failPrefetch = () => {
    failedPrefetches.set(prefetch.key, previewKey(prefetch.preview));
    schedulePrefetch(prefetch.hostId);
  };
  void promise.then(result => {
    if (prefetches.get(prefetch.hostId) === prefetch) prefetches.delete(prefetch.hostId);
    if (prefetch.adopted || session() !== account || relay !== link) return;
    const currentBot = bots().find(b => threadKey(c, b) === prefetch.key);
    if (!currentBot || openThread?.draft.key === prefetch.key) return;
    if (result.kind !== "command.res" || !result.ok || result.event?.type !== "message.history.loaded") {
      failPrefetch();
      return;
    }
    const event = result.event;
    if (event.threadId !== prefetch.threadId || event.requestId !== prefetch.stream.id ||
      (event.mode !== "unchanged" && event.messages.some(m => m.threadId !== prefetch.threadId))) {
      failPrefetch();
      return;
    }
    let thread = threadCache.take(prefetch.key);
    if (!thread) thread = createThread(prefetch.key);
    if (event.mode === "unchanged" && (!digest || !thread.loaded || event.windowDigest !== digest)) {
      thread.windowDigest = undefined;
      thread.stale = true;
      threadCache.retain(thread);
      failPrefetch();
      return;
    }
    if (event.mode !== "unchanged") {
      const merged = mergeHistoryPage(event, thread, false, prefetch.isShare, thread.messages, thread.attentions);
      thread.messages = merged.messages;
      thread.attentions = merged.attentions;
      thread.olderLoaded = merged.olderLoaded;
      if (!merged.keptOlder) thread.cursor = merged.cursor;
      thread.windowDigest = event.mode === "window" && isSyncDigest(event.windowDigest) ? event.windowDigest : undefined;
    }
    for (const delta of prefetch.stream.newer) {
      if (delta.seq <= result.seq) continue;
      thread.windowDigest = undefined;
      const lines = projectLines(delta.event.messages.filter(m => m.threadId === prefetch.threadId), prefetch.isShare);
      if (lines.length) thread.messages = merge(thread.messages, lines);
      if (delta.event.attentions?.length) thread.attentions = mergeAttentions(thread.attentions, delta.event.attentions);
    }
    prefetch.stream.newer = [];
    thread.loaded = true;
    const latestPreview = previewStamp(currentBot);
    const latestLineTime = thread.messages.at(-1)?.time ?? 0;
    const caughtUp = !prefetch.gapped && (previewMatches(prefetch.preview, latestPreview) ||
      (latestPreview.time > 0 && latestLineTime >= latestPreview.time && latestPreview.lastReplyAt <= latestLineTime));
    thread.syncedPreview = caughtUp ? latestPreview : prefetch.preview;
    thread.stale = !caughtUp;
    if (!caughtUp) thread.windowDigest = undefined;
    failedPrefetches.delete(prefetch.key);
    threadCache.retain(thread);
    if (selected()?.hostId !== prefetch.hostId) {
      void link.send(prefetch.hostId, { kind: "thread.unwatch", threadId: prefetch.threadId }).catch(() => {});
      schedulePrefetch(prefetch.hostId);
    }
  }, () => {
    if (prefetches.get(prefetch.hostId) === prefetch) prefetches.delete(prefetch.hostId);
    if (prefetch.adopted || session() !== account || relay !== link) return;
    failPrefetch();
  });
}

export function warmChat(bot: BotItem) {
  const c = session()?.credentials;
  if (!c || !active || !connected() || !canUseBot(bot) || selected()?.hostId === bot.hostId || prefetches.has(bot.hostId)) return;
  const key = threadKey(c, bot), stamp = previewStamp(bot);
  const cached = threadCache.peek(key);
  if (cached?.loaded && !cached.stale && previewMatches(cached.syncedPreview, stamp)) return;
  startPrefetch(bot);
}

function receive(host: string, packet: ControlPacket) {
  if (packet.kind === "share.directory.res") { receiveSharedBot(host, packet); return; }
  if (packet.kind === "directory.unchanged") {
    const cached = directories.get(host);
    if (!cached || packet.syncVersion !== PEER_SYNC_VERSION || !cached.signature || packet.signature !== cached.signature || !owner(host)?.online) return;
    const attempt = requested.get(host);
    if (attempt?.waiting && packet.requestId !== attempt.requestId) return;
    if (attempt) attempt.waiting = false;
    cached.seq = packet.seq;
    batch(() => {
      hosts.set(hosts().map(h => h.hostId === host ? { ...h, available: true, fileTransfer: packet.fileTransferVersion === 1 } : h));
      updateBots();
    });
    syncHostAfterDirectory(host, packet.seq);
    return;
  }
  if (packet.kind === "directory.page" || packet.kind === "snapshot.sync.res" && packet.directoryVersion === 2) {
    if (sharedHosts().has(host)) return;
    if (packet.kind === "snapshot.sync.res" && packet.snapshot.hostId !== host) return;
    const attempt = requested.get(host);
    const current = directories.get(host);
    const restored = current ? [] : homeBots().filter(b => b.restored && b.hostId === host);
    // Wait for the requested directory if an unsolicited startup broadcast could lack previews.
    if (attempt?.waiting && (current?.signature || restored.length) && packet.requestId !== attempt.requestId) return;
    if (attempt?.requestId === packet.requestId) attempt.waiting = false;
    const entries: DirectoryEntry[] = packet.kind === "directory.page" ? packet.bots : packet.snapshot.bots;
    const seq = packet.kind === "directory.page" ? packet.seq : packet.snapshot.seq;
    const signature = packet.kind === "directory.page" && packet.syncVersion === PEER_SYNC_VERSION && isSyncDigest(packet.signature) ? packet.signature : undefined;
    if (!signature && seq < (current?.seq ?? -1)) return;
    const previous = new Map((current?.bots ?? restored).map(b => [b.id, b]));
    directories.set(host, { seq, signature, bots: entries.filter(b => !b.hidden).map(b => {
      const epoch = b.ownerEpoch ?? 0, old = previous.get(b.id);
      const legacy = !signature && old?.epoch === epoch && old.threadId === b.threadId ? old : undefined;
      const { readAt: _rawReadAt, markedUnread: _rawMarked, unreadCount: _rawUnread, seenDoneWorkIds: _rawSeen, ...cleanEntry } = b;
      const { seenDoneWorkIds: _fromRead, ...readFields } = readSummary(b);
      return { ...cleanEntry, ...readFields, ...workCounts(b), hostId: host, epoch, pinnedAt: b.pinnedAt ?? 0,
        summary: b.preview?.text ?? legacy?.summary ?? "", time: b.preview?.time ?? legacy?.time ?? b.createdAt ?? 0 };
    }) });
    batch(() => {
      hosts.set(hosts().map(h => h.hostId === host ? {
        ...h,
        available: h.online,
        preview: packet.previewVersion === 1,
        fileTransfer: packet.fileTransferVersion === 1,
        canCreate: packet.kind === "directory.page" && packet.canCreate === true,
        panel: packet.kind === "directory.page" || packet.panelVersion === 1 || packet.panelVersion === 2,
        ...(packet.panelVersion === 2
          ? { panelVersion: 2 as const }
          : (packet.kind === "directory.page" || packet.panelVersion === 1)
            ? { panelVersion: 1 as const }
            : {}),
      } : h));
      updateBots();
    });
    syncHostAfterDirectory(host, seq);
    return;
  }
  if (packet.kind !== "event.push" || packet.fromHostId !== host || packet.event.type !== "thread.delta") return;
  const bot = selected(), stream = packet.stream;
  const prefetch = prefetches.get(host);
  if (prefetch && stream?.requestId === prefetch.stream.id && prefetch.threadId === packet.event.threadId) {
    if (stream.ordinal <= prefetch.stream.ordinal) return;
    if (stream.ordinal === prefetch.stream.ordinal + 1 && (stream.ownerEpoch ?? 0) === prefetch.epoch) {
      prefetch.stream.ordinal = stream.ordinal;
      prefetch.stream.newer.push({ seq: packet.seq, event: packet.event });
    } else {
      prefetch.gapped = true;
    }
    return;
  }
  if (!bot || bot.hostId !== host || bot.threadId !== packet.event.threadId || !watch || stream?.requestId !== watch.id) return;
  if (stream.ordinal <= watch.ordinal) return;
  if (stream.ordinal !== watch.ordinal + 1 || (stream.ownerEpoch ?? 0) !== bot.epoch) {
    void history(); return;
  }
  watch.ordinal = stream.ordinal;
  const event = packet.event;
  if (watch.windowSeq === undefined) {
    watch.newer.push({ seq: packet.seq, event });
  } else if (packet.seq > watch.windowSeq) {
    if (packet.seq < watch.seq) { void history(); return; }
    watch.seq = packet.seq;
    batch(() => applyThreadDelta(bot.threadId, packet.seq, event));
  }
}
function projectLines(entries: Message[], isShare = Boolean(selected()?.share)) {
  const guestAccountId = isShare ? session()?.credentials.accountId : undefined;
  return entries.map(message => projectMessage(message, guestAccountId));
}
function applyThreadDelta(threadId: string, seq: number, event: ThreadDelta) {
  if (openThread) openThread.windowDigest = undefined;
  const lines = projectLines(event.messages.filter(m => m.threadId === threadId));
  if (lines.length) messages.set(merge(messages(), lines));
  if (event.attentions?.length) attentions.set(mergeAttentions(attentions(), event.attentions));
  const cur = selected();
  if (cur && cur.threadId === threadId && (event.lastReplyAt !== undefined || event.unreadCount !== undefined)) {
    const dir = directories.get(cur.hostId);
    const idx = dir?.bots.findIndex(b => b.id === cur.id && b.threadId === threadId && b.epoch === cur.epoch) ?? -1;
    if (dir && idx >= 0) {
      const target = dir.bots[idx]!;
      const raisedReply = event.lastReplyAt !== undefined && (target.lastReplyAt ?? 0) < event.lastReplyAt;
      const normalizedUnread = event.unreadCount !== undefined && event.unreadCount > 0 ? event.unreadCount : undefined;
      const changedUnread =
        event.unreadCount !== undefined &&
        target.unreadCount !== normalizedUnread &&
        (raisedReply || event.lastReplyAt === undefined || event.lastReplyAt >= (target.lastReplyAt ?? 0));
      if (raisedReply || changedUnread) {
        const updated: BotItem = { ...target, ...(raisedReply ? { lastReplyAt: event.lastReplyAt } : {}) };
        if (changedUnread) {
          if (normalizedUnread !== undefined) updated.unreadCount = normalizedUnread;
          else delete updated.unreadCount;
        }
        dir.bots = dir.bots.map((b, i) => i === idx ? updated : b);
        updateBots();
      }
    }
  }
  progress.set(applyDelta(progress(), seq, event)); threadError.set(event.error || "");
}
export async function loadImage(messageId: string, image: ChatImage) {
  const bot = selected(), link = relay;
  if (!bot || !link || !canUseBot(bot)) throw new Error("归属电脑离线");
  return link.images.load(bot.hostId, messageId, image);
}
function merge(current: Line[], next: Line[]) {
  return [...new Map([...current, ...next].map(m => [m.id, m])).values()].sort((a, b) => a.time - b.time);
}
export async function history(older = false, adopted?: ThreadPrefetch, markOnEntry = false) {
  const bot = selected(), link = relay, thread = openThread;
  if (!bot || !link || !thread || !canUseBot(bot) || (older && (!cursor() || loadingOlder()))) return;
  const token = viewToken;
  const id = !older && adopted ? adopted.stream.id : uid();
  if (older) loadingOlder.set(true);
  else {
    watch = adopted ? adopted.stream : { id, ordinal: 0, seq: -1, newer: [] };
    loadingOlder.set(false);
    firstScreen.set(thread.loaded ? "cached" : "loading");
  }
  const stream = watch;
  const digest = !older && adopted
    ? adopted.digest
    : !older && !thread.stale && directories.get(bot.hostId)?.signature ? thread.windowDigest : undefined;
  try {
    const result = !older && adopted
      ? await adopted.promise
      : await link.request(bot.hostId, { kind: "command.fwd", requestId: uid(), expectedEpoch: bot.epoch,
        command: { type: "message.history", requestId: id, threadId: bot.threadId, limit: 10,
          ...(older ? { beforeMessageId: cursor() } : digest ? { known: { digest } } : {}) } });
    if (token !== viewToken || watch !== stream) return;
    if (result.kind !== "command.res" || !result.ok || result.event?.type !== "message.history.loaded") throw new Error(result.kind === "command.res" && result.error || "电脑未返回会话");
    const event = result.event;
    if (event.threadId !== bot.threadId || event.requestId !== id ||
      (event.mode !== "unchanged" && event.messages.some(m => m.threadId !== bot.threadId))) throw new Error("电脑返回了其他会话");
    if (event.mode === "unchanged" && (!digest || older || !thread.loaded || event.windowDigest !== digest)) {
      thread.windowDigest = undefined;
      throw new Error("电脑未返回可复用的会话");
    }
    batch(() => {
      if (event.mode !== "unchanged") {
        applyHistoryPage(event, thread, older, markOnEntry);
        if (!older) thread.windowDigest = event.mode === "window" && isSyncDigest(event.windowDigest) ? event.windowDigest : undefined;
      }
      if (!older && stream) {
        stream.windowSeq = stream.seq = result.seq;
        progress.set(applyHistory(idleProgress, result.seq, event)); threadError.set(event.error || "");
        // Ordinals were checked on receipt. Only pushes newer than this read belong after the window.
        for (const delta of stream.newer) {
          if (delta.seq <= result.seq) continue;
          stream.seq = Math.max(stream.seq, delta.seq);
          applyThreadDelta(bot.threadId, delta.seq, delta.event);
        }
        stream.newer = [];
        const latestBot = bots().find(b => b.hostId === bot.hostId && b.id === bot.id && b.epoch === bot.epoch && b.threadId === bot.threadId) ?? bot;
        thread.syncedPreview = previewStamp(latestBot);
        thread.stale = false;
        thread.loaded = true;
        firstScreen.set("ready");
      }
    });
  } catch (e) {
    if (token !== viewToken || watch !== stream) return;
    alert.set(reason(e));
    if (!older) { watch = undefined; progress.set(idleProgress); firstScreen.set("error"); }
  } finally {
    if (older && token === viewToken && watch === stream) loadingOlder.set(false);
  }
}
function mergeHistoryPage(
  event: Extract<EventPayload, { type: "message.history.loaded" }>,
  thread: CachedThread,
  older: boolean,
  isShare: boolean,
  existing: Line[],
  existingAttentions: Attention[],
) {
  const pageLines = projectLines(event.messages, isShare), pageAttentions = event.attentions ?? [];
  // A matching first id proves which cached rows precede the authoritative window; a rolled-back suffix is dropped.
  const boundary = !older && thread.olderLoaded ? existing.findIndex(m => m.id === pageLines[0]?.id) : -1;
  const prefix = boundary > 0 ? existing.slice(0, boundary) : [];
  const keptOlder = prefix.length > 0;
  const nextMessages = older ? merge(pageLines, existing) : keptOlder ? merge(prefix, pageLines) : pageLines;
  const olderAttentionIds = new Set(prefix.map(m => m.attentionId));
  const nextAttentions = older ? mergeAttentions(existingAttentions, pageAttentions)
    : keptOlder ? mergeAttentions(existingAttentions.filter(a => olderAttentionIds.has(a.id)), pageAttentions) : pageAttentions;
  return {
    messages: nextMessages,
    attentions: nextAttentions,
    olderLoaded: older || keptOlder,
    keptOlder,
    cursor: event.hasMore ? event.nextCursor || "" : "",
  };
}
function applyHistoryPage(
  event: Extract<EventPayload, { type: "message.history.loaded" }>,
  thread: CachedThread,
  older: boolean,
  markOnEntry: boolean,
) {
  // On explicit chat entry, the initial history window can include a reply before the home directory publishes it.
  if (markOnEntry && !older && visibleThreadKey() === thread.draft.key) {
    let latestBotAt = 0;
    for (const message of event.messages) {
      if (message.author.kind === "bot" && message.createdAt > latestBotAt) latestBotAt = message.createdAt;
    }
    if (latestBotAt > 0) {
      const c = session()?.credentials, bot = selected();
      if (c && bot) syncReadReply(c, bot, latestBotAt, false);
      else markRepliesRead(thread.draft.key, latestBotAt);
    }
  }
  const merged = mergeHistoryPage(event, thread, older, Boolean(selected()?.share), messages(), attentions());
  messages.set(merged.messages);
  attentions.set(merged.attentions);
  thread.olderLoaded = merged.olderLoaded;
  if (!merged.keptOlder) cursor.set(merged.cursor);
}
function pendingDraftContent(call?: Extract<Mutation, { method: "send" }>): DraftContent | undefined {
  if (!call) return undefined;
  return {
    text: call.text,
    images: call.images,
    files: call.files,
    reply: call.replyTo
      ? {
          messageId: call.replyTo,
          text: call.replyText ?? "",
          ...(call.workId ? { workId: call.workId } : {}),
        }
      : null,
  };
}
function openChat(bot: BotItem, workList: WorkList | undefined, markOnOpen: boolean) {
  const c = session()?.credentials;
  const current = c ? bots().find(row => row.hostId === bot.hostId && row.id === bot.id && row.epoch === bot.epoch && row.threadId === bot.threadId) : undefined;
  if (!c || !current) return;
  leaveChat();
  const key = threadKey(c, current);
  const stamp = previewStamp(current);
  let adopted: ThreadPrefetch | undefined;
  const inflight = prefetches.get(current.hostId);
  if (inflight && !inflight.gapped && inflight.key === key && previewMatches(inflight.preview, stamp)) {
    inflight.adopted = true;
    prefetches.delete(current.hostId);
    adopted = inflight;
  }
  let thread = threadCache.take(key);
  if (!thread) thread = createThread(key);
  openThread = thread;
  batch(() => {
    detailWorkList.set(current.share ? workList : undefined);
    if (detailWorkList()) tab.set("activity");
    selected.set(current); composer.set(thread.draft); messages.set(thread.messages); attentions.set(thread.attentions); cursor.set(thread.cursor);
    replyingAttention.set({}); threadError.set(""); alert.set("");
    firstScreen.set(thread.loaded ? "cached" : "loading"); page.set(detailWorkList() ? "detail" : "chat");
  });
  void thread.draft.open(pendingDraftContent(pendingSend(current)?.call));
  void history(false, adopted, markOnOpen);
  if (markOnOpen) syncReadReply(c, current, openChatLatestBotReplyAt(current), true);
}
export function chat(bot: BotItem, workList?: WorkList) {
  openChat(bot, workList, true);
}
export function pendingSend(bot: BotItem) {
  const item = pending();
  if (item?.call.method === "send" && item.hostId === bot.hostId && item.call.botId === bot.id &&
      (!bot.share || item.call.epoch === bot.epoch) &&
      (!item.call.threadId || item.call.threadId === bot.threadId)) return { requestId: item.requestId, call: item.call };
}
export function setDetailTab(next: PanelTab) { batch(() => { detailWorkList.set(undefined); tab.set(next); }); }
export function showDetails(next: PanelTab = "activity") { setDetailTab(next); alert.set(""); page.set("detail"); }
export function panelReader() {
  const link = relay, bot = selected();
  return async (query: PanelQuery) => {
    if (!link || link !== relay || !bot || !canUseBot(bot)) throw new Error("归属电脑离线");
    if (!owner(bot.hostId)?.panel) throw new Error("请更新归属电脑以查看详情");
    const res = await link.request(bot.hostId, { kind: "panel.req", requestId: uid(), botId: bot.id, epoch: bot.epoch, query, previewVersion: 1 });
    if (res.kind !== "panel.res" || !res.result) throw new Error(res.kind === "panel.res" && res.error || "电脑没有返回详情");
    return res.result;
  };
}
export function resume() {
  const item = pending();
  if (!item) return;
  if (item.call.method === "create") { create(); return; }
  const { botId } = item.call;
  const bot = bots().find(b => b.id === botId && b.hostId === item.hostId);
  if (bot) chat(bot); else alert.set("等待原电脑上线，再确认上次发送");
}
export function create() {
  const old = pending(), choices = hosts().filter(h => h.available && h.canCreate);
  selectedHost.set(old?.call.method === "create" ? old.hostId : choices.length === 1 ? choices[0]!.hostId : "");
  name.set(old?.call.method === "create" ? old.call.name : "");
  createAvatar.set(
    old?.call.method === "create"
      ? {
          shape: old.call.shape ?? DEFAULT_BLOUB_SHAPE,
          color: old.call.color ?? DEFAULT_BLOUB_COLOR,
          expression: old.call.avatarExpression ?? DEFAULT_BLOUB_EXPRESSION,
          material: old.call.avatarMaterial ?? DEFAULT_BLOUB_MATERIAL,
        }
      : defaultCreateAvatar(),
  );
  alert.set(""); page.set("create");
}

export async function savePersonalAvatar(next: UserBloubAvatar | null): Promise<boolean> {
  const c = session()?.credentials;
  if (!c) return false;
  const normalized = next ? normalizeUserBloubAvatar(next) : null;
  if (next && !normalized) return false;
  userAvatar.set(normalized);
  try {
    await saveUserAvatar(scope(c.coordinatorUrl, c.accountId), normalized);
    return true;
  } catch (e) {
    alert.set(reason(e));
    return false;
  }
}

export async function updateBotAvatar(
  bot: BotItem,
  draft: BloubAvatarPreset,
  options?: { clearImage?: boolean },
): Promise<boolean> {
  if (savingBotAvatar()) return false;
  const account = session(), link = relay, pc = owner(bot.hostId);
  if (!account || !link || !pc?.available || !connected() || bot.share || !canUseBot(bot)) {
    alert.set("归属电脑不可写");
    return false;
  }
  savingBotAvatar.set(true);
  alert.set("");
  try {
    const requestId = "peer:" + account.credentials.hostId + ":" + uid();
    const result = await link.request(pc.hostId, {
      kind: "command.fwd",
      requestId: uid(),
      expectedEpoch: bot.epoch,
      command: {
        type: "bot.upsert",
        requestId,
        bot: {
          id: bot.id,
          name: bot.name,
          shape: draft.shape,
          color: draft.color,
          avatarExpression: draft.expression,
          avatarMaterial: draft.material,
          ...(options?.clearImage ? { avatarImage: null } : {}),
        },
      },
    });
    if (session() !== account) return false;
    if (result.kind !== "command.res") throw new Error("电脑未返回保存确认");
    if (!result.ok) throw new Error(result.error || "保存头像失败");
    const dir = directories.get(bot.hostId);
    if (dir) {
      dir.bots = dir.bots.map((item) => {
        if (item.id !== bot.id) return item;
        const { avatarImage: _oldImg, ...rest } = item;
        return {
          ...rest,
          shape: draft.shape,
          color: draft.color,
          avatarExpression: draft.expression,
          avatarMaterial: draft.material,
          ...(!options?.clearImage && item.avatarImage ? { avatarImage: item.avatarImage } : {}),
        };
      });
      updateBots();
    }
    void requestDirectory(bot.hostId).catch(() => {});
    return true;
  } catch (e) {
    if (session() === account) alert.set(reason(e));
    return false;
  } finally {
    savingBotAvatar.set(false);
  }
}
export async function submit(method: "create" | "send") {
  if (sending()) return;
  const account = session(), link = relay, bot = selected(), pc = owner(method === "create" ? selectedHost() : bot?.hostId ?? "");
  if (!account || !link || !pc?.available || !connected() ||
    (method === "create" ? !pc.canCreate : !bot || !canUseBot(bot))) { alert.set("归属电脑不可写"); return; }
  const edit = composer(), old = pending();
  const value = (method === "create" ? name() : edit?.text() ?? "").trim();
  const images = method === "send" ? edit?.images() ?? [] : [];
  const files = method === "send" ? edit?.files() ?? [] : [];
  if ((!value && !images.length && !files.length) || (method === "send" && (!edit?.ready() || edit.importing()))) return;
  if (old && (old.hostId !== pc.hostId || old.call.method !== method ||
    (old.call.method === "send" ? !bot || !pendingSend(bot) : old.call.name !== value))) {
    alert.set("上次操作尚无回执，请先重试原操作"); return;
  }
  const c = account.credentials, s = scope(c.coordinatorUrl, c.accountId);
  const reply = method === "send" ? edit?.reply() : null;
  const avatarDraft = createAvatar();
  const call: Mutation = old?.call ?? (method === "create"
    ? {
        method,
        name: value,
        shape: avatarDraft.shape,
        color: avatarDraft.color,
        avatarExpression: avatarDraft.expression,
        avatarMaterial: avatarDraft.material,
      }
    : {
      method,
      text: edit!.text(),
      botId: bot!.id,
      threadId: bot!.threadId,
      epoch: bot!.epoch,
      ...(images.length ? { images } : {}),
      ...(files.length ? { files } : {}),
      ...(reply ? { replyTo: reply.messageId, replyText: reply.text, ...(reply.workId ? { workId: reply.workId } : {}) } : {}),
    });
  const item = old ?? { scope: s, hostId: pc.hostId, requestId: "peer:" + c.hostId + ":" + uid(), call };
  const requestId = item.requestId, token = viewToken;
  const currentShare = () => !bot?.share || sharedHosts().get(bot.hostId)?.entry.home.ownerEpoch === bot.epoch;
  if (method === "send") markCurrentChatRead();
  sending.set(true); alert.set("");
  try {
    await storePending(s, item);
    if (session() !== account || !currentShare()) return;
    pending.set(item);
    const threadId = call.method === "send" ? call.threadId ?? bot!.threadId : "";
    const outgoingImages = call.method === "send" ? call.images?.map(({ name, data }) => ({ name, data })) : undefined;
    const result = await link.request(pc.hostId, { kind: "command.fwd", requestId: uid(),
      ...(call.method === "create"
        ? {
            command: {
              type: "bot.create" as const,
              requestId,
              name: call.name,
              ...(call.shape ? { shape: call.shape } : {}),
              ...(call.color ? { color: call.color } : {}),
              ...(call.avatarExpression ? { avatarExpression: call.avatarExpression } : {}),
              ...(call.avatarMaterial ? { avatarMaterial: call.avatarMaterial } : {}),
            },
          }
        : { expectedEpoch: call.epoch, command: {
          requestId,
          botId: call.botId,
          threadId,
          text: call.text.trim(),
          ...(call.replyTo ? { replyTo: call.replyTo } : {}),
          ...(call.workId && !bot?.share ? { workId: call.workId } : {}),
          ...(call.files?.length ? { type: "message.send-files" as const,
            files: call.files.map(({ name, data }) => ({ name, data })), ...(outgoingImages?.length ? { images: outgoingImages } : {}) }
            : outgoingImages?.length ? { type: "message.send-images" as const, images: outgoingImages } : { type: "message.send" as const }),
        } }) });
    if (session() !== account || !currentShare() || result.kind !== "command.res") return;
    // Keep the original ledger key until both the receipt and its draft update are durable.
    if (call.method === "send" && edit) await edit.save(result.ok ? { text: "", reply: null } : pendingDraftContent(call)!);
    if (!currentShare()) return;
    await storePending(s, null);
    if (session() !== account) return;
    if (result.ok && call.method === "send" && edit && composer()?.key === edit.key) {
      const current = composer()!;
      batch(() => { current.text.set(""); current.images.set([]); current.files.set([]); current.reply.set(null); });
    }
    pending.set(null);
    if (!result.ok) throw new Error(result.error || "归属电脑处理失败");
    if (token !== viewToken) return;
    if (method === "send") return;
    name.set(""); page.set("home");
    let found = bots().find(b => b.hostId === pc.hostId && b.id === result.botId);
    if (!found) {
      await requestDirectory(pc.hostId);
      found = bots().find(b => b.hostId === pc.hostId && b.id === result.botId);
    }
    if (found && token === viewToken && session() === account) chat(found);
  } catch (e) { if (session() === account && currentShare()) alert.set(pending() ? "尚无电脑回执，点重试确认" : reason(e)); }
  finally { sending.set(false); }
}

export async function replyAttention(attentionId: string, value: string, answers?: RemoteAnswers): Promise<boolean> {
  const account = session(), link = relay, bot = selected(), pc = owner(bot?.hostId ?? "");
  const trimmed = value.trim();
  if (!account || !link || !pc?.available || !connected() || !bot || !canUseBot(bot)) {
    alert.set("归属电脑不可写");
    return false;
  }
  if (bot.share && !guestViewerMayAnswer(account.credentials.accountId, attentions().find(a => a.id === attentionId))) return false;
  if (!trimmed || replyingAttention()[attentionId]) return false;
  markCurrentChatRead();
  const token = viewToken;
  replyingAttention.set({ ...replyingAttention(), [attentionId]: true });
  alert.set("");
  try {
    const requestId = "peer:" + account.credentials.hostId + ":" + uid();
    const result = await link.request(pc.hostId, {
      kind: "command.fwd",
      requestId: uid(),
      expectedEpoch: bot.epoch,
      command: { type: "attention.reply", requestId, attentionId, value: trimmed, ...(answers ? { answers } : {}) },
    });
    if (session() !== account || token !== viewToken) return false;
    if (result.kind !== "command.res") throw new Error("电脑未返回答复确认");
    if (!result.ok) throw new Error(result.error || "提交答复失败");
    return true;
  } catch (e) {
    if (session() === account && token === viewToken) alert.set(reason(e));
    return false;
  } finally {
    const current = replyingAttention();
    if (current[attentionId]) {
      const next = { ...current };
      delete next[attentionId];
      replyingAttention.set(next);
    }
  }
}
