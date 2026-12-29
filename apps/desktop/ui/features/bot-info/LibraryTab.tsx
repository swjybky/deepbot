import { computed, effect, signal, Text, token, View, type ViewRef } from "nsh";
import { Input } from "nsh/base";
import { Icon, measureRect, Pressable } from "../../components";
import { currentBot, currentBotId, currentWorks } from "../../state/bots";
import { command, runtime, type Memory } from "../../state/runtime";
import { infoPanelOpen, openLibraryPreview } from "../../state/ui";
import { ArtifactCard } from "./ArtifactCard";
import {
  filterLibraryArtifacts,
  filterLibraryMemories,
  presentMemoryCard,
  type LibraryFilter,
} from "./library-model";

const tabular = { fontVariant: "tabular-nums" } as const;

export function LibraryTab() {
  const searchQuery = signal("");
  const filter = signal<LibraryFilter>("all");
  let addBtnRef: ViewRef | undefined;

  effect(() => {
    currentBotId();
    if (infoPanelOpen()) {
      searchQuery.set("");
      filter.set("all");
    }
  });

  const worksById = computed(() => {
    const map = new Map<string, (typeof works)[number]>();
    const works = currentWorks();
    for (const work of works) map.set(work.id, work);
    return map;
  });

  const allMemories = computed(() => runtime().memories.filter((m) => m.botId === currentBot().id));
  const allArtifacts = computed(() => {
    const map = worksById();
    return runtime().artifacts.filter((a) => map.has(a.workId));
  });

  const filteredMemories = computed(() => filterLibraryMemories(allMemories(), searchQuery()));
  const filteredArtifacts = computed(() => filterLibraryArtifacts(allArtifacts(), worksById(), searchQuery()));

  const hasSearch = computed(() => searchQuery().trim().length > 0);
  const allSearchEmpty = computed(
    () =>
      hasSearch() &&
      filter() === "all" &&
      filteredMemories().length === 0 &&
      filteredArtifacts().length === 0,
  );
  const showMemories = computed(
    () =>
      filter() === "memory" ||
      (filter() === "all" && (!hasSearch() || filteredMemories().length > 0)),
  );
  const showArtifacts = computed(
    () =>
      filter() === "artifact" ||
      (filter() === "all" && (!hasSearch() || filteredArtifacts().length > 0)),
  );

  const openCreateMemory = () => {
    const botId = currentBot().id;
    void measureRect(addBtnRef).then((rect) =>
      openLibraryPreview({ kind: "memoryCreate", botId }, rect),
    );
  };

  const filterItems = computed((): readonly { value: LibraryFilter; label: string }[] => [
    { value: "all", label: "全部" },
    { value: "memory", label: `记忆 (${allMemories().length})` },
    { value: "artifact", label: `产物 (${allArtifacts().length})` },
  ]);

  return (
    <View class="gap-3.5" testID="library-tab">
      <View class="gap-2" testID="library-controls">
        <View
          class="h-9 flex-row items-center gap-2 rounded-field border border-border-subtle bg-card px-2.5 focus-within:border-ring"
          testID="library-search"
        >
          <Icon name="search" size={14} color={token("faint-foreground")} />
          <Input
            value={searchQuery()}
            onChange={({ value }) => searchQuery.set(value)}
            placeholder="搜索记忆与产物…"
            accessibilityLabel="搜索资料库"
            testID="library-search-input"
            class="h-full min-w-0 flex-1 text-label text-foreground placeholder:text-faint-foreground"
          />
          <If when={!!searchQuery()}>
            <Pressable
              onPress={() => searchQuery.set("")}
              accessibilityLabel="清空搜索"
              tooltip="清空搜索"
              testID="library-search-clear"
              class="size-5 shrink-0 items-center justify-center rounded-full hover:bg-chip active:bg-nav-active"
            >
              <Icon name="close" size={12} color={token("muted-foreground")} />
            </Pressable>
          </If>
        </View>

        <View class="flex-row flex-wrap items-center gap-1.5" testID="library-filter">
          <Each of={filterItems()} key={(item) => item.value}>
            {(item) => {
              const active = () => filter() === item().value;
              return (
                <Pressable
                  selected={active()}
                  onPress={() => filter.set(item().value)}
                  testID={`library-filter-${item().value}`}
                  accessibilityLabel={`筛选资料库：${item().label}`}
                  class={`rounded-full px-2.5 py-1 ${active() ? "bg-primary" : "bg-surface-subtle hover:bg-chip"}`}
                >
                  <Text
                    style={tabular}
                    class={`text-[11px] font-medium ${active() ? "text-primary-foreground" : "text-muted-foreground"}`}
                  >
                    {item().label}
                  </Text>
                </Pressable>
              );
            }}
          </Each>
        </View>
      </View>

      <If when={allSearchEmpty()}>
        <View
          class="items-center gap-2 rounded-row border border-dashed border-input bg-card px-3 py-4"
          testID="library-search-empty"
        >
          <Text class="text-center text-caption text-muted-foreground">没有匹配的记忆或产物</Text>
          <Pressable
            onPress={() => searchQuery.set("")}
            testID="library-search-reset"
            class="rounded-full bg-surface-subtle px-2.5 py-1 hover:bg-chip active:bg-nav-active"
          >
            <Text class="text-[11px] font-medium text-foreground">清空搜索</Text>
          </Pressable>
        </View>
      </If>

      <If when={showMemories()}>
        <View class="gap-2" testID="library-memories-section">
          <View class="flex-row items-center justify-between gap-2 px-0.5">
            <View class="flex-row items-center gap-1.5">
              <Text role="header" class="text-caption font-semibold text-faint-foreground">长期记忆</Text>
              <If when={filteredMemories().length > 0}>
                <Text style={tabular} class="text-[11px] font-medium text-faint-foreground">
                  {String(filteredMemories().length)}
                </Text>
              </If>
            </View>
            <View ref={(node) => { addBtnRef = node; }}>
              <Pressable
                onPress={openCreateMemory}
                testID="memory-create"
                accessibilityLabel="记一条长期记忆"
                class="flex-row items-center gap-1 rounded-control px-1.5 py-0.5 hover:bg-chip active:bg-nav-active"
              >
                <Icon name="plus" size={12} color={token("muted-foreground")} />
                <Text class="text-caption font-medium text-muted-foreground">记一条</Text>
              </Pressable>
            </View>
          </View>

          <View class="w-full min-w-0 self-stretch" testID="memories">
            <If
              when={filteredMemories().length > 0}
              else={
                <CompactEmptyCard
                  text={
                    hasSearch()
                      ? "没有匹配的长期记忆"
                      : "还没有长期记忆，点右上角「记一条」或在聊天里交代"
                  }
                />
              }
            >
              <View class="rounded-row border border-border-subtle bg-card" testID="memories-card">
                <Each of={filteredMemories()} key={(m) => m.id}>
                  {(memory, index) => <MemoryRichCard memory={memory()} separated={index() > 0} />}
                </Each>
              </View>
            </If>
          </View>
        </View>
      </If>

      <If when={showArtifacts()}>
        <View class="gap-2" testID="library-artifacts-section">
          <View class="flex-row items-center justify-between gap-2 px-0.5">
            <View class="flex-row items-center gap-1.5">
              <Text role="header" class="text-caption font-semibold text-faint-foreground">工作产物</Text>
              <If when={filteredArtifacts().length > 0}>
                <Text style={tabular} class="text-[11px] font-medium text-faint-foreground">
                  {String(filteredArtifacts().length)}
                </Text>
              </If>
            </View>
          </View>

          <View class="w-full min-w-0 self-stretch" testID="artifacts">
            <If
              when={filteredArtifacts().length > 0}
              else={
                <CompactEmptyCard
                  text={
                    hasSearch()
                      ? "没有匹配的工作产物"
                      : "还没有工作产物，事项生成的文档、代码与链接会出现在这里"
                  }
                />
              }
            >
              <View class="rounded-row border border-border-subtle bg-card" testID="artifacts-card">
                <Each of={filteredArtifacts()} key={(a) => a.id}>
                  {(artifact, index) => (
                    <ArtifactCard
                      artifact={artifact()}
                      workTitle={worksById().get(artifact().workId)?.title}
                      grouped
                      separated={index() > 0}
                    />
                  )}
                </Each>
              </View>
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}

function MemoryRichCard(props: { memory: Memory; separated: boolean }) {
  let rowRef: ViewRef | undefined;
  const view = computed(() => presentMemoryCard(props.memory));

  const openModal = (mode: "view" | "edit") => {
    void measureRect(rowRef).then((rect) =>
      openLibraryPreview({ kind: "memory", item: props.memory, mode }, rect),
    );
  };

  const remove = () => {
    command({ type: "memory.delete", memoryId: props.memory.id });
  };

  return (
    <View
      ref={(node) => { rowRef = node; }}
      class={`${props.separated ? "border-t border-divider" : ""} gap-1.5 px-3 py-2.5`}
    >
      <Pressable
        onPress={() => openModal("view")}
        accessibilityLabel={`预览记忆 ${props.memory.text}`}
        testID={`library-memory-${props.memory.id}`}
        class="rounded-control hover:bg-secondary active:bg-chip"
      >
        <Text class="line-clamp-3 text-label text-foreground">{view().previewText}</Text>
      </Pressable>
      <View class="min-w-0 flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <View class="shrink-0 rounded-md bg-surface-subtle px-1.5 py-0.5">
            <Text class="text-[11px] font-medium text-muted-foreground">{view().sourceLabel}</Text>
          </View>
          <If when={!!view().revisionLabel}>
            <Text style={tabular} class="line-clamp-1 text-[11px] text-faint-foreground">
              {view().revisionLabel}
            </Text>
          </If>
        </View>
        <View class="shrink-0 flex-row items-center gap-0.5">
          <Pressable
            onPress={() => openModal("edit")}
            accessibilityLabel={`编辑记忆 ${props.memory.text}`}
            tooltip="编辑记忆"
            testID={`library-memory-edit-${props.memory.id}`}
            class="size-6 items-center justify-center rounded-control hover:bg-chip active:bg-nav-active"
          >
            <Icon name="edit" size={13} color={token("muted-foreground")} />
          </Pressable>
          <Pressable
            onPress={remove}
            accessibilityLabel={`删除记忆 ${props.memory.text}`}
            tooltip="删除记忆"
            testID={`library-memory-delete-${props.memory.id}`}
            class="size-6 items-center justify-center rounded-control hover:bg-feedback-error-bg active:bg-feedback-error-bg"
          >
            <Icon name="trash" size={13} color={token("muted-foreground")} />
          </Pressable>
        </View>
      </View>
    </View>
  );
}

function CompactEmptyCard(props: { text: string }) {
  return (
    <View class="rounded-row border border-dashed border-input bg-card px-3 py-3.5">
      <Text class="text-center text-caption text-muted-foreground">{props.text}</Text>
    </View>
  );
}
