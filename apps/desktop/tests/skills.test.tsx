import { expect, open, test } from "nsh/test";

const sampleSkills = [
  {
    id: "verify-demo",
    name: "verify-demo",
    description: "用于验证对话层技能按 Bot 启停加载的样例技能",
    health: "ready",
    fileCount: 2,
    totalBytes: 1536,
    updatedAt: 100,
  },
  {
    id: "broken-missing",
    name: "broken-missing",
    description: "",
    health: "missing_skill_md",
    reason: "缺少 SKILL.md",
    fileCount: 1,
    totalBytes: 128,
    updatedAt: 101,
  },
  {
    id: "broken-invalid",
    name: "broken-invalid",
    description: "",
    health: "invalid",
    reason: "YAML frontmatter 缺少 name",
    fileCount: 1,
    totalBytes: 256,
    updatedAt: 102,
  },
];

const readCommands = (app: { storage(): Record<string, string | undefined> }) =>
  JSON.parse(app.storage().commands ?? "[]") as { type: string; [key: string]: unknown }[];

test("skills settings lists ready and unhealthy skills, refreshes, and hides guest bots from access count", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 800,
    platform: "linux",
    host: {
      params: {
        skillsPage: true,
        skills: sampleSkills,
        skillsFolder: "/tmp/deepbot-data/skills",
        botSkillIds: { xiaocai: ["verify-demo"], "guest-bot": ["verify-demo"] },
        guestBot: true,
      },
    },
  });

  await app.waitFor("id:skill-settings");
  expect(app.shows("id:skills-folder")).toBe(true);
  expect(app.shows("text:共享目录：/tmp/deepbot-data/skills")).toBe(true);
  expect(app.shows("id:skills-summary")).toBe(true);
  expect(app.shows("text:共 3 个技能 · 1 个可用")).toBe(true);

  expect(app.shows("id:skill-verify-demo >> text:可用")).toBe(true);
  expect(app.shows("id:skill-verify-demo >> id:skill-bot-access >> text:1 个")).toBe(true);
  expect(app.shows("id:skill-verify-demo >> text:2 个 · 1.5 KB")).toBe(true);

  expect(app.shows("id:skill-broken-missing >> text:缺 SKILL.md")).toBe(true);
  expect(app.shows("id:skill-broken-missing >> text:缺少 SKILL.md")).toBe(true);
  expect(app.shows("id:skill-broken-missing >> id:skill-bot-access >> text:未启用")).toBe(true);

  expect(app.shows("id:skill-broken-invalid >> text:格式无效")).toBe(true);
  expect(app.shows("id:skill-broken-invalid >> text:YAML frontmatter 缺少 name")).toBe(true);

  await app.press("id:skills-refresh");
  await app.wait(100);
  expect(readCommands(app).some((cmd) => cmd.type === "skill.refresh")).toBe(true);
});

test("skills import uses folder picker, sends skill.import, and handles SKILL_CONFLICT rename and overwrite", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 800,
    platform: "linux",
    host: {
      params: {
        skillsPage: true,
        skills: [],
        pickedFolder: "/tmp/source-skills/verify-demo",
      },
    },
  });

  await app.waitFor("id:skill-add >> text:暂无技能");
  await app.press("id:skill-add");
  await app.waitFor("id:skill-import-view");

  await app.press("id:skill-import-browse");
  await app.wait(100);
  expect(app.value("id:skill-import-path")).toBe("/tmp/source-skills/verify-demo");

  await app.press("id:skill-import-bots");
  await app.press("label:小菜");
  await app.press("id:skill-import-bots-done");
  await app.press("id:skill-import-allow-new");
  await app.press("id:skill-import-submit");

  await app.waitFor("id:feedback-success >> text:/技能已导入/");
  await app.waitFor("id:skill-verify-demo");

  const firstImport = readCommands(app).filter((cmd) => cmd.type === "skill.import");
  expect(firstImport).toHaveLength(1);
  expect(firstImport[0]).toMatchObject({
    type: "skill.import",
    sourcePath: "/tmp/source-skills/verify-demo",
    botIds: ["xiaocai"],
    allowNewBots: true,
  });

  // Re-import same folder -> SKILL_CONFLICT -> choose rename
  await app.press("id:skill-add");
  await app.waitFor("id:skill-import-view");
  await app.press("id:skill-import-browse");
  await app.wait(100);
  app.onDialog(() => "重命名保留");
  await app.press("id:skill-import-submit");

  await app.waitFor("id:skill-verify-demo-2");
  expect(app.dialogs().at(-1)).toMatchObject({ title: "技能已存在" });
  expect(app.shows("id:feedback-error")).toBe(false);

  // Re-import same folder -> SKILL_CONFLICT -> choose overwrite
  await app.press("id:skill-add");
  await app.waitFor("id:skill-import-view");
  await app.press("id:skill-import-browse");
  await app.wait(100);
  app.onDialog(() => "覆盖已有");
  await app.press("id:skill-import-submit");

  await app.waitFor("id:skill-verify-demo");
  const imports = readCommands(app).filter((cmd) => cmd.type === "skill.import");
  expect(imports.map((cmd) => cmd.conflict ?? "none")).toEqual(["none", "none", "rename", "none", "overwrite"]);
});

test("skills manage view updates bot access and default policy, and delete confirms before skill.delete", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 800,
    platform: "linux",
    host: {
      params: {
        skillsPage: true,
        skills: sampleSkills.slice(0, 2),
        botSkillIds: { xiaocai: ["verify-demo", "broken-missing"] },
        defaultSkillIds: [],
      },
    },
  });

  await app.waitFor("id:skill-verify-demo");
  await app.press("id:skill-manage-verify-demo");
  await app.waitFor("id:skill-editor");

  await app.press("id:skill-editor-bots");
  await app.press("label:另一个 Bot");
  await app.press("id:skill-editor-bots-done");
  await app.press("id:skill-editor-allow-new");
  await app.press("id:skill-editor-save");

  await app.waitFor("id:feedback-success >> text:/技能设置已保存/");
  await app.waitFor("id:skill-verify-demo >> id:skill-bot-access >> text:2 个");
  const accessCmds = readCommands(app).filter((cmd) => cmd.type === "skill.access.update");
  expect(accessCmds.at(-1)).toMatchObject({
    type: "skill.access.update",
    skillId: "verify-demo",
    botIds: ["xiaocai", "other"],
    allowNewBots: true,
  });

  // Unhealthy skill manage view shows explanation and allows revoking existing bot
  await app.press("id:skill-manage-broken-missing");
  await app.waitFor("id:skill-editor-unhealthy-note");
  await app.press("id:skill-editor-bots");
  expect(app.shows("label:另一个 Bot")).toBe(false);
  await app.press("label:小菜");
  await app.press("id:skill-editor-bots-done");
  await app.press("id:skill-editor-save");
  await app.waitFor("id:skill-broken-missing >> id:skill-bot-access >> text:未启用");
  expect(readCommands(app).filter((cmd) => cmd.type === "skill.access.update").at(-1)).toMatchObject({
    skillId: "broken-missing",
    botIds: [],
    allowNewBots: false,
  });

  // Delete confirmation: cancel does nothing, delete sends skill.delete
  app.onDialog(() => "取消");
  await app.press("id:skill-delete-verify-demo");
  expect(app.dialogs().at(-1)).toMatchObject({ title: "删除技能" });
  expect(readCommands(app).filter((cmd) => cmd.type === "skill.delete")).toHaveLength(0);

  app.onDialog(() => "删除");
  await app.press("id:skill-delete-verify-demo");
  await app.waitFor("id:skill-verify-demo", { state: "gone" });
  await app.waitFor("id:feedback-success >> text:/技能已删除/");
  expect(readCommands(app).filter((cmd) => cmd.type === "skill.delete")).toMatchObject([
    { type: "skill.delete", skillId: "verify-demo" },
  ]);
});

test("bot configuration toggles ready skills, disables unhealthy skills, removes stale references, and jumps to library", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 800,
    platform: "linux",
    host: {
      params: {
        botConfiguration: true,
        skills: [sampleSkills[0], sampleSkills[1]],
        botSkillIds: { xiaocai: ["removed-legacy"] },
      },
    },
  });

  await app.waitFor("id:bot-config-skills");
  expect(app.shows("id:bot-config-skills-count >> text:0/2")).toBe(true);
  expect(app.shows("id:bot-config-skills-issues >> text:1 异常")).toBe(true);
  await app.press("id:bot-config-skills");
  await app.waitFor("id:bot-skills-modal");
  expect(app.shows("id:bot-skill-switch-verify-demo")).toBe(true);
  expect(app.shows("id:bot-skill-switch-broken-missing")).toBe(true);
  expect(app.shows("id:bot-skill-stale-removed-legacy")).toBe(true);

  // Toggle ready skill on then off
  await app.press("id:bot-skill-switch-verify-demo");
  await app.wait(100);
  await app.press("id:bot-skill-switch-verify-demo");
  await app.wait(100);

  // Pressing disabled unhealthy skill switch is rejected as disabled and emits no command
  let disabledErr = "";
  try {
    await app.press("id:bot-skill-switch-broken-missing");
  } catch (error) {
    disabledErr = String(error);
  }
  expect(disabledErr).toContain("is disabled");

  // Remove stale skill reference
  await app.press("id:bot-skill-remove-stale-removed-legacy");
  await app.waitFor("id:bot-skill-stale-removed-legacy", { state: "gone" });

  const skillSetCmds = readCommands(app).filter((cmd) => cmd.type === "bot.skill.set");
  expect(skillSetCmds).toMatchObject([
    { type: "bot.skill.set", botId: "xiaocai", skillId: "verify-demo", enabled: true },
    { type: "bot.skill.set", botId: "xiaocai", skillId: "verify-demo", enabled: false },
    { type: "bot.skill.set", botId: "xiaocai", skillId: "removed-legacy", enabled: false },
  ]);

  // Jump to settings -> skills
  await app.press("id:bot-config-skills-manage");
  await app.waitFor("id:skill-settings");
});

test("bot configuration allows removing previously enabled unhealthy skill", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 800,
    platform: "linux",
    host: {
      params: {
        botConfiguration: true,
        skills: [sampleSkills[1]],
        botSkillIds: { xiaocai: ["broken-missing"] },
      },
    },
  });

  await app.waitFor("id:bot-config-skills");
  expect(app.shows("id:bot-config-skills-issues >> text:1 异常")).toBe(true);
  await app.press("id:bot-config-skills");
  await app.waitFor("id:bot-skill-remove-stale-broken-missing");
  await app.press("id:bot-skill-remove-stale-broken-missing");
  await app.waitFor("id:bot-skill-switch-broken-missing");
  expect(readCommands(app).filter((cmd) => cmd.type === "bot.skill.set")).toMatchObject([
    { type: "bot.skill.set", botId: "xiaocai", skillId: "broken-missing", enabled: false },
  ]);
});

test("bot configuration shows empty skills hint when no shared skills exist", async () => {
  const app = await open("../FixtureApp.tsx", {
    width: 1280,
    height: 800,
    platform: "linux",
    host: {
      params: {
        botConfiguration: true,
        skills: [],
      },
    },
  });

  await app.waitFor("id:bot-config-skills");
  expect(app.shows("id:bot-config-skills >> text:/暂无共享技能/")).toBe(true);
  await app.press("id:bot-config-skills");
  await app.waitFor("id:bot-skills-empty");
  expect(app.shows("id:bot-skills-empty >> text:暂无共享技能")).toBe(true);
});
