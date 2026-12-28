import { expect, open, test } from "nsh/test";
import type { HostMessage, SkillEntry } from "../../../packages/agent/src/protocol";
import {
  applySlashSkillSelection,
  computeCursorAfterEdit,
  filterSlashSkills,
  parseSlashSkillTrigger,
  resolveBotEnabledSkills,
  resolveSlashSkillPopup,
} from "../ui/features/chat/composer-slash-skills";

const desktop = { width: 1280, height: 800, platform: "linux" } as const;

const fixtureSkills: SkillEntry[] = [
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
    id: "code-review",
    name: "code-review",
    description: "审查代码变更并指出潜在风险",
    health: "ready",
    fileCount: 1,
    totalBytes: 512,
    updatedAt: 101,
  },
  {
    id: "disabled-skill",
    name: "disabled-skill",
    description: "未对当前 Bot 启用的可用技能",
    health: "ready",
    fileCount: 1,
    totalBytes: 256,
    updatedAt: 102,
  },
  {
    id: "broken-missing",
    name: "broken-missing",
    description: "损坏的技能不应出现在快捷列表中",
    health: "missing_skill_md",
    reason: "缺少 SKILL.md",
    fileCount: 1,
    totalBytes: 128,
    updatedAt: 103,
  },
];

function readCommands(app: Awaited<ReturnType<typeof open>>): HostMessage[] {
  const raw = app.storage().commands;
  return raw ? (JSON.parse(raw) as HostMessage[]) : [];
}

function readSentMessages(app: Awaited<ReturnType<typeof open>>) {
  return readCommands(app).filter(
    (cmd): cmd is Extract<HostMessage, { type: "message.send" }> => cmd.type === "message.send",
  );
}

test("slash skill domain model: triggers, non-triggers, filtering, cursor tracking, and replacement", () => {
  // Valid trigger positions: start of input, after space, after newline, mid-text before space.
  expect(parseSlashSkillTrigger("/")).toEqual({ start: 0, end: 1, query: "" });
  expect(parseSlashSkillTrigger("/ver")).toEqual({ start: 0, end: 4, query: "ver" });
  expect(parseSlashSkillTrigger("帮我看看 /")).toEqual({ start: 5, end: 6, query: "" });
  expect(parseSlashSkillTrigger("帮我看看 /code")).toEqual({ start: 5, end: 10, query: "code" });
  expect(parseSlashSkillTrigger("第一行\n/demo")).toEqual({ start: 4, end: 9, query: "demo" });
  expect(parseSlashSkillTrigger("帮我 /ver 检查日志", 7)).toEqual({ start: 3, end: 7, query: "ver" });

  // Non-trigger cases: URLs, file paths, mid-word slashes, trailing space, caret inside path.
  expect(parseSlashSkillTrigger("")).toBeNull();
  expect(parseSlashSkillTrigger("https://example.com")).toBeNull();
  expect(parseSlashSkillTrigger("https://")).toBeNull();
  expect(parseSlashSkillTrigger("http:/")).toBeNull();
  expect(parseSlashSkillTrigger("/Users/me/shot.png")).toBeNull();
  expect(parseSlashSkillTrigger("请看 /tmp/a.txt")).toBeNull();
  expect(parseSlashSkillTrigger("a/b")).toBeNull();
  expect(parseSlashSkillTrigger("//comment")).toBeNull();
  expect(parseSlashSkillTrigger("/verify-demo ")).toBeNull();
  expect(parseSlashSkillTrigger("请看 /usr/local/bin", 7)).toBeNull();
  expect(parseSlashSkillTrigger("/verify-demo", 4)).toBeNull();

  // Enabled skills exclude disabled, unhealthy, and stale IDs.
  const enabled = resolveBotEnabledSkills(
    ["verify-demo", "code-review", "broken-missing", "stale-id", "verify-demo"],
    fixtureSkills,
  );
  expect(enabled.map((s) => s.id)).toEqual(["verify-demo", "code-review"]);

  // Filtering ranks prefix > substring > description.
  expect(filterSlashSkills(enabled, "code").map((s) => s.id)).toEqual(["code-review"]);
  expect(filterSlashSkills(enabled, "demo").map((s) => s.id)).toEqual(["verify-demo"]);
  expect(filterSlashSkills(enabled, "风险").map((s) => s.id)).toEqual(["code-review"]);
  expect(filterSlashSkills(enabled, "不存在")).toEqual([]);

  // Cursor inference after edits.
  expect(computeCursorAfterEdit("", "/")).toBe(1);
  expect(computeCursorAfterEdit("你好  世界", "你好 / 世界")).toBe(4);
  expect(computeCursorAfterEdit("你好 /v 世界", "你好 / 世界")).toBe(4);

  // Replacement appends one trailing space and preserves surrounding text without duplicating spaces.
  expect(applySlashSkillSelection("/ver", { start: 0, end: 4, query: "ver" }, { name: "verify-demo" }))
    .toEqual({ text: "/verify-demo ", cursor: 13 });
  expect(applySlashSkillSelection("请帮我 /ver", { start: 4, end: 8, query: "ver" }, { name: "verify-demo" }))
    .toEqual({ text: "请帮我 /verify-demo ", cursor: 17 });
  expect(applySlashSkillSelection("请帮我 /ver 检查日志", { start: 4, end: 8, query: "ver" }, { name: "verify-demo" }))
    .toEqual({ text: "请帮我 /verify-demo 检查日志", cursor: 17 });

  // Popup stays closed when disabled, dismissed at same start, empty skills, or zero matches.
  expect(resolveSlashSkillPopup({ draft: "/", skills: [], dismissedStart: null })).toBeNull();
  expect(resolveSlashSkillPopup({ draft: "/", skills: enabled, dismissedStart: 0 })).toBeNull();
  expect(resolveSlashSkillPopup({ draft: "/nomatch", skills: enabled, dismissedStart: null })).toBeNull();
  expect(resolveSlashSkillPopup({ draft: "/", skills: enabled, dismissedStart: null, disabled: true })).toBeNull();
});

test("composer slash skill popup: triggers, filters by name and description, and selects by click", async () => {
  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    host: {
      params: {
        messages: [],
        works: [],
        skills: fixtureSkills,
        botSkillIds: { xiaocai: ["verify-demo", "code-review", "broken-missing"] },
      },
    },
  });

  await app.waitFor("id:composer-input");

  // Typing `/` opens the skill list with only ready + enabled skills.
  await app.type("id:composer-input", "/");
  await app.waitFor("id:composer-slash-popover");
  expect(app.shows("id:composer-slash-skill-verify-demo")).toBe(true);
  expect(app.shows("id:composer-slash-skill-code-review")).toBe(true);
  expect(app.shows("id:composer-slash-skill-disabled-skill")).toBe(false);
  expect(app.shows("id:composer-slash-skill-broken-missing")).toBe(false);
  expect(app.shows("text:/verify-demo")).toBe(true);
  expect(app.shows("text:用于验证对话层技能按 Bot 启停加载的样例技能")).toBe(true);

  // Typing filters by description in real time.
  await app.type("id:composer-input", "风险");
  expect(app.shows("id:composer-slash-skill-code-review")).toBe(true);
  expect(app.shows("id:composer-slash-skill-verify-demo")).toBe(false);

  // Clicking a skill replaces `/风险` with `/code-review ` and closes the popup.
  await app.press("id:composer-slash-skill-code-review");
  await app.waitFor("id:composer-slash-popover", { state: "gone" });
  expect(app.value("id:composer-input")).toBe("/code-review ");

  // User can immediately continue typing and send normally.
  await app.type("id:composer-input", "请检查这次改动");
  await app.press("id:composer-send");
  expect(app.value("id:composer-input")).toBe("");
  expect(readSentMessages(app).at(-1)?.text).toBe("/code-review 请检查这次改动");
});

test("composer slash skill popup: ignores URLs/paths and replaces only the token after space or newline", async () => {
  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    host: {
      params: {
        messages: [],
        works: [],
        skills: fixtureSkills,
        botSkillIds: { xiaocai: ["verify-demo", "code-review"] },
      },
    },
  });

  await app.waitFor("id:composer-input");

  // URLs, file paths, and mid-word slashes must NOT trigger the popup.
  for (const text of ["https://example.com/docs", "/Users/me/shot.png", "foo/bar", "请看 /tmp/a.txt"]) {
    if (app.value("id:composer-input")) await app.clear("id:composer-input");
    await app.type("id:composer-input", text);
    expect(app.shows("id:composer-slash-popover")).toBe(false);
  }

  // Trigger after space replaces only the trailing `/keyword`.
  await app.clear("id:composer-input");
  await app.type("id:composer-input", "请用 /ver");
  await app.waitFor("id:composer-slash-popover");
  expect(app.shows("id:composer-slash-skill-verify-demo")).toBe(true);
  expect(app.shows("id:composer-slash-skill-code-review")).toBe(false);
  await app.press("id:composer-slash-skill-verify-demo");
  await app.waitFor("id:composer-slash-popover", { state: "gone" });
  expect(app.value("id:composer-input")).toBe("请用 /verify-demo ");

  // Trigger after newline replaces only the `/keyword` on the new line.
  await app.clear("id:composer-input");
  await app.paste("id:composer-input", { text: "第一行\n/code" });
  await app.waitFor("id:composer-slash-popover");
  await app.press("id:composer-slash-skill-code-review");
  await app.waitFor("id:composer-slash-popover", { state: "gone" });
  expect(app.value("id:composer-input")).toBe("第一行\n/code-review ");
});

test("composer slash skill popup: keyboard up/down/enter/escape take priority over sending", async () => {
  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    host: {
      params: {
        messages: [],
        works: [],
        skills: fixtureSkills,
        botSkillIds: { xiaocai: ["verify-demo", "code-review"] },
      },
    },
  });

  await app.waitFor("id:composer-input");
  const initialSends = readSentMessages(app).length;

  // Open popup, navigate Down -> Up -> Down to highlight code-review, confirm with Enter.
  await app.type("id:composer-input", "/");
  await app.waitFor("id:composer-slash-popover");
  await app.keyboard.press("down");
  await app.keyboard.press("up");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");

  await app.waitFor("id:composer-slash-popover", { state: "gone" });
  expect(app.value("id:composer-input")).toBe("/code-review ");
  expect(readSentMessages(app)).toHaveLength(initialSends);

  // Now that the popup is closed, continuing to type and submitting sends normally.
  await app.type("id:composer-input", "帮我 review");
  await app.submit("id:composer-input");
  expect(app.value("id:composer-input")).toBe("");
  expect(readSentMessages(app)).toHaveLength(initialSends + 1);
  expect(readSentMessages(app).at(-1)?.text).toBe("/code-review 帮我 review");

  // Pressing Esc dismisses the popup without sending and keeps it dismissed for the same slash token.
  await app.type("id:composer-input", "/");
  await app.waitFor("id:composer-slash-popover");
  await app.keyboard.press("escape");
  await app.waitFor("id:composer-slash-popover", { state: "gone" });
  expect(app.value("id:composer-input")).toBe("/");
  expect(readSentMessages(app)).toHaveLength(initialSends + 1);

  await app.type("id:composer-input", "v");
  expect(app.shows("id:composer-slash-popover")).toBe(false);

  // Starting a fresh `/` after whitespace opens the popup again; submit while open picks skill instead of sending.
  await app.type("id:composer-input", " /");
  await app.waitFor("id:composer-slash-popover");
  await app.submit("id:composer-input");
  await app.waitFor("id:composer-slash-popover", { state: "gone" });
  expect(app.value("id:composer-input")).toBe("/v /verify-demo ");
  expect(readSentMessages(app)).toHaveLength(initialSends + 1);
});

test("composer slash skill popup: does not open when current bot has no enabled ready skills", async () => {
  const app = await open("../FixtureApp.tsx", {
    ...desktop,
    host: {
      params: {
        messages: [],
        works: [],
        skills: fixtureSkills,
        botSkillIds: { xiaocai: ["broken-missing"] },
      },
    },
  });

  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "/");
  await app.wait(100);
  expect(app.shows("id:composer-slash-popover")).toBe(false);

  // Enter/submit sends normally when no popup is open.
  await app.type("id:composer-input", "普通斜杠消息");
  await app.submit("id:composer-input");
  expect(readSentMessages(app).at(-1)?.text).toBe("/普通斜杠消息");
});
