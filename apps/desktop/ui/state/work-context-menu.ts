import type { MenuItem } from "nsh/desktop";
import { notify } from "./feedback";
import { herdrWorkOpenState, isHerdrAssignee, openWorkHerdr } from "./herdr-work";
import { cancelWork, openExternal, runtime, type Work } from "./runtime";
import { isT3Assignee, openWorkT3Conversation, resolveT3WorkJumpTarget, workAssignment, workT3SessionOpening } from "./t3-thread";
import type { ChatMessage } from "./types";

let openOpenCodeExternal: ((url: string) => Promise<boolean>) | undefined;
export function setOpenCodeOpener(opener: typeof openOpenCodeExternal) {
  openOpenCodeExternal = opener;
}

export type WorkConversationTarget =
  | { kind: "none"; reason: string }
  | { kind: "herdr"; workId: string; terminal: string }
  | { kind: "t3"; workId: string; desktopUrl?: string; browserUrl: string }
  | { kind: "opencode"; workId: string; transport: "deepLink" | "web"; url: string };

export function isOpenCodeAssignee(assignee: string | undefined): boolean {
  if (!assignee) return false;
  if (assignee === "opencode") return true;
  const connector = runtime().connectors.find((item) => item.id === assignee);
  return connector?.opencode !== undefined;
}

function safeWebUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password) {
      return parsed.href;
    }
  } catch { /* Ignore invalid external links. */ }
  return undefined;
}

function validOpenCodeSessionId(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";
  if (!trimmed || trimmed === "." || trimmed === ".." || /[\s\x00-\x1f\x7f]/.test(trimmed)) return undefined;
  return trimmed;
}

function parseOpenCodeDeepLink(value: string | undefined): { url: string; sessionId: string } | undefined {
  const prefix = "opencode-rune://session?id=";
  if (!value?.startsWith(prefix)) return undefined;
  const rawId = value.slice(prefix.length);
  if (!rawId || rawId.includes("&") || rawId.includes("#")) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawId);
  } catch {
    return undefined;
  }
  const sessionId = validOpenCodeSessionId(decoded);
  if (!sessionId) return undefined;
  return {
    url: `opencode-rune://session?id=${encodeURIComponent(sessionId)}`,
    sessionId,
  };
}

export function resolveOpenCodeWorkJumpTarget(work: Work): { transport: "deepLink" | "web"; url: string } | undefined {
  const assignment = workAssignment(work);
  if (!assignment || !isOpenCodeAssignee(assignment.assignee)) return undefined;
  const ref = assignment.sessionRef;
  if (!ref || ref.assignee !== assignment.assignee) return undefined;

  if (ref.url) {
    const web = safeWebUrl(ref.url);
    if (web) return { transport: "web", url: web };
    const deep = parseOpenCodeDeepLink(ref.url);
    if (!deep) return undefined;
    if (ref.conversationId && ref.conversationId !== deep.sessionId) return undefined;
    return { transport: "deepLink", url: deep.url };
  }

  const sessionId = validOpenCodeSessionId(ref.conversationId);
  if (!sessionId) return undefined;
  return {
    transport: "deepLink",
    url: `opencode-rune://session?id=${encodeURIComponent(sessionId)}`,
  };
}

/** Resolves where "跳转" should navigate for a local work item, or why it cannot jump. */
export function resolveWorkConversationTarget(work: Work): WorkConversationTarget {
  const assignment = workAssignment(work);
  if (!assignment || assignment.assignee === "self") {
    return { kind: "none", reason: "当前事项无外部对话" };
  }

  if (isHerdrAssignee(assignment.assignee)) {
    const state = herdrWorkOpenState(work);
    if (state.kind === "ready" || state.kind === "failed") {
      return { kind: "herdr", workId: work.id, terminal: state.terminal };
    }
    return {
      kind: "none",
      reason: state.kind === "unbound" || state.kind === "unavailable"
        ? state.reason
        : state.kind === "opening"
          ? "正在打开 Herdr 会话"
          : "尚未绑定 Herdr 会话",
    };
  }

  if (isT3Assignee(assignment.assignee)) {
    if (workT3SessionOpening(work.id)) {
      return { kind: "none", reason: "正在打开 T3 Code 对话" };
    }
    const target = resolveT3WorkJumpTarget(work);
    if (!target) {
      return { kind: "none", reason: "尚未建立 T3 Code 外部对话" };
    }
    return {
      kind: "t3",
      workId: work.id,
      ...(target.desktopUrl ? { desktopUrl: target.desktopUrl } : {}),
      browserUrl: target.browserUrl,
    };
  }

  if (isOpenCodeAssignee(assignment.assignee)) {
    const target = resolveOpenCodeWorkJumpTarget(work);
    if (!target) {
      return { kind: "none", reason: "尚未建立 OpenCode 外部对话" };
    }
    return {
      kind: "opencode",
      workId: work.id,
      transport: target.transport,
      url: target.url,
    };
  }

  return { kind: "none", reason: "当前执行器暂不支持跳转对话" };
}

export function canStopWork(work: Work): boolean {
  return work.state !== "ended";
}

export async function jumpToWorkConversation(work: Work): Promise<void> {
  const target = resolveWorkConversationTarget(work);
  if (target.kind === "none") return;

  if (target.kind === "herdr") {
    await openWorkHerdr(work.id);
    return;
  }

  if (target.kind === "t3") {
    await openWorkT3Conversation(work);
    return;
  }

  if (target.transport === "web") {
    await openExternal(target.url);
    return;
  }

  try {
    if (openOpenCodeExternal) {
      const opened = await openOpenCodeExternal(target.url);
      if (!opened) notify("error", "无法打开 OpenCode 会话，请检查是否已安装 OpenCode Dev", `work-opencode-jump:${work.id}`);
      return;
    }
    await openExternal(target.url);
  } catch {
    notify("error", "打开 OpenCode 会话失败", `work-opencode-jump:${work.id}`);
  }
}

export function buildWorkContextMenuItems(
  work: Work,
  options?: { onBeforeJump?: () => void },
): MenuItem[] {
  const target = resolveWorkConversationTarget(work);
  const items: MenuItem[] = [];
  if (target.kind !== "none") {
    items.push({
      label: "跳转",
      disabled: false,
      onSelect: () => {
        options?.onBeforeJump?.();
        void jumpToWorkConversation(work);
      },
    });
  }
  items.push(
    canStopWork(work)
      ? {
          label: "停止",
          disabled: false,
          onSelect: () => {
            cancelWork(work.id);
          },
        }
      : { label: "停止", disabled: true },
  );
  return items;
}

/** Resolves the jumpable local work associated with a non-user chat message, if any. */
export function resolveMessageJumpWork(
  message: Pick<ChatMessage, "role" | "workId">,
  options?: { threadId?: string | undefined; isRemote?: boolean | undefined },
): Work | undefined {
  if (options?.isRemote || message.role === "user" || !message.workId) return undefined;
  const work = runtime().works.find(
    (item) => item.id === message.workId && (!options?.threadId || item.threadId === options.threadId),
  );
  if (!work) return undefined;
  return resolveWorkConversationTarget(work).kind === "none" ? undefined : work;
}

export function buildMessageMoreMenuItems(input: {
  canCopy: boolean;
  onCopy: () => void;
  work?: Work;
  onBeforeJump?: () => void;
}): MenuItem[] {
  const items: MenuItem[] = [];
  if (input.canCopy) {
    items.push({
      label: "复制",
      onSelect: input.onCopy,
    });
  }
  if (input.work && resolveWorkConversationTarget(input.work).kind !== "none") {
    const work = input.work;
    items.push({
      label: "跳转",
      onSelect: () => {
        input.onBeforeJump?.();
        void jumpToWorkConversation(work);
      },
    });
  }
  return items;
}
