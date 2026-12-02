#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const authStatus = process.env.DEEPBOT_AGY_MOCK_AUTH ?? "ok";
const stateFile = process.env.DEEPBOT_AGY_MOCK_STATE ?? "";

function loadState() {
  if (!stateFile || !existsSync(stateFile)) {
    return { sessions: {}, calls: [] };
  }
  return JSON.parse(readFileSync(stateFile, "utf8"));
}

function saveState(state) {
  if (!stateFile) return;
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(state, null, 2), "utf8");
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
  if (authStatus === "unauthenticated") {
    process.stderr.write("Error: not logged in. Run agy to authenticate.\n");
    process.exit(1);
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
    if (authStatus === "unauthenticated") {
      send({ id: msg.id, error: { code: -32001, message: "Authentication required: please login first" } });
      return;
    }
    answer(msg.id, {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
    });
    return;
  }

  if (msg.method === "session/new") {
    const state = loadState();
    const sessionId = `agy-sess-${Object.keys(state.sessions).length + 1}`;
    state.sessions[sessionId] = {
      cwd: msg.params.cwd,
      mcpServers: msg.params.mcpServers ?? [],
      additionalDirectories: msg.params.additionalDirectories ?? [],
      model: "default",
      loads: 0,
      prompts: 0,
    };
    saveState(state);
    answer(msg.id, { sessionId });
    return;
  }

  if (msg.method === "session/load") {
    const state = loadState();
    const sess = state.sessions[msg.params.sessionId];
    if (!sess) {
      send({ id: msg.id, error: { code: -32002, message: "session not found" } });
      return;
    }
    sess.loads += 1;
    sess.mcpServers = msg.params.mcpServers ?? sess.mcpServers;
    sess.additionalDirectories = msg.params.additionalDirectories ?? sess.additionalDirectories;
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
    answer(msg.id, {});
    return;
  }

  if (msg.method === "session/set_model") {
    const state = loadState();
    const sess = state.sessions[msg.params.sessionId];
    if (sess) {
      sess.model = msg.params.modelId;
      saveState(state);
    }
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
        sessionId,
        cwd,
        model: sess.model,
        agentsText,
        hasMcp: Boolean(mcp),
        promptSnippet: promptText.slice(0, 500),
      });
      saveState(state);
    }

    if (promptText.includes("Reply with OK only.")) {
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
      if (promptText.includes("SLOW_STREAM")) {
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
      if (promptText.includes("派活结构化汇报") && promptText.includes('"kind":"ready"')) {
        const match = promptText.match(/"workId":"([^"]+)"/);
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
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      if (promptText.includes("TRY_FRONT_WRITE")) {
        const allowed = await askPermission(sessionId, {
          toolCallId: "front-write-1",
          name: "write_to_file",
          rawInput: { Path: join(cwd, "illegal.txt") },
        });
        emitText(allowed ? "前台写入被错误放行" : "前台写文件已被权限闸拦截");
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      if (promptText.includes("REMEMBER_PREF") && mcp) {
        const msgIdMatch = promptText.match(/"messageId":"([^"]+)"/);
        const sourceId = msgIdMatch?.[1] ?? "";
        await postMcp(mcp, "tools/call", {
          name: "memory_set",
          arguments: { text: "用户偏好深色终端", sourceMessageIds: sourceId ? [sourceId] : [] },
        });
        await postMcp(mcp, "tools/call", { name: "pass", arguments: {} });
        answer(msg.id, { stopReason: "end_turn" });
        return;
      }
      if (promptText.includes("START_WORK_AND_PASS_QUIET") && mcp) {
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
      const currentTurn = promptText.split("本批事件：").at(-1) ?? promptText;
      if (currentTurn.includes("USE_SKILL:") && mcp) {
        const match = currentTurn.match(/USE_SKILL:([a-zA-Z0-9._-]+)/);
        const skillId = match?.[1] ?? "";
        const dynamicBlock = (promptText.split("当前 Bot 状态：").at(-1) ?? "").split("本批事件：")[0] ?? "";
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
      if (promptText.includes("START_SELF_WORK") && mcp) {
        emitText("这段工具前的思考文字不应单独发成气泡");
        const outWrite = promptText.includes("OUTSIDE_WRITE");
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
      emitText(`反重力前台回复[${sess?.model ?? "default"}|人设:${agentsText || "空"}]`);
      answer(msg.id, { stopReason: "end_turn" });
      return;
    }

    // Worker ("self") prompts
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
