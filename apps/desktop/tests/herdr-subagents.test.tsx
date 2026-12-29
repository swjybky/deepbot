import { expect, test } from "nsh/test";
import type { HerdrChatItem, HerdrChatTool } from "../ui/state/herdr";
import { agentDuration, subagents } from "../ui/features/herdr/dock/herdr-subagents";

const time = "2026-01-01T00:00:00.000Z";
function call(id: string, fields: Partial<HerdrChatTool>): HerdrChatItem {
  return { id, kind: "tool", time, tool: { id, name: "Agent", done: true, ...fields } };
}

test("ordinary chat, task management and background shell jobs leave the subagent tab hidden", () => {
  expect(subagents([
    { id: "1", kind: "user", text: "Agent" },
    call("2", { name: "TaskOutput" }),
    { ...call("3", { name: "Bash", background: true }), kind: "notice" },
  ])).toEqual([]);
});

test("collapse updates by call ID across turns, newest first, exposing only successful outputs", () => {
  const rows = subagents([
    call("a", { done: false }),
    call("a", { input: { description: "制作网页", model: "verify-model" }, result: '{"outputs":["demo.html"],"duration_ms":3200}' }),
    { id: "user", kind: "user" },
    call("b", { name: "functions.invoke_subagent", done: false, result: "[draft](draft.md)" }),
    call("c", { name: "Task", is_error: true, result: '{"outputs":["failed.md"]}' }),
  ]);
  expect(rows.map(row => [row.id, row.status, row.paths])).toEqual([
    ["c", "failed", []], ["b", "running", []], ["a", "completed", ["demo.html"]],
  ]);
  const now = Date.parse(time) + 5000;
  expect(rows.map(row => agentDuration(row, now))).toEqual(["耗时未知", "5 秒", "3.2 秒"]);
  expect(rows[2]!.model).toBe("verify-model");
  expect(rows[2]!.title).toBe("制作网页");
});

test("background notices retain the original detail target and compute elapsed time from the launch", () => {
  const input = { description: "报告" };
  const launch = call("tool-id", { input: { ...input, model: "reporter" }, done: false, background: true });
  const tool = { id: "job-id", name: "Agent", done: true, input, started_at: time,
    result: "[交付物](file:///repo/my%20report.md) [外链](https://example.org/report.md)" };
  const rows = subagents([launch, { id: "notice", kind: "notice", tool, time: "2026-01-01T00:00:24.000Z" }]);
  expect(rows.length).toBe(1);
  const row = rows[0]!;
  expect([row.status, row.model, row.item.tool?.id, row.durationMs]).toEqual(["completed", "reporter", "tool-id", 24000]);
  expect(row.paths).toEqual(["/repo/my report.md"]);
});

test("Codex spawn receipts do not finish a child before its wait report arrives", () => {
  const launch = call("launch", { name: "spawn_agent", result: '{"agent_id":"child"}' });
  expect(subagents([launch])[0]!.status).toBe("running");
  const wait = call("wait", { name: "wait_agent", result: '{"status":{"child":{"completed":"[图表](chart.png)"}}}' });
  const rows = subagents([launch, wait]);
  expect(rows.map(row => [row.status, row.paths])).toEqual([["completed", ["chart.png"]]]);
});

test("foreground calls use their own completion times, never the next reply or current time", () => {
  const tool = {
    id: "pi", name: "Agent", done: true, completed_at: "2026-01-01T00:00:12.000Z",
    result: '{"files":["table.tsv"],"artifacts":[{"path":"chart.svg"}]}',
  };
  const [row] = subagents([{ id: "pi", time, kind: "tool", tool }, { id: "reply", kind: "assistant", time: "2026-01-01T00:03:00Z" }]);
  expect(row!.durationMs).toBe(12000);
  expect(row!.paths).toEqual(["table.tsv", "chart.svg"]);
});
