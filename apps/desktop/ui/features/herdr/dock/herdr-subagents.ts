import type { HerdrChatItem, HerdrChatTool } from "../../../state/herdr";
import { formatElapsedDuration, isSubagentTool, normalizeStepTool, prettyToolName } from "../herdr-chat-model";
import { parseInlineFileLink } from "./herdr-links";

export type DockAgent = {
  id: string;
  title: string;
  item: HerdrChatItem;
  paths: string[];
  status: "running" | "completed" | "failed";
  model: string;
  startedAt: number;
  durationMs: number | undefined;
};

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

function metadata(result: string): Record<string, unknown> {
  if (result.trimStart().startsWith("{")) {
    try { return JSON.parse(result); } catch { /* Transcripts can truncate a tool result. */ }
  }
  return {};
}

export function resultPaths(result: string, meta = metadata(result)): string[] {
  const paths = new Set<string>();
  for (const entries of [meta.outputs, meta.files, meta.artifacts, meta.output_path]) {
    for (const entry of Array.isArray(entries) ? entries : [entries]) {
      const path = text(entry) || text(entry?.path ?? entry?.file_path);
      if (path) paths.add(path);
    }
  }
  // Free-form reports also link deliverables. Never scan the prompt for filenames.
  for (const match of result.matchAll(/\[[^\]\n]*\]\(([^)\n]+)\)/g)) {
    const link = parseInlineFileLink(match[1]!);
    if (link) paths.add(link.path);
  }
  return [...paths];
}

// Older desktop transcripts do not record completion times.
function agentRow(item: HerdrChatItem, tool: HerdrChatTool & { started_at?: string; completed_at?: string }): DockAgent {
  const input = tool.input ?? {};
  const result = tool.result ?? "";
  const meta = metadata(result);
  const title = text(input.description) || text(tool.summary) || text(input.task_name)
    || text(input.subagent_type) || text(input.role ?? input.Role) || prettyToolName(tool.name);
  const startedAt = Date.parse(tool.started_at || item.time || "");
  const status = tool.is_error || meta.status === "failed" ? "failed" : !tool.done ? "running" : "completed";
  const duration = meta.duration_ms ?? meta.durationMs ?? /\bduration_ms:\s*(\d+)/.exec(result)?.[1];
  const end = tool.completed_at ?? (tool.started_at ? item.time : undefined);
  const ms = typeof duration === "number" || text(duration) ? Number(duration) : Date.parse(end ?? "") - startedAt;
  return {
    id: tool.id || item.id, title, item, status, startedAt,
    model: text(meta.model) || text(input.model ?? input.Model),
    paths: status === "completed" ? resultPaths(result, meta) : [],
    durationMs: Number.isFinite(ms) && ms >= 0 ? ms : undefined,
  };
}

export function subagents(items: readonly HerdrChatItem[]): DockAgent[] {
  const rows = new Map<string, DockAgent>();
  const background = new Map<string, DockAgent | null>();
  const spawned = new Map<string, DockAgent>();
  for (const item of items) {
    const tool = item.tool;
    if (!tool || (item.kind !== "tool" && item.kind !== "notice")) continue;
    // A Codex spawn receipt only confirms launch. wait_agent carries the final reports.
    if (spawned.size && normalizeStepTool(tool.name) === "wait_agent") {
      const statuses = metadata(tool.result ?? "").status;
      if (!statuses || typeof statuses !== "object") continue;
      for (const [id, state] of Object.entries(statuses)) {
        const agent = spawned.get(id);
        if (!agent || !state || typeof state !== "object") continue;
        const failed = "failed" in state;
        if (!failed && !("completed" in state)) continue;
        const final = { ...agent.item.tool!, done: true, is_error: failed, result: text(state.failed ?? state.completed) };
        rows.set(agent.id, agentRow({ ...agent.item, tool: final }, final));
      }
      continue;
    }
    const spawn = /^spawn_(?:sub)?agent$/.test(normalizeStepTool(tool.name));
    if (!spawn && !isSubagentTool(tool)) continue;
    let row = agentRow(item, tool);
    if (spawn && row.status === "completed") {
      const id = text(metadata(tool.result ?? "").agent_id);
      if (id) {
        row = { ...row, status: "running", paths: [] };
        spawned.set(id, row);
      }
    }
    // Claude's completion notice uses a job ID. Keep the launch ID for detail lookup.
    const key = tool.background || item.kind === "notice"
      ? JSON.stringify([row.startedAt, tool.input?.description, tool.input?.prompt]) : "";
    if (tool.background) {
      const prior = background.get(key);
      background.set(key, prior === undefined || prior?.id === row.id ? row : null);
    } else if (item.kind === "notice") {
      const launch = background.get(key);
      if (launch && Number.isFinite(row.startedAt)) {
        const merged = { ...launch.item.tool!, done: true, result: tool.result ?? "", is_error: !!tool.is_error };
        row = { ...row, id: launch.id, title: launch.title, model: row.model || launch.model, item: { ...item, tool: merged } };
      }
    }
    rows.set(row.id, row);
  }
  return [...rows.values()].reverse();
}

export function agentDuration(agent: DockAgent, now: number): string {
  const ms = agent.status === "running" ? now - agent.startedAt : agent.durationMs;
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "耗时未知";
  return ms < 60000 ? Math.round(ms / 100) / 10 + " 秒" : formatElapsedDuration(ms / 1000);
}
