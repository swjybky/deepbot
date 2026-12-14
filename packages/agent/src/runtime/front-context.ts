import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

export const WORKSPACE_AGENTS_FILENAME = "AGENTS.md";
export const BOT_MD_FILENAME = "BOT.md";

/** Per-project BOT.md length caps to protect foreground context windows. */
export const BOT_MD_MAX_LINES = 200;
export const BOT_MD_MAX_CHARS = 12_000;
/** Hard cap for Bot workspace AGENTS.md so an oversized file cannot exhaust context. */
export const WORKSPACE_AGENTS_MAX_CHARS = 64 * 1024;

export type WorkspaceAgentsContext = {
  source: "workspace_file" | "bot_instructions";
  path?: string;
  content: string;
  truncated: boolean;
};

export type ProjectBotDoc =
  | {
      folder: string;
      status: "present";
      path: string;
      content: string;
      truncated: boolean;
    }
  | {
      folder: string;
      status: "missing";
      path: string;
    };

function readTextFileBoundedSync(
  filePath: string,
  maxBytes: number,
): { text: string; hitByteCap: boolean } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const info = fstatSync(fd);
    if (!info.isFile()) return undefined;
    const toRead = Math.min(info.size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const hitByteCap = info.size > maxBytes;
    let text = new TextDecoder("utf-8", { fatal: false }).decode(buf.subarray(0, offset));
    if (hitByteCap && text.endsWith("\uFFFD")) {
      text = text.slice(0, -1);
    }
    return { text, hitByteCap };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors on read-only handles.
      }
    }
  }
}

export function normalizeNewlines(raw: string): string {
  return raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function truncateDocument(
  raw: string,
  options: {
    maxLines?: number;
    maxChars: number;
    hitByteCap?: boolean;
    notice: string;
  },
): { content: string; truncated: boolean } {
  const normalized = normalizeNewlines(raw).trimEnd();
  let text = normalized;
  let truncated = Boolean(options.hitByteCap);

  if (options.maxLines !== undefined) {
    const lines = text.split("\n");
    if (lines.length > options.maxLines) {
      text = lines.slice(0, options.maxLines).join("\n");
      truncated = true;
    }
  }

  const chars = Array.from(text);
  if (chars.length > options.maxChars) {
    text = chars.slice(0, options.maxChars).join("");
    truncated = true;
  }

  if (!truncated) {
    return { content: text, truncated: false };
  }
  return {
    content: `${text}\n${options.notice}`,
    truncated: true,
  };
}

/**
 * Resolves the Bot's foreground persona & work rules from `<workspace>/AGENTS.md` on disk
 * (authoritative whenever non-empty), falling back to `bot.instructions` when the file is absent or empty.
 */
export function readWorkspaceAgents(
  workspace: string,
  fallbackInstructions = "",
  maxChars = WORKSPACE_AGENTS_MAX_CHARS,
): WorkspaceAgentsContext | undefined {
  const notice = `…（已截断：workspace/${WORKSPACE_AGENTS_FILENAME} 超出 ${maxChars} 字上限，仅保留前段内容）`;
  const trimmedWorkspace = workspace.trim();
  if (trimmedWorkspace) {
    const agentsPath = join(trimmedWorkspace, WORKSPACE_AGENTS_FILENAME);
    const readCapBytes = Math.max(maxChars * 4 + 4096, 64 * 1024);
    const loaded = readTextFileBoundedSync(agentsPath, readCapBytes);
    if (loaded && loaded.text.trim().length > 0) {
      const result = truncateDocument(loaded.text, {
        maxChars,
        hitByteCap: loaded.hitByteCap,
        notice,
      });
      return {
        source: "workspace_file",
        path: agentsPath,
        content: result.content,
        truncated: result.truncated,
      };
    }
  }

  const fallback = fallbackInstructions.trim();
  if (!fallback) return undefined;
  const result = truncateDocument(fallback, {
    maxChars,
    notice,
  });
  return {
    source: "bot_instructions",
    content: result.content,
    truncated: result.truncated,
  };
}

/**
 * Reads `<folder>/BOT.md` for each associated project folder with line & char protection.
 * Never falls back to `AGENTS.md` / `CLAUDE.md` and never throws on missing or unreadable files.
 */
export function readProjectBotDocs(
  folders: readonly string[],
  options?: { maxLines?: number; maxChars?: number },
): ProjectBotDoc[] {
  const maxLines = options?.maxLines ?? BOT_MD_MAX_LINES;
  const maxChars = options?.maxChars ?? BOT_MD_MAX_CHARS;
  const readCapBytes = Math.max(maxChars * 4 + 4096, 64 * 1024);
  const notice = `…（已截断：${BOT_MD_FILENAME} 超出篇幅上限 ${maxLines} 行 / ${maxChars} 字，仅保留前段内容）`;
  const seen = new Set<string>();
  const results: ProjectBotDoc[] = [];

  for (const rawFolder of folders) {
    const folder = rawFolder.trim();
    if (!folder || seen.has(folder)) continue;
    seen.add(folder);
    const botMdPath = join(folder, BOT_MD_FILENAME);
    const loaded = readTextFileBoundedSync(botMdPath, readCapBytes);
    if (!loaded || loaded.text.trim().length === 0) {
      results.push({ folder, status: "missing", path: botMdPath });
      continue;
    }
    const truncated = truncateDocument(loaded.text, {
      maxLines,
      maxChars,
      hitByteCap: loaded.hitByteCap,
      notice,
    });
    results.push({
      folder,
      status: "present",
      path: botMdPath,
      content: truncated.content,
      truncated: truncated.truncated,
    });
  }

  return results;
}

/** Formats per-folder BOT.md summaries (or explicit missing markers) for foreground dynamic state. */
export function formatProjectBotDocs(docs: readonly ProjectBotDoc[]): string {
  if (!docs.length) return "";
  return docs
    .map((doc) =>
      doc.status === "present"
        ? `### ${doc.path}\n${doc.content}`
        : `### ${doc.folder}（缺少 ${BOT_MD_FILENAME}）\n该关联文件夹根目录缺少 ${BOT_MD_FILENAME}（前台不加载项目 AGENTS.md；如需长期了解该项目全貌，可安排后台生成第一版 ${BOT_MD_FILENAME}）。`,
    )
    .join("\n\n");
}
