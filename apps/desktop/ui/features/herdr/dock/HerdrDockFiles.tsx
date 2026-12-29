import { Clipboard, signal, Text, View, type Point } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { Menu } from "nsh/desktop";
import { Button, EmptyState, Modal, ModalBody, ModalFooter, ModalHeader, TextField } from "../../../components";
import { notify } from "../../../state/feedback";
import {
  activeHerdrFilesCwd as cwd, activeHerdrDockScope, dispatchHerdrDockIntent,
  herdrDockFilesState as state, patchHerdrDockFiles as patch,
} from "../../../state/herdr-dock";
import { absolutePath, ancestors, basename, dropPath, joinPath, parentDir, remapPath, validName } from "./herdr-files";
import { applyFileOperation, explorerWidth, resizeTree, showHidden, toggleHidden, workspaceFiles, type FileOperation } from "./herdr-file-client";
import { absoluteFile, isHtml } from "./herdr-links";
import { openHtml } from "./herdr-preview";
import { HerdrProjectSearch } from "./HerdrProjectSearch";
import { HerdrRichPreview } from "./HerdrRichPreview";
import { HerdrSyntaxWarmup } from "./HerdrCodeViewer";
import { FileTool, HerdrFileTree } from "./HerdrFileTree";

const titles = { create: "新建文件", mkdir: "新建文件夹", rename: "重命名", delete: "删除", copy: "复制到当前目录" };
type FileDialog = { kind: keyof typeof titles; path: string };

export function HerdrDockFiles() {
  const files = workspaceFiles();
  const search = () => dispatchHerdrDockIntent({ kind: "projectSearch" });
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
  const place = () => JSON.stringify([activeHerdrDockScope(), path()]);
  return (
    <View testID="herdr-dock-files" class="min-h-0 flex-1 bg-background">
      <If when={!cwd()}>
        <View class="flex-1 items-center justify-center px-6"><EmptyState text="请选择工作区以浏览文件" /></View>
      </If>
      <If when={!!cwd()}>
        <If when={!path()}>{() => <HerdrSyntaxWarmup />}</If>
        <ResizablePanelGroup class="min-h-0 flex-1" handleClass="bg-edge group-hover:bg-ring" handleAccessibilityLabel="调整文件树宽度">
          <ResizablePanel visible={state().explorerOpen || !path()} size={path() ? explorerWidth() : null}
            minSize={180} maxSize={path() ? 400 : null} onResize={e => resizeTree(e.size)}>
            <HerdrFileTree files={files} root={root()} search={search} menu={menu} create={ask} drop={drop} />
          </ResizablePanel>
          <ResizablePanel visible={!!path()} minSize={140} class="min-h-0 overflow-hidden bg-card">
            <View class="h-11 flex-row items-center gap-0.5 border-b border-edge px-1.5">
              <FileTool icon={state().explorerOpen ? "chevronLeft" : "chevronRight"} id="tree-toggle"
                label={state().explorerOpen ? "折叠文件树" : "展开文件树"} press={() => patch({ explorerOpen: !state().explorerOpen })} />
              <Text testID="herdr-files-preview-path" class="min-w-0 flex-1 line-clamp-1 text-caption font-semibold text-foreground">{path()}</Text>
              <If when={absoluteFile(path())} else={<>
                <If when={isHtml(path()) && !!preview() && !files.remote()}>
                  <FileTool icon="external" id="html" label="在内置浏览器中打开" press={() => void openHtml(path(), preview()!)} />
                </If>
                <FileTool icon="locate" label="定位当前文件" id="locate" press={locate} />
                <If when={!files.remote()}><FileTool icon="more" label="文件操作" id="menu" press={() => menu(path())} /></If>
              </>}>
                <Text class="rounded-control bg-secondary px-2 text-caption text-muted-foreground">外部文件 · 只读</Text>
              </If>
              <FileTool icon="close" label="关闭预览" id="back" press={() => patch({ selectedPath: null, explorerOpen: true })} />
            </View>
            <If when={!preview()}>
              <EmptyState text={files.previewError() || "正在读取文件…"} />
            </If>
            <If when={!!preview()}>
              <Each of={[place()]} key={id => id}>
                {id => <HerdrRichPreview place={id()} file={preview()!} remote={files.remote()} force={files.forcePreview}
                  saved={content => {
                    if (place() === id()) preview.update(file => file ? { ...file, content } : file);
                  }} />}
              </Each>
            </If>
          </ResizablePanel>
        </ResizablePanelGroup>
      </If>
      <If when={!!state().projectSearch && !files.remote()}>{() => <HerdrProjectSearch />}</If>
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
