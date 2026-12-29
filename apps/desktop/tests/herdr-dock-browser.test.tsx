import { expect, test } from "nsh/test";
import { detectedPorts, normalizeUrl, recentUrls, recordVisit } from "../ui/features/herdr/dock/browser-address";
import { governBrowserTabs, sleepAfter } from "../ui/features/herdr/dock/browser-sleep";
import { formatHerdrPrompt } from "../ui/features/herdr/dock/herdr-file-ref";
import {
  activeHerdrDockTabId, closeHerdrDockTab, herdrDockTabs, openHerdrDockKind, restoreBrowserTab,
  selectHerdrDockTab, toggleBrowserPin, type HerdrDockTab,
} from "../ui/state/herdr-dock";

test("Browser adds schemes for local addresses, ports and public sites and rejects non-web schemes", () => {
  expect(normalizeUrl(" localhost:3000/path ")).toBe("http://localhost:3000/path");
  expect(normalizeUrl("[::1]:8080")).toBe("http://[::1]:8080/");
  expect(normalizeUrl("10.2.3.4")).toBe("http://10.2.3.4/");
  expect(normalizeUrl("test.local:9001")).toBe("http://test.local:9001/");
  expect(normalizeUrl("test.local:443")).toBe("https://test.local/");
  expect(normalizeUrl("https://localhost:3000")).toBe("https://localhost:3000/");
  expect(normalizeUrl("example.com/a")).toBe("https://example.com/a");
  for (const raw of ["file:///etc", "javascript:alert(1)", "data:text/plain,d", "ftp://example.org", "http://me:pass@host", "localhost:99999"]) {
    expect(normalizeUrl(raw)).toBe("");
  }
});

test("Recent URLs keep newest 300 unique destinations and exclude ephemeral preview links", () => {
  const urls = recentUrls(["https://example.com", "https://example.com/", "file:///tmp/index.html",
    "http://127.0.0.1:12345/preview/" + "0".repeat(32) + "/a.html",
    ...Array.from({ length: 310 }, (_, i) => "http://localhost:3000/" + i)]);
  expect(urls).toHaveLength(300);
  expect(urls[0]).toBe("https://example.com/");
  expect(urls[299]).toBe("http://localhost:3000/298");
  const moved = recordVisit(urls, urls[299]!);
  expect(moved).toHaveLength(300);
  expect(moved[0]).toBe(urls[299]);
  expect(moved[1]).toBe(urls[0]);
  expect(recordVisit(moved, "https://new.example/")).toHaveLength(300);
});

test("Only command or tool output contributes valid, unique local ports", () => {
  expect(detectedPorts([
    { id: "1", kind: "user", text: "localhost:4444" },
    { id: "2", kind: "tool", tool: { id: "b", done: true, name: "Bash", result: "http://localhost:5173/ 127.0.0.1:5173 localhost:65536" } },
    { id: "3", kind: "notice", command: "output", text: "notlocalhost:7 http://[::1]:8080/ 0.0.0.0:0" },
  ])).toEqual([8080, 5173]);
});

function page(id: number): HerdrDockTab {
  return { id: String(id), kind: "browser", title: "Page " + id, url: "http://localhost/" + id, hiddenAt: id };
}

test("Background limit counts audio, exempts active and audio from TTL, and wakes only the selected tab", () => {
  expect(sleepAfter).toBe(1200000);
  const tabs = [page(1), page(2), page(3), page(4), page(5)];
  const limited = governBrowserTabs(tabs, "5", 20);
  expect(limited.filter(t => t.sleeping).map(t => t.id)).toEqual(["1"]);
  expect(limited[0]?.title).toBe("Page 1");
  const awake = governBrowserTabs(limited, "1", 30);
  expect(awake[0]?.sleeping).toBe(false);
  expect(awake[0]?.url).toBe(tabs[0]?.url);
  expect(awake[4]?.hiddenAt).toBe(30);
  expect(awake.filter(t => t.sleeping).map(t => t.id)).toEqual(["2"]);
  const audio = governBrowserTabs([{ ...page(1), audio: true }, ...tabs.slice(1)], "5", 100);
  expect(audio.filter(t => t.sleeping).map(t => t.id)).toEqual(["2"]);
  const expired = governBrowserTabs(audio, "5", sleepAfter + 3);
  expect(expired.filter(t => t.sleeping).map(t => t.id)).toEqual(["2", "3"]);
  expect(governBrowserTabs(expired, "5", sleepAfter + 4).filter(t => !t.sleeping).map(t => t.id)).toEqual(["1", "5"]);
});

test("Repeated overflow retains the most recent hidden page, switching back preserves the last real address", () => {
  let tabs: HerdrDockTab[] = [];
  for (let i = 1; i <= 6; i++) tabs = governBrowserTabs([...tabs, page(i)], String(i), 10 * i);
  expect(tabs.filter(t => !t.sleeping).map(t => t.id)).toEqual(["5", "6"]);
  expect(governBrowserTabs(tabs, "1", 70).filter(t => !t.sleeping).map(t => t.id)).toEqual(["1", "5", "6"]);
});

test("Pin protects against stale close requests, caps at sixteen and undo reopens the last closed page", () => {
  for (let i = 0; i < 17; i++) {
    openHerdrDockKind("browser", { forceNew: true, url: "http://localhost/" + i });
    const tab = herdrDockTabs().at(-1)!;
    toggleBrowserPin(tab.id);
    if (!i) closeHerdrDockTab(tab);
  }
  expect(herdrDockTabs().filter(t => t.pinned)).toHaveLength(16);
  expect(herdrDockTabs()).toHaveLength(17);
  const last = herdrDockTabs().at(-1)!;
  selectHerdrDockTab(herdrDockTabs()[0]!);
  closeHerdrDockTab(last);
  restoreBrowserTab();
  const restored = herdrDockTabs().find(t => t.id === activeHerdrDockTabId());
  expect(restored?.url).toBe(last.url);
  expect(restored?.id === last.id).toBe(false);
  toggleBrowserPin(herdrDockTabs()[0]!.id);
  closeHerdrDockTab(herdrDockTabs()[0]!);
  expect(herdrDockTabs()).toHaveLength(16);
});

test("The outgoing prompt includes the selection source, page text and structured DOM reference", () => {
  const path = "demo.html";
  const prompt = formatHerdrPrompt("fix", { source: "browser", text: "choose", filePath: path }, [
    { id: "page", path, label: "Page", kind: "webPage", snippet: "Content\nFooter" },
    { id: "element", path, label: "#submit", kind: "webElement", snippet: '{"selector":"#submit"}' },
  ], []);
  expect(prompt).toBe('> choose\n> demo.html\n\nfix\n\n@demo.html\n> Content\n> Footer\n@demo.html\n> {"selector":"#submit"}');
});
