import assert from "node:assert/strict";
import { test } from "node:test";
import { arr, bool, map, obj, opt, str, union } from "@earendil-works/pi-schema";
import { BridgeMcpServer, defineSharedTool } from "../src/runtime/bridge-mcp.ts";

async function postMcp(
  mcp: { url: string; headers: { name: string; value: string }[] },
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
