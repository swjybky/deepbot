type WorkspaceEvent =
  | { type: "ready" | "reconnected" | "tree_dirty" | "git_dirty" }
  | { type: "file_change"; path: string }
  | { type: "error"; error: string };

export function watchWorkspace(
  bridge: { url: string; token: string }, cwd: string, hidden: boolean, onEvent: (message: WorkspaceEvent) => void,
) {
  const url = bridge.url.replace(/^http/, "ws") + "/ws/herdr/workspace?cwd="
    + encodeURIComponent(cwd) + "&hidden=" + Number(hidden)
    + "&token=" + encodeURIComponent(bridge.token);
  let stopped = false;
  let socket: WebSocket;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;
  const connect = () => {
    socket = new WebSocket(url);
    socket.onmessage = event => {
      if (stopped) return;
      const message = JSON.parse(String(event.data));
      if (message.type === "ready") {
        if (retry !== undefined) onEvent({ type: "reconnected" });
        delay = 1000;
      } else onEvent(message);
    };
    socket.onclose = () => {
      if (stopped) return;
      onEvent({ type: "error", error: "文件监听已断开，正在重连" });
      retry = setTimeout(connect, delay);
      delay = Math.min(30000, delay * 2);
    };
  };
  connect();
  return () => {
    stopped = true;
    if (retry !== undefined) clearTimeout(retry);
    socket.close();
  };
}
