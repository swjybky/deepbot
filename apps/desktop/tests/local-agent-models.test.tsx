import { expect, open, test } from "nsh/test";
import { groupAgentModels, parseAgentModelId } from "../ui/components/BotModelSelector";

const desktop = { width: 1280, height: 800 };

test("parseAgentModelId and groupAgentModels collapse Antigravity dash levels and Claude/Codex bracket levels into two-level families", () => {
  assertEq(parseAgentModelId("gemini-4-neon-high"), { familyId: "gemini-4-neon", level: "high", format: "dash" });
  assertEq(parseAgentModelId("gpt-5.4[xhigh]"), { familyId: "gpt-5.4", level: "xhigh", format: "bracket" });
  assertEq(parseAgentModelId("openai/gpt-5.3-codex[none]"), { familyId: "openai/gpt-5.3-codex", level: "none", format: "bracket" });
  assertEq(parseAgentModelId("default[high]"), { familyId: "default", level: "high", format: "bracket" });
  assertEq(parseAgentModelId("opus"), { familyId: "opus" });

  // Codex: 52-style bracketed combos collapse to base models with per-model thinking levels (never flattened)
  const codexFamilies = groupAgentModels([
    "default",
    "gpt-5.4[low]",
    "gpt-5.4[medium]",
    "gpt-5.4[high]",
    "gpt-5.4[xhigh]",
    "gpt-5.3-codex[minimal]",
    "gpt-5.3-codex[medium]",
    "gpt-5.3-codex[high]",
  ]);
  expect(codexFamilies.map((f) => f.id)).toEqual(["default", "gpt-5.4", "gpt-5.3-codex"]);
  expect(codexFamilies[1]!.title).toBe("GPT 5.4");
  expect(codexFamilies[1]!.levels).toEqual(["low", "medium", "high", "xhigh"]);
  expect(codexFamilies[1]!.variants.xhigh).toBe("gpt-5.4[xhigh]");
  expect(codexFamilies[2]!.levels).toEqual(["minimal", "medium", "high"]);
  expect(codexFamilies[2]!.variants.minimal).toBe("gpt-5.3-codex[minimal]");

  // Claude Code: supports base default effort + bracketed levels, including default[level]
  const claudeFamilies = groupAgentModels([
    "default",
    "opus",
    "opus[low]",
    "opus[medium]",
    "opus[high]",
    "opus[xhigh]",
    "opus[max]",
    "sonnet",
    "sonnet[low]",
    "sonnet[high]",
    "default[low]",
    "default[high]",
  ]);
  expect(claudeFamilies.map((f) => f.id)).toEqual(["default", "opus", "sonnet"]);
  expect(claudeFamilies[0]!.baseModelId).toBe("default");
  expect(claudeFamilies[0]!.levels).toEqual(["low", "high"]);
  expect(claudeFamilies[1]!.baseModelId).toBe("opus");
  expect(claudeFamilies[1]!.levels).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(claudeFamilies[1]!.variants.max).toBe("opus[max]");
});

function assertEq(actual: unknown, expected: unknown) {
  expect(actual).toEqual(expected);
}

test("BotModelSelector renders two-level model + thinking selection for Claude Code and Codex without flattening", async () => {
  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    host: { params: { modelPage: true } },
  });
  await app.waitFor("id:model-settings");

  // Settings -> 智能体 still preserves Antigravity's count
  await app.press("id:settings-agents");
  await app.waitFor("id:agent-settings");
  expect(app.shows("text:已加载 6 个模型")).toBe(true);
});
