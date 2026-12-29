import type { GitFileChange, WorkspaceGitStatus } from "../../../state/herdr-dock";

export type CheckState = "empty" | "mixed" | "checked";
export type Group = "staged" | "unstaged" | "conflicted";

export function changeGroups(status: Pick<WorkspaceGitStatus, Group>) {
  const { staged, unstaged, conflicted } = status;
  const indexed = new Set(staged.map(file => file.path));
  const partial = new Set(unstaged.filter(file => indexed.has(file.path)).map(file => file.path));
  const groups = [
    { id: "conflicted", label: "冲突", files: conflicted, check: "empty" },
    { id: "staged", label: "已暂存", files: staged, check: "checked" },
    { id: "unstaged", label: "未暂存", files: unstaged, check: partial.size ? "mixed" : "empty" },
  ] as const;
  // Conflicts must be resolved explicitly. A partially staged file has two distinct diffs.
  const check: CheckState = !staged.length ? "empty" : unstaged.length ? "mixed" : "checked";
  return { groups: groups.filter(group => group.files.length > 0), partial, check };
}

export function stageRequest(group: Group, files: GitFileChange[]) {
  // Reset both paths of a rename so the old path isn't left staged as a deletion.
  const paths = files.flatMap(file => group === "staged" && file.status === "renamed" && file.originalPath
    ? [file.path, file.originalPath] : [file.path]);
  return { action: group === "staged" ? "unstage" : "stage", paths };
}

export const badges: Record<string, { letter: string; color: string }> = {
  added: { letter: "A", color: "text-feedback-success" },
  deleted: { letter: "D", color: "text-feedback-error" },
  renamed: { letter: "R", color: "text-feedback-info" },
  copied: { letter: "C", color: "text-feedback-info" },
  untracked: { letter: "U", color: "text-feedback-success" },
  conflicted: { letter: "!", color: "text-feedback-error" },
  modified: { letter: "M", color: "text-feedback-warning" },
};
