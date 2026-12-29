import { effect, signal, Text, untracked, View, WebView, type WebViewRef } from "nsh";
import { Input } from "nsh/base";
import { Button, IconButton } from "../../../components";
import { openExternal } from "../../../state/runtime";
import { updateHerdrDockTab, type HerdrDockTab } from "../../../state/herdr-dock";

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(\/|$)/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

const QUICK_URLS = [
  { label: "localhost:3000", url: "http://localhost:3000" },
  { label: "localhost:5173", url: "http://localhost:5173" },
  { label: "localhost:8080", url: "http://localhost:8080" },
];

export function HerdrDockBrowser(props: { tab: HerdrDockTab }) {
  const address = signal(props.tab.url ?? "");
  const currentUrl = signal(props.tab.url ?? "");
  const canBack = signal(false);
  const canForward = signal(false);
  const loading = signal(false);
  const loadError = signal("");
  let web: WebViewRef | undefined;

  const navigate = (raw: string) => {
    if (props.tab.html !== undefined && raw === props.tab.url) return web?.reload();
    const target = normalizeUrl(raw);
    if (!target) return;
    loadError.set("");
    address.set(target);
    currentUrl.set(target);
    try {
      const host = new URL(target).host;
      updateHerdrDockTab(props.tab.id, { html: undefined, url: target, title: host || "Browser" });
    } catch {
      updateHerdrDockTab(props.tab.id, { html: undefined, url: target });
    }
  };

  effect(() => {
    const target = props.tab.url;
    if (target && target !== untracked(currentUrl)) navigate(target);
  });

  return (
    <View testID="herdr-dock-browser" class="min-h-0 flex-1 bg-background">
      <View class="flex-row items-center gap-1 border-b border-edge px-2.5 py-2">
        <IconButton
          icon="arrowLeft"
          variant="ghost"
          label="后退"
          disabled={!canBack()}
          onPress={() => web?.goBack()}
          testID="herdr-browser-back"
        />
        <IconButton
          icon="arrowRight"
          variant="ghost"
          label="前进"
          disabled={!canForward()}
          onPress={() => web?.goForward()}
          testID="herdr-browser-forward"
        />
        <IconButton
          icon="rotateCcw"
          variant="ghost"
          label="刷新页面"
          disabled={!currentUrl()}
          onPress={() => {
            loadError.set("");
            web?.reload();
          }}
          testID="herdr-browser-reload"
        />
        <View class="h-8 min-w-0 flex-1 flex-row items-center rounded-full border border-edge bg-card px-3">
          <Input
            value={address()}
            onChange={({ value }) => address.set(value)}
            onSubmit={() => navigate(address())}
            placeholder="输入网址或 localhost:端口…"
            accessibilityLabel="内嵌浏览器地址栏"
            testID="herdr-browser-url"
            class="h-7 min-w-0 flex-1 text-caption text-foreground placeholder:text-faint-foreground"
          />
        </View>
        <IconButton
          icon="external"
          variant="ghost"
          label="在系统浏览器打开"
          disabled={!currentUrl()}
          onPress={() => {
            if (currentUrl()) void openExternal(currentUrl());
          }}
          testID="herdr-browser-external"
        />
      </View>

      <If when={!currentUrl()}>
        <View class="flex-1 items-center justify-center gap-3 px-6">
          <Text class="text-label font-medium text-foreground">内嵌浏览器预览</Text>
          <Text class="text-caption text-muted-foreground">在上方地址栏输入网址，或快速打开本地开发端口</Text>
          <View class="flex-row flex-wrap items-center justify-center gap-2 pt-1">
            {QUICK_URLS.map((preset) => (
              <Button
                label={preset.label}
                size="sm"
                variant="secondary"
                onPress={() => navigate(preset.url)}
              />
            ))}
          </View>
        </View>
      </If>

      <If when={!!currentUrl()}>
        <View class="min-h-0 flex-1 overflow-hidden">
          <WebView
            ref={(node) => {
              web = node;
            }}
            {...(props.tab.html === undefined ? { src: currentUrl() } : { html: props.tab.html })}
            javaScriptEnabled
            scrollable
            desktop={{ allowsBackForwardNavigationGestures: true }}
            onLoadStart={() => {
              loading.set(true);
              loadError.set("");
            }}
            onLoad={(e) => {
              loading.set(false);
              if (e.url && e.url !== "about:blank") address.set(e.url);
              canBack.set(e.canGoBack);
              canForward.set(e.canGoForward);
              if (e.title) updateHerdrDockTab(props.tab.id, { title: e.title.slice(0, 22) });
            }}
            onNavigationStateChange={(e) => {
              loading.set(e.loading);
              canBack.set(e.canGoBack);
              canForward.set(e.canGoForward);
              if (e.url && e.url !== "about:blank") address.set(e.url);
            }}
            onError={(e) => {
              loading.set(false);
              loadError.set(e.message || "页面加载失败");
            }}
            class="flex-1"
            testID="herdr-browser-webview"
          />
        </View>
        <If when={!!loadError()}>
          <View class="flex-row items-center justify-between border-t border-edge bg-feedback-error-bg px-3 py-1.5">
            <Text class="min-w-0 flex-1 line-clamp-1 text-caption text-feedback-error">{loadError()}</Text>
            <Button label="重试" size="sm" variant="ghost" onPress={() => web?.reload()} />
          </View>
        </If>
        <If when={loading() && !loadError()}>
          <View class="border-t border-edge bg-secondary/40 px-3 py-1">
            <Text class="text-[11px] text-muted-foreground">正在加载页面…</Text>
          </View>
        </If>
      </If>
    </View>
  );
}
