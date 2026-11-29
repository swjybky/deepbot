import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoordinatorServer } from "../src/server.ts";
import { DeepBotApp } from "../../agent/src/runtime/app.ts";
import type { AgentMessage } from "../../agent/src/protocol.ts";
import { createDeterministicTestModels } from "../../agent/test/multihost-models.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

function summarizeLatencies(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  return {
    count: s.length,
    minMs: Number((s[0] ?? 0).toFixed(2)),
    p50Ms: percentile(s, 50),
    p95Ms: percentile(s, 95),
    maxMs: Number((s.at(-1) ?? 0).toFixed(2)),
  };
}

class SimulatedWanProxy {
  readonly targetHost: string;
  readonly targetPort: number;
  readonly rttMs: number;
  readonly bandwidthBytesPerSec: number;
  private server = createNetServer((client) => this.handleConnection(client));
  private sockets = new Set<Socket>();
  listeningPort = 0;

  constructor(params: { targetHost: string; targetPort: number; rttMs: number; bandwidthBytesPerSec: number }) {
    this.targetHost = params.targetHost;
    this.targetPort = params.targetPort;
    this.rttMs = params.rttMs;
    this.bandwidthBytesPerSec = params.bandwidthBytesPerSec;
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = this.server.address();
    this.listeningPort = typeof addr === "object" && addr ? addr.port : 0;
    return `http://127.0.0.1:${this.listeningPort}`;
  }

  private handleConnection(client: Socket) {
    const upstream = netConnect(this.targetPort, this.targetHost);
    this.sockets.add(client);
    this.sockets.add(upstream);

    const pipeWithShaping = (src: Socket, dst: Socket) => {
      let availableAt = Date.now();
      const oneWayMs = Math.max(0, Math.round(this.rttMs / 2));
      let queue: Promise<void> = Promise.resolve();

      src.on("data", (chunk: Buffer) => {
        queue = queue.then(async () => {
          const now = Date.now();
          const serializationMs =
            this.bandwidthBytesPerSec > 0 ? (chunk.length / this.bandwidthBytesPerSec) * 1000 : 0;
          const releaseAt = Math.max(now + oneWayMs, availableAt + serializationMs);
          availableAt = releaseAt;
          const waitMs = releaseAt - Date.now();
          if (waitMs > 0) await sleep(waitMs);
          if (!dst.destroyed) dst.write(chunk);
        });
      });
    };

    pipeWithShaping(client, upstream);
    pipeWithShaping(upstream, client);

    const clean = () => {
      this.sockets.delete(client);
      this.sockets.delete(upstream);
      client.destroy();
      upstream.destroy();
    };
    client.on("error", clean);
    upstream.on("error", clean);
    client.on("close", clean);
    upstream.on("close", clean);
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

async function runScenario(params: {
  name: string;
  rttMs: number;
  wanBandwidthBytesPerSec: number;
  bulkMaxBytesPerSec: number;
  concurrentBulk: boolean;
  messageCount: number;
}) {
  const root = mkdtempSync(join(tmpdir(), `deepbot-bench-${params.name}-`));
  const coordDir = join(root, "coord");
  const hostADir = join(root, "host-a");
  const hostBDir = join(root, "host-b");
  const guardA = join(root, "guard-a");
  const guardB = join(root, "guard-b");
  mkdirSync(coordDir, { recursive: true });
  mkdirSync(hostADir, { recursive: true });
  mkdirSync(hostBDir, { recursive: true });

  const cleanupTargets: { coord?: CoordinatorServer; proxy?: SimulatedWanProxy; appA?: DeepBotApp; appB?: DeepBotApp } = {};
  try {
    const coord = new CoordinatorServer({ dbPath: join(coordDir, "coord.sqlite"), singleAccount: true });
    cleanupTargets.coord = coord;
    await coord.start();
    coord.auth.provisionAccount("bench@example.com", "bench-pass-1");

    let proxy: SimulatedWanProxy | undefined;
    let targetUrl = coord.baseUrl;
    if (params.rttMs > 0 || params.wanBandwidthBytesPerSec > 0) {
      proxy = new SimulatedWanProxy({
        targetHost: "127.0.0.1",
        targetPort: coord.port,
        rttMs: params.rttMs,
        bandwidthBytesPerSec: params.wanBandwidthBytesPerSec,
      });
      cleanupTargets.proxy = proxy;
      targetUrl = await proxy.start();
    }

    const eventsA: AgentMessage[] = [];
    const eventsB: AgentMessage[] = [];
    const modelDelayMs = 15;
    const appA = await DeepBotApp.open({
      dataDir: hostADir,
      models: createDeterministicTestModels("BENCH_A", { replyDelayMs: modelDelayMs }).models,
      provider: "test",
      modelId: "test-model",
      tickMs: 15,
      debounceMs: 5,
      hostGuardEnv: { DEEPBOT_HOST_GUARD_DIR: guardA },
      multihost: { env: { DEEPBOT_HOST_GUARD_DIR: guardA }, bulkMaxBytesPerSec: params.bulkMaxBytesPerSec },
      emit: (e) => eventsA.push(e),
    });
    cleanupTargets.appA = appA;
    const appB = await DeepBotApp.open({
      dataDir: hostBDir,
      models: createDeterministicTestModels("BENCH_B", { replyDelayMs: modelDelayMs }).models,
      provider: "test",
      modelId: "test-model",
      tickMs: 15,
      debounceMs: 5,
      hostGuardEnv: { DEEPBOT_HOST_GUARD_DIR: guardB },
      multihost: { env: { DEEPBOT_HOST_GUARD_DIR: guardB }, bulkMaxBytesPerSec: params.bulkMaxBytesPerSec },
      emit: (e) => eventsB.push(e),
    });
    cleanupTargets.appB = appB;

    await appA.command({ type: "account.login", requestId: "la", coordinatorUrl: targetUrl, email: "bench@example.com", password: "bench-pass-1", deviceLabel: "Host A" });
    await appB.command({ type: "account.login", requestId: "lb", coordinatorUrl: targetUrl, email: "bench@example.com", password: "bench-pass-1", deviceLabel: "Host B" });

    // Wait for both hosts to see each other.
    while (!appA.multihost.isConnected || !appB.multihost.isConnected) await sleep(20);

    await appA.command({ type: "bot.upsert", requestId: "cb", bot: { id: "bench-bot", name: "BenchBot" } });
    await appA.command({ type: "bot.upsert", requestId: "cb2", bot: { id: "mig-bench-bot", name: "MigBenchBot" } });
    while (true) {
      const sb = eventsB.filter((e) => e.type === "snapshot").at(-1);
      if (sb?.type === "snapshot" && sb.snapshot.bots.some((b) => b.id === "bench-bot" && b.ownershipStatus === "remote_online")) break;
      await sleep(25);
    }

    // Seed a 2 MiB binary chat image directly in A's chat-images + message for on-demand pull benchmark.
    const bigImgBytes = randomBytes(2 * 1024 * 1024);
    Buffer.from("89504e470d0a1a0a0000000d494844520000001000000010", "hex").copy(bigImgBytes, 0);
    const bigImgSha = createHash("sha256").update(bigImgBytes).digest("hex");
    mkdirSync(join(hostADir, "chat-images"), { recursive: true });
    writeFileSync(join(hostADir, "chat-images", bigImgSha), bigImgBytes);
    await appA.mutate((l) => {
      l.data.messages.push({
        id: "bench-big-img-msg",
        threadId: "dm:bench-bot",
        author: { kind: "person", id: "me" },
        kind: "text",
        text: "2MiB image",
        createdAt: Date.now(),
        requestId: "seed-big-img",
        images: [{ id: bigImgSha, name: "big.png", mimeType: "image/png" }],
      });
    });
    await appB.multihost.syncPeerSnapshot(appA.multihost.hostId);

    // Seed 4 MiB workspace payload on mig-bench-bot for migration throughput benchmark.
    const migWs = appA.workspaceOf("mig-bench-bot");
    mkdirSync(migWs, { recursive: true });
    writeFileSync(join(migWs, "dataset-4mb.bin"), randomBytes(4 * 1024 * 1024));

    let bulkTask: Promise<void> | undefined;
    let imagePullMs = 0;
    let migrationMs = 0;
    let migrationBytes = 4 * 1024 * 1024;

    if (params.concurrentBulk) {
      bulkTask = (async () => {
        const imgStart = performance.now();
        await appB.command({
          type: "message.image",
          requestId: "bench-pull-2mb",
          messageId: "bench-big-img-msg",
          imageId: bigImgSha,
          delivery: "file",
        });
        imagePullMs = performance.now() - imgStart;

        const migStart = performance.now();
        await appA.command({
          type: "bot.migrate",
          requestId: "bench-mig-4mb",
          botId: "mig-bench-bot",
          targetHostId: appB.multihost.hostId,
        });
        migrationMs = performance.now() - migStart;
      })();
      await sleep(10);
    }

    const baseMetrics = coord.getMetrics();
    const msgAckLatencies: number[] = [];
    const firstDeltaLatencies: number[] = [];

    for (let i = 0; i < params.messageCount; i += 1) {
      const reqId = `bench-msg-${i}-${randomUUID().slice(0, 6)}`;
      const t0 = performance.now();
      await appB.command({
        type: "message.send",
        requestId: reqId,
        botId: "bench-bot",
        threadId: "dm:bench-bot",
        text: `BENCH_PING_${i}`,
      });
      const ackMs = performance.now() - t0;
      msgAckLatencies.push(ackMs);

      const deltaWaitStart = performance.now();
      while (true) {
        const delta = eventsB.find(
          (e) =>
            (e.type === "thread.delta" && e.threadId === "dm:bench-bot" && e.messages.some((m) => m.text.includes(`BENCH_PING_${i}`) && m.author.kind === "bot")) ||
            (e.type === "snapshot" && e.snapshot.messages.some((m) => m.threadId === "dm:bench-bot" && m.text.includes(`BENCH_PING_${i}`) && m.author.kind === "bot")),
        );
        if (delta) {
          firstDeltaLatencies.push(performance.now() - t0);
          break;
        }
        if (performance.now() - deltaWaitStart > 15_000) break;
        await sleep(5);
      }
    }

    // Measure 3 remote dispatch acks (separating model reply time).
    const dispatchAckLatencies: number[] = [];
    for (let j = 0; j < 3; j += 1) {
      const t0 = performance.now();
      await appB.command({
        type: "rule.upsert",
        requestId: `bench-dispatch-cfg-${j}`,
        rule: { id: `br-${j}`, botId: "bench-bot", name: `Rule ${j}`, match: { keywords: [`kw${j}`] }, assignee: "self", askFirst: false, enabled: true, confirmed: true },
      });
      dispatchAckLatencies.push(performance.now() - t0);
    }

    if (bulkTask) await bulkTask;

    if (!params.concurrentBulk) {
      // Measure standalone image pull + migration in local baseline too so baseline throughput is recorded.
      const imgStart = performance.now();
      await appB.command({
        type: "message.image",
        requestId: "bench-pull-2mb-alone",
        messageId: "bench-big-img-msg",
        imageId: bigImgSha,
        delivery: "file",
      });
      imagePullMs = performance.now() - imgStart;

      const migStart = performance.now();
      await appA.command({
        type: "bot.migrate",
        requestId: "bench-mig-4mb-alone",
        botId: "mig-bench-bot",
        targetHostId: appB.multihost.hostId,
      });
      migrationMs = performance.now() - migStart;
    }

    // Reconnect delta replay benchmark (generate 5 local events on A then sync B with sinceSeq).
    const seqBeforeReplay = (await appA.ledgerSnapshot()).seq;
    for (let r = 0; r < 5; r += 1) {
      await appA.command({
        type: "message.send",
        requestId: `replay-seed-${r}`,
        botId: "bench-bot",
        threadId: "dm:bench-bot",
        text: `REPLAY_MSG_${r}`,
      });
    }
    const replayStart = performance.now();
    const syncedView = await appB.multihost.syncPeerSnapshot(appA.multihost.hostId);
    const replayMs = performance.now() - replayStart;
    const missedOnReplay = [0, 1, 2, 3, 4].filter(
      (r) => !syncedView?.messages.some((m) => m.text.includes(`REPLAY_MSG_${r}`)),
    ).length;
    void seqBeforeReplay;

    const endMetrics = coord.getMetrics();
    return {
      scenario: params.name,
      network: {
        perHopSimulatedRttMs: params.rttMs,
        twoHopRelayRoundTripFloorMs: params.rttMs * 2,
        wanBandwidthBytesPerSec: params.wanBandwidthBytesPerSec,
        wanBandwidthMiBPerSec: Number((params.wanBandwidthBytesPerSec / (1024 * 1024)).toFixed(2)),
        wanBandwidthMbps: Number(((params.wanBandwidthBytesPerSec * 8) / 1_000_000).toFixed(2)),
        clientBulkLimitBytesPerSec: params.bulkMaxBytesPerSec,
        clientBulkLimitMiBPerSec: Number((params.bulkMaxBytesPerSec / (1024 * 1024)).toFixed(2)),
        concurrentBulkTraffic: params.concurrentBulk,
        modelSimulatedReplyMs: modelDelayMs,
      },
      interactiveControl: {
        remoteMessageHostAck: summarizeLatencies(msgAckLatencies),
        remoteCommandHostAck: {
          ...summarizeLatencies(dispatchAckLatencies),
          smallSampleNote: "3 samples (small sample; reference only, p95 equals max)",
        },
        remoteFirstReplyDelta: summarizeLatencies(firstDeltaLatencies),
        reconnectSyncReplayMs: Number(replayMs.toFixed(2)),
        reconnectMissedMessages: missedOnReplay,
      },
      bulkDataPlane: {
        imageStream2MiBMs: Number(imagePullMs.toFixed(2)),
        imageThroughputMiBPerSec: Number(((2 * 1024 * 1024) / (1024 * 1024) / (imagePullMs / 1000)).toFixed(2)),
        migration4MiBMs: Number(migrationMs.toFixed(2)),
        migrationThroughputMiBPerSec: Number((migrationBytes / (1024 * 1024) / (migrationMs / 1000)).toFixed(2)),
        clientRateLimitThrottles: appA.multihost.bulkThrottleCount + appB.multihost.bulkThrottleCount,
        coordinatorBackpressureEvents: endMetrics.bulkThrottleEvents - baseMetrics.bulkThrottleEvents,
      },
      coordinatorResources: {
        measurementScope: "shared_node_process_includes_coordinator_proxy_and_two_test_hosts",
        note: "RSS and CPU are process-wide totals for the single benchmark Node.js process running CoordinatorServer, SimulatedWanProxy, and both in-process test hosts (appA + appB); control/bulk TX bytes and frame deltas are Coordinator-only.",
        peakRssMiB: Number((coord.getPeakRssBytes() / (1024 * 1024)).toFixed(2)),
        cpuUserMs: Number(((endMetrics.cpuUserMicros - baseMetrics.cpuUserMicros) / 1000).toFixed(2)),
        cpuSystemMs: Number(((endMetrics.cpuSystemMicros - baseMetrics.cpuSystemMicros) / 1000).toFixed(2)),
        controlTxBytesDelta: endMetrics.controlTxBytes - baseMetrics.controlTxBytes,
        bulkTxBytesDelta: endMetrics.bulkTxBytes - baseMetrics.bulkTxBytes,
        controlFramesDelta: endMetrics.controlTxFrames - baseMetrics.controlTxFrames,
        bulkFramesDelta: endMetrics.bulkTxFrames - baseMetrics.bulkTxFrames,
      },
    };
  } finally {
    await cleanupTargets.appA?.close().catch(() => {});
    await cleanupTargets.appB?.close().catch(() => {});
    await cleanupTargets.proxy?.close().catch(() => {});
    await cleanupTargets.coord?.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  const outIdx = process.argv.indexOf("--out");
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : undefined;

  const local = await runScenario({
    name: "local_baseline",
    rttMs: 0,
    wanBandwidthBytesPerSec: 0,
    bulkMaxBytesPerSec: 8 * 1024 * 1024,
    concurrentBulk: false,
    messageCount: 15,
  });

  const wanIdle = await runScenario({
    name: "wan_80ms_2mibps_idle",
    rttMs: 80,
    wanBandwidthBytesPerSec: 2 * 1024 * 1024,
    bulkMaxBytesPerSec: 1 * 1024 * 1024,
    concurrentBulk: false,
    messageCount: 15,
  });

  const wanConcurrent = await runScenario({
    name: "wan_80ms_2mibps_concurrent_bulk",
    rttMs: 80,
    wanBandwidthBytesPerSec: 2 * 1024 * 1024,
    bulkMaxBytesPerSec: 1 * 1024 * 1024,
    concurrentBulk: true,
    messageCount: 15,
  });

  const inflationRatio = wanConcurrent.interactiveControl.remoteMessageHostAck.p95Ms /
    Math.max(1, wanIdle.interactiveControl.remoteMessageHostAck.p95Ms);
  const idleMsg = wanIdle.interactiveControl.remoteMessageHostAck;
  const concMsg = wanConcurrent.interactiveControl.remoteMessageHostAck;

  const report = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    scenarios: [local, wanIdle, wanConcurrent],
    conclusion: {
      v1RelayViableForInteractiveChat:
        wanConcurrent.interactiveControl.remoteMessageHostAck.p95Ms < 500 &&
        wanConcurrent.interactiveControl.reconnectMissedMessages === 0,
      controlP95InflationUnderConcurrentBulk: Number(inflationRatio.toFixed(2)),
      recommendation:
        inflationRatio < 2.0 && wanConcurrent.bulkDataPlane.migrationThroughputMiBPerSec >= 0.4
          ? `Dual-lane isolation (/ws/v1/control vs rate-limited /ws/v1/bulk at 1 MiB/s over 2 MiB/s = 16.78 Mbps WAN) keeps host acks near the 160ms two-hop relay floor (80ms per-hop RTT x 2 for B <-> Coordinator <-> A): idle p50=${idleMsg.p50Ms}ms/p95=${idleMsg.p95Ms}ms vs concurrent bulk p50=${concMsg.p50Ms}ms/p95=${concMsg.p95Ms}ms (p95 inflation ${Number(inflationRatio.toFixed(2))}x). v1 Coordinator relay is viable for launch, with Tailscale/LAN direct upgrade recommended only for multi-100 MiB workspace migrations.`
          : "Bulk traffic impacted control plane or throughput saturated; raise direct LAN/Tailscale data path priority before shipping large workspace migrations.",
    },
  };

  assert.equal(local.interactiveControl.reconnectMissedMessages, 0);
  assert.equal(wanIdle.interactiveControl.reconnectMissedMessages, 0);
  assert.equal(wanConcurrent.interactiveControl.reconnectMissedMessages, 0);

  const json = JSON.stringify(report, null, 2);
  if (outPath) {
    writeFileSync(outPath, json + "\n", "utf8");
  }
  console.log(json);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
