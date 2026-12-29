import { cleanup, computed, effect, keymap, signal, Text, untracked, View, WebView,
  type InputRef, type WebViewRef, type WebViewNavigation } from "nsh";
import { Input } from "nsh/base";
import { Button, IconButton, Pressable } from "../../../components";
import { notify } from "../../../state/feedback";
import {
  herdrFileRefs, herdrReplyQuote, herdrViewMode, requestHerdrComposerFocus, selectedHerdrArchiveId,
  selectedHerdrPaneId, switchHerdrViewMode,
} from "../../../state/herdr";
import {
  activeHerdrDockCwd, activeHerdrDockTabId, herdrDockFocused, herdrDockOpen, toggleHerdrDockFocus,
  updateHerdrDockTab, type HerdrDockTab,
} from "../../../state/herdr-dock";
import { readLocalJson, writeLocalJson } from "../../../state/local-json";
import { openExternal } from "../../../state/runtime";
import { BrowserStart } from "./BrowserStart";
import { isPreviewUrl, normalizeUrl, recentUrls, recordVisit } from "./browser-address";
import { browserCommand, browserScript, parseBrowserMessage } from "./browser-inspect-script";
import { basename } from "./herdr-files";
import { previewUrl } from "./herdr-preview";

const historyKey = "deepbot:herdr:browserHistory";
const history = signal<string[]>([]);
void readLocalJson(historyKey, (v): v is string[] => Array.isArray(v) && v.every(s => typeof s === "string"))
  .then(saved => { if (saved) history.set(recentUrls([...history(), ...saved])); });

function visit(url: string) {
  const next = recordVisit(history(), url);
  if (next === history()) return;
  history.set(next);
  writeLocalJson(historyKey, history());
}

type Action = "page" | "selection" | "inspect";

export function HerdrDockBrowser(props: { tab: HerdrDockTab }) {
  const id = props.tab.id;
  const active = computed(() => herdrDockOpen() && activeHerdrDockTabId() === id);
  const address = signal(props.tab.url ?? "");
  const src = signal("");
  const editing = signal(false);
  const suggestions = computed(() => {
    if (!editing() || !active()) return [];
    const search = address().trim().toLowerCase();
    return history().filter(url => url.toLowerCase().includes(search)).slice(0, 6);
  });
  const canBack = signal(false);
  const canForward = signal(false);
  const loading = signal(false);
  const error = signal("");
  const pending = signal<{ request: string; action: Action; pane: string } | null>(null);
  const inspecting = () => pending()?.action === "inspect";
  let input: InputRef | undefined;
  let web: WebViewRef | undefined;
  let blur: ReturnType<typeof setTimeout> | undefined;
  let current = "";
  let location = "";
  let revision = 0;

  const cancel = () => {
    const job = untracked(pending);
    if (job?.action === "inspect") web?.injectJavaScript(browserCommand("cancel", job.request));
    pending.set(null);
  };

  // A navigation reported by WebKit updates the resume address, never its src.
  // Reassigning src on redirects would reload the document and lose back history.
  const load = async (url: string, preview: boolean) => {
    const attempt = ++revision;
    cancel();
    current = url;
    address.set(url);
    error.set("");
    loading.set(true);
    try {
      const target = preview ? await previewUrl(activeHerdrDockCwd(), url) : normalizeUrl(url);
      if (attempt !== revision) return;
      if (!target) throw new Error("请输入有效的 HTTP 或 HTTPS 地址");
      if (web && target === location) web.reload();
      else if (web && target === src()) {
        // Following an in-page link can leave the original src unchanged.
        web.injectJavaScript("window.location.assign(" + JSON.stringify(target) + ")");
      } else src.set(target);
      location = target;
    } catch (err) {
      if (attempt !== revision) return;
      fail(String(err));
    }
  };

  effect(() => {
    const { url, preview } = props.tab;
    if (url && url !== current) untracked(() => void load(url, !!preview));
  });
  const fail = (message: string) => {
    // A failed initial navigation has no committed document for WebKit to reload.
    cancel();
    web = undefined;
    src.set("");
    canBack.set(false);
    canForward.set(false);
    loading.set(false);
    error.set(message);
  };
  const reload = () => {
    editing.set(false);
    if (props.tab.preview || !web) {
      if (current) void load(current, !!props.tab.preview);
    } else {
      error.set("");
      web.reload();
    }
  };
  const navigate = (raw: string, preview = false) => {
    editing.set(false);
    if (raw === current && current) { address.set(current); return reload(); }
    const url = preview ? raw : normalizeUrl(raw);
    if (!url || isPreviewUrl(url)) return notify("info", "请输入有效的 HTTP 或 HTTPS 地址");
    if (url === current) { address.set(current); return reload(); }
    updateHerdrDockTab(id, { url, preview, title: preview ? basename(url) : new URL(url).host });
  };
  const navigation = (e: WebViewNavigation, done = false) => {
    loading.set(!done && e.loading);
    canBack.set(e.canGoBack);
    canForward.set(e.canGoForward);
    const url = normalizeUrl(e.url);
    if (!url || error()) return;
    location = url;
    const preview = isPreviewUrl(url);
    let label = url;
    if (preview) {
      try { label = decodeURIComponent(new URL(url).pathname.split("/").slice(3).join("/")); }
      catch { return; }
    }
    if (current !== label) {
      current = label;
      if (!editing()) address.set(label);
    }
    const title = e.title && !isPreviewUrl(e.title) ? e.title.trim().slice(0, 64) || props.tab.title : props.tab.title;
    if (props.tab.url !== label || props.tab.title !== title) updateHerdrDockTab(id, { url: label, preview, title });
    if (done && !preview) visit(url);
  };
  const capture = (action: Action) => {
    const pane = selectedHerdrPaneId();
    if (!pane || selectedHerdrArchiveId()) return notify("info", "请先选择可发送的对话");
    cancel();
    const request = id + "-" + Date.now();
    pending.set({ action, pane, request });
    web?.injectJavaScript(browserCommand(action, request));
  };
  effect(() => {
    const job = pending();
    if (!job) return;
    if (!active() || selectedHerdrPaneId() !== job.pane || selectedHerdrArchiveId()) return cancel();
    if (job.action === "inspect") return;
    const timer = setTimeout(() => {
      cancel();
      notify("info", "无法读取此页面，请刷新后重试");
    }, 3000);
    return () => clearTimeout(timer);
  });
  const receive = (data: string) => {
    const message = parseBrowserMessage(data);
    if (!message) return;
    if (message.kind === "title") {
      if (message.title !== props.tab.title && !isPreviewUrl(message.title)) updateHerdrDockTab(id, { title: message.title });
      return;
    }
    if (message.kind === "audio") {
      if (!!props.tab.audio !== message.playing) updateHerdrDockTab(id, { audio: message.playing });
      return;
    }
    const job = pending();
    if (!job || job.request !== message.request || !active() || job.pane !== selectedHerdrPaneId() || selectedHerdrArchiveId()) return;
    if (message.kind === "cancel") return pending.set(null);
    if (job.action !== (message.kind === "element" ? "inspect" : message.kind)) return;
    pending.set(null);
    if (message.kind !== "element" && !message.text) {
      return notify("info", message.kind === "selection" ? "请先在网页中选择文字" : "页面暂无可引用的正文");
    }
    if (message.kind === "selection") {
      herdrReplyQuote.set({ source: "browser", filePath: current, text: message.text });
    } else {
      const element = message.kind === "element";
      const label = element ? message.selector : props.tab.title;
      const refId = JSON.stringify([message.kind, current, label]);
      herdrFileRefs.update(refs => [...refs.filter(ref => ref.id !== refId), {
        id: refId, kind: element ? "webElement" : "webPage", path: current,
        label: label.slice(0, 64), snippet: element ? message.snippet : message.text,
      }]);
    }
    if (herdrDockFocused()) toggleHerdrDockFocus();
    if (herdrViewMode() !== "chat") switchHerdrViewMode("chat");
    else requestHerdrComposerFocus();
  };
  effect(() => {
    if (!active()) return;
    cleanup(keymap.bind({
      "mod+l": () => { input?.focus(); input?.setSelection(0, address().length); editing.set(true); },
      "mod+r": reload,
    }, { when: "always" }));
  });
  cleanup(() => {
    revision++;
    clearTimeout(blur);
    if (props.tab.audio) updateHerdrDockTab(id, { audio: false });
  });

  return (
    <View testID="herdr-dock-browser" class="min-h-0 flex-1 bg-background">
      <View class="flex-row items-center gap-1 border-b border-edge px-2 py-2">
        <IconButton icon="arrowLeft" variant="ghost" label="后退" disabled={!canBack()} onPress={() => web?.goBack()} testID="herdr-browser-back" />
        <IconButton icon="arrowRight" variant="ghost" label="前进" disabled={!canForward()} onPress={() => web?.goForward()} testID="herdr-browser-forward" />
        <IconButton icon="rotateCcw" variant="ghost" label="刷新页面" disabled={!props.tab.url} onPress={reload} testID="herdr-browser-reload" />
        <View class="h-8 min-w-0 flex-1 flex-row items-center rounded-full border border-edge bg-card px-3">
          <Input ref={node => { input = node; }} value={address()}
            onFocus={() => { clearTimeout(blur); editing.set(true); }}
            onBlur={() => { blur = setTimeout(() => editing.set(false), 180); }}
            onChange={({ value }) => { address.set(value); editing.set(true); }}
            onSubmit={() => navigate(address())}
            placeholder="输入网址或本地端口" accessibilityLabel="内嵌浏览器地址栏" testID="herdr-browser-url"
            class="h-7 min-w-0 flex-1 text-caption text-foreground" />
        </View>
        <IconButton icon="external" variant="ghost" label="在系统浏览器打开" disabled={!src() && (!error() || !location)}
          onPress={() => { if (location) void openExternal(location); }} testID="herdr-browser-external" />
      </View>
      <If when={suggestions().length > 0}>
        <View class="gap-1 border-b border-edge p-2 bg-card">
          <Each of={suggestions()} key={url => url}>
            {(url, index) => <Pressable class="rounded-control px-2 py-1 hover:bg-chip" onPress={() => navigate(url())}
              testID={"herdr-browser-history-" + index()}>
              <Text class="text-caption line-clamp-1 text-foreground">{url()}</Text>
            </Pressable>}
          </Each>
        </View>
      </If>
      <If when={!props.tab.url}>
        <BrowserStart active={active()} navigate={navigate} preview={path => navigate(path, true)} />
      </If>
      <If when={!!src()}>
        <View class="flex-row flex-wrap items-center border-b border-edge px-1 py-1">
          <Button size="sm" variant="ghost" label="加入参考" onPress={() => capture("page")} disabled={!!error() || loading()} testID="herdr-browser-page" />
          <Button size="sm" variant="ghost" label="引用选中内容" onPress={() => capture("selection")} disabled={!!error() || loading()} testID="herdr-browser-quote" />
          <Button size="sm" variant={inspecting() ? "secondary" : "ghost"} label={inspecting() ? "取消拾取" : "拾取元素"}
            onPress={() => inspecting() ? cancel() : capture("inspect")} disabled={!!error() || loading()} testID="herdr-browser-inspect" />
        </View>
        <WebView ref={node => { web = node; }} src={src()} javaScriptEnabled scrollable
          desktop={{ allowsBackForwardNavigationGestures: true }}
          injectedJavaScript={browserScript} onMessage={e => receive(e.data)}
          onLoadStart={() => {
            cancel();
            if (props.tab.audio) updateHerdrDockTab(id, { audio: false });
            loading.set(true);
            error.set("");
          }}
          onLoad={e => navigation(e, true)} onNavigationStateChange={e => navigation(e)}
          onError={() => fail("请检查地址或确认本地服务已启动，然后重试。")}
          class="flex-1" testID="herdr-browser-webview" />
      </If>
      <If when={!!error()}>
        <View class="min-h-0 flex-1 items-center justify-center gap-3 px-5">
          <Text class="text-label font-semibold text-foreground">无法加载页面</Text>
          <Text class="text-caption text-muted-foreground">{error()}</Text>
          <Button label="重试" size="sm" variant="secondary" onPress={reload} testID="herdr-browser-retry" />
        </View>
      </If>
      <If when={loading() && !error()}>
        <Text class="px-3 py-1 text-caption text-muted-foreground">正在加载页面…</Text>
      </If>
    </View>
  );
}
