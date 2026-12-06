// Headless fixture for mobile chat file:// file/folder links, trailing-slash names, preview vs download modal routing, and modal states.
import { host, mount, Scroll, signal, Text, View } from "nsh";
import { TextView } from "nsh/base";
import { linkPath, previewLinkKey, type FileInspectResult, type PreviewRef } from "../../packages/agent/src/preview.ts";
import { Pressable } from "../desktop/ui/components/Pressable";
import type { FileLinkDialogState } from "./ui/client.ts";
import { fileLinkDisplayName } from "./ui/markdown-preview.ts";
import { FileLinkDownloadModal } from "./ui/screens/DetailScreen";

type InspectRule = { manual?: boolean; info?: FileInspectResult; error?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const markdown = typeof host.params.markdown === "string" ? host.params.markdown : "";
const messageId = typeof host.params.messageId === "string" ? host.params.messageId : "msg-link-1";
const rawRules = isRecord(host.params.inspectRules) ? host.params.inspectRules : {};
const inspectRules: Record<string, InspectRule> = {};
for (const [k, v] of Object.entries(rawRules)) {
  if (isRecord(v)) inspectRules[k] = v as InspectRule;
}

function Fixture() {
  const openedPreview = signal<{ name: string; inspect: FileInspectResult } | null>(null);
  const dialog = signal<FileLinkDialogState | null>(null);
  const lastClickedName = signal("");
  const downloadShouldFailOnce = signal(Boolean(host.params.failFirstDownload));
  let seq = 0;
  let pendingInspectFinish: (() => void) | undefined;
  let pendingDownloadFinish: (() => void) | undefined;

  const closeDialog = () => {
    ++seq;
    pendingInspectFinish = undefined;
    pendingDownloadFinish = undefined;
    dialog.set(null);
  };

  const startDownload = () => {
    const cur = dialog();
    const info = cur && (cur.phase === "ready" || cur.phase === "error") ? cur.info : undefined;
    if (!cur || !info || !info.downloadable) return;
    const mySeq = ++seq;
    const total = info.entryType === "directory" && info.bytes === 0 ? 22 : Math.max(100, info.bytes);
    dialog.set({ phase: "downloading", name: cur.name, ref: cur.ref, info, received: Math.floor(total / 2), total });
    const complete = () => {
      if (mySeq !== seq) return;
      pendingDownloadFinish = undefined;
      if (downloadShouldFailOnce()) {
        downloadShouldFailOnce.set(false);
        dialog.set({ phase: "error", name: cur.name, ref: cur.ref, info, message: "网络连接中断，请重试" });
        return;
      }
      dialog.set({
        phase: "done",
        name: cur.name,
        ref: cur.ref,
        info,
        savedPath: `Download/DeepBot/${info.downloadName}`,
      });
    };
    if (host.params.manualDownload) {
      pendingDownloadFinish = complete;
      return;
    }
    setTimeout(complete, 20);
  };

  const triggerPreviewDownload = () => {
    const pv = openedPreview();
    if (!pv || !pv.inspect.downloadable) return;
    const ref: PreviewRef = { ownerHostId: "host-pc", botId: "xiaocai", ownerEpoch: 1, source: { kind: "messageLink", messageId, linkKey: "preview" } };
    dialog.set({ phase: "ready", name: pv.inspect.name, ref, info: pv.inspect });
    startDownload();
  };

  const handleLink = (url: string) => {
    const path = linkPath(url);
    if (!path) return;
    const name = fileLinkDisplayName(path);
    lastClickedName.set(name);
    void previewLinkKey(url).then((linkKey) => {
      const ref: PreviewRef = {
        ownerHostId: "host-pc",
        botId: "xiaocai",
        ownerEpoch: 1,
        source: { kind: "messageLink", messageId, linkKey },
      };
      const rule = inspectRules[linkKey];
      const mySeq = ++seq;
      dialog.set({ phase: "inspecting", name, ref });
      const applyInspect = () => {
        if (mySeq !== seq) return;
        pendingInspectFinish = undefined;
        if (rule?.error) {
          dialog.set({ phase: "error", name, ref, message: rule.error });
          return;
        }
        const info = rule?.info;
        if (!info) {
          dialog.set({ phase: "error", name, ref, message: "未配置文件规则" });
          return;
        }
        if (info.entryType === "file" && info.previewKind) {
          dialog.set(null);
          openedPreview.set({ name: info.name, inspect: info });
          return;
        }
        dialog.set({ phase: "ready", name: info.name, ref, info });
      };
      if (rule?.manual) {
        pendingInspectFinish = applyInspect;
        return;
      }
      setTimeout(applyInspect, 15);
    });
  };

  return (
    <View class="flex-1 bg-background p-4">
      <View class="flex-row gap-2 pb-1">
        <Pressable testID="resolve-inspect" accessibilityLabel="resolve-inspect" onPress={() => pendingInspectFinish?.()}>
          <Text class="text-caption text-foreground">resolve-inspect</Text>
        </Pressable>
        <Pressable testID="finish-download" accessibilityLabel="finish-download" onPress={() => pendingDownloadFinish?.()}>
          <Text class="text-caption text-foreground">finish-download</Text>
        </Pressable>
      </View>
      <Text testID="clicked-name" class="text-caption text-muted-foreground">{`clicked:${lastClickedName()}`}</Text>
      <Text testID="preview-state" class="text-caption text-foreground">
        {`preview:${openedPreview() ? openedPreview()!.name : "none"}`}
      </Text>
      <Scroll class="min-h-0 flex-1 pt-2">
        <View class="rounded-bubble bg-muted px-4 py-2.5" testID={`mobile-message-${messageId}`}>
          <TextView
            markdown={markdown}
            testID={`mobile-message-markdown-${messageId}`}
            links="report"
            onLinkPress={(e) => handleLink(e.url)}
            classes={{
              root: "text-message font-medium text-foreground",
              paragraph: "text-message font-medium text-foreground",
              strong: "font-semibold",
              heading: "text-nav font-semibold text-foreground",
              link: "text-message font-medium text-foreground underline",
            }}
          />
        </View>
      </Scroll>
      <If when={openedPreview()}>
        {(pv) => (
          <View testID="fixture-preview-overlay" class="mt-2 gap-2 rounded-card border border-edge bg-card p-3">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-title font-semibold text-foreground">{pv().name}</Text>
              <If when={pv().inspect.downloadable}>
                <Pressable testID="mobile-preview-download" accessibilityLabel="下载到本地" onPress={triggerPreviewDownload}>
                  <Text class="text-label font-semibold text-foreground">下载</Text>
                </Pressable>
              </If>
            </View>
            <Pressable testID="close-preview" accessibilityLabel="关闭预览" onPress={() => openedPreview.set(null)}>
              <Text class="text-label text-muted-foreground">关闭预览</Text>
            </Pressable>
          </View>
        )}
      </If>
      <If when={dialog()}>
        {(dlg) => (
          <FileLinkDownloadModal
            state={dlg()}
            onConfirm={startDownload}
            onCancel={closeDialog}
            onClose={closeDialog}
          />
        )}
      </If>
    </View>
  );
}

mount(Fixture);
