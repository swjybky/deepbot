import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { canonical, normalizeToolPathInput, PolicyError } from "../policy/gate.ts";
import {
  BOT_MD_FILENAME,
  BOT_MD_MAX_CHARS,
  BOT_MD_MAX_LINES,
  normalizeNewlines,
} from "./front-context.ts";

export const PROJECT_BOT_MD_ACTIONS = ["read", "create", "replace", "update_section"] as const;
export type ProjectBotMdAction = (typeof PROJECT_BOT_MD_ACTIONS)[number];

export type ProjectBotMdInput = {
  action: ProjectBotMdAction;
  folder?: string | undefined;
  path?: string | undefined;
  content?: string | undefined;
  section?: string | undefined;
  createIfMissing?: boolean | undefined;
};

export type ProjectBotMdSectionInfo = {
  level: number;
  heading: string;
  title: string;
  startLine: number;
  endLine: number;
};

export type ProjectBotMdReadResult =
  | {
      ok: true;
      action: "read";
      exists: true;
      folder: string;
      path: string;
      lines: number;
      chars: number;
      maxLines: number;
      maxChars: number;
      exceedsCap: boolean;
      sections: ProjectBotMdSectionInfo[];
      content: string;
    }
  | {
      ok: true;
      action: "read";
      exists: false;
      folder: string;
      path: string;
      maxLines: number;
      maxChars: number;
      note: string;
    };

export type ProjectBotMdWriteResult = {
  ok: true;
  action: "create" | "replace" | "update_section";
  folder: string;
  path: string;
  summary: string;
  section?: string;
  sectionCreated?: boolean;
  beforeLines: number;
  afterLines: number;
  addedLines: number;
  removedLines: number;
  chars: number;
  maxLines: number;
  maxChars: number;
  changedSections: string[];
};

export type ProjectBotMdResult = ProjectBotMdReadResult | ProjectBotMdWriteResult;

type AssociatedFolderEntry = {
  folder: string;
  canonicalFolder: string;
  existsAsDir: boolean;
};

type ResolvedTarget = {
  folder: string;
  canonicalFolder: string;
  path: string;
  canonicalPath: string;
  existsAsDir: boolean;
};

const ATX_HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;

function parseHeadingLine(line: string): { level: number; heading: string; title: string } | undefined {
  const match = ATX_HEADING_RE.exec(line);
  if (!match) return undefined;
  const level = match[1]!.length;
  const title = match[2]!.trim();
  if (!title) return undefined;
  return { level, heading: line.trim(), title };
}

/**
 * Parses Markdown ATX headings while ignoring `#` comments inside fenced code blocks.
 * Each section spans from its heading line through the line before the next heading of equal or higher level.
 */
export function parseMarkdownSections(lines: readonly string[]): ProjectBotMdSectionInfo[] {
  const raw: { level: number; heading: string; title: string; startLine: number }[] = [];
  let fenceChar: "`" | "~" | undefined;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (fenceChar) {
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = undefined;
        fenceLen = 0;
      }
      continue;
    }
    const fence = FENCE_OPEN_RE.exec(line);
    if (fence) {
      fenceChar = fence[1]![0] as "`" | "~";
      fenceLen = fence[1]!.length;
      continue;
    }
    const parsed = parseHeadingLine(line);
    if (parsed) {
      raw.push({ ...parsed, startLine: i + 1 });
    }
  }

  return raw.map((item, idx) => {
    let endLine = lines.length;
    for (let next = idx + 1; next < raw.length; next += 1) {
      if (raw[next]!.level <= item.level) {
        endLine = raw[next]!.startLine - 1;
        break;
      }
    }
    return { ...item, endLine };
  });
}

function validateBotMdContent(raw: string): {
  normalized: string;
  lines: string[];
  lineCount: number;
  charCount: number;
  diskText: string;
} {
  const normalized = normalizeNewlines(raw).trimEnd();
  if (normalized.trim().length === 0) {
    throw new PolicyError(`${BOT_MD_FILENAME} 内容不能为空`);
  }
  const lines = normalized.split("\n");
  const lineCount = lines.length;
  const charCount = Array.from(normalized).length;
  if (lineCount > BOT_MD_MAX_LINES) {
    throw new PolicyError(
      `${BOT_MD_FILENAME} 超出篇幅上限：当前 ${lineCount} 行，上限为 ${BOT_MD_MAX_LINES} 行。请精简内容（保留高价值项目概览、目录结构、常用命令、当前状态与核心约束）后再写入`,
    );
  }
  if (charCount > BOT_MD_MAX_CHARS) {
    throw new PolicyError(
      `${BOT_MD_FILENAME} 超出字数上限：当前 ${charCount} 字，上限为 ${BOT_MD_MAX_CHARS} 字。请精简内容后再写入`,
    );
  }
  return {
    normalized,
    lines,
    lineCount,
    charCount,
    diskText: `${normalized}\n`,
  };
}

/** Exact line-level LCS diff counts; inputs are already bounded by BOT_MD_MAX_LINES (200). */
function diffLineCounts(before: readonly string[], after: readonly string[]): { added: number; removed: number } {
  const m = before.length;
  const n = after.length;
  if (m === 0) return { added: n, removed: 0 };
  if (n === 0) return { added: 0, removed: m };
  // Guard memory if an oversized existing file is being shortened via replace.
  if (m * n > 200_000) {
    const beforeSet = new Map<string, number>();
    for (const line of before) beforeSet.set(line, (beforeSet.get(line) ?? 0) + 1);
    let common = 0;
    for (const line of after) {
      const count = beforeSet.get(line) ?? 0;
      if (count > 0) {
        common += 1;
        beforeSet.set(line, count - 1);
      }
    }
    return { added: n - common, removed: m - common };
  }
  const prev = new Uint16Array(n + 1);
  const curr = new Uint16Array(n + 1);
  for (let i = 1; i <= m; i += 1) {
    curr.fill(0);
    const bi = before[i - 1]!;
    for (let j = 1; j <= n; j += 1) {
      if (bi === after[j - 1]!) {
        curr[j] = prev[j - 1]! + 1;
      } else {
        curr[j] = prev[j]! >= curr[j - 1]! ? prev[j]! : curr[j - 1]!;
      }
    }
    prev.set(curr);
  }
  const lcs = prev[n]!;
  return { added: n - lcs, removed: m - lcs };
}

function sectionBodyMap(lines: readonly string[]): Map<string, string> {
  const sections = parseMarkdownSections(lines);
  const map = new Map<string, string>();
  for (const s of sections) {
    const text = lines.slice(s.startLine - 1, s.endLine).join("\n").trimEnd();
    const key = map.has(s.heading) ? `${s.heading} (L${s.startLine})` : s.heading;
    map.set(key, text);
  }
  return map;
}

function diffChangedSections(beforeLines: readonly string[], afterLines: readonly string[]): string[] {
  const beforeMap = sectionBodyMap(beforeLines);
  const afterMap = sectionBodyMap(afterLines);
  const changed: string[] = [];
  for (const [heading, text] of afterMap) {
    if (!beforeMap.has(heading)) changed.push(`新增「${heading}」`);
    else if (beforeMap.get(heading) !== text) changed.push(`更新「${heading}」`);
  }
  for (const heading of beforeMap.keys()) {
    if (!afterMap.has(heading)) changed.push(`移除「${heading}」`);
  }
  return changed.slice(0, 8);
}

async function resolveAssociatedFolders(folders: readonly string[]): Promise<AssociatedFolderEntry[]> {
  const seen = new Set<string>();
  const entries: AssociatedFolderEntry[] = [];
  for (const raw of folders) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolved = resolve(normalizeToolPathInput(trimmed));
    let canonicalFolder: string;
    let existsAsDir = false;
    try {
      canonicalFolder = await realpath(resolved);
      const info = await lstat(canonicalFolder);
      existsAsDir = info.isDirectory();
    } catch {
      canonicalFolder = await canonical(resolved).catch(() => resolved);
      existsAsDir = false;
    }
    if (seen.has(canonicalFolder)) continue;
    seen.add(canonicalFolder);
    entries.push({ folder: trimmed, canonicalFolder, existsAsDir });
  }
  return entries;
}

async function resolveCanonicalStrict(inputPath: string): Promise<string> {
  if (!inputPath || inputPath.includes("\0")) {
    throw new PolicyError("路径无效");
  }
  try {
    return await canonical(inputPath);
  } catch (error) {
    if (error instanceof PolicyError) throw error;
    throw new PolicyError(`无法解析路径：${inputPath}`);
  }
}

async function resolveProjectBotMdTarget(
  folders: readonly string[],
  input: Pick<ProjectBotMdInput, "folder" | "path">,
): Promise<ResolvedTarget> {
  const associated = await resolveAssociatedFolders(folders);
  if (!associated.length) {
    throw new PolicyError(`当前 Bot 没有关联任何项目文件夹，无法读写 ${BOT_MD_FILENAME}；请先通过 folder_remember 关联项目文件夹`);
  }

  const rawFolder = input.folder?.trim() ?? "";
  const rawPath = input.path?.trim() ?? "";
  if (rawFolder.includes("\0") || rawPath.includes("\0")) {
    throw new PolicyError("路径包含非法字符");
  }

  const byCanonical = new Map(associated.map((entry) => [entry.canonicalFolder, entry] as const));

  const matchAssociatedRoot = async (candidateFolder: string): Promise<AssociatedFolderEntry | undefined> => {
    const normalized = normalizeToolPathInput(candidateFolder);
    if (!isAbsolute(normalized)) return undefined;
    const canon = await resolveCanonicalStrict(resolve(normalized));
    return byCanonical.get(canon);
  };

  const verifyBotMdFilePath = async (
    candidateFile: string,
    expectedFolder?: AssociatedFolderEntry,
  ): Promise<ResolvedTarget> => {
    const resolvedFile = resolve(candidateFile);
    if (basename(resolvedFile) !== BOT_MD_FILENAME) {
      throw new PolicyError(
        `只允许读写关联项目文件夹根目录的 ${BOT_MD_FILENAME}，已拒绝非 ${BOT_MD_FILENAME} 路径：${rawPath || rawFolder}`,
      );
    }
    const parentCanon = await resolveCanonicalStrict(dirname(resolvedFile));
    const matched = byCanonical.get(parentCanon);
    if (!matched || (expectedFolder && matched.canonicalFolder !== expectedFolder.canonicalFolder)) {
      throw new PolicyError(
        `只允许读写当前 Bot 关联项目文件夹根目录的 ${BOT_MD_FILENAME}，已拒绝非关联路径或子目录路径：${rawPath || rawFolder}`,
      );
    }
    const canonicalPath = join(matched.canonicalFolder, BOT_MD_FILENAME);
    await ensureTargetNotSymlinkOrDir(canonicalPath);
    return {
      folder: matched.folder,
      canonicalFolder: matched.canonicalFolder,
      path: join(matched.folder, BOT_MD_FILENAME),
      canonicalPath,
      existsAsDir: matched.existsAsDir,
    };
  };

  if (!rawFolder && !rawPath) {
    if (associated.length === 1) {
      const only = associated[0]!;
      const canonicalPath = join(only.canonicalFolder, BOT_MD_FILENAME);
      await ensureTargetNotSymlinkOrDir(canonicalPath);
      return {
        folder: only.folder,
        canonicalFolder: only.canonicalFolder,
        path: join(only.folder, BOT_MD_FILENAME),
        canonicalPath,
        existsAsDir: only.existsAsDir,
      };
    }
    throw new PolicyError(
      `当前 Bot 关联了多个项目文件夹，请通过 folder 指定目标项目根目录：${associated.map((e) => e.folder).join("、")}`,
    );
  }

  let matchedFolder: AssociatedFolderEntry | undefined;
  if (rawFolder) {
    const normalizedFolder = normalizeToolPathInput(rawFolder);
    if (!isAbsolute(normalizedFolder)) {
      throw new PolicyError(
        `只允许读写当前 Bot 关联项目文件夹根目录的 ${BOT_MD_FILENAME}，folder 必须为已关联项目的绝对路径：${rawFolder}`,
      );
    }
    matchedFolder = await matchAssociatedRoot(normalizedFolder);
    if (!matchedFolder) {
      // Allow callers who pass `<associatedFolder>/BOT.md` in `folder` when `path` is omitted, while rejecting any other filename or subdirectory.
      if (!rawPath && basename(resolve(normalizedFolder)) === BOT_MD_FILENAME) {
        return verifyBotMdFilePath(normalizedFolder);
      }
      throw new PolicyError(
        `只允许读写当前 Bot 关联项目文件夹根目录的 ${BOT_MD_FILENAME}，已拒绝非关联文件夹或非根目录路径：${rawFolder}`,
      );
    }
  }

  if (rawPath) {
    const normalizedPath = normalizeToolPathInput(rawPath);
    if (isAbsolute(normalizedPath)) {
      return verifyBotMdFilePath(normalizedPath, matchedFolder);
    }
    if (matchedFolder) {
      return verifyBotMdFilePath(resolve(matchedFolder.canonicalFolder, normalizedPath), matchedFolder);
    }
    if (associated.length === 1) {
      const only = associated[0]!;
      return verifyBotMdFilePath(resolve(only.canonicalFolder, normalizedPath), only);
    }
    throw new PolicyError(
      `只允许读写当前 Bot 关联项目文件夹根目录的 ${BOT_MD_FILENAME}，相对路径需同时指定关联 folder：${rawPath}`,
    );
  }

  const chosen = matchedFolder!;
  const canonicalPath = join(chosen.canonicalFolder, BOT_MD_FILENAME);
  await ensureTargetNotSymlinkOrDir(canonicalPath);
  return {
    folder: chosen.folder,
    canonicalFolder: chosen.canonicalFolder,
    path: join(chosen.folder, BOT_MD_FILENAME),
    canonicalPath,
    existsAsDir: chosen.existsAsDir,
  };
}

async function ensureTargetNotSymlinkOrDir(targetPath: string): Promise<void> {
  let info;
  try {
    info = await lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw new PolicyError(`不允许读写符号链接形式的 ${BOT_MD_FILENAME}`);
  }
  if (!info.isFile()) {
    throw new PolicyError(`目标路径 ${BOT_MD_FILENAME} 不是普通文件`);
  }
}

async function readExistingBotMd(canonicalPath: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") {
      throw new PolicyError(`不允许读写符号链接形式的 ${BOT_MD_FILENAME}`);
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new PolicyError(`目标路径 ${BOT_MD_FILENAME} 不是普通文件`);
    }
    if (info.size > 512 * 1024) {
      throw new PolicyError(`${BOT_MD_FILENAME} 文件过大（超过 512 KB），请先由后台整理精简`);
    }
    return (await handle.readFile()).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function writeBotMdFile(
  canonicalPath: string,
  diskText: string,
  exclusive: boolean,
): Promise<void> {
  await ensureTargetNotSymlinkOrDir(canonicalPath);
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_NOFOLLOW |
    (exclusive ? constants.O_EXCL : constants.O_TRUNC);
  let handle;
  try {
    handle = await open(canonicalPath, flags, 0o644);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (exclusive && code === "EEXIST") {
      throw new PolicyError(
        `${BOT_MD_FILENAME} 已存在，不能用 create 覆盖；请改用 replace 整体替换或 update_section 按段落更新`,
      );
    }
    if (code === "ELOOP") {
      throw new PolicyError(`不允许写入符号链接形式的 ${BOT_MD_FILENAME}`);
    }
    throw error;
  }
  try {
    await handle.writeFile(diskText, "utf8");
  } finally {
    await handle.close();
  }
}

function parseSectionQuery(rawQuery: string): { level?: number; title: string } {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    throw new PolicyError("update_section 需要提供目标段落标题 section");
  }
  const heading = parseHeadingLine(trimmed);
  if (heading) {
    return { level: heading.level, title: heading.title };
  }
  return { title: trimmed };
}

function applySectionUpdate(
  existingNormalized: string,
  sectionQuery: string,
  newContentRaw: string,
  createIfMissing: boolean,
): { nextRaw: string; matchedHeading: string; sectionCreated: boolean } {
  const query = parseSectionQuery(sectionQuery);
  const bodyNormalized = normalizeNewlines(newContentRaw).trimEnd();
  if (bodyNormalized.trim().length === 0) {
    throw new PolicyError("update_section 的 content 不能为空");
  }

  const lines = existingNormalized.split("\n");
  const sections = parseMarkdownSections(lines);

  const exactMatches = sections.filter(
    (s) => s.title === query.title && (query.level === undefined || s.level === query.level),
  );
  const matches =
    exactMatches.length > 0
      ? exactMatches
      : sections.filter(
          (s) =>
            s.title.toLowerCase() === query.title.toLowerCase() &&
            (query.level === undefined || s.level === query.level),
        );

  if (matches.length > 1) {
    const list = matches.map((m) => `「${m.heading}」(第 ${m.startLine} 行)`).join("、");
    throw new PolicyError(`找到多个同名段落：${list}。请在 section 中带上完整 # 级别以消除歧义`);
  }

  const contentLines = bodyNormalized.split("\n");
  const contentStartsWithHeading = Boolean(parseHeadingLine(contentLines[0] ?? ""));

  if (matches.length === 0) {
    if (!createIfMissing) {
      const available = sections.length
        ? sections.map((s) => s.heading).join("、")
        : "（当前文档没有 Markdown 标题段落）";
      throw new PolicyError(
        `未在 ${BOT_MD_FILENAME} 中找到段落「${sectionQuery.trim()}」。可用段落：${available}。如需新增该段落，可传 createIfMissing: true`,
      );
    }
    const newHeading = contentStartsWithHeading
      ? contentLines[0]!.trim()
      : `${"#".repeat(query.level ?? 2)} ${query.title}`;
    const appendedBlock = contentStartsWithHeading
      ? bodyNormalized
      : `${newHeading}\n\n${bodyNormalized.replace(/^\n+/, "")}`;
    const nextRaw = `${existingNormalized.trimEnd()}\n\n${appendedBlock}`;
    return { nextRaw, matchedHeading: newHeading, sectionCreated: true };
  }

  const target = matches[0]!;
  const beforeSection = lines.slice(0, target.startLine - 1);
  const afterSection = lines.slice(target.endLine);

  const replacementText = contentStartsWithHeading
    ? bodyNormalized
    : `${target.heading}\n\n${bodyNormalized.replace(/^\n+/, "")}`;
  const replacementLines = replacementText.split("\n");

  // Preserve a single blank line before the next heading when another section follows.
  const trimmedAfter = [...afterSection];
  while (trimmedAfter.length > 0 && trimmedAfter[0] === "") {
    trimmedAfter.shift();
  }

  const combined =
    trimmedAfter.length > 0
      ? [...beforeSection, ...replacementLines, "", ...trimmedAfter]
      : [...beforeSection, ...replacementLines];

  const matchedHeading = contentStartsWithHeading ? contentLines[0]!.trim() : target.heading;
  return {
    nextRaw: combined.join("\n"),
    matchedHeading,
    sectionCreated: false,
  };
}

export async function executeProjectBotMd(options: {
  folders: readonly string[];
  allowFileWrite: boolean;
  input: ProjectBotMdInput;
}): Promise<ProjectBotMdResult> {
  const { folders, allowFileWrite, input } = options;
  const target = await resolveProjectBotMdTarget(folders, input);

  if (input.action === "read") {
    const raw = await readExistingBotMd(target.canonicalPath);
    if (raw === undefined) {
      return {
        ok: true,
        action: "read",
        exists: false,
        folder: target.folder,
        path: target.path,
        maxLines: BOT_MD_MAX_LINES,
        maxChars: BOT_MD_MAX_CHARS,
        note: `该关联项目根目录尚无 ${BOT_MD_FILENAME}；如需生成第一版，请调用 work_start 派后台阅读项目并生成。`,
      };
    }
    const normalized = normalizeNewlines(raw).trimEnd();
    const lines = normalized ? normalized.split("\n") : [];
    const chars = Array.from(normalized).length;
    return {
      ok: true,
      action: "read",
      exists: true,
      folder: target.folder,
      path: target.path,
      lines: lines.length,
      chars,
      maxLines: BOT_MD_MAX_LINES,
      maxChars: BOT_MD_MAX_CHARS,
      exceedsCap: lines.length > BOT_MD_MAX_LINES || chars > BOT_MD_MAX_CHARS,
      sections: parseMarkdownSections(lines),
      content: normalized,
    };
  }

  if (!allowFileWrite) {
    throw new PolicyError("读取和保存本地文件权限已关闭");
  }
  if (!target.existsAsDir) {
    throw new PolicyError(`关联项目文件夹不存在或不是目录：${target.folder}`);
  }
  if (typeof input.content !== "string") {
    throw new PolicyError(`${input.action} 操作必须提供 content`);
  }

  if (input.action === "create") {
    const validated = validateBotMdContent(input.content);
    await writeBotMdFile(target.canonicalPath, validated.diskText, true);
    const headings = parseMarkdownSections(validated.lines)
      .map((s) => s.heading)
      .slice(0, 6);
    const headingNote = headings.length ? `，包含段落：${headings.join("、")}` : "";
    return {
      ok: true,
      action: "create",
      folder: target.folder,
      path: target.path,
      summary: `已创建 ${target.path}（共 ${validated.lineCount} 行${headingNote}）`,
      beforeLines: 0,
      afterLines: validated.lineCount,
      addedLines: validated.lineCount,
      removedLines: 0,
      chars: validated.charCount,
      maxLines: BOT_MD_MAX_LINES,
      maxChars: BOT_MD_MAX_CHARS,
      changedSections: headings,
    };
  }

  if (input.action === "replace") {
    const validated = validateBotMdContent(input.content);
    const prevRaw = await readExistingBotMd(target.canonicalPath);
    const prevNormalized = prevRaw !== undefined ? normalizeNewlines(prevRaw).trimEnd() : "";
    const prevLines = prevNormalized ? prevNormalized.split("\n") : [];
    await writeBotMdFile(target.canonicalPath, validated.diskText, false);
    const { added, removed } = diffLineCounts(prevLines, validated.lines);
    const changedSections = diffChangedSections(prevLines, validated.lines);
    const sectionNote = changedSections.length ? `；涉及段落：${changedSections.join("、")}` : "";
    const verb = prevRaw === undefined ? "已创建" : "已整体替换";
    return {
      ok: true,
      action: "replace",
      folder: target.folder,
      path: target.path,
      summary: `${verb} ${target.path}（${prevLines.length} → ${validated.lineCount} 行，+${added} / -${removed} 行${sectionNote}）`,
      beforeLines: prevLines.length,
      afterLines: validated.lineCount,
      addedLines: added,
      removedLines: removed,
      chars: validated.charCount,
      maxLines: BOT_MD_MAX_LINES,
      maxChars: BOT_MD_MAX_CHARS,
      changedSections,
    };
  }

  // update_section
  const prevRaw = await readExistingBotMd(target.canonicalPath);
  if (prevRaw === undefined || prevRaw.trim().length === 0) {
    throw new PolicyError(
      `${target.path} 尚不存在或为空，无法按段落更新；请先调用 work_start 派后台生成第一版，或使用 create 创建`,
    );
  }
  const prevNormalized = normalizeNewlines(prevRaw).trimEnd();
  const prevLines = prevNormalized.split("\n");
  const updated = applySectionUpdate(
    prevNormalized,
    input.section ?? "",
    input.content,
    Boolean(input.createIfMissing),
  );
  const validated = validateBotMdContent(updated.nextRaw);
  await writeBotMdFile(target.canonicalPath, validated.diskText, false);
  const { added, removed } = diffLineCounts(prevLines, validated.lines);
  const summary = updated.sectionCreated
    ? `已在 ${target.path} 新增段落「${updated.matchedHeading}」（+${added} / -${removed} 行，当前共 ${validated.lineCount} 行）`
    : `已更新 ${target.path} 的段落「${updated.matchedHeading}」（+${added} / -${removed} 行，当前共 ${validated.lineCount} 行）`;
  return {
    ok: true,
    action: "update_section",
    folder: target.folder,
    path: target.path,
    summary,
    section: updated.matchedHeading,
    sectionCreated: updated.sectionCreated,
    beforeLines: prevLines.length,
    afterLines: validated.lineCount,
    addedLines: added,
    removedLines: removed,
    chars: validated.charCount,
    maxLines: BOT_MD_MAX_LINES,
    maxChars: BOT_MD_MAX_CHARS,
    changedSections: [updated.matchedHeading],
  };
}
