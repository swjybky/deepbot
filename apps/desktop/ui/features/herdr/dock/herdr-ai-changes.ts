import type { HerdrChatItem, HerdrChatTool } from "../../../state/herdr";
import { extractToolDiffBlocks } from "../herdr-chat-model";
import { absoluteFile } from "./herdr-links";

const categories = ["代码", "测试", "文档", "生成物"] as const;
type Category = typeof categories[number];
type Change = { path: string; added: number; removed: number; operations: number };

function category(path: string): Category {
  if (/(^|\/)(dist|build|target|coverage|node_modules|generated|__generated__|\.next|vendor)\/|(^|\/)(package-lock\.json|pnpm-lock\.yaml)$|\.(lock|map|snap)$|\.(min|gen|generated|pb)\./i.test(path)) return "生成物";
  if (/(^|\/)(__tests__|tests?|specs?|e2e)\/|(^|\/)test_|[._-](test|spec)\./i.test(path)) return "测试";
  if (/(^|\/)(docs?|documentation)\/|(^|\/)(readme|license|changelog)(\.|$)|\.(mdx?|markdown|rst|txt|adoc)$/i.test(path)) return "文档";
  return "代码";
}

// Tool inputs contain literal filesystem paths, not URL-encoded chat links.
export function relativePath(raw: string, root: string) {
  const path = raw.replaceAll("\\", "/");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path) || /[\x00-\x1f]/.test(path)) return "";
  if (absoluteFile(path) && !path.startsWith(root)) return "";
  const parts: string[] = [];
  for (const part of (absoluteFile(path) ? path.slice(root.length) : path).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.pop()) return "";
    } else parts.push(part);
  }
  return parts.join("/");
}

type Delta = { filePath: string; added: number; removed: number; partial?: boolean };

function toolChanges(tool: HerdrChatTool): Delta[] {
  let input = tool.input;
  if (!input) return [];
  // OMP can return one Edit with multiple files in edits[]. Each replacement
  // belongs to its own file even when the enclosing input names the first one.
  if (Array.isArray(input.edits) && /^(multi)?edit$/i.test(tool.name)) {
    const { edits, ...base } = input;
    return edits.flatMap(edit => edit && typeof edit === "object"
      ? toolChanges({ ...tool, name: "Edit", input: { ...base, ...edit } })
      : []);
  }
  // Never count the transcript bridge's truncation marker as a source line.
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string" && value.length > 4000 && value.endsWith("\n…")) {
      input = { ...input, [key]: value.slice(0, -2) };
    }
  }
  const changes: Delta[] = extractToolDiffBlocks({ ...tool, input }).filter(block => block.added || block.removed);
  const filePath = input.file_path ?? input.path;
  if (/^write$/i.test(tool.name) && input.content === "" && typeof filePath === "string") {
    changes.push({ filePath, added: 0, removed: 0 });
  }
  // Codex sends only a filename when deleting a file. The missing old
  // contents cannot be used to infer how many lines were removed.
  if (tool.name.endsWith("apply_patch") && typeof input.patch === "string") {
    for (const match of input.patch.matchAll(/^\*\*\* (Delete|Add) File: (.+)$/gm)) {
      const path = match[2]!.trim();
      if (!changes.some(block => block.filePath === path)) {
        changes.push({ filePath: path, added: 0, removed: 0, partial: match[1] === "Delete" });
      }
    }
  }
  if (input !== tool.input) for (const change of changes) change.partial = true;
  return changes;
}

export function aiChanges(items: readonly HerdrChatItem[], cwd: string) {
  const root = cwd.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
  const files = new Map<string, Change>();
  const seen = new Set<string>();
  let partial = false;
  const start = items.findLastIndex(item => item.kind === "user" && !item.queued);
  for (const item of items.slice(start + 1)) {
    const tool = item.tool;
    if (item.kind !== "tool" || !tool?.done || tool.is_error || seen.has(item.id)) continue;
    seen.add(item.id);
    const touched = new Set<string>();
    for (const block of toolChanges(tool)) {
      const path = relativePath(block.filePath, root);
      if (!path) continue;
      if (block.partial) partial = true;
      const file = files.get(path) ?? { path, added: 0, removed: 0, operations: 0 };
      file.added += block.added;
      file.removed += block.removed;
      if (!touched.has(path)) file.operations++;
      touched.add(path);
      files.set(path, file);
    }
    if (touched.size && Array.isArray(tool.input?.edits) && tool.input.edits.length === 50) partial = true;
  }
  const groups = categories.map(label => ({ label, files: [] as Change[], added: 0, removed: 0 }));
  let added = 0, removed = 0;
  for (const file of files.values()) {
    const group = groups[categories.indexOf(category(file.path))]!;
    group.files.push(file);
    group.added += file.added;
    group.removed += file.removed;
    added += file.added;
    removed += file.removed;
  }
  return { count: files.size, added, removed, groups: groups.filter(group => group.files.length), partial };
}
