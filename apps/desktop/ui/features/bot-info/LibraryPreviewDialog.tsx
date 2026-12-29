import { computed, Scroll, signal, Text, View, windowSize } from "nsh";
import { Button, Modal, ModalFooter, ModalHeader } from "../../components";
import { FileViewer, type FileViewerNavigation } from "../../components/FileViewer";
import { downloadPreviewRef, fileRef, markdownImageSourceForParent, viewDirectFile } from "../../state/file-preview";
import { command, openExternal, requestId, runtime, viewFile, type Artifact, type Memory } from "../../state/runtime";
import { closeModal, libraryPreview, modal, modalSourceRect, stepLibraryPreviewGallery } from "../../state/ui";
import { formatWorkRelativeTime } from "./activity-model";
import { presentMemoryCard } from "./library-model";
import { MultilineField } from "./MultilineField";

const DEFAULT_PREVIEW_WIDTH = 760;
const DEFAULT_PREVIEW_HEIGHT = 560;
const MEMORY_PREVIEW_HEIGHT = 320;
const DEFAULT_PREVIEW_MARGIN = 32;

const CHAT_IMAGE_PREVIEW_RATIO = 0.9;
const CHAT_IMAGE_PREVIEW_SAFE_MARGIN = 16;
const CHAT_IMAGE_PREVIEW_MIN_WIDTH = 640;
const CHAT_IMAGE_PREVIEW_MIN_HEIGHT = 580;
const CHAT_IMAGE_PREVIEW_MAX_WIDTH = 2400;
const CHAT_IMAGE_PREVIEW_MAX_HEIGHT = 1600;

export type LibraryPreviewEntry = NonNullable<ReturnType<typeof libraryPreview>>;

export function isChatImagePreview(entry: LibraryPreviewEntry | null | undefined): boolean {
  if (entry?.kind !== "file") return false;
  return Boolean(entry.gallery) || entry.ref.source.kind === "chatImage" || entry.ref.source.kind === "messageImage";
}

function clampChatImageExtent(windowExtent: number, minExtent: number, maxExtent: number): number {
  const safeMax = windowExtent > CHAT_IMAGE_PREVIEW_SAFE_MARGIN * 2
    ? windowExtent - CHAT_IMAGE_PREVIEW_SAFE_MARGIN * 2
    : Math.max(0, windowExtent);
  const target = Math.round(windowExtent * CHAT_IMAGE_PREVIEW_RATIO);
  return Math.min(safeMax, maxExtent, Math.max(minExtent, target));
}

export function libraryPreviewSize(
  entry: LibraryPreviewEntry | null | undefined,
  win: { width: number; height: number },
): { width: number; height: number } {
  if (isChatImagePreview(entry)) {
    return {
      width: clampChatImageExtent(win.width, CHAT_IMAGE_PREVIEW_MIN_WIDTH, CHAT_IMAGE_PREVIEW_MAX_WIDTH),
      height: clampChatImageExtent(win.height, CHAT_IMAGE_PREVIEW_MIN_HEIGHT, CHAT_IMAGE_PREVIEW_MAX_HEIGHT),
    };
  }
  const isMemoryModal = entry?.kind === "memory" || entry?.kind === "memoryCreate";
  return {
    width: Math.min(DEFAULT_PREVIEW_WIDTH, Math.max(0, win.width - DEFAULT_PREVIEW_MARGIN)),
    height: Math.min(isMemoryModal ? MEMORY_PREVIEW_HEIGHT : DEFAULT_PREVIEW_HEIGHT, Math.max(0, win.height - DEFAULT_PREVIEW_MARGIN)),
  };
}

export function LibraryPreviewDialog() {
  const title = () => {
    const entry = libraryPreview();
    if (entry?.kind === "file") return entry.name;
    if (entry?.kind === "artifact") return entry.item.name;
    if (entry?.kind === "memoryCreate") return "记一条长期记忆";
    return entry?.kind === "memory" && entry.mode === "edit" ? "编辑长期记忆" : "长期记忆";
  };
  const artifact = () => {
    const entry = libraryPreview();
    return entry?.kind === "artifact" ? entry.item : null;
  };
  const direct = () => { const entry = libraryPreview(); return entry?.kind === "file" ? entry : null; };
  const memoryEntry = () => {
    const entry = libraryPreview();
    return entry?.kind === "memory" ? entry : null;
  };
  const memoryCreate = () => {
    const entry = libraryPreview();
    return entry?.kind === "memoryCreate" ? entry : null;
  };
  const imagePreview = () => isChatImagePreview(libraryPreview());
  const size = () => libraryPreviewSize(libraryPreview(), windowSize());
  return <Modal
    open={modal() === "libraryPreview"}
    onClose={closeModal}
    width={size().width}
    height={size().height}
    sourceRect={modalSourceRect()}
    testID="library-preview"
  >
    <ModalHeader title={title()} onClose={closeModal} />
    <If when={artifact()}>{(item) => <ArtifactPreview artifact={item()} />}</If>
    <If when={direct()}>{item => {
      const navigation = (): FileViewerNavigation | undefined => {
        const gallery = item().gallery;
        if (!gallery) return undefined;
        return {
          index: gallery.index,
          total: gallery.items.length,
          canPrev: gallery.index > 0,
          canNext: gallery.index < gallery.items.length - 1,
          onPrev: () => stepLibraryPreviewGallery(-1),
          onNext: () => stepLibraryPreviewGallery(1),
        };
      };
      const canDownload = () => {
        const kind = item().ref.source.kind;
        return kind === "messageLink" || kind === "artifact";
      };
      return <View class={`min-h-0 flex-1 ${imagePreview() ? "px-3 pb-3 pt-2.5" : "px-6 py-5"}`} testID="library-preview-content">
        <FileViewer
          fill
          frameless={imagePreview()}
          identity={JSON.stringify(item().ref)}
          start={update => viewDirectFile(item().ref, update, item().systemPath)}
          markdownImageSource={markdownImageSourceForParent(item().ref)}
          navigation={navigation()}
          onDownload={canDownload() ? () => { void downloadPreviewRef(item().ref); } : undefined}
        />
      </View>;
    }}</If>
    <If when={memoryEntry()}>{(entry) => <MemoryPreview memory={entry().item} initialEditing={entry().mode === "edit"} />}</If>
    <If when={memoryCreate()}>{(entry) => <MemoryCreateEditor botId={entry().botId} />}</If>
  </Modal>;
}

export function ArtifactPreview(props: { artifact: Artifact }) {
  const artifactRef = () => fileRef({ kind: "artifact", artifactId: props.artifact.id });
  const hasSummary = () => Boolean(props.artifact.text && (props.artifact.path || props.artifact.url));
  const hasViewer = () => Boolean(props.artifact.path || (props.artifact.text !== undefined && !props.artifact.url));
  const standaloneViewer = () => hasViewer() && !hasSummary() && !props.artifact.url;
  const sourceMeta = computed(() => {
    const work = runtime().works.find((w) => w.id === props.artifact.workId);
    const workTitle = work?.title.trim();
    const time = formatWorkRelativeTime(props.artifact.createdAt);
    const parts = [workTitle ? `来源事项：${workTitle}` : "", time].filter(Boolean);
    return parts.join(" · ");
  });
  const metaFooter = () => (sourceMeta() || props.artifact.path || props.artifact.hash ? <View class="shrink-0 gap-1">
    {sourceMeta() ? <Text class="text-caption text-muted-foreground" testID="library-preview-source">{sourceMeta()}</Text> : null}
    {props.artifact.path ? <Text class="text-caption text-muted-foreground">{props.artifact.path}</Text> : null}
    {props.artifact.hash ? <Text class="text-caption text-muted-foreground">SHA-256 {props.artifact.hash}</Text> : null}
  </View> : null);
  const onDownload = () => (props.artifact.path ? () => { void downloadPreviewRef(artifactRef()); } : undefined);
  return <>
    <If when={standaloneViewer()} else={<Scroll class="min-h-0 flex-1" contentClass="gap-4 px-6 py-5" testID="library-preview-content">
      {hasSummary() ? <PreviewText text={props.artifact.text!} testID="library-preview-summary" /> : null}
      {hasViewer() ? <FileViewer identity={props.artifact.id}
        start={update => viewFile(artifactRef(), update)} markdownImageSource={markdownImageSourceForParent(artifactRef())} onDownload={onDownload()} /> : null}
      {props.artifact.url ? <PreviewText text={props.artifact.url} testID="library-preview-url" /> : null}
      {metaFooter()}
      {!props.artifact.path && props.artifact.text === undefined && !props.artifact.url ? <Text class="text-body text-muted-foreground">暂无内容</Text> : null}
    </Scroll>}>
      <View class="min-h-0 flex-1 gap-3 px-6 py-5" testID="library-preview-content">
        <FileViewer fill identity={props.artifact.id}
          start={update => viewFile(artifactRef(), update)} markdownImageSource={markdownImageSourceForParent(artifactRef())} onDownload={onDownload()} />
        {metaFooter()}
      </View>
    </If>
    {props.artifact.url ? <ModalFooter>
      <Button label="打开链接" onPress={() => { void openExternal(props.artifact.url!); }} />
    </ModalFooter> : null}
  </>;
}

function MemoryCreateEditor(props: { botId: string }) {
  const draft = signal("");
  const save = () => {
    const text = draft().trim();
    if (!text) return;
    command({
      type: "memory.upsert",
      memory: {
        id: `memory-${requestId()}`,
        botId: props.botId,
        text,
        revision: 1,
        sourceMessageIds: [],
      },
    });
    closeModal();
  };
  return <>
    <View class="min-h-0 flex-1 px-6 py-4">
      <MultilineField
        value={draft()}
        onChange={(value) => draft.set(value)}
        onSubmit={save}
        autoFocus
        placeholder="输入希望 Bot 长期记住的项目约束、偏好或事实…"
        accessibilityLabel="新记忆"
        minHeight={132}
        maxHeight={164}
        testID="memory-input"
      />
    </View>
    <ModalFooter leading={<Text class="text-caption text-faint-foreground">支持多行录入</Text>}>
      <Button label="取消" onPress={closeModal} />
      <Button label="保存记忆" variant="primary" disabled={!draft().trim()} onPress={save} testID="memory-add" />
    </ModalFooter>
  </>;
}

function MemoryPreview(props: { memory: Memory; initialEditing?: boolean }) {
  const editing = signal(props.initialEditing === true);
  const draft = signal(props.memory.text);
  const meta = computed(() => presentMemoryCard(props.memory));
  const save = () => {
    const text = draft().trim();
    if (!text) return;
    if (text !== props.memory.text) command({
      type: "memory.upsert",
      memory: { ...props.memory, text, revision: props.memory.revision + 1 },
    });
    closeModal();
  };
  const remove = () => {
    command({ type: "memory.delete", memoryId: props.memory.id });
    closeModal();
  };
  const cancelEdit = () => {
    if (props.initialEditing) {
      closeModal();
      return;
    }
    draft.set(props.memory.text);
    editing.set(false);
  };
  return <>
    <If when={editing()} else={
      <Scroll class="min-h-0 flex-1" contentClass="gap-3 px-6 py-4">
        <View class="flex-row items-center gap-1.5">
          <View class="rounded-md bg-surface-subtle px-2 py-0.5">
            <Text class="text-caption font-medium text-muted-foreground">{meta().sourceLabel}</Text>
          </View>
          <If when={!!meta().revisionLabel}>
            <Text class="text-caption text-faint-foreground">{meta().revisionLabel}</Text>
          </If>
        </View>
        <PreviewText text={props.memory.text} testID="library-preview-memory" />
      </Scroll>
    }>
      <View class="min-h-0 flex-1 px-6 py-4">
        <MultilineField
          value={draft()}
          onChange={(value) => draft.set(value)}
          onSubmit={save}
          autoFocus
          placeholder="输入希望 Bot 长期记住的项目约束、偏好或事实…"
          accessibilityLabel="编辑记忆"
          minHeight={132}
          maxHeight={164}
          testID={`memory-${props.memory.id}`}
        />
      </View>
    </If>
    <ModalFooter
      leading={
        <Button label="删除" variant="ghost" testID={`memory-delete-${props.memory.id}`} onPress={remove} />
      }
    >
      {editing() ? <>
        <Button label="取消" onPress={cancelEdit} />
        <Button label="保存" variant="primary" disabled={!draft().trim()} onPress={save} testID="memory-save" />
      </> : <>
        <Button label="编辑" onPress={() => editing.set(true)} />
      </>}
    </ModalFooter>
  </>;
}

function PreviewText(props: { text: string; testID: string }) {
  return <View selectable><Text class="text-message text-foreground" testID={props.testID}>{props.text}</Text></View>;
}
