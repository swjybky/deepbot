import { cleanup, Clipboard, computed, effect, keymap, signal, Text, View, type InputRef, type Point } from "nsh";
import { Editor, Input, type EditorDecoration, type EditorRef, type EditorSearch, type EditorSearchResult, type EditorSelection } from "nsh/base";
import { Pressable } from "../../../components";
import { notify } from "../../../state/feedback";
import {
  herdrFileRefs, herdrReplyQuote, herdrViewMode, requestHerdrComposerFocus, selectedHerdrArchiveId,
  selectedHerdrPaneId, switchHerdrViewMode,
} from "../../../state/herdr";
import {
  herdrDockFilesState, activeHerdrDockSection, herdrDockFocused, herdrDockOpen, toggleHerdrDockFocus,
} from "../../../state/herdr-dock";
import { readLocalJson, writeLocalJson } from "../../../state/local-json";
import { appSurface } from "../../../state/ui";
import { codeQuote, codeReference, selectedLines } from "./herdr-file-ref";
import { basename } from "./herdr-files";
import { FileTool } from "./HerdrFileTree";
import { HerdrSelectionPopover, type CodeSelection } from "./HerdrSelectionPopover";

const places = new Map<string, Point>();
// NSH loads one shared syntax set asynchronously when its first non-plain
// editor mounts. Start it in the idle preview pane while the user browses.
let loadingSyntaxes = false;
export function HerdrSyntaxWarmup() {
  if (loadingSyntaxes) return null;
  loadingSyntaxes = true;
  // A blank line skips the lazy compilation of grammar patterns.
  return <Editor class="absolute size-0" language="typescript" value={'const value = "";'} readOnly highlighting />;
}

const wrapKey = "deepbot:herdr:wrap";
const wrap = signal(false);
void readLocalJson(wrapKey, (v): v is boolean => typeof v === "boolean").then(v => {
  if (v !== undefined) wrap.set(v);
});
function toggleWrap() {
  wrap.set(!wrap());
  writeLocalJson(wrapKey, wrap());
}

function ToolLabel(props: { id: string; text: string; label: string; active?: boolean; press: () => void }) {
  return (
    <Pressable onPress={props.press} accessibilityLabel={props.label} tooltip={props.label} testID={"herdr-code-" + props.id}
      selected={!!props.active} class={`h-6 justify-center rounded-control px-1.5 hover:bg-nav-active ${props.active ? "bg-nav-active" : ""}`}>
      <Text class={`text-[12px] ${props.active ? "font-semibold text-foreground" : "text-muted-foreground"}`}>{props.text}</Text>
    </Pressable>
  );
}

export function HerdrCodeViewer(props: { place: string; path: string; content: string }) {
  let editor: EditorRef;
  let input: InputRef | undefined;
  const place = props.place;
  const visible = computed(() => appSurface() === "herdr" && herdrDockOpen() && activeHerdrDockSection() === "files");
  const focused = signal(false);
  const inputFocused = signal(false);
  const mode = signal<"find" | "jump" | null>(null);
  const line = signal("");
  const numbers = signal(true);
  const search = signal<EditorSearch>({ query: "" });
  const result = signal<EditorSearchResult>({ count: 0 });
  const selection = signal<CodeSelection | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let shift = false;
  let origin: number | undefined;

  const closeSelection = () => {
    generation++;
    clearTimeout(timer);
    selection.set(null);
  };
  const remember = () => {
    void editor.scrollOffset().then(offset => {
      places.delete(place);
      places.set(place, offset);
      if (places.size > 100) places.delete(places.keys().next().value!);
    }).catch(() => {});
  };
  const target = computed(() => {
    const state = herdrDockFilesState();
    return state.selectedPath === props.path ? state.jump : undefined;
  });
  const flash = signal<EditorDecoration[]>([]);
  const mount = (ref: EditorRef) => {
    editor = ref;
    const offset = places.get(place);
    if (offset && !target()) requestAnimationFrame(() => editor.setScrollOffset(offset));
  };
  cleanup(closeSelection);
  effect(() => {
    void props.content;
    closeSelection();
    origin = undefined;
  });

  // Editor exposes offsets on demand. Only monitor movement while a floating selection is visible.
  effect(() => {
    const active = selection();
    if (!active) return;
    const initial = editor.scrollOffset();
    const watch = setInterval(async () => {
      const [start, offset] = await Promise.all([initial, editor.scrollOffset()]);
      if (selection() === active && (start.x !== offset.x || start.y !== offset.y)) closeSelection();
    }, 120);
    return () => clearInterval(watch);
  });

  const changed = (selections: EditorSelection[]) => {
    closeSelection();
    const primary = selections.at(-1);
    if (!primary || !visible() || (mode() === "find" && !focused())) return;
    const span = selectedLines(primary);
    if (!span) return;
    const version = generation;
    timer = setTimeout(async () => {
      // Asking for the entire range would allocate one rectangle per row on Select All.
      const head = primary.head;
      const boxes = await editor.rangeBounds({ start: head, end: head }).catch(() => []);
      const bounds = boxes[0]?.pageBounds;
      if (bounds && version === generation) selection.set({ bounds, span });
    }, 120);
  };
  const selectLine = (row: number) => {
    if (!shift || origin === undefined) origin = row;
    const first = Math.min(origin, row);
    const last = Math.max(origin, row);
    const start = { line: first, column: 0 };
    const end = { line: last + 1, column: 0 };
    editor.focus();
    editor.setSelections([row < origin ? { anchor: end, head: start } : { anchor: start, head: end }]);
  };
  const attach = (quote: boolean) => {
    const current = selection();
    if (!current) return;
    closeSelection();
    if (!selectedHerdrPaneId() || selectedHerdrArchiveId()) {
      notify("info", "请先选择可发送的对话");
      return;
    }
    if (quote) {
      herdrReplyQuote.set(codeQuote(props.path, props.content, current.span));
      if (herdrDockFocused()) toggleHerdrDockFocus();
      if (herdrViewMode() !== "chat") switchHerdrViewMode("chat");
      else requestHerdrComposerFocus();
    } else {
      const ref = codeReference(props.path, current.span);
      const exists = herdrFileRefs().some(item => item.id === ref.id);
      if (!exists) herdrFileRefs.update(items => [...items, ref]);
      notify("info", exists ? "已在参考中" : "已加入参考");
      editor.focus();
    }
  };
  const copy = async () => {
    closeSelection();
    try {
      await Clipboard.writeText(await editor.selectedText());
      notify("success", "已复制");
    } catch { notify("error", "复制失败"); }
  };

  const open = (next: "find" | "jump") => {
    closeSelection();
    mode.set(next);
    requestAnimationFrame(() => input?.focus());
  };
  const close = () => {
    mode.set(null);
    editor.focus();
  };
  // NSH 0.4 can reuse the old active row's label when a search moves
  // outside the viewport. Rebuild only the gutter on those jumps.
  const navigate = async (move: () => void) => {
    const before = await editor.visibleRange();
    move();
    const after = await editor.visibleRange();
    if (after.start.line > before.end.line || after.end.line < before.start.line) {
      numbers.set(false);
      // Wait for the native prop update before enabling numbers again.
      try { await editor.scrollOffset(); } finally { numbers.set(true); }
    }
  };
  // A navigation highlight must not create an editable selection or open the quote toolbar.
  effect(() => {
    const jump = target();
    if (!jump) return;
    const length = props.content.length;
    let stale = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    requestAnimationFrame(async () => {
      if (stale) return;
      const last = await editor.offsetToPosition(length);
      if (stale) return;
      if (jump.line > last.line + 1) return notify("info", "目标行超出文件范围");
      const start = { line: jump.line - 1, column: 0 };
      // NSH paints the end row inclusively, even at column zero.
      const end = { line: Math.min(last.line, jump.endLine - 1), column: 1 };
      closeSelection();
      mode.set(null);
      await navigate(() => editor.goToLine(start.line));
      if (stale) return;
      const range = { start, end };
      const bright = () => flash.set([{ range, lineClass: "bg-feedback-info-border" }]);
      bright();
      timers.push(setTimeout(() => flash.set([{ range, lineClass: "bg-feedback-info-bg" }]), 480),
        setTimeout(bright, 700), setTimeout(() => flash.set([]), 1500));
    });
    return () => {
      stale = true;
      timers.forEach(id => clearTimeout(id));
      flash.set([]);
    };
  });

  const jump = async () => {
    const n = Number(line());
    if (!/^\d+$/.test(line()) || n < 1 || n > props.content.length + 1 ||
        (await editor.offsetToPosition(props.content.length)).line + 1 < n) {
      notify("info", "请输入有效行号");
      return;
    }
    if (mode() !== "jump" || !visible()) return;
    await navigate(() => editor.goToLine(n - 1));
    close();
  };
  const count = () => {
    const { current, count, error } = result();
    if (error) return "正则无效";
    return `${(current ?? -1) + 1} / ${count}${count === 10000 ? "+" : ""}`;
  };
  const next = () => navigate(() => editor.run("findNext"));
  const prev = () => navigate(() => editor.run("findPrevious"));
  const option = (key: "caseSensitive" | "wholeWord" | "regex") =>
    search.update(s => ({ ...s, [key]: !s[key] }));

  effect(() => {
    if (!visible()) {
      closeSelection();
      return;
    }
    if (focused() || inputFocused()) {
      cleanup(keymap.bind({ "mod+f": () => open("find"), "mod+g": () => open("jump"), "alt+z": toggleWrap }));
    }
    if (mode() && (focused() || inputFocused())) cleanup(keymap.bind("escape", close, { when: "always" }));
    if (mode() === "find" && inputFocused()) cleanup(keymap.bind("shift+enter", prev, { when: "always" }));
  });

  return (
    <View class="min-h-0 flex-1">
      <View class="flex-row items-center justify-end gap-1 border-b border-edge px-1 py-1">
        <ToolLabel id="wrap" text="折行" active={wrap()} label={wrap() ? "取消折行 (Alt+Z)" : "自动折行 (Alt+Z)"} press={toggleWrap} />
        <ToolLabel id="jump" text="跳行" active={mode() === "jump"} label="跳转到行" press={() => open("jump")} />
        <FileTool icon="search" id="find" label="文件内查找" active={mode() === "find"} press={() => open("find")} />
      </View>
      <If when={!!mode()}>
        <View class="gap-1 border-b border-edge px-1.5 py-1">
          <View class="flex-row items-center gap-1">
            <Input ref={node => { input = node; }} testID="herdr-code-input"
              onFocus={() => inputFocused.set(true)} onBlur={() => inputFocused.set(false)}
              value={mode() === "find" ? search().query : line()}
              onChange={({ value }) => mode() === "find" ? search.update(s => ({ ...s, query: value })) : line.set(value)}
              onSubmit={() => mode() === "find" ? next() : jump()} placeholder={mode() === "find" ? "文件内查找" : "行号"}
              class="h-7 min-w-0 flex-1 rounded-control border border-edge px-2 text-caption text-foreground" />
            <If when={mode() === "find"} else={<ToolLabel id="go" text="前往" label="前往行号" press={jump} />}>
              <Text testID="herdr-code-count" class="text-[11px] text-muted-foreground">{count()}</Text>
            </If>
            <FileTool id="find-close" icon="close" label="关闭" press={close} />
          </View>
          <If when={mode() === "find"}>
            <View class="flex-row items-center justify-between">
              <ToolLabel id="case" text="Aa" label="区分大小写" active={!!search().caseSensitive} press={() => option("caseSensitive")} />
              <ToolLabel id="word" text="全词" label="全词匹配" active={!!search().wholeWord} press={() => option("wholeWord")} />
              <ToolLabel id="regex" text=".*" label="正则表达式" active={!!search().regex} press={() => option("regex")} />
              <FileTool id="prev" icon="chevronUp" label="上一个匹配" press={prev} />
              <FileTool id="next" icon="chevronDown" label="下一个匹配" press={next} />
            </View>
          </If>
        </View>
      </If>
      <View class="min-h-0 flex-1" onMouseMove={e => { shift = e.modifiers.shift; }}
        onPressDown={e => { shift = e.modifiers.shift; }}>
        <Editor ref={mount} testID="herdr-files-preview" class="min-h-0 flex-1 bg-card" value={props.content}
          decorations={flash()} language={basename(props.path)} readOnly lineNumbers={numbers()} highlighting softWrap={wrap()} scrollBeyondLastLine={false}
          fontSize={12} lineHeight={20} search={mode() === "find" ? search() : null}
          onSearchChange={e => result.set(e.result)} onSelectionChange={e => changed(e.selections)}
          onTextPress={() => { origin = undefined; }} onLineNumberPress={e => selectLine(e.line)}
          onFocus={() => focused.set(true)} onBlur={() => { focused.set(false); remember(); }} />
      </View>
      <If when={!!selection()}>
        {() => <HerdrSelectionPopover selection={selection()!} close={closeSelection} quote={() => attach(true)}
          reference={() => attach(false)} copy={() => void copy()} />}
      </If>
    </View>
  );
}
