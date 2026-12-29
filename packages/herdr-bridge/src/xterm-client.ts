import { Terminal } from "@xterm/xterm";
import { WebglAddon } from "@xterm/addon-webgl";
import { CanvasAddon } from "@xterm/addon-canvas";
import { TerminalUnicodeAddon } from "./xterm-unicode.ts";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { installActions, openUrl } from "./xterm-actions.ts";
import { lineHeight } from "./xterm-content.ts";
import { legacyInput, renderScreen } from "./xterm-screen.ts";
import { terminalOutput } from "./xterm-output.ts";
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
  green: "#167644",
  yellow: "#91620a",
  blue: "#2563eb",
  magenta: "#9333ea",
  cyan: "#08758b",
  white: "#65656b",
  brightBlack: "#71717a",
  brightRed: "#ef4444",
  brightGreen: "#168046",
  brightYellow: "#996708",
  brightBlue: "#3b82f6",
  brightMagenta: "#a855f7",
  brightCyan: "#05798e",
  brightWhite: "#666675",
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
  allowProposedApi: true,
  fontFamily: monoFontFamily,
  fontSize: 14,
  cursorBlink: true,
  scrollback: 10_000,
  minimumContrastRatio: 3,
  linkHandler: { activate: openUrl },
  theme: themeMode === "dark" ? darkTheme : lightTheme,
});
const fitAddon = new FitAddon();
term.loadAddon(fitAddon);
try {
  // One emoji joined by skin tone selectors or ZWJ occupies one wide cell.
  term.loadAddon(new TerminalUnicodeAddon());
} catch {
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
}
// FitAddon measures its parent including padding, so fit to the inner box.
const box = document.createElement("div");
box.style.cssText = "width:100%;height:100%";
root.append(box);
term.open(box);

function canvas() {
  try {
    term.loadAddon(new CanvasAddon());
    root.dataset.renderer = "canvas";
  } catch {
    root.dataset.renderer = "dom";
  }
}
try {
  const gpu = new WebglAddon();
  term.loadAddon(gpu);
  root.dataset.renderer = "webgl";
  gpu.onContextLoss(() => {
    gpu.dispose();
    canvas();
    scheduleFit(true);
  });
} catch {
  canvas();
}

let fontKey = "";
function fit() {
  if (box.clientWidth < 48 || box.clientHeight < 48) return;
  const key = term.options.fontSize + "@" + devicePixelRatio;
  if (key !== fontKey) {
    term.options.lineHeight = 1;
    const screen = box.querySelector<HTMLElement>(".xterm-screen")!;
    const glyph = Math.round(screen.offsetHeight * devicePixelRatio / term.rows);
    term.options.lineHeight = lineHeight(glyph, devicePixelRatio);
    if (glyph) fontKey = key;
  }
  fitAddon.fit();
}
fit();

let socket: WebSocket | undefined;
let resizeTimer: number | undefined;
let reconnect: number | undefined;
let ready = false;
let forceSize = false;
let previousSize = "";
function size() {
  return JSON.stringify({ type: "size", cols: term.cols, rows: term.rows });
}

function scheduleFit(force = false) {
  forceSize ||= force;
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    fit();
    if (!ready || socket?.readyState !== WebSocket.OPEN || term.rows < 2) return;
    const next = size();
    if (forceSize || previousSize !== next) socket.send(next);
    previousSize = next;
    forceSize = false;
  }, 60);
}
window.addEventListener("resize", () => scheduleFit());
new ResizeObserver(() => scheduleFit()).observe(box);
installActions(term, scheduleFit);

// WS stays ordered even across a large bracketed paste. Never replay input
// onto a new attachment if this one disconnects half way through.
function inputQueue(ws: WebSocket) {
  const queue: Uint8Array[] = [];
  const drain = () => {
    while (queue.length && ws.readyState === WebSocket.OPEN) {
      if (ws.bufferedAmount >= 128 * 1024) {
        setTimeout(drain, 5);
        return;
      }
      const bytes = queue[0]!;
      ws.send(bytes.subarray(0, 16384));
      if (bytes.length > 16384) queue[0] = bytes.subarray(16384);
      else queue.shift();
    }
  };
  return (bytes: Uint8Array) => {
    queue.push(bytes);
    if (queue.length === 1) drain();
  };
}

function connect(screen = false) {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const qs = new URLSearchParams({ pane: paneId, token, cols: String(term.cols), rows: String(term.rows) });
  previousSize = screen ? "" : size();
  const ws = socket = new WebSocket(`${proto}//${location.host}/ws/herdr/${screen ? "screen" : "pty"}?${qs}`);
  ws.binaryType = "arraybuffer";
  const encoder = new TextEncoder();
  const send = inputQueue(ws);
  const legacy = screen && legacyInput(paneId, token);
  const text = term.onData(data => {
    if (!ready) return;
    if (legacy) legacy(data);
    else send(encoder.encode(data));
  });
  const binary = term.onBinary(data => {
    if (ready && !screen) send(Uint8Array.from(data, char => char.charCodeAt(0)));
  });

  function connected() {
    ready = true;
    statusEl.style.display = "none";
    root.dataset.channel = screen ? "screen" : "pty";
    scheduleFit();
    term.focus();
  }
  if (screen) ws.onopen = connected;
  const output = terminalOutput(
    (bytes, parsed) => { if (socket === ws) term.write(bytes, parsed); },
    bytes => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "credit", bytes }));
    },
  );
  let finished = false;
  ws.onmessage = ({ data }) => {
    if (data instanceof ArrayBuffer) return output(new Uint8Array(data));
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (msg.type === "ready") {
      if (root.dataset.channel) term.reset(); // Core replays history on reattach
      connected();
    } else if (msg.type === "fallback") {
      ws.close();
    } else if (msg.type === "screen" && typeof msg.read?.text === "string") {
      renderScreen(term, msg.read.text, msg.cursor ?? msg.read.cursor);
    } else if (msg.type === "closed") {
      finished = true;
      statusEl.textContent = msg.reason ? "终端已关闭：" + msg.reason : "终端已关闭";
      statusEl.style.display = "flex";
      ws.close();
    }
  };
  ws.onclose = () => {
    text.dispose();
    binary.dispose();
    const rejected = !ready && !screen;
    ready = false;
    if (finished || socket !== ws) return;
    if (rejected) return connect(true);
    statusEl.textContent = "终端连接已断开，正在重连…";
    statusEl.style.display = "flex";
    reconnect = window.setTimeout(() => connect(screen), 1500);
  };
}

window.addEventListener("pagehide", () => {
  clearTimeout(reconnect);
  socket?.close();
  socket = undefined;
});

if (paneId) connect();
else statusEl.textContent = "未指定 Herdr 终端";
