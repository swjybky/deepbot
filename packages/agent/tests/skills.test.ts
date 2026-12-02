import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type {
  Api,
  AssistantMessage,
  Message as ModelMessage,
  Model,
  StreamOptions,
  ToolCall,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { AgentMessage } from "../src/protocol.ts";
import { DeepBotApp } from "../src/runtime/app.ts";
import { SkillError, skillsDirectory } from "../src/runtime/skills.ts";
import { decodeHostMessage, isAgentMessage } from "../src/wire.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function eventually(check: () => unknown | Promise<unknown>, label: string, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let error: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (e) {
      error = e;
    }
    await sleep(15);
  }
  throw new Error(`Timeout: ${label}${error ? ` (${String(error)})` : ""}`);
}

const content = (m: ModelMessage | undefined) =>
  !m ? "" : typeof m.content === "string" ? m.content : m.content.filter((x) => x.type === "text").map((x) => x.text).join("");

const activeStateSection = (messages: ModelMessage[]) => {
  let value = "";
  for (const m of messages) {
    if (m.role === "system" && m.sections && "deepbot_state" in m.sections) {
      value = m.sections.deepbot_state ?? "";
    }
  }
  return value;
};

const text = (value: string): AssistantMessage["content"] => [{ type: "text", text: value }];
const call = (name: string, args: ToolCall["arguments"] = {}): AssistantMessage["content"] => [
  { type: "toolCall", id: `call-${Math.random().toString(36).slice(2)}`, name, arguments: args },
];

type Script = (
  messages: ModelMessage[],
  signal?: AbortSignal,
) => AssistantMessage["content"] | Promise<AssistantMessage["content"]>;

function mockModels(script: Script) {
  const calls: { messages: ModelMessage[] }[] = [];
  const model: Model<Api> = {
    id: "test-model",
    name: "Deterministic skill test model",
    api: "test",
    provider: "test",
    baseUrl: "http://test.invalid",
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 1000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const stream = (_model: Model<Api>, context: TranscriptContext, options?: StreamOptions) => {
    const events = new AssistantMessageEventStream();
    const messages = structuredClone(context.messages);
    calls.push({ messages });
    const result: AssistantMessage = {
      role: "assistant",
      content: [],
      api: "test",
      provider: "test",
      model: "test-model",
      stopReason: "stop",
      timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    queueMicrotask(async () => {
      events.push({ type: "start", partial: result });
      try {
        const out = await script(messages, options?.signal);
        result.content = out;
        if (options?.signal?.aborted) throw new Error("aborted");
        const reason = result.content.some((c) => c.type === "toolCall") ? "toolUse" : "stop";
        result.stopReason = reason;
        events.push({ type: "done", reason, message: result });
      } catch (e) {
        result.stopReason = options?.signal?.aborted ? "aborted" : "error";
        result.errorMessage = String(e);
        events.push({ type: "error", reason: result.stopReason, error: result });
      }
    });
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
          login: async () => ({ type: "api_key", key: "test" }),
          resolve: async () => ({ auth: { apiKey: "test" } }),
        },
      },
    }),
  );
  return { models, calls };
}

async function createSkillFixture(script?: Script) {
  const dataDir = await mkdtemp(join(tmpdir(), "deepbot-skill-data-"));
  const workDir = await mkdtemp(join(tmpdir(), "deepbot-skill-src-"));
  const mock = mockModels(
    script ??
      ((messages) => {
        const last = messages.filter((m) => m.role !== "system").at(-1);
        if (last?.role === "toolResult") return text(`TOOL_RESULT:${content(last)}`);
        return text("ok");
      }),
  );
  const events: AgentMessage[] = [];
  const app = await DeepBotApp.open({
    dataDir,
    models: mock.models,
    provider: "test",
    modelId: "test-model",
    storage: new MemoryStorage(),
    debounceMs: 10,
    tickMs: 20,
    emit: (e) => events.push(e),
  });
  return {
    dataDir,
    workDir,
    app,
    mock,
    events,
    cleanup: async () => {
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
      await rm(workDir, { recursive: true, force: true });
    },
  };
}

async function writeSkillPack(
  dir: string,
  options: {
    name?: string;
    description?: string;
    body?: string;
    rawSkillMd?: string;
    skipSkillMd?: boolean;
    companions?: Record<string, string>;
  } = {},
) {
  await mkdir(dir, { recursive: true });
  if (!options.skipSkillMd) {
    const md =
      options.rawSkillMd ??
      `---\nname: ${options.name ?? "demo-skill"}\ndescription: ${options.description ?? "用于测试的示例技能"}\n---\n${options.body ?? "# Demo\nLine 2\nLine 3\n"}`;
    await writeFile(join(dir, "SKILL.md"), md, "utf8");
  }
  for (const [rel, body] of Object.entries(options.companions ?? {})) {
    const full = join(dir, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, body, "utf8");
  }
}

test("wire validation accepts skill commands and snapshot fields and rejects malformed payloads", () => {
  assert.equal(decodeHostMessage({ type: "skill.refresh", requestId: "r1" }).type, "skill.refresh");
  assert.equal(
    decodeHostMessage({
      type: "skill.import",
      requestId: "r2",
      sourcePath: "/tmp/my-skill",
      conflict: "rename",
      botIds: ["xiaocai"],
      allowNewBots: true,
    }).type,
    "skill.import",
  );
  assert.equal(decodeHostMessage({ type: "skill.delete", requestId: "r3", skillId: "my-skill" }).type, "skill.delete");
  assert.equal(
    decodeHostMessage({
      type: "skill.access.update",
      requestId: "r4",
      skillId: "my-skill",
      botIds: ["xiaocai"],
      allowNewBots: false,
    }).type,
    "skill.access.update",
  );
  assert.equal(
    decodeHostMessage({ type: "bot.skill.set", requestId: "r5", botId: "xiaocai", skillId: "my-skill", enabled: true }).type,
    "bot.skill.set",
  );
  assert.throws(
    () => decodeHostMessage({ type: "skill.import", requestId: "r6", sourcePath: "/tmp/x", conflict: "merge" }),
    /协议命令参数无效/,
  );
  assert.throws(
    () => decodeHostMessage({ type: "bot.skill.set", requestId: "r7", botId: "xiaocai", skillId: "my-skill", enabled: "yes" }),
    /协议命令参数无效/,
  );
});

test("shared skill import validates format, blocks symlinks and self-containment, handles conflicts, and replays idempotently", async () => {
  const f = await createSkillFixture();
  try {
    // Initial snapshot exposes skills & skillsFolder and passes wire guard
    const bootSnap = f.events.find((e) => e.type === "snapshot");
    assert.ok(bootSnap && bootSnap.type === "snapshot");
    assert.equal(isAgentMessage(bootSnap), true);
    assert.equal(bootSnap.snapshot.skillsFolder, skillsDirectory(f.dataDir));
    assert.deepEqual(bootSnap.snapshot.skills, []);

    // 1. Valid skill with companion resources imports cleanly
    const validSrc = join(f.workDir, "release-notes");
    await writeSkillPack(validSrc, {
      name: "release-notes",
      description: "整理版本发布说明",
      body: "SKILL_BODY_V1\n步骤一：收集变更\n步骤二：按模块分组\n",
      companions: {
        "references/template.md": "TEMPLATE_LINE_1\nTEMPLATE_LINE_2\n",
        "scripts/format.sh": "#!/bin/sh\necho ok\n",
      },
    });
    await f.app.command({
      type: "skill.import",
      requestId: "imp-1",
      sourcePath: validSrc,
      botIds: ["xiaocai"],
      allowNewBots: true,
    });
    const afterImport = f.events.findLast((e) => e.type === "snapshot");
    assert.ok(afterImport && afterImport.type === "snapshot");
    assert.equal(isAgentMessage(afterImport), true);
    assert.equal(afterImport.snapshot.skills?.length, 1);
    const imported = afterImport.snapshot.skills![0]!;
    assert.equal(imported.id, "release-notes");
    assert.equal(imported.name, "release-notes");
    assert.equal(imported.description, "整理版本发布说明");
    assert.equal(imported.health, "ready");
    assert.equal(imported.fileCount, 3);
    assert.ok(imported.totalBytes > 0);
    assert.deepEqual((await f.app.ledger()).data.bots.find((b) => b.id === "xiaocai")?.skillIds, ["release-notes"]);
    assert.deepEqual((await f.app.ledger()).data.settings.defaultSkillIds, ["release-notes"]);

    // 2. Idempotent replay with same requestId succeeds without SKILL_CONFLICT
    await f.app.command({
      type: "skill.import",
      requestId: "imp-1",
      sourcePath: validSrc,
      botIds: ["xiaocai"],
      allowNewBots: true,
    });
    assert.equal(f.app.skills.entries().length, 1);

    // Different payload on same requestId is rejected
    await assert.rejects(
      f.app.command({ type: "skill.import", requestId: "imp-1", sourcePath: validSrc, conflict: "rename" }),
      /requestId 已被其他内容使用/,
    );

    // 3. Duplicate import with default conflict="reject" throws SKILL_CONFLICT
    await assert.rejects(
      f.app.command({ type: "skill.import", requestId: "imp-conflict", sourcePath: validSrc }),
      (err: unknown) => err instanceof SkillError && err.code === "SKILL_CONFLICT",
    );

    // 4. Overwrite replaces existing skill atomically
    await writeSkillPack(validSrc, {
      name: "release-notes",
      description: "整理版本发布说明 V2",
      body: "SKILL_BODY_V2\n",
    });
    await f.app.command({
      type: "skill.import",
      requestId: "imp-overwrite",
      sourcePath: validSrc,
      conflict: "overwrite",
    });
    assert.equal(f.app.skills.get("release-notes")?.description, "整理版本发布说明 V2");
    assert.match(await readFile(join(f.app.skills.root, "release-notes", "SKILL.md"), "utf8"), /SKILL_BODY_V2/);

    // 5. Rename allocates release-notes-2 with distinguishable name
    await f.app.command({
      type: "skill.import",
      requestId: "imp-rename",
      sourcePath: validSrc,
      conflict: "rename",
    });
    const renamed = f.app.skills.get("release-notes-2");
    assert.ok(renamed && renamed.health === "ready");
    assert.equal(renamed.name, "release-notes-2");

    // 6. Root symlink pointing to valid dir is allowed
    const symRootSrc = join(f.workDir, "linked-skill-target");
    await writeSkillPack(symRootSrc, { name: "linked-ok", description: "通过根软链导入" });
    const symRoot = join(f.workDir, "linked-skill-entry");
    await symlink(symRootSrc, symRoot);
    await f.app.command({ type: "skill.import", requestId: "imp-symroot", sourcePath: symRoot });
    assert.equal(f.app.skills.get("linked-ok")?.health, "ready");

    // 7. Invalid packs are rejected cleanly
    const missingMd = join(f.workDir, "missing-md");
    await writeSkillPack(missingMd, { skipSkillMd: true, companions: { "README.md": "hi" } });
    await assert.rejects(
      f.app.command({ type: "skill.import", requestId: "imp-missing", sourcePath: missingMd }),
      /缺少 SKILL\.md/,
    );

    const brokenFm = join(f.workDir, "broken-fm");
    await writeSkillPack(brokenFm, { rawSkillMd: "---\nname: broken\ndescription: unclosed\n" });
    await assert.rejects(
      f.app.command({ type: "skill.import", requestId: "imp-broken-fm", sourcePath: brokenFm }),
      /frontmatter 未闭合/,
    );

    const noDesc = join(f.workDir, "no-desc");
    await writeSkillPack(noDesc, { rawSkillMd: "# Only Heading\n```txt\ncode only\n```\n" });
    await assert.rejects(
      f.app.command({ type: "skill.import", requestId: "imp-nodesc", sourcePath: noDesc }),
      /缺少有效的技能描述/,
    );

    // 8. Internal symlink is rejected
    const internalSym = join(f.workDir, "internal-sym");
    await writeSkillPack(internalSym, { name: "internal-sym", description: "含内部软链" });
    await symlink("/etc/hosts", join(internalSym, "leak.txt"));
    await assert.rejects(
      f.app.command({ type: "skill.import", requestId: "imp-internalsym", sourcePath: internalSym }),
      /不允许包含符号链接/,
    );

    // 9. Self-containment and dangerous roots are rejected
    for (const [idx, badPath] of [
      f.app.skills.root,
      join(f.app.skills.root, "release-notes"),
      f.dataDir,
      homedir(),
      "/",
    ].entries()) {
      await assert.rejects(
        f.app.command({ type: "skill.import", requestId: `imp-badroot-${idx}`, sourcePath: badPath }),
        /不能/,
      );
    }
  } finally {
    await f.cleanup();
  }
});

test("per-Bot skill isolation, skill_read companion/directory reading, and independence from files permission", async () => {
  const f = await createSkillFixture((messages) => {
    const last = messages.filter((m) => m.role !== "system").at(-1);
    const prompt = content(messages.filter((m) => m.role === "user").at(-1));
    if (last?.role === "toolResult") {
      return text(`RESULT:${content(last)}`);
    }
    if (prompt.includes("READ_SKILL_MD")) {
      return call("skill_read", { skillId: "sql-audit" });
    }
    if (prompt.includes("READ_COMPANION")) {
      return call("skill_read", { skillId: "sql-audit", path: "references/rules.md", startLine: 2, maxLines: 2 });
    }
    if (prompt.includes("LIST_SKILL_DIR")) {
      return call("skill_read", { skillId: "sql-audit", path: "." });
    }
    if (prompt.includes("TRY_TRAVERSAL")) {
      return call("skill_read", { skillId: "sql-audit", path: "../other/SKILL.md" });
    }
    if (prompt.includes("TRY_READ_FILE_SKILLS")) {
      return call("read_file", { path: join(f.dataDir, "skills", "sql-audit", "SKILL.md") });
    }
    return text("PLAIN_OK");
  });

  try {
    // Create second Bot B ("beta")
    await f.app.command({
      type: "bot.upsert",
      requestId: "create-beta",
      bot: { id: "beta", name: "贝塔" },
    });

    // Import skill and enable ONLY for Bot A ("xiaocai")
    const skillSrc = join(f.workDir, "sql-audit");
    await writeSkillPack(skillSrc, {
      name: "sql-audit",
      description: "检查 SQL 迁移安全性",
      body: "# SQL Audit\nRULE_SECRET_TOKEN\nAlways check locks.\n",
      companions: {
        "references/rules.md": "R1: no drop table\nR2: check index lock\nR3: verify rollback\nR4: tail\n",
      },
    });
    await f.app.command({
      type: "skill.import",
      requestId: "imp-sql",
      sourcePath: skillSrc,
      botIds: ["xiaocai"],
      allowNewBots: false,
    });

    // 1. Bot A reads SKILL.md -> sees dynamic state summary (no host path!) + gets SKILL.md & companionFiles
    await f.app.command({
      type: "message.send",
      requestId: "a-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "READ_SKILL_MD",
    });
    await eventually(
      async () => (await f.app.ledger()).data.messages.some((m) => m.threadId === "dm:xiaocai" && m.author.kind === "bot" && m.text.includes("RULE_SECRET_TOKEN")),
      "Bot A reads SKILL.md via skill_read",
    );
    const botAReq = f.mock.calls[0]!.messages;
    const botAState = activeStateSection(botAReq);
    assert.ok(botAState.includes('"id":"sql-audit"') && botAState.includes("检查 SQL 迁移安全性"));
    assert.ok(!botAState.includes(f.dataDir), "dynamic state must not leak host filesystem paths");
    const botAReply1 = (await f.app.ledger()).data.messages.findLast((m) => m.threadId === "dm:xiaocai" && m.author.kind === "bot")!.text;
    assert.ok(botAReply1.includes("references/rules.md"), "SKILL.md read includes companionFiles");

    // 2. Bot A reads companion file with line slice and lists skill root directory
    await f.app.command({
      type: "message.send",
      requestId: "a-2",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "READ_COMPANION",
    });
    await eventually(
      async () => (await f.app.ledger()).data.messages.some((m) => m.threadId === "dm:xiaocai" && m.author.kind === "bot" && m.text.includes("R2: check index lock")),
      "Bot A reads companion file slice",
    );
    const botAReply2 = (await f.app.ledger()).data.messages.findLast((m) => m.threadId === "dm:xiaocai" && m.author.kind === "bot")!.text;
    assert.ok(botAReply2.includes("R3: verify rollback") && !botAReply2.includes("R1: no drop table") && !botAReply2.includes("R4: tail"));

    await f.app.command({
      type: "message.send",
      requestId: "a-3",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "LIST_SKILL_DIR",
    });
    await eventually(
      async () => (await f.app.ledger()).data.messages.some((m) => m.threadId === "dm:xiaocai" && m.author.kind === "bot" && m.text.includes('"kind":"directory"')),
      "Bot A lists skill directory",
    );

    // 3. Traversal attempt is rejected
    await f.app.command({
      type: "message.send",
      requestId: "a-4",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "TRY_TRAVERSAL",
    });
    await eventually(
      async () => (await f.app.ledger()).data.messages.some((m) => m.threadId === "dm:xiaocai" && m.author.kind === "bot" && m.text.includes("非法路径段")),
      "path traversal is blocked",
    );

    // 4. Bot B does NOT have the skill in its dynamic state and skill_read is hard-rejected
    const callsBeforeB = f.mock.calls.length;
    await f.app.command({
      type: "message.send",
      requestId: "b-1",
      botId: "beta",
      threadId: "dm:beta",
      text: "READ_SKILL_MD",
    });
    await eventually(
      async () => (await f.app.ledger()).data.messages.some((m) => m.threadId === "dm:beta" && m.author.kind === "bot" && m.text.includes("未对当前 Bot 启用")),
      "Bot B is denied skill_read",
    );
    const botBState = activeStateSection(f.mock.calls[callsBeforeB]!.messages);
    assert.ok(!botBState.includes("sql-audit"), "Bot B dynamic state does not list disabled skill");

    // 5. Even with permissions.files === true, read_file cannot access skills/
    await f.app.command({
      type: "message.send",
      requestId: "a-readfile-on",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "TRY_READ_FILE_SKILLS",
    });
    await eventually(
      async () => (await f.app.ledger()).data.messages.some((m) => m.threadId === "dm:xiaocai" && m.author.kind === "bot" && m.text.includes("路径不在")),
      "read_file cannot access skills folder",
    );

    // 6. Disable permissions.files -> Bot A can STILL call skill_read, while read_file is blocked
    await f.app.command({
      type: "settings.update",
      requestId: "files-off",
      settings: { permissions: { files: false, browser: true, confirmPublish: true, deleteFiles: false } },
    });
    const msgCountBeforeOff = (await f.app.ledger()).data.messages.length;
    await f.app.command({
      type: "message.send",
      requestId: "a-skill-files-off",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "READ_SKILL_MD",
    });
    await eventually(
      async () => (await f.app.ledger()).data.messages.slice(msgCountBeforeOff).some((m) => m.author.kind === "bot" && m.text.includes("RULE_SECRET_TOKEN")),
      "skill_read still works when permissions.files is false",
    );

    const msgCountBeforeBlocked = (await f.app.ledger()).data.messages.length;
    await f.app.command({
      type: "message.send",
      requestId: "a-readfile-off",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "TRY_READ_FILE_SKILLS",
    });
    await eventually(
      async () => (await f.app.ledger()).data.messages.slice(msgCountBeforeBlocked).some((m) => m.author.kind === "bot" && m.text.includes("权限已关闭")),
      "read_file is blocked when permissions.files is false",
    );
  } finally {
    await f.cleanup();
  }
});

test("skill deletion, external removal/corruption fallback, defaultSkillIds inheritance, and access update", async () => {
  const f = await createSkillFixture((messages) => {
    const last = messages.filter((m) => m.role !== "system").at(-1);
    const prompt = content(messages.filter((m) => m.role === "user").at(-1));
    if (last?.role === "toolResult") return text(`RES:${content(last)}`);
    if (prompt.includes("READ_ALPHA")) return call("skill_read", { skillId: "alpha" });
    if (prompt.includes("READ_BETA")) return call("skill_read", { skillId: "beta-skill" });
    return text("OK");
  });

  try {
    const srcAlpha = join(f.workDir, "alpha");
    const srcBeta = join(f.workDir, "beta-skill");
    await writeSkillPack(srcAlpha, { name: "alpha", description: "阿尔法技能", body: "ALPHA_BODY\n" });
    await writeSkillPack(srcBeta, { name: "beta-skill", description: "贝塔技能", body: "BETA_BODY\n" });

    await f.app.command({ type: "skill.import", requestId: "imp-a", sourcePath: srcAlpha });
    await f.app.command({ type: "skill.import", requestId: "imp-b", sourcePath: srcBeta });

    // Set defaultSkillIds and existing bot access via skill.access.update
    await f.app.command({
      type: "skill.access.update",
      requestId: "acc-a",
      skillId: "alpha",
      botIds: ["xiaocai"],
      allowNewBots: true,
    });
    await f.app.command({
      type: "skill.access.update",
      requestId: "acc-b",
      skillId: "beta-skill",
      botIds: ["xiaocai"],
      allowNewBots: false,
    });

    // New Bot inherits defaultSkillIds ("alpha") without touching existing Bot's skills
    await f.app.command({
      type: "bot.upsert",
      requestId: "new-bot",
      bot: { id: "gamma", name: "伽马" },
    });
    const afterNew = (await f.app.ledger()).data;
    assert.deepEqual(afterNew.bots.find((b) => b.id === "gamma")?.skillIds, ["alpha"]);
    assert.deepEqual(afterNew.bots.find((b) => b.id === "xiaocai")?.skillIds, ["alpha", "beta-skill"]);

    // Updating existing Bot without skillIds preserves existing skillIds
    await f.app.command({
      type: "bot.upsert",
      requestId: "rename-gamma",
      bot: { id: "gamma", name: "伽马改名" },
    });
    assert.deepEqual((await f.app.ledger()).data.bots.find((b) => b.id === "gamma")?.skillIds, ["alpha"]);

    // 1. UI skill.delete removes disk dir, Bot refs, and defaultSkillIds
    await f.app.command({ type: "skill.delete", requestId: "del-alpha", skillId: "alpha" });
    assert.equal(f.app.skills.get("alpha"), undefined);
    const afterDelete = (await f.app.ledger()).data;
    assert.equal(afterDelete.bots.find((b) => b.id === "xiaocai")?.skillIds?.includes("alpha"), false);
    assert.equal(afterDelete.bots.find((b) => b.id === "gamma")?.skillIds, undefined);
    assert.equal(afterDelete.settings.defaultSkillIds, undefined);

    // Deleted skill cannot be enabled again
    await assert.rejects(
      f.app.command({ type: "bot.skill.set", requestId: "en-deleted", botId: "xiaocai", skillId: "alpha", enabled: true }),
      /技能不存在/,
    );

    // 2. External corruption of beta-skill's SKILL.md: dynamic prompt excludes it, skill_read rejects,
    //    but bot.skillIds retains stale ref until bot.skill.set(..., false) removes it
    await writeFile(join(f.app.skills.root, "beta-skill", "SKILL.md"), "---\nname: broken\n", "utf8");
    const callsBeforeCorrupt = f.mock.calls.length;
    const msgsBeforeCorrupt = (await f.app.ledger()).data.messages.length;
    await f.app.command({
      type: "message.send",
      requestId: "try-corrupt",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "READ_BETA",
    });
    await eventually(
      async () => (await f.app.ledger()).data.messages.slice(msgsBeforeCorrupt).some((m) => m.author.kind === "bot" && m.text.includes("frontmatter 未闭合")),
      "corrupted skill is rejected by skill_read",
    );
    const corruptState = activeStateSection(f.mock.calls[callsBeforeCorrupt]!.messages);
    assert.ok(!corruptState.includes("beta-skill"), "corrupted skill is omitted from dynamic prompt");
    assert.deepEqual((await f.app.ledger()).data.bots.find((b) => b.id === "xiaocai")?.skillIds, ["beta-skill"]);

    // External manual deletion of beta-skill directory: still refuses load, still allows bot.skill.set(..., false)
    await rm(join(f.app.skills.root, "beta-skill"), { recursive: true, force: true });
    await f.app.command({ type: "skill.refresh", requestId: "ref-1" });
    assert.equal(f.app.skills.get("beta-skill"), undefined);
    assert.deepEqual((await f.app.ledger()).data.bots.find((b) => b.id === "xiaocai")?.skillIds, ["beta-skill"]);

    await f.app.command({
      type: "bot.skill.set",
      requestId: "clean-stale",
      botId: "xiaocai",
      skillId: "beta-skill",
      enabled: false,
    });
    assert.equal((await f.app.ledger()).data.bots.find((b) => b.id === "xiaocai")?.skillIds, undefined);
  } finally {
    await f.cleanup();
  }
});
