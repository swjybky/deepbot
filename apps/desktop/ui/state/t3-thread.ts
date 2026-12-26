import { signal } from "nsh";
import { notify } from "./feedback";
import { openExternal, runtime, type Assignment, type Attention, type Work } from "./runtime";

let openDesktop: ((url: string) => Promise<boolean>) | undefined;
export function setT3DesktopOpener(opener: typeof openDesktop) { openDesktop = opener; }
type OpenAttempt = { state: "opening" } | { state: "failed"; browserUrl: string };
const attempts = signal(new Map<string, OpenAttempt>());
const openingWorks = signal(new Set<string>());

export const t3ThreadOpening = (id: string) => attempts().get(id)?.state === "opening";
export const workT3SessionOpening = (workId: string) => openingWorks().has(workId);
export function t3ThreadBrowserFallback(attention: Attention) {
  const attempt = attempts().get(attention.id);
  return attempt?.state === "failed" && attempt.browserUrl === t3ThreadTarget(attention).browserUrl
    ? attempt.browserUrl : undefined;
}

function recordAttempt(id: string, attempt?: OpenAttempt) {
  const openIds = new Set(runtime().attentions.filter(attention => attention.state === "open").map(attention => attention.id));
  const next = new Map([...attempts()].filter(([key]) => openIds.has(key)));
  if (attempt && openIds.has(id)) next.set(id, attempt);
  else next.delete(id);
  attempts.set(next);
}

function assignmentFor(attention: Attention) {
  return runtime().assignments.find(assignment => assignment.id === attention.assignmentId && assignment.workId === attention.workId);
}

export function workAssignment(work: Work): Assignment | undefined {
  if (!work.assignmentId) return undefined;
  return runtime().assignments.find(assignment => assignment.id === work.assignmentId && assignment.workId === work.id);
}

export function isT3Assignee(assignee: string | undefined): boolean {
  if (!assignee) return false;
  if (assignee === "t3code" || assignee.startsWith("t3-remote-")) return true;
  const connector = runtime().connectors.find(connector => connector.id === assignee);
  return !!(connector?.t3 || connector?.remoteT3);
}

export function isT3Request(attention: Attention) {
  if (attention.remoteRequest) {
    if (attention.remoteRequest.executor) return attention.remoteRequest.executor.kind === "t3";
    return true;
  }
  return isT3Assignee(assignmentFor(attention)?.assignee);
}

function webUrl(value: string | undefined): URL | undefined {
  try {
    const url = new URL(value ?? "");
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url;
  } catch { /* A legacy record may lack a usable web link. */ }
  return undefined;
}

function threadRoute(url: URL | undefined) {
  // T3 serves /<environment>/<thread> itself; hosted thread links add /threads.
  const path = /^\/(?:threads\/)?([^/]+)\/([^/]+)\/?$/.exec(url?.pathname ?? "");
  if (!path) return undefined;
  try {
    const environmentId = decodeURIComponent(path[1]!);
    const threadId = decodeURIComponent(path[2]!);
    if (![environmentId, threadId].some(id => id === "." || id === ".." || /[\x00-\x1f\x7f]/.test(id)))
      return { environmentId, threadId };
  } catch { /* Malformed percent encoding cannot be routed. */ }
  return undefined;
}

function resolveT3Target(assignment: Assignment | undefined, fallbackExternalUrl?: string) {
  const ref = assignment?.sessionRef;
  const original = webUrl(ref?.url);
  const browser = original ?? webUrl(fallbackExternalUrl);
  const route = threadRoute(original);
  const browserThreadId = (original ? route : threadRoute(browser))?.threadId;
  if (ref?.conversationId && browserThreadId && browserThreadId !== ref.conversationId)
    return { reason: "T3 Code 链接与原派工线程不一致" };
  const browserUrl = browser?.href;
  if (!assignment)
    return { browserUrl, reason: "尚未同步到原派工的 T3 Code 环境和线程" };
  if (!isT3Assignee(assignment.assignee))
    return { browserUrl, reason: "当前派工未使用 T3 Code 执行器" };
  if (!ref)
    return { browserUrl, reason: assignment.state === "pending" ? "派工仍在排队，尚未建立 T3 Code 会话" : "尚未同步到原派工的 T3 Code 环境和线程" };
  if (ref.assignee !== assignment.assignee || !route || ref.conversationId !== route.threadId)
    return { browserUrl, reason: "尚未同步到原派工的 T3 Code 环境和线程" };
  if (assignment.assignee !== "t3code" || !runtime().connectors.find(connector => connector.id === assignment.assignee)?.t3?.desktopLocal)
    return { browserUrl, reason: "无法确认本机 T3 Code 桌面版已连接原执行器" };
  // T3's desktop app accepts this route on startup and on second-instance.
  return { browserUrl, desktopUrl: `t3code://threads/${encodeURIComponent(route.environmentId)}/${encodeURIComponent(route.threadId)}` };
}

function t3ThreadTarget(attention: Attention) {
  return resolveT3Target(assignmentFor(attention), attention.externalUrl);
}

async function launchT3Desktop(desktopUrl: string): Promise<string | undefined> {
  try {
    if (await openDesktop?.(desktopUrl)) return undefined;
    return "无法打开 T3 Code 桌面版，请检查是否已安装并注册打开协议";
  } catch {
    return "调用 T3 Code 桌面版失败";
  }
}

export async function openT3Thread(attention: Attention): Promise<void> {
  if (attention.state !== "open" || t3ThreadOpening(attention.id)) return;
  const target = t3ThreadTarget(attention);
  let reason = target.reason;
  if (target.desktopUrl) {
    recordAttempt(attention.id, { state: "opening" });
    reason = await launchT3Desktop(target.desktopUrl);
    if (!reason) {
      recordAttempt(attention.id);
      return;
    }
  }
  recordAttempt(attention.id, target.browserUrl ? { state: "failed", browserUrl: target.browserUrl } : undefined);
  notify("error", `${reason}。${target.browserUrl ? "可点「在浏览器打开」查看原线程。" : "当前没有可用的线程网页链接。"}`);
}

export type T3WorkJumpTarget = {
  browserUrl: string;
  desktopUrl?: string;
};

/** Validates a T3 work's session link for direct conversation jump (supports both local desktop and remote browser links). */
export function resolveT3WorkJumpTarget(work: Work): T3WorkJumpTarget | undefined {
  const assignment = workAssignment(work);
  if (!assignment || !isT3Assignee(assignment.assignee)) return undefined;
  const ref = assignment.sessionRef;
  if (!ref || ref.assignee !== assignment.assignee) return undefined;
  const original = webUrl(ref.url);
  const route = threadRoute(original);
  if (!original || !route) return undefined;
  if (ref.conversationId && ref.conversationId !== route.threadId) return undefined;
  const isLocalDesktop = assignment.assignee === "t3code" &&
    Boolean(runtime().connectors.find(connector => connector.id === assignment.assignee)?.t3?.desktopLocal);
  return {
    browserUrl: original.href,
    ...(isLocalDesktop
      ? { desktopUrl: `t3code://threads/${encodeURIComponent(route.environmentId)}/${encodeURIComponent(route.threadId)}` }
      : {}),
  };
}

export async function openWorkT3Conversation(work: Work): Promise<void> {
  if (workT3SessionOpening(work.id)) return;
  const target = resolveT3WorkJumpTarget(work);
  if (!target) {
    notify("error", "当前事项尚未绑定可打开的 T3 Code 对话链接", `work-t3-jump:${work.id}`);
    return;
  }
  if (target.desktopUrl) {
    const next = new Set(openingWorks());
    next.add(work.id);
    openingWorks.set(next);
    let reason: string | undefined;
    try {
      reason = await launchT3Desktop(target.desktopUrl);
    } finally {
      const after = new Set(openingWorks());
      after.delete(work.id);
      openingWorks.set(after);
    }
    if (!reason) return;
  }
  await openExternal(target.browserUrl);
}

export async function openWorkT3Session(workId: string): Promise<void> {
  if (workT3SessionOpening(workId)) return;
  const work = runtime().works.find(item => item.id === workId);
  const target = resolveT3Target(work ? workAssignment(work) : undefined);
  let reason = target.reason;
  if (target.desktopUrl) {
    const next = new Set(openingWorks());
    next.add(workId);
    openingWorks.set(next);
    try {
      reason = await launchT3Desktop(target.desktopUrl);
    } finally {
      const after = new Set(openingWorks());
      after.delete(workId);
      openingWorks.set(after);
    }
    if (!reason) return;
  }
  notify("error", reason ?? "无法打开 T3 Code 桌面版", `work-t3-open:${workId}`);
}
