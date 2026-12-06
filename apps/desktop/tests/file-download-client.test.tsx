import { expect, test } from "nsh/test";
import type { FileInspectResult, PreviewRef } from "../../../packages/agent/src/protocol";
import { downloadFile, inspectFile, setAgentTransport, startAgent, subscribeAgent } from "../ui/services/agent";

const sampleRef: PreviewRef = {
  ownerHostId: "host-remote",
  botId: "remote-b",
  ownerEpoch: 2,
  source: {
    kind: "messageLink",
    messageId: "m-1",
    linkKey: "a".repeat(64),
  },
};

test("inspectFile and downloadFile handle progress, cancellation, and disconnect cleanup", async () => {
  const queue: (string | null)[] = [];
  let waitNext: ((line: string | null) => void) | undefined;
  let seq = 0;
  const sent: Record<string, unknown>[] = [];
  const dispatched: Record<string, unknown>[] = [];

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
    () => {},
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

  // 1. inspectFile resolves with FileInspectResult.
  const inspectPromise = inspectFile(sampleRef);
  const inspectCmd = sent.find((c) => c.type === "file.inspect");
  expect(inspectCmd).toBeDefined();
  const expectedInfo: FileInspectResult = {
    name: "dist",
    downloadName: "dist.zip",
    entryType: "directory",
    mime: "application/zip",
    bytes: 4096,
    fileCount: 3,
    downloadable: true,
  };
  push({ type: "file.inspected", requestId: inspectCmd!.requestId, info: expectedInfo });
  expect(await inspectPromise).toEqual(expectedInfo);

  // 2. downloadFile forwards progress and resolves on file.downloaded.
  const progressEvents: [number, number][] = [];
  const dl = downloadFile(sampleRef, "/tmp/dist.zip", (received, total) => {
    progressEvents.push([received, total]);
  });
  const dlCmd = sent.find((c) => c.type === "file.download");
  expect(dlCmd).toMatchObject({
    type: "file.download",
    ref: sampleRef,
    destinationPath: "/tmp/dist.zip",
  });
  push({ type: "file.download.progress", requestId: dlCmd!.requestId, received: 2048, total: 4096 });
  push({
    type: "file.downloaded",
    requestId: dlCmd!.requestId,
    path: "/tmp/dist.zip",
    name: "dist.zip",
    bytes: 4096,
    entryType: "directory",
  });
  expect(await dl.promise).toEqual({
    path: "/tmp/dist.zip",
    name: "dist.zip",
    bytes: 4096,
    entryType: "directory",
  });
  expect(progressEvents).toEqual([[2048, 4096]]);

  // 3. cancel() sends file.download.cancel, rejects immediately, and absorbs late error without notifying global listener.
  const cancelled = downloadFile(sampleRef, "/tmp/cancel.zip");
  const cancelTargetCmd = sent.filter((c) => c.type === "file.download").at(-1)!;
  cancelled.cancel();
  await expect(cancelled.promise).rejects.toThrow("下载已取消");
  const cancelCmd = sent.find((c) => c.type === "file.download.cancel");
  expect(cancelCmd).toMatchObject({
    type: "file.download.cancel",
    downloadId: cancelTargetCmd.requestId,
  });
  const beforeLateErrorCount = dispatched.length;
  push({ type: "error", requestId: cancelTargetCmd.requestId, message: "下载已取消" });
  await new Promise((r) => setTimeout(r, 20));
  expect(dispatched.length).toBe(beforeLateErrorCount);

  // 4. disconnect() fails all pending inspects and active downloads.
  const droppedInspect = inspectFile(sampleRef);
  const droppedDl = downloadFile(sampleRef, "/tmp/dropped.zip");
  const inspectAssert = expect(droppedInspect).rejects.toThrow("本机服务已退出，请重新连接");
  const dlAssert = expect(droppedDl.promise).rejects.toThrow("本机服务已退出，请重新连接");
  push(null);
  await inspectAssert;
  await dlAssert;
});
