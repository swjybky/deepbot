import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { readMobileAppSource } from "./app-source.mjs";
import { fileURLToPath } from "node:url";
import { idleProgress, progressAccessibilityLabel } from "../ui/reply-progress.ts";

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), "..");

test("progressAccessibilityLabel preserves desktop status and active tool semantics without visible text", () => {
  assert.equal(progressAccessibilityLabel(idleProgress), "");
  assert.equal(progressAccessibilityLabel({ typing: true, tools: [], earlier: 0, seq: 1 }), "正在处理");
  assert.equal(progressAccessibilityLabel({ typing: true, activity: "thinking", tools: [], earlier: 0, seq: 2 }), "正在思考");
  assert.equal(
    progressAccessibilityLabel({
      typing: true,
      activity: "tool",
      tools: [
        { name: "current_time", state: "done" },
        { name: "web_read", state: "running" },
      ],
      earlier: 0,
      seq: 3,
    }),
    "正在使用工具，web_read 运行中",
  );
  assert.equal(
    progressAccessibilityLabel({
      typing: true,
      activity: "thinking",
      tools: [
        { name: "current_time", state: "done" },
        { name: "read_file", state: "failed" },
      ],
      earlier: 0,
      seq: 4,
    }),
    "正在思考，read_file 失败",
  );
});

test("mobile chat sending and reply indicators use desktop PulsingDots without visible process text", () => {
  const replySource = readFileSync(join(mobileDir, "ui/ReplyProgress.tsx"), "utf8");
  const appSource = readMobileAppSource(mobileDir);

  assert.match(replySource, /desktop\/ui\/components\/PulsingDots/);
  assert.match(replySource, /testID="mobile-reply-progress"/);
  assert.match(replySource, /testID="mobile-thinking-dot"/);
  assert.match(replySource, /accessibilityLabel=/);
  assert.doesNotMatch(replySource, /<Text\b/);
  assert.doesNotMatch(replySource, /电脑正在回复|正在回答/);

  assert.match(appSource, /desktop\/ui\/components\/PulsingDots/);
  assert.match(appSource, /testID="mobile-chat-send"/);
  assert.match(appSource, /testID="mobile-sending-dot"/);
  assert.match(appSource, /testID="mobile-notice"/);
  assert.match(appSource, /accessibilityLabel=/);
  assert.match(appSource, /"重试"/);
  assert.doesNotMatch(appSource, /发送中/);
  assert.doesNotMatch(appSource, /电脑正在回复|正在回答/);
});
