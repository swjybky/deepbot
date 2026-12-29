import { expect, open, test } from "nsh/test";
import type { ConnectorStatus, RouteRule, Work } from "../../../packages/agent/src/protocol";
import {
  formatHerdrRuleDescription,
  formatHerdrWorkAssigneeDetail,
  herdrRuleModelControl,
  herdrRuleSpaceOptions,
  herdrRuleThinkingControl,
  sanitizeHerdrRulePatch,
} from "../ui/features/bot-info/herdr-rule-model";
import {
  addRuleKeywords,
  createEmptyRuleDraft,
  draftToRule,
  formatRuleLivePreview,
  formatRuleTargetSummary,
  formatRuleTriggerSummary,
  isRuleDraftValid,
  removeRuleKeyword,
  ruleToDraft,
} from "../ui/features/bot-info/rule-draft";

const commands = (app: { storage(): Record<string, string> }): Record<string, unknown>[] =>
  JSON.parse(app.storage().commands ?? "[]");

const SAMPLE_CONNECTOR: ConnectorStatus = {
  id: "herdr",
  name: "Herdr",
  transport: "mcp",
  builtin: true,
  description: "通过内置 Herdr（herdr-core）管理工作区并启动智能体",
  available: true,
  dispatch: { steer: true, cancel: true, reattach: true, permissionRelay: false, stream: false },
  herdr: {
    controlExisting: false,
    desktopAvailable: true,
    agents: [
      {
        id: "agy",
        name: "Antigravity",
        models: ["gemini-4-neon", "gemini-pro-orchestrator-neon"],
        efforts: ["none", "low", "medium", "high", "xhigh", "max"],
        modelCatalog: [
          { id: "gemini-4-neon", label: "Gemini Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
          { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: [] },
        ],
        supportsModel: true,
        supportsThinkingLevel: true,
        installed: true,
      },
      {
        id: "opencode",
        name: "OpenCode",
        models: [],
        supportsModel: false,
        supportsThinkingLevel: false,
        installed: true,
      },
    ],
  },
};

test("herdr rule model and draft helpers format summaries, live previews, keyword chips, and sanitize patches", () => {
  const agyModels = herdrRuleModelControl(SAMPLE_CONNECTOR, "agy", "gemini-4-neon");
  expect(agyModels.mode).toBe("select");
  expect(agyModels.options.map((o) => o.value)).toEqual(["", "gemini-4-neon", "gemini-pro-orchestrator-neon"]);

  const agyNeonThinking = herdrRuleThinkingControl(SAMPLE_CONNECTOR, "agy", "gemini-4-neon", "high");
  expect(agyNeonThinking.mode).toBe("select");
  expect(agyNeonThinking.options.map((o) => o.value)).toEqual(["", "low", "medium", "high", "xhigh"]);

  const agyOrchThinking = herdrRuleThinkingControl(SAMPLE_CONNECTOR, "agy", "gemini-pro-orchestrator-neon", "high");
  expect(agyOrchThinking.mode).toBe("unsupported");
  expect(agyOrchThinking.reason).toContain("不支持指定思考等级");

  const opencodeModel = herdrRuleModelControl(SAMPLE_CONNECTOR, "opencode", "");
  expect(opencodeModel.mode).toBe("unsupported");
  const opencodeThinking = herdrRuleThinkingControl(SAMPLE_CONNECTOR, "opencode", "", "");
  expect(opencodeThinking.mode).toBe("unsupported");

  const workspaces = [
    { workspace_id: "hc:sp-local", name: "本机空间", cwd: "/tmp/local", extraDirs: ["/tmp/extra"], panes: [] },
    { workspace_id: "hc:sp-remote", name: "远端空间", cwd: "/home/dev/app", machine_id: "office", panes: [] },
  ];
  expect(herdrRuleSpaceOptions(workspaces, "herdr").map((o) => o.value)).toEqual(["", "hc:sp-local"]);
  expect(herdrRuleSpaceOptions(workspaces, "herdr:office").map((o) => o.value)).toEqual(["", "hc:sp-remote"]);

  const baseRule: RouteRule = {
    id: "r1",
    botId: "xiaocai",
    name: "反重力开发",
    match: { keywords: ["重构"] },
    assignee: "herdr",
    herdrAgent: "agy",
    herdrModel: "gemini-4-neon",
    herdrThinkingLevel: "high",
    herdrSpace: "hc:sp-local",
    herdrWorktree: true,
    askFirst: false,
    enabled: true,
    confirmed: true,
  };
  expect(formatHerdrRuleDescription(baseRule, [SAMPLE_CONNECTOR], workspaces)).toBe(
    "重构 · Antigravity · Gemini Neon · 思考 高 · 空间 本机空间 · 独立 worktree · 已确认",
  );
  expect(formatRuleTriggerSummary(baseRule)).toBe("触发：关键词 重构");
  expect(formatRuleTargetSummary(baseRule, "Herdr", [SAMPLE_CONNECTOR], workspaces)).toBe(
    "派给：Herdr · Antigravity · Gemini Neon · 思考 高 · 空间 本机空间 · 独立 worktree",
  );

  // Keyword chip add/remove and natural language preview.
  expect(addRuleKeywords("重构", "架构, 重构, 性能")).toBe("重构, 架构, 性能");
  expect(removeRuleKeyword("重构, 架构, 性能", "架构")).toBe("重构, 性能");
  const preview = formatRuleLivePreview(ruleToDraft(baseRule), "Herdr", [SAMPLE_CONNECTOR], workspaces);
  expect(preview).toContain("当 关键词包含「重构」 时，交给 Herdr · Antigravity · Gemini Neon · 高思考 · 空间 本机空间 · 独立 worktree");

  // Draft round-trip and validation.
  const emptyDraft = createEmptyRuleDraft("xiaocai", "r-new");
  expect(isRuleDraftValid(emptyDraft)).toBe(false);
  const editedDraft = { ...ruleToDraft(baseRule), herdrModel: "gemini-pro-orchestrator-neon" };
  expect(isRuleDraftValid(editedDraft)).toBe(true);
  const savedFromDraft = draftToRule(editedDraft, [SAMPLE_CONNECTOR]);
  expect(savedFromDraft.herdrModel).toBe("gemini-pro-orchestrator-neon");
  expect(savedFromDraft.herdrThinkingLevel).toBeUndefined();

  // Switching away from Herdr clears all Herdr fields.
  const sanitizedSelf = sanitizeHerdrRulePatch({ ...baseRule, assignee: "self" }, [SAMPLE_CONNECTOR]);
  expect(sanitizedSelf.herdrAgent).toBeUndefined();
  expect(sanitizedSelf.herdrModel).toBeUndefined();
  expect(sanitizedSelf.herdrThinkingLevel).toBeUndefined();
  expect(sanitizedSelf.herdrSpace).toBeUndefined();
  expect(sanitizedSelf.herdrWorktree).toBeUndefined();

  // WorkDetail summary includes agent, model, thinking level, space, worktree, and terminal.
  const sampleWork = {
    id: "w1",
    herdrLaunch: {
      assignee: "herdr",
      agent: "agy",
      model: "gemini-4-neon",
      thinkingLevel: "high",
      space: "hc:sp-local",
      worktree: true,
    },
  } as unknown as Work;
  expect(formatHerdrWorkAssigneeDetail(sampleWork, undefined, "Herdr", [SAMPLE_CONNECTOR], workspaces, "t9")).toBe(
    "Herdr · Antigravity / Gemini Neon · 高 · 空间「本机空间」 · worktree · 终端 t9",
  );
});

test("RuleConfiguration single-layer workbench supports live preview, keyword chips, two-column Herdr fields, order stability, and delete confirmation", async () => {
  const app = await open("./fixtures/herdr-rule-harness.tsx", {
    width: 920,
    height: 760,
    platform: "linux",
    reducedMotion: true,
  });

  await app.waitFor("id:rule-workbench");
  await app.waitFor("id:rule-live-preview");

  const pick = async (trigger: string, optionSelector: string) => {
    await app.press(trigger);
    await app.waitFor(optionSelector);
    await app.press(optionSelector);
  };

  // 1. Create first rule in right editor directly (single-layer workbench, no nested modal).
  await app.type("id:rule-name", "反重力重构");
  await app.type("id:rule-keywords", "重构,架构");
  await app.press("id:rule-keyword-add");
  await app.waitFor("id:rule-keyword-chip-重构");
  await app.waitFor("id:rule-keyword-chip-架构");
  // Remove one chip and confirm live preview updates immediately.
  await app.press("id:rule-keyword-remove-架构");
  await app.waitFor("id:rule-keyword-chip-架构", { state: "gone" });
  expect(app.shows("id:rule-live-preview >> text:/当 关键词包含「重构」 时，交给/")).toBe(true);

  await pick("id:rule-editor-assignee", "text:Herdr");
  await app.waitFor("id:rule-editor-herdr-row-1");
  await app.waitFor("id:rule-editor-herdr-row-2");

  await pick("id:rule-editor-herdr-agent", "text:Antigravity");
  await app.waitFor("id:rule-editor-herdr-model");
  await pick("id:rule-editor-herdr-model", "text:Gemini Neon (gemini-4-neon)");
  await app.waitFor("id:rule-editor-herdr-thinking");
  await pick("id:rule-editor-herdr-thinking", "text:高");
  await pick("id:rule-editor-herdr-space", "text:核心仓库 (+1) (/tmp/deepbot-project)");
  await app.press("label:在独立 Git Worktree 中运行");

  expect(app.shows("id:rule-live-preview >> text:/Herdr · Antigravity · Gemini Neon · 高思考/")).toBe(true);

  // No IPC sent while editing locally in workbench.
  expect(commands(app).filter((cmd) => cmd.type === "rule.upsert").length).toBe(0);

  await app.press("id:rule-editor-save");
  await app.waitUntil(() => commands(app).filter((cmd) => cmd.type === "rule.upsert").length === 1);
  const first = commands(app).filter((cmd) => cmd.type === "rule.upsert")[0]?.rule as RouteRule;
  expect(first.name).toBe("反重力重构");
  expect(first.match.keywords).toEqual(["重构"]);
  expect(first.assignee).toBe("herdr");
  expect(first.herdrAgent).toBe("agy");
  expect(first.herdrModel).toBe("gemini-4-neon");
  expect(first.herdrThinkingLevel).toBe("high");
  expect(first.herdrSpace).toBe("hc:sp-main");
  expect(first.herdrWorktree).toBe(true);

  await app.waitFor(`id:rule-card-${first.id}`);
  await app.waitFor(`id:rule-card-${first.id} >> text:→ Herdr · Antigravity · Gemini Neon · 思考 高 · 空间 核心仓库 · 独立 worktree`);

  // 2. Create second rule via left "新建规矩" button to verify order stability.
  await app.press("id:rule-create");
  await app.type("id:rule-name", "周报整理");
  await app.type("id:rule-keywords", "周报");
  await app.press("id:rule-editor-save");
  await app.waitUntil(() => commands(app).filter((cmd) => cmd.type === "rule.upsert").length === 2);
  await app.waitFor("text:周报整理");

  const titlesOrder = () => app.texts().filter((t) => t === "反重力重构" || t === "周报整理");
  expect(titlesOrder()).toEqual(["反重力重构", "周报整理"]);

  // 3. Toggle first rule off -> order stays ["反重力重构", "周报整理"].
  await app.press(`id:rule-toggle-${first.id}`);
  await app.waitUntil(() => commands(app).filter((cmd) => cmd.type === "rule.upsert").length === 3);
  await app.waitFor(`id:rule-card-${first.id} >> text:已停用`);
  expect(titlesOrder()).toEqual(["反重力重构", "周报整理"]);

  // 4. Select first rule in left pane -> switch model to Orchestrator (unsupported thinking) -> single upsert on save.
  await app.press(`id:rule-edit-${first.id}`);
  await pick("id:rule-editor-herdr-model", "text:Orchestrator (Neon) (gemini-pro-orchestrator-neon)");
  await app.waitFor("id:rule-editor-herdr-thinking-note");
  expect(commands(app).filter((cmd) => cmd.type === "rule.upsert").length).toBe(3);

  await app.press("id:rule-editor-save");
  await app.waitUntil(() => commands(app).filter((cmd) => cmd.type === "rule.upsert").length === 4);
  const updated = commands(app).filter((cmd) => cmd.type === "rule.upsert").at(-1)?.rule as RouteRule;
  expect(updated.herdrModel).toBe("gemini-pro-orchestrator-neon");
  expect(updated.herdrThinkingLevel).toBeUndefined();
  expect(titlesOrder()).toEqual(["反重力重构", "周报整理"]);

  // 5. Explicit delete confirmation in footer: cancel keeps rule, confirm deletes it permanently.
  await app.press("id:rule-editor-delete");
  await app.waitFor("id:rule-editor-delete-confirm-bar");
  await app.press("id:rule-editor-delete-cancel");
  await app.waitFor("id:rule-editor-delete-confirm-bar", { state: "gone" });
  expect(app.shows(`id:rule-card-${first.id}`)).toBe(true);

  await app.press("id:rule-editor-delete");
  await app.waitFor("id:rule-editor-delete-confirm");
  await app.press("id:rule-editor-delete-confirm");
  await app.waitFor(`id:rule-card-${first.id}`, { state: "gone" });
  expect(commands(app).filter((cmd) => cmd.type === "rule.delete").at(-1)).toMatchObject({
    botId: "xiaocai",
    ruleId: first.id,
  });
  expect(app.shows("text:周报整理")).toBe(true);
});

test("RuleConfiguration optimistically toggles switch immediately and rolls back with toast on failure", async () => {
  const app = await open("./fixtures/herdr-rule-harness.tsx", {
    width: 920,
    height: 760,
    platform: "linux",
    reducedMotion: true,
    host: { params: { failToggleKeyword: "回滚测试" } },
  });

  await app.waitFor("id:rule-workbench");
  await app.type("id:rule-name", "失败回滚规矩");
  await app.type("id:rule-keywords", "回滚测试");
  await app.press("id:rule-editor-save");
  await app.waitUntil(() => commands(app).filter((cmd) => cmd.type === "rule.upsert").length === 1);
  const created = commands(app).find((cmd) => cmd.type === "rule.upsert")?.rule as RouteRule;
  await app.waitFor(`id:rule-card-${created.id}`);

  // Toggle off: backend fails after 120ms, UI reflects "已停用" immediately then rolls back!
  await app.press(`id:rule-toggle-${created.id}`);
  expect(app.shows(`id:rule-card-${created.id} >> text:已停用`)).toBe(true);

  await app.waitFor(`id:rule-card-${created.id} >> text:已停用`, { state: "gone" });
  await app.waitUntil(() => app.texts().some((t) => t.includes("模拟保存失败")));
});
