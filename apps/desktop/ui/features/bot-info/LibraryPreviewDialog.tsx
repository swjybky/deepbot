import { Scroll, signal, Text, View, windowSize } from "nsh";
import { Button, Modal, ModalFooter, ModalHeader, TextField } from "../../components";
import { FileViewer, type FileViewerNavigation } from "../../components/FileViewer";
import { downloadPreviewRef, fileRef, markdownImageSourceForParent, viewDirectFile } from "../../state/file-preview";
import { command, openExternal, viewFile, type Artifact, type Memory } from "../../state/runtime";
import { closeModal, libraryPreview, modal, modalSourceRect, stepLibraryPreviewGallery } from "../../state/ui";

export function LibraryPreviewDialog() {
  const title = () => {
    const entry = libraryPreview();
    return entry?.kind === "file" ? entry.name : entry?.kind === "artifact" ? entry.item.name : "长期记忆";
  };
  const artifact = () => {
    const entry = libraryPreview();
    return entry?.kind === "artifact" ? entry.item : null;
  };
  const direct = () => { const entry = libraryPreview(); return entry?.kind === "file" ? entry : null; };
  const memory = () => {
    const entry = libraryPreview();
    return entry?.kind === "memory" ? entry.item : null;
  };
  return <Modal
    open={modal() === "libraryPreview"}
    onClose={closeModal}
    width={Math.min(760, windowSize().width - 32)}
    height={Math.min(libraryPreview()?.kind === "memory" ? 320 : 560, windowSize().height - 32)}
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
      return <View class="min-h-0 flex-1 px-6 py-5" testID="library-preview-content">
        <FileViewer
          fill
          identity={JSON.stringify(item().ref)}
          start={update => viewDirectFile(item().ref, update, item().systemPath)}
          markdownImageSource={markdownImageSourceForParent(item().ref)}
          navigation={navigation()}
          onDownload={canDownload() ? () => { void downloadPreviewRef(item().ref); } : undefined}
        />
      </View>;
    }}</If>
    <If when={memory()}>{(item) => <MemoryPreview memory={item()} />}</If>
  </Modal>;
}

export function ArtifactPreview(props: { artifact: Artifact }) {
  const artifactRef = () => fileRef({ kind: "artifact", artifactId: props.artifact.id });
  const hasSummary = () => Boolean(props.artifact.text && (props.artifact.path || props.artifact.url));
  const hasViewer = () => Boolean(props.artifact.path || (props.artifact.text !== undefined && !props.artifact.url));
  const standaloneViewer = () => hasViewer() && !hasSummary() && !props.artifact.url;
  const metaFooter = () => (props.artifact.path || props.artifact.hash ? <View class="shrink-0 gap-1">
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

function MemoryPreview(props: { memory: Memory }) {
  const editing = signal(false);
  const draft = signal(props.memory.text);
  const save = () => {
    const text = draft().trim();
    if (!text) return;
    if (text !== props.memory.text) command({
      type: "memory.upsert",
      memory: { ...props.memory, text, revision: props.memory.revision + 1 },
    });
    closeModal();
  };
  return <>
    <Scroll class="min-h-0 flex-1" contentClass="gap-4 px-6 py-5">
      {editing() ? <TextField value={draft()} onChange={(value) => draft.set(value)} onSubmit={save} autoFocus accessibilityLabel="编辑记忆" testID={`memory-${props.memory.id}`} />
        : <PreviewText text={props.memory.text} testID="library-preview-memory" />}
    </Scroll>
    <ModalFooter>
      {editing() ? <>
        <Button label="取消" onPress={() => { draft.set(props.memory.text); editing.set(false); }} />
        <Button label="保存" variant="primary" disabled={!draft().trim()} onPress={save} />
      </> : <>
        <Button label="删除" variant="ghost" testID={`memory-delete-${props.memory.id}`} onPress={() => {
          command({ type: "memory.delete", memoryId: props.memory.id });
          closeModal();
        }} />
        <Button label="编辑" onPress={() => editing.set(true)} />
      </>}
    </ModalFooter>
  </>;
}

function PreviewText(props: { text: string; testID: string }) {
  return <View selectable><Text class="text-message text-foreground" testID={props.testID}>{props.text}</Text></View>;
}
