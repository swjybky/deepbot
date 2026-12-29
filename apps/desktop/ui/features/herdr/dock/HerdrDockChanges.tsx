import { computed, effect, Scroll, signal, Text, token, View } from "nsh";
import { Input } from "nsh/base";
import { Button, EmptyState, Icon, IconButton, Pressable } from "../../../components";
import {
  activeHerdrDockCwd,
  fetchWorkspaceGitDiff,
  fetchWorkspaceGitStatus,
  workspaceGitAction,
  type GitFileChange,
  type WorkspaceGitStatus,
} from "../../../state/herdr-dock";
import { notify } from "../../../state/feedback";

function statusBadge(status: string): { letter: string; cls: string } {
  switch (status) {
    case "added":
      return { letter: "A", cls: "text-feedback-success" };
    case "deleted":
      return { letter: "D", cls: "text-feedback-error" };
    case "renamed":
      return { letter: "R", cls: "text-feedback-info" };
    case "untracked":
      return { letter: "U", cls: "text-feedback-success" };
    case "conflicted":
      return { letter: "!", cls: "text-feedback-error" };
    default:
      return { letter: "M", cls: "text-feedback-warning" };
  }
}

interface DiffLine {
  key: string;
  text: string;
  kind: "add" | "del" | "hunk" | "meta" | "ctx";
}

function parseDiffLines(raw: string): DiffLine[] {
  if (!raw) return [];
  return raw.split("\n").map((line, i) => {
    let kind: DiffLine["kind"] = "ctx";
    if (line.startsWith("@@")) kind = "hunk";
    else if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ")) kind = "meta";
    else if (line.startsWith("+")) kind = "add";
    else if (line.startsWith("-")) kind = "del";
    return { key: `${i}`, text: line, kind };
  });
}

export function HerdrDockChanges() {
  const cwd = () => activeHerdrDockCwd();
  const status = signal<WorkspaceGitStatus | null>(null);
  const loading = signal(false);
  const error = signal("");
  const selected = signal<{ path: string; staged: boolean } | null>(null);
  const diffText = signal("");
  const diffLoading = signal(false);
  const commitMsg = signal("");
  const committing = signal(false);

  let loadGen = 0;

  const reload = async () => {
    const dir = cwd();
    if (!dir) {
      status.set(null);
      error.set("");
      return;
    }
    const gen = ++loadGen;
    loading.set(true);
    error.set("");
    try {
      const next = await fetchWorkspaceGitStatus(dir);
      if (gen !== loadGen) return;
      status.set(next);
    } catch (err) {
      if (gen !== loadGen) return;
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      if (gen === loadGen) loading.set(false);
    }
  };

  effect(() => {
    const dir = cwd();
    selected.set(null);
    diffText.set("");
    if (dir) void reload();
    else status.set(null);
  });

  const openDiff = async (item: GitFileChange) => {
    const dir = cwd();
    if (!dir) return;
    selected.set({ path: item.path, staged: item.staged });
    diffLoading.set(true);
    diffText.set("");
    try {
      const text = await fetchWorkspaceGitDiff(dir, item.path, item.staged);
      diffText.set(text);
    } catch (err) {
      diffText.set(`读取 Diff 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      diffLoading.set(false);
    }
  };

  const runAction = async (
    action: "stage" | "unstage" | "stage-all" | "unstage-all" | "discard",
    paths?: string[]
  ) => {
    const dir = cwd();
    if (!dir) return;
    const ok = await workspaceGitAction(dir, action, paths ? { paths } : {});
    if (ok) {
      if (selected() && paths?.includes(selected()!.path)) selected.set(null);
      await reload();
    }
  };

  const submitCommit = async () => {
    const dir = cwd();
    const msg = commitMsg().trim();
    if (!dir || !msg || committing()) return;
    committing.set(true);
    try {
      const ok = await workspaceGitAction(dir, "commit", { message: msg });
      if (ok) {
        commitMsg.set("");
        notify("success", "已提交 Git 改动");
        selected.set(null);
        await reload();
      }
    } finally {
      committing.set(false);
    }
  };

  const diffLines = computed(() => parseDiffLines(diffText()));
  const totalChanges = computed(() => {
    const st = status();
    if (!st) return 0;
    return st.staged.length + st.unstaged.length + st.conflicted.length;
  });

  return (
    <View testID="herdr-dock-changes" class="min-h-0 flex-1 bg-background">
      <If when={!cwd()}>
        <View class="flex-1 items-center justify-center px-6">
          <EmptyState text="请先在左侧选择或新建一个 Herdr 会话以查看目录变更" />
        </View>
      </If>

      <If when={!!cwd()}>
        <View class="flex-row items-center justify-between gap-2 border-b border-edge px-3 py-2">
          <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
            <If when={!!selected()}>
              <IconButton
                icon="arrowLeft"
                variant="ghost"
                label="返回变更列表"
                onPress={() => selected.set(null)}
                testID="herdr-changes-back"
              />
            </If>
            <Text class="min-w-0 flex-1 line-clamp-1 text-caption font-semibold text-foreground" testID="herdr-changes-branch">
              {selected()
                ? selected()!.path
                : status()?.branch
                  ? `${status()!.branch}${status()!.ahead ? ` ↑${status()!.ahead}` : ""}${status()!.behind ? ` ↓${status()!.behind}` : ""}`
                  : "Changes"}
            </Text>
          </View>

          <View class="flex-row items-center gap-1">
            <If when={!selected() && (status()?.unstaged.length ?? 0) > 0}>
              <Button label="全部暂存" size="sm" variant="ghost" onPress={() => void runAction("stage-all")} testID="herdr-changes-stage-all" />
            </If>
            <If when={!selected() && (status()?.staged.length ?? 0) > 0}>
              <Button label="取消暂存" size="sm" variant="ghost" onPress={() => void runAction("unstage-all")} testID="herdr-changes-unstage-all" />
            </If>
            <IconButton
              icon="rotateCcw"
              variant="ghost"
              label="刷新 Git 状态"
              onPress={() => void reload()}
              testID="herdr-changes-refresh"
            />
          </View>
        </View>

        <If when={!!selected()}>
          <Scroll class="flex-1" contentClass="px-3 py-2">
            <If when={diffLoading()}>
              <EmptyState text="正在加载 Diff…" />
            </If>
            <If when={!diffLoading() && diffLines().length === 0}>
              <EmptyState text="无文本差异（可能是空文件或二进制文件）" />
            </If>
            <If when={!diffLoading() && diffLines().length > 0}>
              <View selectable class="gap-0.5 rounded-row border border-edge bg-card p-2">
                <Each of={diffLines()} key={(l) => l.key}>
                  {(line) => {
                    const kind = () => line().kind;
                    const bg = () =>
                      kind() === "add"
                        ? "bg-feedback-success-bg"
                        : kind() === "del"
                          ? "bg-feedback-error-bg"
                          : kind() === "hunk"
                            ? "bg-secondary/80"
                            : "";
                    const fg = () =>
                      kind() === "add"
                        ? "text-feedback-success"
                        : kind() === "del"
                          ? "text-feedback-error"
                          : kind() === "hunk"
                            ? "text-feedback-info"
                            : kind() === "meta"
                              ? "text-faint-foreground"
                              : "text-foreground";
                    return (
                      <View class={`px-1.5 py-0.5 ${bg()}`}>
                        <Text class={`text-[12px] leading-snug ${fg()}`}>{line().text || " "}</Text>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </If>
          </Scroll>
        </If>

        <If when={!selected()}>
          <Scroll class="flex-1" contentClass="gap-3 px-3 py-2.5">
            <If when={loading() && !status()}>
              <EmptyState text="正在检查 Git 变更…" />
            </If>
            <If when={!!error()}>
              <EmptyState text={error()} />
            </If>
            <If when={!loading() && !error() && status() && !status()!.isGitRepo}>
              <EmptyState text={`当前目录不是 Git 仓库\n${cwd()}`} />
            </If>
            <If when={!loading() && !error() && status()?.isGitRepo && totalChanges() === 0}>
              <EmptyState text="工作区干净，暂无未提交改动" />
            </If>

            <If when={(status()?.staged.length ?? 0) > 0}>
              <View class="gap-1">
                <Text class="px-1 text-caption font-semibold text-muted-foreground">
                  {`已暂存 (${status()!.staged.length})`}
                </Text>
                <Each of={status()!.staged} key={(c) => `s:${c.path}`}>
                  {(item) => {
                    const badge = () => statusBadge(item().status);
                    return (
                      <View class="flex-row items-center gap-1.5 rounded-row px-2 py-1.5 hover:bg-secondary">
                        <Pressable
                          onPress={() => void openDiff(item())}
                          accessibilityLabel={`查看暂存差异 ${item().path}`}
                          class="min-w-0 flex-1 flex-row items-center gap-2"
                        >
                          <Text class={`w-3.5 text-center text-caption font-semibold ${badge().cls}`}>{badge().letter}</Text>
                          <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-foreground">{item().path}</Text>
                        </Pressable>
                        <Button
                          label="撤回"
                          size="sm"
                          variant="ghost"
                          onPress={() => void runAction("unstage", [item().path])}
                        />
                      </View>
                    );
                  }}
                </Each>
              </View>
            </If>

            <If when={(status()?.unstaged.length ?? 0) > 0}>
              <View class="gap-1">
                <Text class="px-1 text-caption font-semibold text-muted-foreground">
                  {`未暂存 (${status()!.unstaged.length})`}
                </Text>
                <Each of={status()!.unstaged} key={(c) => `u:${c.path}`}>
                  {(item) => {
                    const badge = () => statusBadge(item().status);
                    return (
                      <View class="flex-row items-center gap-1.5 rounded-row px-2 py-1.5 hover:bg-secondary">
                        <Pressable
                          onPress={() => void openDiff(item())}
                          accessibilityLabel={`查看文件差异 ${item().path}`}
                          class="min-w-0 flex-1 flex-row items-center gap-2"
                        >
                          <Text class={`w-3.5 text-center text-caption font-semibold ${badge().cls}`}>{badge().letter}</Text>
                          <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-foreground">{item().path}</Text>
                        </Pressable>
                        <Button
                          label="暂存"
                          size="sm"
                          variant="ghost"
                          onPress={() => void runAction("stage", [item().path])}
                        />
                      </View>
                    );
                  }}
                </Each>
              </View>
            </If>
          </Scroll>

          <If when={(status()?.staged.length ?? 0) > 0}>
            <View class="flex-row items-center gap-2 border-t border-edge px-3 py-2">
              <View class="h-8 min-w-0 flex-1 flex-row items-center rounded-field border border-edge bg-card px-2.5">
                <Input
                  value={commitMsg()}
                  onChange={({ value }) => commitMsg.set(value)}
                  onSubmit={() => void submitCommit()}
                  placeholder="输入提交说明…"
                  accessibilityLabel="Git 提交说明"
                  testID="herdr-changes-commit-input"
                  class="h-7 min-w-0 flex-1 text-caption text-foreground placeholder:text-faint-foreground"
                />
              </View>
              <Button
                label={committing() ? "提交中" : "提交"}
                size="sm"
                disabled={!commitMsg().trim() || committing()}
                onPress={() => void submitCommit()}
                testID="herdr-changes-commit-btn"
              />
            </View>
          </If>
        </If>
      </If>
    </View>
  );
}
