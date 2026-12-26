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

test("herdr rule model helpers expose per-model thinking levels, unsupported notices, space isolation, and sanitization", () => {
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

  // Switching to model without efforts drops herdrThinkingLevel.
  const sanitizedOrch = sanitizeHerdrRulePatch({ ...baseRule, herdrModel: "gemini-pro-orchestrator-neon" }, [SAMPLE_CONNECTOR]);
  expect(sanitizedOrch.herdrThinkingLevel).toBeUndefined();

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

test("RuleConfiguration UI lets user configure and edit Herdr agent, model, thinking level, space, and worktree", async () => {
  const app = await open("./fixtures/herdr-rule-harness.tsx", {
    width: 720,
    height: 900,
    platform: "linux",
    reducedMotion: true,
  });

  await app.waitFor("id:bot-config-rules-editor");

  const pick = async (trigger: string, optionSelector: string) => {
    await app.press(trigger);
    await app.waitFor(optionSelector);
    await app.press(optionSelector);
  };

  await app.type("id:rule-keywords", "重构");
  await pick("id:rule-new-assignee", "text:Herdr");

  await app.waitFor("id:rule-new-herdr-agent");
  await pick("id:rule-new-herdr-agent", "text:Antigravity");

  await app.waitFor("id:rule-new-herdr-model");
  await pick("id:rule-new-herdr-model", "text:Gemini Neon (gemini-4-neon)");

  await app.waitFor("id:rule-new-herdr-thinking");
  await pick("id:rule-new-herdr-thinking", "text:高");

  await pick("id:rule-new-herdr-space", "text:核心仓库 (+1) (/tmp/deepbot-project)");

  await app.press("label:在独立 Git Worktree 中运行");
  await app.press("id:rule-add");

  await app.waitUntil(() =>
    commands(app).some((cmd) => cmd.type === "rule.upsert"),
  );
  const upserts = commands(app).filter((cmd) => cmd.type === "rule.upsert");
  const added = upserts[0]?.rule as RouteRule;
  expect(added.assignee).toBe("herdr");
  expect(added.herdrAgent).toBe("agy");
  expect(added.herdrModel).toBe("gemini-4-neon");
  expect(added.herdrThinkingLevel).toBe("high");
  expect(added.herdrSpace).toBe("hc:sp-main");
  expect(added.herdrWorktree).toBe(true);

  // Saved rule displays full summary and allows switching to Orchestrator (unsupported thinking level).
  await app.waitFor("text:重构 · Antigravity · Gemini Neon · 思考 高 · 空间 核心仓库 · 独立 worktree · 已确认");
  await pick(`id:rule-${added.id}-herdr-model`, "text:Orchestrator (Neon) (gemini-pro-orchestrator-neon)");

  await app.waitFor(`id:rule-${added.id}-herdr-thinking-note`);
  await app.waitUntil(() => commands(app).filter((cmd) => cmd.type === "rule.upsert").length >= 2);
  const updated = commands(app).filter((cmd) => cmd.type === "rule.upsert").at(-1)?.rule as RouteRule;
  expect(updated.herdrModel).toBe("gemini-pro-orchestrator-neon");
  expect(updated.herdrThinkingLevel).toBeUndefined();
});
