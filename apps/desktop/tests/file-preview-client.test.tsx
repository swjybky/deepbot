import { expect, test } from "nsh/test";
import type { PreviewRef, PreviewState } from "../../../packages/agent/src/protocol";
import { setAgentTransport, startAgent, subscribeAgent, viewFile } from "../ui/services/agent";

const sampleRef: PreviewRef = {
  ownerHostId: "host-remote",
  botId: "remote-b",
  ownerEpoch: 2,
  source: {
    kind: "messageImage",
    messageId: "m-1",
    imageKey: "b".repeat(64),
  },
};

test("viewFile absorbs late error after dispose without leaking to global error listener", async () => {
  const queue: (string | null)[] = [];
  let waitNext: ((line: string | null) => void) | undefined;
  let seq = 0;
  const sent: Record<string, unknown>[] = [];
  const dispatched: Record<string, unknown>[] = [];
  const connectionErrors: string[] = [];

  const push = (event: Record<string, unknown> | null) => {
    const line = event === null ? null : JSON.stringify({ ...event, seq: ++seq });
    if (waitNext) {
      const resolve = waitNext;
      waitNext = undefined;
      resolve(line);
    } else {
      queue.push(line);
    }
  };

  subscribeAgent(
    (event) => {
      dispatched.push(event as unknown as Record<string, unknown>);
    },
    (_ready, error) => {
      if (error) connectionErrors.push(error);
    },
  );
  setAgentTransport({
    start() {
      push({ type: "ready", version: 2, storage: "test" });
    },
    send(line) {
      sent.push(JSON.parse(line) as Record<string, unknown>);
    },
    next() {
      return queue.length ? Promise.resolve(queue.shift()!) : new Promise((resolve) => { waitNext = resolve; });
    },
  });

  void startAgent();
  await new Promise((r) => setTimeout(r, 20));

  const states: PreviewState[] = [];
  const dispose = viewFile(sampleRef, (state) => states.push(state));
  const resolveCmd = sent.filter((c) => c.type === "preview.resolve").at(-1)!;
  expect(resolveCmd).toBeDefined();

  const beforeDispatched = dispatched.length;
  const beforeConnectionErrors = connectionErrors.length;
  // Dispose twice to verify idempotent preview.release, then simulate sidecar rejecting in-flight preview.resolve.
  dispose();
  dispose();
  push({ type: "error", requestId: resolveCmd.requestId, message: "预览已关闭" });
  await new Promise((r) => setTimeout(r, 20));

  expect(states.length).toBe(0);
  expect(dispatched.length).toBe(beforeDispatched);
  expect(connectionErrors.length).toBe(beforeConnectionErrors);
  const releases = sent.filter((c) => c.type === "preview.release" && c.readId === resolveCmd.requestId);
  expect(releases.length).toBe(1);

  // Unrelated command errors still surface to the global listener.
  push({ type: "error", requestId: "unrelated-cmd", message: "普通错误" });
  await new Promise((r) => setTimeout(r, 20));
  expect(dispatched.some((e) => e.type === "error" && e.requestId === "unrelated-cmd")).toBe(true);

  push(null);
});
