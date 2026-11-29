import { computed, Scroll, signal, Text, View, type JSX } from "nsh";
import { TextView, type TextViewImage, type TextViewInline, type TextViewTable } from "nsh/base";
import type { MarkdownLinks } from "./MarkdownLinks";
import { isTextViewTable, planTableColumns, type TableColumnPlan } from "./markdown-table";

export { isTextViewTable, planTableColumns, type TableColumnPlan };

type TableCellData = TextViewTable["head"][number];

const FALLBACK_CLASSES = {
  root: "text-body font-medium text-foreground",
  paragraph: "text-body font-medium text-foreground",
  strong: "font-semibold",
  code: "text-label font-medium text-foreground",
  link: "text-body font-medium text-foreground underline",
};

function cellSpan(cell: TableCellData): number {
  return typeof cell.colspan === "number" && Number.isFinite(cell.colspan) && cell.colspan >= 1 ? Math.floor(cell.colspan) : 1;
}

function hasComplexInline(inlines: TextViewInline[]): boolean {
  for (const inline of inlines) {
    if (inline.type === "image" || inline.type === "math" || inline.type === "custom") return true;
    if ("content" in inline && Array.isArray(inline.content) && hasComplexInline(inline.content)) return true;
  }
  return false;
}

function renderInlineNodes(
  inlines: TextViewInline[],
  links: MarkdownLinks,
): JSX.Element[] {
  return inlines.map((inline) => {
    switch (inline.type) {
      case "text":
        return <Text>{inline.text}</Text>;
      case "strong":
        return (
          <Text class="font-semibold">
            {renderInlineNodes(inline.content, links)}
          </Text>
        );
      case "emphasis":
        return (
          <Text class="italic">
            {renderInlineNodes(inline.content, links)}
          </Text>
        );
      case "strikethrough":
        return (
          <Text class="line-through">
            {renderInlineNodes(inline.content, links)}
          </Text>
        );
      case "underline":
        return (
          <Text class="underline">
            {renderInlineNodes(inline.content, links)}
          </Text>
        );
      case "highlight":
        return (
          <Text class="rounded-[3px] bg-feedback-warning-bg text-foreground">
            {renderInlineNodes(inline.content, links)}
          </Text>
        );
      case "superscript":
      case "subscript":
      case "small":
        return (
          <Text class="text-caption">
            {renderInlineNodes(inline.content, links)}
          </Text>
        );
      case "code":
        return (
          <Text class="rounded-[4px] bg-muted text-label font-medium text-foreground" style={{ fontFamily: "monospace" }}>
            {inline.code}
          </Text>
        );
      case "keyboard":
        return (
          <Text class="rounded-[4px] bg-muted text-label font-medium text-foreground" style={{ fontFamily: "monospace" }}>
            {inline.text}
          </Text>
        );
      case "link":
        return (
          <Text
            role="link"
            class="cursor-pointer text-foreground underline"
            {...links.span(inline.url)}
          >
            {renderInlineNodes(inline.content, links)}
          </Text>
        );
      case "footnoteReference":
        return (
          <Text
            role="link"
            class="cursor-pointer text-caption text-foreground underline"
            {...links.span(`#footnote-${inline.label}`)}
          >
            {String(inline.index)}
          </Text>
        );
      case "break":
        return <Text>{"\n"}</Text>;
      default:
        return <Text>{""}</Text>;
    }
  });
}

function placeRowCells(cells: TableCellData[], columns: number): { col: number; span: number; content: TextViewInline[] }[] {
  const placed: { col: number; span: number; content: TextViewInline[] }[] = [];
  let col = 0;
  for (const cell of cells) {
    if (col >= columns) break;
    const span = Math.min(cellSpan(cell), columns - col);
    placed.push({ col, span, content: cell.content });
    col += span;
  }
  while (col < columns) {
    placed.push({ col, span: 1, content: [] });
    col += 1;
  }
  return placed;
}

/** Responsive Markdown table rendered with proportional column sizing and an explicit horizontal scrollbar on true overflow. */
export function MarkdownTable(props: {
  table: TextViewTable;
  links: MarkdownLinks;
  renderImage?: ((value: TextViewImage) => JSX.Element) | undefined;
}) {
  const viewportWidth = signal(0);
  const contentWidth = signal(0);
  const plan = computed(() => planTableColumns(props.table));
  const overflows = computed(() => viewportWidth() > 0 && contentWidth() > viewportWidth() + 1.5);

  const renderRows = () => {
    const table = props.table;
    const currentPlan = plan();
    const bodyRows = table.rows ?? [];
    const allRows = [table.head, ...bodyRows];
    const totalRows = allRows.length;
    const aligns = table.align ?? [];
    const elements: JSX.Element[] = [
      <View
        class="bg-secondary"
        style={{ gridRowStart: 1, gridColumnStart: 1, gridColumnEnd: currentPlan.columns + 1 }}
      />,
    ];

    for (let r = 0; r < totalRows; r++) {
      const isHead = r === 0;
      const placed = placeRowCells(allRows[r]!, currentPlan.columns);
      for (const cell of placed) {
        const align = aligns[cell.col] ?? "none";
        const alignItems = align === "center" ? "items-center" : align === "right" ? "items-end" : "items-start";
        const alignText = align === "center" ? "text-center" : align === "right" ? "text-right" : "text-left";
        const rightBorder = cell.col + cell.span < currentPlan.columns ? "border-r border-border" : "";
        const bottomBorder = isHead
          ? totalRows > 1
            ? "border-b border-edge"
            : ""
          : r < totalRows - 1
            ? "border-b border-border"
            : "";
        const complex = hasComplexInline(cell.content);
        elements.push(
          <View
            class={`min-w-0 px-2.5 py-2 ${complex ? alignItems : ""} ${rightBorder} ${bottomBorder}`}
            style={{
              gridRowStart: r + 1,
              gridColumnStart: cell.col + 1,
              gridColumnEnd: cell.col + 1 + cell.span,
            }}
          >
            {complex ? (
              <View class={`w-full min-w-0 ${alignItems}`}>
                <TextView
                  document={{ blocks: [{ type: "paragraph", content: cell.content }] }}
                  {...props.links.textView}
                  {...(props.renderImage ? { renderImage: props.renderImage } : {})}
                  classes={FALLBACK_CLASSES}
                />
              </View>
            ) : (
              <Text class={`w-full min-w-0 ${alignText} ${isHead ? "text-label font-semibold text-muted-foreground" : "text-body font-medium text-foreground"}`}>
                {renderInlineNodes(cell.content, props.links)}
              </Text>
            )}
          </View>,
        );
      }
    }
    return elements;
  };

  return (
    <View
      testID="markdown-table"
      class="min-w-0 max-w-full overflow-hidden rounded-control border border-edge bg-card"
      style={{ width: plan().desiredWidth }}
    >
      <Scroll
        horizontal
        testID="markdown-table-scroll"
        class="w-full min-w-0"
        onLayout={(event) => viewportWidth.set(event.bounds.size.width)}
        scrollbar={{
          mode: "always",
          horizontal: {
            class: "absolute inset-x-0 bottom-0 h-2.5 px-1.5 py-0.5",
            thumbClass: "rounded-full bg-ring/70 hover:bg-ring",
            accessibilityLabel: "表格横向滚动条",
          },
        }}
      >
        <View
          onLayout={(event) => contentWidth.set(event.bounds.size.width)}
          class={`grid ${overflows() ? "pb-2.5" : ""}`}
          style={{
            width: "100%",
            minWidth: plan().totalMinWidth,
            gridTemplateColumns: plan().gridTemplateColumns,
          }}
        >
          {renderRows()}
        </View>
      </Scroll>
    </View>
  );
}
