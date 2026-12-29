import { Clipboard, Overlay, platform, signal, Text, windowSize, type ContextMenuEvent, type MouseEvent, type Point } from "nsh";
import { Menu } from "nsh/desktop";
import { notify } from "../state/feedback";
import { isMessageFileLink, type MessageLinkAction } from "../state/runtime";

type PointerAction = "enter" | "leave" | "contextMenu";
interface LinkPointer { action: PointerAction; url: string; pagePosition: Point }

async function copyAddress(url: string) {
  try {
    await Clipboard.writeText(url);
    notify("success", "已复制链接地址");
  } catch (error) {
    notify("error", `复制失败：${String(error)}`);
  }
}

const sharedLinkHint = signal<{ url: string; at: Point } | null>(null);
let globalHintHostMounted = false;

export interface MarkdownLinkOptions {
  canOpenWithDefaultApp?: (url: string) => boolean;
}

/** Both TextView and the table's inline Text spans report the destination they hit. */
export function markdownLinks(
  open: (url: string, action?: MessageLinkAction) => void,
  options?: MarkdownLinkOptions,
) {
  const hint = sharedLinkHint;
  function follow(url: string) {
    // A link can move its own bubble when it opens the workspace.
    hint.set(null);
    open(url);
  }
  function pointer({ action, url, pagePosition }: LinkPointer) {
    if (action === "enter") {
      hint.set({ url, at: pagePosition });
    } else if (action === "leave") {
      if (hint()?.url === url) hint.set(null);
    } else {
      hint.set(null);
      const items = [
        { label: "打开链接", onSelect: () => open(url) },
        { label: "复制链接地址", onSelect: () => void copyAddress(url) },
      ];
      if (isMessageFileLink(url)) {
        if (options?.canOpenWithDefaultApp?.(url)) {
          items.push({ label: "使用默认应用打开", onSelect: () => open(url, "open-default") });
        }
        const revealLabel = platform.select({ linux: "在文件管理器中显示", macos: "在访达中显示" });
        if (revealLabel) items.push({ label: revealLabel, onSelect: () => open(url, "reveal") });
        items.push({ label: "下载到本地", onSelect: () => open(url, "download") });
      }
      void Menu.popup(items, pagePosition);
    }
  }
  return {
    hint,
    textView: {
      linkPointerEvents: true,
      onLinkPointer: pointer,
      onLinkPress: ({ url }: { url: string }) => follow(url),
    },
    span: (url: string) => ({
      onPress: () => follow(url),
      onMouseEnter: (e: MouseEvent) => pointer({ action: "enter", url, pagePosition: e.pagePosition }),
      onMouseLeave: (e: MouseEvent) => pointer({ action: "leave", url, pagePosition: e.pagePosition }),
      onContextMenu: (e: ContextMenuEvent) => pointer({ action: "contextMenu", url, pagePosition: e.pagePosition }),
    }),
  };
}

export type MarkdownLinks = ReturnType<typeof markdownLinks>;

export function hasGlobalMarkdownLinkHint() {
  return globalHintHostMounted;
}

export function GlobalMarkdownLinkHint() {
  globalHintHostMounted = true;
  return <If when={!!sharedLinkHint()}><Overlay anchor={sharedLinkHint()?.at ?? null} placement="bottom" align="start" offset={12} margin={8}
    class="rounded-control border border-edge bg-popover px-2 py-1 shadow-popover"
    style={{ pointerEvents: "none", maxWidth: Math.min(480, Math.max(1, windowSize().width - 16)) }}>
    <Text class="min-w-0 line-clamp-1 text-caption text-muted-foreground" testID="markdown-link-address">{sharedLinkHint()?.url}</Text>
  </Overlay></If>;
}

export function MarkdownLinkHint(props: { links: MarkdownLinks }) {
  return <If when={!!props.links.hint()}><Overlay anchor={props.links.hint()?.at ?? null} placement="bottom" align="start" offset={12} margin={8}
    class="rounded-control border border-edge bg-popover px-2 py-1 shadow-popover"
    style={{ pointerEvents: "none", maxWidth: Math.min(480, Math.max(1, windowSize().width - 16)) }}>
    <Text class="min-w-0 line-clamp-1 text-caption text-muted-foreground" testID="markdown-link-address">{props.links.hint()?.url}</Text>
  </Overlay></If>;
}
