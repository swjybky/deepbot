import type { PreviewSource, PreviewRef, PreviewUpdate } from "../../../packages/agent/src/preview.ts";
import { privateSink } from "./preview-store";
import { createMarkdownImageLoader, inlineImageSink } from "./markdown-preview.ts";
import { createChatImageStore, type CachedChatImage, type ChatImageState, type ImageDimensions } from "./chat-images.ts";
import { batch, signal } from "nsh";
import { PEER_SYNC_VERSION, isSyncDigest, type Attention, type ChatImage, type EventPayload, type Message, type PanelQuery, type PanelTab, type RemoteAnswers } from "../../../packages/agent/src/protocol.ts";
import type { BotLeaseInfo, ControlPacket, DeviceDirectoryEntry, DirectoryEntry } from "../../../packages/agent/src/multihost/types.ts";
import { loginDevice, validateCoordinatorUrl } from "../../../packages/agent/src/multihost/device-session.ts";
import { mergeAttentions, type Line } from "./attentions.ts";
import { signChallenge, type Session } from "./crypto.ts";
import { DeviceRelay, coordinatorPost } from "./relay.ts";
import { ChatDraft, type DraftContent } from "./drafts.ts";
import { ThreadCache, type CachedThread, type ScrollAnchor } from "./thread-cache.ts";
import { BACKGROUND_GRACE_MS } from "./sync-config.ts";
import { applyDelta, applyHistory, idleProgress, type ReplyProgress } from "./reply-progress.ts";
import { identityFor, pendingFor, restore, saveCredentials, saveHint, scope, storePending, type Hint, type Mutation, type Outbox } from "./storage";

export type BotItem = DirectoryEntry & { hostId: string; epoch: number; summary: string; time: number; pinnedAt: number };
type Peer = DeviceDirectoryEntry & { available: boolean; canCreate: boolean; panel: boolean; preview?: boolean };
export type { Line };
type Screen = "loading" | "login" | "home" | "account" | "voice" | "create" | "chat" | "detail";
export const page = signal<Screen>("loading"), session = signal<Session | null>(null), hosts = signal<Peer[]>([]);
export const devices = signal<DeviceDirectoryEntry[]>([]);
export const hint = signal<Hint>({ url: "", email: "" });
export const bots = signal<BotItem[]>([]), selected = signal<BotItem | null>(null), messages = signal<Line[]>([]), attentions = signal<Attention[]>([]);
export const replyingAttention = signal<Record<string, boolean>>({});
export const previewEntry = signal<{ name: string; ref: PreviewRef } | null>(null);
export function showFile(name: string, source: PreviewSource) {
  const b = selected(); if (b) previewEntry.set({ name, ref: { ownerHostId: b.hostId, botId: b.id, ownerEpoch: b.epoch, source } });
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
export const cursor = signal(""), working = signal(false), alert = signal("");
export const sending = signal(false), pending = signal<Outbox | null>(null), composer = signal<ChatDraft | null>(null), name = signal("");
/** The owner's reply progress for the open chat: the desktop's status words and this run's tool calls. */
export const progress = signal<ReplyProgress>(idleProgress);
export const threadError = signal(""), loadingOlder = signal(false), connected = signal(false);
export const firstScreen = signal<"loading" | "cached" | "ready" | "error">("loading");
export const connectionMessage = signal("正在连接协调服务");
export const selectedHost = signal(""), tab = signal<PanelTab>("activity");
export const owner = (id: string) => hosts().find(h => h.hostId === id);
const reason = (e: unknown) => e instanceof Error ? e.message : String(e);
const uid = () => crypto.randomUUID();
export function accountInitial() { return "D"; }
let relay: DeviceRelay | undefined, active = true, viewToken = 0, activation = 0;
let backgroundTimer: ReturnType<typeof setTimeout> | undefined;
const threadCache = new ThreadCache();
let openThread: CachedThread | undefined;
export const chatScroll = () => openThread?.scroll;
export function saveChatScroll(key: string, anchor: ScrollAnchor) {
  if (openThread?.draft.key === key) openThread.scroll = anchor;
}
function threadKey(c: Session["credentials"], b: BotItem) {
  return JSON.stringify([c.coordinatorUrl, c.accountId, b.hostId, b.id, b.threadId, b.epoch]);
}
let panelBack: (() => boolean) | undefined;
export const registerPanelBack = (back?: () => boolean) => { panelBack = back; };
const directories = new Map<string, { seq: number; bots: BotItem[]; signature?: string }>();
const requested = new Map<string, { requestId: string; waiting: boolean }>();
let leases = new Map<string, BotLeaseInfo>();
type ThreadDelta = Extract<EventPayload, { type: "thread.delta" }>;
let watch: { id: string; ordinal: number; seq: number; windowSeq?: number; newer: { seq: number; event: ThreadDelta }[] } | undefined;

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
  unwatch(); ++viewToken; loadingOlder.set(false);
}

export function back() {
  alert.set("");
  if (previewEntry()) { previewEntry.set(null); return true; }
  if (page() === "detail") { if (panelBack?.()) return true; page.set("chat"); return true; }
  if (page() === "voice") { page.set("account"); return true; }
  if (["chat", "create", "account"].includes(page())) {
    leaveChat();
    batch(() => { selected.set(null); composer.set(null); attentions.set([]); replyingAttention.set({}); page.set("home"); });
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
      (!stream || stream.windowSeq !== undefined)) void history();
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
  const item = await pendingFor(scope(c.coordinatorUrl, c.accountId));
  if (session()) resetAccount("");
  connectionMessage.set("正在连接协调服务"); session.set(account); pending.set(item); page.set("home");
  relay = new DeviceRelay(account, {
    directory(peers, list) {
      if (session() !== account) return;
      leases = new Map(list.filter(l => l.accountId === c.accountId).map(l => [l.botId, l]));
      devices.set(peers);
      const pcs = peers.filter(d => d.platform !== "android");
      const online = new Set(pcs.filter(d => d.online).map(d => d.hostId));
      for (const id of requested.keys()) if (!online.has(id)) requested.delete(id);
      for (const id of directories.keys()) {
        if (!pcs.some(d => d.hostId === id)) directories.delete(id);
        else if (!online.has(id)) directories.get(id)!.seq = -1;
      }
      hosts.set(pcs.map(d => ({ ...d, available: d.online && !!owner(d.hostId)?.available, canCreate: !!owner(d.hostId)?.canCreate, preview: !!owner(d.hostId)?.preview, panel: !!owner(d.hostId)?.panel })));
      connected.set(true);
      updateBots();
      if (selected() && !owner(selected()!.hostId)?.available) { watch = undefined; progress.set(idleProgress); }
      for (const pc of pcs) if (pc.online) discover(pc.hostId);
    },
    packet(host, packet) { if (session() === account) receive(host, packet); },
    disconnected(message) {
      if (session() !== account) return;
      connectionMessage.set(message); requested.clear(); watch = undefined; connected.set(false); progress.set(idleProgress); loadingOlder.set(false);
      for (const d of directories.values()) d.seq = -1;
      devices.set(devices().map(d => ({ ...d, online: false })));
      hosts.set(hosts().map(d => ({ ...d, online: false, available: false })));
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
  ++viewToken; relay?.stop(); relay = undefined; watch = undefined; requested.clear(); directories.clear(); leases.clear();
  chatImages.clear(); threadCache.clear(); openThread = undefined;
  batch(() => {
    session.set(null); selected.set(null); previewEntry.set(null); devices.set([]); hosts.set([]); bots.set([]); messages.set([]); attentions.set([]); replyingAttention.set({}); pending.set(null); progress.set(idleProgress);
    cursor.set(""); firstScreen.set("loading"); loadingOlder.set(false); connected.set(false); composer.set(null); name.set(""); page.set("login"); alert.set(feedback);
  });
}
async function clearAccount(feedback: string) {
  resetAccount(feedback);
  await saveCredentials(null);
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
  return relay!.request(host, { kind: "directory.sync.req", requestId, directoryVersion: 2, panelVersion: 1, previewVersion: 1, previews: true,
    syncVersion: PEER_SYNC_VERSION, ...(signature ? { known: { signature } } : {}) });
}
function updateBots() {
  const rows = [...directories.values()].flatMap(d => d.bots).filter(b => {
    const lease = b.migratable && leases.get(b.id);
    return !lease || (lease.homeHostId === b.hostId && lease.ownerEpoch === b.epoch && lease.placement === "active");
  });
  bots.set(rows);
  const c = session()?.credentials;
  if (c) threadCache.retainKeys(new Set(rows.map(b => threadKey(c, b))));
  const opened = previewEntry();
  if (opened && !rows.some(b => b.id === opened.ref.botId && b.hostId === opened.ref.ownerHostId && b.epoch === opened.ref.ownerEpoch)) previewEntry.set(null);
  const old = selected();
  if (!old) return;
  const current = rows.find(b => b.hostId === old.hostId && b.id === old.id);
  if (!current) {
    if (watch) { unwatch(); ++viewToken; loadingOlder.set(false); }
    // A restarting owner advertises its device before it finishes verifying the Bot leases.
    // Keep the open chat read-only while its fresh directory catches up.
    const lease = old.migratable && leases.get(old.id);
    if (!owner(old.hostId) || (lease && (lease.homeHostId !== old.hostId || lease.ownerEpoch !== old.epoch || lease.placement !== "active"))) {
      openThread = undefined;
      batch(() => { selected.set(null); composer.set(null); messages.set([]); attentions.set([]); cursor.set(""); page.set("home"); });
    }
    return;
  }
  if (current.epoch !== old.epoch || current.threadId !== old.threadId) { chat(current); return; }
  selected.set(current);
}
export function canUseBot(bot: BotItem) {
  return !!owner(bot.hostId)?.available && bots().some(b => b.hostId === bot.hostId && b.id === bot.id && b.epoch === bot.epoch);
}
function receive(host: string, packet: ControlPacket) {
  if (packet.kind === "directory.unchanged") {
    const cached = directories.get(host);
    if (!cached || packet.syncVersion !== PEER_SYNC_VERSION || !cached.signature || packet.signature !== cached.signature || !owner(host)?.online) return;
    const attempt = requested.get(host);
    if (attempt?.waiting && packet.requestId !== attempt.requestId) return;
    if (attempt) attempt.waiting = false;
    cached.seq = packet.seq;
    hosts.set(hosts().map(h => h.hostId === host ? { ...h, available: true } : h));
    updateBots();
    if (!watch && selected()?.hostId === host) void history();
    return;
  }
  if (packet.kind === "directory.page" || packet.kind === "snapshot.sync.res" && packet.directoryVersion === 2) {
    if (packet.kind === "snapshot.sync.res" && packet.snapshot.hostId !== host) return;
    const attempt = requested.get(host);
    // A restarting owner can broadcast a legacy full directory before it handles our v1
    // probe. Wait for that probe instead of discarding the negotiated capability.
    if (attempt?.waiting && directories.get(host)?.signature && packet.requestId !== attempt.requestId) return;
    if (attempt?.requestId === packet.requestId) attempt.waiting = false;
    const entries: DirectoryEntry[] = packet.kind === "directory.page" ? packet.bots : packet.snapshot.bots;
    const seq = packet.kind === "directory.page" ? packet.seq : packet.snapshot.seq;
    const signature = packet.kind === "directory.page" && packet.syncVersion === PEER_SYNC_VERSION && isSyncDigest(packet.signature) ? packet.signature : undefined;
    if (!signature && seq < (directories.get(host)?.seq ?? -1)) return;
    const previous = new Map(directories.get(host)?.bots.map(b => [b.id, b]));
    directories.set(host, { seq, signature, bots: entries.filter(b => !b.hidden).map(b => ({
      ...b, hostId: host, epoch: b.ownerEpoch ?? 0, pinnedAt: b.pinnedAt ?? 0,
      summary: b.preview?.text ?? previous.get(b.id)?.summary ?? "", time: b.preview?.time ?? previous.get(b.id)?.time ?? b.createdAt ?? 0,
    })) });
    hosts.set(hosts().map(h => h.hostId === host ? { ...h, available: h.online, preview: packet.previewVersion === 1, canCreate: packet.kind === "directory.page" && packet.canCreate === true, panel: packet.kind === "directory.page" || packet.panelVersion === 1 } : h));
    updateBots();
    if (!watch && selected()?.hostId === host) void history();
    return;
  }
  if (packet.kind !== "event.push" || packet.fromHostId !== host || packet.event.type !== "thread.delta") return;
  const bot = selected(), stream = packet.stream;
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
function applyThreadDelta(threadId: string, seq: number, event: ThreadDelta) {
  if (openThread) openThread.windowDigest = undefined;
  const lines = event.messages.filter(m => m.threadId === threadId).map(line);
  if (lines.length) messages.set(merge(messages(), lines));
  if (event.attentions?.length) attentions.set(mergeAttentions(attentions(), event.attentions));
  progress.set(applyDelta(progress(), seq, event)); threadError.set(event.error || "");
}
const line = (m: Message): Line => ({
  id: m.id, mine: m.author.kind === "person", kind: m.kind, text: m.text, time: m.createdAt, images: m.images,
  ...(m.replyTo ? { replyTo: m.replyTo } : {}),
  ...(m.replyText ? { replyText: m.replyText } : {}),
  ...(m.attentionId ? { attentionId: m.attentionId } : {}),
  ...(m.workId ? { workId: m.workId } : {}),
  ...(m.workTitle ? { workTitle: m.workTitle } : {}),
});
export async function loadImage(messageId: string, image: ChatImage) {
  const bot = selected(), link = relay;
  if (!bot || !link || !canUseBot(bot)) throw new Error("归属电脑离线");
  return link.images.load(bot.hostId, messageId, image);
}
function merge(current: Line[], next: Line[]) {
  return [...new Map([...current, ...next].map(m => [m.id, m])).values()].sort((a, b) => a.time - b.time);
}
export async function history(older = false) {
  const bot = selected(), link = relay, thread = openThread;
  if (!bot || !link || !thread || !canUseBot(bot) || (older && (!cursor() || loadingOlder()))) return;
  const token = viewToken, id = uid();
  if (older) loadingOlder.set(true);
  else {
    watch = { id, ordinal: 0, seq: -1, newer: [] };
    loadingOlder.set(false);
    firstScreen.set(thread.loaded ? "cached" : "loading");
  }
  const stream = watch;
  const digest = !older && directories.get(bot.hostId)?.signature ? thread.windowDigest : undefined;
  try {
    const result = await link.request(bot.hostId, { kind: "command.fwd", requestId: uid(), expectedEpoch: bot.epoch,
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
        applyHistoryPage(event, thread, older);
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
function applyHistoryPage(event: Extract<EventPayload, { type: "message.history.loaded" }>, thread: CachedThread, older: boolean) {
  const pageLines = event.messages.map(line), pageAttentions = event.attentions ?? [], existing = messages();
  // A matching first id proves which cached rows precede the authoritative window; a rolled-back suffix is dropped.
  const boundary = !older && thread.olderLoaded ? existing.findIndex(m => m.id === pageLines[0]?.id) : -1;
  const prefix = boundary > 0 ? existing.slice(0, boundary) : [];
  const keptOlder = prefix.length > 0;
  messages.set(older ? merge(pageLines, existing) : keptOlder ? merge(prefix, pageLines) : pageLines);
  const olderAttentionIds = new Set(prefix.map(m => m.attentionId));
  attentions.set(older ? mergeAttentions(attentions(), pageAttentions)
    : keptOlder ? mergeAttentions(attentions().filter(a => olderAttentionIds.has(a.id)), pageAttentions) : pageAttentions);
  thread.olderLoaded = older || keptOlder;
  if (!keptOlder) cursor.set(event.hasMore ? event.nextCursor || "" : "");
}
function pendingDraftContent(call?: Extract<Mutation, { method: "send" }>): DraftContent | undefined {
  if (!call) return undefined;
  return {
    text: call.text,
    images: call.images,
    reply: call.replyTo
      ? {
          messageId: call.replyTo,
          text: call.replyText ?? "",
          ...(call.workId ? { workId: call.workId } : {}),
        }
      : null,
  };
}
export function chat(bot: BotItem) {
  const c = session()?.credentials;
  if (!c) return;
  leaveChat();
  const key = threadKey(c, bot);
  let thread = threadCache.take(key);
  if (!thread) {
    const draft: ChatDraft = new ChatDraft(key, e => { if (composer() === draft) alert.set(reason(e)); });
    thread = { draft, messages: [], attentions: [], cursor: "", olderLoaded: false, loaded: false };
  }
  openThread = thread;
  batch(() => {
    selected.set(bot); composer.set(thread.draft); messages.set(thread.messages); attentions.set(thread.attentions); cursor.set(thread.cursor);
    replyingAttention.set({}); threadError.set(""); alert.set("");
    firstScreen.set(thread.loaded ? "cached" : "loading"); page.set("chat");
  });
  void thread.draft.open(pendingDraftContent(pendingSend(bot)?.call));
  void history();
}
export function pendingSend(bot: BotItem) {
  const item = pending();
  if (item?.call.method === "send" && item.hostId === bot.hostId && item.call.botId === bot.id &&
      (!item.call.threadId || item.call.threadId === bot.threadId)) return { requestId: item.requestId, call: item.call };
}
export function showDetails(next: PanelTab = "activity") { tab.set(next); alert.set(""); page.set("detail"); }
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
  name.set(old?.call.method === "create" ? old.call.name : ""); alert.set(""); page.set("create");
}
export async function submit(method: "create" | "send") {
  if (sending()) return;
  const account = session(), link = relay, bot = selected(), pc = owner(method === "create" ? selectedHost() : bot?.hostId ?? "");
  if (!account || !link || !pc?.available || !connected() || (method === "send" && (!bot || !canUseBot(bot)))) { alert.set("归属电脑不可写"); return; }
  const edit = composer(), old = pending();
  const value = (method === "create" ? name() : edit?.text() ?? "").trim();
  const images = method === "send" ? edit?.images() ?? [] : [];
  if ((!value && !images.length) || (method === "send" && (!edit?.ready() || edit.importing()))) return;
  if (old && (old.hostId !== pc.hostId || old.call.method !== method ||
    (old.call.method === "send" ? !bot || !pendingSend(bot) : old.call.name !== value))) {
    alert.set("上次操作尚无回执，请先重试原操作"); return;
  }
  const c = account.credentials, s = scope(c.coordinatorUrl, c.accountId);
  const reply = method === "send" ? edit?.reply() : null;
  const call: Mutation = old?.call ?? (method === "create" ? { method, name: value } :
    {
      method,
      text: edit!.text(),
      botId: bot!.id,
      threadId: bot!.threadId,
      epoch: bot!.epoch,
      ...(images.length ? { images } : {}),
      ...(reply ? { replyTo: reply.messageId, replyText: reply.text, ...(reply.workId ? { workId: reply.workId } : {}) } : {}),
    });
  const item = old ?? { scope: s, hostId: pc.hostId, requestId: "peer:" + c.hostId + ":" + uid(), call };
  const requestId = item.requestId, token = viewToken;
  sending.set(true); alert.set("");
  try {
    await storePending(s, item);
    if (session() !== account) return;
    pending.set(item);
    const threadId = call.method === "send" ? call.threadId ?? bot!.threadId : "";
    const result = await link.request(pc.hostId, { kind: "command.fwd", requestId: uid(),
      ...(call.method === "create" ? { command: { type: "bot.create", requestId, name: call.name } as const } :
        { expectedEpoch: call.epoch, command: {
          requestId,
          botId: call.botId,
          threadId,
          text: call.text.trim(),
          ...(call.replyTo ? { replyTo: call.replyTo } : {}),
          ...(call.workId ? { workId: call.workId } : {}),
          ...(call.images?.length ? { type: "message.send-images" as const, images: call.images.map(({ name, data }) => ({ name, data })) } : { type: "message.send" as const }),
        } }) });
    if (session() !== account || result.kind !== "command.res") return;
    // Keep the original ledger key until both the receipt and its draft update are durable.
    if (call.method === "send" && edit) await edit.save(result.ok ? { text: "", images: [], reply: null } : pendingDraftContent(call)!);
    await storePending(s, null);
    if (session() !== account) return;
    if (result.ok && call.method === "send" && edit && composer()?.key === edit.key) {
      const current = composer()!;
      batch(() => { current.text.set(""); current.images.set([]); current.reply.set(null); });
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
  } catch (e) { if (session() === account) alert.set(pending() ? "尚无电脑回执，点重试确认" : reason(e)); }
  finally { sending.set(false); }
}

export async function replyAttention(attentionId: string, value: string, answers?: RemoteAnswers): Promise<boolean> {
  const account = session(), link = relay, bot = selected(), pc = owner(bot?.hostId ?? "");
  const trimmed = value.trim();
  if (!account || !link || !pc?.available || !connected() || !bot || !canUseBot(bot)) {
    alert.set("归属电脑不可写");
    return false;
  }
  if (!trimmed || replyingAttention()[attentionId]) return false;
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
