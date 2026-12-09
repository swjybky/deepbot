import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { defineTool } from "@earendil-works/pi-durable";
import { compile, type Schema, type Static } from "@earendil-works/pi-schema";
import { textOf } from "./conversation-values.ts";
import { mcpToolResult, OUTPUT_READER, outputReader } from "./bridge-output.ts";
import { errorMessage, isArray, isRecord, number, string } from "../wire-values.ts";

export type BridgeToolExecutionResult = {
  text: string;
  isError?: boolean;
  receipt?: string | true;
  quietRequest?: string;
  terminate?: boolean;
};

export type BridgeToolFactory = (
  conversationId: string,
  getTaskId: () => string,
  abortSignal?: AbortSignal,
) => BridgeToolDefinition;

export function defineSharedTool<S extends Schema & object>(spec: {
  name: string;
  description: string;
  parameters: S;
  replay?: "safe";
  executionMode?: "sequential" | "parallel";
  execute: (
    args: Static<S>,
    api: { conversationId: string | number; taskId: string | number },
    context: { abortSignal?: AbortSignal | undefined },
  ) => Promise<{
    output: { type: "text"; text: string }[];
    details?: { chatReceipt?: string | true; quietRequest?: string };
    control?: { terminate?: boolean };
  }>;
}) {
  const validator = compile(spec.parameters);
  const piTool = defineTool({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    ...(spec.replay ? { replay: spec.replay } : {}),
    ...(spec.executionMode ? { executionMode: spec.executionMode } : {}),
    execute: async (args, api, context) => {
      if (!validator.check(args)) {
        throw new Error("工具参数校验未通过");
      }
      const res = await spec.execute(args, api, context);
      return {
        output: res.output,
        ...(res.details ? { details: res.details } : {}),
        ...(res.control?.terminate ? { control: { terminate: true as const } } : {}),
      };
    },
  });
  const bridgeSchema = sanitizeMcpSchema(spec.parameters);
  const toBridge: BridgeToolFactory = (conversationId, getTaskId, abortSignal) => ({
    name: spec.name,
    description: spec.description,
    inputSchema: isRecord(bridgeSchema) ? bridgeSchema : { type: "object" },
    execute: async (rawArgs, callId) => {
      const normalized = normalizeBridgeArgs(rawArgs, spec.parameters);
      if (!validator.check(normalized)) {
        const detail = formatValidationError(validator.errors(normalized)[0]);
        throw new Error(`参数无效${detail ? `：${detail}` : ""}`);
      }
      const res = await spec.execute(
        normalized,
        { conversationId, taskId: `${getTaskId()}:${callId}` },
        abortSignal ? { abortSignal } : {},
      );
      return {
        text: textOf(res.output),
        ...(res.details?.chatReceipt !== undefined ? { receipt: res.details.chatReceipt } : {}),
        ...(res.details?.quietRequest !== undefined ? { quietRequest: res.details.quietRequest } : {}),
        ...(res.control?.terminate ? { terminate: true } : {}),
      };
    },
  });
  return { piTool, toBridge };
}

export type BridgeToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (args: Record<string, unknown>, callId: string) => Promise<BridgeToolExecutionResult>;
};

export type BridgeCallRecord = {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  outputText: string;
  isError: boolean;
  errorDetail?: string;
  receipt?: string | true;
  quietRequest?: string;
  terminate?: boolean;
  timestamp: number;
};

export type BridgeStepEvent = {
  callId: string;
  name: string;
  state: "running" | "done" | "failed";
  receipt?: string | true;
  terminate?: boolean;
};

type BridgeSession = {
  token: string;
  paginateOutput: boolean;
  tools: () => Promise<BridgeToolDefinition[]> | BridgeToolDefinition[];
  onStep?: (event: BridgeStepEvent) => void;
  onTerminate?: () => void;
  calls: BridgeCallRecord[];
};

function sanitizeMcpSchema(schema: unknown): unknown {
  if (isArray(schema)) return schema.map(sanitizeMcpSchema);
  if (!isRecord(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties" && value === false) continue;
    out[key] = sanitizeMcpSchema(value);
  }
  return out;
}

function allowsNull(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  if (schema.type === "null") return true;
  if (isArray(schema.type) && schema.type.includes("null")) return true;
  const branches = isArray(schema.anyOf) ? schema.anyOf : isArray(schema.oneOf) ? schema.oneOf : undefined;
  return Boolean(branches?.some(allowsNull));
}

function formatValidationError(error: { path?: string; message?: string } | undefined): string {
  if (!error?.message) return "";
  const fieldPath = error.path
    ? error.path
        .slice(1)
        .split("/")
        .map(segment => segment.replace(/~1/g, "/").replace(/~0/g, "~"))
        .join(".")
    : "";
  return fieldPath ? `${fieldPath}: ${error.message}` : error.message;
}

/**
 * Aligns incoming MCP arguments with the sanitized schema advertised to AGY:
 * - Strips undeclared keys on closed object schemas (`additionalProperties: false`) so extra model fields never fail validation or leak into tool handlers.
 * - Drops `null` / `undefined` on optional non-nullable properties while keeping required `null` values intact so validation still rejects them.
 */
function normalizeBridgeArgs(value: unknown, schema: unknown): unknown {
  if (!isRecord(schema)) return value;
  if (isArray(value)) {
    return isRecord(schema.items) ? value.map(item => normalizeBridgeArgs(item, schema.items)) : value;
  }
  if (!isRecord(value)) return value;

  const branches = isArray(schema.anyOf) ? schema.anyOf : isArray(schema.oneOf) ? schema.oneOf : undefined;
  if (branches) {
    const objectBranches = branches.filter(
      branch =>
        isRecord(branch) &&
        (branch.type === "object" || isRecord(branch.properties) || branch.additionalProperties !== undefined),
    );
    return objectBranches.length === 1 ? normalizeBridgeArgs(value, objectBranches[0]) : value;
  }

  const props = isRecord(schema.properties) ? schema.properties : undefined;
  if (!props && schema.additionalProperties === undefined) return value;

  const required = new Set(isArray(schema.required) ? schema.required.filter(string) : []);
  const stripUnknown = schema.additionalProperties === false && props !== undefined;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (stripUnknown && !Object.hasOwn(props, key)) continue;
    if (props && Object.hasOwn(props, key)) {
      const propSchema = props[key];
      if ((val === undefined || (val === null && !allowsNull(propSchema))) && !required.has(key)) {
        continue;
      }
      out[key] = normalizeBridgeArgs(val, propSchema);
    } else {
      out[key] = isRecord(schema.additionalProperties)
        ? normalizeBridgeArgs(val, schema.additionalProperties)
        : val;
    }
  }
  return out;
}

/**
 * In-process Streamable HTTP MCP endpoint bound exclusively to `127.0.0.1:0`.
 * Each CLI session receives an isolated Bearer token scoped to its exact Bot/assignment role.
 */
export class BridgeMcpServer {
  private server: Server | undefined;
  private originPromise: Promise<string> | undefined;
  private readonly sessions = new Map<string, BridgeSession>();
  private closed = false;

  async ensureStarted(): Promise<string> {
    if (this.closed) throw new Error("Bridge MCP 服务已关闭");
    if (this.originPromise) return this.originPromise;
    this.originPromise = new Promise<string>((resolve, reject) => {
      const srv = createServer((req, res) => {
        void this.handleHttp(req, res);
      });
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Bridge MCP 未能绑定本机回环端口"));
          return;
        }
        this.server = srv;
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });
    return this.originPromise;
  }

  async openSession(options: {
    tools: () => Promise<BridgeToolDefinition[]> | BridgeToolDefinition[];
    paginateOutput?: boolean;
    onStep?: (event: BridgeStepEvent) => void;
    onTerminate?: () => void;
  }) {
    const origin = await this.ensureStarted();
    const token = randomBytes(24).toString("hex");
    const calls: BridgeCallRecord[] = [];
    const reader = options.paginateOutput ? outputReader(calls) : undefined;
    const session: BridgeSession = {
      token,
      paginateOutput: Boolean(reader),
      tools: reader ? async () => [...await options.tools(), reader] : options.tools,
      ...(options.onStep ? { onStep: options.onStep } : {}),
      ...(options.onTerminate ? { onTerminate: options.onTerminate } : {}),
      calls,
    };
    this.sessions.set(token, session);
    return {
      mcpServer: {
        type: "http" as const,
        name: "deepbot",
        url: `${origin}/mcp`,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }],
      },
      peekCalls: (): readonly BridgeCallRecord[] => [...session.calls],
      drainCalls: (): BridgeCallRecord[] => {
        const snapshot = [...session.calls];
        session.calls.length = 0;
        return snapshot;
      },
      setHooks: (hooks: { onStep?: (event: BridgeStepEvent) => void; onTerminate?: () => void }) => {
        if (hooks.onStep) session.onStep = hooks.onStep;
        else delete session.onStep;
        if (hooks.onTerminate) session.onTerminate = hooks.onTerminate;
        else delete session.onTerminate;
      },
      revoke: () => {
        this.sessions.delete(token);
      },
    };
  }

  private async handleHttp(
    req: import("node:http").IncomingMessage,
    res: import("node:http").ServerResponse,
  ): Promise<void> {
    if ((req.url ?? "") !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : "";
    const session = token ? this.sessions.get(token) : undefined;
    if (!session) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let raw = "";
    try {
      for await (const chunk of req) {
        raw += String(chunk);
        if (raw.length > 4 * 1024 * 1024) {
          res.writeHead(413).end();
          return;
        }
      }
    } catch {
      res.writeHead(400).end();
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (!isRecord(parsed) || !string(parsed.method)) {
      res.writeHead(400).end();
      return;
    }
    const rpcId = string(parsed.id) || number(parsed.id) ? parsed.id : undefined;
    if (rpcId === undefined) {
      res.writeHead(202).end();
      return;
    }
    try {
      const result = await this.dispatchRpc(session, parsed.method, isRecord(parsed.params) ? parsed.params : {});
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: rpcId, result }),
      );
    } catch (error) {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -32603, message: errorMessage(error) },
        }),
      );
    }
  }

  private async dispatchRpc(
    session: BridgeSession,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (method === "initialize") {
      return {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "deepbot", version: "1.0.0" },
      };
    }
    if (method === "server/discover" || method === "ping") {
      return {};
    }
    if (method === "tools/list") {
      const tools = await session.tools();
      return {
        tools: tools.map(tool => {
          const sanitized = sanitizeMcpSchema(tool.inputSchema);
          return {
            name: tool.name,
            description: tool.description,
            inputSchema: isRecord(sanitized) ? sanitized : { type: "object" },
          };
        }),
      };
    }
    if (method === "tools/call") {
      const toolName = string(params.name) ? params.name : "";
      const rawArgs = isRecord(params.arguments) ? params.arguments : {};
      const tools = await session.tools();
      const target = tools.find(tool => tool.name === toolName);
      if (!target) {
        throw new Error(`DeepBot MCP 未提供工具：${toolName}`);
      }
      const callId = `mcp-${randomUUID()}`;
      const frontOutput = session.paginateOutput ? { name: target.name, callId } : undefined;
      session.onStep?.({ callId, name: target.name, state: "running" });
      try {
        const outcome = await target.execute(rawArgs, callId);
        const isErr = Boolean(outcome.isError);
        session.calls.push({
          callId,
          name: target.name,
          args: rawArgs,
          // A page's original is already retained on its source call until drainCalls().
          outputText: frontOutput && target.name === OUTPUT_READER && !isErr ? "" : outcome.text,
          isError: isErr,
          ...(isErr ? { errorDetail: outcome.text } : {}),
          ...(outcome.receipt !== undefined ? { receipt: outcome.receipt } : {}),
          ...(outcome.quietRequest !== undefined ? { quietRequest: outcome.quietRequest } : {}),
          ...(outcome.terminate ? { terminate: true } : {}),
          timestamp: Date.now(),
        });
        session.onStep?.({
          callId,
          name: target.name,
          state: isErr ? "failed" : "done",
          ...(outcome.receipt !== undefined ? { receipt: outcome.receipt } : {}),
          ...(outcome.terminate ? { terminate: true } : {}),
        });
        if (outcome.terminate) session.onTerminate?.();
        return mcpToolResult(outcome.text, isErr, frontOutput);
      } catch (error) {
        const msg = errorMessage(error);
        session.calls.push({
          callId,
          name: target.name,
          args: rawArgs,
          outputText: msg,
          isError: true,
          errorDetail: msg,
          timestamp: Date.now(),
        });
        session.onStep?.({ callId, name: target.name, state: "failed" });
        return mcpToolResult(msg, true, frontOutput);
      }
    }
    return {};
  }

  async close(): Promise<void> {
    this.closed = true;
    this.sessions.clear();
    const srv = this.server;
    this.server = undefined;
    this.originPromise = undefined;
    if (!srv) return;
    await new Promise<void>(resolve => {
      srv.closeAllConnections();
      srv.close(() => resolve());
    });
  }
}
