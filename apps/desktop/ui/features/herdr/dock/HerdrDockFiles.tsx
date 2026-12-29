import { Clipboard, computed, effect, Scroll, signal, Text, token, View } from "nsh";
import { Input } from "nsh/base";
import { Button, EmptyState, Icon, IconButton, Pressable } from "../../../components";
import { notify } from "../../../state/feedback";
import {
  activeHerdrDockCwd,
  fetchWorkspaceFileContent,
  fetchWorkspaceFiles,
  type WorkspaceFileContent,
  type WorkspaceFileEntry,
} from "../../../state/herdr-dock";

interface TreeRow {
  entry: WorkspaceFileEntry;
  depth: number;
}

export function HerdrDockFiles() {
  const cwd = () => activeHerdrDockCwd();
  const childrenByDir = signal<Record<string, WorkspaceFileEntry[]>>({});
  const expanded = signal<Record<string, boolean>>({});
  const showHidden = signal(false);
  const filter = signal("");
  const loading = signal(false);
  const error = signal("");
  const preview = signal<WorkspaceFileContent | null>(null);
  const previewLoading = signal(false);

  let loadGen = 0;

  const loadDir = async (sub: string) => {
    const dir = cwd();
    if (!dir) return;
    const gen = loadGen;
    try {
      const entries = await fetchWorkspaceFiles(dir, sub, showHidden());
      if (gen !== loadGen) return;
      childrenByDir.set({ ...childrenByDir(), [sub]: entries });
    } catch (err) {
      if (gen !== loadGen) return;
      if (sub === "") error.set(err instanceof Error ? err.message : String(err));
    }
  };

  const reloadRoot = async () => {
    const dir = cwd();
    if (!dir) {
      childrenByDir.set({});
      return;
    }
    loadGen++;
    loading.set(true);
    error.set("");
    expanded.set({});
    childrenByDir.set({});
    await loadDir("");
    loading.set(false);
  };

  effect(() => {
    const dir = cwd();
    const _hidden = showHidden();
    preview.set(null);
    if (dir) void reloadRoot();
    else childrenByDir.set({});
  });

  const toggleDir = async (relPath: string) => {
    const next = !expanded()[relPath];
    expanded.set({ ...expanded(), [relPath]: next });
    if (next && !childrenByDir()[relPath]) {
      await loadDir(relPath);
    }
  };

  const openFile = async (relPath: string) => {
    const dir = cwd();
    if (!dir) return;
    previewLoading.set(true);
    try {
      const res = await fetchWorkspaceFileContent(dir, relPath);
      preview.set(res);
    } catch (err) {
      notify("error", `读取文件失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      previewLoading.set(false);
    }
  };

  const copyPath = async (relPath: string) => {
    const full = cwd() ? `${cwd().replace(/\/+$/, "")}/${relPath}` : relPath;
    try {
      await Clipboard.writeText(full);
      notify("success", "已复制文件路径");
    } catch {
      notify("error", "复制路径失败");
    }
  };

  const flatRows = computed<TreeRow[]>(() => {
    const map = childrenByDir();
    const exp = expanded();
    const q = filter().trim().toLowerCase();
    const out: TreeRow[] = [];
    const walk = (sub: string, depth: number) => {
      const list = map[sub] ?? [];
      for (const entry of list) {
        if (!q || entry.name.toLowerCase().includes(q) || entry.path.toLowerCase().includes(q)) {
          out.push({ entry, depth });
        }
        if (entry.type === "directory" && exp[entry.path]) {
          walk(entry.path, depth + 1);
        }
      }
    };
    walk("", 0);
    return out;
  });

  const previewLines = computed(() => {
    const p = preview();
    if (!p || p.binary) return [];
    return p.content.split("\n").map((text, idx) => ({ num: idx + 1, text }));
  });

  return (
    <View testID="herdr-dock-files" class="min-h-0 flex-1 bg-background">
      <If when={!cwd()}>
        <View class="flex-1 items-center justify-center px-6">
          <EmptyState text="请先在左侧选择或新建一个 Herdr 会话以浏览工作区文件" />
        </View>
      </If>

      <If when={!!cwd()}>
        <View class="flex-row items-center justify-between gap-2 border-b border-edge px-3 py-2">
          <If when={!!preview()}>
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <IconButton
                icon="arrowLeft"
                variant="ghost"
                label="返回文件树"
                onPress={() => preview.set(null)}
                testID="herdr-files-back"
              />
              <Text class="min-w-0 flex-1 line-clamp-1 text-caption font-semibold text-foreground" testID="herdr-files-preview-path">
                {preview()!.path}
              </Text>
              <IconButton
                icon="copy"
                variant="ghost"
                label="复制绝对路径"
                onPress={() => void copyPath(preview()!.path)}
                testID="herdr-files-copy-path"
              />
            </View>
          </If>

          <If when={!preview()}>
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5 rounded-full border border-edge bg-card px-2.5">
              <Icon name="search" size={12} color={token("faint-foreground")} />
              <Input
                value={filter()}
                onChange={({ value }) => filter.set(value)}
                placeholder="筛选文件名…"
                accessibilityLabel="筛选工作区文件"
                testID="herdr-files-filter"
                class="h-7 min-w-0 flex-1 text-caption text-foreground placeholder:text-faint-foreground"
              />
            </View>
            <Button
              label={showHidden() ? "隐藏点文件" : "显示隐藏"}
              size="sm"
              variant="ghost"
              onPress={() => showHidden.set(!showHidden())}
              testID="herdr-files-hidden-toggle"
            />
            <IconButton
              icon="rotateCcw"
              variant="ghost"
              label="刷新文件列表"
              onPress={() => void reloadRoot()}
              testID="herdr-files-refresh"
            />
          </If>
        </View>

        <If when={!!preview()}>
          <Scroll class="flex-1" contentClass="px-3 py-2">
            <If when={previewLoading()}>
              <EmptyState text="正在读取文件…" />
            </If>
            <If when={!previewLoading() && preview()!.binary}>
              <EmptyState text={`二进制文件（${preview()!.size} 字节），暂不支持文本预览`} />
            </If>
            <If when={!previewLoading() && !preview()!.binary}>
              <View selectable class="gap-0.5 rounded-row border border-edge bg-card p-2.5">
                <If when={preview()!.truncated}>
                  <Text class="pb-1.5 text-caption text-muted-foreground">文件较大，仅预览前 256 KB</Text>
                </If>
                <Each of={previewLines()} key={(l) => String(l.num)}>
                  {(line) => (
                    <View class="flex-row gap-2">
                      <Text class="w-8 shrink-0 text-right text-[11px] text-faint-foreground">{String(line().num)}</Text>
                      <Text class="min-w-0 flex-1 text-[12px] leading-snug text-foreground">{line().text || " "}</Text>
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </Scroll>
        </If>

        <If when={!preview()}>
          <Scroll class="flex-1" contentClass="gap-0.5 px-2 py-2">
            <Text class="px-2 pb-1 text-[11px] text-faint-foreground line-clamp-1">{cwd()}</Text>
            <If when={loading() && flatRows().length === 0}>
              <EmptyState text="正在读取目录…" />
            </If>
            <If when={!!error()}>
              <EmptyState text={error()} />
            </If>
            <If when={!loading() && !error() && flatRows().length === 0}>
              <EmptyState text="目录为空或无匹配文件" />
            </If>
            <Each of={flatRows()} key={(r) => r.entry.path}>
              {(row) => {
                const isDir = () => row().entry.type === "directory";
                const isOpen = () => !!expanded()[row().entry.path];
                return (
                  <Pressable
                    onPress={() => (isDir() ? void toggleDir(row().entry.path) : void openFile(row().entry.path))}
                    accessibilityLabel={`${isDir() ? "目录" : "文件"} ${row().entry.path}`}
                    testID={`herdr-file-row-${row().entry.path}`}
                    class="flex-row items-center gap-1.5 rounded-row px-2 py-1.5 hover:bg-secondary active:bg-chip"
                    style={{ paddingLeft: 8 + row().depth * 14 }}
                  >
                    <If when={isDir()} else={<View class="w-3" />}>
                      <Icon name={isOpen() ? "chevronDown" : "chevronRight"} size={11} color={token("faint-foreground")} />
                    </If>
                    <Icon
                      name={isDir() ? "folder" : "file"}
                      size={14}
                      color={isDir() ? token("muted-foreground") : token("faint-foreground")}
                    />
                    <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-foreground">{row().entry.name}</Text>
                  </Pressable>
                );
              }}
            </Each>
          </Scroll>
        </If>
      </If>
    </View>
  );
}
