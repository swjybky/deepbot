import { expect, open, test } from "nsh/test";
import type { LocalAgentStatus, ModelConfig, RouteRule, Routine, SkillEntry } from "../../../packages/agent/src/protocol";
import {
  applyRoutineSchedulePreset,
  createEmptyRoutineDraft,
  draftToRoutine,
  formatRoutineCompactCard,
  routineToDraft,
  validateRoutineDraft,
} from "../ui/features/bot-info/routine-draft";
import {
  canStepBotConcurrency,
  filterAndGroupBotSkills,
  folderDisplayName,
  MAX_BOT_CONCURRENT,
  stepBotConcurrency,
  summarizeAutomation,
  summarizeBotModel,
  summarizeBotSkills,
  summarizeInstructions,
} from "../ui/features/bot-info/config-model";

const commands = (app: { storage(): Record<string, string | undefined> }) =>
  JSON.parse(app.storage().commands ?? "[]") as { type: string; [key: string]: unknown }[];

test("config model handles concurrency bounds, instructions, model summary, skills grouping, and automation counts", () => {
  expect(canStepBotConcurrency(undefined)).toEqual({ value: 10, canDec: true, canInc: true });
  expect(canStepBotConcurrency(1)).toEqual({ value: 1, canDec: false, canInc: true });
  expect(canStepBotConcurrency(MAX_BOT_CONCURRENT)).toEqual({ value: MAX_BOT_CONCURRENT, canDec: true, canInc: false });
  expect(stepBotConcurrency(1, -1)).toBe(1);
  expect(stepBotConcurrency(1, 1)).toBe(2);
  expect(stepBotConcurrency(MAX_BOT_CONCURRENT, 1)).toBe(MAX_BOT_CONCURRENT);
  // Preserves downward step from legacy values above MAX_BOT_CONCURRENT.
  expect(stepBotConcurrency(25, -1)).toBe(24);

  expect(summarizeInstructions("")).toEqual({ preview: "", charCount: 0, empty: true });
  expect(summarizeInstructions("  第一段\n\n\n\n第二段  ")).toEqual({
    preview: "第一段\n\n第二段",
    charCount: 10,
    empty: false,
  });

  const modelConfigs: ModelConfig[] = [
    {
      id: "m1",
      name: "主力模型",
      provider: "openai",
      model: "gpt-5",
      api: "openai-responses",
      baseUrl: "",
      apiKeyEnv: "",
      useCodexAuth: false,
      hasApiKey: true,
    },
  ];
  const localAgents: LocalAgentStatus[] = [
    {
      id: "antigravity",
      name: "反重力",
      command: "agy",
      description: "Antigravity CLI",
      supported: true,
      installed: true,
      models: ["gemini-4-neon-high", "gemini-4-neon-medium"],
      unavailableModels: ["retired-x-high"],
      catalogDegraded: true,
      reason: "使用上次缓存",
    },
  ];
  expect(
    summarizeBotModel({ modelConfigId: "m1", modelConfigs, localAgents, thinkingLevel: "high" }),
  ).toEqual({
    engineLabel: "自定义模型",
    modelLabel: "主力模型",
    thinkingLabel: "高",
    unavailable: false,
    degraded: false,
  });
  expect(
    summarizeBotModel({
      modelConfigId: "m1",
      modelConfigs,
      localAgents,
      agentConfig: { agentId: "antigravity", model: "retired-x-high" },
    }),
  ).toMatchObject({
    engineLabel: "反重力",
    modelLabel: "Retired X（当前不可用）",
    thinkingLabel: "高",
    unavailable: true,
    degraded: true,
    agentId: "antigravity",
  });

  const skills: SkillEntry[] = [
    { id: "s1", name: "alpha", description: "代码检查", health: "ready", fileCount: 1, totalBytes: 100, updatedAt: 1 },
    { id: "s2", name: "beta", description: "文档排版", health: "ready", fileCount: 1, totalBytes: 100, updatedAt: 2 },
    { id: "s3", name: "gamma", description: "测试生成", health: "ready", fileCount: 1, totalBytes: 100, updatedAt: 3 },
    { id: "s4", name: "delta", description: "架构分析", health: "ready", fileCount: 1, totalBytes: 100, updatedAt: 4 },
    { id: "s5", name: "epsilon", description: "未启用技能", health: "ready", fileCount: 1, totalBytes: 100, updatedAt: 5 },
    { id: "bad1", name: "broken", description: "", health: "missing_skill_md", reason: "缺少 SKILL.md", fileCount: 1, totalBytes: 50, updatedAt: 6 },
  ];
  const summary = summarizeBotSkills(skills, ["s1", "s2", "s3", "s4", "bad1", "gone-id"]);
  expect(summary.enabledCount).toBe(4);
  expect(summary.totalCount).toBe(6);
  expect(summary.issueCount).toBe(2);
  expect(summary.enabledChips.map((s) => s.id)).toEqual(["s1", "s2", "s3"]);
  expect(summary.overflowCount).toBe(1);

  const grouped = filterAndGroupBotSkills(skills, ["s1", "s2", "bad1", "gone-id"], "");
  expect(grouped.issues.length).toBe(2);
  expect(grouped.enabled.length).toBe(2);
  expect(grouped.available.length).toBe(3);

  const filtered = filterAndGroupBotSkills(skills, ["s1", "s2"], "文档");
  expect(filtered.totalMatches).toBe(1);
  expect(filtered.enabled).toHaveLength(1);

  expect(folderDisplayName("/home/swj/project/deepbot/")).toBe("deepbot");

  const rules: RouteRule[] = [
    { id: "r1", botId: "b1", name: "A", enabled: true, confirmed: true, askFirst: false, match: { keywords: ["a"] }, assignee: "self" },
    { id: "r2", botId: "b1", name: "B", enabled: false, confirmed: true, askFirst: false, match: { keywords: ["b"] }, assignee: "self" },
    { id: "r3", botId: "b2", name: "C", enabled: true, confirmed: true, askFirst: false, match: { keywords: ["c"] }, assignee: "self" },
  ];
  const routines: Routine[] = [
    { id: "rt1", botId: "b1", name: "R1", prompt: "p", enabled: true, trigger: { kind: "schedule", nextRunAt: 1000 } },
    { id: "rt2", botId: "b1", name: "R2", prompt: "p", enabled: false, trigger: { kind: "schedule", nextRunAt: 2000 } },
    { id: "rt3", botId: "b1", name: "R3", prompt: "p", enabled: false, trigger: { kind: "work_done", workId: "w1" }, settlement: { at: 10, reason: "triggered" } },
  ];
  expect(summarizeAutomation(rules, routines, "b1")).toEqual({
    rulesTotal: 2,
    rulesEnabled: 1,
    routinesTotal: 3,
    routinesActive: 2,
    routinesEnabled: 1,
  });

  // Routine draft presets, validation, and compact card formatting.
  const now = new Date(2026, 11, 29, 10, 0, 0).getTime();
  const rtDraft = createEmptyRoutineDraft("b1", "rt-new", "w1", now);
  const daily = applyRoutineSchedulePreset(rtDraft, "daily-morning", now);
  expect(daily.repeat).toBe("daily");
  expect(daily.nextRunText).toBe("2026-12-30 09:00:00");
  const hourly = applyRoutineSchedulePreset(rtDraft, "hourly", now);
  expect(hourly.repeat).toBe("hourly");
  const validSchedule = validateRoutineDraft({ ...daily, name: "早报", prompt: "汇报" }, new Set(["w1"]), now);
  expect(validSchedule.valid).toBe(true);
  const built = draftToRoutine({ ...daily, name: "早报", prompt: "汇报" });
  expect(built.trigger).toMatchObject({ kind: "schedule", intervalMs: 86_400_000 });
  expect(routineToDraft(built, "w1", now).repeat).toBe("daily");
  expect(formatRoutineCompactCard(built, new Map())).toMatchObject({
    mode: "schedule",
    modeLabel: "定时",
    settled: false,
    canToggle: true,
  });
});

test("BotConfiguration renders 4 semantic groups, modals, concurrency stepper, native folder picker, and collaboration entries", async () => {
  const skills: SkillEntry[] = [
    { id: "alpha", name: "alpha", description: "代码评审", health: "ready", fileCount: 1, totalBytes: 120, updatedAt: 1 },
    { id: "beta", name: "beta", description: "接口文档", health: "ready", fileCount: 1, totalBytes: 120, updatedAt: 2 },
    { id: "gamma", name: "gamma", description: "回归测试", health: "ready", fileCount: 1, totalBytes: 120, updatedAt: 3 },
    { id: "delta", name: "delta", description: "性能剖析", health: "ready", fileCount: 1, totalBytes: 120, updatedAt: 4 },
    { id: "unused", name: "unused", description: "备用工具", health: "ready", fileCount: 1, totalBytes: 120, updatedAt: 5 },
  ];

  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 900,
    platform: "linux",
    host: {
      params: {
        botConfiguration: true,
        skills,
        botSkillIds: { xiaocai: ["alpha", "beta", "gamma", "delta"] },
        pickedFolder: "/tmp/picked-project",
      },
    },
  });

  // 4 semantic groups exist and inline avatar editor is removed from side panel.
  await app.waitFor("id:bot-configuration");
  expect(app.shows("id:bot-config-group-identity")).toBe(true);
  expect(app.shows("id:bot-config-group-execution")).toBe(true);
  expect(app.shows("id:bot-config-group-capabilities")).toBe(true);
  expect(app.shows("id:bot-config-group-automation-collab")).toBe(true);
  expect(app.shows("id:bot-config-avatar-editor")).toBe(false);
  expect(app.shows("id:bot-config-color-dot")).toBe(true);

  // Group 1: Avatar studio modal opens and updates color.
  await app.press("id:bot-config-avatar-open");
  await app.waitFor("id:bot-avatar-modal");
  await app.waitFor("id:bot-config-avatar-editor");
  await app.press("id:bot-config-avatar-color-purple");
  await app.press("id:bot-avatar-done");
  await app.waitFor("id:bot-avatar-modal", { state: "gone" });
  expect(commands(app).filter((c) => c.type === "bot.upsert").at(-1)).toMatchObject({
    bot: { id: "xiaocai" },
  });

  // Group 1: Multiline instructions modal updates summary & character count.
  await app.press("id:bot-config-instructions");
  await app.waitFor("id:bot-instructions-modal");
  await app.clear("id:bot-config-instructions-input");
  await app.type("id:bot-config-instructions-input", "第一行职责\n第二行规范");
  expect(app.shows("id:bot-instructions-modal >> text:11 字")).toBe(true);
  await app.press("id:bot-config-instructions-save");
  await app.waitFor("id:bot-instructions-modal", { state: "gone" });
  expect(app.shows("id:bot-config-instructions >> text:11 字")).toBe(true);
  expect(commands(app).filter((c) => c.type === "bot.upsert").at(-1)).toMatchObject({
    bot: { id: "xiaocai", instructions: "第一行职责\n第二行规范" },
  });

  // Group 2: Concurrency stepper increments and decrements cleanly.
  expect(app.shows("id:bot-config-max-concurrent >> text:10")).toBe(true);
  await app.press("id:bot-config-max-concurrent-inc");
  expect(commands(app).filter((c) => c.type === "bot.upsert").at(-1)).toMatchObject({
    bot: { id: "xiaocai", maxConcurrent: 11 },
  });
  await app.press("id:bot-config-max-concurrent-dec");
  expect(commands(app).filter((c) => c.type === "bot.upsert").at(-1)).toMatchObject({
    bot: { id: "xiaocai", maxConcurrent: 10 },
  });

  // Group 3: Skills summary shows count + 3 chips + overflow badge, modal supports search and category groups.
  expect(app.shows("id:bot-config-skills-count >> text:4/5")).toBe(true);
  expect(app.shows("id:bot-config-skills-overflow >> text:+1")).toBe(true);
  await app.press("id:bot-config-skills");
  await app.waitFor("id:bot-skills-modal");
  expect(app.shows("id:bot-skills-group-enabled")).toBe(true);
  expect(app.shows("id:bot-skills-group-available")).toBe(true);
  await app.type("id:bot-skills-search", "备用");
  expect(app.shows("id:bot-skill-switch-unused")).toBe(true);
  expect(app.shows("id:bot-skill-switch-alpha")).toBe(false);
  await app.press("id:bot-skills-search-clear");
  expect(app.shows("id:bot-skill-switch-alpha")).toBe(true);
  await app.press("id:bot-skills-done");
  await app.waitFor("id:bot-skills-modal", { state: "gone" });

  // Group 3: Native folder picker adds project folder while keeping read-only system dirs and manual input.
  expect(app.shows("id:bot-config-system-folders >> text:只读")).toBe(true);
  await app.press("id:bot-folder-pick");
  await app.waitFor("id:bot-folder-remove-/tmp/picked-project");
  expect(commands(app).filter((c) => c.type === "bot.upsert").at(-1)).toMatchObject({
    bot: { id: "xiaocai", folders: ["/tmp/deepbot-project", "/tmp/picked-project"] },
  });

  // Group 4: Sidebar rule & routine summary cards, inline quick toggles, and workbenches.
  await app.press("id:bot-config-rules-new");
  await app.waitFor("id:rule-workbench");
  await app.type("id:rule-name", "侧栏直达规矩");
  await app.type("id:rule-keywords", "前端");
  await app.press("id:rule-keyword-add");
  await app.waitFor("id:rule-keyword-chip-前端");
  await app.press("id:rule-editor-save");
  const createdRuleId = (commands(app).filter((c) => c.type === "rule.upsert").at(-1)?.rule as RouteRule).id;
  await app.press("id:bot-configuration-dialog >> label:关闭");
  await app.waitFor("id:bot-configuration-dialog", { state: "gone" });
  await app.waitFor(`id:bot-config-rule-row-${createdRuleId}`);
  await app.press(`id:bot-config-rule-toggle-${createdRuleId}`);
  expect(commands(app).filter((c) => c.type === "rule.upsert").at(-1)).toMatchObject({
    rule: { id: createdRuleId, enabled: false },
  });

  await app.press("id:bot-config-routines-new");
  await app.waitFor("id:bot-config-routines-editor");
  await app.press("id:routine-preset-hourly");
  await app.type("id:routine-name", "侧栏直达例行");
  await app.type("id:routine-prompt", "每小时巡检");
  await app.press("id:routine-save");
  const createdRoutineId = (commands(app).filter((c) => c.type === "routine.upsert").at(-1)?.routine as Routine).id;
  await app.press("id:bot-configuration-dialog >> label:关闭");
  await app.waitFor("id:bot-configuration-dialog", { state: "gone" });
  await app.waitFor(`id:bot-config-routine-row-${createdRoutineId}`);
  await app.press(`id:bot-config-routine-toggle-${createdRoutineId}`);
  expect(commands(app).filter((c) => c.type === "routine.upsert").at(-1)).toMatchObject({
    routine: { id: createdRoutineId, enabled: false },
  });

  await app.press("id:bot-config-team");
  await app.waitFor("id:team-dialog");
  await app.press("id:team-dialog >> label:关闭");
  await app.waitFor("id:team-dialog", { state: "gone" });

  await app.press("id:bot-config-share");
  await app.waitFor("id:share-bot");
  await app.press("id:share-bot >> label:关闭");
  await app.waitFor("id:share-bot", { state: "gone" });

  await app.press("id:bot-config-approval");
  await app.waitFor("id:feedback-info >> text:/权限代批/");

  // Narrow (240px) and wide (420px+) widths keep all 4 groups usable.
  await app.drag("id:column-divider-1", { x: 80, y: 0 });
  await app.wait(100);
  expect(app.shows("id:bot-config-name")).toBe(true);
  expect(app.shows("id:bot-config-model-summary")).toBe(true);
  expect(app.shows("id:bot-config-max-concurrent")).toBe(true);

  await app.drag("id:column-divider-1", { x: -180, y: 0 });
  await app.wait(100);
  expect(app.shows("id:bot-config-skills")).toBe(true);
  expect(app.shows("id:bot-config-approval")).toBe(true);
});
