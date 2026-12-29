import type { Terminal } from "@xterm/xterm";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { fileLinks, terminalQuote } from "./xterm-content.ts";

declare global {
  interface Window {
    nsh?: { postMessage(data: string): void };
  }
}

function post(message: object) {
  window.nsh?.postMessage(JSON.stringify(message));
}

export function openUrl(_event: MouseEvent, url: string) {
  if (/^https?:\/\//i.test(url)) post({ type: "url", url });
}

function installSearch(term: Terminal) {
  const search = new SearchAddon({ highlightLimit: 300 });
  term.loadAddon(search);
  const bar = document.createElement("div");
  bar.id = "search";
  bar.className = "tools";
  bar.hidden = true;
  bar.innerHTML = '<input placeholder="搜索终端" aria-label="搜索终端" spellcheck="false"/><span></span>' +
    '<button title="上一处 (Shift+Enter)">↑</button><button title="下一处 (Enter)">↓</button><button title="关闭 (Esc)">×</button>';
  document.body.append(bar);
  const field = bar.querySelector("input")!;
  const count = bar.querySelector("span")!;
  const decorations = {
    matchBorder: "#d49a14", matchOverviewRuler: "#d49a14",
    activeMatchBorder: "#2563eb", activeMatchColorOverviewRuler: "#2563eb",
  };
  const find = (previous = false, incremental = false) => {
    if (!field.value) {
      search.clearDecorations();
      count.textContent = "";
    } else if (previous) search.findPrevious(field.value, { decorations });
    else search.findNext(field.value, { decorations, incremental });
  };
  search.onDidChangeResults(({ resultIndex, resultCount }) => {
    count.textContent = resultCount ? (resultIndex < 0 ? "300+" : (resultIndex + 1) + "/" + resultCount) : "无结果";
  });
  const close = () => {
    search.clearDecorations();
    bar.hidden = true;
    term.focus();
  };
  const buttons = bar.querySelectorAll("button");
  buttons[0]!.onclick = () => find(true);
  buttons[1]!.onclick = () => find();
  buttons[2]!.onclick = close;
  field.oninput = () => find(false, true);
  bar.onkeydown = e => {
    if (e.isComposing) return;
    if (e.key === "Escape") close();
    if (e.key === "Enter" && e.target === field) find(e.shiftKey);
  };
  return () => {
    bar.hidden = false;
    field.focus();
    field.select();
    if (field.value) find(false, true);
  };
}

export function installActions(term: Terminal, resize: (force?: boolean) => void) {
  const style = document.createElement("style");
  style.textContent = `
    .tools { position:fixed; z-index:8; font:13px system-ui,sans-serif; color:inherit; background:inherit;
      box-shadow:0 3px 16px #0002; border:1px solid #8885; border-radius:8px; padding:4px; }
    .tools:not([hidden]) { display:flex; align-items:center; gap:4px; }
    .tools button,.tools input { font:inherit; color:inherit; background:none; border:0; border-radius:4px; padding:4px 7px; }
    .tools button { cursor:pointer; }
    .tools button:hover { background:#8882; }
    #search { top:6px; right:6px; max-width:calc(100% - 24px); }
    #search input { width:155px; min-width:40px; background:#8881; outline-color:#2563eb; }
    #search span { flex-shrink:0; font-size:11px; }
  `;
  document.head.append(style);
  const search = installSearch(term);
  const quote = () => {
    const text = terminalQuote(term);
    if (text.trim()) post({ type: "quote", text });
  };
  term.loadAddon(new WebLinksAddon(openUrl));
  term.registerLinkProvider({
    provideLinks(y, callback) {
      callback(fileLinks(term.buffer.active, term.cols, y, (path, line) => post({ type: "file", path, line })));
    },
  });
  term.onTitleChange(title => post({ type: "title", title: title.slice(0, 100) }));
  window.addEventListener("focus", () => post({ type: "focus", focused: true }));
  window.addEventListener("blur", () => post({ type: "focus", focused: false }));

  const zoom = (delta: number) => {
    term.options.fontSize = Math.max(10, Math.min(32, term.options.fontSize! + delta));
    resize();
  };
  window.addEventListener("message", event => {
    // NSH dispatches a synthetic message. Never take keystrokes from another page.
    if (event.source || event.origin || typeof event.data !== "string") return;
    let command;
    try { command = JSON.parse(event.data); } catch { return; }
    switch (command?.type) {
      case "search": return search();
      case "quote": return quote();
      case "focus": term.focus(); return resize(true);
      case "zoomIn": return zoom(1);
      case "zoomOut": return zoom(-1);
      case "clear": term.clear(); term.focus(); return;
      case "input":
        term.focus();
        if (typeof command.data === "string") term.input(command.data);
    }
  });

  // Leave xterm in sole charge of composition and bracketed paste. Some
  // WebKit IMEs send a second insertText with the same committed characters.
  let commit = "";
  const textarea = term.textarea!;
  textarea.addEventListener("compositionend", e => {
    commit = e.data;
    setTimeout(() => { commit = ""; }, 0);
  });
  term.element!.addEventListener("input", e => {
    if (commit && e instanceof InputEvent && e.inputType === "insertText" && e.data === commit) {
      e.stopPropagation();
      commit = "";
    }
  }, true);
  const copy = () => {
    if (term.hasSelection() && !document.execCommand("copy")) {
      void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
    }
  };
  term.attachCustomKeyEventHandler(e => {
    if (e.isComposing) return false;
    if (e.type !== "keydown" || !(e.ctrlKey || e.metaKey) || e.altKey) return true;
    const key = e.key.toLowerCase();
    if (key === "c" && (e.metaKey || e.shiftKey || term.hasSelection())) copy();
    else if (key === "v") return false; // use the native paste event, including Ctrl+Shift+V
    else if (key === "f") search();
    else if (key === "l") term.input("\x0c");
    else if (key === "=" || key === "+") zoom(1);
    else if (key === "-") zoom(-1);
    else return true;
    e.preventDefault();
    return false;
  });

  const menu = document.createElement("div");
  menu.className = "tools";
  menu.hidden = true;
  menu.innerHTML = "<button>复制</button><button>引用到对话</button>";
  menu.addEventListener("mousedown", e => e.preventDefault());
  menu.querySelector("button")!.onclick = copy;
  menu.querySelectorAll("button")[1]!.onclick = quote;
  document.body.append(menu);
  term.element!.oncontextmenu = e => {
    e.preventDefault();
    menu.hidden = false;
    menu.style.left = Math.max(0, Math.min(e.clientX, innerWidth - menu.offsetWidth)) + "px";
    menu.style.top = Math.max(0, Math.min(e.clientY, innerHeight - menu.offsetHeight)) + "px";
  };
  document.addEventListener("click", () => { menu.hidden = true; });
  document.addEventListener("keydown", () => { menu.hidden = true; });
}
