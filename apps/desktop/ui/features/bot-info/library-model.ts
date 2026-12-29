import type { IconName } from "../../theme/icons";
import type { Artifact, Memory, Work } from "../../state/runtime";
import { formatWorkRelativeTime } from "./activity-model";

export type LibraryFilter = "all" | "memory" | "artifact";

export type ArtifactKind = "document" | "code" | "image" | "video" | "link" | "file";

export type ArtifactTone = "running" | "success" | "warn" | "neutral";

export type MemoryCardPresentation = {
  id: string;
  previewText: string;
  sourceLabel: string;
  revisionLabel: string;
};

export type ArtifactCardPresentation = {
  id: string;
  name: string;
  kind: ArtifactKind;
  kindLabel: string;
  icon: IconName;
  tone: ArtifactTone;
  workTitle: string;
  timeLabel: string;
};

const IMAGE_EXTS = new Set([
  "png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "ico", "avif", "heic", "heif", "tif", "tiff",
]);

const VIDEO_EXTS = new Set(["mp4", "mov", "webm", "mkv", "avi", "m4v", "ogv"]);

const CODE_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "rs", "py", "go", "java", "kt", "kts", "swift",
  "c", "cc", "cpp", "h", "hpp", "cs", "rb", "php", "sh", "bash", "zsh", "fish", "sql",
  "css", "scss", "less", "html", "htm", "xml", "json", "jsonc", "yaml", "yml", "toml",
  "ini", "conf", "env", "gradle", "lua", "zig", "vue", "svelte", "astro", "proto", "graphql", "gql",
]);

const DOCUMENT_EXTS = new Set([
  "md", "markdown", "mdx", "txt", "pdf", "doc", "docx", "rtf", "csv", "tsv",
  "xls", "xlsx", "ppt", "pptx", "org", "rst", "log", "tex",
]);

const ARTIFACT_KIND_META: Record<ArtifactKind, { label: string; icon: IconName; tone: ArtifactTone }> = {
  document: { label: "文档", icon: "file", tone: "running" },
  code: { label: "代码", icon: "code", tone: "success" },
  image: { label: "图片", icon: "image", tone: "warn" },
  video: { label: "视频", icon: "play", tone: "warn" },
  link: { label: "链接", icon: "link", tone: "neutral" },
  file: { label: "文件", icon: "file", tone: "neutral" },
};

function fileExtension(input?: string): string {
  const cleaned = (input ?? "").trim().replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const base = cleaned.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function classifyArtifactKind(artifact: Pick<Artifact, "name" | "path" | "url" | "text">): ArtifactKind {
  const ext = fileExtension(artifact.path) || fileExtension(artifact.name);
  if (ext) {
    if (IMAGE_EXTS.has(ext)) return "image";
    if (VIDEO_EXTS.has(ext)) return "video";
    if (CODE_EXTS.has(ext)) return "code";
    if (DOCUMENT_EXTS.has(ext)) return "document";
  }
  if (artifact.url?.trim() && !artifact.path?.trim()) return "link";
  if (artifact.text !== undefined && !artifact.path?.trim() && !artifact.url?.trim()) return "document";
  return "file";
}

export function artifactKindMeta(kind: ArtifactKind): { label: string; icon: IconName; tone: ArtifactTone } {
  return ARTIFACT_KIND_META[kind];
}

export function memorySourceLabel(memory: Pick<Memory, "sourceMessageIds">): string {
  return memory.sourceMessageIds.length > 0 ? "来自对话" : "手动添加";
}

export function presentMemoryCard(memory: Memory): MemoryCardPresentation {
  const sourceLabel = memorySourceLabel(memory);
  const revisionLabel = memory.revision > 1 ? `第 ${memory.revision} 版` : "";
  return {
    id: memory.id,
    previewText: memory.text.trim().replace(/\n{3,}/g, "\n\n"),
    sourceLabel,
    revisionLabel,
  };
}

export function presentArtifactCard(
  artifact: Artifact,
  options?: { workTitle?: string | undefined; now?: number },
): ArtifactCardPresentation {
  const kind = classifyArtifactKind(artifact);
  const meta = artifactKindMeta(kind);
  return {
    id: artifact.id,
    name: artifact.name.trim() || artifact.url?.trim() || artifact.path?.trim() || "未命名产物",
    kind,
    kindLabel: meta.label,
    icon: meta.icon,
    tone: meta.tone,
    workTitle: options?.workTitle?.trim() ?? "",
    timeLabel: formatWorkRelativeTime(artifact.createdAt, options?.now),
  };
}

export function filterLibraryMemories(memories: readonly Memory[], query: string): Memory[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...memories];
  return memories.filter((memory) => {
    if (memory.text.toLowerCase().includes(q)) return true;
    return memorySourceLabel(memory).toLowerCase().includes(q);
  });
}

export function filterLibraryArtifacts(
  artifacts: readonly Artifact[],
  worksById: ReadonlyMap<string, Pick<Work, "title">>,
  query: string,
): Artifact[] {
  const sorted = [...artifacts].sort((a, b) => b.createdAt - a.createdAt);
  const q = query.trim().toLowerCase();
  if (!q) return sorted;
  return sorted.filter((artifact) => {
    const kindLabel = artifactKindMeta(classifyArtifactKind(artifact)).label;
    const workTitle = worksById.get(artifact.workId)?.title ?? "";
    const haystacks = [artifact.name, artifact.path, artifact.url, artifact.text, workTitle, kindLabel];
    return haystacks.some((value) => Boolean(value && value.toLowerCase().includes(q)));
  });
}
