/** Desktop-owned protocol v2 sidecar; stdout is JSON-lines only. */
import {
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  statSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { startHerdrBridge, type HerdrBridgeHandle } from "@deepbot/herdr-bridge";
import { DeepBotApp } from "./runtime/app.ts";
import { AppUpdater } from "./runtime/app-update.ts";
import { createConfiguredModelRuntime } from "./runtime/model-config.ts";
import { dataDirectory, prepareDataDirectory } from "./runtime/data-directory.ts";
import { EventWriter } from "./runtime/event-writer.ts";
import { resolveExplicitT3ConnectorModel, T3CodeConnector } from "./connectors/t3code.ts";
import { OpenCodeConnector } from "./connectors/opencode.ts";
import { ACPConnector } from "./connectors/acp.ts";
import { HerdrConnector } from "./connectors/herdr.ts";
import { readConnectorsConfig } from "./connectors/config.ts";
import { CHAT_FILE_BYTES, CHAT_IMAGE_TOTAL_BYTES, isAttachmentSend, type AgentMessage } from "./protocol.ts";
import { VOICE_MAX_WAV_BYTES } from "./voice-config.ts";
import { decodeHostMessage } from "./wire.ts";
import { errorMessage, isRecord } from "./wire-values.ts";
import { staleProcessLock } from "./runtime/process-id.ts";
import { CoordinatorHttpError } from "./multihost/http-client.ts";
import { PREVIEW_OPEN_IN_SYSTEM, SystemPreviewRequired } from "./preview.ts";
import { SkillError } from "./runtime/skills.ts";
import { resolveEffectiveProxyEnv } from "./runtime/system-proxy.ts";

const dataDir = dataDirectory();
const events = new EventWriter((chunk) => process.stdout.write(chunk));
const emit = (event: AgentMessage) => events.emit(event);
function lock() {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, "agent.lock");
  for (let attempt = 0; attempt < 2; attempt++)
    try {
      const fd = openSync(path, "wx", 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return () => {
        try {
          if (readFileSync(path, "utf8") === String(process.pid))
            unlinkSync(path);
        } catch {}
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = Number(readFileSync(path, "utf8"));
      if (!staleProcessLock(pid, statSync(path).mtimeMs))
        throw new Error("已有 DeepBot sidecar 正在使用此数据目录");
      unlinkSync(path);
    }
  throw new Error("无法取得 DeepBot 数据目录锁");
}
async function main() {
  prepareDataDirectory();
  const unlock = lock();
  let app: DeepBotApp | undefined;
  let herdrBridge: HerdrBridgeHandle | undefined;
  const reportHerdrBridge = () => {
    if (!herdrBridge) return;
    emit({ type: "herdr.bridge", bridge: { url: herdrBridge.url, token: herdrBridge.token }, seq: 0 });
  };
  const updater = new AppUpdater({ dataDir, emit: (update) => emit({ type: "update.state", update, seq: 0 }) });
  try {
    if (process.env.DEEPBOT_DISABLE_HERDR_BRIDGE !== "1") {
      try {
        herdrBridge = await startHerdrBridge({
          dataDir,
          resolveProxyEnv: () => resolveEffectiveProxyEnv(process.env),
        });
        reportHerdrBridge();
      } catch (err) {
        process.stderr.write(`[herdr-bridge] failed to start: ${errorMessage(err)}\n`);
      }
    }
    const runtime = await createConfiguredModelRuntime();
    const config = readConnectorsConfig(dataDir);
    // Only explicit T3 connector config overrides the target T3 project's default model.
    const t3Model = resolveExplicitT3ConnectorModel(config.t3);
    app = await DeepBotApp.open({
      dataDir,
      ...runtime,
      emit,
      pumpMode: process.env.DEEPBOT_PUMP_MODE === "durable" ? "durable" : "memory",
      storageFailed: (message, seq) => {
        process.stdout.write(JSON.stringify({ type: "fatal", seq, message }) + "\n", () => process.exit(1));
      },
      mcp: config.mcp,
      connectors: [
        new T3CodeConnector({
          dataDir, url: config.t3.url, token: config.t3.token, runtimeMode: config.t3.runtimeMode, approvalToken: config.t3.approvalToken, ...t3Model,
          activePermissions: async assignmentId => app?.activeAssignmentPermissions(assignmentId),
          activeApprovalContext: async assignmentId => app?.activeApprovalContext(assignmentId),
        }),
        new OpenCodeConnector({
          dataDir,
          url: config.opencode.url,
          password: config.opencode.password,
          activePermissions: async assignmentId => app?.activeAssignmentPermissions(assignmentId),
          activeApprovalContext: async assignmentId => app?.activeApprovalContext(assignmentId),
        }),
        ...config.acp.map((entry) => new ACPConnector({ dataDir, ...entry, policy: () => app!.connectorPolicy() })),
        new HerdrConnector({
          dataDir,
          internalOnly: true,
          ...(herdrBridge ? { bridge: { url: herdrBridge.url, token: herdrBridge.token } } : {}),
        }),
      ],
    });
    const lines = createInterface({ input: process.stdin });
    let stopping = false;
    const stop = () => {
      if (!stopping) {
        stopping = true;
        lines.close();
      }
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    const readLaneTypes = new Set([
      "preview.resolve", "panel.query",
      "file.inspect", "file.download",
      "message.image",
      "message.history",
      "artifact.preview",
      "artifact.open",
      "message.open-file",
      "message.reveal-file",
      "work.open-herdr",
    ]);
    const maxConcurrentReads = 6;
    const pendingReads: (() => void)[] = [];
    let activeReads = 0;
    const acquireRead = () => new Promise<void>((resolve) => {
      if (activeReads < maxConcurrentReads) {
        activeReads++;
        resolve();
      } else {
        pendingReads.push(resolve);
      }
    });
    const releaseRead = () => {
      const next = pendingReads.shift();
      if (next) next();
      else activeReads = Math.max(0, activeReads - 1);
    };
    let mutationQueue = Promise.resolve();
    const inFlight = new Set<Promise<void>>();
    const runCommand = async (raw: unknown) => {
      try {
        if (isRecord(raw) && typeof raw.type === "string" && raw.type.startsWith("update.")) {
          const update = decodeHostMessage(raw);
          emit({ type: "ack", requestId: update.requestId, seq: 0 });
          if (update.type === "update.check" || update.type === "update.install" || update.type === "update.restart")
            void updater.command(update.type);
          return;
        }
        // Every connection starts with a sync, so a reconnected window shows the current update and bridge state.
        if (isRecord(raw) && raw.type === "sync") {
          updater.report();
          reportHerdrBridge();
        }
        await app!.command(raw);
      } catch (error) {
        emit({
          type: "error",
          seq: await app!.sequence(),
          ...(isRecord(raw) && typeof raw.requestId === "string"
            ? { requestId: raw.requestId }
            : {}),
          message: errorMessage(error),
          ...(error instanceof CoordinatorHttpError ? { code: error.code,
            ...(Array.isArray(error.details.deviceNames) ? { deviceNames: error.details.deviceNames.filter((name): name is string => typeof name === "string") } : {}) } : {}),
          ...(error instanceof SystemPreviewRequired ? { code: PREVIEW_OPEN_IN_SYSTEM } : {}),
          ...(error instanceof SkillError ? { code: error.code } : {}),
        });
      }
    };
    for await (const line of lines) {
      if (!line.trim()) continue;
      events.commandReceived();
      let raw: unknown;
      try {
        const commandLimit = 1024 * 1024;
        const attachmentCommandLimit = commandLimit + Math.ceil((CHAT_FILE_BYTES + CHAT_IMAGE_TOTAL_BYTES) / 3) * 4 + 32;
        const voiceCommandLimit = Math.ceil(VOICE_MAX_WAV_BYTES / 3) * 4 + 4096;
        if (line.length > Math.max(attachmentCommandLimit, voiceCommandLimit))
          throw new Error("附件消息超过大小上限");
        raw = JSON.parse(line);
        if (line.length > commandLimit) {
          const type = isRecord(raw) ? raw.type : undefined;
          if (type === "voice.transcribe") {
            if (line.length > voiceCommandLimit)
              throw new Error("录音体积超出 4 MiB 上限，请缩短后重试");
          } else if (!isAttachmentSend(type)) {
            throw new Error("命令超过 1 MB");
          }
        }
      } catch (error) {
        emit({
          type: "error",
          seq: await app.sequence(),
          ...(isRecord(raw) && typeof raw.requestId === "string"
            ? { requestId: raw.requestId }
            : {}),
          message: errorMessage(error),
        });
        continue;
      }
      const isImmediate = isRecord(raw) && (raw.type === "preview.release" || raw.type === "file.download.cancel");
      const isRead = isRecord(raw) && typeof raw.type === "string" && readLaneTypes.has(raw.type);
      const task = isImmediate
        ? runCommand(raw)
        : isRead
          ? (async () => {
              await acquireRead();
              try { await runCommand(raw); } finally { releaseRead(); }
            })()
          : (mutationQueue = mutationQueue.then(() => runCommand(raw)));
      inFlight.add(task);
      void task.finally(() => inFlight.delete(task));
    }
    await Promise.allSettled(inFlight);
  } finally {
    updater.close();
    await herdrBridge?.close();
    await app?.close();
    unlock();
  }
}
main()
  .then(() => process.exit(0))
  .catch((error) => {
    emit({
      type: "fatal",
      seq: 0,
      message: errorMessage(error),
    });
    process.exit(1);
  });
