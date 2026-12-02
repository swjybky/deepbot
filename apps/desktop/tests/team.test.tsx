import { expect, open, test } from "nsh/test";
import type { HostMessage } from "../../../packages/agent/src/protocol";

const desktop = { width: 1280, height: 800, platform: "linux" } as const;
type App = Awaited<ReturnType<typeof open>>;

const commands = (app: App): HostMessage[] => JSON.parse(app.storage().commands ?? "[]");
const dialog = "id:team-dialog";
const memberCount = (n: number) => `${dialog} >> text:已选 ${n} 个 Bot`;
const teamIdFor = (app: App, name: string) => {
  const index = commands(app).findIndex((cmd) => cmd.type === "team.upsert" && cmd.team.name === name);
  if (index < 0) throw new Error(`Missing team.upsert for ${name}`);
  return `team-${index + 1}`;
};

const createBot = async (app: App, name: string) => {
  await app.press("id:sidebar-create");
  await app.type("id:create-bot-name", name);
  await app.press("id:create-bot-submit");
  await app.waitFor(`label:查看 ${name} 的信息`);
  const creation = commands(app).find((cmd) => cmd.type === "bot.upsert" && cmd.bot.name === name);
  if (creation?.type !== "bot.upsert") throw new Error(`Missing Bot creation for ${name}`);
  return creation.bot.id;
};

const menuAction = async (app: App, selector: string, label: string) => {
  await app.rightClick(selector);
  await app.chooseMenuItem(label);
};

test("right-click menu creates, edits, supports multi-team membership, preserves drafts, and dissolves teams", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:bot-other");
  const qaId = await createBot(app, "测试助手");

  // Right-click an ungrouped Bot -> opens TeamManagementDialog in create mode with that Bot preselected.
  await menuAction(app, "id:bot-other", "组建/管理团队");
  await app.waitFor("id:team-dialog");
  expect(app.shows(memberCount(1))).toBe(true);
  expect(app.enabled("id:team-save")).toBe(false);

  // Type team name, select another Bot, and ensure background snapshot refresh does not clobber the draft.
  await app.type("id:team-name-input", "研发协作组");
  await app.press("id:team-member-xiaocai");
  await app.waitFor(memberCount(2));
  await app.host.send("refresh-snapshot", null);
  expect(app.value("id:team-name-input")).toBe("研发协作组");
  expect(app.shows(memberCount(2))).toBe(true);
  expect(app.enabled("id:team-save")).toBe(true);

  await app.press("id:team-save");
  await app.waitFor("id:team-dialog", { state: "gone" });
  await app.waitFor("text:成功：已创建团队「研发协作组」");
  expect(commands(app).at(-1)).toMatchObject({
    type: "team.upsert",
    team: { name: "研发协作组", memberBotIds: ["other", "xiaocai"] },
  });

  // Right-click a Bot already in a team -> auto-selects its team and shows the "已加入" badge.
  await menuAction(app, "id:bot-xiaocai", "组建/管理团队");
  await app.waitFor("id:team-dialog");
  expect(app.value("id:team-name-input")).toBe("研发协作组");
  expect(app.shows("id:team-dialog >> text:已加入")).toBe(true);
  expect(app.shows(memberCount(2))).toBe(true);
  expect(app.enabled("id:team-save")).toBe(false);

  // Rename team and add a third Bot.
  await app.clear("id:team-name-input");
  await app.type("id:team-name-input", "核心研发组");
  await app.press(`id:team-member-${qaId}`);
  await app.waitFor(memberCount(3));
  await app.press("id:team-save");
  await app.waitFor("id:team-dialog", { state: "gone" });
  await app.waitFor("text:成功：已保存团队「核心研发组」");
  const updateCmd = commands(app).at(-1);
  expect(updateCmd).toMatchObject({
    type: "team.upsert",
    team: { name: "核心研发组", memberBotIds: ["other", "xiaocai", qaId] },
  });
  const firstTeamId = updateCmd?.type === "team.upsert" ? updateCmd.team.id! : "";
  expect(firstTeamId).toBeTruthy();

  // Create a second team sharing Bots with the first team (multi-team membership).
  await menuAction(app, "id:bot-xiaocai", "组建/管理团队");
  await app.waitFor("id:team-dialog");
  await app.press("id:team-new-btn");
  expect(app.value("id:team-name-input")).toBe("");
  expect(app.shows(memberCount(1))).toBe(true);
  await app.type("id:team-name-input", "发布专项组");
  await app.press(`id:team-member-${qaId}`);
  await app.waitFor(memberCount(2));
  await app.press("id:team-save");
  await app.waitFor("id:team-dialog", { state: "gone" });
  await app.waitFor("text:成功：已创建团队「发布专项组」");

  // Dissolve the first team with confirmation.
  await menuAction(app, "id:bot-other", "组建/管理团队");
  await app.waitFor("id:team-dialog");
  expect(app.value("id:team-name-input")).toBe("核心研发组");
  app.onDialog((dialog) => (dialog.title === "解散团队" ? "解散" : null));
  await app.press("id:team-delete-btn");
  await app.waitFor("id:team-dialog", { state: "gone" });
  await app.waitFor("text:成功：已解散团队「核心研发组」");
  expect(commands(app).at(-1)).toMatchObject({ type: "team.delete", teamId: firstTeamId });
});

test("sidebar team mode toggle groups bots by team, handles multi-team and ungrouped bots, and preserves list mode", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:bot-xiaocai");
  const qaId = await createBot(app, "测试助手");
  const opsId = await createBot(app, "运维助手");

  // Verify team mode toggle exists next to the '+' button and switches into team view.
  expect(app.shows("id:sidebar-team-mode")).toBe(true);
  await app.press("id:sidebar-team-mode");
  await app.waitFor("id:sidebar-team-zone");
  expect(app.shows("id:sidebar-pinned-zone")).toBe(false);
  expect(app.shows("id:sidebar-list-zone")).toBe(false);
  expect(app.shows("text:暂无团队，点击「新建团队」或右键 Bot 组建团队")).toBe(true);
  expect(app.shows("id:team-ungrouped-bot-xiaocai")).toBe(true);
  expect(app.shows("id:team-ungrouped-bot-other")).toBe(true);

  // Create Team 1 via sidebar "+ 新建团队" button: xiaocai + other.
  await app.press("id:sidebar-team-create");
  await app.waitFor("id:team-dialog");
  await app.type("id:team-name-input", "前端组");
  await app.press("id:team-member-xiaocai");
  await app.press("id:team-member-other");
  await app.press("id:team-save");
  await app.waitFor("id:team-dialog", { state: "gone" });

  // Create Team 2: xiaocai + qaId (xiaocai belongs to both teams; opsId stays ungrouped).
  await app.press("id:sidebar-team-create");
  await app.waitFor("id:team-dialog");
  await app.type("id:team-name-input", "质量组");
  await app.press("id:team-member-xiaocai");
  await app.press(`id:team-member-${qaId}`);
  await app.press("id:team-save");
  await app.waitFor("id:team-dialog", { state: "gone" });

  // Inspect rendered groups in sidebar team mode.
  const teamGroups = commands(app).filter((c) => c.type === "team.upsert");
  expect(teamGroups).toHaveLength(2);
  await app.waitFor("id:sidebar-team-zone >> text:前端组");
  expect(app.shows("id:sidebar-team-zone >> text:质量组")).toBe(true);
  expect(app.shows("id:team-ungrouped-group")).toBe(true);
  expect(app.shows(`id:team-ungrouped-bot-${opsId}`)).toBe(true);
  expect(app.shows("id:team-ungrouped-bot-xiaocai")).toBe(false);

  const firstTeamId = teamIdFor(app, "前端组");
  const secondTeamId = teamIdFor(app, "质量组");

  // Multi-team Bot appears in both teams with distinct testIDs.
  expect(app.shows(`id:team-bot-${firstTeamId}-xiaocai`)).toBe(true);
  expect(app.shows(`id:team-bot-${firstTeamId}-other`)).toBe(true);
  expect(app.shows(`id:team-bot-${secondTeamId}-xiaocai`)).toBe(true);
  expect(app.shows(`id:team-bot-${secondTeamId}-${qaId}`)).toBe(true);

  // Clicking an ungrouped Bot opens its DM chat.
  await app.press(`id:team-ungrouped-bot-${opsId}`);
  expect(app.shows("text:给 运维助手 发消息")).toBe(true);

  // Collapse and re-expand a team group.
  await app.press(`id:team-group-toggle-${firstTeamId}`);
  expect(app.shows(`id:team-bot-${firstTeamId}-other`)).toBe(false);
  await app.press(`id:team-group-toggle-${firstTeamId}`);
  expect(app.shows(`id:team-bot-${firstTeamId}-other`)).toBe(true);

  // Collapse ungrouped bots section.
  await app.press("id:team-ungrouped-toggle");
  expect(app.shows(`id:team-ungrouped-bot-${opsId}`)).toBe(false);
  await app.press("id:team-ungrouped-toggle");
  expect(app.shows(`id:team-ungrouped-bot-${opsId}`)).toBe(true);

  // Manage button on team header opens that team directly.
  await app.press(`id:team-group-manage-${secondTeamId}`);
  await app.waitFor("id:team-dialog");
  expect(app.value("id:team-name-input")).toBe("质量组");
  await app.press("id:team-cancel");
  await app.waitFor("id:team-dialog", { state: "gone" });

  // Switch back to regular list mode -> pinned zone & list zone return intact.
  await app.press("id:sidebar-team-mode");
  await app.waitFor("id:sidebar-list-zone");
  expect(app.shows("id:sidebar-team-zone")).toBe(false);
  expect(app.shows("id:sidebar-pinned-zone >> id:bot-xiaocai")).toBe(true);
  expect(app.shows("id:sidebar-list-zone >> id:bot-other")).toBe(true);
});

test("renders cross-bot collaboration messages with sender and team/supervisor provenance", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:bot-xiaocai");

  await app.host.send("agent", {
    type: "thread.delta",
    threadId: "dm:xiaocai",
    typing: false,
    messages: [
      {
        id: "collab-team-msg",
        threadId: "dm:xiaocai",
        author: { kind: "bot", id: "other" },
        kind: "text",
        text: "接口联调已完成，请开始验收。",
        createdAt: 100,
        requestId: "relay-team-1",
        collaboration: {
          fromBotId: "other",
          fromBotName: "另一个 Bot",
          toBotId: "xiaocai",
          toBotName: "小菜",
          via: "team",
          hop: 1,
          teamId: "team-dev",
          teamName: "研发协作组",
        },
      },
      {
        id: "collab-sup-msg",
        threadId: "dm:xiaocai",
        author: { kind: "bot", id: "other" },
        kind: "text",
        text: "主管同步：优先处理线上问题。",
        createdAt: 101,
        requestId: "relay-sup-1",
        collaboration: {
          fromBotId: "other",
          fromBotName: "另一个 Bot",
          toBotId: "xiaocai",
          toBotName: "小菜",
          via: "supervisor",
          hop: 1,
        },
      },
      {
        id: "self-reply-msg",
        threadId: "dm:xiaocai",
        author: { kind: "bot", id: "xiaocai" },
        kind: "text",
        text: "收到，我马上开始验收。",
        createdAt: 102,
        requestId: "reply-1",
      },
    ],
  });

  await app.waitFor("id:message-collab-team-msg");
  expect(app.shows("id:message-author-collab-team-msg >> text:另一个 Bot · 研发协作组")).toBe(true);
  expect(app.shows("id:message-content-collab-team-msg >> text:接口联调已完成，请开始验收。")).toBe(true);
  expect(app.shows("id:message-author-collab-sup-msg >> text:另一个 Bot · 主管")).toBe(true);
  expect(app.shows("id:message-content-collab-sup-msg >> text:主管同步：优先处理线上问题。")).toBe(true);
  expect(app.shows("id:message-author-self-reply-msg")).toBe(false);
});

test("deleting a Bot removes it from teams while keeping existing supervisor features intact", async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:bot-xiaocai");
  const helperId = await createBot(app, "临时助手");

  // Promote xiaocai to supervisor and assign other.
  await menuAction(app, "id:bot-xiaocai", "设为主管");
  await app.waitFor("id:bot-supervisor-badge-xiaocai");
  await app.waitFor("id:manage-members");
  await app.press("id:manage-members");
  await app.waitFor("id:member-dialog");
  await app.press("id:member-other");
  await app.press("id:save-members");
  await app.waitFor("id:member-dialog", { state: "gone" });
  await app.waitFor("id:supervisor-group >> text:1 个 Bot");

  // Create a team containing supervisor (xiaocai), its member (other), and helperId.
  await menuAction(app, `id:bot-${helperId}`, "组建/管理团队");
  await app.waitFor("id:team-dialog");
  await app.type("id:team-name-input", "混合协作组");
  await app.press("id:team-member-xiaocai");
  await app.press("id:team-member-other");
  await app.waitFor(memberCount(3));
  await app.press("id:team-save");
  await app.waitFor("id:team-dialog", { state: "gone" });

  // Switch to team mode and delete helperId via right-click menu inside team mode.
  await app.press("id:sidebar-team-mode");
  await app.waitFor("id:sidebar-team-zone >> text:混合协作组");
  expect(app.shows("id:sidebar-team-zone >> text:临时助手")).toBe(true);

  app.onDialog((dialog) => (dialog.title === "删除 Bot" ? "删除" : null));
  const mixedTeamId = teamIdFor(app, "混合协作组");
  // Right-click helper inside team group.
  const helperRow = `id:team-bot-${mixedTeamId}-${helperId}`;
  await menuAction(app, helperRow, "删除");
  await app.waitUntil(() => !app.shows(helperRow));

  // Team remains with 2 members, and supervisor configuration is still intact.
  expect(app.shows("id:sidebar-team-zone >> text:混合协作组")).toBe(true);
  expect(app.shows("id:supervisor-group >> text:1 个 Bot")).toBe(true);
});
