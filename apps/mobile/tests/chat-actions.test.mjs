import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { readMobileAppSource } from "./app-source.mjs";
import { fileURLToPath } from "node:url";
import { CoordinatorServer } from "../../../packages/coordinator/src/server.ts";
import { DeepBotApp } from "../../../packages/agent/src/runtime/app.ts";
import { createDeterministicTestModels } from "../../../packages/agent/test/multihost-models.ts";
import { loginDevice } from "../../../packages/agent/src/multihost/device-session.ts";
import { deviceIdentity, signChallenge } from "../ui/crypto.ts";
import { coordinatorPost, DeviceRelay } from "../ui/relay.ts";
import {
  computeMessageMenuLayout,
  copyableText,
  createReplyDraft,
  formatMessagePreviewText,
  projectMessage,
  quotePreview,
  resolveMessageWorkBadge,
  resolveReplySummary,
} from "../ui/messages.ts";

async function until(fn, label = "condition") {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

test("mobile message quote and copy helpers normalize previews, handle pure images, and preserve raw body", () => {
  const botLine = {
    id: "m-bot",
    mine: false,
    kind: "text",
    text: "**你好**\n第二行\t内容",
    time: 100,
    workId: "work-42",
  };
  const userLine = {
    id: "m-user",
    mine: true,
    kind: "text",
    text: "我的原始问题",
    time: 90,
  };
  const imageOnlyLine = {
    id: "m-img",
    mine: false,
    kind: "text",
    text: "",
    time: 110,
    images: [{ id: "sha1", name: "photo.png", mimeType: "image/png" }],
  };
  const longLine = {
    id: "m-long",
    mine: false,
    kind: "text",
    text: "字".repeat(600),
    time: 120,
  };

  assert.equal(quotePreview(botLine), "**你好** 第二行 内容");
  assert.equal(quotePreview(imageOnlyLine), "图片");
  assert.equal(quotePreview({ text: "   \n ", images: [] }), "");
  assert.equal(Array.from(quotePreview(longLine)).length, 500);

  assert.deepEqual(createReplyDraft(botLine), {
    messageId: "m-bot",
    text: "**你好** 第二行 内容",
    workId: "work-42",
  });
  assert.deepEqual(createReplyDraft(userLine), {
    messageId: "m-user",
    text: "我的原始问题",
  });

  // projectMessage preserves explicit workRole, infers legacy workRole from kind, normalizes whitespace, and drops blank titles.
  const deliveryLine = projectMessage({
    id: "m-del", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" },
    kind: "result", text: "交付正文", createdAt: 130, requestId: "delivery:1",
    workId: "w-1", workTitle: "整理\n清单",
  });
  const receiptLine = projectMessage({
    id: "m-rec", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" },
    kind: "text", text: "已排队", createdAt: 131, requestId: "work-send-ack:1",
    workId: "w-1", workTitle: "整理清单", workRole: "receipt",
  });
  const blankTitleLine = projectMessage({
    id: "m-blank", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" },
    kind: "result", text: "无有效标题", createdAt: 132, requestId: "delivery:blank",
    workId: "w-1", workTitle: "   \n\t ",
  });
  assert.equal(deliveryLine.workRole, "delivery");
  assert.equal(deliveryLine.workTitle, "整理 清单");
  assert.equal(receiptLine.workRole, "receipt");
  assert.equal(blankTitleLine.workTitle, undefined);
  assert.equal(blankTitleLine.workRole, undefined);

  assert.deepEqual(resolveMessageWorkBadge(deliveryLine), {
    role: "delivery",
    title: "整理 清单",
    label: "事项交付 · 整理 清单",
  });
  assert.deepEqual(resolveMessageWorkBadge(receiptLine), {
    role: "receipt",
    title: "整理清单",
    label: "事项动态 · 整理清单",
  });
  assert.equal(resolveMessageWorkBadge(blankTitleLine), null);
  assert.equal(resolveMessageWorkBadge({ ...deliveryLine, mine: true }), null);
  assert.equal(resolveMessageWorkBadge(botLine), null);

  // Prefers server-captured replyText, falls back to loaded target message, returns undefined when missing.
  assert.equal(
    resolveReplySummary({ id: "r1", mine: true, kind: "text", text: "ok", time: 200, replyTo: "m-bot", replyText: "服务端\n摘要" }, [botLine]),
    "服务端 摘要",
  );
  assert.equal(
    resolveReplySummary({ id: "r2", mine: true, kind: "text", text: "ok", time: 201, replyTo: "m-user" }, [userLine, botLine]),
    "我的原始问题",
  );
  assert.equal(
    resolveReplySummary({ id: "r3", mine: true, kind: "text", text: "ok", time: 202, replyTo: "missing" }, [userLine]),
    undefined,
  );

  // Copy preserves exact message body including markdown and newlines.
  assert.equal(copyableText(botLine), "**你好**\n第二行\t内容");
  assert.equal(copyableText(userLine), "我的原始问题");

  // Map-backed lookup matches array lookup identically.
  const lineMap = new Map([botLine, userLine].map(line => [line.id, line]));
  assert.equal(
    resolveReplySummary({ id: "r4", mine: true, kind: "text", text: "ok", time: 203, replyTo: "m-user" }, lineMap),
    "我的原始问题",
  );
});

test("Android DeviceRelay forwards quotes for both Bot and user messages and syncs replyTo/replyText via delta and history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-android-quote-"));
  const server = new CoordinatorServer({ dbPath: ":memory:", host: "127.0.0.1", port: 0 });
  let pc, link;
  try {
    const { baseUrl: coordinatorUrl } = await server.start();
    const email = "phone@example.test", password = "isolated-account";
    server.auth.provisionAccount(email, password);
    const id = await deviceIdentity("Android 手机");
    const post = coordinatorPost(coordinatorUrl);
    const credentials = await loginDevice(id, { coordinatorUrl, email, password }, post, challenge => signChallenge(id, challenge));
    let online = [], connected = false;
    const packets = [];
    link = new DeviceRelay({ identity: id, credentials }, {
      directory(list) { online = list; connected = true; },
      disconnected() { connected = false; },
      packet(from, packet) { packets.push({ from, packet }); },
      revoked() {},
    });
    link.start();
    await until(() => connected, "phone relay connected");

    const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guard") };
    pc = await DeepBotApp.open({
      dataDir: join(dir, "pc"),
      provider: "test",
      modelId: "test-model",
      tickMs: 20,
      debounceMs: 10,
      hostGuardEnv: env,
      multihost: { env },
      models: createDeterministicTestModels("PC").models,
      emit() {},
    });
    await pc.command({ type: "account.login", requestId: "pc-login", coordinatorUrl, email, password, deviceLabel: "PC" });
    const host = (await until(() => online.find(h => h.online), "PC host online")).hostId;
    const listing = await link.request(host, { kind: "directory.sync.req", requestId: randomUUID(), directoryVersion: 2, panelVersion: 1, previews: true });
    assert.equal(listing.kind, "directory.page");
    const bot = listing.bots.find(b => b.id === "xiaocai");
    assert.ok(bot);

    const forward = (command) =>
      link.request(host, { kind: "command.fwd", requestId: randomUUID(), command, expectedEpoch: bot.ownerEpoch });
    const watchId = randomUUID();
    const initial = await forward({ type: "message.history", requestId: watchId, threadId: bot.threadId, limit: 10 });
    assert.equal(initial.ok, true);

    // Seed one user message, one Bot receipt, one Bot delivery, and one pure-image message.
    const work = await pc.createWork("xiaocai", {
      title: "引用验证事项",
      goal: "检查引用字段",
      criteria: ["完成"],
      assignee: "self",
    }, "seed-work");
    const userMsgId = "msg-seed-user";
    const botMsgId = "msg-seed-bot";
    const deliveryMsgId = "msg-seed-delivery";
    const imgMsgId = "msg-seed-img";
    await pc.mutate(l => {
      const now = Date.now();
      l.data.messages.push(
        { id: userMsgId, threadId: bot.threadId, author: { kind: "person", id: "me" }, kind: "text", text: "用户原文第一行\n第二行", createdAt: now - 30, requestId: "seed-u" },
        { id: botMsgId, threadId: bot.threadId, author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "**Bot 回复**\n明细", createdAt: now - 20, requestId: "seed-b", workId: work.id, workTitle: work.title, workRole: "receipt" },
        { id: deliveryMsgId, threadId: bot.threadId, author: { kind: "bot", id: "xiaocai" }, kind: "result", text: "交付成果正文", createdAt: now - 15, requestId: "seed-d", workId: work.id, workTitle: work.title, workRole: "delivery" },
        { id: imgMsgId, threadId: bot.threadId, author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "", createdAt: now - 10, requestId: "seed-i", images: [{ id: "img-sha", name: "shot.png", mimeType: "image/png" }] },
      );
    });

    // 1. Quote the Bot message (carrying workId).
    const reqQuoteBot = "peer:" + randomUUID();
    const resQuoteBot = await forward({
      type: "message.send",
      requestId: reqQuoteBot,
      botId: bot.id,
      threadId: bot.threadId,
      text: "追问这条 Bot 回复",
      replyTo: botMsgId,
      workId: work.id,
    });
    assert.equal(resQuoteBot.ok, true);

    // 2. Quote the User message.
    const reqQuoteUser = "peer:" + randomUUID();
    const resQuoteUser = await forward({
      type: "message.send",
      requestId: reqQuoteUser,
      botId: bot.id,
      threadId: bot.threadId,
      text: "补充我自己那条",
      replyTo: userMsgId,
    });
    assert.equal(resQuoteUser.ok, true);

    // 3. Send image message quoting the pure-image message.
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const reqQuoteImg = "peer:" + randomUUID();
    const resQuoteImg = await forward({
      type: "message.send-images",
      requestId: reqQuoteImg,
      botId: bot.id,
      threadId: bot.threadId,
      text: "针对那张图",
      replyTo: imgMsgId,
      images: [{ name: "reply.png", data: png }],
    });
    assert.equal(resQuoteImg.ok, true);

    await until(() => {
      const msgs = packets.flatMap(({ packet: p }) => p.kind === "event.push" && p.stream?.requestId === watchId ? p.event.messages : []);
      return msgs.some(m => m.requestId === reqQuoteBot)
        && msgs.some(m => m.requestId === reqQuoteUser)
        && msgs.some(m => m.requestId === reqQuoteImg);
    }, "thread.delta delivers all three quoted messages");

    const snap = await pc.ledgerSnapshot();
    const savedBotQuote = snap.data.messages.find(m => m.requestId === reqQuoteBot);
    const savedUserQuote = snap.data.messages.find(m => m.requestId === reqQuoteUser);
    const savedImgQuote = snap.data.messages.find(m => m.requestId === reqQuoteImg);
    assert.equal(savedBotQuote?.replyTo, botMsgId);
    assert.equal(savedBotQuote?.replyText, "**Bot 回复** 明细");
    assert.equal(savedBotQuote?.workId, work.id);
    assert.equal(savedUserQuote?.replyTo, userMsgId);
    assert.equal(savedUserQuote?.replyText, "用户原文第一行 第二行");
    assert.equal(savedImgQuote?.replyTo, imgMsgId);
    assert.equal(savedImgQuote?.replyText, "图片");
    assert.equal(savedImgQuote?.images?.length, 1);

    const reloaded = await forward({ type: "message.history", requestId: randomUUID(), threadId: bot.threadId, limit: 10 });
    assert.equal(reloaded.ok, true);
    const histBotQuote = reloaded.event.messages.find(m => m.requestId === reqQuoteBot);
    const histUserQuote = reloaded.event.messages.find(m => m.requestId === reqQuoteUser);
    const histImgQuote = reloaded.event.messages.find(m => m.requestId === reqQuoteImg);
    const histReceipt = reloaded.event.messages.find(m => m.id === botMsgId);
    const histDelivery = reloaded.event.messages.find(m => m.id === deliveryMsgId);
    assert.equal(histBotQuote?.replyTo, botMsgId);
    assert.equal(histBotQuote?.replyText, "**Bot 回复** 明细");
    assert.equal(histUserQuote?.replyTo, userMsgId);
    assert.equal(histUserQuote?.replyText, "用户原文第一行 第二行");
    assert.equal(histImgQuote?.replyTo, imgMsgId);
    assert.equal(histImgQuote?.replyText, "图片");
    // Sync preserves desktop workTitle and workRole across DeviceRelay history into mobile projection.
    assert.deepEqual(resolveMessageWorkBadge(projectMessage(histReceipt)), {
      role: "receipt",
      title: "引用验证事项",
      label: "事项动态 · 引用验证事项",
    });
    assert.deepEqual(resolveMessageWorkBadge(projectMessage(histDelivery)), {
      role: "delivery",
      title: "引用验证事项",
      label: "事项交付 · 引用验证事项",
    });
  } finally {
    link?.stop();
    await pc?.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("floating long-press preview layout keeps normal bubbles anchored, clamps edges, and truncates super-long messages with ellipsis", () => {
  // 1. Normal middle-screen message stays near anchor.top and is not truncated.
  const normal = computeMessageMenuLayout({
    anchor: { top: 280, height: 84 },
    viewportHeight: 860,
    topInset: 48,
    bottomInset: 24,
    hasWorkTitle: false,
    imageCount: 0,
    text: "一条普通的短回复",
    markdown: true,
  });
  assert.equal(normal.top, 280);
  assert.equal(normal.truncated, false);
  assert.ok(normal.top + 84 + normal.menuGap + 108 <= 860 - 24 - 16);

  // 2. Bottom-edge message shifts upward so both Quote and Copy stay inside usable bounds.
  const bottomEdge = computeMessageMenuLayout({
    anchor: { top: 710, height: 96 },
    viewportHeight: 860,
    topInset: 48,
    bottomInset: 24,
    hasWorkTitle: false,
    imageCount: 0,
    text: "贴近屏幕底部的用户消息",
    markdown: false,
    measuredPreviewHeight: 96,
    measuredMenuHeight: 108,
  });
  assert.ok(bottomEdge.top < 710);
  assert.ok(bottomEdge.top + 96 + bottomEdge.menuGap + 108 <= 860 - 24 - 16);

  // 3. Top-edge / scrolled-above-header message clamps to topInset + margin.
  const topEdge = computeMessageMenuLayout({
    anchor: { top: 12, height: 70 },
    viewportHeight: 860,
    topInset: 48,
    bottomInset: 24,
    hasWorkTitle: false,
    imageCount: 0,
    text: "贴近顶部的消息",
    markdown: true,
  });
  assert.equal(topEdge.top, 48 + 16);

  // 4. Keyboard-open / short viewport shrinks maxBubbleHeight and keeps menu above bottomInset.
  const keyboardOpen = computeMessageMenuLayout({
    anchor: { top: 260, height: 260 },
    viewportHeight: 860,
    topInset: 48,
    bottomInset: 340,
    hasWorkTitle: false,
    imageCount: 0,
    text: "第一段内容\n\n第二段内容\n\n第三段内容\n\n第四段内容\n\n第五段内容\n\n第六段内容",
    markdown: true,
  });
  assert.equal(keyboardOpen.truncated, true);
  assert.ok(keyboardOpen.maxBubbleHeight <= Math.round((860 - 340 - 16 - (48 + 16)) * 0.38) + 1);
  assert.ok(keyboardOpen.top + keyboardOpen.maxBubbleHeight + keyboardOpen.menuGap + 108 <= 860 - 340 - 16);

  // 5. Super-long multi-paragraph markdown message truncates with ellipsis while preserving original quote & copy content.
  const paragraphs = Array.from({ length: 14 }, (_, i) => `### 第 ${i + 1} 节\n- **要点 ${i + 1}**：详细说明 [链接](https://example.com/${i + 1})`).join("\n\n");
  const fullText = `${paragraphs}\n\n【尾段校验码-LONG-END-999】`;
  const superLong = computeMessageMenuLayout({
    anchor: { top: 120, height: 1200 },
    viewportHeight: 860,
    topInset: 48,
    bottomInset: 24,
    hasWorkTitle: true,
    workRole: "delivery",
    imageCount: 0,
    text: fullText,
    markdown: true,
  });
  assert.equal(superLong.truncated, true);
  assert.ok(superLong.maxBubbleHeight <= 280);
  assert.ok(superLong.previewText.endsWith("…"));
  assert.ok(!superLong.previewText.includes("【尾段校验码-LONG-END-999】"));
  assert.ok(!superLong.previewText.includes("**"));
  assert.ok(superLong.top + superLong.maxBubbleHeight + superLong.menuGap + 108 <= 860 - 24 - 16);

  const deliveryPreview = computeMessageMenuLayout({
    anchor: { top: 120, height: 320 },
    viewportHeight: 600,
    topInset: 40,
    bottomInset: 180,
    hasWorkTitle: true,
    workRole: "delivery",
    imageCount: 0,
    text: "一\n二\n三\n四\n五\n六",
    markdown: true,
  });
  const receiptPreview = computeMessageMenuLayout({
    anchor: { top: 120, height: 320 },
    viewportHeight: 600,
    topInset: 40,
    bottomInset: 180,
    hasWorkTitle: true,
    workRole: "receipt",
    imageCount: 0,
    text: "一\n二\n三\n四\n五\n六",
    markdown: true,
  });
  assert.ok(deliveryPreview.maxLines <= receiptPreview.maxLines);

  const longLine = { id: "m-super", mine: false, kind: "text", text: fullText, time: 999, workId: "w-1" };
  assert.equal(copyableText(longLine), fullText);
  assert.ok(createReplyDraft(longLine).text.includes("第 1 节"));

  const cleanShort = formatMessagePreviewText("**加粗** [标题](https://a.test)\n第二行", true, 5);
  assert.equal(cleanShort.sliced, false);
  assert.equal(cleanShort.text, "加粗 标题\n第二行");
});

test("mobile App.tsx wires floating message preview, backdrop, and two-item menu actions", () => {
  const mobileDir = join(dirname(fileURLToPath(import.meta.url)), "..");
  const appSource = readMobileAppSource(mobileDir);
  for (const id of [
    "mobile-message-menu-backdrop",
    "mobile-message-menu-preview",
    "mobile-message-menu-preview-text",
    "mobile-message-menu",
    "mobile-message-action-quote",
    "mobile-message-action-copy",
  ]) {
    assert.ok(appSource.includes(id), `App.tsx missing ${id}`);
  }
});
