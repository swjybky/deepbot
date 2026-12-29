import { Clipboard, computed, List, signal, Text, View, type Point } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { Menu } from "nsh/desktop";
import { Button, EmptyState, Modal, ModalBody, ModalFooter, ModalHeader, TextField } from "../../../components";
import { notify } from "../../../state/feedback";
import {
  activeHerdrDockCwd as cwd, activeHerdrDockScope, dispatchHerdrDockIntent,
  herdrDockFilesState as state, patchHerdrDockFiles as patch,
} from "../../../state/herdr-dock";
import { absolutePath, ancestors, basename, dropPath, joinPath, parentDir, remapPath, validName } from "./herdr-files";
import { applyFileOperation, explorerWidth, resizeTree, showHidden, toggleHidden, workspaceFiles, type FileOperation } from "./herdr-file-client";
import { FileTool, HerdrFileTree } from "./HerdrFileTree";

const titles = { create: "新建文件", mkdir: "新建文件夹", rename: "重命名", delete: "删除", copy: "复制到当前目录" };
type FileDialog = { kind: keyof typeof titles; path: string };

export function HerdrDockFiles() {
  const files = workspaceFiles();
  const path = () => files.selected() ?? "";
  const root = () => basename(cwd().replaceAll("\\", "/").replace(/\/$/, "")) || cwd();
  const dialog = signal<FileDialog | null>(null);
  const name = signal("");
  const busy = signal(false);
  const clipboard = signal<{ kind: "copy" | "move"; path: string } | null>(null);
  const deleting = () => dialog()?.kind === "delete";
  const close = () => { if (!busy()) dialog.set(null); };
  const ask = (kind: FileDialog["kind"], path: string) => {
    name.set(kind === "rename" || kind === "copy" ? basename(path) : "");
    dialog.set({ kind, path });
  };
  const locate = () => {
    if (!showHidden() && path().split("/").some(part => part.startsWith("."))) toggleHidden();
    dispatchHerdrDockIntent({ kind: "revealInTree", path: path() });
  };

  const run = async (op: FileOperation) => {
    if (busy()) return;
    const scope = activeHerdrDockScope();
    busy.set(true);
    try {
      await applyFileOperation(cwd(), op);
      if (scope !== activeHerdrDockScope() || op.kind === "reveal") return;
      dialog.set(null);
      const dest = "target" in op ? op.target : op.path;
      let selectedPath = files.selected();
      let dirs = state().expandedDirs;
      if (op.kind === "rename" || op.kind === "move" || op.kind === "delete") {
        const target = op.kind === "delete" ? null : dest;
        selectedPath = remapPath(selectedPath, op.path, target);
        dirs = dirs.map(dir => remapPath(dir, op.path, target)).filter((dir): dir is string => !!dir);
        clipboard.set(null);
      }
      if (op.kind === "create") selectedPath = dest;
      if (op.kind !== "delete") {
        dirs = [...new Set([...dirs, ...ancestors(dest), ...(op.kind === "upload" && dest ? [dest] : [])])];
        if (basename(dest).startsWith(".") && !showHidden()) toggleHidden();
      }
      patch({ expandedDirs: dirs, selectedPath, explorerOpen: true });
      files.refreshAfterWrite(op.kind === "delete" ? "" : dest);
    } catch (err) {
      notify("error", err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };
  const confirm = () => {
    const action = dialog();
    if (!action || (!deleting() && !validName(name()))) return;
    const { kind, path } = action;
    if (kind === "delete") void run({ kind, path });
    else if (kind === "rename" || kind === "copy") void run({ kind, path, target: joinPath(parentDir(path), name()) });
    else void run({ kind, path: joinPath(path, name()) });
  };
  const drop = (uris: string[], dir: string) => {
    try { void run({ kind: "upload", path: dir, sources: uris.map(dropPath) }); }
    catch { notify("error", "无法识别拖入的本机文件"); }
  };
  const paste = (dir: string) => {
    const item = clipboard();
    if (!item) return;
    const target = joinPath(dir, basename(item.path));
    if (item.kind === "copy" && target === item.path) ask("copy", item.path);
    else void run({ ...item, target });
  };
  const copy = async (value: string) => {
    try { await Clipboard.writeText(value); notify("success", "已复制路径"); }
    catch { notify("error", "复制路径失败"); }
  };
  const menu = (id: string, at?: Point) => {
    const folder = !id || !!files.index().byPath.get(id)?.children;
    const dir = folder ? id : parentDir(id);
    void Menu.popup([
      { label: titles.create, onSelect: () => ask("create", dir) },
      { label: titles.mkdir, onSelect: () => ask("mkdir", dir) },
      { type: "separator" },
      !!id && { label: "复制", onSelect: () => clipboard.set({ kind: "copy", path: id }) },
      !!id && { label: "剪切", onSelect: () => clipboard.set({ kind: "move", path: id }) },
      { label: "粘贴", disabled: !clipboard(), onSelect: () => paste(dir) },
      !!id && { label: titles.rename, onSelect: () => ask("rename", id) },
      { type: "separator" },
      { label: "复制相对路径", onSelect: () => void copy(id || ".") },
      { label: "复制绝对路径", onSelect: () => void copy(id ? absolutePath(cwd(), id) : cwd()) },
      { label: "在文件管理器中打开", onSelect: () => void run({ kind: "reveal", path: id }) },
      !!id && { type: "separator" },
      !!id && { label: titles.delete, onSelect: () => ask("delete", id) },
    ], at);
  };

  const preview = files.preview;
  const lines = computed(() => preview()?.content.split("\n") ?? []);
  return (
    <View testID="herdr-dock-files" class="min-h-0 flex-1 bg-background">
      <If when={!cwd()}>
        <View class="flex-1 items-center justify-center px-6"><EmptyState text="请选择本机工作区以浏览文件" /></View>
      </If>
      <If when={!!cwd()}>
        <ResizablePanelGroup class="min-h-0 flex-1" handleClass="bg-edge group-hover:bg-ring" handleAccessibilityLabel="调整文件树宽度">
          <ResizablePanel visible={state().explorerOpen || !path()} size={path() ? explorerWidth() : null}
            minSize={180} maxSize={path() ? 400 : null} onResize={e => resizeTree(e.size)}>
            <HerdrFileTree files={files} root={root()} menu={menu} create={ask} drop={drop} />
          </ResizablePanel>
          <ResizablePanel visible={!!path()} minSize={140} class="min-h-0 overflow-hidden bg-card">
            <View class="h-11 flex-row items-center gap-0.5 border-b border-edge px-1.5">
              <FileTool icon={state().explorerOpen ? "chevronLeft" : "chevronRight"} id="tree-toggle"
                label={state().explorerOpen ? "折叠文件树" : "展开文件树"} press={() => patch({ explorerOpen: !state().explorerOpen })} />
              <Text testID="herdr-files-preview-path" class="min-w-0 flex-1 line-clamp-1 text-caption font-semibold text-foreground">{path()}</Text>
              <FileTool icon="locate" label="定位当前文件" id="locate" press={locate} />
              <FileTool icon="more" label="文件操作" id="menu" press={() => menu(path())} />
              <FileTool icon="close" label="关闭预览" id="back" press={() => patch({ selectedPath: null, explorerOpen: true })} />
            </View>
            <If when={!preview()}>
              <EmptyState text={files.previewError() || "正在读取文件…"} />
            </If>
            <If when={!!preview()?.binary}><EmptyState text="二进制文件，暂不支持文本预览" /></If>
            <If when={!!preview()?.tooLarge && !preview()?.binary}>
              <View class="items-center gap-2 px-2 py-5">
                <Text class="text-caption text-muted-foreground">文件超过 2 MB</Text>
                <Button size="sm" label="预览前 5 MB" onPress={files.forcePreview} testID="herdr-files-force" />
              </View>
            </If>
            <If when={!!preview() && !preview()?.binary && !preview()?.tooLarge}>
              <If when={!!preview()?.truncated}><Text class="px-2 py-1 text-caption text-feedback-warning">仅预览前 5 MB</Text></If>
              <Each of={[path()]} key={id => id}>
                {() => (
                  <List each={lines()} class="min-h-0 flex-1" contentClass="px-2 py-2" testID="herdr-files-preview">
                    {(line, index) => (
                      <View selectable class="min-w-0 flex-row gap-2">
                        <Text class="w-8 text-right text-[11px] text-muted-foreground">{String(index() + 1)}</Text>
                        <Text class="min-w-0 flex-1 font-mono text-[12px] text-foreground">{line() || " "}</Text>
                      </View>
                    )}
                  </List>
                )}
              </Each>
            </If>
          </ResizablePanel>
        </ResizablePanelGroup>
      </If>
      <Modal open={!!dialog()} onClose={close} width={400} testID="herdr-files-dialog">
        <ModalHeader title={titles[dialog()?.kind ?? "create"]} onClose={close} />
        <ModalBody>
          <Text class="text-label text-muted-foreground">{dialog()?.path || root()}</Text>
          <If when={deleting()} else={
            <TextField value={name()} onChange={value => name.set(value)} onSubmit={confirm} autoFocus
              accessibilityLabel="名称" placeholder="输入名称" testID="herdr-files-name" />
          }>
            <Text class="text-label text-feedback-error">将永久删除此项及其全部内容，无法撤销。</Text>
          </If>
        </ModalBody>
        <ModalFooter>
          <Button label="取消" onPress={close} disabled={busy()} testID="herdr-files-cancel" />
          <Button label={deleting() ? "确认删除" : "确定"} variant="primary" onPress={confirm}
            disabled={busy() || (!deleting() && !validName(name()))} testID="herdr-files-confirm" />
        </ModalFooter>
      </Modal>
    </View>
  );
}
