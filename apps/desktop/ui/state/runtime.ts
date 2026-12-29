import { batch, computed, signal, openUrl } from "nsh";
import { dismissFeedback, notify } from "./feedback";
import { CHAT_RECENT_WINDOW, REMOTE_HISTORY_PAGE_SIZE, linkPath, type AgentMessage, type ChatActivity, type Command, type Snapshot, type WorkPhase, type ModelResult, type RemoteAnswers, type ReadonlyDeep, type RemoteQuestion as ProtocolQuestion, type T3Project } from "../../../../packages/agent/src/protocol";
import { emptySnapshot } from "../../../../packages/agent/src/defaults";
import { errorMessage, guestViewerMayAnswer } from "../../../../packages/agent/src/wire-values";
import { sendCommand, startAgent, subscribeAgent, openArtifactFile, openMessageFile, forgetThreadCommands, requestId } from "../services/agent";
import { reconcileHistorySnapshot } from "./history";
import { clearPendingThreadSends, failPendingSend, failSendingOnDisconnect, reconcilePendingSends } from "./pending-sends";
import { clearThreadImages } from "./chat-images";
import { evictMarkdownImagesByScopePrefix } from "../components/markdown-image";
import { receiveAppUpdate } from "./app-update";
import { clearHerdrBridge, receiveHerdrBridge } from "./herdr";
import { recordLocalAgentRefreshResult, syncLocalAgentsFromSnapshot } from "./local-agents";
export { viewFile, inspectFile, downloadFile, openMessageFile, readPeerPanel, readMessageHistory, readMessageImage, requestId, forgetCommand, type DownloadedFile } from "../services/agent";
export { requestShare, ShareRequestError } from "../services/agent";
export type { RemoteAnswers, T3RuntimeMode } from "../../../../packages/agent/src/protocol";

type SnapshotView = ReadonlyDeep<Snapshot>;
export type RuntimeBot = SnapshotView["bots"][number];
export type ModelConfig = SnapshotView["modelConfigs"][number];
export type Message = SnapshotView["messages"][number];
export type Work = SnapshotView["works"][number];
export type Assignment = SnapshotView["assignments"][number];
export type Attention = SnapshotView["attentions"][number];
export type AttentionPlaceholder = NonNullable<SnapshotView["attentionPlaceholders"]>[number];
export type RouteRule = SnapshotView["rules"][number];
export type Routine = SnapshotView["routines"][number];
export type Memory = SnapshotView["memories"][number];
export type Artifact = SnapshotView["artifacts"][number];
export type ConnectorStatus = SnapshotView["connectors"][number];
export type LocalAgentStatus = NonNullable<SnapshotView["localAgents"]>[number];
export type SkillEntry = NonNullable<SnapshotView["skills"]>[number];
export type BotTeam = NonNullable<SnapshotView["teams"]>[number];
export type RemoteQuestion = ReadonlyDeep<ProtocolQuestion>;

export type RuntimeTransition =
  | { kind: "snapshot"; previous: SnapshotView; next: SnapshotView; isInitial: boolean; isReconnect: boolean }
  | { kind: "thread.delta"; previous: SnapshotView; next: SnapshotView; messages: readonly Message[]; attentions?: readonly Attention[] }
  | { kind: "work.updated"; previous: SnapshotView; next: SnapshotView; work: Work }
  | { kind: "attention.opened"; previous: SnapshotView; next: SnapshotView; attention: Attention };

type RuntimeTransitionListener = (transition: RuntimeTransition) => void;
const transitionListeners = new Set<RuntimeTransitionListener>();

export function subscribeRuntimeTransitions(listener: RuntimeTransitionListener): () => void {
  transitionListeners.add(listener);
  return () => transitionListeners.delete(listener);
}

function emitRuntimeTransition(transition: RuntimeTransition) {
  for (const listener of transitionListeners) listener(transition);
}

const initial = emptySnapshot();
const snapshot = signal<SnapshotView>(initial);
export const rtBots = signal<SnapshotView["bots"]>(initial.bots);
export const rtMessages = signal<SnapshotView["messages"]>(initial.messages);
export const rtMessagesByThread = signal<ReadonlyMap<string, readonly Message[]>>(new Map());
export const rtWorks = signal<SnapshotView["works"]>(initial.works);
export const rtRoutines = signal<SnapshotView["routines"]>(initial.routines);
export const rtAttentions = signal<SnapshotView["attentions"]>(initial.attentions);
export const rtAttentionPlaceholders = signal<SnapshotView["attentionPlaceholders"]>(initial.attentionPlaceholders);
export const rtHosts = signal<SnapshotView["hosts"]>(initial.hosts);
export const rtAccount = signal<SnapshotView["account"]>(initial.account);
export const rtLocalHost = signal<SnapshotView["localHost"]>(initial.localHost);
export const rtTyping = signal<SnapshotView["typing"]>(initial.typing);
export const rtChatActivity = signal<SnapshotView["chatActivity"]>(initial.chatActivity);
export const rtErrors = signal<SnapshotView["errors"]>(initial.errors);
export const rtThreadHistory = signal<SnapshotView["threadHistory"]>(initial.threadHistory);

function indexMessagesByThread(messages: readonly Message[]): Map<string, Message[]> {
  const map = new Map<string, Message[]>();
  for (const m of messages) {
    let list = map.get(m.threadId);
    if (!list) {
      list = [];
      map.set(m.threadId, list);
    }
    list.push(m);
  }
  return map;
}

function setSnapshot(next: SnapshotView, nextMessagesByThread?: ReadonlyMap<string, readonly Message[]>) {
  const prev = snapshot();
  snapshot.set(next);
  if (next.bots !== prev.bots) rtBots.set(next.bots);
  if (next.messages !== prev.messages) {
    rtMessages.set(next.messages);
    rtMessagesByThread.set(nextMessagesByThread ?? indexMessagesByThread(next.messages));
  }
  if (next.works !== prev.works) rtWorks.set(next.works);
  if (next.routines !== prev.routines) rtRoutines.set(next.routines);
  if (next.attentions !== prev.attentions) rtAttentions.set(next.attentions);
  if (next.attentionPlaceholders !== prev.attentionPlaceholders) rtAttentionPlaceholders.set(next.attentionPlaceholders);
  if (next.hosts !== prev.hosts) rtHosts.set(next.hosts);
  if (next.account !== prev.account) rtAccount.set(next.account);
  if (next.localHost !== prev.localHost) rtLocalHost.set(next.localHost);
  if (next.typing !== prev.typing) rtTyping.set(next.typing);
  if (next.chatActivity !== prev.chatActivity) rtChatActivity.set(next.chatActivity);
  if (next.errors !== prev.errors) rtErrors.set(next.errors);
  if (next.threadHistory !== prev.threadHistory) rtThreadHistory.set(next.threadHistory);
}

const connectionReady = signal(false);
const connectionMessage = signal("");
const snapshotReceived = signal(false);
const currentSessionSnapshot = signal(false);
// `ready` precedes the first snapshot when the sidecar reconnects.
export const hasCurrentSnapshot = () => connected() && currentSessionSnapshot();
export const runtime = (): SnapshotView => snapshot();
export function conversationActivity(threadId: string): ChatActivity | undefined {
  if (!connected()) return undefined;
  const activity = rtChatActivity();
  return activity ? activity[threadId] : rtTyping()[threadId] ? "processing" : undefined;
}
export const connected = () => connectionReady();
export const hydrated = () => snapshotReceived();
type RequestStatus =
  | { status: "pending" }
  | { status: "succeeded"; result?: ModelResult; projects?: T3Project[] }
  | { status: "failed"; message: string; code?: string };
const requests = signal<Record<string, RequestStatus>>({});
const silentRequests = new Set<string>();
export const requestStatus = (id: string): ReadonlyDeep<RequestStatus> | undefined => requests()[id];
export const requestPending = (id: string) => requestStatus(id)?.status === "pending";
export function modelRequestResult(id: string): ReadonlyDeep<ModelResult> | undefined {
  const request = requestStatus(id);
  if (request?.status === "failed") return { ok: false, message: request.message };
  return request?.status === "succeeded" ? request.result : undefined;
}
function finishRequest(id: string, value: RequestStatus) {
  const current = requests();
  if (!Object.hasOwn(current, id)) return;
  const completed = Object.entries(current).filter(([key, request]) => key !== id && request.status !== "pending");
  const next = { ...current, [id]: value };
  for (const [key] of completed.slice(0, Math.max(0, completed.length - 255))) delete next[key];
  requests.set(next);
}
export const replyTarget = signal<{ messageId?: string; workId?: string; text: string; threadId: string } | null>(null);
export const phaseLabels: Record<WorkPhase, string> = { queued: "排队", running: "执行中", waiting: "等你", review: "验收中", done: "已交付", failed: "失败", cancelled: "已取消" };
function replace<T extends { id: string }>(items: readonly T[], item: T): T[] { return items.some((v) => v.id === item.id) ? items.map((v) => v.id === item.id ? item : v) : [...items, item]; }
function withoutThread<T>(entries: Readonly<Record<string, T>>, threadId: string) {
  const next = { ...entries };
  delete next[threadId];
  return next;
}
function clearGuestThread(previous: SnapshotView, threadId: string) {
  const ids = new Set(previous.attentions.filter(a => a.threadId === threadId).map(a => a.id));
  const forgotten = forgetThreadCommands(threadId, ids);
  if (forgotten.length) {
    // No replay or acknowledgment is expected after a grant is revoked.
    const remaining = { ...requests() };
    for (const id of forgotten) {
      silentRequests.delete(id);
      delete remaining[id];
    }
    requests.set(remaining);
  }
  clearPendingThreadSends(threadId);
  clearThreadImages(threadId);
  for (const bot of previous.bots) {
    if (bot.threadId !== threadId) continue;
    const hostId = bot.homeHostId || previous.localHost?.hostId || "";
    evictMarkdownImagesByScopePrefix(`${hostId}:${bot.id}:`);
  }
  if (replyTarget()?.threadId === threadId) replyTarget.set(null);
  dismissFeedback(`thread-error:${threadId}`);
}
let reconnectedOnNextSnapshot = false;
function receiveAgentEvent(event: AgentMessage) {
  if (event.type === "ack") {
    silentRequests.delete(event.requestId);
    if (requestPending(event.requestId)) finishRequest(event.requestId, { status: "succeeded" });
  }
  if (event.type === "update.state") receiveAppUpdate(event.update);
  if (event.type === "herdr.bridge") receiveHerdrBridge(event.bridge);
  if (event.type === "connector.t3.project-list")
    finishRequest(event.requestId, { status: "succeeded", projects: event.projects });
  if (event.type === "model.result") {
    notify(event.ok ? "success" : "error", event.message, event.requestId);
    finishRequest(event.requestId, event.ok
      ? { status: "succeeded", result: { ok: event.ok, message: event.message, ...(event.models ? { models: event.models } : {}) } }
      : { status: "failed", message: event.message });
  }
  if (event.type === "local-agent.result") {
    recordLocalAgentRefreshResult(event.agentId, event.ok);
    notify(event.ok ? "success" : "error", event.message, event.requestId);
    finishRequest(event.requestId, event.ok
      ? { status: "succeeded", result: { ok: event.ok, message: event.message, ...(event.models ? { models: event.models } : {}) } }
      : { status: "failed", message: event.message });
  }
  if (event.type === "error") {
    const silent = event.requestId ? silentRequests.delete(event.requestId) : false;
    if (!silent) notify("error", event.message, event.requestId);
  }
  if (event.type === "error" && event.requestId) {
    finishRequest(event.requestId, {
      status: "failed",
      message: event.message,
      ...(event.code ? { code: event.code } : {}),
    });
    failPendingSend(event.requestId, event.message);
  }
  if (event.type === "share.revoked") {
    const previous = snapshot();
    const bot = previous.bots.find(b => b.id === event.botId && b.share?.role === "guest" && b.share.grantId === event.grant.grantId);
    if (bot) {
      const threadId = bot.threadId;
      const cardPrefix = `peer/${encodeURIComponent(bot.homeHostId ?? "")}/`;
      const next = {
        ...previous,
        bots: previous.bots.filter(b => b.id !== bot.id),
        threads: previous.threads.filter(t => t.id !== threadId),
        messages: previous.messages.filter(m => m.threadId !== threadId),
        attentions: previous.attentions.filter(a => a.threadId !== threadId),
        attentionPlaceholders: previous.attentionPlaceholders?.filter(a => !a.id.startsWith(cardPrefix)) ?? [],
        typing: withoutThread(previous.typing, threadId),
        chatActivity: withoutThread(previous.chatActivity ?? {}, threadId),
        chatTools: withoutThread(previous.chatTools ?? {}, threadId),
        errors: withoutThread(previous.errors, threadId),
        threadHistory: withoutThread(previous.threadHistory ?? {}, threadId),
      };
      clearGuestThread(previous, threadId);
      setSnapshot(next);
      reconcileHistorySnapshot(previous, next, false, threadId);
    }
    if ((bot || event.message) && event.grant.revokedBy !== "guest") {
      notify("info", `${event.grant.ownerName}已停止分享「${event.grant.botName}」`, `share-revoked:${event.grant.grantId}`);
    }
  }
  if (event.type === "snapshot") {
    const previous = snapshot();
    const next = event.snapshot;
    for (const bot of previous.bots) {
      if (bot.share?.role === "guest" && !next.bots.some(b => b.id === bot.id)) clearGuestThread(previous, bot.threadId);
    }
    for (const [threadId, error] of Object.entries(event.snapshot.errors)) {
      if (error && error !== previous.errors[threadId]) notify("error", error, `thread-error:${threadId}`);
    }
    const isInitial = !snapshotReceived();
    const isReconnect = reconnectedOnNextSnapshot;
    setSnapshot(event.snapshot);
    syncLocalAgentsFromSnapshot(event.snapshot.localAgents);
    reconcileHistorySnapshot(previous, event.snapshot, isReconnect);
    reconcilePendingSends(event.snapshot.messages);
    reconnectedOnNextSnapshot = false;
    snapshotReceived.set(true);
    currentSessionSnapshot.set(true);
    emitRuntimeTransition({ kind: "snapshot", previous, next: event.snapshot, isInitial, isReconnect });
  }
  if (event.type === "thread.delta") {
    const { threadId, typing, messages, error, threadHistory } = event;
    const current = snapshot();
    if (threadId.startsWith("peer/share%3A") && !current.bots.some(bot => bot.threadId === threadId)) return;
    if (error && error !== current.errors[threadId]) notify("error", error, `thread-error:${threadId}`);
    const nextActivityValue = typing ? (event.chatActivity ?? "processing") : undefined;
    const prevActivityMap = current.chatActivity;
    const activityChanged = prevActivityMap
      ? prevActivityMap[threadId] !== nextActivityValue
      : true;
    const chatActivity = activityChanged
      ? (() => {
          const map = { ...(prevActivityMap ?? Object.fromEntries(
            Object.keys(current.typing).filter(id => current.typing[id]).map(id => [id, "processing" as const]),
          )) };
          if (nextActivityValue) map[threadId] = nextActivityValue;
          else delete map[threadId];
          return map;
        })()
      : prevActivityMap;
    const typingChanged = Boolean(current.typing[threadId]) !== typing;
    const nextTyping = typingChanged ? { ...current.typing, [threadId]: typing } : current.typing;
    const nextError = error ?? "";
    const errorChanged = (current.errors[threadId] ?? "") !== nextError;
    const nextErrors = errorChanged ? { ...current.errors, [threadId]: nextError } : current.errors;

    let nextMessages = current.messages;
    let nextByThread: Map<string, readonly Message[]> | undefined;
    if (messages.length > 0) {
      const prevMap = rtMessagesByThread();
      const prevThreadMsgs = prevMap.get(threadId) ?? [];
      const mergedThread = [...prevThreadMsgs];
      const idxById = new Map<string, number>();
      for (let i = 0; i < mergedThread.length; i++) idxById.set(mergedThread[i]!.id, i);
      for (const item of messages) {
        const idx = idxById.get(item.id);
        if (idx !== undefined) mergedThread[idx] = item;
        else {
          idxById.set(item.id, mergedThread.length);
          mergedThread.push(item);
        }
      }
      const remote = current.bots.some(b => b.threadId === threadId && b.homeHostId && b.homeHostId !== current.localHost?.hostId);
      const window = remote ? REMOTE_HISTORY_PAGE_SIZE : CHAT_RECENT_WINDOW;
      const finalThread = mergedThread.length > window ? mergedThread.slice(-window) : mergedThread;
      nextByThread = new Map(prevMap);
      nextByThread.set(threadId, finalThread);
      const flat: Message[] = [];
      for (const item of current.messages) {
        if (item.threadId !== threadId) flat.push(item);
      }
      for (const item of finalThread) flat.push(item);
      nextMessages = flat;
    }
    // Only the owner's reply time moves a Bot up. Replayed or older deltas never lower it.
    const repliedAt = event.lastReplyAt;
    const nextUnread = event.unreadCount;
    const botChanged = current.bots.some((b) => {
      if (b.threadId !== threadId) return false;
      const raisedReply = repliedAt !== undefined && (b.lastReplyAt ?? 0) < repliedAt;
      const normalizedUnread = nextUnread !== undefined && nextUnread > 0 ? nextUnread : undefined;
      const changedUnread = nextUnread !== undefined && b.unreadCount !== normalizedUnread && (raisedReply || repliedAt === undefined || repliedAt >= (b.lastReplyAt ?? 0));
      return raisedReply || changedUnread;
    });
    const nextSnapshot: SnapshotView = {
      ...current,
      ...(botChanged
        ? {
            bots: current.bots.map((b) => {
              if (b.threadId !== threadId) return b;
              const raisedReply = repliedAt !== undefined && (b.lastReplyAt ?? 0) < repliedAt;
              const normalizedUnread = nextUnread !== undefined && nextUnread > 0 ? nextUnread : undefined;
              const changedUnread = nextUnread !== undefined && b.unreadCount !== normalizedUnread && (raisedReply || repliedAt === undefined || repliedAt >= (b.lastReplyAt ?? 0));
              if (!raisedReply && !changedUnread) return b;
              const next = { ...b, ...(raisedReply ? { lastReplyAt: repliedAt } : {}) };
              if (changedUnread) {
                if (normalizedUnread !== undefined) next.unreadCount = normalizedUnread;
                else delete next.unreadCount;
              }
              return next;
            }),
          }
        : {}),
      messages: nextMessages,
      ...(event.attentions?.length
        ? { attentions: event.attentions.reduce((all, item) => replace(all, item), [...current.attentions]) }
        : {}),
      ...(event.attentionPlaceholders?.length
        ? { attentionPlaceholders: event.attentionPlaceholders.reduce((all, item) => replace(all, item), [...(current.attentionPlaceholders ?? [])]) }
        : {}),
      typing: nextTyping,
      ...(chatActivity ? { chatActivity } : {}),
      ...(threadHistory ? { threadHistory: { ...(current.threadHistory ?? {}), [threadId]: threadHistory } } : {}),
      errors: nextErrors,
    };
    setSnapshot(nextSnapshot, nextByThread);
    if (messages.length > 0 || threadHistory) {
      reconcileHistorySnapshot(current, nextSnapshot, false, threadId);
    }
    if (messages.length > 0) {
      reconcilePendingSends(nextSnapshot.messages);
    }
    if (messages.length > 0 || (event.attentions?.length ?? 0) > 0) {
      emitRuntimeTransition({
        kind: "thread.delta",
        previous: current,
        next: nextSnapshot,
        messages,
        ...(event.attentions?.length ? { attentions: event.attentions } : {}),
      });
    }
  }
  if (event.type === "work.updated") {
    const previous = snapshot();
    const current = previous.works.find(w => w.id === event.work.id);
    if (current && (event.work.revision < current.revision ||
        (event.work.revision === current.revision && event.work.updatedAt < current.updatedAt))) return;
    const next = { ...previous, works: replace(previous.works, event.work) };
    setSnapshot(next);
    emitRuntimeTransition({ kind: "work.updated", previous, next, work: event.work });
  }
  if (event.type === "attention.opened") {
    const previous = snapshot();
    const next = { ...previous, attentions: replace(previous.attentions, event.attention) };
    setSnapshot(next);
    emitRuntimeTransition({ kind: "attention.opened", previous, next, attention: event.attention });
  }
  if (event.type === "attention.resolved") setSnapshot({ ...snapshot(), attentions: snapshot().attentions.map((a) => a.id === event.attentionId ? { ...a, state: "resolved" } : a) });
}
subscribeAgent(
  event => batch(() => receiveAgentEvent(event)),
  (ready, error) => {
    if (!ready && hydrated()) reconnectedOnNextSnapshot = true;
    if (!ready && connected()) setSnapshot({ ...snapshot(), typing: {}, chatActivity: {} });
    if (!ready) {
      currentSessionSnapshot.set(false);
      failSendingOnDisconnect();
      clearHerdrBridge();
    }
    connectionReady.set(ready);
    if (ready) dismissFeedback("connection-error");
    else if (error && error !== "正在连接" && error !== connectionMessage()) notify("error", error, "connection-error");
    connectionMessage.set(error);
  },
  events => batch(() => {
    for (const event of events) receiveAgentEvent(event);
  }),
);
export function command(value: ReadonlyDeep<Command>, id = requestId()) {
  requests.set({ ...requests(), [id]: { status: "pending" } });
  return sendCommand(value, id);
}
export function silentCommand(value: ReadonlyDeep<Command>, id = requestId()) {
  silentRequests.add(id);
  return sendCommand(value, id);
}
export function connectAgent() { void startAgent(); }
export const canSend = computed(() => connected() && hydrated());
export function respond(attentionId: string, value: string, answers?: RemoteAnswers) {
  const text = value.trim();
  if (!text) return undefined;
  const state = runtime();
  const attention = state.attentions.find(card => card.id === attentionId);
  if (!attention) return undefined;
  const bot = state.bots.find(b => b.id === attention.botId && b.threadId === attention.threadId);
  if (bot?.share?.role === "guest" && (!canSend() || bot.ownershipStatus !== "remote_online" ||
    !guestViewerMayAnswer(state.account?.accountId, attention))) return undefined;
  return command({ type: "attention.reply", attentionId, value: text, ...(answers ? { answers } : {}) });
}
export function cancelWork(workId: string) { command({ type: "work.cancel", workId }); }
export function reassignWork(workId: string, assignee: string, t3ProjectId?: string) {
  return command({ type: "work.reassign", workId, assignee, ...(t3ProjectId ? { t3ProjectId } : {}) });
}
export function queryT3Projects(connectorId: string) { return command({ type: "connector.t3.projects", connectorId }); }
/** Who can take work: the Bot's own background worker, then every connector that takes dispatched work. */
export const assigneeOptions = computed(() => [{ value: "self", title: "Bot 自己", disabled: false }, ...runtime().connectors.filter((c) => c.dispatch).map((c) => ({ value: c.id, title: c.name, disabled: !c.available }))]);

export async function openArtifact(artifactId: string) {
  try { await openArtifactFile(artifactId); }
  catch (error) { notify("error", `无法打开文件：${errorMessage(error)}`); }
}

export type MessageLinkAction = "open" | "open-default" | "reveal" | "download";

export function isMessageFileLink(url: string): boolean {
  return linkPath(url).length > 0;
}

export async function revealMessageFile(messageId: string, path: string) {
  try { await openMessageFile(messageId, path, "message.reveal-file"); }
  catch (error) { notify("error", `无法显示文件：${errorMessage(error)}`); }
}

export async function openExternal(url: string) {
  try { const result = await openUrl(url); if (!result.opened) notify("error", "没有可打开此链接的应用"); }
  catch (error) { notify("error", `无法打开链接：${errorMessage(error)}`); }
}
