import { cleanup, Clipboard, computed, effect, keymap, Scroll, signal, Text, token, View } from "nsh";
import { Checkbox, Input } from "nsh/base";
import { Menu } from "nsh/desktop";
import {
  Button, DisclosureRow, EmptyState, Icon, IconButton, Modal, ModalBody, ModalFooter, ModalHeader, Pressable,
} from "../../../components";
import { notify } from "../../../state/feedback";
import { dispatchHerdrDockIntent, type GitFileChange, type WorkspaceGitStatus } from "../../../state/herdr-dock";
import { absolutePath, basename, parentDir } from "./herdr-files";
import { gitRead, gitWrite, type GitDiffTarget } from "./herdr-git-client";
import { badges, changeGroups, stageRequest, type CheckState, type Group } from "./herdr-git-groups";
import { HerdrGitBranchPopover, type BranchAction } from "./HerdrGitBranchPopover";

type Commit = { hash: string; shortHash: string; message: string; author: string; date: string };
type Detail = Commit & {
  body: string;
  stats: { additions: number; deletions: number };
  files: { path: string; originalPath?: string; additions: number; deletions: number }[];
};
type Stash = { index: number; message: string };
type Confirm = { title: string; message: string; label: string; run: () => void };
type OpenDiff = (target: GitDiffTarget) => void;

function Check(props: { state: CheckState; label: string; disabled: boolean; testID: string; toggle: () => void }) {
  return (
    <Checkbox class="size-7 cursor-pointer items-center justify-center rounded-control hover:bg-chip disabled:opacity-40"
      indicatorClass="size-4 items-center justify-center rounded border border-edge checked:border-primary checked:bg-primary indeterminate:border-primary indeterminate:bg-primary"
      indicator={
        <If when={props.state === "mixed"} else={
          <If when={props.state === "checked"}><Icon name="check" size={12} color={token("primary-foreground")} /></If>
        }>
          <View class="h-0.5 w-2 rounded-full bg-primary-foreground" />
        </If>
      }
      accessibilityLabel={props.label} tooltip={props.label} testID={props.testID} disabled={props.disabled}
      checked={props.state === "checked"} indeterminate={props.state === "mixed"} onChange={props.toggle} />
  );
}

function PathLabel(props: { path: string }) {
  return (
    <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
      <Text class="min-w-0 max-w-[75%] line-clamp-1 text-caption text-foreground">{basename(props.path)}</Text>
      <Text class="min-w-0 flex-1 line-clamp-1 text-[11px] text-faint-foreground">{parentDir(props.path)}</Text>
    </View>
  );
}

async function copyPath(path: string) {
  try {
    await Clipboard.writeText(path);
    notify("success", "已复制路径");
  } catch {
    notify("error", "复制路径失败");
  }
}

function CommitDetail(props: { detail: Detail; back: () => void; openDiff: OpenDiff }) {
  return (
    <View class="min-h-0 flex-1">
      <View class="flex-row items-center gap-2 border-b border-edge px-2 py-1.5">
        <IconButton icon="arrowLeft" variant="ghost" label="返回提交历史" onPress={props.back} testID="herdr-git-commit-back" />
        <Text class="min-w-0 flex-1 line-clamp-1 font-mono text-caption text-foreground">{props.detail.shortHash}</Text>
        <Text class="text-caption text-muted-foreground">{props.detail.files.length + " 个文件"}</Text>
        <Text class="text-caption text-feedback-success">{"+" + props.detail.stats.additions}</Text>
        <Text class="text-caption text-feedback-error">{"−" + props.detail.stats.deletions}</Text>
      </View>
      <Scroll class="min-h-0 flex-1" contentClass="px-2 pb-3">
        <View selectable class="mb-2 gap-1 border-b border-edge px-2 py-3">
          <Text class="text-label font-semibold text-foreground">{props.detail.message}</Text>
          <Text class="text-caption text-muted-foreground">{props.detail.author + " · " + props.detail.date.slice(0, 10)}</Text>
          <If when={!!props.detail.body}><Text class="text-caption text-foreground">{props.detail.body}</Text></If>
        </View>
        <Each of={props.detail.files} key={f => f.path}>
          {file => (
            <Pressable class="h-8 flex-row items-center gap-2 rounded-control px-2 hover:bg-chip"
              onPress={() => {
                const { path, originalPath } = file();
                props.openDiff({ path, hash: props.detail.hash, ...(originalPath ? { originalPath } : {}) });
              }}
              testID={"herdr-git-commit-file-" + file().path} tooltip={file().path} accessibilityLabel={"查看提交差异 " + file().path}>
              <PathLabel path={file().path} />
              <Text class="font-mono text-[11px] text-feedback-success">{"+" + file().additions}</Text>
              <Text class="font-mono text-[11px] text-feedback-error">{"−" + file().deletions}</Text>
            </Pressable>
          )}
        </Each>
      </Scroll>
    </View>
  );
}

export function HerdrGitSections(props: {
  cwd: string;
  status: WorkspaceGitStatus;
  branchRequest: number;
  refresh: () => void;
  openDiff: OpenDiff;
}) {
  const groups = computed(() => changeGroups(props.status));
  const busy = signal(false);
  const confirm = signal<Confirm | null>(null);
  const message = signal("");
  const focused = signal(false);
  const stashOpen = signal(false);
  const stashMessage = signal("");
  const stashes = signal<Stash[]>([]);
  const historyOpen = signal(false);
  const commits = signal<Commit[]>([]);
  const detail = signal<Detail | null>(null);
  const revision = signal(0);
  const more = signal(false);
  const loading = signal(false);
  const branch = computed(() => props.status.branch);
  let historyId = 0;

  const run = async (action: string, extra: Record<string, unknown> = {}) => {
    if (busy()) return false;
    busy.set(true);
    try {
      return await gitWrite(props.cwd, action, extra);
    } finally {
      busy.set(false);
      // A failed pull, rebase or stash pop can still change the index and leave conflicts.
      props.refresh();
      revision.update(v => v + 1);
    }
  };

  const choose = (action: BranchAction, name: string) => {
    if (action === "branch-delete") {
      confirm.set({ title: "删除本地分支？", message: name, label: "删除", run: () => void run(action, { name }) });
    } else if (action === "rebase") {
      confirm.set({ title: "变基当前分支？", message: "将 " + branch() + " 的提交重放到 " + name + " 上。", label: "变基",
        run: () => void run(action, { onto: name }) });
    } else {
      void run(action, { name });
    }
  };
  const sync = async (label: string) => {
    if (await run(label.toLowerCase())) notify("success", label + " 完成");
  };
  const toggle = (id: Group, files: GitFileChange[]) => {
    const { action, paths } = stageRequest(id, files);
    if (id === "conflicted") {
      confirm.set({ title: "标记冲突已解决？", message: "请确认已手动解决冲突。以下文件将加入暂存区。\n" + paths.join("\n"),
        label: "标记并暂存", run: () => void run(action, { paths }) });
    } else {
      void run(action, { paths });
    }
  };
  const discard = (file: GitFileChange) => {
    const untracked = file.status === "untracked";
    confirm.set({
      title: untracked ? "删除未跟踪文件？" : "丢弃未暂存的更改？",
      message: file.path + (untracked ? "\n此文件将被永久删除，无法撤销。" : "\n将恢复至暂存区的版本，未暂存的更改将丢失。"),
      label: untracked ? "删除" : "丢弃",
      run: () => void run("discard", { paths: [file.path], untracked }),
    });
  };
  const resolve = (path: string, side: "ours" | "theirs") => {
    const label = side === "ours" ? "保留己方" : "保留对方";
    confirm.set({ title: label + "版本？", message: path + "\n将覆盖当前内容并暂存。", label,
      run: () => void run("conflict-resolve", { path, side }) });
  };

  const canCommit = () => !!message().trim() && !busy() && !!props.status.staged.length &&
    !props.status.conflicted.length && !props.status.rebasing;
  const submit = async () => {
    const draft = message();
    if (canCommit() && await run("commit", { message: draft.trim() })) {
      if (message() === draft) message.set("");
      notify("success", "已提交 Git 改动");
    }
  };
  effect(() => {
    if (focused()) cleanup(keymap.bind("mod+enter", () => void submit(), { when: "always" }));
  });

  const pushStash = async () => {
    const draft = stashMessage();
    if (await run("stash-push", { message: draft.trim() }) && draft === stashMessage()) stashMessage.set("");
  };
  const drop = (stash: Stash) => confirm.set({
    title: "删除储藏？", message: stash.message + "\n删除后无法恢复。", label: "删除",
    run: () => void run("stash-drop", { index: stash.index, message: stash.message }),
  });
  effect(() => {
    if (!stashOpen()) return;
    revision();
    let live = true;
    void gitRead<{ stashes: Stash[] }>(props.cwd, "stashes").then(result => {
      if (live) stashes.set(result.stashes);
    }, err => { if (live) notify("error", String(err)); });
    return () => { live = false; };
  });

  const loadHistory = async (previous: Commit[]) => {
    const id = ++historyId;
    loading.set(true);
    try {
      const result = await gitRead<{ commits: Commit[] }>(props.cwd, "log", { skip: previous.length, limit: 11 });
      if (id !== historyId) return;
      const seen = new Set(previous.map(commit => commit.hash));
      // A commit made outside the panel can move the page boundary while browsing.
      if (result.commits.some(commit => seen.has(commit.hash))) return void loadHistory([]);
      more.set(result.commits.length > 10);
      commits.set([...previous, ...result.commits.slice(0, 10)]);
    } catch (err) {
      if (id === historyId) notify("error", String(err));
    } finally {
      if (id === historyId) loading.set(false);
    }
  };
  effect(() => {
    if (!historyOpen()) return;
    branch();
    revision();
    void loadHistory([]);
    return () => { historyId++; };
  });
  const viewCommit = async (hash: string) => {
    if (busy()) return;
    busy.set(true);
    try {
      const result = await gitRead<{ commit: Detail }>(props.cwd, "commit-detail", { hash });
      detail.set(result.commit);
    } catch (err) {
      notify("error", String(err));
    } finally {
      busy.set(false);
    }
  };
  const dismiss = () => confirm.set(null);
  const accept = () => {
    const pending = confirm();
    dismiss();
    pending?.run();
  };

  return (
    <View class="min-h-0 flex-1">
      <View class="flex-row items-center gap-1 border-b border-edge px-2 py-1">
        <View class="min-w-0 flex-1">
          <HerdrGitBranchPopover cwd={props.cwd} branch={branch() || "HEAD"} branchRequest={props.branchRequest}
            busy={busy()} rebasing={props.status.rebasing} choose={choose} />
        </View>
        <Text class="px-1 text-caption text-muted-foreground" tooltip={props.status.upstream || "尚未设置上游分支"}>
          {"↑" + props.status.ahead + " ↓" + props.status.behind}
        </Text>
        {["Fetch", "Pull", "Push"].map(label => (
          <Pressable class="h-7 justify-center rounded-control px-1.5 hover:bg-chip disabled:opacity-40"
            disabled={busy() || (props.status.rebasing && label !== "Fetch")}
            onPress={() => void sync(label)} testID={"herdr-git-" + label.toLowerCase()}>
            <Text class="text-caption font-medium text-foreground">{label}</Text>
          </Pressable>
        ))}
      </View>
      <If when={!!detail()}>
        {() => <CommitDetail detail={detail()!} back={() => detail.set(null)} openDiff={props.openDiff} />}
      </If>
      <If when={!detail()}>
        <If when={props.status.rebasing} else={
          <View class="flex-row items-center gap-1 px-2 py-2">
            <Check state={groups().check} label={groups().check === "checked" ? "全部取消暂存" : "暂存全部非冲突文件"}
              disabled={busy() || !props.status.staged.length && !props.status.unstaged.length} testID="herdr-git-select-all"
              toggle={() => groups().check === "checked" ? toggle("staged", props.status.staged) : toggle("unstaged", props.status.unstaged)} />
            <Input value={message()} onChange={({ value }) => message.set(value)} onSubmit={() => void submit()}
              onFocus={() => focused.set(true)} onBlur={() => focused.set(false)}
              placeholder="提交说明…" accessibilityLabel="Git 提交说明" testID="herdr-changes-commit-input"
              class="mr-1 h-[34px] min-w-0 flex-1 rounded-field border border-input bg-card px-2.5 text-caption text-foreground placeholder:text-faint-foreground focus:border-ring" />
            <Button label="提交" size="sm" variant="primary" disabled={!canCommit()} onPress={() => void submit()}
              testID="herdr-changes-commit-btn" />
          </View>
        }>
          <View class="gap-1 bg-feedback-warning-bg px-3 py-2">
            <View class="flex-row items-center gap-2">
              <Text class="min-w-0 flex-1 text-caption font-semibold text-feedback-warning">变基进行中</Text>
              <Button label="中止" size="sm" variant="ghost" disabled={busy()} testID="herdr-git-rebase-abort"
                onPress={() => confirm.set({ title: "中止变基？", message: "将恢复变基前的状态，放弃本次冲突处理。", label: "中止",
                  run: () => void run("rebase-abort") })} />
              <Button label="继续" size="sm" disabled={busy() || !!props.status.conflicted.length}
                onPress={() => void run("rebase-continue")} testID="herdr-git-rebase-continue" />
            </View>
            <If when={!!props.status.conflicted.length}>
              <Text class="text-caption text-feedback-warning">变基时，己方是变基目标，对方是正在重放的提交。</Text>
            </If>
          </View>
        </If>

        <Scroll class="min-h-0 flex-1" contentClass="px-2 pb-4">
          <If when={!groups().groups.length}><EmptyState text="工作区干净，暂无未提交改动" /></If>
          <Each of={groups().groups} key={group => group.id}>
            {group => {
              const id = () => group().id;
              const staged = () => id() === "staged";
              const conflict = () => id() === "conflicted";
              const action = () => staged() ? "取消暂存" : conflict() ? "标记为已解决" : "暂存";
              return (
                <View class="mb-2">
                  <View class="h-8 flex-row items-center gap-1 rounded-control bg-secondary">
                    <Check state={group().check} label={"全部" + action()} disabled={busy()} toggle={() => toggle(id(), group().files)}
                      testID={conflict() ? "herdr-git-resolved-all" : staged() ? "herdr-changes-unstage-all" : "herdr-changes-stage-all"} />
                    <Text class={conflict() ? "text-caption font-semibold text-feedback-error" : "text-caption font-semibold text-muted-foreground"}>
                      {group().label + " (" + group().files.length + ")"}
                    </Text>
                  </View>
                  <Each of={group().files} key={file => file.path}>
                    {file => {
                      const path = () => file().path;
                      const badge = () => badges[file().status] ?? badges.modified!;
                      const openFile = () => dispatchHerdrDockIntent({ kind: "openFile", path: path(), collapseTree: true });
                      return (
                        <View class="h-8 flex-row items-center gap-1 rounded-control hover:bg-secondary" onContextMenu={e => {
                          const target = path();
                          void Menu.popup([
                            { label: "打开原文件", disabled: file().status === "deleted", onSelect: openFile },
                            { label: "复制相对路径", onSelect: () => void copyPath(target) },
                            { label: "复制绝对路径", onSelect: () => void copyPath(absolutePath(props.cwd, target)) },
                          ], e.pagePosition);
                        }}>
                          <Check state={staged() ? "checked" : groups().partial.has(path()) ? "mixed" : "empty"}
                            label={action() + " " + path()} disabled={busy()} toggle={() => toggle(id(), [file()])}
                            testID={"herdr-git-" + (staged() ? "unstage-" : conflict() ? "resolved-" : "stage-") + path()} />
                          <Pressable class="h-8 min-w-0 flex-1 flex-row items-center gap-1.5" tooltip={path()}
                            accessibilityLabel={(staged() ? "查看暂存差异 " : "查看文件差异 ") + path()}
                            testID={"herdr-git-diff-" + id() + "-" + path()} onPress={() => props.openDiff(file())}>
                            <Text class={"w-3.5 text-center text-caption font-semibold " + badge().color}>{badge().letter}</Text>
                            <PathLabel path={path()} />
                          </Pressable>
                          <If when={conflict()}>
                            {(["ours", "theirs"] as const).map(side => (
                              <Pressable class="h-7 justify-center rounded-control px-1.5 hover:bg-chip" disabled={busy()}
                                onPress={() => resolve(path(), side)} testID={"herdr-git-" + side + "-" + path()}>
                                <Text class="text-caption text-foreground">{side === "ours" ? "保留己方" : "保留对方"}</Text>
                              </Pressable>
                            ))}
                          </If>
                          <If when={id() === "unstaged"}>
                            <IconButton icon="rotateCcw" variant="ghost" label={"丢弃更改 " + path()} disabled={busy()}
                              onPress={() => discard(file())} testID={"herdr-git-discard-" + path()} />
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              );
            }}
          </Each>

          <View class="border-t border-edge">
            <DisclosureRow title="储藏 · Stash" open={stashOpen()} onPress={() => stashOpen.set(!stashOpen())} testID="herdr-git-stash" />
            <If when={stashOpen()}>
              <View class="gap-1 py-2">
                <View class="flex-row items-center gap-1">
                  <Input value={stashMessage()} onChange={({ value }) => stashMessage.set(value)}
                    placeholder="储藏说明（可选）" accessibilityLabel="储藏说明" testID="herdr-git-stash-input"
                    class="h-[34px] min-w-0 flex-1 rounded-field border border-input bg-card px-2.5 text-caption text-foreground placeholder:text-faint-foreground" />
                  <Button label="储藏更改" size="sm" onPress={() => void pushStash()} testID="herdr-git-stash-push"
                    disabled={busy() || !groups().groups.length || !!props.status.conflicted.length} />
                </View>
                <Each of={stashes()} key={stash => stash.index}>
                  {stash => (
                    <View class="flex-row items-center gap-1 pl-2">
                      <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-foreground" tooltip={stash().message}>{stash().message}</Text>
                      <Button label="恢复" size="sm" variant="ghost" disabled={busy()} testID={"herdr-git-stash-pop-" + stash().index}
                        onPress={() => void run("stash-pop", { index: stash().index, message: stash().message })} />
                      <IconButton icon="trash" variant="ghost" label="删除储藏" disabled={busy()} onPress={() => drop(stash())}
                        testID={"herdr-git-stash-drop-" + stash().index} />
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>
          <View class="border-t border-edge">
            <DisclosureRow title="提交历史" open={historyOpen()} onPress={() => historyOpen.set(!historyOpen())} testID="herdr-git-history" />
            <If when={historyOpen()}>
              <If when={!commits().length && !loading()}><EmptyState text="暂无提交" /></If>
              <Each of={commits()} key={commit => commit.hash}>
                {commit => (
                  <Pressable class="gap-1 rounded-control px-2 py-2 hover:bg-secondary" disabled={busy()}
                    accessibilityLabel={"查看提交 " + commit().message} onPress={() => void viewCommit(commit().hash)}
                    testID={"herdr-git-commit-" + commit().shortHash}>
                    <Text class="line-clamp-1 text-label font-medium text-foreground">{commit().message}</Text>
                    <View class="flex-row items-center gap-2">
                      <Text class="font-mono text-[11px] text-muted-foreground">{commit().shortHash}</Text>
                      <Text class="min-w-0 flex-1 line-clamp-1 text-[11px] text-muted-foreground">{commit().author}</Text>
                      <Text class="text-[11px] text-faint-foreground">{commit().date.slice(0, 10)}</Text>
                    </View>
                  </Pressable>
                )}
              </Each>
              <If when={more()}>
                <Button label="加载更多" size="sm" variant="ghost" disabled={loading()} onPress={() => void loadHistory(commits())}
                  testID="herdr-git-history-more" />
              </If>
            </If>
          </View>
        </Scroll>
      </If>

      <Modal open={!!confirm()} onClose={dismiss} width={384} testID="herdr-git-dialog">
        <ModalHeader title={confirm()?.title || ""} onClose={dismiss} />
        <ModalBody><Text class="line-clamp-6 text-body text-foreground">{confirm()?.message || ""}</Text></ModalBody>
        <ModalFooter>
          <Button label="取消" onPress={dismiss} testID="herdr-git-cancel" />
          <Button label={confirm()?.label || "确定"} variant="primary" disabled={busy()} onPress={accept} testID="herdr-git-confirm" />
        </ModalFooter>
      </Modal>
    </View>
  );
}
