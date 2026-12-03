import { batch, computed, signal, openUrl } from "nsh";
import { dismissFeedback, notify } from "./feedback";
import { CHAT_RECENT_WINDOW, REMOTE_HISTORY_PAGE_SIZE, type AgentMessage, type ChatActivity, type Command, type Snapshot, type WorkPhase, type ModelResult, type RemoteAnswers, type ReadonlyDeep, type RemoteQuestion as ProtocolQuestion, type T3Project } from "../../../../packages/agent/src/protocol";
import { emptySnapshot } from "../../../../packages/agent/src/defaults";
import { errorMessage, guestViewerMayAnswer } from "../../../../packages/agent/src/wire-values";
import { sendCommand, startAgent, subscribeAgent, openArtifactFile, openMessageFile, forgetThreadCommands, requestId } from "../services/agent";
import { reconcileHistorySnapshot } from "./history";
import { clearPendingThreadSends, failPendingSend, failSendingOnDisconnect, reconcilePendingSends } from "./pending-sends";
import { clearThreadImages } from "./chat-images";
import { recordLocalAgentRefreshResult, syncLocalAgentsFromSnapshot } from "./local-agents";
export { viewFile, openMessageFile, readPeerPanel, readMessageHistory, readMessageImage, requestId, forgetCommand } from "../services/agent";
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

const snapshot = signal<SnapshotView>(emptySnapshot());
const connectionReady = signal(false);
const connectionMessage = signal("");
const snapshotReceived = signal(false);
const currentSessionSnapshot = signal(false);
// `ready` precedes the first snapshot when the sidecar reconnects.
export const hasCurrentSnapshot = () => connected() && currentSessionSnapshot();
export const runtime = (): SnapshotView => snapshot();
export function conversationActivity(threadId: string): ChatActivity | undefined {
  if (!connected()) return undefined;
  const { chatActivity, typing } = runtime();
  return chatActivity ? chatActivity[threadId] : typing[threadId] ? "processing" : undefined;
}
export const connected = () => connectionReady();
export const hydrated = () => snapshotReceived();
type RequestStatus =
  | { status: "pending" }
  | { status: "succeeded"; result?: ModelResult; projects?: T3Project[] }
  | { status: "failed"; message: string; code?: string };
const requests = signal<Record<string, RequestStatus>>({});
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
  forgetThreadCommands(threadId, ids);
  clearPendingThreadSends(threadId);
  clearThreadImages(threadId);
  if (replyTarget()?.threadId === threadId) replyTarget.set(null);
  dismissFeedback(`thread-error:${threadId}`);
}
let reconnectedOnNextSnapshot = false;
function receiveAgentEvent(event: AgentMessage) {
  if (event.type === "ack" && requestPending(event.requestId)) finishRequest(event.requestId, { status: "succeeded" });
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
  if (event.type === "error") notify("error", event.message, event.requestId);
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
      snapshot.set(next);
      reconcileHistorySnapshot(previous, next, false);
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
    snapshot.set(event.snapshot);
    syncLocalAgentsFromSnapshot(event.snapshot.localAgents);
    reconcileHistorySnapshot(previous, event.snapshot, reconnectedOnNextSnapshot);
    reconcilePendingSends(event.snapshot.messages);
    reconnectedOnNextSnapshot = false;
    snapshotReceived.set(true);
    currentSessionSnapshot.set(true);
  }
  if (event.type === "thread.delta") {
    const { threadId, typing, messages, error, threadHistory } = event;
    const current = snapshot();
    if (threadId.startsWith("peer/share%3A") && !current.bots.some(bot => bot.threadId === threadId)) return;
    if (error && error !== current.errors[threadId]) notify("error", error, `thread-error:${threadId}`);
    const chatActivity = { ...(current.chatActivity ?? Object.fromEntries(
      Object.keys(current.typing).filter(id => current.typing[id]).map(id => [id, "processing" as const]),
    )) };
    if (typing) chatActivity[threadId] = event.chatActivity ?? "processing";
    else delete chatActivity[threadId];
    const mergedMessages = messages.reduce((all, item) => replace(all, item), [...current.messages]);
    const others: Message[] = [];
    const threadMsgs: Message[] = [];
    for (const item of mergedMessages) {
      if (item.threadId === threadId) threadMsgs.push(item);
      else others.push(item);
    }
    const remote = current.bots.some(b => b.threadId === threadId && b.homeHostId && b.homeHostId !== current.localHost?.hostId);
    const window = remote ? REMOTE_HISTORY_PAGE_SIZE : CHAT_RECENT_WINDOW;
    const trimmedMessages = threadMsgs.length > window
      ? [...others, ...threadMsgs.slice(-window)]
      : mergedMessages;
    // Only the owner's reply time moves a Bot up. Replayed or older deltas never lower it.
    const repliedAt = event.lastReplyAt;
    const replied = repliedAt !== undefined && current.bots.some(b => b.threadId === threadId && (b.lastReplyAt ?? 0) < repliedAt);
    const nextSnapshot: SnapshotView = {
      ...current,
      ...(replied ? { bots: current.bots.map(b => b.threadId === threadId ? { ...b, lastReplyAt: repliedAt } : b) } : {}),
      messages: trimmedMessages,
      ...(event.attentions?.length
        ? { attentions: event.attentions.reduce((all, item) => replace(all, item), [...current.attentions]) }
        : {}),
      ...(event.attentionPlaceholders?.length
        ? { attentionPlaceholders: event.attentionPlaceholders.reduce((all, item) => replace(all, item), [...(current.attentionPlaceholders ?? [])]) }
        : {}),
      typing: { ...current.typing, [threadId]: typing },
      chatActivity,
      ...(threadHistory ? { threadHistory: { ...(current.threadHistory ?? {}), [threadId]: threadHistory } } : {}),
      errors: { ...current.errors, [threadId]: error ?? "" },
    };
    snapshot.set(nextSnapshot);
    reconcileHistorySnapshot(current, nextSnapshot, false);
    reconcilePendingSends(nextSnapshot.messages);
  }
  if (event.type === "work.updated") snapshot.set({ ...snapshot(), works: replace(snapshot().works, event.work) });
  if (event.type === "attention.opened") snapshot.set({ ...snapshot(), attentions: replace(snapshot().attentions, event.attention) });
  if (event.type === "attention.resolved") snapshot.set({ ...snapshot(), attentions: snapshot().attentions.map((a) => a.id === event.attentionId ? { ...a, state: "resolved" } : a) });
}
subscribeAgent(
  event => batch(() => receiveAgentEvent(event)),
  (ready, error) => {
    if (!ready && hydrated()) reconnectedOnNextSnapshot = true;
    if (!ready && connected()) snapshot.set({ ...snapshot(), typing: {}, chatActivity: {} });
    if (!ready) {
      currentSessionSnapshot.set(false);
      failSendingOnDisconnect();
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

export type MessageLinkAction = "open" | "reveal";

export function isMessageFileLink(url: string): boolean {
  return /^(?:\/(?!\/)|[a-z]:[/\\]|\\\\)/i.test(url);
}

export async function revealMessageFile(messageId: string, path: string) {
  try { await openMessageFile(messageId, path, "message.reveal-file"); }
  catch (error) { notify("error", `无法显示文件：${errorMessage(error)}`); }
}

export async function openExternal(url: string) {
  try { const result = await openUrl(url); if (!result.opened) notify("error", "没有可打开此链接的应用"); }
  catch (error) { notify("error", `无法打开链接：${errorMessage(error)}`); }
}
