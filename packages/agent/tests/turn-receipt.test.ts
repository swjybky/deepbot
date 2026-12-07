import assert from "node:assert/strict";
import { test } from "node:test";
import { TurnReceiptAccumulator } from "../src/bot/turn-receipt.ts";

test("TurnReceiptAccumulator clears prior work_start failure when retried work_start succeeds in the same turn", () => {
  const acc = new TurnReceiptAccumulator();
  acc.recordToolResult({
    name: "work_start",
    isError: true,
    errorDetail: "请使用 Herdr 公布的智能体，或由用户明确点名要尝试的 antigravity",
  });
  assert.equal(acc.needsFallback(), true);
  assert.match(acc.fallbackText(), /发起事项失败/);

  acc.recordToolResult({
    name: "work_start",
    isError: false,
    receipt: true,
  });
  assert.equal(acc.needsFallback(), false, "successful retry of work_start must suppress stale failure bubble");
  assert.equal(acc.errors.size, 0);
});

test("TurnReceiptAccumulator keeps errors from other unretried tools and reports new failures after a prior success", () => {
  const acc = new TurnReceiptAccumulator();
  acc.recordToolResult({
    name: "memory_set",
    isError: true,
    errorDetail: "记忆必须引用当前会话的真实用户消息",
  });
  acc.recordToolResult({
    name: "work_start",
    isError: true,
    errorDetail: "第一次失败",
  });
  acc.recordToolResult({
    name: "work_start",
    isError: false,
    receipt: true,
  });
  assert.equal(acc.needsFallback(), true, "unrelated memory_set failure must remain");
  assert.match(acc.fallbackText(), /保存记忆失败/);
  assert.doesNotMatch(acc.fallbackText(), /发起事项失败/);

  // A subsequent failure of work_start in the same turn is still reported.
  acc.recordToolResult({
    name: "work_start",
    isError: true,
    errorDetail: "第二次发起事项失败",
  });
  assert.match(acc.fallbackText(), /发起事项失败：第二次发起事项失败/);
});

test("TurnReceiptAccumulator clears same-tool retry errors for work_reassign and preserves explicit say clearing all", () => {
  const acc = new TurnReceiptAccumulator();
  acc.recordToolResult({
    name: "work_reassign",
    isError: true,
    errorDetail: "目标执行器暂时不可用",
  });
  acc.recordToolResult({
    name: "work_reassign",
    isError: false,
    receipt: true,
  });
  assert.equal(acc.needsFallback(), false);
  assert.equal(acc.errors.size, 0);

  acc.recordToolResult({
    name: "work_cancel",
    isError: true,
    errorDetail: "事项不存在",
  });
  acc.recordToolResult({
    name: "say",
    isError: false,
    receipt: true,
  });
  assert.equal(acc.needsFallback(), false);
  assert.equal(acc.errors.size, 0);
});
