import { isArray, isRecord, number, string } from "../wire-values.ts";
import type { BridgeCallRecord, BridgeToolDefinition } from "./bridge-mcp.ts";

// AGY spills tool results at about 10 KB. Leave room for its outer envelope.
const INLINE_BYTES = 8 * 1024;
export const OUTPUT_READER = "read_tool_output";

function toolResult(text: string, isError: boolean) {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

function fits(text: string, isError = false) {
  // A code unit needs at least one serialized byte. Skip a copy of oversized results.
  return text.length <= INLINE_BYTES && Buffer.byteLength(JSON.stringify(toolResult(text, isError))) <= INLINE_BYTES;
}

function nextRead(callId: string, offset: number) {
  return { tool: OUTPUT_READER, arguments: { callId, offset } };
}

function splitsPair(text: string, index: number) {
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function pageText(callId: string, text: string, offset: number, isError: boolean) {
  let count = Math.min(INLINE_BYTES, text.length - offset);
  for (;;) {
    let end = offset + count;
    if (splitsPair(text, end)) end--;
    const next = end < text.length ? nextRead(callId, end) : null;
    const page = JSON.stringify({ text: text.slice(offset, end), next });
    if (fits(page, isError)) return page;
    count = Math.floor(count / 2);
  }
}

function snippet(text: string) {
  const limit = 160;
  if (text.length <= limit) return text;
  return text.slice(0, splitsPair(text, limit) ? limit - 1 : limit) + "…";
}

// Keep actionable identifiers/paths verbatim and mark this projection as partial.
// The reader returns the original JSON, including logs and evidence omitted here.
function lookupSummary(name: string, callId: string, text: string) {
  if (name !== "work_detail" && name !== "history_search") return;
  let data: unknown;
  try { data = JSON.parse(text); } catch { return; }
  if (!isRecord(data)) return;
  const summary: Record<string, unknown> = { truncated: true, next: nextRead(callId, 0) };
  function fill(row: Record<string, unknown>, source: unknown, keys: string[]) {
    if (!isRecord(source)) return;
    for (const key of keys) {
      const value = source[key];
      if (key === "criteria" && isArray(value)) row[key] = value.slice(0, 8).filter(string).map(snippet);
      else if (string(value) && ["title", "goal", "progress", "name", "text"].includes(key)) row[key] = snippet(value);
      else if (string(value) && value.length <= INLINE_BYTES) row[key] = value;
      else continue;
      if (!fits(JSON.stringify(summary))) delete row[key];
    }
  }
  function rows(key: string, source: unknown, keys: string[]) {
    if (!isArray(source)) return;
    const preview: Record<string, unknown>[] = [];
    summary[key] = preview;
    if (!fits(JSON.stringify(summary))) {
      delete summary[key];
      return;
    }
    for (const item of source.slice(0, 5)) {
      const row = {};
      preview.push(row);
      fill(row, item, keys);
      if (!Object.keys(row).length) preview.pop();
    }
  }
  if (name === "work_detail") {
    const work = {};
    summary.work = work;
    fill(work, data.work, ["id", "title", "state", "phase", "outcome", "assignmentId", "criteria", "goal", "progress"]);
    rows("artifacts", data.artifacts, ["path", "hash", "url", "id", "name", "text"]);
    rows("reports", isArray(data.reports) ? data.reports.slice(-3) : undefined, ["id", "kind", "text"]);
    rows("assignments", isArray(data.assignments) ? data.assignments.slice(-3) : undefined, ["id", "assignee", "state", "outcome"]);
  } else {
    rows("messages", data.messages, ["id", "text", "author", "createdAt", "workId"]);
    rows("works", data.works, ["id", "title", "state", "outcome", "folder"]);
  }
  return JSON.stringify(summary);
}

export function mcpToolResult(text: string, isError: boolean, front?: { name: string; callId: string }) {
  if (!front || fits(text, isError)) return toolResult(text, isError);
  const summary = isError ? undefined : lookupSummary(front.name, front.callId, text);
  return toolResult(summary ?? pageText(front.callId, text, 0, isError), isError);
}

export function outputReader(calls: readonly BridgeCallRecord[]): BridgeToolDefinition {
  return {
    name: OUTPUT_READER,
    description: "使用超长工具结果中的 next.arguments 分页读取本轮原文。每页的 text 是连续片段，next 为 null 表示读完。",
    inputSchema: {
      type: "object",
      properties: { callId: { type: "string" }, offset: { type: "integer", minimum: 0 } },
      required: ["callId", "offset"],
    },
    execute: async ({ callId, offset }) => {
      const call = calls.find(c => c.callId === callId && c.name !== OUTPUT_READER);
      if (!call) throw new Error("本轮没有这份工具结果，或其分页已过期");
      if (!number(offset) || !Number.isInteger(offset) || offset < 0 || offset >= call.outputText.length || splitsPair(call.outputText, offset)) {
        throw new Error("分页偏移无效，请使用 next 中的 offset");
      }
      return { text: pageText(call.callId, call.outputText, offset, false) };
    },
  };
}
