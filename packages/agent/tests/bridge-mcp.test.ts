import assert from "node:assert/strict";
import { test } from "node:test";
import { arr, bool, map, obj, opt, str, union } from "@earendil-works/pi-schema";
import { BridgeMcpServer, defineSharedTool } from "../src/runtime/bridge-mcp.ts";

type McpEndpoint = { url: string; headers: { name: string; value: string }[] };

async function postMcp(
  mcp: McpEndpoint,
  method: string,
  params: Record<string, unknown> = {},
) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const h of mcp.headers) headers[h.name] = h.value;
  const res = await fetch(mcp.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(res.status, 200);
  const payload = (await res.json()) as { result?: Record<string, unknown>; error?: { message: string } };
  assert.equal(payload.error, undefined, `unexpected JSON-RPC error: ${payload.error?.message}`);
  return payload.result ?? {};
}

test("BridgeMcpServer aligns advertised MCP schema with runtime validation for pass extra fields and optional nulls", async () => {
  const receivedArgs: Record<string, unknown>[] = [];
  const passTool = defineSharedTool({
    name: "pass",
    description: "结束本轮",
    parameters: obj({ quietRequest: opt(str()) }),
    execute: async (args) => {
      receivedArgs.push({ ...args });
      return {
        output: [{ type: "text", text: "结束本轮" }],
        details: { quietRequest: args.quietRequest?.trim() ?? "" },
        control: { terminate: true },
      };
    },
  });

  const server = new BridgeMcpServer();
  try {
    const session = await server.openSession({
      tools: () => [passTool.toBridge("conv-1", () => "task-1")],
    });

    const listed = await postMcp(session.mcpServer, "tools/list");
    const tools = listed.tools as { name: string; inputSchema: Record<string, unknown> }[];
    assert.equal(tools.length, 1);
    assert.equal(tools[0]?.inputSchema.additionalProperties, undefined);

    // Extra field not in schema (model relies on sanitized schema without additionalProperties: false)
    const extraRes = await postMcp(session.mcpServer, "tools/call", {
      name: "pass",
      arguments: { reason: "already replied" },
    });
    assert.notEqual(extraRes.isError, true, "pass with extra field should succeed under sanitized MCP schema");

    // Optional field explicitly passed as null
    const nullRes = await postMcp(session.mcpServer, "tools/call", {
      name: "pass",
      arguments: { quietRequest: null },
    });
    assert.notEqual(nullRes.isError, true, "pass with optional null should succeed");

    // Combined valid optional value + extra unknown field
    const combinedRes = await postMcp(session.mcpServer, "tools/call", {
      name: "pass",
      arguments: { quietRequest: "不用回复", extra: true },
    });
    assert.notEqual(combinedRes.isError, true);

    assert.deepEqual(receivedArgs, [{}, {}, { quietRequest: "不用回复" }]);

    // Wrong non-null type for optional string must still fail with field path
    const badTypeRes = await postMcp(session.mcpServer, "tools/call", {
      name: "pass",
      arguments: { quietRequest: 123 },
    });
    assert.equal(badTypeRes.isError, true);
    const badText = ((badTypeRes.content as { text: string }[] | undefined)?.[0]?.text) ?? "";
    assert.match(badText, /quietRequest/);
  } finally {
    await server.close();
  }
});

test("BridgeMcpServer strips nested extra fields, drops optional nulls, preserves map keys, and rejects required nulls", async () => {
  const captured: Record<string, unknown>[] = [];
  const complexTool = defineSharedTool({
    name: "dispatch_like",
    description: "测试嵌套对象与 map 参数",
    parameters: obj({
      text: str(),
      folder: opt(str()),
      modelSelection: opt(
        obj({
          instanceId: str(),
          model: str(),
          options: opt(arr(obj({ id: str(), value: union([str(), bool()]) }))),
        }),
      ),
      answers: opt(union([map(arr(str())), str()])),
    }),
    execute: async (args) => {
      captured.push(structuredClone(args) as Record<string, unknown>);
      return { output: [{ type: "text", text: "ok" }] };
    },
  });

  const server = new BridgeMcpServer();
  try {
    const session = await server.openSession({
      tools: () => [complexTool.toBridge("conv-2", () => "task-2")],
    });

    const okRes = await postMcp(session.mcpServer, "tools/call", {
      name: "dispatch_like",
      arguments: {
        text: "执行任务",
        folder: null,
        extraTop: "drop-me",
        modelSelection: {
          instanceId: "codex",
          model: "gpt-6",
          extraNested: 99,
          options: [{ id: "effort", value: "high", extraItem: true }],
        },
        answers: { q1: ["选项A"], q2: ["选项B"] },
      },
    });
    assert.notEqual(okRes.isError, true);
    assert.deepEqual(captured, [
      {
        text: "执行任务",
        modelSelection: {
          instanceId: "codex",
          model: "gpt-6",
          options: [{ id: "effort", value: "high" }],
        },
        answers: { q1: ["选项A"], q2: ["选项B"] },
      },
    ]);

    // Required string field given null must be rejected (never coerced into "null")
    const reqNullRes = await postMcp(session.mcpServer, "tools/call", {
      name: "dispatch_like",
      arguments: { text: null },
    });
    assert.equal(reqNullRes.isError, true, "required field with null must be rejected");
    const reqNullText = ((reqNullRes.content as { text: string }[] | undefined)?.[0]?.text) ?? "";
    assert.match(reqNullText, /text/);

    // Missing required field must be rejected
    const missingRes = await postMcp(session.mcpServer, "tools/call", {
      name: "dispatch_like",
      arguments: {},
    });
    assert.equal(missingRes.isError, true);
    const missingText = ((missingRes.content as { text: string }[] | undefined)?.[0]?.text) ?? "";
    assert.match(missingText, /text/);
  } finally {
    await server.close();
  }
});

function responseText(result: Record<string, unknown>) {
  return (result.content as { text: string }[])[0]!.text;
}

function assertInline(result: Record<string, unknown>, name: string) {
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8 * 1024, `${name} exceeded the MCP result budget`);
  const bytes = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
  assert.ok(bytes < 10_000, `${name} returned ${bytes} bytes, exceeding AGY's inline budget`);
}

function outputTool(name: string, text: string) {
  return { name, description: name, inputSchema: { type: "object" }, execute: async () => ({ text }) };
}

async function assertPagedText(mcp: McpEndpoint, page: {
  text?: string;
  next: { tool: string; arguments: { callId: string; offset: number } } | null;
}, original: string) {
  let full = page.text ?? "";
  assert.ok(page.next);
  while (page.next) {
    assert.equal(page.next.arguments.offset, full.length);
    const res = await postMcp(mcp, "tools/call", { name: page.next.tool, arguments: page.next.arguments });
    assertInline(res, page.next.tool);
    assert.notEqual(res.isError, true);
    page = JSON.parse(responseText(res));
    assert.ok(page.text && page.text.isWellFormed());
    full += page.text;
    assert.ok(full.length <= original.length);
  }
  assert.equal(full, original);
}

test("foreground MCP keeps work_detail evidence inline and reads its exact original output by page", async () => {
  const server = new BridgeMcpServer();
  try {
    const detail = {
      work: { id: "w-1", title: "核验", goal: "检查报告", criteria: ["核对文件 SHA-256"], state: "open" },
      assignments: [{ id: "a-1", assignee: "self", state: "ended", brief: { context: "背景" } }],
      executionLog: { items: [{ details: { text: '中🙂"\\\n'.repeat(2600) } }] },
      reports: [{ id: "r-1", kind: "ready", text: "报告已生成" }],
      artifacts: [{ name: "报告", path: "/workspace/报告.txt", hash: "abc123" }],
    };
    const original = JSON.stringify(detail);
    const options = { paginateOutput: true, tools: () => [outputTool("work_detail", original)] };
    const session = await server.openSession(options);
    const call = (name: string, args: Record<string, unknown>) =>
      postMcp(session.mcpServer, "tools/call", { name, arguments: args });
    const first = await call("work_detail", { workId: "w-1" });
    assertInline(first, "work_detail");
    const summary = JSON.parse(responseText(first));
    assert.equal(summary.truncated, true);
    assert.equal(summary.work.id, "w-1");
    assert.deepEqual(summary.work.criteria, detail.work.criteria);
    assert.equal(summary.artifacts[0].path, detail.artifacts[0]!.path);
    assert.equal(summary.artifacts[0].hash, detail.artifacts[0]!.hash);
    assert.equal(summary.reports[0].text, detail.reports[0]!.text);
    assert.deepEqual(summary.assignments[0], { id: "a-1", assignee: "self", state: "ended" });
    const listed = await postMcp(session.mcpServer, "tools/list");
    assert.ok((listed.tools as { name: string }[]).some(t => t.name === summary.next.tool));

    await assertPagedText(session.mcpServer, summary, original);
    assert.equal(session.peekCalls().filter(c => c.name === "work_detail").length, 1);
    const pageCall = session.peekCalls().find(c => c.name === summary.next.tool)!;
    const nested = await call(summary.next.tool, { callId: pageCall.callId, offset: 0 });
    assert.equal(nested.isError, true);

    const other = await server.openSession(options);
    const foreign = await postMcp(other.mcpServer, "tools/call", { name: summary.next.tool, arguments: summary.next.arguments });
    assert.equal(foreign.isError, true);
    for (const offset of [-1, 1.5, original.length + 1, original.indexOf("🙂") + 1]) {
      const invalid = await call(summary.next.tool, { ...summary.next.arguments, offset });
      assert.equal(invalid.isError, true, `invalid offset ${offset}`);
    }
    session.drainCalls();
    const expired = await call(summary.next.tool, summary.next.arguments);
    assert.equal(expired.isError, true);
  } finally {
    await server.close();
  }
});

test("foreground MCP returns compact history_search matches and leaves small and worker responses intact", async () => {
  const server = new BridgeMcpServer();
  try {
    const history = {
      messages: Array.from({ length: 30 }, (_, i) => ({
        id: `m-${i}`, author: "person", text: "标记" + '译🙂"\\'.repeat(110),
      })),
      works: Array.from({ length: 5 }, (_, i) => ({
        id: `w-${i + 2}`, title: "旧事项", folder: "/workspace/" + "目录".repeat(600),
        artifacts: [{ path: "/workspace/old.txt" }],
      })),
    };
    const original = JSON.stringify(history);
    const small = '{"work":{"id":"w-1","title":"原文🙂"}}';
    const options = { paginateOutput: true, tools: () => [outputTool("history_search", original), outputTool("work_detail", small)] };
    const front = await server.openSession(options);
    const args = { name: "history_search", arguments: { query: "标记" } };
    const res = await postMcp(front.mcpServer, "tools/call", args);
    assertInline(res, "history_search");
    const compact = JSON.parse(responseText(res));
    assert.equal(compact.messages[0].id, "m-0");
    assert.ok(compact.messages[0].text.startsWith("标记"));
    assert.equal(compact.works[0].id, "w-2");
    assert.equal(compact.next.arguments.offset, 0);

    const smallResult = await postMcp(front.mcpServer, "tools/call", { name: "work_detail", arguments: {} });
    assert.deepEqual(smallResult, { content: [{ type: "text", text: small }] });
    const worker = await server.openSession({ tools: options.tools });
    const workerResult = await postMcp(worker.mcpServer, "tools/call", args);
    assert.deepEqual(workerResult, { content: [{ type: "text", text: original }] });
    const workerTools = await postMcp(worker.mcpServer, "tools/list");
    assert.ok(!(workerTools.tools as { name: string }[]).some(t => t.name === compact.next.tool));
  } finally {
    await server.close();
  }
});

test("foreground MCP budgets escaped wire bytes for other tools and preserves long tool errors", async () => {
  const server = new BridgeMcpServer();
  try {
    // The raw UTF-8 fits. JSON escaping alone pushes the unpaged response past 10 KB.
    const text = '\u0001"🙂'.repeat(1000);
    assert.ok(Buffer.byteLength(text) < 8192);
    const read = outputTool("read_file", text);
    const failure = { ...read, name: "connector_call", execute: async () => { throw new Error(text); } };
    const session = await server.openSession({ paginateOutput: true, tools: () => [read, failure] });
    for (const tool of [read, failure]) {
      const result = await postMcp(session.mcpServer, "tools/call", { name: tool.name, arguments: {} });
      assert.equal(Boolean(result.isError), tool === failure);
      assertInline(result, tool.name);
      await assertPagedText(session.mcpServer, JSON.parse(responseText(result)), text);
    }
  } finally {
    await server.close();
  }
});
