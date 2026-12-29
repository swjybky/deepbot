import type { Context } from "@earendil-works/chord/context";
import type { Cursor, EntryRecord, HookApi, RunSummary } from "@earendil-works/pi-durable";
import type { DeepBotApp } from "../runtime/app.ts";
import { isSilentControlTool } from "../runtime/chat-tools.ts";
import { finalChatText, textOf } from "../runtime/conversation-values.ts";
import { arrayOf, isRecord, shape, string } from "../wire-values.ts";
import { addMessage } from "../work/ledger.ts";
import { toolOutput } from "./tool-output.ts";

// A committed tool can either supply a user-facing result or confirm that it already delivered one.
export function receiptOutput(output: unknown, receipt: string | true) {
  return { ...toolOutput(output), details: { chatReceipt: receipt } };
}

const batchData = shape({ messageIds: arrayOf(string) }, { requestId: string });
const diagnostic = shape({ severity: string, message: string, code: string });
export const TURN_ACTIONS: Record<string, string> = {
  say: "发送聊天回复", react: "添加表情", ask: "发送提问", question_answer: "提交提问答复",
  herdr_permission_respond: "处理 Herdr 权限审批", t3_permission_respond: "处理 T3 Code 权限审批", opencode_permission_respond: "处理 OpenCode Dev 权限审批", route_propose: "提出派活规矩",
  memory_set: "保存记忆", memory_forget: "删除记忆", folder_remember: "关联文件夹", folder_forget: "解除文件夹关联",
  project_bot_md: "读写项目 BOT.md",
  routine_set: "保存例行", routine_delete: "请求删除例行", herdr_space_close: "请求关闭 Herdr 空间", work_start: "发起事项", work_send: "补充事项", work_reassign: "改派事项",
  work_cancel: "停止事项", work_review: "验收事项",
};
const readOnlyLookups = {
  routine_list: "查询例行", work_projects: "查询项目", work_detail: "查看事项",
  work_log: "读取事项日志", history_search: "检索历史", current_time: "查询时间",
  read_file: "读取文件", list_files: "列出文件", web_read: "读取网页", skill_read: "读取技能",
  connector_list: "列出连接器", read_tool_output: "读取工具结果",
};
export const TURN_LOOKUPS: Record<string, string> = {
  ...readOnlyLookups, codemode: "调用连接器", connector_call: "调用连接器",
};
const actions = TURN_ACTIONS;
const lookups = TURN_LOOKUPS;

// Also honor an unambiguous standalone instruction when an older model calls pass without arguments.
const explicitSilence = /(?:^|[，。！？,;；!\n]\s*)(?:请)?(?:这次|本次)?(?:请)?(?:(?:不用|无需|不必|不要|别)(?:再|另行|另外)?(?:回复我?|回我|发消息|通知我|告诉我)|静默(?:处理|执行)|silent|no reply needed)[。！.!\s]*$/i;

export function requestsSilence(text: string, quote: string) {
  if (explicitSilence.test(text)) return true;
  if (!quote || !text.includes(quote)) return false;
  // A quoted fragment such as “记住”, or “静默” inside “不要静默”, is not consent.
  const quiet = /(?:默默|静默|悄悄|(?:不用|无需|不必|不要|别)(?:再|另行|另外)?(?:回|发消息|通知|告诉我|出声)|silently|quietly|no reply|(?:do not|don't|don’t) (?:respond|reply|notify))/i;
  const forbidsQuiet = /(?:别|不要|不能|不许|禁止)(?:再)?(?:静默|默默|悄悄|不回)|(?:do not|don't|don’t) (?:stay|be) (?:silent|quiet)/i;
  const clauses = text.split(/[，。！？,;；!\n]/);
  return quote.split(/[，。！？,;；!\n]/).some(part => quiet.test(part) &&
    clauses.some(clause => clause.includes(part) && !forbidsQuiet.test(clause)));
}

export class TurnReceiptAccumulator {
  readonly summaries = new Set<string>();
  readonly errors = new Set<string>();
  private readonly errorsByTool = new Map<string, Set<string>>();
  delivered = false;
  explicitReply = false;
  lastLookup = "";
  quietRequest = "";

  reset(clearResults = true) {
    if (clearResults) {
      this.summaries.clear();
      this.errors.clear();
      this.errorsByTool.clear();
    }
    this.delivered = false;
    this.explicitReply = false;
    this.lastLookup = "";
    this.quietRequest = "";
  }

  private clearToolErrors(name: string) {
    const toolErrors = this.errorsByTool.get(name);
    if (!toolErrors) return;
    this.errorsByTool.delete(name);
    for (const message of toolErrors) {
      let stillReferenced = false;
      for (const other of this.errorsByTool.values()) {
        if (other.has(message)) {
          stillReferenced = true;
          break;
        }
      }
      if (!stillReferenced) this.errors.delete(message);
    }
  }

  recordToolResult(input: {
    name: string;
    isError: boolean;
    errorDetail?: string | undefined;
    receipt?: string | true | undefined;
    quietRequest?: string | undefined;
  }) {
    if (input.isError) {
      if (isSilentControlTool(input.name)) return;
      const detail = Object.hasOwn(actions, input.name) && input.errorDetail
        ? input.errorDetail.split("\n", 1)[0]?.trim().slice(0, 240)
        : undefined;
      const message = `${actions[input.name] ?? lookups[input.name] ?? "工具调用"}失败${detail ? `：${detail}` : "，未能确认结果。"}`;
      this.errors.add(message);
      let list = this.errorsByTool.get(input.name);
      if (!list) {
        list = new Set<string>();
        this.errorsByTool.set(input.name, list);
      }
      list.add(message);
    } else {
      // A same-turn retry that succeeds supersedes earlier failure receipts from the same tool.
      this.clearToolErrors(input.name);
      if (input.name === "pass") {
        if (input.quietRequest) this.quietRequest = input.quietRequest;
      } else if (input.receipt === true) {
        this.delivered = true;
        if (input.name === "say" || input.name === "react" || input.name === "ask") {
          this.explicitReply = true;
          this.summaries.clear();
          this.errors.clear();
          this.errorsByTool.clear();
        } else {
          // Delivery settles earlier lookups. An unrelated action may still need an error receipt.
          for (const name of this.errorsByTool.keys()) {
            if (Object.hasOwn(readOnlyLookups, name)) this.clearToolErrors(name);
          }
        }
      } else if (typeof input.receipt === "string") {
        if (!this.explicitReply) this.summaries.add(input.receipt);
      } else {
        this.lastLookup = lookups[input.name] ?? "本次操作";
      }
    }
  }

  needsFallback(): boolean {
    return !this.delivered || this.summaries.size > 0 || this.errors.size > 0;
  }

  fallbackText(): string {
    return [...this.summaries, ...this.errors].join("\n") ||
      (this.lastLookup ? `${this.lastLookup}没有生成可向你确认的结果。` : "这次请求没有生成可向你确认的结果。");
  }
}

function toolFailureDetail(entry: EntryRecord): string | undefined {
  const data = entry.data;
  const cause = isRecord(data) && Array.isArray(data.diagnostics)
    ? data.diagnostics.filter(diagnostic).find(d => d.severity === "error")
    : undefined;
  return cause?.code === "tool_error" ? cause.message : undefined;
}

// A run can resume after an upgrade with tool results committed by the previous sidecar.
async function previousReceipt(app: DeepBotApp, entry: EntryRecord, name: string): Promise<string | true | undefined> {
  const output = textOf(entry.model?.[0]?.content);
  switch (name) {
    case "memory_set": case "memory_forget": case "folder_remember": case "folder_forget":
      return output;
    case "routine_set":
      return "已保存例行。";
    case "react": case "ask": case "question_answer": case "route_propose": case "routine_delete": case "herdr_space_close": case "work_start":
      return true;
  }
  const ledger = await app.ledgerSnapshot();
  const taskId = entry.byTaskId;
  const thread = ledger.data.threads.find(t => t.conversationId === String(entry.conversationId));
  const ack = `${name.replace("_", "-")}-ack:${taskId}`;
  const ids = name === "say" ? [`say:${taskId}`] : name === "work_review"
    ? [`delivery:review:${taskId}`, `review-failed:review:${taskId}`] : [ack];
  const visible = ledger.data.messages.find(m => m.threadId === thread?.id && m.author.kind === "bot" && ids.includes(m.requestId));
  if (visible) return visible.text.trim() ? true : "发送聊天回复失败：回复内容为空";
  // say and an accepted review may have scrolled into the archive. Conditional work acknowledgments
  // have their own committed request key even when their bubble is no longer in the recent window.
  if (name === "say" || (name === "work_review" && output === "已验收并向用户交付，不要重复发送") ||
      ledger.requests[ack]) return true;
  return undefined;
}

export async function finishTurnReceipt(app: DeepBotApp, run: RunSummary, api: HookApi, context: Context) {
  // projectForeground publishes an independent final text. Text accompanying tool calls stays private.
  if (run.reason === "answer" && finalChatText(await api.entry(run.answer, context))) return;
  const acc = new TurnReceiptAccumulator();
  let userMessages: string[] | undefined;
  let cursor: Cursor | undefined;
  do {
    const page = await api.entries({ minEntryId: run.first, maxEntryId: run.last, order: "ascending" }, 32, cursor, context);
    for (const entry of page.items) {
      if (entry.kind === "im.batch") {
        const data = entry.data;
        // Pre-upgrade input entries already carry the message IDs for direct chat.
        userMessages = batchData(data) && (data.messageIds.length || data.requestId?.startsWith("attention:"))
          ? data.messageIds : undefined;
        acc.reset(!userMessages);
        continue;
      }
      if (entry.kind === "pi.assistant") acc.explicitReply = false;
      const result = entry.model?.[0];
      if (!userMessages || entry.kind !== "pi.tool-result" || result?.role !== "toolResult") continue;
      const name = result.toolName;
      const frontTool = app.front.tools?.some(tool => tool.name === name);
      const details = frontTool && isRecord(result.details) ? result.details : undefined;
      const rawReceipt = details?.chatReceipt ?? (!result.isError && frontTool && Object.hasOwn(actions, name)
        ? await previousReceipt(app, entry, name) : undefined);
      const receipt = rawReceipt === true || typeof rawReceipt === "string" ? rawReceipt : undefined;
      acc.recordToolResult({
        name,
        isError: Boolean(result.isError),
        errorDetail: result.isError ? toolFailureDetail(entry) : undefined,
        receipt,
        quietRequest: typeof details?.quietRequest === "string" ? details.quietRequest : undefined,
      });
    }
    cursor = page.next;
  } while (cursor);
  if (!userMessages || !acc.needsFallback()) return;
  const bot = await app.botForConversation(String(api.conversationId));
  const lastSource = userMessages.at(-1);
  if (lastSource) {
    const source = await app.findMessage(lastSource, bot.threadId);
    if (source?.author.kind === "person" && requestsSilence(source.text, acc.quietRequest)) return;
  }
  const text = acc.fallbackText();
  const requestId = `turn-receipt:${api.conversationId}:${run.answer}`;
  const hostedImages = await app.prepareOutboundHostedImages({
    botId: bot.id,
    text,
    userMessageIds: userMessages,
    conversationId: String(api.conversationId),
  });
  await app.mutateState(l => {
    if (l.requests[requestId]) return;
    addMessage(l, {
      threadId: bot.threadId,
      author: { kind: "bot", id: bot.id },
      kind: "text",
      text,
      requestId,
      ...(hostedImages ? { hostedImages } : {}),
    });
    l.requests[requestId] = "done";
  });
}
