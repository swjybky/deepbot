import type { Cursor, EntryId, EntryRecord, LiveState, Page } from "@earendil-works/pi-durable";
import { CHAT_TOOL_STEP_LIMIT, type ChatActivity, type ChatToolProgress, type ChatToolStep } from "../protocol.ts";
import { isRecord } from "../wire-values.ts";

const NAME_LIMIT = 64;

/** Internal turn-closing control tool; never surfaced as user-visible tool activity. */
export function isSilentControlTool(name: string): boolean {
  return name === "pass";
}

export function isDispatchTool(name: string): boolean {
  return name === "work_start" || name === "work_reassign" || name === "work_send";
}

/** Keeps a tool name printable and short; the name is the only part of a call that leaves the run. */
function displayName(name: unknown): string {
  const text = typeof name === "string" ? name.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
  return (text || "tool").slice(0, NAME_LIMIT);
}

/**
 * Tool calls of the current foreground run, in call order, from its entries since `run.first`.
 * A call with a result entry ended as that result says. A call of the current round without a result
 * still runs; any other call without a result was cut off and counts as failed.
 * Silent control calls (`pass`) are excluded.
 * Returns undefined while no run is active or the run has not called a visible tool.
 */
export function foregroundTools(live: LiveState | undefined, entries: readonly EntryRecord[]): ChatToolProgress | undefined {
  const run = live?.run;
  if (!run || run.afterRun || run.first === undefined) return undefined;
  const round = new Map((live.tools ?? []).map(slot => [slot.callId, slot]));
  const unoffered = new Set((live.tools ?? []).filter(slot => slot.unoffered).map(slot => slot.callId));
  const calls = new Map<string, ChatToolStep & { result?: boolean }>();
  for (const entry of entries) {
    if (Number(entry.id) < Number(run.first)) continue;
    const message = entry.model?.[0];
    if (entry.kind === "pi.assistant" && message?.role === "assistant") {
      for (const part of message.content) {
        if (part.type !== "toolCall" || unoffered.has(part.id) || calls.has(part.id)) continue;
        const name = displayName(part.name);
        if (isSilentControlTool(name)) continue;
        calls.set(part.id, { name, state: "running" });
      }
    } else if (entry.kind === "pi.tool-result" && message?.role === "toolResult") {
      if (unoffered.has(message.toolCallId)) continue;
      const name = displayName(message.toolName);
      if (isSilentControlTool(name)) continue;
      const step = calls.get(message.toolCallId) ?? { name, state: "running" as const };
      calls.set(message.toolCallId, { name: step.name, state: message.isError ? "failed" : "done", result: true });
    }
  }
  if (!calls.size) return undefined;
  const steps: ChatToolStep[] = [...calls].map(([id, step]) => {
    if (step.result) return { name: step.name, state: step.state };
    const slot = round.get(id);
    return { name: step.name, state: slot && slot.status !== "done" ? "running" : "failed" };
  });
  const earlier = Math.max(0, steps.length - CHAT_TOOL_STEP_LIMIT);
  return { steps: steps.slice(earlier), ...(earlier ? { earlier } : {}) };
}

/**
 * Whether the latest non-control tool result in the current run already delivered a user-facing
 * chat receipt (`details.chatReceipt === true`), with no subsequent steered batch or non-receipt work.
 */
export function hasSettledReceipt(entries: readonly EntryRecord[], first: EntryId | undefined): boolean {
  if (first === undefined) return false;
  let settled = false;
  for (const entry of entries) {
    if (Number(entry.id) < Number(first)) continue;
    if (entry.kind === "im.batch") {
      settled = false;
      continue;
    }
    const result = entry.model?.[0];
    if (entry.kind !== "pi.tool-result" || result?.role !== "toolResult") continue;
    if (isSilentControlTool(result.toolName)) continue;
    if (!result.isError && isRecord(result.details) && result.details.chatReceipt === true) {
      settled = true;
    } else {
      settled = false;
    }
  }
  return settled;
}

export type ForegroundProgress = {
  typing: boolean;
  activity?: ChatActivity;
  tools?: ChatToolProgress;
};

/**
 * User-visible foreground progress for a `pi-durable` thread.
 * Once a tool in the run delivers a user-visible receipt, post-receipt wind-down (deciding or calling `pass`)
 * stays idle instead of flashing "正在思考" / "正在使用工具"; genuine follow-up tools or new reply text resume progress.
 */
export function foregroundRunProgress(
  live: LiveState | undefined,
  entries: readonly EntryRecord[],
  pending: boolean,
  now: number,
): ForegroundProgress {
  const run = live?.run;
  if (!run || run.afterRun) {
    return pending ? { typing: true, activity: "processing" } : { typing: false };
  }

  const offered = (live.tools ?? []).filter(slot => !slot.unoffered);
  const visibleSlots = offered.filter(slot => !isSilentControlTool(slot.name));
  const runningVisible = visibleSlots.filter(slot => slot.status === "running");
  const tools = foregroundTools(live, entries);

  if (runningVisible.length > 0) {
    const activity: ChatActivity = runningVisible.every(slot => isDispatchTool(slot.name)) ? "dispatch" : "tool";
    return { typing: true, activity, ...(tools ? { tools } : {}) };
  }

  const content = live.generation?.message?.content;
  if (
    content?.some(block => block.type === "text" && block.text.trim()) &&
    !content.some(block => block.type === "toolCall")
  ) {
    return { typing: true, activity: "reply", ...(tools ? { tools } : {}) };
  }

  const passOnlyRound = offered.length > 0 && visibleSlots.length === 0;
  const latest = entries.at(-1);
  const latestResult = latest?.kind === "pi.tool-result" && latest.model?.[0]?.role === "toolResult"
    ? latest.model[0]
    : undefined;
  const latestIsPass = Boolean(
    run.first !== undefined &&
    latest &&
    Number(latest.id) >= Number(run.first) &&
    latestResult &&
    isSilentControlTool(latestResult.toolName),
  );

  if (passOnlyRound || latestIsPass || hasSettledReceipt(entries, run.first)) {
    return pending ? { typing: true, activity: "processing" } : { typing: false };
  }

  if (live.generation?.retry || live.generation?.deferred || live.compactions?.some(item => item.blocking)) {
    return { typing: true, activity: "processing", ...(tools ? { tools } : {}) };
  }

  // Hold short gaps between consecutive non-receipt tools so multi-step lookups don't flash "thinking".
  if (
    run.first !== undefined &&
    latest &&
    Number(latest.id) >= Number(run.first) &&
    latestResult &&
    !latestResult.isError &&
    !isSilentControlTool(latestResult.toolName) &&
    !(isRecord(latestResult.details) && latestResult.details.chatReceipt === true) &&
    now - latestResult.timestamp < 900
  ) {
    const dispatch = visibleSlots.length
      ? visibleSlots.every(slot => isDispatchTool(slot.name))
      : isDispatchTool(latestResult.toolName);
    return { typing: true, activity: dispatch ? "dispatch" : "tool", ...(tools ? { tools } : {}) };
  }

  return { typing: true, activity: "thinking", ...(tools ? { tools } : {}) };
}

export function sameTools(a: ChatToolProgress | undefined, b: ChatToolProgress | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

const RUN_ENTRY_PAGES = 8;

/** Entries of the current foreground run, ascending from `run.first`; none while no run is active. */
export async function runEntries(live: LiveState | undefined, read: (first: EntryId, cursor: Cursor | undefined) => Promise<Page<EntryRecord, Cursor>>): Promise<EntryRecord[]> {
  const run = live?.run;
  if (!run || run.afterRun || run.first === undefined) return [];
  const items: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  for (let page = 0; page < RUN_ENTRY_PAGES; page++) {
    const next = await read(run.first, cursor);
    items.push(...next.items);
    if (!next.next) break;
    cursor = next.next;
  }
  return items;
}
