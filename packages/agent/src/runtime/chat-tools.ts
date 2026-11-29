import type { Cursor, EntryId, EntryRecord, LiveState, Page } from "@earendil-works/pi-durable";
import { CHAT_TOOL_STEP_LIMIT, type ChatToolProgress, type ChatToolStep } from "../protocol.ts";

const NAME_LIMIT = 64;

/** Keeps a tool name printable and short; the name is the only part of a call that leaves the run. */
function displayName(name: unknown): string {
  const text = typeof name === "string" ? name.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
  return (text || "tool").slice(0, NAME_LIMIT);
}

/**
 * Tool calls of the current foreground run, in call order, from its entries since `run.first`.
 * A call with a result entry ended as that result says. A call of the current round without a result
 * still runs; any other call without a result was cut off and counts as failed.
 * Returns undefined while no run is active or the run has not called a tool.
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
        calls.set(part.id, { name: displayName(part.name), state: "running" });
      }
    } else if (entry.kind === "pi.tool-result" && message?.role === "toolResult") {
      if (unoffered.has(message.toolCallId)) continue;
      const step = calls.get(message.toolCallId) ?? { name: displayName(message.toolName), state: "running" as const };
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
