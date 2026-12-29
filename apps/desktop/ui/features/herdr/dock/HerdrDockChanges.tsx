import { computed, effect, signal, Text, untracked, View } from "nsh";
import { Button, EmptyState, IconButton, Pressable } from "../../../components";
import { herdrBridge, selectedHerdrPaneId } from "../../../state/herdr";
import {
  activeHerdrDockCwd, activeHerdrDockScope, fetchWorkspaceGitStatus, herdrDockOpen,
  pendingReview, type WorkspaceGitStatus,
} from "../../../state/herdr-dock";
import { appSurface } from "../../../state/ui";
import { HerdrAiChangesView } from "./HerdrAiChangesView";
import { HerdrDiffViewer } from "./HerdrDiffViewer";
import { HerdrGitSections } from "./HerdrGitSections";
import { gitWrite, type GitDiffTarget } from "./herdr-git-client";
import { watchWorkspace } from "./herdr-workspace-watch";

const modes = [
  { id: "git", label: "工作区 Git" },
  { id: "ai", label: "本轮 AI 改动" },
] as const;

// WorkspacePanels keys this component by workspace, machine and directory.
export function HerdrDockChanges() {
  const cwd = activeHerdrDockCwd();
  const status = signal<WorkspaceGitStatus | null>(null);
  const error = signal("");
  const initializing = signal(false);
  const mode = signal<"git" | "ai">("git");
  const target = signal<GitDiffTarget | null>(null);
  const branchRequest = signal(0);
  const revision = signal(0);
  const fileRevision = signal(0);
  const visible = computed(() => !!cwd && herdrDockOpen() && appSurface() === "herdr");
  const openDiff = (item: GitDiffTarget) => target.set(item);
  const refresh = () => {
    revision.update(n => n + 1);
    fileRevision.update(n => n + 1);
  };
  const init = async () => {
    if (initializing()) return;
    initializing.set(true);
    if (await gitWrite(cwd, "init")) refresh();
    initializing.set(false);
  };

  effect(() => {
    selectedHerdrPaneId();
    if (untracked(mode) === "ai") target.set(null);
  });
  effect(() => {
    const request = pendingReview();
    if (!request || request.scope !== activeHerdrDockScope()) return;
    pendingReview.set(null);
    const { intent } = request;
    mode.set(intent.kind === "openChanges" ? intent.subView ?? "git" : "git");
    target.set(intent.kind === "openChanges" && intent.filePath
      ? { path: intent.filePath, staged: !!intent.staged, combined: intent.subView === "ai" } : null);
    if (intent.kind === "openBranchPicker") branchRequest.update(n => n + 1);
  });

  effect(() => {
    if (!visible()) return;
    const bridge = herdrBridge();
    if (!bridge) return;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    const stop = typeof WebSocket === "undefined" ? undefined : watchWorkspace(bridge, cwd, true, message => {
      if (message.type === "error") return;
      clearTimeout(debounce);
      debounce = setTimeout(refresh, 500);
    });
    // Poll only the index. Re-reading two multi-megabyte blobs on each tick
    // would waste bandwidth and invalidate a selection during a slow read.
    const fallback = setInterval(() => revision.update(n => n + 1), 5000);
    return () => {
      clearTimeout(debounce);
      clearInterval(fallback);
      stop?.();
    };
  });
  effect(() => {
    if (!visible() || !herdrBridge()) return;
    revision();
    let live = true;
    void fetchWorkspaceGitStatus(cwd).then(next => {
      if (!live) return;
      status.set(next);
      error.set("");
    }, err => { if (live) error.set(String(err)); });
    return () => { live = false; };
  });

  return (
    <View testID="herdr-dock-changes" class="min-h-0 flex-1 bg-background">
      <If when={!cwd}>
        <View class="flex-1 items-center justify-center px-6"><EmptyState text="请选择本机工作区查看变更" /></View>
      </If>
      <If when={!!cwd}>
        <View class="absolute inset-0" style={{ visibility: target() ? "hidden" : "visible", pointerEvents: target() ? "none" : "auto" }}>
          <View class="flex-row items-center justify-between border-b border-edge px-3 py-1.5">
            <View class="flex-row gap-0.5 rounded-row bg-secondary p-0.5">
              <Each of={modes} key={item => item.id}>
                {item => (
                  <Pressable testID={"herdr-changes-" + item().id} selected={mode() === item().id}
                    class={`h-6 justify-center rounded-control px-2 ${mode() === item().id ? "bg-card" : "hover:bg-chip"}`}
                    onPress={() => { branchRequest.set(0); mode.set(item().id); }}>
                    <Text class={`text-caption ${mode() === item().id ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{item().label}</Text>
                  </Pressable>
                )}
              </Each>
            </View>
            <If when={mode() === "git"}>
              <IconButton icon="rotateCcw" variant="ghost" label="刷新 Git 状态" onPress={refresh} testID="herdr-changes-refresh" />
            </If>
          </View>
          <If when={mode() === "ai"}><HerdrAiChangesView cwd={cwd} openDiff={openDiff} /></If>
          <If when={mode() === "git"}>
            <If when={!!error()}><EmptyState text={error()} /></If>
            <If when={!status() && !error()}><EmptyState text="正在检查 Git 变更…" /></If>
            <If when={status()?.isGitRepo === false}>
              <View class="flex-1 items-center justify-center gap-3 px-5">
                <EmptyState text={"当前目录不是 Git 仓库\n" + cwd} />
                <Button size="sm" testID="herdr-git-init" disabled={initializing()} label="初始化 Git 仓库" onPress={() => void init()} />
              </View>
            </If>
            <If when={status()?.isGitRepo === true}>
              <HerdrGitSections cwd={cwd} status={status()!} branchRequest={branchRequest()} refresh={refresh} openDiff={openDiff} />
            </If>
          </If>
        </View>
        <If when={!!target()}>
          <HerdrDiffViewer cwd={cwd} target={target()!} revision={fileRevision()} back={() => target.set(null)} />
        </If>
      </If>
    </View>
  );
}
