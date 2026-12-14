import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { buildFrontStateSlices, renderFrontDynamicState } from "../src/bot/tools.ts";
import { DeepBotApp } from "../src/runtime/app.ts";
import { AGY_FRONT_INSTRUCTIONS, createAgyHost, FRONT_INSTRUCTIONS } from "../src/runtime/app-agy-host.ts";
import { BOT_MD_MAX_CHARS, BOT_MD_MAX_LINES } from "../src/runtime/front-context.ts";
import { executeProjectBotMd } from "../src/runtime/project-bot-md.ts";

async function openFixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-botmd-app-"));
  const model: Model<Api> = {
    id: "test-model",
    name: "Test",
    api: "test",
    provider: "test",
    baseUrl: "http://test",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
  };
  const stream = () => {
    const events = new AssistantMessageEventStream();
    const result: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: "收到" }],
      api: "test",
      provider: "test",
      model: "test-model",
      stopReason: "stop",
      timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    queueMicrotask(() => {
      events.push({ type: "start", partial: result });
      events.push({ type: "done", reason: "stop", message: result });
    });
    return events;
  };
  const models = createModels();
  models.setProvider(
    createProvider({
      id: "test",
      models: [model],
      api: { stream, streamSimple: stream },
      auth: { apiKey: { name: "test", login: async () => ({ type: "api_key", key: "test" }), resolve: async () => ({ auth: { apiKey: "test" } }) } },
    }),
  );
  const app = await DeepBotApp.open({
    dataDir,
    models,
    provider: "test",
    modelId: "test-model",
    storage: new MemoryStorage(),
    debounceMs: 10,
    tickMs: 20,
    connectors: [],
  });
  return {
    app,
    cleanup: async () => {
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

async function mcpRpc(
  mcp: { url: string; headers: { name: string; value: string }[] },
  method: string,
  params: Record<string, unknown> = {},
) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const h of mcp.headers) headers[h.name] = h.value;
  const res = await fetch(mcp.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: `${method}-${Date.now()}`, method, params }),
  });
  assert.equal(res.status, 200, `MCP ${method} HTTP 200`);
  const body = (await res.json()) as {
    result?: {
      tools?: { name: string; description: string; inputSchema: Record<string, unknown> }[];
      content?: { type: string; text: string }[];
      isError?: boolean;
    };
    error?: { message: string };
  };
  assert.equal(body.error, undefined, `MCP ${method} has no JSON-RPC error: ${body.error?.message}`);
  return body.result!;
}

test("project_bot_md supports read, create, update_section (with fenced code blocks & createIfMissing), and replace with accurate summaries", async () => {
  const proj = await mkdtemp(join(tmpdir(), "deepbot-botmd-crud-"));
  try {
    // 1. Read when missing
    const readMissing = await executeProjectBotMd({
      folders: [proj],
      allowFileWrite: true,
      input: { action: "read", folder: proj },
    });
    assert.equal(readMissing.action, "read");
    assert.equal(readMissing.exists, false);
    assert.ok(readMissing.note.includes("work_start"));

    // 2. Create initial BOT.md (including fenced bash comment that must NOT be parsed as a heading)
    const initial = [
      "# Demo 项目",
      "",
      "## 定位",
      "",
      "用于验证 BOT.md 读写。",
      "",
      "## 常用命令",
      "",
      "```bash",
      "# 这不是 Markdown 标题",
      "pnpm test",
      "```",
      "",
      "## 当前状态",
      "",
      "- 阶段：初始化",
    ].join("\n");

    const created = await executeProjectBotMd({
      folders: [proj],
      allowFileWrite: true,
      input: { action: "create", folder: proj, content: initial },
    });
    assert.equal(created.action, "create");
    assert.equal(created.beforeLines, 0);
    assert.equal(created.afterLines, 16);
    assert.equal(created.addedLines, 16);
    assert.equal(created.removedLines, 0);
    assert.ok(created.summary.includes("已创建") && created.summary.includes("16 行"));

    // Creating again must fail without overwriting
    await assert.rejects(
      executeProjectBotMd({
        folders: [proj],
        allowFileWrite: true,
        input: { action: "create", folder: proj, content: "# 覆盖" },
      }),
      /已存在/,
    );

    // 3. Read back and verify sections ignore fenced code `#`
    const readPresent = await executeProjectBotMd({
      folders: [proj],
      allowFileWrite: true,
      input: { action: "read" },
    });
    assert.equal(readPresent.action, "read");
    assert.equal(readPresent.exists, true);
    assert.deepEqual(
      readPresent.sections.map((s) => s.title),
      ["Demo 项目", "定位", "常用命令", "当前状态"],
    );
    assert.equal(readPresent.exceedsCap, false);

    // 4. Update section by plain title (auto-keeps original heading)
    const updated1 = await executeProjectBotMd({
      folders: [proj],
      allowFileWrite: true,
      input: {
        action: "update_section",
        folder: proj,
        section: "当前状态",
        content: "- 阶段：已完成核心功能\n- 待办：补齐集成测试",
      },
    });
    assert.equal(updated1.action, "update_section");
    assert.equal(updated1.section, "## 当前状态");
    assert.equal(updated1.sectionCreated, false);
    assert.ok(updated1.summary.includes("已更新") && updated1.summary.includes("## 当前状态"));
    const afterUpdate1 = await readFile(join(proj, "BOT.md"), "utf8");
    assert.ok(afterUpdate1.includes("## 当前状态\n\n- 阶段：已完成核心功能\n- 待办：补齐集成测试"));
    assert.ok(afterUpdate1.includes("# 这不是 Markdown 标题"), "unrelated section with code fence stays intact");

    // 5. Missing section rejected by default with available headings list
    await assert.rejects(
      executeProjectBotMd({
        folders: [proj],
        allowFileWrite: true,
        input: {
          action: "update_section",
          folder: proj,
          section: "不存在的段落",
          content: "内容",
        },
      }),
      /可用段落.*## 当前状态/,
    );

    // 6. Missing section appended when createIfMissing: true
    const appended = await executeProjectBotMd({
      folders: [proj],
      allowFileWrite: true,
      input: {
        action: "update_section",
        folder: proj,
        section: "已知约定",
        content: "- 所有修改走主分支",
        createIfMissing: true,
      },
    });
    assert.equal(appended.action, "update_section");
    assert.equal(appended.section, "## 已知约定");
    assert.equal(appended.sectionCreated, true);
    assert.ok(appended.summary.includes("新增段落") && appended.summary.includes("## 已知约定"));
    assert.ok((await readFile(join(proj, "BOT.md"), "utf8")).includes("## 已知约定\n\n- 所有修改走主分支"));

    // 7. Full replace returns line diff & changed section summary
    const replaced = await executeProjectBotMd({
      folders: [proj],
      allowFileWrite: true,
      input: {
        action: "replace",
        folder: proj,
        content: "# Demo 项目\n\n## 定位\n\n重构后的新定位。\n\n## 新章节\n\n全新内容。",
      },
    });
    assert.equal(replaced.action, "replace");
    assert.ok(replaced.summary.includes("已整体替换"));
    assert.ok(replaced.removedLines > 0 && replaced.addedLines > 0);
    assert.ok(replaced.changedSections.some((s) => s.includes("新章节")));
    assert.equal((await readFile(join(proj, "BOT.md"), "utf8")).trim(), "# Demo 项目\n\n## 定位\n\n重构后的新定位。\n\n## 新章节\n\n全新内容。");
  } finally {
    await rm(proj, { recursive: true, force: true });
  }
});

test("project_bot_md rejects unassociated folders, subdirectories, non-BOT.md files, traversal, symlinks, and disabled file permissions", async () => {
  const assoc = await mkdtemp(join(tmpdir(), "deepbot-botmd-assoc-"));
  const other = await mkdtemp(join(tmpdir(), "deepbot-botmd-other-"));
  const sub = join(assoc, "packages");
  await mkdir(sub, { recursive: true });
  await writeFile(join(other, "secret.txt"), "ORIGINAL_SECRET", "utf8");
  try {
    // Unassociated folder
    await assert.rejects(
      executeProjectBotMd({
        folders: [assoc],
        allowFileWrite: true,
        input: { action: "create", folder: other, content: "# 越界" },
      }),
      /非关联/,
    );

    // Subdirectory of associated folder
    await assert.rejects(
      executeProjectBotMd({
        folders: [assoc],
        allowFileWrite: true,
        input: { action: "create", folder: sub, content: "# 子目录" },
      }),
      /非根目录|非关联/,
    );
    await assert.rejects(
      executeProjectBotMd({
        folders: [assoc],
        allowFileWrite: true,
        input: { action: "create", folder: assoc, path: "packages/BOT.md", content: "# 子目录" },
      }),
      /非关联|子目录/,
    );

    // Non-BOT.md files in associated root
    for (const badName of ["AGENTS.md", "README.md", "bot.md"]) {
      await assert.rejects(
        executeProjectBotMd({
          folders: [assoc],
          allowFileWrite: true,
          input: { action: "create", folder: assoc, path: badName, content: "# 非法文件名" },
        }),
        /非 BOT\.md/,
      );
      await assert.rejects(
        executeProjectBotMd({
          folders: [assoc],
          allowFileWrite: true,
          input: { action: "create", path: join(assoc, badName), content: "# 非法绝对路径" },
        }),
        /非 BOT\.md/,
      );
    }

    // Traversal out of associated folder
    await assert.rejects(
      executeProjectBotMd({
        folders: [assoc],
        allowFileWrite: true,
        input: { action: "create", folder: assoc, path: `../${other.split("/").at(-1)}/BOT.md`, content: "# 穿越" },
      }),
      /非关联|子目录/,
    );

    // No associated folders at all
    await assert.rejects(
      executeProjectBotMd({
        folders: [],
        allowFileWrite: true,
        input: { action: "read" },
      }),
      /没有关联任何项目文件夹/,
    );

    // Disabled file write permission blocks writes
    await assert.rejects(
      executeProjectBotMd({
        folders: [assoc],
        allowFileWrite: false,
        input: { action: "create", folder: assoc, content: "# 禁止写" },
      }),
      /本地文件权限已关闭/,
    );

    // Symlink BOT.md pointing outside must be rejected on both read and write
    await symlink(join(other, "secret.txt"), join(assoc, "BOT.md"));
    await assert.rejects(
      executeProjectBotMd({
        folders: [assoc],
        allowFileWrite: true,
        input: { action: "read", folder: assoc },
      }),
      /符号链接/,
    );
    await assert.rejects(
      executeProjectBotMd({
        folders: [assoc],
        allowFileWrite: true,
        input: { action: "replace", folder: assoc, content: "# 覆盖软链目标" },
      }),
      /符号链接/,
    );
    assert.equal(await readFile(join(other, "secret.txt"), "utf8"), "ORIGINAL_SECRET", "symlink target untouched");
  } finally {
    await rm(assoc, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});

test("project_bot_md enforces 200-line and 12000-char caps consistently with upstream loader across create, replace, and update_section", async () => {
  const proj = await mkdtemp(join(tmpdir(), "deepbot-botmd-cap-"));
  try {
    const lines201 = Array.from({ length: BOT_MD_MAX_LINES + 1 }, (_, i) => `line ${i + 1}`).join("\n");
    await assert.rejects(
      executeProjectBotMd({
        folders: [proj],
        allowFileWrite: true,
        input: { action: "create", folder: proj, content: lines201 },
      }),
      /超出篇幅上限.*201 行.*200 行/,
    );

    // Exact 200 lines succeeds
    const lines200 = [
      "# 项目概览",
      "## 正文",
      ...Array.from({ length: BOT_MD_MAX_LINES - 2 }, (_, i) => `item ${i + 1}`),
    ].join("\n");
    const created = await executeProjectBotMd({
      folders: [proj],
      allowFileWrite: true,
      input: { action: "create", folder: proj, content: `${lines200}\n` },
    });
    assert.equal(created.action, "create");
    assert.equal(created.afterLines, BOT_MD_MAX_LINES);

    // Replace with 201 lines rejected and preserves original file
    await assert.rejects(
      executeProjectBotMd({
        folders: [proj],
        allowFileWrite: true,
        input: { action: "replace", folder: proj, content: lines201 },
      }),
      /超出篇幅上限.*201 行.*200 行/,
    );
    assert.equal((await readFile(join(proj, "BOT.md"), "utf8")).trimEnd().split("\n").length, BOT_MD_MAX_LINES);

    // update_section pushing total over 200 lines rejected and preserves original file
    await assert.rejects(
      executeProjectBotMd({
        folders: [proj],
        allowFileWrite: true,
        input: {
          action: "update_section",
          folder: proj,
          section: "补充",
          content: "多出一行",
          createIfMissing: true,
        },
      }),
      /超出篇幅上限/,
    );

    // Over 12,000 chars rejected
    const overChars = `# 长文档\n${"字".repeat(BOT_MD_MAX_CHARS + 1)}`;
    await assert.rejects(
      executeProjectBotMd({
        folders: [proj],
        allowFileWrite: true,
        input: { action: "replace", folder: proj, content: overChars },
      }),
      /超出字数上限/,
    );

    // Empty content rejected
    await assert.rejects(
      executeProjectBotMd({
        folders: [proj],
        allowFileWrite: true,
        input: { action: "replace", folder: proj, content: "   \n\t\n" },
      }),
      /不能为空/,
    );
  } finally {
    await rm(proj, { recursive: true, force: true });
  }
});

test("deepbot MCP server exposes project_bot_md with clear contract & live foreground reload", async () => {
  const f = await openFixture();
  const assoc = await mkdtemp(join(tmpdir(), "deepbot-mcp-botmd-assoc-"));
  const other = await mkdtemp(join(tmpdir(), "deepbot-mcp-botmd-other-"));
  let revokeSession: (() => void) | undefined;
  try {
    await f.app.setFolder("xiaocai", assoc, true);
    const l0 = await f.app.ledger();
    const bot0 = l0.data.bots.find((b) => b.id === "xiaocai")!;
    const thread0 = l0.data.threads.find((t) => t.id === bot0.threadId)!;

    // Verify foreground system contract and instructions explicitly state BOT.md rules
    const agyHost = createAgyHost(f.app);
    const contract = await agyHost.frontSystemContract(bot0.id);
    for (const promptText of [FRONT_INSTRUCTIONS, AGY_FRONT_INSTRUCTIONS, contract.text]) {
      assert.ok(promptText.includes("project_bot_md"), "prompt mentions project_bot_md");
      assert.ok(promptText.includes("告诉用户改了什么"), "prompt instructs telling user what changed");
      assert.ok(promptText.includes("缺少 BOT.md") && promptText.includes("work_start"), "prompt instructs dispatching background for first version when missing");
    }

    // Open a real BridgeMcpServer session using frontToolsFor
    const session = await f.app.bridgeMcp.openSession({
      tools: () => agyHost.frontToolsFor(thread0.conversationId, () => "mcp-task"),
    });
    revokeSession = session.revoke;

    const listed = await mcpRpc(session.mcpServer, "tools/list");
    const tool = listed.tools?.find((t) => t.name === "project_bot_md");
    assert.ok(tool, "project_bot_md is registered on deepbot MCP");
    assert.ok(tool.description.includes("200 行"), "tool description states 200-line cap");
    assert.ok(tool.description.includes("告诉用户改了什么"), "tool description states reporting changes to user");
    assert.ok(tool.description.includes("work_start") && tool.description.includes("第一版"), "tool description states dispatching background when BOT.md is missing");

    // 1. Create via MCP
    const createCall = await mcpRpc(session.mcpServer, "tools/call", {
      name: "project_bot_md",
      arguments: {
        action: "create",
        folder: assoc,
        content: "# MCP 项目\n\n## 背景\n\n初始背景。\n\n## 现状\n\n开发阶段。",
      },
    });
    assert.notEqual(createCall.isError, true);
    const createdJson = JSON.parse(createCall.content![0]!.text);
    assert.ok(createdJson.summary.includes("已创建"));

    // Foreground dynamic state & AGY slices immediately load the new BOT.md and drop missing notice
    const l1 = await f.app.ledger();
    const bot1 = l1.data.bots.find((b) => b.id === "xiaocai")!;
    assert.ok(renderFrontDynamicState(f.app, l1, bot1).includes("初始背景。"));
    const slice1 = buildFrontStateSlices(f.app, l1, bot1).find((s) => s.key === "projectBriefs")!;
    assert.ok(slice1.content.includes("初始背景。") && !slice1.content.includes("缺少 BOT.md"));

    // 2. Update section via MCP
    const updateCall = await mcpRpc(session.mcpServer, "tools/call", {
      name: "project_bot_md",
      arguments: {
        action: "update_section",
        folder: assoc,
        section: "现状",
        content: "已上线验证。",
      },
    });
    assert.notEqual(updateCall.isError, true);
    const updatedJson = JSON.parse(updateCall.content![0]!.text);
    assert.ok(updatedJson.summary.includes("已更新") && updatedJson.summary.includes("## 现状"));

    // 3. Replace via MCP
    const replaceCall = await mcpRpc(session.mcpServer, "tools/call", {
      name: "project_bot_md",
      arguments: {
        action: "replace",
        folder: assoc,
        content: "# MCP 项目\n\n## 背景\n\n替换后背景。",
      },
    });
    assert.notEqual(replaceCall.isError, true);
    assert.ok(JSON.parse(replaceCall.content![0]!.text).summary.includes("已整体替换"));

    // 4. Reject unassociated path via MCP
    const badPathCall = await mcpRpc(session.mcpServer, "tools/call", {
      name: "project_bot_md",
      arguments: {
        action: "create",
        folder: other,
        content: "# 越界写入",
      },
    });
    assert.equal(badPathCall.isError, true);
    assert.ok(badPathCall.content![0]!.text.includes("非关联"));

    // 5. Reject non-BOT.md path via MCP
    const badFileCall = await mcpRpc(session.mcpServer, "tools/call", {
      name: "project_bot_md",
      arguments: {
        action: "replace",
        folder: assoc,
        path: "AGENTS.md",
        content: "# 误写 AGENTS",
      },
    });
    assert.equal(badFileCall.isError, true);
    assert.ok(badFileCall.content![0]!.text.includes("非 BOT.md"));

    // 6. Reject oversized content via MCP
    const overCapCall = await mcpRpc(session.mcpServer, "tools/call", {
      name: "project_bot_md",
      arguments: {
        action: "replace",
        folder: assoc,
        content: Array.from({ length: BOT_MD_MAX_LINES + 5 }, (_, i) => `row ${i + 1}`).join("\n"),
      },
    });
    assert.equal(overCapCall.isError, true);
    assert.ok(overCapCall.content![0]!.text.includes("超出篇幅上限"));
  } finally {
    revokeSession?.();
    await f.cleanup();
    await rm(assoc, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});
