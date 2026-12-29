import { computed, effect, List, signal, Text, View } from "nsh";
import { Modal, ModalHeader, Pressable, TextField } from "../../../components";
import { herdrBridgeFetchJson } from "../../../state/herdr";
import { activeHerdrDockCwd, dispatchHerdrDockIntent, patchHerdrDockFiles } from "../../../state/herdr-dock";
import { workspaceApi } from "./herdr-preview";

type Hit = { path: string; line: number; text: string };
const options = [
  ["case", "Aa", "区分大小写"], ["word", "全词", "全词匹配"], ["regex", ".*", "正则表达式"],
] as const;

export function HerdrProjectSearch() {
  const query = signal("");
  const flags = signal({ case: false, word: false, regex: false });
  const result = signal<{ hits: Hit[]; status: string }>({ hits: [], status: "" });
  const close = () => patchHerdrDockFiles({ projectSearch: false });
  const open = (hit?: Hit) => {
    if (hit) dispatchHerdrDockIntent({ kind: "openFile", path: hit.path, line: hit.line, collapseTree: true });
  };
  effect(() => {
    const q = query(), cwd = activeHerdrDockCwd(), opts = flags();
    result.set({ hits: [], status: q ? "正在搜索…" : "输入关键词搜索项目内容" });
    if (!q || !cwd) return;
    const url = workspaceApi + "search?cwd=" + encodeURIComponent(cwd) + "&q=" + encodeURIComponent(q)
      + options.map(([key]) => "&" + key + "=" + Number(opts[key])).join("");
    let stale = false;
    const timer = setTimeout(async () => {
      try {
        const res = await herdrBridgeFetchJson(url);
        if (stale) return;
        if (!Array.isArray(res.hits)) throw new Error(String(res.error || "搜索失败"));
        const hits = res.hits as Hit[];
        const count = new Set(hits.map(hit => hit.path)).size;
        result.set({ hits, status: hits.length ? count + " 个文件 · " + hits.length + " 处匹配" + (res.truncated ? " · 结果已截断" : "") : res.truncated ? "搜索已截断" : "未找到匹配内容" });
      } catch (err) {
        if (!stale) result.set({ hits: [], status: String(err) });
      }
    }, 150);
    return () => { stale = true; clearTimeout(timer); };
  });
  const rows = computed(() => {
    const groups = new Map<string, Hit[]>();
    for (const hit of result().hits) {
      if (!groups.has(hit.path)) groups.set(hit.path, []);
      groups.get(hit.path)!.push(hit);
    }
    return [...groups].flatMap(([path, hits]) => [{ path, line: 0, text: String(hits.length) }, ...hits]);
  });
  return <Modal open width={650} height={500} onClose={close} testID="herdr-project-search">
    <ModalHeader title="搜索项目内容" onClose={close} />
    <View class="flex-row items-center gap-1 px-4 pt-3">
      <View class="min-w-0 flex-1">
        <TextField autoFocus accessibilityLabel="搜索项目内容" placeholder="搜索关键词" value={query()} onChange={q => query.set(q)}
          onSubmit={() => open(result().hits[0])} testID="herdr-project-query" />
      </View>
      {options.map(([key, text, label]) => <Pressable tooltip={label} accessibilityLabel={label} testID={"herdr-project-" + key}
        class={`h-8 justify-center rounded-control px-2 hover:bg-muted ${flags()[key] ? "bg-sidebar-accent" : ""}`}
        selected={flags()[key]} onPress={() => flags.update(v => ({ ...v, [key]: !v[key] }))}>
        <Text class="text-label font-medium text-foreground">{text}</Text>
      </Pressable>)}
    </View>
    <Text class="px-5 py-2 text-caption text-muted-foreground">{result().status}</Text>
    <List each={rows()} class="min-h-0 flex-1" contentClass="px-3 pb-3">
      {row => <If when={!row().line} else={
        <Pressable class="h-8 flex-row items-center gap-3 rounded-control px-2 hover:bg-secondary"
          testID={"herdr-hit-" + row().path + "-" + row().line} onPress={() => open(row())}>
          <Text class="w-10 text-right text-caption text-muted-foreground">{row().line}</Text>
          <Text class="min-w-0 flex-1 line-clamp-1 text-label text-foreground">{row().text}</Text>
        </Pressable>}>
        <View class="h-8 flex-row items-center rounded-control bg-muted px-2">
          <Text class="min-w-0 flex-1 line-clamp-1 text-caption font-semibold text-foreground">{row().path}</Text>
          <Text class="text-caption text-muted-foreground">{row().text}</Text>
        </View>
      </If>}
    </List>
  </Modal>;
}
