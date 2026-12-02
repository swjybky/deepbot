import { createHash } from "node:crypto";
import type { Attention, Message, ShareAttentionPlaceholder } from "../protocol.ts";

type Window = {
  hostId: string; botId: string; threadId: string; ownerEpoch: number;
  messages: readonly Message[]; attentions?: readonly Attention[]; hasMore: boolean; nextCursor?: string;
  viewer?: string; attentionPlaceholders?: readonly ShareAttentionPlaceholder[];
};

/** Version 1: JSON wire values, recursively sorted object keys and unchanged array order. */
export function canonicalHistoryWindow(input: Window): string {
  const { hostId, botId, threadId, ownerEpoch, messages, attentions = [], hasMore, nextCursor = null, viewer, attentionPlaceholders } = input;
  return JSON.stringify({ hostId, botId, threadId, ownerEpoch, messages, attentions, hasMore, nextCursor, viewer, attentionPlaceholders }, (_key, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : value);
}

export function historyWindowDigest(input: Window): string {
  return createHash("sha256").update(canonicalHistoryWindow(input)).digest("hex");
}
