import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readMobileAppSource } from "./app-source.mjs";
import { activeWorkRows, activityCountBadge, applyActivityPanelResult, emptyActivityMenuState, parseMobileRoutineRow } from "../ui/activity-menu.ts";

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), "..");

test("activity menu state tracks active works and routines across snapshots and deltas", () => {
  const initial = applyActivityPanelResult(emptyActivityMenuState, {
    version: "v1",
    reset: true,
    rows: [
      { id: "w1", kind: "work", title: "整理 Android 样式", state: "进行中", revision: 1 },
      { id: "r-old", kind: "routine", title: "ignored-row" },
    ],
    sections: [
      { title: "即将进行", rows: ["每日早报", "每周巡检 · 已暂停"] },
      { title: "电脑", rows: ["我的 Linux"] },
    ],
    moreRoutines: false,
  });
  assert.deepEqual(activeWorkRows(initial).map(r => `${r.id}:${r.title}:${r.state}`), [
    "w1:整理 Android 样式:进行中",
  ]);
  assert.deepEqual(initial.routines, ["每日早报", "每周巡检 · 已暂停"]);
  assert.equal(initial.moreRoutines, false);

  const deltaWorksOnly = applyActivityPanelResult(initial, {
    version: "v2",
    rows: [{ id: "w2", kind: "work", title: "跑完验证", state: "排队", revision: 1 }],
    order: ["work:w2", "work:w1"],
  });
  assert.deepEqual(activeWorkRows(deltaWorksOnly).map(r => r.id), ["w2", "w1"]);
  assert.deepEqual(deltaWorksOnly.routines, ["每日早报", "每周巡检 · 已暂停"]);

  const deltaRoutinesUpdated = applyActivityPanelResult(deltaWorksOnly, {
    version: "v3",
    remove: ["work:w1"],
    order: ["work:w2"],
    sections: [{ title: "即将进行", rows: ["每日早报"] }, { title: "电脑", rows: ["我的 Linux"] }],
    moreRoutines: true,
  });
  assert.deepEqual(activeWorkRows(deltaRoutinesUpdated).map(r => r.id), ["w2"]);
  assert.deepEqual(deltaRoutinesUpdated.routines, ["每日早报"]);
  assert.equal(deltaRoutinesUpdated.moreRoutines, true);

  const emptied = applyActivityPanelResult(deltaRoutinesUpdated, {
    version: "v4",
    reset: true,
    rows: [],
    sections: [{ title: "即将进行", rows: [] }, { title: "电脑", rows: ["我的 Linux"] }],
    moreRoutines: false,
  });
  assert.deepEqual(activeWorkRows(emptied), []);
  assert.deepEqual(emptied.routines, []);
  assert.equal(emptied.moreRoutines, false);
});

test("parseMobileRoutineRow distinguishes scheduled and work_done routines across active and paused states", () => {
  assert.deepEqual(parseMobileRoutineRow("每日早报"), {
    title: "每日早报",
    kind: "schedule",
    paused: false,
  });
  assert.deepEqual(parseMobileRoutineRow("每周巡检 · 已暂停"), {
    title: "每周巡检",
    subtitle: "已暂停",
    kind: "schedule",
    paused: true,
  });
  assert.deepEqual(parseMobileRoutineRow("阶段二接力 · 等待「阶段一核对」完成"), {
    title: "阶段二接力",
    subtitle: "等待「阶段一核对」完成",
    kind: "work_done",
    paused: false,
  });
  assert.deepEqual(parseMobileRoutineRow("阶段二接力 · 等待「阶段一核对」 · 已暂停"), {
    title: "阶段二接力",
    subtitle: "已暂停 · 等待「阶段一核对」",
    kind: "work_done",
    paused: true,
  });
});

test("activity count badge formats running work counts for zero, active, overflow, and unavailable states", () => {
  assert.deepEqual(activityCountBadge({}, true), {
    count: 0,
    text: "0",
    active: false,
    accessibilityLabel: "事项与例行，进行中 0 件",
  });
  assert.deepEqual(activityCountBadge({ runningWorkCount: 0 }, true), {
    count: 0,
    text: "0",
    active: false,
    accessibilityLabel: "事项与例行，进行中 0 件",
  });
  assert.deepEqual(activityCountBadge({ runningWorkCount: 3 }, true), {
    count: 3,
    text: "3",
    active: true,
    accessibilityLabel: "事项与例行，进行中 3 件",
  });
  assert.deepEqual(activityCountBadge({ runningWorkCount: 120 }, true), {
    count: 120,
    text: "99+",
    active: true,
    accessibilityLabel: "事项与例行，进行中 120 件",
  });
  assert.deepEqual(activityCountBadge({ runningWorkCount: 2 }, false), {
    count: null,
    text: "–",
    active: false,
    accessibilityLabel: "事项与例行",
  });
  assert.deepEqual(activityCountBadge({ share: { grantId: "g1" } }, true), {
    count: null,
    text: "–",
    active: false,
    accessibilityLabel: "事项与例行",
  });
  assert.deepEqual(activityCountBadge({ share: { grantId: "g1" }, runningWorkCount: 1 }, true), {
    count: 1,
    text: "1",
    active: true,
    accessibilityLabel: "事项与例行，进行中 1 件",
  });
});

test("mobile UI contract keeps floating fade chat, borderless enlarged pinned bots, dual header actions, and 1.3.0 features", () => {
  const appSource = readMobileAppSource(mobileDir);
  const clientSource = readFileSync(join(mobileDir, "ui/client.ts"), "utf8");
  const nshConfig = JSON.parse(readFileSync(join(mobileDir, "nsh.json"), "utf8"));

  // The pinned tiles keep enlarged avatars and a single compact name. Message previews belong to the ordinary rows.
  assert.deepEqual(nshConfig.tailwind?.fontSize?.subhead, [18, 1.4]);
  const pinnedBlock = /testID="mobile-pinned-bots"[\s\S]*?<\/Scroll>/.exec(appSource)?.[0] ?? "";
  assert.ok(pinnedBlock.includes('testID="mobile-pinned-bots"'));
  assert.doesNotMatch(pinnedBlock, /border-b/);
  assert.doesNotMatch(/testID="mobile-pinned-bots"[\s\S]*?testID=\{`mobile-pinned-bot-/.exec(appSource)?.[0] ?? "", /border-b/);
  const pinnedButton = /<Pressable class="([^"]*)"\s+testID=\{`mobile-pinned-bot-\$\{b\(\)\.id\}`\}[\s\S]*?<\/Pressable>/.exec(appSource);
  const pinnedItem = pinnedButton?.[0] ?? "";
  assert.doesNotMatch(pinnedButton?.[1] ?? "", /\bbg-card\b|\bborder\b/);
  const pinnedAvatarSize = Number(/<Avatar bot=\{b\(\)\} size=\{(\d+)\}/.exec(pinnedItem)?.[1] ?? "0");
  const ordinaryBlock = /<Each of=\{others\(\)\}[\s\S]*?<\/Each>/.exec(appSource)?.[0] ?? "";
  const ordinaryAvatarSize = Number(/<Avatar bot=\{b\(\)\} size=\{(\d+)\}/.exec(ordinaryBlock)?.[1] ?? "0");
  assert.ok(pinnedAvatarSize >= 88 && ordinaryAvatarSize >= 56 && pinnedAvatarSize > ordinaryAvatarSize, `${pinnedAvatarSize} vs ${ordinaryAvatarSize}`);
  assert.match(pinnedItem, /line-clamp-1 text-center text-meta[^>]*>\{b\(\)\.name\}/);
  assert.doesNotMatch(pinnedItem, /summary\(b\(\)\)/);
  assert.match(ordinaryBlock, /\bmin-h-\[84px\]/);
  assert.match(ordinaryBlock, /\btext-subhead\b/);
  assert.match(ordinaryBlock, /\btext-meta\b/);
  assert.match(ordinaryBlock, /\btext-message\b/);
  assert.match(ordinaryBlock, /\{summary\(b\(\)\)\}/);

  // Left home avatar matches right '+' button size (`round`) and renders deterministic Bloub UserAvatar (no hardcoded "D").
  assert.match(appSource, /<Pressable class=\{round\} testID="mobile-account"[\s\S]*?<UserAvatar/);
  assert.match(clientSource, /export function accountAvatarSeed\(\)/);
  assert.doesNotMatch(clientSource, /export function accountInitial\(\) \{ return "D"; \}/);

  // Floating fade chat header + center Bot pill opens configuration + top-right running-work count opens works & routines.
  assert.match(appSource, /<Scroll class="absolute inset-0"[\s\S]*?testID="mobile-messages"/);
  assert.match(appSource, /backgroundImage: fade\(\)/);
  assert.match(appSource, /pointerEvents: "box-none"[\s\S]*?testID="mobile-chat-header"/);
  assert.match(appSource, /testID="mobile-chat-config"[\s\S]*?m\.showDetails\("configuration"\)/);
  assert.match(appSource, /testID="mobile-chat-activity"/);
  assert.match(appSource, /testID="mobile-chat-activity-count"/);
  const activityTrigger = /function ActivityMenu[\s\S]*?<ActivityList/.exec(appSource)?.[0] ?? "";
  assert.doesNotMatch(activityTrigger, /<Icon name="more"/);
  assert.doesNotMatch(activityTrigger, /\bbotFill\b/);
  assert.match(activityTrigger, /class=\{`\$\{round\} shadow-float`\}/);
  assert.match(activityTrigger, /badge\(\)\.active \? "font-bold text-foreground" : "font-medium text-faint-foreground"/);
  assert.match(appSource, /testID="mobile-activity-works"/);
  assert.match(appSource, /testID="mobile-activity-routines"/);

  // 1.3.0 features & reply progress remain intact.
  for (const marker of [
    "mobile-message-menu",
    "mobile-draft-reply",
    "MobileAttentionCard",
    "mobile-file-view",
    "ReplyProgress",
    "safeTop()",
  ]) {
    assert.ok(appSource.includes(marker), `missing ${marker}`);
  }
  assert.ok(nshConfig.capabilities?.clipboard === true);
  assert.ok(nshConfig.capabilities?.host?.includes("preview.begin"));
  assert.ok(nshConfig.tailwind?.shadow?.float);
});
