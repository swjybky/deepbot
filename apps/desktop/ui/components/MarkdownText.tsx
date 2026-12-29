import { computed } from "nsh";
import { TextView, type TextViewImage } from "nsh/base";
import type { MessageLinkAction } from "../state/runtime";
import { MarkdownImage, type MarkdownImageSource } from "./MarkdownImage";
import { hasGlobalMarkdownLinkHint, MarkdownLinkHint, markdownLinks } from "./MarkdownLinks";
import { MarkdownTable } from "./MarkdownTable";
import { keepLineBreaks, prepareMarkdown, TABLE_NODE_NAME } from "./markdown-table";

export { keepLineBreaks, prepareMarkdown };

/** Markdown in a message bubble: plain text looks like plain text, with the message size, medium weight and color; bold is semibold. */
export function MarkdownText(props: {
  text: string;
  variant?: "bubble" | "document";
  onLinkPress?: (url: string, action?: MessageLinkAction) => void;
  canOpenLinkWithDefaultApp?: (url: string) => boolean;
  onImagePress?: (image: TextViewImage) => void;
  imageSource?: MarkdownImageSource | undefined;
  imageReady?: boolean | undefined;
  maxImageWidth?: number | undefined;
  testID?: string;
}) {
  const doc = () => props.variant === "document";
  const source = computed(() => props.text);
  const prepared = computed(() => prepareMarkdown(source()));
  const links = markdownLinks(
    (url, action) => props.onLinkPress?.(url, action),
    { canOpenWithDefaultApp: (url) => Boolean(props.canOpenLinkWithDefaultApp?.(url)) },
  );
  const readySrcs = new Set<string>();
  const renderImage = (image: TextViewImage) => (
    <MarkdownImage
      image={image}
      maxWidth={props.maxImageWidth ?? 560}
      maxHeight={360}
      source={props.imageSource}
      ready={props.imageReady}
      onStateChange={(src, loaded) => {
        if (loaded) readySrcs.add(src);
        else readySrcs.delete(src);
      }}
    />
  );
  return (
    <>
    <TextView
      markdown={prepared().markdown}
      document={prepared().document}
      renderCustom={(node) => {
        if (node.name === TABLE_NODE_NAME && node.data && typeof node.data === "object" && Array.isArray((node.data as { head?: unknown }).head)) {
          return <MarkdownTable table={node.data as import("nsh/base").TextViewTable} links={links} renderImage={renderImage} />;
        }
        return undefined;
      }}
      renderImage={renderImage}
      onImagePress={({ image }) => {
        if (readySrcs.has(image.src)) props.onImagePress?.(image);
      }}
      {...links.textView}
      codeBlockActions={[{ id: "copy", label: "复制代码块" }]}
      testID={props.testID}
      classes={doc() ? {
        root: "text-body leading-[1.7] text-foreground",
        paragraph: "text-body leading-[1.7] text-foreground",
        strong: "font-semibold text-foreground",
        heading: "text-body font-semibold text-foreground",
        heading1: "text-title font-semibold text-foreground",
        heading2: "text-message font-semibold text-foreground",
        listMarker: "text-body text-muted-foreground",
        code: "rounded-[5px] bg-muted px-1 py-0.5 text-label text-foreground",
        codeBlock: "min-w-0 max-w-full rounded-field border border-edge bg-card pr-9",
        codeBlockHeader: "opacity-100",
        codeBlockCode: "text-label text-foreground",
        blockquote: "text-body text-muted-foreground",
        link: "text-body text-feedback-info underline",
        tableCell: "text-label text-foreground",
        tableHeaderCell: "text-caption font-semibold text-muted-foreground",
      } : {
        root: "text-message font-medium text-foreground",
        paragraph: "text-message font-medium text-foreground",
        strong: "font-semibold",
        heading: "text-message font-semibold text-foreground",
        heading1: "text-title",
        heading2: "text-title",
        listMarker: "text-message font-medium text-muted-foreground",
        code: "text-message font-medium text-foreground",
        codeBlock: "min-w-0 max-w-full rounded-control border border-edge bg-card pr-9",
        codeBlockHeader: "opacity-100",
        codeBlockCode: "text-label text-foreground",
        blockquote: "text-message font-medium text-muted-foreground",
        link: "text-message font-medium text-foreground underline",
        tableCell: "text-body font-medium text-foreground",
        tableHeaderCell: "text-label font-semibold text-muted-foreground",
      }}
    />
    {hasGlobalMarkdownLinkHint() ? null : <MarkdownLinkHint links={links} />}
    </>
  );
}
