import type { EntryRecord } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { isArray, shape, oneOf, string } from "../wire-values.ts";

export const ctx = BACKGROUND_CONTEXT;

const textBlock = shape({ type: oneOf("text"), text: string });

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return isArray(content) ? content.filter(textBlock).map(block => block.text).join("") : "";
}

/** Only an independent assistant answer is projected into a chat bubble. */
export function finalChatText(entry: EntryRecord | undefined): string | undefined {
  const message = entry?.model?.[0];
  if (entry?.kind !== "pi.assistant" || message?.role !== "assistant" ||
      message.content.some(part => part.type === "toolCall") ||
      message.stopReason === "error" || message.stopReason === "aborted") return undefined;
  const text = textOf(message.content);
  return text.trim() ? text : undefined;
}
