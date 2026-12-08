import { expect, open, test } from "nsh/test";

const desktop = { width: 1280, height: 800, platform: "linux" } as const;
const input = "id:import-bot-link";
const submit = "id:import-bot-submit";
const guestRow = "id:bot-peer/share%3Afixture/test";
const sharedCard = "id:attention-peer/share%3Afixture/own";
const ownerRuleCard = "id:attention-peer/share%3Afixture/owner-rule";
const failures = [
  ["SHARE_LINK_INVALID", "这个链接已失效或已被使用，请让对方重新分享"],
  ["SHARE_INVITE_INVALID", "这个链接已失效或已被使用，请让对方重新分享"],
  ["SHARE_INVITE_USED", "这个链接已失效或已被使用，请让对方重新分享"],
  ["SHARE_INVITE_EXPIRED", "这个链接已失效或已被使用，请让对方重新分享"],
  ["SHARE_OTHER_COORDINATOR", "这个链接来自另一个协调服务"],
  ["SHARE_SELF", "不能导入自己分享的 Bot"],
  ["SHARE_HOST_KEY_MISMATCH", "无法验证归属电脑，请让对方重新分享"],
  ["SHARE_GUEST_UPDATE_REQUIRED", "请更新 DeepBot 后导入"],
  ["SHARE_LOGIN_REQUIRED", "登录账号后可以分享或导入 Bot"],
  ["SHARE_RATE_LIMIT", "操作太频繁，请稍后再试"],
] as const;

function sent(app: { storage(): Record<string, string> }, type: string) {
  const commands: { type: string }[] = JSON.parse(app.storage().commands ?? "[]");
  return commands.filter(command => command.type === type);
}

async function openImport(app: Awaited<ReturnType<typeof open>>) {
  await app.press("id:sidebar-create");
  await app.press("id:create-bot-tab-import");
}

test("create and import keep the same 706pt dialog and keep the create draft when switching", async () => {
  const app = await open("../BotSharingFixture.tsx", { ...desktop, host: { params: { measure: true } } });
  await app.press("id:sidebar-create");
  await app.type("id:create-bot-name", "待创建");
  const layout = () => JSON.parse(app.storage().layout ?? "{}");
  await app.waitUntil(() => layout().height === 706);
  const create = layout();
  await app.press("id:create-bot-tab-import");
  await app.waitFor(input);
  expect(layout()).toEqual(create);
  expect(app.enabled(submit)).toBe(false);
  await app.paste(input, { text: "valid" });
  await app.waitFor("id:import-bot-preview");
  expect(layout()).toEqual(create);
  await app.press("id:create-bot-tab-create");
  expect(app.value("id:create-bot-name")).toBe("待创建");
  expect(layout()).toEqual(create);
});

test("import errors preserve the link and require a fresh valid preview", async () => {
  const app = await open("../BotSharingFixture.tsx", { ...desktop, host: { params: { importOnly: true, redeemError: true } } });
  await app.waitFor("id:bot-xiaocai");
  await openImport(app);
  for (const [code, message] of failures) {
    await app.clear(input);
    await app.paste(input, { text: code });
    await app.waitFor(`text:错误：${message}`);
    expect(app.enabled(submit)).toBe(false);
    expect(app.value(input)).toBe(code);
  }
  await app.clear(input);
  await app.paste(input, { text: "valid" });
  await app.waitFor("id:import-bot-preview");
  await app.press(submit);
  await app.waitFor(`text:错误：${failures[2][1]}`);
  expect(app.value(input)).toBe("valid");
  expect(app.enabled(submit)).toBe(false);
});

test("a delayed inspection of old input cannot override a newer preview and successful import selects the shared Bot", async () => {
  const app = await open("../BotSharingFixture.tsx", { ...desktop, host: { params: { importOnly: true, stale: true } } });
  await app.waitFor("id:bot-xiaocai");
  await openImport(app);
  await app.paste(input, { text: "SHARE_LINK_INVALID" });
  await app.waitUntil(() => sent(app, "share.inspect").length === 1);
  await app.clear(input);
  await app.paste(input, { text: "valid" });
  await app.waitFor("id:import-bot-preview");
  await app.wait(1000);
  expect(app.shows("id:feedback-error")).toBe(false);
  expect(app.enabled(submit)).toBe(true);
  await app.press(submit);
  await app.waitFor("label:查看 小器 的信息");
  expect(app.shows(input)).toBe(false);
});

test("import without an account opens the computer settings sign-in section", async () => {
  const app = await open("../BotSharingFixture.tsx", { ...desktop, host: { params: { signedOut: true, importOnly: true } } });
  await app.waitFor("id:bot-xiaocai");
  await openImport(app);
  await app.waitFor("text:登录账号后可以导入别人分享的 Bot");
  expect(app.shows(input)).toBe(false);
  await app.press("id:import-bot-login");
  await app.waitFor("id:settings");
  await app.waitFor("id:coord-url-input");
});

test("only current local compatible owners can share, guests can leave and old device names remain visible", async () => {
  const app = await open("../BotSharingFixture.tsx", desktop);
  await app.waitFor(guestRow);
  await app.rightClick("id:bot-xiaocai");
  const ownerMenu = app.menu()?.map(item => item.label);
  expect(ownerMenu?.[ownerMenu.indexOf("设为主管") + 1]).toBe("分享 Bot…");
  await app.chooseMenuItem("分享 Bot…");
  await app.press("id:share-bot-generate");
  await app.waitFor("text:错误：请先把这些设备更新到最新版：旧电脑、旧手机");
  await app.press("id:share-bot >> label:关闭");
  await app.rightClick("id:bot-remote");
  const remoteMenu = app.menu()?.map(item => item.label);
  expect(remoteMenu).toContain("复制对话 ID");
  expect(remoteMenu).not.toContain("分享 Bot…");
  await app.closeMenu();
  await app.rightClick(guestRow);
  expect(app.menu()?.map(item => item.label)).toEqual(["标为未读", "消息免打扰", "复制对话 ID", "退出共享"]);
  app.onDialog(() => "退出共享");
  await app.chooseMenuItem("退出共享");
  await app.waitFor(guestRow, { state: "gone" });
  expect(app.shows("id:feedback-info")).toBe(false);

  const old = await open("../BotSharingFixture.tsx", { ...desktop, host: { params: { oldHost: true, importOnly: true } } });
  await old.waitFor("id:bot-xiaocai");
  await old.rightClick("id:bot-xiaocai");
  const oldMenu = old.menu()?.map(item => item.label);
  expect(oldMenu).toContain("复制对话 ID");
  expect(oldMenu).not.toContain("分享 Bot…");
});

test("authors and share badges follow the viewer, and the guest can read all Bot tabs", async () => {
  const app = await open("../BotSharingFixture.tsx", desktop);
  await app.waitFor("id:message-author-guest-attributed >> text:周屿");
  expect(app.shows("id:message-author-own-old")).toBe(false);
  await app.press(guestRow);
  await app.waitFor("id:message-author-other-person >> text:林夏");
  expect(app.shows("id:message-author-viewer-person")).toBe(false);
  expect(app.shows("id:bot-pill-share-mark")).toBe(true);
  await app.press("id:bot-pill");
  await app.waitFor("id:shared-bot-info >> text:设置由 林夏 管理");
  await app.press("id:peer-work-owner-work");
  await app.waitFor("id:peer-panel >> text:已核对两条");
  expect(app.shows("id:work-assignee")).toBe(false);
  expect(app.shows("id:cancel-work-owner-work")).toBe(false);
  await app.press("id:bot-info-tab-library");
  await app.press("id:peer-memory-owner-memory");
  await app.waitFor("id:peer-panel >> text:按到场顺序登记");
  expect(app.shows("id:memory-add")).toBe(false);
  await app.press("id:bot-info-tab-configuration");
  await app.waitFor("id:peer-panel >> text:先核对再归档");
  expect(app.shows("id:bot-config-rules")).toBe(false);
});

test("shared overview jumps to the corresponding list and counts a completion as seen when its detail loads", async () => {
  const app = await open("../BotSharingFixture.tsx", desktop);
  await app.waitFor("id:work-overview-running-total >> text:1");
  await app.waitUntil(() => JSON.parse(app.storage().workSeen ?? "{}")["peer/share%3Afixture/test"] !== undefined);
  await app.press("id:work-overview-running-total");
  await app.press("id:work-overview-running >> text:小器");
  await app.waitFor("id:peer-works-running >> text:所有者事项");
  await app.press("id:peer-panel-back");
  await app.waitFor("id:peer-works-active >> text:所有者事项");
  await app.press("id:bot-xiaocai");
  await app.host.send("complete-shared-work");
  await app.waitFor("id:work-overview-unseen-total >> text:1");
  await app.press("id:work-overview-unseen-total");
  await app.press("id:work-overview-done >> text:小器");
  await app.waitFor("id:peer-works-done >> text:所有者事项");
  expect(app.shows("id:work-overview-unseen-total >> text:1")).toBe(true);
  await app.press("id:peer-works-done >> text:所有者事项");
  await app.waitFor("id:peer-panel >> text:登记已完成");
  await app.waitFor("id:work-overview-unseen-total >> text:0");
  await app.host.send("revoke");
  await app.waitFor("id:peer-panel", { state: "gone" });
  expect(app.shows("text:登记已完成")).toBe(false);
});

test("guest card scope blocks unwanted attention.reply even when called directly, and placeholders update live", async () => {
  const app = await open("../BotSharingFixture.tsx", desktop);
  await app.waitFor(guestRow);
  await app.press(guestRow);
  await app.waitFor(`${sharedCard}-note`);
  expect(app.shows(`${sharedCard} >> text:你发起的事项 · 你和林夏都可以确认`)).toBe(true);
  await app.waitFor(`${ownerRuleCard}-note`);
  expect(app.shows(`${ownerRuleCard} >> text:你和林夏都可以确认`)).toBe(true);
  expect(app.shows(`${ownerRuleCard} >> text:你发起的事项`)).toBe(false);
  expect(app.shows("text:等待林夏确认")).toBe(true);
  expect(app.shows("text:林夏已确认")).toBe(true);
  expect(app.shows("text:已拒绝")).toBe(true);
  expect(app.shows("text:其他人的私有问题")).toBe(false);
  await app.host.send("try-reply", "waiting");
  await app.host.send("try-reply", "foreign");
  expect(sent(app, "attention.reply")).toHaveLength(0);
  await app.press(`${sharedCard}-option-批准`);
  await app.waitFor(`${sharedCard}-source`);
  expect(app.shows("text:由 周屿 批准 · 周屿发起的事项")).toBe(true);
  expect(sent(app, "attention.reply")).toHaveLength(1);
  await app.press(`${ownerRuleCard}-option-确认`);
  await app.waitUntil(() => sent(app, "attention.reply").length === 2);
  await app.host.send("delta");
  await app.waitFor("text:等待林夏确认", { state: "gone" });
  expect(app.count("text:林夏已确认")).toBe(2);
});

test("owner revocation removes the shared thread and discards its draft even if the Bot appears again", async () => {
  const app = await open("../BotSharingFixture.tsx", desktop);
  await app.waitFor(guestRow);
  await app.type("id:composer-input", "保留本机草稿");
  await app.press(guestRow);
  await app.type("id:composer-input", "将被清除的共享草稿");
  await app.host.send("revoke");
  await app.waitFor(guestRow, { state: "gone" });
  await app.waitFor("text:信息：林夏已停止分享「小器」");
  expect(app.shows("text:分享前的消息")).toBe(false);
  expect(app.value("id:composer-input")).toBe("保留本机草稿");
  await app.host.send("read-shared-chat");
  await app.waitUntil(() => app.storage()["shared-chat"] === "[]");
  await app.host.send("restore");
  await app.waitFor(guestRow);
  expect(app.shows("label:查看 小菜 的信息")).toBe(true);
  await app.press(guestRow);
  expect(app.value("id:composer-input")).toBe("");
});
