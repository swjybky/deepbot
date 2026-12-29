import { Clipboard, computed, List, Scroll, signal, Text, token, View } from "nsh";
import { EmptyState, Icon, IconButton, Pressable } from "../../../components";
import { notify } from "../../../state/feedback";
import {
  herdrFileRefs, herdrViewMode, requestHerdrComposerFocus, selectedHerdrArchiveId,
  selectedHerdrPaneId, switchHerdrViewMode,
} from "../../../state/herdr";
import {
  activeHerdrFilesCwd, activeHerdrMachineId, dispatchHerdrDockIntent, herdrDockFocused, toggleHerdrDockFocus,
} from "../../../state/herdr-dock";
import { formatSidebarTime } from "../herdr-chat-model";
import { absolutePath, basename, parentDir } from "./herdr-files";
import { dockAgents, dockOutputs } from "./herdr-output-state";
import { filterOutputs, outputPreview, outputReference, outputTypes, type OutputType } from "./herdr-outputs";

const icons = { 文档: "file", 网页: "globe", 图片: "image", 图表: "chart", 数据: "layers", 音视频: "play" } as const;

function reference(path: string) {
  if (!selectedHerdrPaneId() || selectedHerdrArchiveId()) return notify("info", "请先选择可发送的对话");
  const ref = outputReference(path);
  if (!herdrFileRefs().some(item => item.id === ref.id)) herdrFileRefs.update(items => [...items, ref]);
  if (herdrDockFocused()) toggleHerdrDockFocus();
  if (herdrViewMode() !== "chat") switchHerdrViewMode("chat");
  else requestHerdrComposerFocus();
}

async function copy(path: string) {
  try {
    await Clipboard.writeText(absolutePath(activeHerdrFilesCwd(), path));
    notify("success", "已复制路径");
  } catch { notify("error", "复制路径失败"); }
}

export function HerdrDockOutputs(props: { agent: string; clear: () => void }) {
  const filter = signal<OutputType | "全部">("全部");
  const names = computed(() => new Map(dockAgents().map(agent => [agent.id, agent.title])));
  const source = computed(() => names().get(props.agent));
  const files = computed(() => filterOutputs(dockOutputs(), "全部", source() ? props.agent : undefined));
  const types = computed(() => outputTypes.filter(type => files().some(file => file.type === type)));
  const rows = computed(() => filterOutputs(files(), filter()));
  return <View class="min-h-0 flex-1" testID="herdr-dock-outputs">
    <View class="flex-row items-center gap-2 px-4 py-3">
      <Text class="text-label font-semibold text-foreground">{"交付物 · " + rows().length}</Text>
      <If when={!!source()}>
        <Pressable class="h-6 min-w-0 shrink flex-row items-center gap-1 rounded-full bg-secondary px-2"
          testID="herdr-output-clear-agent" accessibilityLabel="显示所有来源" onPress={props.clear}>
          <Text class="min-w-0 shrink line-clamp-1 text-caption text-foreground">{source()}</Text>
          <Icon name="close" size={10} color={token("muted-foreground")} />
        </Pressable>
      </If>
    </View>
    <If when={!!files().length || filter() !== "全部"}>
      <Scroll horizontal scrollbar={false} class="h-9 shrink-0" contentClass="flex-row gap-1 px-3">
        <Each of={["全部" as const, ...types()]} key={type => type}>
          {type => <Pressable class={`h-7 justify-center rounded-control px-2.5 ${filter() === type() ? "bg-nav-active" : "hover:bg-chip"}`}
            selected={filter() === type()} onPress={() => filter.set(type())} testID={"herdr-output-filter-" + type()}>
            <Text class={`text-caption ${filter() === type() ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{type()}</Text>
          </Pressable>}
        </Each>
      </Scroll>
    </If>
    <If when={!rows().length}>
      <View class="flex-1 items-center justify-center px-4"><EmptyState text="当前对话暂无匹配的交付物" /></View>
    </If>
    <List each={rows()} class="min-h-0 flex-1" contentClass="px-2" estimatedItemSize={60}>
      {file => <View class="flex-row items-center rounded-row hover:bg-secondary">
        <Pressable class="min-w-0 flex-1 flex-row items-center gap-2.5 px-2 py-2.5"
          testID={"herdr-output-open-" + file().path} tooltip={file().path} accessibilityLabel={"打开 " + file().path}
          onPress={() => dispatchHerdrDockIntent(outputPreview(file().path, !!activeHerdrMachineId()))}>
          <Icon name={icons[file().type]} size={17} color={token("muted-foreground")} />
          <View class="min-w-0 flex-1 gap-1">
            <Text class="line-clamp-1 text-label font-medium text-foreground">{basename(file().path)}</Text>
            <Text class="line-clamp-1 text-caption text-muted-foreground">
              {[file().type, formatSidebarTime(file().time), ...file().agents.map(id => names().get(id)), parentDir(file().path)].filter(Boolean).join(" · ")}
            </Text>
          </View>
        </Pressable>
        <IconButton variant="ghost" icon="copy" label="复制绝对路径" testID={"herdr-output-copy-" + file().path}
          onPress={() => void copy(file().path)} />
        <IconButton variant="ghost" icon="atSign" label="加入参考" testID={"herdr-output-reference-" + file().path}
          onPress={() => reference(file().path)} />
      </View>}
    </List>
  </View>;
}
