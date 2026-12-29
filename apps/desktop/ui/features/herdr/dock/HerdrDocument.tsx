import { cleanup, computed, effect, keymap, List, signal, Text, View, type ListRef } from "nsh";
import { DataTable, Editor, TextView, type EditorRef, type TextViewDocument, type TextViewInline } from "nsh/base";
import { EmptyState, Pressable } from "../../../components";
import { notify } from "../../../state/feedback";
import { activeHerdrDockSection, herdrDockOpen } from "../../../state/herdr-dock";
import { appSurface } from "../../../state/ui";
import { HerdrCodeViewer } from "./HerdrCodeViewer";
import { parseTable, replaceCell, savedDocument, type Cell, type Delimiter } from "./herdr-document";

function Action(p: { id: string; label: string; active?: boolean; disabled?: boolean; press: () => void }) {
  return <Pressable testID={"herdr-doc-" + p.id} selected={!!p.active} disabled={!!p.disabled}
    onPress={p.press} class={`h-6 justify-center rounded-control px-1.5 hover:bg-nav-active disabled:opacity-50 ${p.active ? "bg-nav-active" : ""}`}>
    <Text class={`text-caption ${p.active ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{p.label}</Text>
  </Pressable>;
}

function headingText(content: TextViewInline[]): string {
  return content.map(part => {
    if ("text" in part) return part.text;
    if ("code" in part) return part.code;
    if ("content" in part && part.content) return headingText(part.content);
    if (part.type === "image") return part.alt;
    if (part.type === "math") return part.tex;
    return " ";
  }).join("");
}

function markdownRows(content: string) {
  try {
    // Parse once for reference links and fenced blocks, but only mount the visible blocks.
    const doc = TextView.parse(content, { html: false });
    const headings: { index: number; title: string; level: number }[] = [];
    const rows: TextViewDocument[] = doc.blocks.map((block, index) => {
      if (block.type === "heading") headings.push({ index, title: headingText(block.content), level: block.level });
      return { blocks: [block] };
    });
    if (doc.footnotes?.length) rows.push({ blocks: [], footnotes: doc.footnotes });
    return { rows, headings };
  } catch {
    return null;
  }
}

function MarkdownPreview(p: { content: string; outline: boolean; close: () => void }) {
  let list: ListRef;
  const doc = computed(() => markdownRows(p.content));
  return <View class="min-h-0 flex-1">
    <If when={p.outline}>
      <List testID="herdr-doc-outline-list" class="h-36 border-b border-edge bg-background"
        each={doc()?.headings ?? []} estimatedItemSize={28} empty={<EmptyState text="没有标题" />}>
        {(heading, i) => <Pressable testID={"herdr-doc-heading-" + i()} class="h-7 justify-center pr-2 hover:bg-nav-active"
          style={{ paddingLeft: 12 * heading().level }} onPress={() => {
            const index = heading().index;
            p.close();
            requestAnimationFrame(() => list.scrollToIndex({ index, animated: false }));
          }}>
          <Text class="line-clamp-1 text-caption text-foreground">{heading().title}</Text>
        </Pressable>}
      </List>
    </If>
    <List testID="herdr-doc-markdown" ref={ref => { list = ref; }} class="min-h-0 flex-1"
      contentClass="p-4 gap-3" each={doc()?.rows ?? []} estimatedItemSize={72}
      empty={<EmptyState text={doc() ? "文件为空" : "无法排版，请切换到源码"} />}>
      {row => <TextView document={row()} links="report" selectable
        renderImage={image => <Text class="text-caption text-muted-foreground">{image.alt || "图片"}</Text>}
        classes={{ root: "text-body text-foreground", heading1: "text-heading font-semibold", heading2: "text-title font-semibold",
          codeBlock: "rounded-control border border-edge bg-secondary p-2", tableHeaderCell: "font-semibold" }} />}
    </List>
  </View>;
}

function TablePreview(p: { content: string; separator: Delimiter; edit: (cell: Cell) => void }) {
  const table = computed(() => parseTable(p.content, p.separator));
  return <View class="min-h-0 flex-1">
    <If when={table().limited}><Text class="p-2 text-caption text-muted-foreground">表格过大，请切换到源码查看全文</Text></If>
    <DataTable testID="herdr-doc-table" class="min-h-0 flex-1" data={table().data} columns={table().columns}
      fontSize={12} cellSelectable stripe movableColumns={false} classes={{ header: "bg-secondary", rowOdd: "bg-background",
        cell: "text-foreground", cellSelected: "bg-nav-active", headerCell: "font-semibold text-foreground" }}
      onDoublePress={({ target }) => {
        if (target.row == null || target.column == null) return;
        const cell = table().rows[target.row + 1]?.[target.column];
        if (cell) p.edit(cell);
      }} />
  </View>;
}

type Draft = { original: string; value: string; cell?: Cell };
// Tabs and tree selection unmount the viewer. Keep changed drafts only, scoped to the workspace and file.
const drafts = new Map<string, Draft>();

export function HerdrDocument(p: {
  place: string; path: string; content: string; readOnly: boolean;
  save: (content: string, original: string) => Promise<void>; jump: number;
}) {
  const key = p.place;
  const separator = /\.csv$/i.test(p.path) ? "," : /\.tsv$/i.test(p.path) ? "\t" : null;
  const draft = signal<Draft | undefined>(p.readOnly ? undefined : drafts.get(key));
  const mode = signal<"source" | "preview" | "edit">(draft() ? "edit" : "preview");
  const outline = signal(false);
  const saving = signal(false);
  let editor: EditorRef;
  const jump = computed(() => p.jump);
  effect(() => {
    if (jump()) mode.set("source");
    outline.set(false);
  });
  const edit = (cell?: Cell) => {
    if (p.readOnly) return;
    if (!draft()) draft.set({ original: p.content, value: cell?.value ?? p.content, ...(cell ? { cell } : {}) });
    outline.set(false);
    mode.set("edit");
  };
  const change = (value: string) => {
    const current = draft();
    if (!current || current.value === value) return;
    const next = { ...current, value };
    if (value === (current.cell?.value ?? current.original)) drafts.delete(key);
    else drafts.set(key, next);
    draft.set(next);
  };
  const finish = () => {
    drafts.delete(key);
    draft.set(undefined);
    mode.set("preview");
  };
  const save = async () => {
    if (!draft() || saving() || p.readOnly || mode() !== "edit") return;
    saving.set(true);
    try {
      // A paste followed immediately by Mod+S can precede the native change event.
      const text = await editor.value();
      if (draft()?.value.replace(/\r\n/g, "\n") !== text) change(text);
      const current = draft();
      if (!current) return;
      const { cell, original, value } = current;
      const content = cell && separator ? replaceCell(original, cell, value, separator) : savedDocument(original, value);
      if (content === original) return finish();
      await p.save(content, original);
      if (drafts.get(key) === current) finish();
      notify("success", "已保存");
    } catch (err) {
      notify("error", err instanceof Error ? err.message : String(err));
    } finally {
      saving.set(false);
    }
  };
  effect(() => {
    if (mode() === "edit" && appSurface() === "herdr" && herdrDockOpen() && activeHerdrDockSection() === "files") {
      cleanup(keymap.bind("mod+s", () => void save(), { when: "always" }));
    }
  });
  return <View class="min-h-0 flex-1">
    <View class="flex-row flex-wrap items-center gap-1 border-b border-edge px-1.5 py-1">
      <If when={mode() === "edit"} else={<>
        <Action id="preview" label={separator ? "表格" : "排版"} active={mode() === "preview"}
          press={() => mode.set("preview")} />
        <Action id="source" label="源码" active={mode() === "source"}
          press={() => { outline.set(false); mode.set("source"); }} />
        <If when={!separator && mode() === "preview"}>
          <Action id="outline" label="大纲" active={outline()} press={() => outline.set(!outline())} />
        </If>
        <View class="flex-1" />
        <If when={!p.readOnly}><Action id="edit" label={draft() ? "继续编辑" : "编辑"} press={() => edit()} /></If>
      </>}>
        <Text class="flex-1 text-caption text-muted-foreground">{draft()?.cell ? "编辑单元格" : "编辑源码"}</Text>
        <Action id="cancel" label="取消" disabled={saving()} press={finish} />
        <Action id="save" label={saving() ? "保存中" : "保存"} active disabled={saving()} press={() => void save()} />
      </If>
    </View>
    <If when={mode() === "source"}>
      {() => <HerdrCodeViewer place={p.place} path={p.path} content={p.content} />}
    </If>
    <If when={mode() === "edit"}>
      {() => <Editor ref={node => { editor = node; }} testID="herdr-doc-editor" class={draft()?.cell ? "h-20 bg-card" : "min-h-0 flex-1 bg-card"} autoFocus
        readOnly={saving() || p.readOnly} language={separator ? "text" : "markdown"} lineNumbers={!draft()?.cell}
        softWrap autoClose={false} autoIndent={false} scrollBeyondLastLine={false} fontSize={13} lineHeight={21}
        value={draft()?.value ?? ""} onChange={e => change(e.value)} />}
    </If>
    <If when={mode() === "preview" || (mode() === "edit" && !!draft()?.cell)}>
      {() => separator
        ? <TablePreview content={mode() === "edit" ? draft()?.original ?? p.content : p.content} separator={separator} edit={edit} />
        : <MarkdownPreview content={p.content} outline={outline()} close={() => outline.set(false)} />}
    </If>
  </View>;
}
