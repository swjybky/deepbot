import assert from "node:assert/strict";
import test from "node:test";
import { hasBlockMarkdown, plainSummary } from "../ui/text.ts";

test("home summaries drop markdown marks and list numbers", () => {
  assert.equal(plainSummary("1. 第 1 项 2. 第 2 项"), "第 1 项 第 2 项");
  assert.equal(plainSummary("## 结论 **先发** `v2`\n- 再看数据"), "结论 先发 v2 再看数据");
  assert.equal(plainSummary("预计 3.5 小时，-5 度"), "预计 3.5 小时，-5 度");
});

test("replies with lists, quotes, code or tables take the full bubble width", () => {
  for (const text of ["1. 第一项\n2. 第二项", "要点：\n- 甲\n- 乙", "> 引用", "```\ncode\n```", "| a | b |"]) assert.equal(hasBlockMarkdown(text), true, text);
  for (const text of ["收到，这是电脑上的回复", "预计 3.5 小时", "-5 度"]) assert.equal(hasBlockMarkdown(text), false, text);
});
