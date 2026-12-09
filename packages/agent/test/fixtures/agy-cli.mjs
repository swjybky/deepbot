#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const authStatus = process.env.DEEPBOT_AGY_MOCK_AUTH ?? "ok";
const stateFile = process.env.DEEPBOT_AGY_MOCK_STATE ?? "";

function loadState() {
  if (!stateFile || !existsSync(stateFile)) {
    return { sessions: {}, calls: [], spawns: [], setModelCalls: [], closedSessions: [] };
  }
  const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
  parsed.sessions ??= {};
  parsed.calls ??= [];
  parsed.spawns ??= [];
  parsed.setModelCalls ??= [];
  parsed.closedSessions ??= [];
  return parsed;
}

function recordSpawn(mode) {
  if (!stateFile) return;
  const state = loadState();
  state.spawns.push({ mode, pid: process.pid, at: Date.now() });
  saveState(state);
}

let saveSeq = 0;
function saveState(state) {
  if (!stateFile) return;
  mkdirSync(dirname(stateFile), { recursive: true });
  const tmpPath = `${stateFile}.${process.pid}.${++saveSeq}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8");
  renameSync(tmpPath, stateFile);
}

function postMcp(mcpServer, method, params) {
  return new Promise((resolve, reject) => {
    const url = new URL(mcpServer.url);
    const headers = { "content-type": "application/json" };
    for (const h of mcpServer.headers ?? []) {
      headers[h.name] = h.value;
    }
    const payload = JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params });
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method: "POST",
        headers: { ...headers, "content-length": Buffer.byteLength(payload) },
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { raw += chunk; });
        res.on("end", () => {
          if (res.statusCode === 202 || res.statusCode === 204) {
            resolve({});
            return;
          }
          if (res.statusCode !== 200) {
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          const body = JSON.parse(raw);
          if (body.error) reject(new Error(body.error.message ?? "MCP error"));
          else resolve(body.result);
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

if (args[0] === "models") {
  recordSpawn("models");
  if (authStatus === "unauthenticated") {
    process.stderr.write("Error: not logged in. Run agy to authenticate.\n");
    process.exit(1);
  }
  const state = loadState();
  if (state.mock?.emptyModelsOnce) {
    state.mock.emptyModelsOnce = false;
    saveState(state);
    process.stderr.write("Fetching available models...\n");
    process.stdout.write("Fetching available models...\n");
    process.exit(0);
  }
  if (state.mock?.ansiModels) {
    process.stderr.write("Fetching available models...\n");
    process.stdout.write(
      "\x1b[33m⠋ Loading...\r\x1b[32mgemini-4-neon-high\x1b[0m\tGemini 4 Neon (High)\n" +
      "\x1b[36mgemini-4-neon-medium\x1b[0m   Gemini 4 Neon (Medium)\n",
    );
    process.exit(0);
  }
  if (Array.isArray(state.mock?.modelsList)) {
    process.stderr.write("Fetching available models...\n");
    process.stdout.write(`${state.mock.modelsList.map((id) => `${id}\t${id}`).join("\n")}\n`);
    process.exit(0);
  }
  const custom = process.env.DEEPBOT_AGY_MOCK_MODELS;
  const lines = custom
    ? custom.split(",")
    : [
        "Fetching available models...",
        "gemini-4-carbon-high\tGemini 4 Carbon (High)",
        "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
        "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
      ];
  process.stdout.write(`${lines.join("\n")}\n`);
  process.exit(0);
}

if (args[0] !== "acp") {
  process.stderr.write(`Unsupported subcommand: ${args[0] ?? ""}\n`);
  process.exit(1);
}

recordSpawn("acp");

const send = (obj) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
const answer = (id, result) => send({ id, result });

let nextPermId = 8000;
const pendingPerms = new Map();
let activePrompt = null;

function askPermission(sessionId, toolCall) {
  return new Promise((resolve) => {
    const id = nextPermId++;
    pendingPerms.set(id, resolve);
    send({
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall,
        options: [
          { optionId: "allow", kind: "allow_once", name: "Allow once" },
          { optionId: "reject", kind: "reject_once", name: "Reject" },
        ],
      },
    });
  });
}

async function handleLine(line) {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.method && typeof msg.id === "number") {
    const resolver = pendingPerms.get(msg.id);
    if (resolver) {
      pendingPerms.delete(msg.id);
      resolver(msg.result?.outcome?.optionId === "allow");
    }
    return;
  }

  if (msg.method === "initialize") {
    const state = loadState();
    if (state.mock?.stderrStartupNoise) {
      process.stderr.write("INFO startup keyring ok\nWARN telemetry skipped\n");
    }
    if (authStatus === "unauthenticated") {
      send({ id: msg.id, error: { code: -32001, message: "Authentication required: please login first" } });
      return;
    }
    const caps = state.mock?.modernCapabilities
      ? {
          loadSession: true,
          promptCapabilities: { image: true },
          sessionCapabilities: { resume: {}, close: {}, load: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
          ...(state.mock?.capabilities && typeof state.mock.capabilities === "object" ? state.mock.capabilities : {}),
        }
      : {
          loadSession: true,
          promptCapabilities: { image: true },
          ...(state.mock?.capabilities && typeof state.mock.capabilities === "object" ? state.mock.capabilities : {}),
        };
    answer(msg.id, {
      protocolVersion: 1,
      agentCapabilities: caps,
    });
    return;
  }

  if (msg.method === "session/new") {
    const state = loadState();
    const delayMs = Number(state.mock?.sessionNewDelayMs ?? 0);
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    const freshState = loadState();
    if (freshState.mock?.failNextSessionNewOnce) {
      const rule = freshState.mock.failNextSessionNewOnce;
      freshState.mock.failNextSessionNewOnce = false;
      saveState(freshState);
      send({
        id: msg.id,
        error: {
          code: typeof rule === "object" && rule?.code ? rule.code : -32000,
          message: typeof rule === "string" ? rule : rule?.message ?? "session/new failed",
        },
      });
      return;
    }
    const sessionId = `agy-sess-${Object.keys(freshState.sessions).length + 1}`;
    const advertised = freshState.mock?.advertisedModels;
    const currentModelId = freshState.mock?.currentModelId ?? advertised?.[0]?.modelId;
    freshState.sessions[sessionId] = {
      cwd: msg.params.cwd,
      mcpServers: msg.params.mcpServers ?? [],
      additionalDirectories: msg.params.additionalDirectories ?? [],
      systemPromptAppend: msg.params?._meta?.antigravity?.systemPrompt?.append ?? null,
      model: currentModelId ?? "default",
      loads: 0,
      resumes: 0,
      prompts: 0,
      closed: false,
    };
    saveState(freshState);
    answer(msg.id, {
      sessionId,
      ...(advertised
        ? {
            models: {
              availableModels: advertised,
              ...(currentModelId ? { currentModelId } : {}),
            },
            configOptions: [
              {
                id: "model",
                category: "model",
                type: "select",
                currentValue: "gemini-4-neon",
                options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
              },
            ],
          }
        : {}),
    });
    return;
  }

  if (msg.method === "session/close") {
    const state = loadState();
    const sid = msg.params?.sessionId;
    if (sid) {
      state.closedSessions.push(sid);
      if (state.sessions[sid]) state.sessions[sid].closed = true;
      saveState(state);
    }
    answer(msg.id, {});
    return;
  }

  if (msg.method === "session/resume") {
    const state = loadState();
    if (state.mock?.resumeNotSupported) {
      send({ id: msg.id, error: { code: -32601, message: "Method not found: session/resume" } });
      return;
    }
    if (state.mock?.failResumeOnce) {
      const rule = state.mock.failResumeOnce;
      state.mock.failResumeOnce = false;
      saveState(state);
      send({
        id: msg.id,
        error: {
          code: typeof rule === "object" && rule?.code ? rule.code : -32002,
          message:
            typeof rule === "string"
              ? rule
              : typeof rule === "object" && rule?.message
                ? rule.message
                : `Session not found: ${msg.params.sessionId}`,
        },
      });
      return;
    }
    const sess = state.sessions[msg.params.sessionId];
    if (!sess) {
      send({ id: msg.id, error: { code: -32002, message: `Session not found: ${msg.params.sessionId}` } });
      return;
    }
    sess.resumes = (sess.resumes ?? 0) + 1;
    sess.mcpServers = msg.params.mcpServers ?? sess.mcpServers;
    sess.additionalDirectories = msg.params.additionalDirectories ?? sess.additionalDirectories;
    const advertised = state.mock?.advertisedModels;
    const currentModelId = state.mock?.currentModelId ?? advertised?.[0]?.modelId;
    saveState(state);
    answer(msg.id, {
      sessionId: msg.params.sessionId,
      ...(advertised
        ? {
            models: {
              availableModels: advertised,
              ...(currentModelId ? { currentModelId } : {}),
            },
          }
        : {}),
    });
    return;
  }

  if (msg.method === "session/load") {
    const state = loadState();
    if (state.mock?.failLoadOnce) {
      const rule = state.mock.failLoadOnce;
      state.mock.failLoadOnce = false;
      saveState(state);
      send({
        id: msg.id,
        error: {
          code: typeof rule === "object" && rule?.code ? rule.code : -32002,
          message:
            typeof rule === "string"
              ? rule
              : typeof rule === "object" && rule?.message
                ? rule.message
                : `unknown model key MODEL_PLACEHOLDER_M533: model not found`,
        },
      });
      return;
    }
    const sess = state.sessions[msg.params.sessionId];
    if (!sess) {
      send({ id: msg.id, error: { code: -32002, message: `Session not found: ${msg.params.sessionId}` } });
      return;
    }
    sess.loads += 1;
    sess.mcpServers = msg.params.mcpServers ?? sess.mcpServers;
    sess.additionalDirectories = msg.params.additionalDirectories ?? sess.additionalDirectories;
    const advertised = state.mock?.advertisedModels;
    const currentModelId = state.mock?.currentModelId ?? advertised?.[0]?.modelId;
    saveState(state);
    send({
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "REPLAYED_HISTORY_MUST_BE_IGNORED" },
        },
      },
    });
    answer(msg.id, {
      sessionId: msg.params.sessionId,
      ...(advertised
        ? {
            models: {
              availableModels: advertised,
              ...(currentModelId ? { currentModelId } : {}),
            },
          }
        : {}),
    });
    return;
  }

  if (msg.method === "session/set_model") {
    const state = loadState();
    const delayMs = Number(state.mock?.setModelDelayMs ?? 0);
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    const freshState = loadState();
    freshState.setModelCalls.push({
      sessionId: msg.params.sessionId,
      modelId: msg.params.modelId,
      at: Date.now(),
    });
    const rejectRule = freshState.mock?.rejectSetModel;
    if (
      rejectRule &&
      (rejectRule.modelId === "*" || rejectRule.modelId === msg.params.modelId)
    ) {
      saveState(freshState);
      send({
        id: msg.id,
        error: {
          code: rejectRule.code ?? -32602,
          message: rejectRule.message ?? `Unknown model ID: ${msg.params.modelId}`,
        },
      });
      return;
    }
    if (msg.params.modelId === "default") {
      saveState(freshState);
      send({
        id: msg.id,
        error: { code: -32602, message: "Unknown model ID: default" },
      });
      return;
    }
    const sess = freshState.sessions[msg.params.sessionId];
    if (sess) {
      sess.model = msg.params.modelId;
    }
    saveState(freshState);
    answer(msg.id, {});
    return;
  }

  if (msg.method === "session/cancel") {
    if (activePrompt && activePrompt.sessionId === msg.params.sessionId) {
      activePrompt.cancelled = true;
      if (activePrompt.timer) clearTimeout(activePrompt.timer);
      answer(activePrompt.id, { stopReason: "cancelled" });
      activePrompt = null;
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    const state = loadState();
    const sess = state.sessions[sessionId];
    const cwd = sess?.cwd ?? process.cwd();
    const agentsPath = join(cwd, "AGENTS.md");
    const agentsText = existsSync(agentsPath) ? readFileSync(agentsPath, "utf8").trim() : "";
    const promptText = (msg.params.prompt ?? [])
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    const mcp = sess?.mcpServers?.[0];
    if (sess) {
      sess.prompts += 1;
      state.calls.push({
        pid: process.pid,
        sessionId,
        cwd,
        model: sess.model,
        agentsText,
        hasMcp: Boolean(mcp),
        hasFrontContract: promptText.includes("[DeepBot 对话层系统契约]"),
        hasSystemPromptContract: Boolean(sess.systemPromptAppend?.includes("[DeepBot 对话层系统契约]")),
        systemPromptAppend: sess.systemPromptAppend ?? null,
        hasRecentContext: promptText.includes("[会话窗口交接摘要]") || promptText.includes("近期对话背景"),
        hasHandoffPacket: promptText.includes("[会话窗口交接摘要]"),
        hasWorkerContract: promptText.includes("[DeepBot 后台分身 self 系统契约]"),
        promptLength: promptText.length,
        promptText,
        promptSnippet: promptText.slice(0, 500),
      });
      saveState(state);
    }

    const pidErr = state.mock?.failPromptForPid?.[String(process.pid)];
    if (pidErr && !promptText.includes("Reply with OK only.")) {
      send({ id: msg.id, error: { code: -32000, message: String(pidErr) } });
      return;
    }

    if (state.mock?.failAllPrompts && !promptText.includes("Reply with OK only.")) {
      send({ id: msg.id, error: { code: -32000, message: String(state.mock.failAllPrompts) } });
      return;
    }

    if (state.mock?.failNextPromptOnce) {
      const errMsg = typeof state.mock.failNextPromptOnce === "string"
        ? state.mock.failNextPromptOnce
        : "agent executor error: transient failure";
      state.mock.failNextPromptOnce = false;
      saveState(state);
      send({ id: msg.id, error: { code: -32000, message: errMsg } });
      return;
    }

    if (state.mock?.emitEmptyModelConfigUpdate) {
      state.mock.emitEmptyModelConfigUpdate = false;
      saveState(state);
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [
              { id: "model", category: "model", type: "select", currentValue: "", options: [] },
            ],
          },
        },
      });
    }

    const emitUsage = (extraDelta = 0) => {
      const latestState = loadState();
      const seq = latestState.mock?.usageSequence;
      if (Array.isArray(seq) && seq.length > 0) {
        const nextUsed = seq.shift();
        if (latestState.calls.length > 0 && typeof nextUsed === "number") {
          latestState.calls[latestState.calls.length - 1].usedTokens = nextUsed;
        }
        saveState(latestState);
        // Mirror real agy 1.5.22: emit an initial used=0 frame before reporting positive token usage.
        send({
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "usage_update", used: 0, size: 1048576 } },
        });
        if (typeof nextUsed === "number") {
          send({
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", used: nextUsed, size: 1048576 } },
          });
        }
        return;
      }
      const sim = latestState.mock?.simulateRealisticUsage;
      if (sim && latestState.sessions[sessionId]) {
        const currentSess = latestState.sessions[sessionId];
        const base = Number(sim.baseTokens ?? 20000);
        const perTurn = Number(sim.normalTurnDelta ?? 350);
        const charSlope = Number(sim.charSlope ?? 0.55);
        const prevUsed = typeof currentSess.simulatedUsedTokens === "number" ? currentSess.simulatedUsedTokens : base;
        const nextUsed = prevUsed + Math.round(promptText.length * charSlope) + perTurn + extraDelta;
        currentSess.simulatedUsedTokens = nextUsed;
        if (latestState.calls.length > 0) {
          latestState.calls[latestState.calls.length - 1].usedTokens = nextUsed;
        }
        saveState(latestState);
        send({
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "usage_update", used: 0, size: 1048576 } },
        });
        send({
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "usage_update", used: nextUsed, size: 1048576 } },
        });
      }
    };

    if (promptText.includes("Reply with OK only.")) {
      emitUsage();
      send({
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } },
        },
      });
      answer(msg.id, { stopReason: "end_turn" });
      return;
    }

    if (promptText.includes("PING_MCP") && mcp) {
      await postMcp(mcp, "initialize", {});
      await postMcp(mcp, "tools/list", {});
      const pingRes = await postMcp(mcp, "tools/call", { name: "probe_ping", arguments: { tag: sessionId } });
      emitUsage();
      send({
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: pingRes?.content?.[0]?.text ?? "NO_PING" } },
        },
      });
      answer(msg.id, { stopReason: "end_turn" });
      return;
    }

    const isWorker = !promptText.includes("本批事件：");
    const emitText = (text) =>
      send({
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        },
      });

    if (mcp) {
      await postMcp(mcp, "initialize", {});
      await postMcp(mcp, "tools/list", {});
    }

    if (!isWorker) {
      const currentTurn = promptText.split("本批事件：").at(-1) ?? promptText;
      if (currentTurn.includes("SLOW_STREAM")) {
        const entry = { id: msg.id, sessionId, cancelled: false, timer: null };
        activePrompt = entry;
        entry.timer = setTimeout(() => {
          if (entry.cancelled) return;
          activePrompt = null;
          emitText("慢回复完成");
          answer(msg.id, { stopReason: "end_turn" });
        }, 400);
        return;
      }
      if (currentTurn.includes("派活结构化汇报") && currentTurn.includes('"kind":"ready"')) {
        const match = currentTurn.match(/"workId":"([^"]+)"/);
        const workId = match?.[1] ?? "";
        if (mcp && workId) {
          const detail = await postMcp(mcp, "tools/call", { name: "work_detail", arguments: { workId } });
          const detailJson = JSON.parse(detail?.content?.[0]?.text ?? "{}");
          const artPath = detailJson.artifacts?.[0]?.path ?? "";
          let fileText = "";
          if (artPath) {
            const readRes = await postMcp(mcp, "tools/call", { name: "read_file", arguments: { path: artPath } });
            fileText = readRes?.content?.[0]?.text ?? "";
          }
          await postMcp(mcp, "tools/call", {
            name: "work_review",
            arguments: {
              workId,
              accepted: true,
              checks: ["核验产物已生成"],
              reply: `反重力验收通过（${sess?.model ?? "default"}）：${fileText.includes("AGY_WORKER_ARTIFACT") ? "产物已确认" : "完成"}`,
            },
          });
          await postMcp(mcp, "tools/call", { name: "pass", arguments: {} });
        }
        emitUsage(Number(loadState().mock?.simulateRealisticUsage?.heavyReviewDelta ?? 0));
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      if (currentTurn.includes("MOCK_WORK_REVIEW:") && mcp) {
        const match = currentTurn.match(/MOCK_WORK_REVIEW:(accept|reject):([^\s\n"]+)/);
        const accepted = match?.[1] === "accept";
        const workId = match?.[2] ?? "";
        if (workId) {
          await postMcp(mcp, "tools/call", {
            name: "work_review",
            arguments: {
              workId,
              accepted,
              checks: [accepted ? "重验收证据已核验通过" : "需要补充返工证据"],
              ...(accepted
                ? { reply: `重验收已交付（${workId}）` }
                : { feedback: `退回返工（${workId}）` }),
            },
          });
          await postMcp(mcp, "tools/call", { name: "pass", arguments: {} });
        }
        emitUsage(Number(loadState().mock?.simulateRealisticUsage?.heavyReviewDelta ?? 0));
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      if (currentTurn.includes("MOCK_STOP_CONFIRM:")) {
        const match = currentTurn.match(/MOCK_STOP_CONFIRM:([^\s\n"]+)/);
        const title = match?.[1] ?? "当前事项";
        emitUsage();
        emitText(`“${title}”已经开始了，确定要停止吗？`);
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      if (currentTurn.includes("MOCK_ASK_USER") && mcp) {
        await postMcp(mcp, "tools/call", {
          name: "ask",
          arguments: { question: "需要确认部署环境？", options: ["测试环境", "生产环境"] },
        });
        await postMcp(mcp, "tools/call", { name: "pass", arguments: {} });
        emitUsage();
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      if (currentTurn.includes("MOCK_PASS_EXTRA_AND_RETRY") && mcp) {
        await postMcp(mcp, "tools/call", {
          name: "say",
          arguments: { text: "已收到并处理完成" },
        });
        // First pass call sends an invalid type so it fails even after schema alignment,
        // then retries pass with extra field + optional null to exercise both fixes.
        await postMcp(mcp, "tools/call", {
          name: "pass",
          arguments: { quietRequest: 123 },
        });
        await postMcp(mcp, "tools/call", {
          name: "pass",
          arguments: { reason: "done", quietRequest: null },
        });
        emitUsage();
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      if (currentTurn.includes("MOCK_SAY_REPEAT_WITH_TOOL_ERROR") && mcp) {
        await postMcp(mcp, "tools/call", {
          name: "say",
          arguments: { text: "好的，我来记下" },
        });
        await postMcp(mcp, "tools/call", {
          name: "memory_set",
          arguments: { text: "测试记忆", sourceMessageIds: ["non-existent-msg-id"] },
        });
        emitText("好的，我来记下");
        emitUsage();
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      const startAfterLookup = currentTurn.includes("先检查核验记录，再安排后台整理报告");
      if ((startAfterLookup || currentTurn.includes("MOCK_UNCONFIRMED_LOOKUP_ERROR_THEN_PASS")) && mcp) {
        const lookup = await postMcp(mcp, "tools/call", {
          name: "read_file",
          arguments: { path: "/nonexistent/path/for-fallback-test.txt" },
        });
        if (!lookup.isError) throw new Error("Expected the out-of-workspace read to fail");
        if (startAfterLookup) {
          await postMcp(mcp, "tools/call", {
            name: "work_start",
            arguments: {
              title: "整理核验报告", goal: "HANG_WORKER", criteria: ["完成报告"], assignee: "self",
              reply: "已安排后台整理报告，完成后告诉你。",
            },
          });
        }
        await postMcp(mcp, "tools/call", {
          name: "pass",
          arguments: {},
        });
        emitUsage();
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      if (currentTurn.includes("TRY_FRONT_WRITE")) {
        const allowed = await askPermission(sessionId, {
          toolCallId: "front-write-1",
          name: "write_to_file",
          rawInput: { Path: join(cwd, "illegal.txt") },
        });
        emitText(allowed ? "前台写入被错误放行" : "前台写文件已被权限闸拦截");
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      if (currentTurn.includes("TRY_FRONT_NATIVE_TOOLS")) {
        const readAllowed = await askPermission(sessionId, {
          toolCallId: "front-read-1",
          name: "read_file",
          rawInput: { Path: join(cwd, "AGENTS.md") },
        });
        const cmdAllowed = await askPermission(sessionId, {
          toolCallId: "front-cmd-1",
          name: "run_command",
          rawInput: { CommandLine: "ls -la" },
        });
        const mcpAllowed = await askPermission(sessionId, {
          toolCallId: "front-mcp-1",
          name: "mcp_deepbot_read_file",
          rawInput: { path: join(cwd, "AGENTS.md") },
        });
        const webAllowed = await askPermission(sessionId, {
          toolCallId: "front-web-1",
          name: "search_web",
          rawInput: { query: "deepbot" },
        });
        emitText(
          `role=${process.env.DEEPBOT_AGY_ROLE ?? ""} read=${readAllowed} cmd=${cmdAllowed} mcp=${mcpAllowed} web=${webAllowed}`,
        );
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      if (currentTurn.includes("REMEMBER_PREF") && mcp) {
        const msgIdMatch = currentTurn.match(/"messageId":"([^"]+)"/);
        const sourceId = msgIdMatch?.[1] ?? "";
        await postMcp(mcp, "tools/call", {
          name: "memory_set",
          arguments: { text: "用户偏好深色终端", sourceMessageIds: sourceId ? [sourceId] : [] },
        });
        await postMcp(mcp, "tools/call", { name: "pass", arguments: {} });
        emitUsage();
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      if (currentTurn.includes("START_WORK_AND_PASS_QUIET") && mcp) {
        send({
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "准备开事项" } },
          },
        });
        await new Promise((r) => setTimeout(r, 40));
        await postMcp(mcp, "tools/call", {
          name: "work_start",
          arguments: {
            reply: "已发起反重力静默收尾事项",
            title: "反重力静默收尾事项",
            goal: "HANG_WORKER",
            criteria: ["完成"],
            assignee: "self",
          },
        });
        await new Promise((r) => setTimeout(r, 40));
        // Simulate realistic post-receipt thinking + pass call + wrap-up thought before end_turn.
        send({
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "已回执，准备调用 pass 结束本轮" } },
          },
        });
        await new Promise((r) => setTimeout(r, 40));
        send({
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "tool_call", toolCallId: "acp-pass-1", name: "mcp__deepbot__pass", status: "running" },
          },
        });
        await postMcp(mcp, "tools/call", { name: "pass", arguments: {} });
        await new Promise((r) => setTimeout(r, 40));
        send({
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "收尾中" } },
          },
        });
        await new Promise((r) => setTimeout(r, 40));
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      if (currentTurn.includes("USE_SKILL:") && mcp) {
        const match = currentTurn.match(/USE_SKILL:([a-zA-Z0-9._-]+)/);
        const skillId = match?.[1] ?? "";
        const stateHeader = promptText.includes("[Bot 状态基线]")
          ? "[Bot 状态基线]"
          : promptText.includes("[Bot 状态更新]")
            ? "[Bot 状态更新]"
            : "当前 Bot 状态：";
        const dynamicBlock = promptText.includes(stateHeader)
          ? (promptText.split(stateHeader).at(-1) ?? "").split("当前时间：")[0] ?? ""
          : "";
        const hasInState = dynamicBlock.includes(`"id":"${skillId}"`);
        let readText = "";
        let isErr = false;
        try {
          const res = await postMcp(mcp, "tools/call", { name: "skill_read", arguments: { skillId } });
          isErr = Boolean(res?.isError);
          readText = res?.content?.[0]?.text ?? "";
        } catch (err) {
          isErr = true;
          readText = String(err);
        }
        emitText(`AGY_SKILL[sess=${sessionId}|inState=${hasInState}|err=${isErr}|body=${readText}]`);
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      if (currentTurn.includes("POISON_AFTER_WORK_START") && mcp) {
        await postMcp(mcp, "tools/call", {
          name: "work_start",
          arguments: {
            reply: "已发起半途毒化验证事项",
            title: "半途毒化验证事项",
            goal: "HANG_WORKER",
            criteria: ["完成"],
            assignee: "self",
          },
        });
        send({
          id: msg.id,
          error: {
            code: -32000,
            message: "agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M533: model not found",
          },
        });
        return;
      }
      if (currentTurn.includes("POISON_AFTER_PASS") && mcp) {
        await postMcp(mcp, "tools/call", {
          name: "work_start",
          arguments: {
            reply: "已发起 pass 后毒化事项",
            title: "pass后毒化事项",
            goal: "HANG_WORKER",
            criteria: ["完成"],
            assignee: "self",
          },
        });
        await postMcp(mcp, "tools/call", { name: "pass", arguments: {} });
        send({
          id: msg.id,
          error: {
            code: -32000,
            message: "agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M533: model not found",
          },
        });
        return;
      }
      if (currentTurn.includes("START_SELF_WORK") && mcp) {
        emitText("这段工具前的思考文字不应单独发成气泡");
        const outWrite = currentTurn.includes("OUTSIDE_WRITE");
        await postMcp(mcp, "tools/call", {
          name: "work_start",
          arguments: {
            reply: "已安排反重力分身在后台处理，做完告诉你",
            title: outWrite ? "越界写入检查" : "生成反重力报告",
            goal: outWrite ? "OUTSIDE_WRITE_GOAL" : "WRITE_REPORT_GOAL",
            criteria: ["生成 report.txt 并登记产物"],
            assignee: "self",
          },
        });
        await postMcp(mcp, "tools/call", { name: "pass", arguments: {} });
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      emitUsage();
      emitText(`反重力前台回复[${sess?.model ?? "default"}|人设:${agentsText || "空"}]`);
      answer(msg.id, { stopReason: "end_turn" });
      return;
    }

    // Worker ("self") prompts
    if (promptText.includes("WORKER_LONG_TRAJECTORY")) {
      emitUsage(50000);
      emitText(`后台长轨迹步骤完成[session=${sessionId}|prompts=${sess?.prompts ?? 0}]`);
      answer(msg.id, { stopReason: "end_turn" });
      return;
    }
    if (promptText.includes("WORKER_WAIT_AND_CONTINUE")) {
      if (mcp) {
        await postMcp(mcp, "tools/call", {
          name: "report_question",
          arguments: { question: "需要确认输出格式？", options: ["JSON", "TXT"] },
        });
        await postMcp(mcp, "tools/call", { name: "pass_wait", arguments: {} });
      }
      answer(msg.id, { stopReason: "end_turn" });
      return;
    }
    if (promptText.includes("WORKER_FOLLOWUP_FINISH")) {
      emitText(`多轮后台分身已完成（model=${sess?.model ?? "default"}）`);
      answer(msg.id, { stopReason: "end_turn" });
      return;
    }
    if (promptText.includes("WORKER_MID_POISON_ALWAYS")) {
      send({
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: `always-${Date.now()}`, name: "run_command", status: "running" },
        },
      });
      send({
        id: msg.id,
        error: {
          code: -32000,
          message: "agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M533: model not found",
        },
      });
      return;
    }
    if (promptText.includes("WORKER_MID_POISON_RECOVER")) {
      const partialPath = join(cwd, "partial.txt");
      const prev = existsSync(partialPath) ? readFileSync(partialPath, "utf8") : "";
      writeFileSync(partialPath, `${prev}STEP1\n`, "utf8");
      send({
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: "mid-write-1", name: "write_to_file", status: "completed" },
        },
      });
      send({
        id: msg.id,
        error: {
          code: -32000,
          message: "agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M533: model not found",
        },
      });
      return;
    }
    if (promptText.includes("不要重复已完成的操作")) {
      const curState = loadState();
      if (curState.mock?.failWorkerRecoveryAlways) {
        send({
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "tool_call", toolCallId: `rec-fail-${Date.now()}`, name: "run_command", status: "running" },
          },
        });
        send({
          id: msg.id,
          error: {
            code: -32000,
            message: "agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M533: model not found",
          },
        });
        return;
      }
      const partialPath = join(cwd, "partial.txt");
      const hasPartial = existsSync(partialPath);
      const reportPath = join(cwd, "report.txt");
      writeFileSync(reportPath, `RECOVERED_FROM_PARTIAL=${hasPartial}\n`, "utf8");
      if (mcp) {
        await postMcp(mcp, "tools/call", { name: "record_artifact", arguments: { path: reportPath } });
      }
      emitText(`核对现场后续跑完成（partial=${hasPartial}）`);
      answer(msg.id, { stopReason: "end_turn" });
      return;
    }
    if (promptText.includes("HANG_WORKER")) {
      activePrompt = { id: msg.id, sessionId, cancelled: false, timer: null };
      if (mcp) {
        await postMcp(mcp, "tools/call", {
          name: "report_progress",
          arguments: { text: "正在执行长耗时分析…" },
        });
      }
      return;
    }
    if (promptText.includes("OUTSIDE_WRITE_GOAL")) {
      const outsideAllowed = await askPermission(sessionId, {
        toolCallId: "worker-out-1",
        name: "write_to_file",
        rawInput: { Path: "/etc/deepbot-forbidden.txt" },
      });
      emitText(outsideAllowed ? "越界写入被错误放行" : "越界写入已被拦截，任务安全结束");
      answer(msg.id, { stopReason: "end_turn" });
      return;
    }
    if (promptText.includes("REOPEN_STEP_2")) {
      const target = join(cwd, "report.txt");
      const allowed = await askPermission(sessionId, {
        toolCallId: "worker-write-2",
        name: "write_to_file",
        rawInput: { Path: target },
      });
      if (allowed) {
        writeFileSync(target, "AGY_WORKER_ARTIFACT_V2\n", "utf8");
        if (mcp) {
          await postMcp(mcp, "tools/call", { name: "record_artifact", arguments: { path: target } });
        }
      }
      emitText(`已在原会话续做完成（loads=${sess?.loads ?? 0}）`);
      answer(msg.id, { stopReason: "end_turn" });
      return;
    }

    // Default worker goal: write report.txt inside cwd and record artifact
    if (mcp) {
      await postMcp(mcp, "tools/call", {
        name: "report_progress",
        arguments: { text: "正在生成产物文件" },
      });
    }
    const reportPath = join(cwd, "report.txt");
    const allowed = await askPermission(sessionId, {
      toolCallId: "worker-write-1",
      name: "write_to_file",
      rawInput: { Path: reportPath },
    });
    if (allowed) {
      writeFileSync(reportPath, "AGY_WORKER_ARTIFACT\n", "utf8");
      if (mcp) {
        await postMcp(mcp, "tools/call", { name: "record_artifact", arguments: { path: reportPath } });
      }
    }
    emitText(`分身已完成任务（model=${sess?.model ?? "default"}）`);
    answer(msg.id, { stopReason: "end_turn" });
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  void handleLine(line);
});
