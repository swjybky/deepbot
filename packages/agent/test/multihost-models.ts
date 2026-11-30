import { randomUUID } from "node:crypto";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AssistantMessage, Message as ModelMessage, Model, Api, TranscriptContext, StreamOptions, ToolCall } from "@earendil-works/pi-ai";

function textContent(m: ModelMessage | undefined): string {
  if (!m) return "";
  const body =
    typeof m.content === "string"
      ? m.content
      : m.content
          .filter((x) => x.type === "text")
          .map((x) => x.text)
          .join("");
  if ("sections" in m && m.sections && typeof m.sections === "object") {
    const extra = Object.values(m.sections as Record<string, unknown>).filter(
      (v): v is string => typeof v === "string",
    );
    return [body, ...extra].filter(Boolean).join("\n");
  }
  return body;
}

function makeToolCall(name: string, args: ToolCall["arguments"]): AssistantMessage["content"] {
  return [{ type: "toolCall", id: `tc-${randomUUID().slice(0, 8)}`, name, arguments: args }];
}

export function createDeterministicTestModels(
  hostTag: string,
  options?: {
    hangForeground?: boolean;
    replyDelayMs?: number;
    /**
     * Scripts a chat turn: called with the latest user prompt and how many tool results followed it.
     * Returning content answers with it; returning undefined keeps the default replies.
     */
    script?: (turn: { prompt: string; toolResults: number; signal?: AbortSignal }) =>
      AssistantMessage["content"] | undefined | Promise<AssistantMessage["content"] | undefined>;
  },
) {
  const requests: ModelMessage[][] = [];
  const model: Model<Api> = {
    id: "test-model",
    name: "Deterministic Test Model",
    api: "test",
    provider: "test",
    baseUrl: "http://test.invalid",
    reasoning: false,
    input: ["text", "image"],
    contextWindow: 128000,
    maxTokens: 1000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const stream = (_model: Model<Api>, context: TranscriptContext, opts?: StreamOptions) => {
    const events = new AssistantMessageEventStream();
    const msgs = structuredClone(context.messages);
    requests.push(msgs);
    const result: AssistantMessage = {
      role: "assistant",
      content: [],
      api: "test",
      provider: "test",
      model: "test-model",
      stopReason: "stop",
      timestamp: Date.now(),
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const last = msgs.filter((m) => m.role !== "system").at(-1);
    const sys = msgs.filter((m) => m.role === "system").map(textContent).join("\n");
    const userPrompt = textContent(msgs.filter((m) => m.role === "user").at(-1));
    const isWorker = sys.includes("你是 DeepBot 的后台分身 self");

    const finish = (content: AssistantMessage["content"]) => {
      result.content = content;
      const reason = content.some((c) => c.type === "toolCall") ? "toolUse" : "stop";
      result.stopReason = reason;
      events.push({ type: "start", partial: result });
      events.push({ type: "done", reason, message: result });
    };

    if (options?.hangForeground && !isWorker && !userPrompt.includes("汇报")) {
      const timer = setInterval(() => {
        if (opts?.signal?.aborted) {
          clearInterval(timer);
          result.stopReason = "aborted";
          events.push({ type: "error", reason: "aborted", error: result });
        }
      }, 20);
      return events;
    }

    const schedule = (fn: () => void) => {
      if ((options?.replyDelayMs ?? 0) > 0) setTimeout(fn, options!.replyDelayMs);
      else queueMicrotask(fn);
    };

    const reply = () => {
      if (last?.role === "toolResult") {
        finish([{ type: "text", text: `[${hostTag}] 完成工具步骤 (${userPrompt.slice(0, 40)})` }]);
        return;
      }
      if (isWorker) {
        finish([{ type: "text", text: `[${hostTag}] worker-finished:secret-check` }]);
        return;
      }
      if (userPrompt.includes("请派工写报告") && sys.includes("work_start")) {
        finish(
          makeToolCall("work_start", {
            title: "远端派工验证",
            goal: "验证任务仅在权威宿主运行",
            criteria: ["返回执行宿主标签"],
            assignee: "self",
          }),
        );
        return;
      }
      const memMatch = sys.includes("Bun运行") ? "|MEM_HIT" : "";
      finish([{ type: "text", text: `[${hostTag}${memMatch}] echo: ${userPrompt.split("\n\n当前事项看板")[0]}` }]);
    };
    if (options?.script) {
      const after = msgs.slice(msgs.findLastIndex((m) => m.role === "user") + 1);
      const scripted = options.script({ prompt: userPrompt, toolResults: after.filter((m) => m.role === "toolResult").length, ...(opts?.signal ? { signal: opts.signal } : {}) });
      void Promise.resolve(scripted).then((content) => {
        if (opts?.signal?.aborted) {
          result.stopReason = "aborted";
          events.push({ type: "error", reason: "aborted", error: result });
        } else if (content) finish(content);
        else schedule(reply);
      }, (error: unknown) => {
        result.stopReason = "error";
        result.errorMessage = String(error);
        events.push({ type: "error", reason: "error", error: result });
      });
    } else schedule(reply);
    return events;
  };
  const models = createModels();
  models.setProvider(
    createProvider({
      id: "test",
      models: [model],
      api: { stream, streamSimple: stream },
      auth: {
        apiKey: {
          name: "test",
          login: async () => ({ type: "api_key", key: "SECRET-MODEL-KEY-DO-NOT-LEAK" }),
          resolve: async () => ({ auth: { apiKey: "SECRET-MODEL-KEY-DO-NOT-LEAK" } }),
        },
      },
    }),
  );
  return { models, requests };
}
