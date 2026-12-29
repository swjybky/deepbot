import type { Terminal } from "@xterm/xterm";

export function legacyInput(paneId: string, token: string) {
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

  return (data: string): void => {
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
  };
}

// Render full ANSI screen snapshots cleanly without flicker.
export function renderScreen(term: Terminal, text: string, cursor?: { row?: number; col?: number; visible?: boolean }): void {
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
