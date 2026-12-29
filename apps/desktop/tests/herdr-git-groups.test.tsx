import { expect, test } from "nsh/test";
import { changeGroups, stageRequest } from "../ui/features/herdr/dock/herdr-git-groups";

const edited = { path: "src/a.ts", staged: false, status: "modified" };
const indexed = { ...edited, staged: true };
const added = { path: "notes.md", staged: false, status: "untracked" };
const conflict = { path: "both.ts", staged: false, status: "conflicted" };

test("Git selection follows index and worktree, excluding unresolved conflicts", () => {
  expect(changeGroups({ staged: [], unstaged: [], conflicted: [] }).groups).toEqual([]);
  expect(changeGroups({ staged: [], unstaged: [edited], conflicted: [] }).check).toBe("empty");
  expect(changeGroups({ staged: [indexed], unstaged: [], conflicted: [conflict] }).check).toBe("checked");
  const changes = changeGroups({ staged: [indexed], unstaged: [added], conflicted: [conflict] });
  expect(changes.check).toBe("mixed");
  expect(changes.groups.map(g => g.id)).toEqual(["conflicted", "staged", "unstaged"]);
  expect(stageRequest("unstaged", changes.groups[2]!.files)).toEqual({ action: "stage", paths: ["notes.md"] });
});

test("partial staging retains both diffs and selecting its remaining changes stages only listed paths", () => {
  const changes = changeGroups({ staged: [indexed], unstaged: [edited, added], conflicted: [] });
  expect(changes.check).toBe("mixed");
  expect(changes.groups.map(g => g.check)).toEqual(["checked", "mixed"]);
  expect(changes.partial.has(edited.path)).toBe(true);
  expect(changes.partial.has(added.path)).toBe(false);
  expect(stageRequest("unstaged", [edited, added])).toEqual({ action: "stage", paths: ["src/a.ts", "notes.md"] });
});

test("unstaging a rename restores both sides but a copy does not touch the source", () => {
  const rename = { ...indexed, status: "renamed", originalPath: "old.ts" };
  expect(stageRequest("staged", [rename])).toEqual({ action: "unstage", paths: ["src/a.ts", "old.ts"] });
  expect(stageRequest("staged", [{ ...rename, status: "copied" }]).paths).toEqual(["src/a.ts"]);
});
