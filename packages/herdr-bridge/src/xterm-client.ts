// Client-side xterm.js bundle served inside DeepBot's NSH <WebView> for Herdr Terminal view.
// Connects to /ws/herdr/screen for live ANSI frames + resize sync, and forwards keyboard/paste
// input to POST /api/herdr/rpc (pane.send_keys / pane.send_text).
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";

declare global {
  interface Window {
    __HERDR_CFG__?: {
      pane: string;
      token: string;
      theme?: "light" | "dark";
    };
  }
}

const cfg = window.__HERDR_CFG__ ?? { pane: "", token: "", theme: "light" };
const params = new URLSearchParams(window.location.search);
const paneId = cfg.pane || params.get("pane") || "";
const token = cfg.token || params.get("token") || "";
const themeMode = cfg.theme || (params.get("theme") === "dark" ? "dark" : "light");

const lightTheme = {
  background: "#fafafa",
  foreground: "#18181b",
  cursor: "#18181b",
  cursorAccent: "#fafafa",
  selectionBackground: "rgba(37, 99, 235, 0.22)",
  black: "#18181b",
  red: "#dc2626",
  green: "#16a34a",
  yellow: "#ca8a04",
  blue: "#2563eb",
  magenta: "#9333ea",
  cyan: "#0891b2",
  white: "#e4e4e7",
  brightBlack: "#71717a",
  brightRed: "#ef4444",
  brightGreen: "#22c55e",
  brightYellow: "#eab308",
  brightBlue: "#3b82f6",
  brightMagenta: "#a855f7",
  brightCyan: "#06b6d4",
  brightWhite: "#ffffff",
};

const darkTheme = {
  background: "#16171a",
  foreground: "#e4e4e7",
  cursor: "#e4e4e7",
  cursorAccent: "#16171a",
  selectionBackground: "rgba(96, 165, 250, 0.28)",
  black: "#27272a",
  red: "#f87171",
  green: "#4ade80",
  yellow: "#facc15",
  blue: "#60a5fa",
  magenta: "#c084fc",
  cyan: "#22d3ee",
  white: "#e4e4e7",
  brightBlack: "#71717a",
  brightRed: "#fca5a5",
  brightGreen: "#86efac",
  brightYellow: "#fde047",
  brightBlue: "#93c5fd",
  brightMagenta: "#d8b4fe",
  brightCyan: "#67e8f9",
  brightWhite: "#ffffff",
};

const root = document.getElementById("terminal")!;
const statusEl = document.getElementById("status")!;

const platform = (navigator.platform || "").toLowerCase();
const monoFontFamily = platform.includes("mac")
  ? 'Menlo, Monaco, "SF Mono", monospace'
  : platform.includes("win")
    ? 'Consolas, "Cascadia Mono", monospace'
    : 'monospace';

const term = new Terminal({
  fontFamily: monoFontFamily,
  fontSize: 13.5,
  lineHeight: 1.3,
  cursorBlink: true,
  scrollback: 1000,
  convertEol: false,
  theme: themeMode === "dark" ? darkTheme : lightTheme,
});
const fitAddon = new FitAddon();
term.loadAddon(fitAddon);
term.open(root);
fitAddon.fit();

const rpcHeaders: Record<string, string> = {
  "content-type": "application/json",
  ...(token ? { authorization: `Bearer ${token}` } : {}),
};

let rpcQueue: Promise<unknown> = Promise.resolve();
function callRpc(method: string, rpcParams: Record<string, unknown>): void {
  if (!paneId) return;
  rpcQueue = rpcQueue
    .then(() =>
      fetch("/api/herdr/rpc", {
        method: "POST",
        headers: rpcHeaders,
        body: JSON.stringify({ method, params: rpcParams }),
      })
    )
    .catch(() => {});
}

// Map xterm escape sequences to herdr's named keys for pane.send_keys.
const SEQ_TO_KEY: Record<string, string> = {
  "\r": "Enter",
  "\n": "Enter",
  "\x7f": "Backspace",
  "\b": "Backspace",
  "\t": "Tab",
  "\x1b[Z": "Shift+Tab",
  "\x1b": "Escape",
  "\x1b[A": "Up",
  "\x1b[B": "Down",
  "\x1b[C": "Right",
  "\x1b[D": "Left",
  "\x1b[H": "Home",
  "\x1b[F": "End",
  "\x1b[1~": "Home",
  "\x1b[4~": "End",
  "\x1b[3~": "Delete",
  "\x1b[5~": "PageUp",
  "\x1b[6~": "PageDown",
  "\x1bOA": "Up",
  "\x1bOB": "Down",
  "\x1bOC": "Right",
  "\x1bOD": "Left",
};

function sendInput(data: string): void {
  if (!data || !paneId) return;
  const named = SEQ_TO_KEY[data];
  if (named) {
    callRpc("pane.send_keys", { pane_id: paneId, keys: [named] });
    return;
  }
  // Control characters Ctrl+A .. Ctrl+Z (0x01 .. 0x1a)
  if (data.length === 1) {
    const code = data.charCodeAt(0);
    if (code >= 1 && code <= 26) {
      const ch = String.fromCharCode(code + 96);
      callRpc("pane.send_keys", { pane_id: paneId, keys: [`Ctrl+${ch}`] });
      return;
    }
  }
  callRpc("pane.send_text", { pane_id: paneId, text: data });
}

term.onData(sendInput);

// Render full ANSI screen snapshots cleanly without flicker.
function renderScreen(text: string, cursor?: { row?: number; col?: number; visible?: boolean }): void {
  const lines = text.split("\n");
  const out: string[] = ["\x1b[?25l\x1b[H"];
  const maxRows = Math.max(term.rows, lines.length);
  for (let i = 0; i < maxRows; i++) {
    if (i > 0) out.push("\r\n");
    const line = i < lines.length ? lines[i]!.replace(/\r$/, "") : "";
    out.push(line, "\x1b[0m\x1b[K");
  }
  if (cursor && typeof cursor.row === "number" && typeof cursor.col === "number") {
    const r = Math.max(1, cursor.row + 1);
    const c = Math.max(1, cursor.col + 1);
    out.push(`\x1b[${r};${c}H`);
    if (cursor.visible !== false) out.push("\x1b[?25h");
  } else {
    out.push("\x1b[?25h");
  }
  term.write(out.join(""));
}

let ws: WebSocket | null = null;
let reconnectTimer: number | null = null;
let closed = false;

function sendSize(): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (term.cols >= 2 && term.rows >= 2) {
    ws.send(JSON.stringify({ type: "size", cols: term.cols, rows: term.rows }));
  }
}

function connect(): void {
  if (closed || !paneId) return;
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const qs = new URLSearchParams({ pane: paneId });
  if (token) qs.set("token", token);
  ws = new WebSocket(`${proto}//${window.location.host}/ws/herdr/screen?${qs.toString()}`);

  ws.onopen = () => {
    statusEl.style.display = "none";
    fitAddon.fit();
    sendSize();
    term.focus();
  };

  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(String(ev.data)) as {
        type?: string;
        read?: { text?: string; cursor?: { row?: number; col?: number; visible?: boolean } };
        cursor?: { row?: number; col?: number; visible?: boolean };
        reason?: string;
      };
      if (msg.type === "screen" && typeof msg.read?.text === "string") {
        renderScreen(msg.read.text, msg.cursor ?? msg.read.cursor);
      } else if (msg.type === "closed") {
        statusEl.textContent = msg.reason ? `终端已关闭：${msg.reason}` : "终端已关闭";
        statusEl.style.display = "flex";
      }
    } catch {}
  };

  ws.onclose = () => {
    if (closed) return;
    statusEl.textContent = "终端连接已断开，正在重连…";
    statusEl.style.display = "flex";
    reconnectTimer = window.setTimeout(connect, 1500);
  };
}

let resizeDebounce: number | null = null;
const onResize = () => {
  if (resizeDebounce !== null) window.clearTimeout(resizeDebounce);
  resizeDebounce = window.setTimeout(() => {
    fitAddon.fit();
    sendSize();
  }, 60);
};
window.addEventListener("resize", onResize);
new ResizeObserver(onResize).observe(root);

window.addEventListener("beforeunload", () => {
  closed = true;
  if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
  try {
    ws?.close();
  } catch {}
});

if (paneId) {
  connect();
} else {
  statusEl.textContent = "未指定 Herdr 终端";
  statusEl.style.display = "flex";
}
