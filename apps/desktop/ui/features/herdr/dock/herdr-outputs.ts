import type { HerdrChatItem } from "../../../state/herdr";
import type { HerdrDockIntent, HerdrFileReference } from "../../../state/herdr-dock";
import { normalizeStepTool, readToolPath } from "../herdr-chat-model";
import { relativePath } from "./herdr-ai-changes";
import { basename } from "./herdr-files";
import { isHtml } from "./herdr-links";
import { resultPaths, type DockAgent } from "./herdr-subagents";

const formats = {
  文档: /\.(md|markdown|mdx|rst|adoc|txt|rtf|pdf|docx?|odt|pptx?|odp|epub)$/i,
  网页: /\.html?$/i,
  图片: /\.(png|jpe?g|gif|webp|avif|heic|bmp|tiff?|ico)$/i,
  图表: /\.(svg|mmd|mermaid|drawio|excalidraw|dot)$/i,
  数据: /\.(csv|tsv|xlsx?|ods|json|jsonl|ndjson|geojson|parquet)$/i,
  音视频: /\.(mp[34]|wav|flac|ogg|m4a|aac|mov|webm|mkv)$/i,
};
export type OutputType = keyof typeof formats;
export const outputTypes = Object.keys(formats) as OutputType[];

export function outputType(path: string) {
  if (/(^|\/)\.|(^|\/)(node_modules|vendor|__pycache__)\//i.test(path)) return;
  const name = basename(path);
  if (/^(package(-lock)?|npm-shrinkwrap|composer|manifest|settings|launch|tasks|extensions|deno|vercel|firebase|angular|tsconfig(\..*)?|jsconfig(\..*)?)\.json$|(^|[.-])(config|lock|schema|rc)([.-]|$)|^(requirements.*|cmakelists)\.txt$/i.test(name)) return;
  return outputTypes.find(type => formats[type].test(name));
}

export type Output = { path: string; type: OutputType; time: number; agents: string[] };
export type FileEvent = { path: string; time: number; deleted?: boolean };

// Only inspect path metadata. Generating full line diffs here would redo W4 on every chat update.
export function fileEvents(items: readonly HerdrChatItem[]) {
  const events: FileEvent[] = [];
  for (const { kind, tool, time } of items) {
    if (kind !== "tool" || !tool?.done || tool.is_error) continue;
    const name = normalizeStepTool(tool.name).toLowerCase();
    const input = tool.input ?? {};
    const at = Date.parse(time ?? "") || 0;
    const add = (path: string, deleted = false) => {
      if (path) events.push({ path, time: at, deleted });
    };
    if (name === "apply_patch") {
      const patch = input.patch ?? input.input ?? input.content;
      if (typeof patch !== "string") continue;
      let previous = "";
      for (const match of patch.matchAll(/^\*\*\* (Update File|Add File|Delete File|Move to): (.+)$/gm)) {
        if (match[1] === "Move to") add(previous, true);
        previous = match[2]!.trim();
        add(previous, match[1] === "Delete File");
      }
    } else if (/^(write|write_file|write_to_file|edit|multiedit|edit_file|(multi_)?replace_file_content|create_file|delete_file)$/.test(name)) {
      const path = readToolPath(input);
      if (Array.isArray(input.edits) && input.edits.length) {
        for (const edit of input.edits) if (edit && typeof edit === "object") add(readToolPath(edit, path));
      } else add(path, name === "delete_file");
    } else if (/generate|export|render|save|convert|create|screenshot/.test(name)) {
      for (const path of resultPaths(tool.result ?? "")) add(path);
      for (const path of [input.output_path, input.output_file, input.output]) if (typeof path === "string") add(path);
    }
  }
  return events;
}

export function collectOutputs(items: readonly HerdrChatItem[], cwd: string, agents: DockAgent[], details = new Map<string, FileEvent[]>()) {
  if (!cwd) return [];
  const root = cwd.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
  const events: (FileEvent & { agent?: string })[] = fileEvents(items);
  for (const agent of agents) {
    const time = (agent.startedAt || 0) + (agent.durationMs ?? 0);
    for (const path of agent.paths) events.push({ path, time, agent: agent.id });
    for (const event of details.get(agent.id) ?? []) events.push({ ...event, agent: agent.id });
  }
  const files = new Map<string, Output>();
  for (const event of events.sort((a, b) => a.time - b.time)) {
    const path = relativePath(event.path, root);
    const type = outputType(path);
    if (!type) continue;
    const agents = files.get(path)?.agents ?? [];
    files.delete(path);
    if (event.deleted) continue;
    if (event.agent && !agents.includes(event.agent)) agents.push(event.agent);
    files.set(path, { path, type, time: event.time, agents });
  }
  return [...files.values()].reverse();
}

export function filterOutputs(files: Output[], type: OutputType | "全部", agent?: string) {
  return files.filter(file => (type === "全部" || file.type === type) && (!agent || file.agents.includes(agent)));
}

export function outputPreview(path: string, remote: boolean): HerdrDockIntent {
  return !remote && isHtml(path)
    ? { kind: "openBrowser", url: path, label: basename(path), newTab: true, preview: true }
    : { kind: "openFile", path, collapseTree: true };
}

export function outputReference(path: string): HerdrFileReference {
  return { id: "file:" + path, path, label: basename(path), kind: "file" };
}
