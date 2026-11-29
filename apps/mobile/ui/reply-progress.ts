import { CHAT_ACTIVITIES, CHAT_ACTIVITY_LABELS, CHAT_TOOL_STATES, CHAT_TOOL_STEP_LIMIT, type ChatActivity, type ChatToolStep } from "../../../packages/agent/src/protocol.ts";

/**
 * The owner's foreground run as the open chat shows it below the messages. `seq` is the owner ledger
 * position it was read at, so an older history page never replaces a newer push.
 */
export type ReplyProgress = { typing: boolean; activity?: ChatActivity; tools: ChatToolStep[]; earlier: number; seq: number };
export const idleProgress: ReplyProgress = { typing: false, tools: [], earlier: 0, seq: -1 };
export const toolStateLabels: Record<ChatToolStep["state"], string> = { running: "运行中", done: "完成", failed: "失败" };

type RunFields = { typing?: unknown; chatActivity?: unknown; chatTools?: unknown };

function activityOf(value: unknown): ChatActivity | undefined {
  return CHAT_ACTIVITIES.find(a => a === value);
}
function toolsOf(value: unknown): { tools: ChatToolStep[]; earlier: number } {
  if (!value || typeof value !== "object" || !Array.isArray((value as { steps?: unknown }).steps)) return { tools: [], earlier: 0 };
  const raw = (value as { steps: unknown[]; earlier?: unknown });
  const tools = raw.steps.flatMap(step => {
    const { name, state } = (step && typeof step === "object" ? step : {}) as { name?: unknown; state?: unknown };
    const known = CHAT_TOOL_STATES.find(s => s === state);
    return typeof name === "string" && name.trim() && known ? [{ name: name.trim().slice(0, 64), state: known }] : [];
  });
  const kept = tools.slice(-CHAT_TOOL_STEP_LIMIT);
  const earlier = (typeof raw.earlier === "number" && Number.isFinite(raw.earlier) ? Math.max(0, Math.trunc(raw.earlier)) : 0) + tools.length - kept.length;
  return { tools: kept, earlier };
}
function read(seq: number, fields: RunFields): ReplyProgress {
  const typing = fields.typing === true;
  const activity = typing ? activityOf(fields.chatActivity) : undefined;
  return { typing, ...(activity ? { activity } : {}), ...(typing ? toolsOf(fields.chatTools) : { tools: [], earlier: 0 }), seq };
}

/** A pushed `thread.delta` of the watched thread always carries the whole run state. */
export function applyDelta(previous: ReplyProgress, seq: number, delta: RunFields): ReplyProgress {
  return seq < previous.seq ? previous : read(seq, delta);
}

/**
 * The latest history page starts a new watch. Owners that publish reply progress put the run state in it;
 * with an older owner the chat stays idle until its next push, as before. A push the phone already
 * applied from after the page was read stays.
 */
export function applyHistory(previous: ReplyProgress, seq: number, page: RunFields): ReplyProgress {
  if (seq < previous.seq) return previous;
  return typeof page.typing === "boolean" ? read(seq, page) : { ...idleProgress, seq };
}

/** The same words the owner's desktop shows next to its waiting dots. */
export function progressLabel(progress: ReplyProgress): string {
  if (!progress.typing) return "";
  return CHAT_ACTIVITY_LABELS[progress.activity ?? "processing"];
}

/** Screen-reader summary for the reply animation when visible process text is omitted. */
export function progressAccessibilityLabel(progress: ReplyProgress): string {
  const base = progressLabel(progress);
  if (!base) return "";
  const running = [...progress.tools].reverse().find(step => step.state === "running");
  if (running) return `${base}，${running.name} ${toolStateLabels.running}`;
  const latest = progress.tools.at(-1);
  if (latest) return `${base}，${latest.name} ${toolStateLabels[latest.state]}`;
  return base;
}
