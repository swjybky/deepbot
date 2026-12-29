import { isHtml } from "./herdr-links";
import { openHtml } from "./herdr-preview";
import { computed, effect, signal, Text, token, untracked, View, type InputRef, type Point } from "nsh";
import { Input, Tree, type TreeRef } from "nsh/base";
import { EmptyState, Icon, Pressable } from "../../../components";
import { activeHerdrDockScope, herdrDockFilesState as state, patchHerdrDockFiles as patch } from "../../../state/herdr-dock";
import type { IconName } from "../../../theme/icons";
import { showHidden, toggleHidden, type workspaceFiles } from "./herdr-file-client";
import { ancestors, basename, filterTree, highlight, parentDir } from "./herdr-files";

export function FileTool(props: { icon: IconName; label: string; id: string; press: () => void; active?: boolean }) {
  return (
    <Pressable
      onPress={props.press} accessibilityLabel={props.label} tooltip={props.label}
      testID={"herdr-files-" + props.id} selected={!!props.active}
      class={`size-[26px] shrink-0 items-center justify-center rounded-control hover:bg-nav-active ${props.active ? "bg-nav-active" : ""}`}
    >
      <Icon name={props.icon} size={15} strokeWidth={1.7} color={token(props.active ? "foreground" : "muted-foreground")} />
    </Pressable>
  );
}

export function HerdrFileTree(props: {
  files: ReturnType<typeof workspaceFiles>;
  root: string;
  search: () => void;
  menu: (path: string, at?: Point) => void;
  create: (kind: "create" | "mkdir", path: string) => void;
  drop: (uris: string[], path: string) => void;
}) {
  const files = props.files;
  const query = signal("");
  const result = computed(() => filterTree(files.index(), query()));
  const searching = () => !!result().terms.length;
  const selected = signal<string | null>(files.selected());
  effect(() => selected.set(files.selected()));
  const expanded = computed(() => state().expandedDirs);
  const expandedSet = computed(() => new Set(expanded()));
  const isDir = (id: string) => !!files.index().byPath.get(id)?.children;
  const directory = () => {
    const id = selected();
    if (!id || !files.index().byPath.has(id)) return "";
    return isDir(id) ? id : parentDir(id);
  };
  const dragging = signal(false);
  let tree: TreeRef | undefined;
  let input: InputRef | undefined;

  const reveal = (path: string) => {
    query.set("");
    selected.set(path);
    patch({ expandedDirs: [...new Set([...expanded(), ...ancestors(path)])] });
    requestAnimationFrame(() => tree?.revealItem(path));
  };

  // A rename can stop matching the current filter. Reveal only once the new row exists.
  effect(() => {
    const path = files.writtenPath();
    if (path && files.index().byPath.has(path)) untracked(() => reveal(path));
  });

  let revealed = 0;
  effect(() => {
    activeHerdrDockScope();
    revealed = 0;
    query.set("");
  });
  effect(() => {
    const { revealRequest, selectedPath } = state();
    if (revealRequest <= revealed || !selectedPath) return;
    if (files.index().byPath.has(selectedPath)) {
      revealed = revealRequest;
      untracked(() => reveal(selectedPath));
    } else if (files.remote()) {
      const missing = ancestors(selectedPath).filter(dir => !expandedSet().has(dir));
      if (missing.length) patch({ expandedDirs: [...expanded(), ...missing] });
    }
  });
  const searchRequest = computed(() => state().searchRequest);
  effect(() => {
    if (searchRequest()) requestAnimationFrame(() => input?.focus());
  });
  const open = (id: string) => {
    if (!isDir(id) && !files.remote() && isHtml(id)) return openHtml(id);
    if (!isDir(id)) patch({ selectedPath: id });
    else if (searching()) reveal(id);
  };
  const submit = () => {
    if (!searching()) return;
    const first = result().items.find(item => !isDir(item.id)) ?? result().items[0];
    if (first) {
      open(first.id);
      if (!isDir(first.id)) reveal(first.id);
    }
  };
  const expand = (all: boolean) => {
    query.set("");
    patch({ expandedDirs: all ? files.index().dirs : [] });
  };
  return (
    <View class={`min-h-0 flex-1 ${dragging() ? "bg-nav-active" : "bg-sidebar"}`}
      testID="herdr-files-explorer"
      onContextMenu={e => { if (!files.remote()) props.menu("", e.pagePosition); }}
      onFileDragEnter={() => { if (!files.remote()) dragging.set(true); }} onFileDragLeave={() => dragging.set(false)}
      onFileDrop={e => { dragging.set(false); if (!files.remote()) props.drop(e.uris, ""); }}>
      <View class="gap-1 border-b border-edge px-2 pb-1 pt-2">
        <View class="h-8 flex-row items-center gap-1.5 rounded-control border border-edge bg-card pl-2 pr-1 focus-within:border-ring">
          <Icon name="search" size={13} color={token("muted-foreground")} />
          <Input ref={node => { input = node; }} value={query()} onChange={e => query.set(e.value)}
            onSubmit={submit} placeholder={files.remote() ? "筛选已加载文件" : "搜索文件或路径"} accessibilityLabel="筛选工作区文件"
            testID="herdr-files-filter" class="h-7 min-w-0 flex-1 text-caption text-foreground" />
          <If when={!!query()}>
            <FileTool icon="close" label="清空筛选" id="clear" press={() => query.set("")} />
          </If>
        </View>
        <View class="flex-row items-center justify-between">
          <If when={!files.remote()} else={<Text class="pl-1 text-caption text-muted-foreground">远端只读</Text>}>
            <FileTool icon="filePlus" label="新建文件" id="create" press={() => props.create("create", directory())} />
            <FileTool icon="folderPlus" label="新建文件夹" id="mkdir" press={() => props.create("mkdir", directory())} />
            <FileTool icon="expandTree" label="全部展开" id="expand" press={() => expand(true)} />
          </If>
          <FileTool icon="collapseTree" label="全部收起" id="collapse" press={() => expand(false)} />
          <FileTool icon="eye" active={showHidden()} label={showHidden() ? "隐藏点文件" : "显示隐藏文件"} id="hidden-toggle" press={toggleHidden} />
          <FileTool icon="rotateCcw" label="刷新文件列表" id="refresh" press={files.refresh} />
        </View>
      </View>
      <View class="flex-row items-center px-2 py-0.5">
        <Text class="min-w-0 flex-1 line-clamp-1 pl-1 text-caption font-semibold text-muted-foreground">
          {searching() ? `${result().items.length}${result().limited ? "+" : ""} 个匹配` : props.root}
        </Text>
        <If when={!files.remote()}>
          <FileTool icon="search" label="全项目内容搜索" id="project-search" press={props.search} />
          <FileTool icon="more" label="根目录操作" id="root-menu" press={() => props.menu("")} />
        </If>
      </View>
      <If when={!!files.error() || !!files.watchError() || files.truncated()}>
        <Text class="px-3 py-1 text-caption text-feedback-warning">{files.error() || files.watchError() || "仅显示扫描范围内的文件"}</Text>
      </If>
      <If when={!result().items.length && !files.error()}>
        <EmptyState text={files.loading() ? "正在读取目录…" : searching() ? "没有匹配的文件" : "文件夹为空"} />
      </If>
      <Tree ref={node => { tree = node; }} items={result().items}
        class="min-h-0 flex-1" testID="herdr-files-tree" accessibilityLabel="工作区文件树"
        listClass="px-1.5 pb-2" itemClass="group h-7 rounded-control hover:bg-chip selected:bg-nav-active"
        expanded={expanded()} selected={selected()}
        onExpandedChange={e => { if (!searching()) patch({ expandedDirs: e.expanded }); }}
        onSelectedChange={e => { selected.set(e.selected); open(e.selected); }}
        onAction={e => open(e.id)}
        renderItem={row => (
          <View class="h-7 min-w-0 flex-1 flex-row items-center gap-1 pr-2" style={{ paddingLeft: 4 + row.depth * 13 }}
            tooltip={row.id} onContextMenu={e => { if (!files.remote()) props.menu(row.id, e.pagePosition); }} testID={"herdr-file-row-" + row.id}
            onFileDrop={e => { dragging.set(false); if (!files.remote()) props.drop(e.uris, isDir(row.id) ? row.id : parentDir(row.id)); }}>
            <View class="w-3">
              <If when={row.folder}>
                <Icon name={expandedSet().has(row.id) ? "chevronDown" : "chevronRight"} size={11} color={token("muted-foreground")} />
              </If>
            </View>
            <Icon name={isDir(row.id) ? "folder" : "file"} size={14} color={token("muted-foreground")} />
            <Text class="min-w-0 flex-1 line-clamp-1 pl-0.5 text-caption text-foreground">
              {searching() ? highlight(basename(row.id) + (parentDir(row.id) ? "   " + parentDir(row.id) : ""), result().terms).map(part =>
                <Text class={part.hit ? "font-semibold text-feedback-info" : "text-foreground"}>{part.text}</Text>
              ) : row.label}
            </Text>
          </View>
        )}
      />
    </View>
  );
}
