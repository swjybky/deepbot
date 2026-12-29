import { expect, open, test } from "nsh/test";
import { isAgentModelUnavailable } from "../ui/components/BotModelSelector";
import { feedbackLevelStyles } from "../ui/components/FeedbackHost";
import { feedbackDurationMs } from "../ui/state/feedback";
import {
  LOCAL_AGENT_REFRESH_FAILURE_RETRY_MS,
  LOCAL_AGENT_REFRESH_SUCCESS_TTL_MS,
  shouldAutoRefreshLocalAgent,
} from "../ui/state/local-agents";
const desktop = { width: 1280, height: 800, platform: "linux" } as const;
const commands = (app: { storage(): Record<string, string> }): Record<string, unknown>[] => JSON.parse(app.storage().commands ?? "[]");

test("projects real protocol state and keeps IM sending while work is running", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:message-m1");
 expect(app.shows("id:bot-typing")).toBe(true);
 await app.type("id:composer-input", "第一条"); await app.submit("id:composer-input");
 await app.type("id:composer-input", "第二条"); await app.press("id:composer-send");
 const sends = commands(app).filter((c) => c.type === "message.send");
 expect(sends).toHaveLength(2);
 const [first, second] = sends;
 if (!first || !second) throw new Error("Missing either send command");
 expect(first).toMatchObject({ botId: "xiaocai", threadId: "dm:xiaocai", text: "第一条" });
 expect(first.requestId).not.toBe(second.requestId);
 expect(app.shows("text:第二条")).toBe(true);
});

test("keeps pasted multiline drafts across bot switches and preserves newlines on submit", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 const input = "id:composer-input";
 await app.waitFor("id:bot-other");
 await app.paste(input, { text: "第一行\n第二行" });
 expect(app.value(input)).toBe("第一行\n第二行");
 expect(commands(app).filter((c) => c.type === "message.send")).toHaveLength(0);

 await app.press("id:bot-other");
 expect(app.value(input)).toBe("");
 await app.type(input, "另一个草稿");
 await app.press("id:bot-xiaocai");
 expect(app.value(input)).toBe("第一行\n第二行");
 await app.submit(input);
 expect(commands(app).find((c) => c.type === "message.send")).toMatchObject({
  botId: "xiaocai", text: "第一行\n第二行",
 });
 expect(app.value(input)).toBe("");
 await app.press("id:bot-other");
 expect(app.value(input)).toBe("另一个草稿");
});

test("the image picker rejects a non-image file and keeps the draft", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 const input = "id:composer-input";
 await app.waitFor("id:message-m1");
 await app.paste(input, { text: "保留\n两行" });
 app.onPick(() => [{ name: "note.txt", type: "text/plain", data: new Uint8Array([65]) }]);
 expect(app.shows("label:添加附件")).toBe(true);
 await app.press("id:composer-add-attachment");
 await app.chooseMenuItem("添加图片");
 await app.waitFor("text:/当前附件仅支持 PNG、JPEG、WebP 图片/");
 expect(app.shows("id:composer-images")).toBe(false);
 expect(app.value(input)).toBe("保留\n两行");
});

test("ignores a malformed Agent event and continues receiving valid messages", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:message-m1");
 await app.host.send("agent", { type: "thread.delta", threadId: "dm:xiaocai", typing: false, messages: [null] });
 await app.host.send("agent", {
  type: "thread.delta", threadId: "dm:xiaocai", typing: false,
  messages: [{
   id: "valid-after-malformed", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" },
   kind: "text", text: "后续消息仍会显示", createdAt: 2, requestId: "fixture-valid",
  }],
 });
 await app.waitFor("id:message-valid-after-malformed");
 expect(app.shows("text:后续消息仍会显示")).toBe(true);
});

test("distinguishes final work deliveries from work lifecycle receipts without labeling ordinary chat", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:message-m1");
 const base = { threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, text: "已完成", createdAt: 2 };
 await app.host.send("agent", { type: "thread.delta", threadId: base.threadId, typing: false, messages: [
  { ...base, id: "delivery-new", requestId: "delivery:new", kind: "result", workId: "work-image", workTitle: "修复图片粘贴与发送", workRole: "delivery" },
  { ...base, id: "delivery-legacy", requestId: "delivery:legacy", kind: "result", workId: "w1" },
  { ...base, id: "report-legacy", requestId: "say:legacy", kind: "text", workId: "w1" },
  { ...base, id: "work-send-receipt", requestId: "work-send-ack:1", kind: "text", text: "补充已在 DeepBot 排队，等待 T3 Code 接收", workId: "work-image", workTitle: "修复图片粘贴与发送", workRole: "receipt" },
  { ...base, id: "work-start-receipt", requestId: "work-ack:work-image", kind: "text", text: "已发起事项，完成后告诉你", workId: "work-image", workTitle: "修复图片粘贴与发送", workRole: "receipt" },
  { ...base, id: "review-failed-notice", requestId: "review-failed:1", kind: "notice", text: "修复图片粘贴与发送 在两次返工后仍未通过验收：缺少测试", workId: "work-image", workTitle: "修复图片粘贴与发送", workRole: "receipt" },
  { ...base, id: "work-ack-legacy", requestId: "work-ack:w1", kind: "text", text: "旧版发起回执", workId: "w1" },
  { ...base, id: "delivery-missing", requestId: "delivery:missing", kind: "result", workId: "work-missing" },
  { ...base, id: "ordinary", requestId: "ordinary", kind: "text" },
 ] });
 await app.waitFor("id:message-work-title-delivery-new");
 // Final deliveries (new & legacy without workRole) render the prominent delivery card header.
 expect(app.shows("id:message-work-header-delivery-new")).toBe(true);
 expect(app.shows("id:message-work-tag-delivery-new")).toBe(false);
 expect(app.shows("id:message-content-delivery-new >> text:事项交付 · 修复图片粘贴与发送")).toBe(true);
 expect(app.shows("id:message-work-header-delivery-legacy")).toBe(true);
 expect(app.shows("id:message-work-tag-delivery-legacy")).toBe(false);
 expect(app.shows("id:message-content-delivery-legacy >> text:事项交付 · 整理资料")).toBe(true);
 // Lifecycle receipts & reports (new & legacy) render the lightweight receipt tag, never the delivery header.
 for (const [id, title] of [
  ["report-legacy", "整理资料"],
  ["work-send-receipt", "修复图片粘贴与发送"],
  ["work-start-receipt", "修复图片粘贴与发送"],
  ["review-failed-notice", "修复图片粘贴与发送"],
  ["work-ack-legacy", "整理资料"],
 ] as const) {
  expect(app.shows(`id:message-work-tag-${id}`)).toBe(true);
  expect(app.shows(`id:message-work-header-${id}`)).toBe(false);
  expect(app.shows(`id:message-content-${id} >> text:事项动态 · ${title}`)).toBe(true);
 }
 // User messages, ordinary chat and unresolved missing work references show neither.
 for (const id of ["m1", "delivery-missing", "ordinary"]) {
  expect(app.shows(`id:message-work-header-${id}`)).toBe(false);
  expect(app.shows(`id:message-work-tag-${id}`)).toBe(false);
  expect(app.shows(`id:message-work-title-${id}`)).toBe(false);
 }
 expect(app.texts()).not.toContain("work-image");
 expect(app.texts()).not.toContain("work-missing");
 await app.hover("id:message-content-delivery-new");
 await app.press("id:reply-delivery-new");
 await app.type("id:composer-input", "补充验收结果");
 await app.submit("id:composer-input");
 expect(commands(app).find(c => c.type === "message.send")).toMatchObject({ replyTo: "delivery-new", workId: "work-image" });
});

test("works stay out of the chat and are opened, inspected and stopped from the info panel", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:message-m1");
 expect(app.shows("text:正在读取")).toBe(false);
 await app.hover("id:message-content-m1");
 await app.press("id:reply-m1"); await app.type("id:composer-input", "补充要求"); await app.submit("id:composer-input");
 expect(commands(app).find((c) => c.type === "message.send")).toMatchObject({ replyTo: "m1", workId: "w1" });
 await app.press("id:bot-pill"); await app.waitFor("id:work-w1");
 expect(app.count("id:work-w1")).toBe(1);
 await app.press("label:查看事项 整理资料，执行中"); await app.waitFor("id:work-detail-w1");
 expect(app.shows("text:/有结果/")).toBe(true);
 expect(app.shows("text:Bot 自己")).toBe(true);
 expect(app.texts()).toContain("/tmp/deepbot-project");
 expect(app.shows("label:改派 整理资料")).toBe(true);
 await app.press("id:cancel-work-w1");
 expect(commands(app).find((c) => c.type === "work.cancel")).toMatchObject({ workId: "w1" });
 await app.waitFor("text:已取消");
 expect(app.count("id:cancel-work-w1")).toBe(0);
 expect(app.shows("label:改派 整理资料")).toBe(false);
 await app.press("id:work-detail-dialog >> label:关闭");
 await app.waitFor("label:展开已结束");
 expect(app.shows("id:work-w1")).toBe(false);
 await app.press("id:works-ended-toggle");
 await app.waitFor("id:works-ended >> id:work-w1");
 expect(app.shows("id:work-detail-w1")).toBe(false);
});

test("message reply icons appear on hover and stay clickable until leaving the message", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:message-m1");
 await app.host.send("agent", { type: "thread.delta", threadId: "dm:xiaocai", typing: false, messages: [{ id: "m2", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "资料已整理", createdAt: 2, requestId: "fixture-m2", workId: "w1" }] });
 for (const id of ["m1", "m2"]) {
  expect(app.shows(`id:reply-${id}`)).toBe(false);
  await app.hover(`id:message-content-${id}`);
  await app.waitFor(`id:reply-${id}`);
  expect(app.shows(`id:reply-${id}`)).toBe(true);
  expect(app.shows("text:回复")).toBe(false);
  expect(app.shows(`id:reply-${id === "m1" ? "m2" : "m1"}`)).toBe(false);
  await app.hover(`id:reply-${id}`);
  expect(app.shows(`id:reply-${id}`)).toBe(true);
  await app.press(`id:reply-${id}`);
  expect(app.shows(id === "m1" ? "text:回复：整理资料" : "text:回复：资料已整理")).toBe(true);
  await app.hover("id:composer-input");
  await app.waitFor(`id:reply-${id}`, { state: "gone" });
  expect(app.shows(`id:reply-${id}`)).toBe(false);
 }
});

test("shows a single-line quote summary above sent quoted replies and keeps ordinary messages and quote actions working", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { quotedReplies: true } } });
 await app.waitFor("id:message-orphan-reply");
 const longQuoteSingle = "下面这段可以直接用来申诉： I am very upset about the recent billing error and would like a full review.";
 expect(app.shows("id:message-reply-m1")).toBe(false);
 expect(app.shows("id:message-reply-orphan-reply")).toBe(false);

 // Quote creation and cancellation keep single-line preview and restore normal composer state.
 await app.hover("id:message-content-quote-long");
 await app.press("id:reply-quote-long");
 expect(app.shows(`text:回复：${longQuoteSingle}`)).toBe(true);
 await app.press("text:取消引用");
 await app.waitFor("text:取消引用", { state: "gone" });

 // Send quoted reply to multi-line long Bot message.
 await app.hover("id:message-content-quote-long");
 await app.press("id:reply-quote-long");
 await app.type("id:composer-input", "谢谢");
 await app.submit("id:composer-input");
 const longCmd = commands(app).filter((c) => c.type === "message.send").at(-1);
 expect(longCmd).toMatchObject({ replyTo: "quote-long", text: "谢谢" });
 const longReplyId = String(longCmd?.requestId ?? "");
 await app.waitFor(`id:message-reply-${longReplyId}`);
 expect(app.shows(`id:message-reply-${longReplyId} >> text:${longQuoteSingle}`)).toBe(true);
 expect(app.shows(`id:message-content-${longReplyId} >> text:谢谢`)).toBe(true);
 expect(app.spanStyle(`id:message-reply-${longReplyId} >> text:${longQuoteSingle}`).fontSize).toBe(13);

 // Send quoted reply to short message and image-only message, plus an ordinary reply.
 await app.hover("id:message-content-quote-short");
 await app.press("id:reply-quote-short");
 await app.type("id:composer-input", "收到");
 await app.submit("id:composer-input");
 const shortReplyId = String(commands(app).filter((c) => c.type === "message.send").at(-1)?.requestId ?? "");
 await app.waitFor(`id:message-reply-${shortReplyId} >> text:好的`);

 await app.hover("id:message-content-quote-image");
 await app.press("id:reply-quote-image");
 await app.type("id:composer-input", "看到了");
 await app.submit("id:composer-input");
 const imageReplyId = String(commands(app).filter((c) => c.type === "message.send").at(-1)?.requestId ?? "");
 await app.waitFor(`id:message-reply-${imageReplyId} >> text:图片`);

 await app.type("id:composer-input", "普通回复");
 await app.submit("id:composer-input");
 const ordinaryId = String(commands(app).filter((c) => c.type === "message.send").at(-1)?.requestId ?? "");
 await app.waitFor(`id:message-${ordinaryId}`);
 expect(app.shows(`id:message-reply-${ordinaryId}`)).toBe(false);

 // Background snapshot refresh preserves quote summary, hover action and composer draft.
 await app.type("id:composer-input", "草稿保持");
 await app.hover(`id:message-content-${longReplyId}`);
 await app.waitFor(`id:reply-${longReplyId}`);
 await app.host.send("refresh-snapshot");
 expect(app.shows(`id:reply-${longReplyId}`)).toBe(true);
 expect(app.shows(`id:message-reply-${longReplyId}`)).toBe(true);
 expect(app.value("id:composer-input")).toBe("草稿保持");
});

test("copies only the selected Bot reply's unrendered body from its More menu", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:message-m1");
 const text = "**资料已整理**\n\n保留原文与 `Markdown`。";
 const now = Date.now();
 await app.host.send("agent", { type: "thread.delta", threadId: "dm:xiaocai", typing: false, messages: [
  { id: "copy-me", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text, createdAt: now, requestId: "fixture-copy-me" },
  { id: "later", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "另一条回复", createdAt: now + 1000, requestId: "fixture-later" },
 ] });
 await app.waitFor("id:message-copy-me");
 await app.hover("id:message-content-m1");
 expect(app.shows("id:message-copy-m1")).toBe(false);
 expect(app.shows("id:message-more-m1")).toBe(false);
 expect(app.shows("id:message-time-m1")).toBe(true);
 await app.hover("id:message-content-copy-me");
 expect(app.shows("id:reply-copy-me")).toBe(true);
 expect(app.shows("id:message-more-copy-me")).toBe(true);
 expect(app.shows("id:message-copy-copy-me")).toBe(false);
 expect(app.shows("id:message-more-later")).toBe(false);
 expect(app.shows("id:message-time-copy-me")).toBe(true);
 expect(app.shows("text:复制")).toBe(false);
 await app.press("id:message-more-copy-me");
 expect(app.menu()?.map((item) => item.label)).toEqual(["复制"]);
 await app.chooseMenuItem("复制");
 await app.waitFor("text:成功：已复制回复");
 expect(app.clipboard()).toBe(text);
});

test("shows approval content and resolves a one-time answer", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:attention-q1");
 await app.press("id:attention-q1-toggle");
 expect(app.shows("text:/测试内容/")).toBe(true);
 await app.press("id:attention-q1-option-批准");
 await app.waitFor("id:attention-q1-answer");
 expect(commands(app).filter((c) => c.type === "attention.reply")).toHaveLength(1);
 expect(commands(app).find((c) => c.type === "attention.reply")).toMatchObject({ attentionId: "q1", value: "批准" });
});

test("switches bots and creates a persistent bot through a command", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:bot-other"); await app.press("id:bot-other");
 expect(app.shows("text:给 另一个 Bot 发消息")).toBe(true);
 await app.press("id:sidebar-create"); await app.type("id:create-bot-name", "测试 Bot"); await app.press("id:create-bot-submit");
 await app.waitFor("text:给 测试 Bot 发消息");
 expect(commands(app).find((c) => c.type === "bot.upsert")).toMatchObject({ bot: { name: "测试 Bot" } });
});

test("sidebar right-click menu pins, renames, hides and deletes bots", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:bot-other");
 await app.rightClick("id:bot-other");
 expect(app.menu()?.map((m) => m.label)).toEqual(["置顶", "标为未读", "消息免打扰", "重命名 Bot", "设为主管", "组建/管理团队", "复制对话 ID", "从侧边栏隐藏", "删除"]);
 await app.chooseMenuItem("置顶");
 await app.waitUntil(() => commands(app).some((c) => c.type === "bot.upsert"));
 expect(commands(app).at(-1)).toMatchObject({ type: "bot.upsert", bot: { id: "other", name: "另一个 Bot", pinned: true, hidden: false } });
 await app.rightClick("id:bot-other");
 expect(app.menu()?.[0]?.label).toBe("取消置顶");
 await app.chooseMenuItem("重命名 Bot");
 await app.waitFor("id:rename-bot-name");
 expect(app.value("id:rename-bot-name")).toBe("另一个 Bot");
 await app.clear("id:rename-bot-name"); await app.type("id:rename-bot-name", "新名字"); await app.press("id:rename-bot-submit");
 await app.waitFor("text:新名字");
 expect(commands(app).at(-1)).toMatchObject({ type: "bot.upsert", bot: { id: "other", name: "新名字" } });
 await app.rightClick("id:bot-other"); await app.chooseMenuItem("从侧边栏隐藏");
 await app.waitFor("id:sidebar-hidden-toggle");
 expect(commands(app).at(-1)).toMatchObject({ type: "bot.upsert", bot: { id: "other", hidden: true, pinned: false } });
 expect(app.shows("id:bot-other")).toBe(false);
 await app.press("id:sidebar-hidden-toggle"); await app.waitFor("id:bot-other");
 await app.rightClick("id:bot-other");
 expect(app.menu()?.map((m) => m.label)).toContain("在侧边栏显示");
 app.onDialog((dialog) => dialog.title === "删除 Bot" ? "删除" : null);
 await app.chooseMenuItem("删除");
 await app.waitUntil(() => commands(app).some((c) => c.type === "bot.delete"));
 expect(commands(app).at(-1)).toMatchObject({ type: "bot.delete", botId: "other" });
 await app.waitUntil(() => !app.shows("id:bot-other"));
 expect(app.shows("id:sidebar-hidden-toggle")).toBe(false);
});

test("keeps the rename draft through unrelated Agent updates and discards it on cancel", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 const input = "id:rename-bot-name";
 await app.waitFor("id:bot-other");
 const rename = async (id: string) => {
  await app.rightClick(`id:bot-${id}`);
  await app.chooseMenuItem("重命名 Bot");
  await app.waitFor(input);
 };
 await rename("other");
 expect(app.value(input)).toBe("另一个 Bot");
 await app.paste(input, { text: "新名称" });
 await app.host.send("agent", { type: "thread.delta", threadId: "dm:xiaocai", typing: true, messages: [
  { id: "background-progress", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" },
   kind: "text", text: "后台进度更新", createdAt: 2, requestId: "background-progress" },
 ] });
 await app.waitFor("text:后台进度更新");
 expect(app.value(input)).toBe("另一个 Bot新名称");
 await app.press("id:rename-bot >> text:取消");
 expect(commands(app).filter(c => c.type === "bot.upsert")).toHaveLength(0);
 await rename("xiaocai");
 expect(app.value(input)).toBe("小菜");
 await app.press("id:rename-bot >> text:取消");
 await rename("other");
 expect(app.value(input)).toBe("另一个 Bot");
});

test("sidebar marks bots unread from new bot messages and the menu, and active interaction or opening reads them", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:bot-other");
 expect(app.shows("id:unread-other")).toBe(false);
 const reply = (threadId: string, id: string, offsetMs = 1000) => app.host.send("agent", { type: "thread.delta", threadId, typing: false, messages: [{ id, threadId, author: { kind: "bot", id: threadId.slice(3) }, kind: "text", text: id, createdAt: Date.now() + offsetMs, requestId: id }] });
 await reply("dm:other", "other-reply"); await app.waitFor("id:unread-other");
 // Staying on the currently open Bot must still accumulate unread until the user actively interacts.
 await reply("dm:xiaocai", "open-reply", 2000); await app.waitFor("text:open-reply");
 await app.waitFor("id:unread-xiaocai >> text:1");
 await app.press("id:chat-scroll");
 await app.waitUntil(() => !app.shows("id:unread-xiaocai"));
 await app.rightClick("id:bot-other");
 expect(app.menu()?.map((m) => m.label)).toContain("标为已读");
 await app.chooseMenuItem("标为已读");
 await app.waitUntil(() => !app.shows("id:unread-other"));
 await app.rightClick("id:bot-other"); await app.chooseMenuItem("标为未读");
 await app.waitFor("id:unread-other");
 await app.press("id:bot-other");
 await app.waitUntil(() => !app.shows("id:unread-other"));
 await app.rightClick("id:bot-xiaocai"); await app.chooseMenuItem("标为未读");
 await app.waitFor("id:unread-xiaocai");
 expect(JSON.parse(app.storage().readState ?? "{}").marked).toEqual({ xiaocai: true });
});

test("sidebar keeps newer Bots first when an older Bot opens and the user sends", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:bot-other");
 await app.press("id:sidebar-create"); await app.type("id:create-bot-name", "较新的 Bot"); await app.press("id:create-bot-submit");
 await app.waitFor("text:给 较新的 Bot 发消息");
 expect(app.texts().indexOf("较新的 Bot")).toBeLessThan(app.texts().indexOf("另一个 Bot"));
 await app.press("id:bot-other"); await app.type("id:composer-input", "最新一条"); await app.submit("id:composer-input");
 await app.waitFor("text:最新一条");
 const texts = app.texts();
 expect(texts.indexOf("较新的 Bot")).toBeLessThan(texts.indexOf("另一个 Bot"));
});

test("persists permission and folder commands and shows shared connectors", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:message-m1"); await app.press("id:sidebar-account"); await app.press("id:settings-permissions");
 await app.press("label:允许删除文件");
 expect(commands(app).find((c) => c.type === "settings.update")).toMatchObject({ settings: { permissions: { deleteFiles: true } } });
 await app.press("id:settings-computer"); await app.type("id:connected-folder-input", "/tmp/second"); await app.press("id:connected-folder-add");
 expect(commands(app).filter((c) => c.type === "settings.update").slice(-1)[0]).toMatchObject({ settings: { connectedFolders: ["/tmp/deepbot-ui", "/tmp/second"] } });
 await app.press("id:settings-tools");
 expect(app.shows("id:settings-tools >> text:工具")).toBe(true);
 for (const text of ["HTTP MCP", "已连接", "工具", "42 个", "可用 Bot", "1 个"]) {
  expect(app.shows(`id:connector-github >> text:${text}`)).toBe(true);
 }
 expect(app.shows("id:connector-github >> label:管理 GitHub")).toBe(true);
 expect(app.shows("id:connector-t3code")).toBe(false);
 await app.press("id:settings-executors");
 expect(app.shows("text:T3 Code MCP HTTP 401，密钥无效或缺失")).toBe(true);
});

test("toggles the executor Bot approval permission switch on and off from default off", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:message-m1");
 await app.press("id:sidebar-account");
 await app.press("id:settings-permissions");
 await app.waitFor("label:允许 Bot 自主代审执行器权限");
 expect(app.shows("text:执行器权限审批")).toBe(true);
 expect(app.shows("label:允许 Bot 自主代审执行器权限")).toBe(true);
 expect(app.shows("text:默认关闭，全部由你本人审批；对本机 Herdr、T3 Code 与 OpenCode Dev 派工生效，高风险及远端执行器操作仍由你本人审批")).toBe(true);

 await app.press("label:允许 Bot 自主代审执行器权限");
 await app.waitUntil(() => commands(app).filter((c) => c.type === "settings.update").length === 1);
 expect(commands(app).filter((c) => c.type === "settings.update")[0]).toMatchObject({
  type: "settings.update",
  settings: { permissions: { herdrBotApproval: true } },
 });

 await app.wait(50);
 await app.press("label:允许 Bot 自主代审执行器权限");
 await app.waitUntil(() => commands(app).filter((c) => c.type === "settings.update").length === 2);
 expect(commands(app).filter((c) => c.type === "settings.update")[1]).toMatchObject({
  type: "settings.update",
  settings: { permissions: { herdrBotApproval: false } },
 });
});

test("connects T3 Code from one pasted link and keeps the draft on a backend error", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:message-m1");
 await app.press("id:sidebar-account");
 await app.press("id:settings-executors");
 expect(app.enabled("id:t3-link-submit")).toBe(false);
 await app.type("id:t3-link", "old-side");
 await app.host.send("refresh-snapshot");
 await app.keyboard.press("c"); await app.keyboard.press("a"); await app.keyboard.press("r");
 expect(app.value("id:t3-link")).toBe("old-sidecar");
 await app.press("id:t3-link-submit");
 await app.waitFor("text:错误：DeepBot 后台尚未加载此操作，请重启应用后重试");
 expect(app.value("id:t3-link")).toBe("old-sidecar");
 await app.clear("id:t3-link");
 const link = "http://localhost:3773/pair#token=ABCD2345WXYZ";
 await app.type("id:t3-link", `  ${link} `);
 await app.submit("id:t3-link");
 await app.waitFor("id:connector-t3code >> text:可派活");
 await app.waitFor("id:feedback-success");
 expect(app.value("id:t3-link")).toBe("");
 expect(commands(app).filter(c => c.type === "connector.t3.link").map(c => c.link)).toEqual(["old-sidecar", link]);
 await app.press("id:settings-tools");
 expect(app.shows("id:connector-github >> text:已连接")).toBe(true);
});

test("manages rules for each Bot from its configuration", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, reducedMotion: true });
 await app.waitFor("id:message-m1");
 await app.press("id:sidebar-account"); await app.waitFor("id:settings-general");
 expect(app.shows("id:settings-rules")).toBe(false);
 expect(app.shows("id:settings-routines")).toBe(false);
 expect(app.shows("id:settings-memory")).toBe(false);
 await app.press("label:关闭设置");
 await app.host.send("info-panel", true);
 await app.waitFor("id:routines-empty"); await app.wait(400);
 await app.press("text:配置"); await app.waitFor("id:bot-config-rules");
 await app.press("id:bot-config-rules"); await app.waitFor("id:rule-create");
 expect(app.shows("id:bot-configuration-dialog >> id:bot-config-rules-editor")).toBe(true);
 expect(app.shows("text:暂无规矩，点击右上角「新建规矩」添加第一条")).toBe(true);
 await app.press("id:rule-create"); await app.waitFor("id:rule-editor-dialog");
 await app.type("id:rule-keywords", "代码,仓库");
 await app.press("id:rule-editor-save");
 await app.waitFor("id:rule-editor-dialog", { state: "gone" });
 await app.waitFor("text:代码,仓库");
 const addedRule = commands(app).find((c) => c.type === "rule.upsert")?.rule as { id: string } | undefined;
 expect(commands(app).find((c) => c.type === "rule.upsert")).toMatchObject({ rule: { botId: "xiaocai", confirmed: true, enabled: true, match: { keywords: ["代码", "仓库"] } } });
 await app.press("label:启用 代码,仓库");
 expect(commands(app).filter((c) => c.type === "rule.upsert").at(-1)).toMatchObject({ rule: { botId: "xiaocai", enabled: false } });
 // Opening create modal, typing draft, then closing discards unsaved draft cleanly.
 await app.press("id:rule-create"); await app.waitFor("id:rule-editor-dialog");
 await app.type("id:rule-keywords", "未提交的草稿");
 await app.press("id:rule-editor-cancel");
 await app.waitFor("id:rule-editor-dialog", { state: "gone" });
 await app.press("id:bot-configuration-dialog >> label:关闭");
 await app.waitFor("id:bot-configuration-dialog", { state: "gone" });
 await app.press("id:bot-other"); await app.waitFor("id:routines-empty");
 await app.press("text:配置"); await app.press("id:bot-config-rules");
 await app.waitFor("id:rule-create");
 expect(app.shows("text:暂无规矩，点击右上角「新建规矩」添加第一条")).toBe(true);
 await app.press("id:rule-create"); await app.waitFor("id:rule-editor-dialog");
 expect(app.value("id:rule-keywords") ?? "").toBe("");
 await app.type("id:rule-keywords", "另一个 Bot 的规矩");
 await app.press("id:rule-editor-save");
 await app.waitFor("id:rule-editor-dialog", { state: "gone" });
 await app.waitFor("text:另一个 Bot 的规矩");
 expect(commands(app).filter((c) => c.type === "rule.upsert").at(-1)).toMatchObject({ rule: { botId: "other", name: "另一个 Bot 的规矩" } });
 await app.press("id:bot-configuration-dialog >> label:关闭");
 await app.press("id:bot-xiaocai"); await app.press("text:配置"); await app.press("id:bot-config-rules");
 await app.waitFor("id:rule-create");
 expect(app.shows("text:代码,仓库")).toBe(true);
 expect(app.shows("text:另一个 Bot 的规矩")).toBe(false);
 // Deleting an existing rule requires confirmation and sends rule.delete.
 await app.press(`id:rule-delete-${addedRule!.id}`);
 await app.waitFor(`id:rule-delete-confirm-${addedRule!.id}`);
 await app.press(`id:rule-delete-confirm-${addedRule!.id}`);
 await app.waitFor(`id:rule-card-${addedRule!.id}`, { state: "gone" });
 expect(commands(app).filter((c) => c.type === "rule.delete").at(-1)).toMatchObject({ botId: "xiaocai", ruleId: addedRule!.id });
 await app.press("id:bot-configuration-dialog >> label:关闭"); await app.waitFor("id:bot-config-rules");
 expect(app.shows("label:关闭 Bot 信息")).toBe(true);
});

test("memories live under the library tab of each bot", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { panelActions: true, infoTab: "library" } } });
 await app.waitFor("id:library-memory-mem1");
 const sectionTitles = ["长期记忆", "工作产物"];
 expect(app.texts().filter((text) => sectionTitles.includes(text))).toEqual(sectionTitles);
 expect(app.shows("id:library-memory-mem1 >> text:用中文回复")).toBe(true);
 expect(app.shows("id:memory-delete-mem1")).toBe(false);
 expect(app.shows("text:另一个 Bot 的记忆")).toBe(false);
 expect(app.shows("text:管理记忆")).toBe(false);
 await app.wait(400);
 await app.press("id:library-memory-mem1");
 await app.waitFor("id:library-preview-memory");
 expect(app.shows("id:library-preview >> text:用中文回复")).toBe(true);
 await app.wait(250);
 try { await app.screenshot("output/library-memory-preview.png"); } catch (error) {
  if (!String(error).includes("a screenshot needs a real platform")) throw error;
 }
 await app.press("id:library-preview >> text:编辑");
 await app.clear("id:memory-mem1"); await app.type("id:memory-mem1", "用简体中文回复"); await app.press("id:memory-save");
 await app.waitFor("id:library-preview", { state: "gone" });
 expect(commands(app).filter((c) => c.type === "memory.upsert").at(-1)).toMatchObject({ memory: { id: "mem1", text: "用简体中文回复", revision: 2 } });
 await app.press("id:memory-create");
 await app.waitFor("id:memory-input");
 await app.type("id:memory-input", "周报发在周五"); await app.press("id:memory-add");
 await app.waitFor("id:library-preview", { state: "gone" });
 const added = commands(app).filter((c) => c.type === "memory.upsert").at(-1) as { memory: { id: string; text: string; botId: string; revision: number } };
 expect(added).toMatchObject({ memory: { text: "周报发在周五", botId: "xiaocai", revision: 1 } });
 await app.waitFor(`id:library-memory-${added.memory.id}`);
 await app.press("id:bot-other"); await app.press("text:资料库");
 await app.waitFor("id:library-memory-mem-other >> text:另一个 Bot 的记忆");
 expect(app.shows("id:library-memory-mem1")).toBe(false);
 await app.press("id:bot-xiaocai"); await app.press("text:资料库");
 await app.press("id:library-memory-mem1");
 await app.waitFor("id:library-preview >> text:用简体中文回复");
 await app.press("id:memory-delete-mem1");
 expect(commands(app).filter((c) => c.type === "memory.delete").at(-1)).toMatchObject({ memoryId: "mem1" });
 await app.waitFor("id:library-memory-mem1", { state: "gone" });
 await app.press(`id:library-memory-delete-${added.memory.id}`);
 await app.waitFor("text:还没有长期记忆，点右上角「记一条」或在聊天里交代");
});


test("reconnect replays the same request id after a transport failure", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:message-m1");
 await app.host.send("fail-next");
 await app.type("id:composer-input", "不能丢的消息"); await app.submit("id:composer-input");
 await app.waitFor("id:agent-reconnect"); await app.press("id:agent-reconnect");
 await app.waitFor("text:不能丢的消息");
 const sends = commands(app).filter((c) => c.type === "message.send");
 const [first, replay] = sends;
 if (!first || !replay) throw new Error("Missing the initial send or its replay");
 expect(first.requestId).toBe(replay.requestId);
});

test("bot configuration lives in the right panel and commits to the selected bot", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:bot-other"); await app.press("id:sidebar-account");
 await app.waitFor("id:settings");
 expect(app.shows("id:settings-bot")).toBe(false);
 await app.press("label:关闭设置");
 await app.press("id:bot-other"); await app.press("id:bot-pill"); await app.press("text:配置");
 expect(app.shows("id:settings")).toBe(false);
 expect(app.shows("label:配置 Bot")).toBe(false);
 expect(app.value("id:bot-config-name")).toBe("另一个 Bot");
 await app.press("id:bot-config-instructions");
 await app.waitFor("id:bot-config-instructions-input");
 await app.clear("id:bot-config-instructions-input");
 await app.type("id:bot-config-instructions-input", "严谨完成工作");
 await app.press("id:bot-config-instructions-save");
 await app.waitFor("id:bot-instructions-modal", { state: "gone" });
 expect(commands(app).find((c) => c.type === "bot.upsert")).toMatchObject({ bot: { id: "other", instructions: "严谨完成工作" } });
 await app.press("text:资料库");
 expect(app.shows("id:bot-config-name")).toBe(false);
 expect(app.shows("text:还没有工作产物，事项生成的文档、代码与链接会出现在这里")).toBe(true);
 await app.press("text:配置");
 expect(app.shows("id:bot-config-instructions >> text:严谨完成工作")).toBe(true);
 await app.press("label:打开 小菜");
 expect(app.shows("id:bot-config-name")).toBe(false);
 await app.press("text:配置");
 expect(app.value("id:bot-config-name")).toBe("小菜");
 expect(app.shows("id:bot-config-instructions >> text:协助完成任务")).toBe(true);
 await app.clear("id:bot-config-name"); await app.type("id:bot-config-name", "小助手"); await app.submit("id:bot-config-name");
 expect(commands(app).filter(c => c.type === "bot.upsert").at(-1)).toMatchObject({ bot: { id: "xiaocai", name: "小助手" } });
 expect(app.shows("id:bot-config-instructions >> text:协助完成任务")).toBe(true);
 expect(app.texts()).toContain("/tmp/deepbot-data/bots/xiaocai/workspace"); expect(app.texts()).toContain("/tmp/deepbot-data/shared");
 await app.type("id:bot-folder-input", "/tmp/bot-work"); await app.press("id:bot-folder-add");
 expect(commands(app).filter(c => c.type === "bot.upsert").at(-1)).toMatchObject({ bot: { id: "xiaocai", folders: ["/tmp/deepbot-project", "/tmp/bot-work"] } });
 await app.waitUntil(() => app.texts().includes("/tmp/bot-work"));
 await app.press("id:bot-folder-remove-/tmp/deepbot-project");
 expect(commands(app).filter(c => c.type === "bot.upsert").at(-1)).toMatchObject({ bot: { id: "xiaocai", folders: ["/tmp/bot-work"] } });
 await app.press("text:动态");
 expect(app.shows("id:works-active")).toBe(true);
 expect(app.shows("text:配置 Bot")).toBe(false);
});

test("bot configuration fits the default and minimum right panel widths", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { botConfiguration: true } } });
 await app.waitFor("id:bot-configuration");
 expect(app.value("id:bot-config-name")).toBe("小菜");
 expect(app.shows("text:deepseek/deepseek-flash · 专用模型配置")).toBe(true);
 for (const width of [320, 240]) {
  if (width === 240) await app.drag("id:column-divider-1", { x: 80, y: 0 });
  expect(app.shows("id:bot-config-model-summary")).toBe(true);
  expect(app.shows("id:bot-config-routines")).toBe(true);
  expect(app.texts()).toContain("/tmp/deepbot-project");
  // The native surface paints the resized controls after the layout event.
  await app.wait(100);
  try { await app.screenshot(`/tmp/deepbot-bot-configuration-${width}.png`); }
  catch (error) { if (!String(error).includes("a screenshot needs a real platform")) throw error; }
 }
 await app.press("id:bot-folder-remove-/tmp/deepbot-project");
 await app.waitUntil(() => commands(app).some(c => c.type === "bot.upsert"));
 expect(commands(app).filter(c => c.type === "bot.upsert").at(-1)).toMatchObject({ bot: { id: "xiaocai", folders: [] } });
 await app.waitFor("text:/暂无关联文件夹/");
 await app.clear("id:bot-config-name"); await app.type("id:bot-config-name", "窄栏助手"); await app.submit("id:bot-config-name");
 await app.waitUntil(() => commands(app).some(c => (c.bot as { name?: string } | undefined)?.name === "窄栏助手"));
 await app.press("id:bot-config-model-summary");
 await app.waitFor("id:bot-config-model");
 await app.press("label:Bot 模型配置"); await app.waitFor("text:备用模型"); await app.press("text:备用模型");
 await app.waitUntil(() => commands(app).some(c => (c.bot as { modelConfigId?: string } | undefined)?.modelConfigId === "second"));
});


test("reattaches to an existing sidecar without another ready event", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { noReady: true } } });
 await app.waitFor("id:message-m1");
 await app.type("id:composer-input", "继续对话"); await app.submit("id:composer-input");
 expect(commands(app).find((c) => c.type === "message.send")).toMatchObject({ text: "继续对话" });
});


for (const event of ["fatal", "disconnect"]) {
 test(`keeps controls and reconnect alive after ${event}`, async () => {
  const app = await open("../FixtureApp.tsx", desktop);
  await app.waitFor("id:message-m1");
  await app.host.send(event);
  await app.waitFor("id:agent-reconnect");
  expect(app.shows("id:message-m1")).toBe(true);
  await app.press("id:sidebar-account");
  await app.waitFor("id:settings");
  await app.press("label:关闭设置");
  await app.waitFor("id:settings", { state: "gone" });
  await app.press("id:agent-reconnect");
  await app.waitFor("id:agent-reconnect", { state: "gone" });
  await app.type("id:composer-input", "恢复后继续对话");
  await app.submit("id:composer-input");
  expect(commands(app).find((c) => c.type === "message.send")).toMatchObject({ text: "恢复后继续对话" });
 });
}

test("new bots use the configured default and allow a different model", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:message-m1");
 await app.press("id:sidebar-account"); await app.press("id:settings-models");
 await app.press("id:model-group-openai"); await app.press("id:model-default-second");
 expect(commands(app).find(c => c.type === "model.default")).toMatchObject({ modelConfigId: "second" });
 await app.press("label:关闭设置");
 await app.press("id:sidebar-create"); await app.type("id:create-bot-name", "默认 Bot");
 expect(app.shows("text:备用模型（默认）")).toBe(true);
 await app.press("id:create-bot-submit");
 expect(commands(app).filter(c => c.type === "bot.upsert").at(-1)).toMatchObject({ bot: { name: "默认 Bot", modelConfigId: "second" } });
 await app.press("id:sidebar-create"); await app.type("id:create-bot-name", "指定 Bot");
 await app.press("label:新 Bot 模型配置"); await app.press("text:默认模型"); await app.press("id:create-bot-submit");
 expect(commands(app).filter(c => c.type === "bot.upsert").at(-1)).toMatchObject({ bot: { name: "指定 Bot", modelConfigId: "default" } });
 await app.press("id:bot-pill"); await app.press("text:配置");
 expect(app.shows("id:bot-config-provider")).toBe(false);
 await app.press("id:bot-config-model-summary");
 await app.waitFor("id:bot-config-model");
 await app.press("label:Bot 模型配置"); await app.press("text:备用模型");
 expect(commands(app).filter(c => c.type === "bot.upsert").at(-1)).toMatchObject({ bot: { name: "指定 Bot", modelConfigId: "second" } });
});

test("local agents live in dedicated 智能体 settings and Bot selector separates custom models, local agents, and thinking levels", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { modelPage: true } } });
 await app.waitFor("id:model-settings");

 // 1. Model settings only manages custom API models (no local CLI agents mixed in)
 await app.press("id:model-add");
 await app.waitFor("id:model-editor");
 await app.press("id:model-provider");
 expect(app.shows("text:反重力 · 本机登录")).toBe(false);
 await app.press("text:Anthropic");
 await app.press("id:model-editor-cancel");

 // 2. Dedicated 智能体 section auto-detects local CLI agents without config forms or image toggles
 await app.press("id:settings-agents");
 await app.waitFor("id:agent-settings");
 expect(app.shows("id:local-agent-antigravity")).toBe(true);
 expect(app.shows("id:local-agent-claude")).toBe(true);
 expect(app.shows("id:local-agent-codex")).toBe(true);
 expect(app.shows("text:已加载 6 个模型")).toBe(true);
 expect(app.shows("text:原生支持文件、图片与工具")).toBe(true);
 await app.press("id:local-agent-test-antigravity");
 expect(commands(app).some(c => c.type === "agent.test" && c.agentId === "antigravity")).toBe(true);
 await app.press("label:关闭设置");

 // 3. Bot configuration: custom model thinking level + peer local agent selection with auto-loaded models & thinking level
 await app.press("id:bot-pill");
 await app.waitFor("id:bot-info");
 await app.press("text:配置");
 await app.waitFor("id:bot-config-model-summary");
 await app.press("id:bot-config-model-summary");
 await app.waitFor("id:bot-config-engine");
 await app.press("id:bot-config-thinking");
 await app.press("text:高");
 expect(commands(app).filter(c => c.type === "bot.upsert").at(-1)).toMatchObject({
  bot: { id: "xiaocai", thinkingLevel: "high" },
 });

 await app.press("id:bot-config-engine");
 await app.press("text:反重力");
 expect(commands(app).filter(c => c.type === "bot.upsert").at(-1)).toMatchObject({
  bot: { id: "xiaocai", agentConfig: { agentId: "antigravity", model: "gemini-4-neon-high" } },
 });
 await app.press("id:bot-config-model");
 await app.press("text:Claude Opus 5.5");
 expect(commands(app).filter(c => c.type === "bot.upsert").at(-1)).toMatchObject({
  bot: { id: "xiaocai", agentConfig: { agentId: "antigravity", model: "claude-opus-5-5-high" } },
 });
 await app.press("id:bot-config-thinking");
 await app.press("text:中");
 expect(commands(app).filter(c => c.type === "bot.upsert").at(-1)).toMatchObject({
  bot: { id: "xiaocai", agentConfig: { agentId: "antigravity", model: "claude-opus-5-5-medium" } },
 });

 // Claude Code and Codex are peers in the same local-agent selector.
 await app.press("id:bot-config-engine");
 await app.press("text:Claude Code");
 expect(commands(app).filter(c => c.type === "bot.upsert").at(-1)).toMatchObject({
  bot: { id: "xiaocai", agentConfig: { agentId: "claude" } },
 });
 await app.press("id:bot-config-engine");
 await app.press("text:Codex");
 expect(commands(app).filter(c => c.type === "bot.upsert").at(-1)).toMatchObject({
  bot: { id: "xiaocai", agentConfig: { agentId: "codex" } },
 });
});

test("unavailable local agent models show explicit warning and refresh action without overwriting selection", async () => {
 const app = await open("../FixtureApp.tsx", {
  ...desktop,
  host: {
   params: {
    unavailableAgentModel: "retired-model-x-high",
    markUnavailableInBreaker: true,
    restoreAgentOnRefresh: true,
   },
  },
 });
 await app.waitFor("id:bot-pill");
 await app.press("id:bot-pill");
 await app.waitFor("id:bot-info");
 await app.press("text:配置");
 await app.waitFor("id:bot-config-model-warning");

 // Explicitly labels unavailable model without mutating the Bot's stored selection
 expect(app.shows("text:Retired Model X（当前不可用）")).toBe(true);
 expect(app.shows("id:bot-config-model-refresh")).toBe(true);
 expect(commands(app).some((c) => c.type === "bot.upsert")).toBe(false);

 // Settings -> 智能体 also surfaces unavailableModels summary
 await app.press("id:sidebar-account");
 await app.press("id:settings-agents");
 await app.waitFor("id:local-agent-unavailable-antigravity");
 expect(app.shows("text:retired-model-x-high")).toBe(true);
 await app.press("label:关闭设置");

 // Clicking inline 刷新模型 sends agent.refresh and clears warning once restored
 await app.press("id:bot-config-model-refresh");
 expect(commands(app).some((c) => c.type === "agent.refresh" && c.agentId === "antigravity")).toBe(true);
 await app.waitFor("text:Retired Model X");
 expect(app.shows("id:bot-config-model-warning")).toBe(false);

 // Catalog degraded state shows degraded notice and cache-fallback summary
 const degraded = await open("../FixtureApp.tsx", {
  ...desktop,
  host: { params: { degradedAgentCatalog: true } },
 });
 await degraded.waitFor("id:bot-pill");
 await degraded.press("id:bot-pill");
 await degraded.press("text:配置");
 await degraded.waitFor("id:bot-config-catalog-degraded");
 expect(degraded.shows("id:bot-config-model-warning")).toBe(false);
 expect(degraded.shows("id:bot-config-model-refresh")).toBe(true);
 await degraded.press("id:sidebar-account");
 await degraded.press("id:settings-agents");
 await degraded.waitFor("id:local-agent-antigravity");
 expect(degraded.shows("text:已加载 6 个模型（沿用缓存）")).toBe(true);
});

test("local agent cache policy disables automatic background refreshes while keeping model availability checks", () => {
 const now = 1_000_000;
 const baseAgent = {
  id: "antigravity" as const,
  name: "反重力",
  command: "agy",
  description: "",
  supported: true,
  installed: true,
  models: ["default", "gemini-4-neon-high"],
  modelsUpdatedAt: now,
 };
 const emptyAgent = { ...baseAgent, models: ["default"] };

 // Trust-cache policy: never auto-refresh regardless of TTL, failure backoff, empty catalog, or degraded flag
 expect(shouldAutoRefreshLocalAgent(baseAgent, { at: now, ok: true, pending: false }, now + 5_000)).toBe(false);
 expect(
  shouldAutoRefreshLocalAgent(baseAgent, { at: now, ok: true, pending: false }, now + LOCAL_AGENT_REFRESH_SUCCESS_TTL_MS),
 ).toBe(false);
 expect(
  shouldAutoRefreshLocalAgent(emptyAgent, { at: now, ok: false, pending: false }, now + LOCAL_AGENT_REFRESH_FAILURE_RETRY_MS),
 ).toBe(false);
 expect(shouldAutoRefreshLocalAgent(emptyAgent, { at: now, ok: false, pending: true }, now + 5_000)).toBe(false);
 expect(
  shouldAutoRefreshLocalAgent(
   { ...baseAgent, catalogDegraded: true },
   { at: now, ok: false, pending: false },
   now + LOCAL_AGENT_REFRESH_FAILURE_RETRY_MS,
  ),
 ).toBe(false);

 // Availability checks: default is always available; missing or breaker-listed concrete models are unavailable
 expect(isAgentModelUnavailable(baseAgent, "default")).toBe(false);
 expect(isAgentModelUnavailable(baseAgent, "gemini-4-neon-high")).toBe(false);
 expect(isAgentModelUnavailable(baseAgent, "retired-model-x-high")).toBe(true);
 expect(isAgentModelUnavailable({ ...baseAgent, unavailableModels: ["gemini-4-neon-high"] }, "gemini-4-neon-high")).toBe(true);
 expect(isAgentModelUnavailable(emptyAgent, "retired-model-x-high")).toBe(false);
 expect(isAgentModelUnavailable({ ...emptyAgent, unavailableModels: ["retired-model-x-high"] }, "retired-model-x-high")).toBe(true);
});

test("model deletion explains default and Bot protections with switching instructions", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { modelPage: true } } });
 await app.waitFor("id:model-settings"); await app.press("id:model-group-openai");
 expect(app.enabled("id:model-delete-default")).toBe(true);
 await app.press("id:model-delete-default");
 await app.waitFor("text:/这是默认模型，请先将其他模型设为默认/");
 expect(app.shows("text:/在右侧「配置」中切换模型/")).toBe(true);
 expect(app.shows("text:/「小菜」、「另一个 Bot」/")).toBe(true);
 await app.press("label:关闭提示");
 await app.press("id:model-default-second"); await app.press("id:model-delete-default");
 await app.waitFor("text:/正在被.*使用，请选中对应 Bot/");
 expect(app.dialogs()).toHaveLength(0);
 expect(commands(app).filter(c => c.type === "model.delete")).toHaveLength(0);
 expect(commands(app).filter(c => c.type === "bot.upsert")).toHaveLength(0);
});

test("model deletion explains the single profile and active assignment protections", async () => {
 for (const params of [{ singleModel: true }, { modelInUse: true }]) {
  const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { modelPage: true, ...params } } });
  await app.waitFor("id:model-settings"); await app.press("id:model-group-openai");
  await app.press(params.singleModel ? "id:model-delete-default" : "id:model-delete-second");
  await app.waitFor(params.singleModel ? "text:/请先添加其他模型并设为默认/" : "text:/请先结束相关事项后再删除/");
  expect(app.dialogs()).toHaveLength(0);
  expect(commands(app).filter(c => c.type === "model.delete")).toHaveLength(0);
 }
});

test("model deletion confirms unused profiles and preserves canceled models", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { modelPage: true } } });
 await app.waitFor("id:model-settings"); await app.press("id:model-group-openai");
 app.onDialog(() => "取消"); await app.press("id:model-delete-second");
 expect(app.dialogs()[0]).toMatchObject({ title: "删除模型配置", message: "删除「备用模型」" });
 expect(commands(app).filter(c => c.type === "model.delete")).toHaveLength(0);
 expect(app.shows("id:model-card-second")).toBe(true);
 app.onDialog(() => "删除"); await app.press("id:model-delete-second");
 await app.waitFor("id:model-card-second", { state: "gone" });
 expect(commands(app).find(c => c.type === "model.delete")).toMatchObject({ modelConfigId: "second" });
 await app.waitFor("text:成功：模型配置已删除");
});

test("model settings group providers and edit only on explicit save", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { modelPage: true } } });
 await app.waitFor("id:model-settings");
 expect(app.shows("text:1 个提供方 · 2 个模型")).toBe(true);
 expect(app.shows("id:model-editor")).toBe(false);
 await app.press("id:model-group-openai"); await app.press("id:model-edit-default");
 await app.clear("id:model-name"); await app.type("id:model-name", "共享模型");
 await app.type("id:model-url", "http://localhost:1234/v1");
 await app.press("id:model-input-mode"); await app.press("text:文本和图片");
 await app.host.send("refresh-snapshot", null);
 expect(app.value("id:model-name")).toBe("共享模型");
 expect(app.value("id:model-url")).toBe("http://localhost:1234/v1");
 expect(commands(app).filter(c => c.type === "model.upsert")).toHaveLength(0);
 await app.press("id:model-group-openai"); await app.press("id:model-group-openai");
 await app.press("id:model-save");
 await app.waitFor("id:model-editor", { state: "gone" });
 expect(commands(app).find(c => c.type === "model.upsert")).toMatchObject({ config: { id: "default", name: "共享模型", baseUrl: "http://localhost:1234/v1", inputMode: "image" } });
 expect(commands(app).filter(c => c.type === "bot.upsert")).toHaveLength(0);
 await app.press("id:model-edit-default"); await app.clear("id:model-name"); await app.type("id:model-name", "不保存"); await app.press("id:model-editor-cancel");
 expect(commands(app).filter(c => c.type === "model.upsert")).toHaveLength(1);
});

test("model editor applies provider presets, discovers models and tests an unsaved draft", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { modelPage: true } } });
 await app.waitFor("id:model-settings");
 await app.press("id:model-add");
 await app.press("label:模型提供方"); await app.press("text:DeepSeek");
 await app.press("id:model-fetch"); await app.waitFor("id:model-remote");
 await app.press("label:可用模型"); await app.press("text:remote-second");
 await app.press("id:model-remote-done");
 await app.scroll("id:model-test", 350);
 await app.press("id:model-test"); await app.waitFor("text:成功：连接成功，模型已返回响应");
 expect(commands(app).find(c => c.type === "model.test")).toMatchObject({ config: { provider: "deepseek", model: "remote-second", api: "openai-completions", baseUrl: "https://api.deepseek.com/v1" } });
 expect(commands(app).filter(c => c.type === "model.upsert")).toHaveLength(0);
 await app.press("id:model-save"); await app.waitFor("id:model-editor", { state: "gone" });
 expect(commands(app).find(c => c.type === "model.upsert")).toMatchObject({ config: { name: "remote-second", model: "remote-second", provider: "deepseek", api: "openai-completions", baseUrl: "https://api.deepseek.com/v1" } });
});

test("model catalog batches selections only when the new model name is blank", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { modelPage: true } } });
 await app.waitFor("id:model-settings"); await app.press("id:model-add");
 await app.type("id:model-name", " ");
 await app.press("label:模型提供方"); await app.press("text:DeepSeek");
 await app.type("id:model-key", "test-batch-key");
 await app.press("id:model-fetch"); await app.waitFor("id:model-remote");
 await app.press("label:可用模型");
 await app.press("label:remote-first");
 await app.type("id:model-remote-search", "second");
 expect(app.shows("label:remote-first")).toBe(false);
 await app.press("label:remote-second");
 await app.press("label:remote-second");
 expect(app.shows("text:已选 1 个模型")).toBe(true);
 await app.press("label:remote-second");
 await app.press("id:model-remote-done");
 await app.type("id:model-name", "具名模型");
 await app.press("label:可用模型");
 expect(app.shows("id:model-remote-search")).toBe(false);
 await app.press("text:remote-second");
 await app.clear("id:model-name");
 await app.press("label:可用模型"); await app.press("label:remote-first"); await app.press("id:model-remote-done");
 expect(app.shows("text:添加 2 个模型")).toBe(true);
 expect(app.enabled("id:model-test")).toBe(false);
 expect(commands(app).filter(c => c.type === "model.add-many")).toHaveLength(0);
 await app.scroll("id:model-save", 350); await app.press("id:model-save");
 await app.waitFor("id:model-editor", { state: "gone" });
 const saved = commands(app).filter(c => c.type === "model.add-many");
 expect(saved).toHaveLength(1);
 expect(saved[0]).toMatchObject({ config: { provider: "deepseek", api: "openai-completions", baseUrl: "https://api.deepseek.com/v1" }, models: ["remote-second", "remote-first"], apiKey: "test-batch-key" });
 expect(app.shows("text:1 个提供方 · 2 个模型")).toBe(false);
 expect(app.shows("text:2 个提供方 · 4 个模型")).toBe(true);
});


test("Magpie preset pulls its model catalog from the local gateway", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { modelPage: true } } });
 await app.waitFor("id:model-settings");
 await app.press("id:model-add");
 await app.press("label:模型提供方"); await app.press("text:Magpie");
 expect(app.value("id:model-url")).toBe("http://127.0.0.1:3425/v1");
 await app.press("id:model-fetch"); await app.waitFor("id:model-remote");
 expect(commands(app).find(c => c.type === "model.list")).toMatchObject({ config: { provider: "magpie", api: "openai-completions", baseUrl: "http://127.0.0.1:3425/v1" } });
});

test("model discovery failure preserves the draft and allows manual model IDs", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { modelPage: true } } });
 await app.waitFor("id:model-settings"); await app.press("id:model-add");
 await app.type("id:model-name", "保留草稿");
 await app.host.send("fail-model"); await app.press("id:model-fetch");
 await app.waitFor("text:错误：拉取失败，可手动填写模型 ID");
 expect(app.value("id:model-name")).toBe("保留草稿");
 expect(app.enabled("id:model-fetch")).toBe(true);
 await app.type("id:model-id", "manual-model");
 expect(app.value("id:model-id")).toBe("manual-model");
 await app.scroll("id:model-save", 250); await app.press("id:model-save");
 expect(commands(app).find(c => c.type === "model.upsert")).toMatchObject({ config: { name: "保留草稿", model: "manual-model" } });
});

test("model results use a dismissible floating notice in settings", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { modelPage: true } } });
 await app.waitFor("id:model-settings"); await app.press("id:model-group-openai");
 await app.press("id:model-test-default");
 await app.waitFor("id:feedback-success");
 expect(app.shows("id:model-test-result-default")).toBe(false);
 expect(app.shows("text:成功：连接成功，模型已返回响应")).toBe(true);
 try { await app.screenshot("/tmp/deepbot-feedback-settings.png"); }
 catch (error) { if (!String(error).includes("a screenshot needs a real platform")) throw error; }
 await app.press("label:关闭提示");
 await app.waitFor("id:feedback-success", { state: "gone" });
 expect(app.shows("id:settings")).toBe(true);
 await app.host.send("agent", { type: "error", requestId: "failed-save", message: "保存失败，请重试" });
 await app.waitFor("id:feedback-error");
 expect(app.shows("id:agent-error")).toBe(false);
 expect(app.shows("id:model-error")).toBe(false);
 expect(app.count("id:feedback-error")).toBe(1);
 await app.keyboard.press("escape"); await app.waitFor("id:feedback-error", { state: "gone" });
 expect(app.shows("id:settings")).toBe(true);
 await app.keyboard.press("escape"); await app.waitFor("id:settings", { state: "gone" });
});

test("feedback levels use neutral success/info styles, colored warning/error styles, and expected lifetimes without blocking chat", async () => {
 expect(feedbackDurationMs).toEqual({ success: 1800, info: 2000, warning: 3000, error: 4000 });
 expect(feedbackLevelStyles.success).toEqual(feedbackLevelStyles.info);
 expect(feedbackLevelStyles.success.container).toContain("bg-popover");
 expect(feedbackLevelStyles.success.container).toContain("dark:bg-");
 expect(feedbackLevelStyles.success.container).not.toContain("feedback-success");
 expect(feedbackLevelStyles.info.container).not.toContain("feedback-info");
 expect(feedbackLevelStyles.warning.container).toContain("bg-feedback-warning-bg");
 expect(feedbackLevelStyles.error.container).toContain("bg-feedback-error-bg");

 const app = await open("../FixtureApp.tsx", { ...desktop, clock: {}, reducedMotion: true });
 await app.waitFor("id:message-m1");
 const colors: Record<string, string> = {};
 for (const [level, timeout] of Object.entries(feedbackDurationMs)) {
  await app.host.send("feedback", { level, message: "操作反馈" });
  await app.waitFor(`id:feedback-${level}`);
  colors[level] = app.spanStyle("id:feedback-message >> text:/操作反馈/").color;
  expect(app.spanStyle("id:feedback-message >> text:/操作反馈/").fontSize).toBe(14);
  // ToastManager runs enter (400ms) before present timeout, then exit (200ms).
  await app.wait(timeout + 500);
  expect(app.shows(`id:feedback-${level}`)).toBe(true);
  if (level === "error") {
   await app.type("id:composer-input", "提示期间继续操作"); await app.submit("id:composer-input");
   expect(commands(app).find(c => c.type === "message.send")).toMatchObject({ text: "提示期间继续操作" });
  }
  await app.wait(200);
  expect(app.shows(`id:feedback-${level}`)).toBe(false);
 }
 expect(colors.success).toBe("#1a1a1aff");
 expect(colors.info).toBe("#1a1a1aff");
 expect(colors.warning).toBe("#965a08ff");
 expect(colors.error).toBe("#b42318ff");
 await app.type("id:composer-input", "继续操作"); await app.submit("id:composer-input");
 expect(commands(app).filter(c => c.type === "message.send").at(-1)).toMatchObject({ text: "继续操作" });
});

test("a repeated error gets its own full lifetime while a different error expires", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, clock: {}, reducedMotion: true });
 await app.waitFor("id:message-m1");
 await app.host.send("agent", { type: "error", requestId: "repeated", message: "旧错误" });
 await app.host.send("agent", { type: "error", requestId: "independent", message: "独立错误" });
 await app.waitFor("text:错误：独立错误");
 await app.wait(2200);
 await app.host.send("agent", { type: "error", requestId: "repeated", message: "重试错误" });
 await app.waitFor("text:错误：重试错误");
 expect(app.shows("text:错误：旧错误")).toBe(false);
 await app.wait(2600);
 expect(app.shows("text:错误：独立错误")).toBe(false);
 expect(app.shows("text:错误：重试错误")).toBe(true);
 await app.wait(1600);
 expect(app.shows("text:错误：重试错误")).toBe(true);
 await app.wait(800);
 expect(app.shows("text:错误：重试错误")).toBe(false);
});

test("floating feedback pauses on hover and follows the active modal", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, clock: {}, reducedMotion: true });
 await app.waitFor("id:message-m1");
 await app.host.send("feedback", { level: "success", message: "保持可读" });
 await app.hover("id:feedback-success"); await app.wait(4000);
 expect(app.shows("id:feedback-success")).toBe(true);
 await app.hover("id:composer-input"); await app.wait(1600);
 expect(app.shows("id:feedback-success")).toBe(true);
 await app.wait(1000);
 expect(app.shows("id:feedback-success")).toBe(false);
 await app.host.send("feedback", { level: "error", message: "需要处理" });
 await app.press("id:sidebar-account");
 expect(app.count("id:feedback-error")).toBe(1);
 await app.press("label:关闭提示"); await app.waitFor("id:feedback-error", { state: "gone" });
 expect(app.shows("id:settings")).toBe(true);
});

test("feedback renders over the native settings surface", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { modelPage: true } } });
 await app.waitFor("id:settings");
 await app.host.send("feedback", { level: "error", message: "连接失败，请检查服务地址后重试" });
 await app.waitFor("id:feedback-error");
 expect(app.count("id:feedback-error")).toBe(1);
 expect(app.shows("id:model-editor-error")).toBe(false);
 try { await app.screenshot("/tmp/deepbot-feedback-native-settings.png"); }
 catch (error) { if (!String(error).includes("a screenshot needs a real platform")) throw error; }
});

test("executor settings show self's defaults and commit each change", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:message-m1"); await app.press("id:sidebar-account"); await app.press("id:settings-executors");
 expect(app.shows("text:中")).toBe(true); expect(app.shows("text:跟随模型")).toBe(true);
 await app.press("id:executor-thinking"); await app.press("text:高");
 expect(commands(app).filter((c) => c.type === "settings.update").slice(-1)[0]).toMatchObject({ settings: { executor: { thinkingLevel: "high", contextWindow: 0, images: true, projectInstructions: true } } });
 await app.press("id:executor-context"); await app.press("text:1M");
 expect(commands(app).filter((c) => c.type === "settings.update").slice(-1)[0]).toMatchObject({ settings: { executor: { thinkingLevel: "high", contextWindow: 1000000 } } });
 await app.press("label:图片输入");
 expect(commands(app).filter((c) => c.type === "settings.update").slice(-1)[0]).toMatchObject({ settings: { executor: { images: false, contextWindow: 1000000 } } });
 await app.press("label:读取项目说明");
 expect(commands(app).filter((c) => c.type === "settings.update").slice(-1)[0]).toMatchObject({ settings: { executor: { images: false, projectInstructions: false } } });
 expect(app.shows("text:1M")).toBe(true);
});

test("paginates history per Bot, supports load-more retry, preserves cross-page quote summaries, and caches loaded images", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { longHistory: true } } });
 await app.waitFor("id:message-long-xiaocai-119");
 // Initial viewport loads only the recent 40 messages for xiaocai and exposes top load-more button.
 expect(app.shows("id:message-long-xiaocai-080")).toBe(true);
 expect(app.shows("id:message-long-xiaocai-079")).toBe(false);
 expect(app.shows("id:chat-load-more")).toBe(true);

 // Recent message quoting an unloaded archived message preserves its quote summary before loading history.
 await app.waitFor("id:message-reply-long-xiaocai-118");
 expect(app.shows("id:message-reply-long-xiaocai-118 >> text:第 6 条历史原话 带换行摘要")).toBe(true);

 // Image in current thread loads once and is cached across Bot switches.
 await app.waitFor("id:chat-image-long-xiaocai-115");
 const initialImgCmds = commands(app).filter((c) => c.type === "message.image" && c.imageId === "img-recent").length;
 expect(initialImgCmds).toBe(1);

 // Switching to another Bot loads only its recent 40 messages and keeps pagination isolated.
 await app.press("id:bot-other");
 await app.waitFor("id:message-long-other-089");
 expect(app.shows("id:message-long-other-050")).toBe(true);
 expect(app.shows("id:message-long-other-049")).toBe(false);
 expect(app.shows("id:chat-load-more")).toBe(true);
 await app.waitFor("id:chat-image-long-other-085");

 // Failed history page shows retry error and recovers on retry without cross-Bot bleed.
 await app.host.send("fail-history-next");
 await app.press("id:chat-load-more");
 await app.waitFor("id:chat-history-error");
 expect(app.shows("text:历史分页加载失败")).toBe(true);
 await app.press("id:chat-load-more");
 await app.waitFor("id:message-long-other-010");
 expect(app.shows("id:message-long-other-009")).toBe(false);
 expect(app.shows("id:chat-load-more")).toBe(true);
 await app.press("id:chat-load-more");
 await app.waitFor("id:message-long-other-000");
 await app.waitFor("id:chat-load-more", { state: "gone" });

 // Returning to xiaocai hits image cache (zero repeated message.image request) and shows xiaocai unpaged.
 await app.press("id:bot-xiaocai");
 await app.waitFor("id:chat-image-long-xiaocai-115");
 expect(commands(app).filter((c) => c.type === "message.image" && c.imageId === "img-recent").length).toBe(1);
 expect(app.shows("id:message-long-xiaocai-079")).toBe(false);
 expect(app.shows("id:message-long-other-089")).toBe(false);

 // Sending a new message rolls long-xiaocai-080 out of live window; subsequent load-more keeps 080 with no gap or duplicate.
 await app.type("id:composer-input", "触发窗口前滚");
 await app.submit("id:composer-input");
 await app.waitFor("text:触发窗口前滚");
 expect(app.shows("id:message-long-xiaocai-080")).toBe(false);

 await app.host.send("fail-image-next");
 await app.press("id:chat-load-more");
 await app.waitFor("id:message-long-xiaocai-041");
 expect(app.shows("id:message-long-xiaocai-040")).toBe(false);
 expect(app.count("id:message-long-xiaocai-080")).toBe(1);
 expect(app.shows("id:message-reply-long-xiaocai-118 >> text:第 6 条历史原话 带换行摘要")).toBe(true);

 // Failed archived image shows inline retry button and recovers when retried.
 await app.waitFor("id:message-long-xiaocai-060 >> text:重试加载");
 await app.press("id:message-long-xiaocai-060 >> text:重试加载");
 await app.waitFor("id:chat-image-long-xiaocai-060");

 // Refresh preserves cross-page quote summary, loaded pages, and active draft without re-fetching history.
 await app.type("id:composer-input", "分页草稿");
 const historyCountBeforeRefresh = commands(app).filter((c) => c.type === "message.history").length;
 await app.host.send("refresh-snapshot");
 expect(commands(app).filter((c) => c.type === "message.history").length).toBe(historyCountBeforeRefresh);
 expect(app.shows("id:message-reply-long-xiaocai-118 >> text:第 6 条历史原话 带换行摘要")).toBe(true);
 expect(app.value("id:composer-input")).toBe("分页草稿");
});

test("staged image send unlocks composer immediately, allows next message mid-upload, handles failure/retry preserving new draft, and preserves state across bot switch", async () => {
 const pngBytes = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438AAAAQBAYDFKhhdAAAAAElFTkSuQmCC"),
  (ch) => ch.charCodeAt(0),
 );
 const app = await open("../FixtureApp.tsx", { ...desktop, reducedMotion: true });
 await app.waitFor("id:message-m1");
 await app.host.send("delay-image-sends", 180);
 await app.host.send("fail-image-send", 1);

 // Attach image and type caption.
 app.onPick(() => [{ name: "shot.png", type: "image/png", data: pngBytes }]);
 await app.press("id:composer-add-attachment");
 await app.chooseMenuItem("添加图片");
 await app.waitFor("id:composer-images");
 await app.type("id:composer-input", "附图说明");
 await app.press("id:composer-send");

 // Immediately after send: composer thumbnails & text clear and input remains unlocked; staged bubble appears.
 expect(app.shows("id:composer-images")).toBe(false);
 expect(app.value("id:composer-input")).toBe("");
 expect(app.enabled("id:composer-input")).toBe(true);
 const firstImgCmd = commands(app).find((c) => c.type === "message.send-images");
 if (!firstImgCmd || typeof firstImgCmd.requestId !== "string") throw new Error("Missing image command");
 const firstReqId = firstImgCmd.requestId;
 await app.waitFor(`id:message-pending-${firstReqId}`);
 expect(app.shows("text:正在发送…")).toBe(false);

 // Type and send the next text message while image upload is still in flight.
 await app.type("id:composer-input", "图后连打下一条");
 await app.press("id:composer-send");
 expect(commands(app).filter((c) => c.type === "message.send")).toHaveLength(1);
 await app.waitFor("text:图后连打下一条");

 // First image fails -> staged bubble enters failed state with Retry/Remove without clobbering new composer draft.
 await app.waitFor(`id:pending-failed-${firstReqId}`);
 await app.type("id:composer-input", "保留的新草稿");

 // Switch to other bot and back -> both failed staged bubble and new composer draft remain intact.
 await app.press("id:bot-other");
 await app.waitFor("text:给 另一个 Bot 发消息");
 await app.press("id:bot-xiaocai");
 await app.waitFor(`id:pending-failed-${firstReqId}`);
 expect(app.value("id:composer-input")).toBe("保留的新草稿");

 // Retry succeeds: transitions to persisted bubble with zero duplicate and leaves new composer draft untouched.
 await app.press(`id:pending-retry-${firstReqId}`);
 const retriedCmd = commands(app).filter((c) => c.type === "message.send-images").at(-1);
 if (!retriedCmd || typeof retriedCmd.requestId !== "string") throw new Error("Missing retried image command");
 const retriedReqId = retriedCmd.requestId;
 expect(retriedReqId).toBe(firstReqId);
 await app.waitFor(`id:chat-image-img-msg-${retriedReqId}`);
 expect(app.shows(`id:pending-failed-${firstReqId}`)).toBe(false);
 expect(app.count("text:附图说明")).toBe(1);
 expect(app.value("id:composer-input")).toBe("保留的新草稿");

 // Failure + Discard removes the failed bubble cleanly.
 await app.host.send("fail-image-send", 1);
 app.onPick(() => [{ name: "bad.png", type: "image/png", data: pngBytes }]);
 await app.press("id:composer-add-attachment");
 await app.chooseMenuItem("添加图片");
 await app.waitFor("id:composer-images");
 await app.press("id:composer-send");
 const secondImgCmd = commands(app).filter((c) => c.type === "message.send-images").at(-1);
 if (!secondImgCmd || typeof secondImgCmd.requestId !== "string") throw new Error("Missing second image command");
 await app.waitFor(`id:pending-failed-${secondImgCmd.requestId}`);
 await app.press(`id:pending-discard-${secondImgCmd.requestId}`);
 await app.waitFor(`id:pending-failed-${secondImgCmd.requestId}`, { state: "gone" });
});

test("thread.delta overflow rolls messages into scrolled-up history cleanly with no duplicates", async () => {
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: { longHistory: true } } });
 await app.waitFor("id:message-long-xiaocai-119");
 await app.press("id:chat-load-more");
 await app.waitFor("id:message-long-xiaocai-041");

 // Push two new messages via thread.delta so live window (40) rolls 080 and 081 into olderMessages.
 await app.host.send("agent", {
  type: "thread.delta",
  threadId: "dm:xiaocai",
  typing: true,
  chatActivity: "processing",
  threadHistory: { hasMore: true, archivedCount: 82, oldestMessageId: "long-xiaocai-082" },
  messages: [
   { id: "td-roll-1", threadId: "dm:xiaocai", author: { kind: "person", id: "me" }, kind: "text", text: "增量前滚-1", createdAt: 9001, requestId: "td-roll-1" },
   { id: "td-roll-2", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "增量前滚-2", createdAt: 9002, requestId: "td-roll-2" },
  ],
 });
 await app.waitFor("id:message-td-roll-2");
 expect(app.shows("id:bot-typing")).toBe(true);
 expect(app.count("id:message-long-xiaocai-080")).toBe(1);
 expect(app.count("id:message-long-xiaocai-081")).toBe(1);
 expect(app.count("id:message-td-roll-1")).toBe(1);
});

test("pastes PNG, JPEG, WebP, and extensionless PNG images into composer draft until sent", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 const input = "id:composer-input";
 await app.waitFor("id:message-m1");
 await app.type(input, "草稿前文");

 await app.paste(input, {
  files: [
   "apps/desktop/tests/fixtures/paste-sample.png",
   "apps/desktop/tests/fixtures/paste-sample.jpg",
   "apps/desktop/tests/fixtures/paste-sample.webp",
  ],
 });
 await app.waitFor("id:composer-images");
 expect(app.count("id:composer-remove-image")).toBe(3);
 expect(app.value(input)).toBe("草稿前文");
 expect(commands(app).filter((c) => c.type === "message.send" || c.type === "message.send-images")).toHaveLength(0);

 await app.press("id:composer-remove-image >> nth=0");
 expect(app.count("id:composer-remove-image")).toBe(2);
 await app.press("id:composer-remove-image >> nth=0");
 await app.press("id:composer-remove-image >> nth=0");
 await app.waitFor("id:composer-images", { state: "gone" });
 expect(commands(app).filter((c) => c.type === "message.send" || c.type === "message.send-images")).toHaveLength(0);

 await app.paste(input, { files: ["apps/desktop/tests/fixtures/paste-no-mime.bin"] });
 await app.waitFor("id:composer-images");
 expect(app.count("id:composer-remove-image")).toBe(1);
 expect(app.shows("label:移除 paste-no-mime.bin")).toBe(true);
 expect(commands(app).filter((c) => c.type === "message.send" || c.type === "message.send-images")).toHaveLength(0);

 await app.press("id:composer-send");
 await app.waitFor("id:composer-images", { state: "gone" });
 const sent = commands(app).filter((c) => c.type === "message.send-images");
 expect(sent).toHaveLength(1);
 expect(sent[0]).toMatchObject({ botId: "xiaocai", threadId: "dm:xiaocai", text: "草稿前文" });
 const imgList = sent[0]?.images;
 if (!Array.isArray(imgList) || imgList.length !== 1) throw new Error("Expected 1 sent image");
 expect(imgList[0]).toMatchObject({ name: "paste-no-mime.bin" });
 expect(JSON.stringify(imgList[0])).toContain('"data":"iVBORw0KGgo');
});

test("extracts data URI image from pasted HTML into composer draft and removes cleanly", async () => {
 const app = await open("../FixtureApp.tsx", desktop);
 await app.waitFor("id:message-m1");
 await app.paste("id:composer-input", {
  html: '<img alt="shot" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+A8AAwUBAO+ip1sAAAAASUVORK5CYII=">',
 });
 await app.waitFor("id:composer-images");
 expect(app.count("id:composer-remove-image")).toBe(1);
 expect(commands(app).filter((c) => c.type === "message.send" || c.type === "message.send-images")).toHaveLength(0);
 await app.press("id:composer-remove-image");
 await app.waitFor("id:composer-images", { state: "gone" });
});

test("pastes file URLs alongside images and sends only the attachments kept in the draft", async () => {
 const zipUri = "file:///tmp/report%20archive.zip";
 const htmlUri = "file:///tmp/report.html";
 const zip = { name: "report archive.zip", data: "UEs=", size: 2 };
 const html = { name: "report.html", data: "PHA+", size: 3 };
 const app = await open("../FixtureApp.tsx", { ...desktop, host: { params: {
  pastedChatFiles: { [zipUri]: zip, [htmlUri]: html },
 } } });
 const input = "id:composer-input";
 await app.waitFor("id:message-m1");
 await app.type(input, "保留文字草稿");
 await app.paste(input, {
  uris: [zipUri, htmlUri],
  files: ["apps/desktop/tests/fixtures/paste-sample.png"],
 });
 await app.waitFor("label:移除 report archive.zip");
 await app.waitFor("label:移除 report.html");
 await app.waitFor("id:composer-images");
 await app.host.send("refresh-snapshot");
 expect(app.count("id:composer-remove-file")).toBe(2);
 expect(app.value(input)).toBe("保留文字草稿");
 const sends = () => commands(app).filter(c => typeof c.type === "string" && c.type.startsWith("message.send"));
 expect(sends()).toHaveLength(0);

 await app.press("label:移除 report.html");
 await app.press("id:composer-send");
 await app.waitFor("id:composer-files", { state: "gone" });
 expect(sends()).toHaveLength(1);
 expect(sends()[0]).toMatchObject({
  type: "message.send-files", botId: "xiaocai", threadId: "dm:xiaocai", text: "保留文字草稿",
  files: [{ name: zip.name, data: zip.data }], images: [{ name: "paste-sample.png" }],
 });
});
