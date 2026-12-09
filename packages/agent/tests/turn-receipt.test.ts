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

test("TurnReceiptAccumulator does not report stale tool error after pass fails and retries in the same turn", () => {
  const acc = new TurnReceiptAccumulator();
  acc.recordToolResult({
    name: "work_start",
    isError: false,
    receipt: true,
  });
  acc.recordToolResult({
    name: "pass",
    isError: true,
    errorDetail: "参数无效：unknown field",
  });
  acc.recordToolResult({
    name: "pass",
    isError: false,
  });
  assert.equal(acc.needsFallback(), false, "pass failure followed by successful pass retry must not trigger fallback error");
  assert.equal(acc.errors.size, 0);
});

test("TurnReceiptAccumulator does not emit user-facing tool error when silent control tool pass fails after delivery", () => {
  const acc = new TurnReceiptAccumulator();
  acc.recordToolResult({
    name: "say",
    isError: false,
    receipt: true,
  });
  acc.recordToolResult({
    name: "pass",
    isError: true,
    errorDetail: "参数无效：expected string, got null",
  });
  assert.equal(acc.needsFallback(), false, "pass failure after explicit say delivery must not emit false tool failure");
  assert.equal(acc.errors.size, 0);

  // Even when pass fails before work_start and is not retried, delivery suppresses false pass error.
  const acc2 = new TurnReceiptAccumulator();
  acc2.recordToolResult({
    name: "pass",
    isError: true,
    errorDetail: "参数无效：unknown field",
  });
  acc2.recordToolResult({
    name: "work_start",
    isError: false,
    receipt: true,
  });
  assert.equal(acc2.needsFallback(), false);
  assert.equal(acc2.errors.size, 0);
});

test("TurnReceiptAccumulator keeps genuine unconfirmed tool errors even after pass succeeds, and falls back without false tool error when undelivered", () => {
  const acc = new TurnReceiptAccumulator();
  acc.recordToolResult({
    name: "read_file",
    isError: true,
    errorDetail: "ENOENT",
  });
  acc.recordToolResult({
    name: "pass",
    isError: false,
  });
  assert.equal(acc.needsFallback(), true);
  assert.equal(acc.fallbackText(), "读取文件失败，未能确认结果。");

  // Unknown non-control tool failure still reports fallback until retried and succeeded.
  const accUnknown = new TurnReceiptAccumulator();
  accUnknown.recordToolResult({
    name: "say",
    isError: false,
    receipt: true,
  });
  accUnknown.recordToolResult({
    name: "custom_tool",
    isError: true,
    errorDetail: "boom",
  });
  accUnknown.recordToolResult({
    name: "pass",
    isError: false,
  });
  assert.equal(accUnknown.needsFallback(), true);
  assert.equal(accUnknown.fallbackText(), "工具调用失败，未能确认结果。");

  accUnknown.recordToolResult({
    name: "custom_tool",
    isError: false,
  });
  assert.equal(accUnknown.needsFallback(), false);
  assert.equal(accUnknown.errors.size, 0);

  // Undelivered turn with only pass failure still falls back, with no-result message instead of false tool error.
  const accUndelivered = new TurnReceiptAccumulator();
  accUndelivered.recordToolResult({
    name: "pass",
    isError: true,
    errorDetail: "参数无效：unknown field",
  });
  assert.equal(accUndelivered.needsFallback(), true);
  assert.equal(accUndelivered.fallbackText(), "这次请求没有生成可向你确认的结果。");
});

test("a delivered work receipt followed by pass supersedes earlier lookup failures", () => {
  for (const name of ["work_start", "work_send", "work_review"]) {
    const acc = new TurnReceiptAccumulator();
    acc.recordToolResult({ name: "read_file", isError: true });
    acc.recordToolResult({ name: "history_search", isError: true });
    acc.recordToolResult({ name: "read_tool_output", isError: true });
    acc.recordToolResult({ name, isError: false, receipt: true });
    acc.recordToolResult({ name: "pass", isError: false });
    assert.equal(acc.needsFallback(), false, `${name}: ${acc.fallbackText()}`);
  }
});

test("a work receipt preserves action errors and lookup failures that follow delivery", () => {
  const acc = new TurnReceiptAccumulator();
  acc.recordToolResult({ name: "read_file", isError: true });
  acc.recordToolResult({ name: "memory_set", isError: true, errorDetail: "缺少来源" });
  acc.recordToolResult({ name: "connector_call", isError: true });
  acc.recordToolResult({ name: "work_send", isError: false, receipt: true });
  acc.recordToolResult({ name: "list_files", isError: true });
  acc.recordToolResult({ name: "pass", isError: false });
  assert.equal(acc.needsFallback(), true);
  assert.equal(acc.fallbackText(), [
    "保存记忆失败：缺少来源",
    "调用连接器失败，未能确认结果。",
    "列出文件失败，未能确认结果。",
  ].join("\n"));
});
