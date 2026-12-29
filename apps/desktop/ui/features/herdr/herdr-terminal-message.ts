import { notify } from "../../state/feedback";
import {
  herdrChat, herdrReplyQuote, herdrViewMode, requestHerdrComposerFocus,
  selectedHerdrArchiveId, selectedHerdrPaneId, switchHerdrViewMode,
} from "../../state/herdr";
import {
  activeHerdrFilesCwd, activeHerdrMachineId, dispatchHerdrDockIntent,
  herdrDockFocused, toggleHerdrDockFocus,
} from "../../state/herdr-dock";
import { openExternal } from "../../state/runtime";
import { resolveFileLink } from "./dock/herdr-links";

export function handleTerminalMessage(data: string, active: boolean, title: (name: string) => void, focus: (value: boolean) => void) {
  let msg: Record<string, unknown>;
  try { msg = JSON.parse(data); } catch { return; }
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "focus") return focus(active && msg.focused === true);
  if (msg.type === "title" && typeof msg.title === "string") {
    const name = msg.title.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 64);
    if (name) title(name);
    return;
  }
  // A hidden WebView can still receive output, but cannot navigate another chat.
  if (!active) return;
  if (msg.type === "url" && typeof msg.url === "string" && /^https?:\/\//i.test(msg.url)) {
    let url: URL;
    try { url = new URL(msg.url); } catch { return; }
    if (/^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\])$/i.test(url.hostname)) {
      dispatchHerdrDockIntent({ kind: "openBrowser", url: msg.url, label: url.host });
    } else void openExternal(msg.url);
  }
  if (msg.type === "file" && typeof msg.path === "string" && typeof msg.line === "number" && Number.isSafeInteger(msg.line) && msg.line > 0) {
    const link = resolveFileLink(msg.path + ":" + msg.line, activeHerdrFilesCwd(), herdrChat().home);
    if (!link || link.external && activeHerdrMachineId()) return notify("info", "无法定位文件路径");
    dispatchHerdrDockIntent({ kind: "openFile", ...link, collapseTree: true });
  }
  if (msg.type === "quote" && typeof msg.text === "string" && msg.text.trim()) {
    if (!selectedHerdrPaneId() || selectedHerdrArchiveId()) return notify("info", "请先选择可发送的对话");
    herdrReplyQuote.set({ source: "terminal", text: msg.text.split(/\r?\n/, 200).join("\n") });
    if (herdrDockFocused()) toggleHerdrDockFocus();
    if (herdrViewMode() !== "chat") switchHerdrViewMode("chat");
    else requestHerdrComposerFocus();
  }
}
