import { computed, effect, List, signal, Text, View } from "nsh";
import { Button, EmptyState, Pressable } from "../../../components";
import { FileViewer } from "../../../components/FileViewer";
import { herdrBridgeFetchJson, herdrImageUrl } from "../../../state/herdr";
import { activeHerdrFilesCwd, herdrDockFilesState, type WorkspaceFileContent } from "../../../state/herdr-dock";
import { readLocalJson, writeLocalJson } from "../../../state/local-json";
import { HerdrCodeViewer } from "./HerdrCodeViewer";
import { HerdrDocument } from "./HerdrDocument";
import { basename, parentDir } from "./herdr-files";
import { absoluteFile } from "./herdr-links";
import { fileQuery, workspaceApi } from "./herdr-preview";

function Media(p: { id: string; path: string; size: number; data?: string; stream?: boolean; url?: string }) {
  const streamType = /\.(?:mp3|m4a|wav|ogg|flac|aac)$/i.test(p.path) ? "audio/*" : "video/*";
  return <FileViewer identity={p.id} fill frameless markdownImageSource={undefined} start={update => {
    const ready = (content: string) => update({ status: "ready", file: {
      content, meta: { name: basename(p.path), kind: p.stream ? "video" : "image", bytes: p.size,
        originalBytes: p.size, truncated: false, version: p.id, mime: p.stream ? streamType : content.slice(5, content.indexOf(";")) },
    } });
    if (p.data) ready(p.data);
    else if (p.stream) ready(herdrImageUrl(p.url!));
    else void herdrBridgeFetchJson(p.url + "&format=data").then(res => {
      if (typeof res.dataUrl !== "string") throw new Error(String(res.error || "无法读取图片"));
      ready(res.dataUrl);
    }).catch(error => update({ status: "error", message: String(error) }));
    return () => {};
  }} />;
}

function PdfPreview(p: { id: string; url: string }) {
  const key = "deepbot:herdr:pdf:" + p.id;
  const page = signal(0), pages = signal(0), image = signal(""), error = signal("");
  void readLocalJson(key, (v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0)
    .then(value => page.set(value ?? 1));
  effect(() => {
    const n = page();
    if (!n) return;
    let stale = false;
    image.set("");
    error.set("");
    void herdrBridgeFetchJson(p.url + "&page=" + n).then(res => {
      if (stale) return;
      if (typeof res.dataUrl !== "string") throw new Error(String(res.error || "无法预览 PDF"));
      pages.set(Number(res.pages));
      page.set(Number(res.page));
      image.set(res.dataUrl);
      writeLocalJson(key, res.page);
    }).catch(err => { if (!stale) error.set(String(err)); });
    return () => { stale = true; };
  });
  return <View class="min-h-0 flex-1">
    <View class="flex-row items-center justify-center gap-2 border-b border-edge py-1">
      <Button size="sm" label="上一页" disabled={page() <= 1} onPress={() => page.update(n => n - 1)} />
      <Text class="text-caption text-muted-foreground">{page()} / {pages()}</Text>
      <Button size="sm" label="下一页" testID="herdr-pdf-next" disabled={page() >= pages()} onPress={() => page.update(n => n + 1)} />
    </View>
    <If when={image()} else={<EmptyState text={error() || "正在渲染…"} />}>
      {() => <Media id={p.id + ":" + page()} path="page.png" size={image().length} data={image()} />}
    </If>
  </View>;
}

function Archive(p: { id: string; query: string }) {
  const entries = signal<string[]>([]);
  const dir = signal("");
  const entry = signal("");
  const error = signal("");
  const preview = signal<{ content: string; image: string } | null>(null);
  const children = computed(() => {
    const prefix = dir();
    return [...new Set(entries().filter(name => name.startsWith(prefix)).map(name => {
      const slash = name.indexOf("/", prefix.length);
      return slash < 0 ? name : name.slice(0, slash + 1);
    }))].sort();
  });
  effect(() => {
    const name = entry();
    const route = name ? "zip-entry" + p.query + "&entry=" + encodeURIComponent(name) : "zip-list" + p.query;
    let stale = false;
    preview.set(null);
    error.set("");
    if (!name && entries().length) return;
    void herdrBridgeFetchJson(workspaceApi + route).then(res => {
      if (stale) return;
      if (res.error) throw new Error(String(res.error));
      if (!name) {
        const files = (res.entries as { path: string }[]).map(item => item.path);
        if (!files.length) throw new Error("压缩包为空");
        entries.set(files);
      } else {
        if (res.binary && !res.dataUrl) throw new Error("暂不支持此格式");
        preview.set({ content: String(res.content ?? ""), image: String(res.dataUrl ?? "") });
      }
    }).catch(err => { if (!stale) error.set(String(err)); });
    return () => { stale = true; };
  });
  const back = () => {
    if (entry()) entry.set("");
    else {
      const parent = parentDir(dir().slice(0, -1));
      dir.set(parent ? parent + "/" : "");
    }
  };
  return <View class="min-h-0 flex-1">
    <View class="flex-row items-center gap-2 border-b border-edge p-1">
      <Button size="sm" label="返回" onPress={back} disabled={!entry() && !dir()} />
      <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-muted-foreground">{entry() || dir() || "压缩包目录"}</Text>
    </View>
    <If when={!!error()}><EmptyState text={error()} /></If>
    <If when={!entry()}>
      <List class="min-h-0 flex-1" each={children()}>
        {name => <Pressable class="h-8 justify-center px-3 hover:bg-muted" onPress={() => name().endsWith("/") ? dir.set(name()) : entry.set(name())}>
          <Text class="line-clamp-1 text-label text-foreground">{name().slice(dir().length)}</Text>
        </Pressable>}
      </List>
    </If>
    <If when={preview()}>
      {file => file().image
        ? <Media id={p.id + entry()} data={file().image} path={entry()} size={file().image.length} />
        : <HerdrCodeViewer place={p.id + entry()} path={entry()} content={file().content} />}
    </If>
  </View>;
}

export function HerdrRichPreview(p: {
  place: string; file: WorkspaceFileContent; remote: boolean; force: () => void; saved: (content: string) => void;
}) {
  const { path, size, dataUrl } = p.file;
  const local = !p.remote && !absoluteFile(path);
  const cwd = activeHerdrFilesCwd();
  const query = fileQuery(cwd, path);
  if (dataUrl) return <Media id={p.place} data={dataUrl} path={path} size={size} />;
  if (local) {
    if (/\.zip$/i.test(path)) return <Archive id={p.place} query={query} />;
    if (/\.pdf$/i.test(path)) return <PdfPreview id={p.place} url={workspaceApi + "pdf-page" + query} />;
    const stream = /\.(mp3|m4a|wav|ogg|flac|aac|mp4|webm|mov)$/i.test(path);
    if (stream || /\.(png|jpe?g|gif|webp|bmp|avif|ico)$/i.test(path)) {
      return <Media id={p.place} path={path} size={size} stream={stream} url={workspaceApi + "file-raw" + query} />;
    }
  }
  const save = async (content: string, original: string) => {
    if (!local || p.file.truncated) throw new Error("此文件只读");
    const res = await herdrBridgeFetchJson(workspaceApi + "file/save", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd, path, content, original }),
    });
    if (!res.ok) throw new Error(String(res.error || "保存失败"));
    p.saved(content);
  };
  return <View class="min-h-0 flex-1">
    <If when={p.file.binary}><EmptyState text="此二进制格式暂不支持预览" /></If>
    <If when={p.file.tooLarge && !p.file.binary}>
      <View class="items-center gap-2 px-2 py-5">
        <Text class="text-caption text-muted-foreground">文件超过 2 MB</Text>
        <If when={local}><Button size="sm" label="预览前 5 MB" onPress={p.force} testID="herdr-files-force" /></If>
      </View>
    </If>
    <If when={!p.file.binary && !p.file.tooLarge}>
      <If when={p.file.truncated}><Text class="px-2 py-1 text-caption text-feedback-warning">仅预览前 5 MB</Text></If>
      {() => /\.(md|markdown|csv|tsv)$/i.test(path)
        ? <HerdrDocument place={p.place} path={path} content={p.file.content} jump={herdrDockFilesState().jump?.id ?? 0}
            readOnly={!local || p.file.truncated || p.file.size > 2097152} save={save} />
        : <HerdrCodeViewer place={p.place} path={path} content={p.file.content} />}
    </If>
  </View>;
}
