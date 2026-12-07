import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startConnectorProcess } from "../src/connectors/support.ts";
import { defaultSettings } from "../src/defaults.ts";
import { PanelHub } from "../src/multihost/panel.ts";
import { guestMayAnswer, guestPrincipal, isExecutorPermissionAttention, isGuestCommand, projectShareHistory } from "../src/multihost/share-access.ts";
import { pathInRoots } from "../src/policy/gate.ts";
import type { Attention, Bot, Message, Report, Snapshot, Work } from "../src/protocol.ts";
import { hashArtifactFile, openArtifactFile, openLocalMessageFile, previewArtifactFile } from "../src/runtime/artifact-files.ts";
import { readHttpText, requestHttp } from "../src/runtime/http.ts";
import { readJson, writePrivateJson } from "../src/runtime/private-json.ts";
import { processStatus, staleProcessLock } from "../src/runtime/process-id.ts";
import {
  answeredVia,
  approvalAuditRecord,
  approvalExecutorMeta,
  approvalRiskAssessment,
  botApprovalPolicy,
  decodeHostMessage,
  panelQuery,
  remoteRequest,
} from "../src/wire.ts";

test("connector environment only inherits baseline variables and explicitly configured values", async t => {
  const key = "DEEPBOT_TEST_PRIVATE_ENV";
  const previous = process.env[key];
  process.env[key] = "synthetic-parent-private-value";
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const child = startConnectorProcess(process.execPath, ["-e", `
    process.stdout.write(JSON.stringify({
      parentVariable: Object.hasOwn(process.env, "${key}"),
      configured: process.env.DEEPBOT_TEST_CONNECTOR_SETTING,
      hasPath: process.env.PATH !== undefined,
    }))
  `], { env: { DEEPBOT_TEST_CONNECTOR_SETTING: "explicit-child-value" } });
  const chunks: Buffer[] = [];
  child.stdout.on("data", chunk => chunks.push(chunk));
  const [code] = await once(child, "close");
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), {
    parentVariable: false,
    configured: "explicit-child-value",
    hasPath: process.env.PATH !== undefined,
  });
});

test("stale process locks keep live or inaccessible processes and freshly written locks", t => {
  let probeError: string | undefined;
  const probe = t.mock.method(process, "kill", () => {
    if (probeError) throw Object.assign(new Error("test probe"), { code: probeError });
    return true;
  });
  const now = Date.now();
  for (const bad of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER]) assert.equal(processStatus(bad), "invalid");
  assert.equal(staleProcessLock(NaN, now), false);
  assert.equal(staleProcessLock(NaN, now - 20_000), true);
  assert.equal(probe.mock.callCount(), 0);
  assert.equal(processStatus(123), "running");
  probeError = "EPERM";
  assert.equal(processStatus(123), "denied");
  assert.equal(staleProcessLock(123, 0), false);
  probeError = "ESRCH";
  assert.equal(staleProcessLock(123, now), true);
});

test("private JSON stays private, survives replacement and cleans a failed write", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deepbot-private-json-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, "config.json");
  writePrivateJson(config, { revision: 1 });
  writePrivateJson(config, { revision: 2 });
  assert.deepEqual(readJson(config), { revision: 2 });
  if (process.platform !== "win32") assert.equal((await stat(config)).mode & 0o777, 0o600);
  const blocked = join(directory, "blocked.json");
  await mkdir(blocked);
  assert.throws(() => writePrivateJson(blocked, { revision: 3 }));
  assert.deepEqual((await readdir(directory)).sort(), ["blocked.json", "config.json"]);
  assert.deepEqual(readJson(config), { revision: 2 });
});

test("a supported file name starting with two dots stays inside its root", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deepbot-file-root-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.equal(await pathInRoots("..draft.txt", directory, [directory]), join(directory, "..draft.txt"));
  await assert.rejects(pathInRoots("../draft.txt", directory, [directory]), /路径不在/);
});

test("Linux file open reports the launcher's result", { skip: process.platform !== "linux" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "deepbot-file-opener-"));
  const previousPath = process.env.PATH;
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  });
  const context = { cwd: directory, roots: [directory], settings: defaultSettings() };
  const path = join(directory, "交付 报告.md");
  const gio = join(directory, "gio");
  const xdg = join(directory, "xdg-open");
  await writeFile(path, "report");
  await writeFile(gio, "#!/bin/sh\nexit 4\n", { mode: 0o700 });
  await writeFile(xdg, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  process.env.PATH = directory;
  await assert.rejects(openArtifactFile(context, path), /系统打开文件失败，请检查默认应用/);

  await writeFile(gio, '#!/bin/sh\nprintf "%s\\n" "$@" > "$2.args"\n');
  await openArtifactFile(context, path);
  assert.equal(await readFile(path + ".args", "utf8"), `open\n${path}\n`);

  const manager = join(directory, "gdbus");
  await writeFile(manager, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  await assert.rejects(openArtifactFile(context, path, undefined, "reveal"), /文件管理器未能显示/);

  const fallback = join(directory, "fallback");
  await mkdir(fallback);
  process.env.PATH = fallback;
  await assert.rejects(openArtifactFile(context, path), /找不到系统文件打开器/);
  await writeFile(join(fallback, "xdg-open"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$1.args"\n', { mode: 0o700 });
  await openArtifactFile(context, path);
  assert.equal(await readFile(path + ".args", "utf8"), `${path}\n`);
});

test("Linux chat archive links open a viewer when Nautilus is the default", { skip: process.platform !== "linux" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "deepbot-archive-viewer-"));
  const previousPath = process.env.PATH;
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  });
  const archive = join(directory, "交付 安装包.tar.gz");
  const log = join(directory, "open.log");
  const gio = join(directory, "gio");
  const nautilus = "org.gnome.Nautilus.desktop";
  const roller = "org.gnome.FileRoller.desktop";
  const setAssociation = (app: string, apps: string[]) => writeFile(gio, `#!/bin/sh
case "$1" in
  info) printf 'standard::content-type: application/x-compressed-tar\\n';;
  mime) printf '%s\\n' 'Default application for application/x-compressed-tar: ${app}' 'Registered applications:' ${apps.map(id => `'\t${id}'`).join(" ")};;
  open) printf 'gio:%s\\n' "$2" >> "${log}";;
  *) exit 2;;
esac
`, { mode: 0o700 });
  await writeFile(archive, "test archive");
  await writeFile(join(directory, "gtk-launch"), `#!/bin/sh
printf 'gtk-launch:%s:%s\\n' "$1" "$2" >> "${log}"
`, { mode: 0o700 });
  process.env.PATH = directory;

  await setAssociation(nautilus, [nautilus, roller]);
  await openLocalMessageFile(archive);
  assert.equal(await readFile(log, "utf8"), `gtk-launch:${roller}:${archive}\n`);
  const context = { cwd: directory, roots: [directory], settings: defaultSettings() };
  await openArtifactFile(context, archive);
  assert.equal(await readFile(log, "utf8"), `gtk-launch:${roller}:${archive}\ngio:${archive}\n`);

  await writeFile(log, "");
  await setAssociation(roller, [nautilus, roller]);
  await openLocalMessageFile(archive);
  assert.equal(await readFile(log, "utf8"), `gio:${archive}\n`);
  await setAssociation(nautilus, [nautilus]);
  await assert.rejects(openLocalMessageFile(archive), /找不到可查看压缩包的归档管理器/);
  assert.equal(await readFile(log, "utf8"), `gio:${archive}\n`);
});

test("Linux Wayland video open avoids broken Totem OpenGL default without mutating global associations", { skip: process.platform !== "linux" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "deepbot-wayland-video-"));
  const previousPath = process.env.PATH;
  const previousWayland = process.env.WAYLAND_DISPLAY;
  const previousSessionType = process.env.XDG_SESSION_TYPE;
  const restoreEnv = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  t.after(async () => {
    restoreEnv("PATH", previousPath);
    restoreEnv("WAYLAND_DISPLAY", previousWayland);
    restoreEnv("XDG_SESSION_TYPE", previousSessionType);
    await rm(directory, { recursive: true, force: true });
  });

  const bin = join(directory, "bin");
  await mkdir(bin);
  const context = { cwd: directory, roots: [directory], settings: defaultSettings() };
  const videoPath = join(directory, "交付 录屏.mp4");
  const mdPath = join(directory, "notes.md");
  const tsPath = join(directory, "clip.ts");
  await writeFile(videoPath, "fake-mp4");
  await writeFile(mdPath, "notes");
  await writeFile(tsPath, "export const x = 1;\n");

  const logFile = join(directory, "calls.log");
  const writeStubs = async (opts: { mime: string; gioMimeOut: string; gtkLaunchExit?: number }) => {
    await writeFile(join(bin, "gio"), `#!/bin/sh
if [ "$1" = "info" ]; then
  printf "attributes:\\n  standard::content-type: %s\\n" "${opts.mime}"
  exit 0
fi
if [ "$1" = "mime" ]; then
  printf '%s\\n' '${opts.gioMimeOut}'
  exit 0
fi
if [ "$1" = "open" ]; then
  printf "gio-open:%s\\n" "$2" >> "${logFile}"
  exit 0
fi
exit 1
`, { mode: 0o700 });
    await writeFile(join(bin, "gtk-launch"), `#!/bin/sh
printf "gtk-launch:%s:%s\\n" "$1" "$2" >> "${logFile}"
exit ${opts.gtkLaunchExit ?? 0}
`, { mode: 0o700 });
    await writeFile(join(bin, "totem"), `#!/bin/sh
printf "totem:%s:%s\\n" "$TOTEM_USE_GST_GTKSINK" "$1" >> "${logFile}"
`, { mode: 0o700 });
  };

  const waitForLogMatch = async (needle: string) => {
    for (let i = 0; i < 50; i++) {
      const content = await readFile(logFile, "utf8").catch(() => "");
      if (content.includes(needle)) return content;
      await delay(20);
    }
    return readFile(logFile, "utf8").catch(() => "");
  };

  process.env.PATH = bin;
  process.env.WAYLAND_DISPLAY = "wayland-test";
  process.env.XDG_SESSION_TYPE = "wayland";

  // 1. Wayland + Totem default + VLC registered -> launches vlc.desktop via gtk-launch, skipping gio open.
  await writeStubs({
    mime: "video/mp4",
    gioMimeOut: [
      "Default application for “video/mp4”: org.gnome.Totem.desktop",
      "Registered applications:",
      "\torg.gnome.Totem.desktop",
      "\tvlc.desktop",
    ].join("\n"),
  });
  await openArtifactFile(context, videoPath);
  assert.equal(await readFile(logFile, "utf8"), `gtk-launch:vlc.desktop:${videoPath}\n`);

  // 2. Wayland + Totem default + only browser alternative -> skips browser and runs totem with software gtksink.
  await writeFile(logFile, "");
  await writeStubs({
    mime: "video/mp4",
    gioMimeOut: [
      "Default application for ?video/mp4?: org.gnome.Totem.desktop",
      "Registered applications:",
      "\torg.gnome.Totem.desktop",
      "\tfirefox_firefox.desktop",
    ].join("\n"),
  });
  await openArtifactFile(context, videoPath);
  const totemFallbackLog = await waitForLogMatch("totem:");
  assert.equal(totemFallbackLog, `totem:1:${videoPath}\n`);

  // 3. Wayland + gtk-launch fails -> falls back to totem with TOTEM_USE_GST_GTKSINK=1.
  await writeFile(logFile, "");
  await writeStubs({
    mime: "video/mp4",
    gtkLaunchExit: 1,
    gioMimeOut: [
      "Default application for “video/mp4”: org.gnome.Totem.desktop",
      "Registered applications:",
      "\torg.gnome.Totem.desktop",
      "\tvlc.desktop",
    ].join("\n"),
  });
  await openArtifactFile(context, videoPath);
  const launchFailLog = await waitForLogMatch("totem:");
  assert.equal(launchFailLog, `gtk-launch:vlc.desktop:${videoPath}\ntotem:1:${videoPath}\n`);

  // 4. Wayland + non-Totem user default -> preserves user choice via gio open.
  await writeFile(logFile, "");
  await writeStubs({
    mime: "video/mp4",
    gioMimeOut: [
      "Default application for “video/mp4”: vlc.desktop",
      "Registered applications:",
      "\tvlc.desktop",
      "\torg.gnome.Totem.desktop",
    ].join("\n"),
  });
  await openArtifactFile(context, videoPath);
  assert.equal(await readFile(logFile, "utf8"), `gio-open:${videoPath}\n`);

  // 5. Wayland + non-video files (.md, .ts) or misnamed video -> preserves gio open.
  await writeFile(logFile, "");
  await writeStubs({
    mime: "text/plain",
    gioMimeOut: "Default application for “text/plain”: org.gnome.Totem.desktop\n",
  });
  await openArtifactFile(context, mdPath);
  await openArtifactFile(context, tsPath);
  await openArtifactFile(context, videoPath);
  assert.equal(
    await readFile(logFile, "utf8"),
    `gio-open:${mdPath}\ngio-open:${tsPath}\ngio-open:${videoPath}\n`,
  );

  // 6. X11 session -> preserves gio open even when Totem is the default video player.
  await writeFile(logFile, "");
  delete process.env.WAYLAND_DISPLAY;
  process.env.XDG_SESSION_TYPE = "x11";
  await writeStubs({
    mime: "video/mp4",
    gioMimeOut: [
      "Default application for “video/mp4”: org.gnome.Totem.desktop",
      "Registered applications:",
      "\torg.gnome.Totem.desktop",
      "\tvlc.desktop",
    ].join("\n"),
  });
  await openArtifactFile(context, videoPath);
  assert.equal(await readFile(logFile, "utf8"), `gio-open:${videoPath}\n`);
});

test("file previews preserve UTF-8 and distinguish truncation from invalid text", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deepbot-text-preview-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const context = { cwd: directory, roots: [directory], settings: defaultSettings() };
  const path = join(directory, "sample.txt");
  await writeFile(path, "\ufeff文\nline");
  assert.deepEqual(await previewArtifactFile(context, path), { kind: "text", text: "文\nline", truncated: false });

  const prefix = Buffer.alloc(256 * 1024 - 1, "x");
  await writeFile(path, Buffer.concat([prefix, Buffer.from("文\n")]));
  const truncated = await previewArtifactFile(context, path);
  assert.ok(truncated.kind === "text" && truncated.truncated);
  assert.equal(truncated.text, prefix.toString());

  for (const bytes of [Buffer.from([0xe6, 0x96]), Buffer.from("x\0y")]) {
    await writeFile(path, bytes);
    await assert.rejects(previewArtifactFile(context, path), /不支持内置预览/);
  }
});

test("file previews determine image type from content", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deepbot-image-preview-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const context = { cwd: directory, roots: [directory], settings: defaultSettings() };
  const path = join(directory, "sample.txt");
  for (const [mime, bytes] of [
    ["image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ["image/webp", Buffer.from("RIFFxxxxWEBP")],
  ] as const) {
    await writeFile(path, bytes);
    assert.deepEqual(await previewArtifactFile(context, path), {
      kind: "image", image: `data:${mime};base64,${bytes.toString("base64")}`,
    });
  }
  await writeFile(path, "RIFFxxxxWAVE");
  assert.deepEqual(await previewArtifactFile(context, path), { kind: "text", text: "RIFFxxxxWAVE", truncated: false });
});

test("artifact hashing supports large files without reading them all into memory", async t => {
  const directory = await mkdtemp(join(tmpdir(), "deepbot-large-artifact-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "sample.bin");
  await writeFile(path, "");
  const zeros = Buffer.alloc(1024 * 1024);
  await truncate(path, 40 * zeros.length);
  const expected = createHash("sha256");
  for (let i = 0; i < 40; i++) expected.update(zeros);
  const actual = await hashArtifactFile({ cwd: directory, roots: [directory], settings: defaultSettings() }, path);
  assert.equal(actual.hash, expected.digest("hex"));
});

test("HTTP requests preserve failure responses and enforce redirect, timeout and response size limits", async t => {
  let redirected = false;
  const server = createServer((request, response) => {
    switch (request.url) {
      case "/redirect":
        response.writeHead(302, { Location: "/target" }).end();
        break;
      case "/target":
        redirected = true;
        response.end();
        break;
      case "/large":
        response.end("字".repeat(10));
        break;
      case "/stall":
        break;
      default:
        response.writeHead(503).end("稍后再试");
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const failed = await requestHttp(base, {});
  assert.equal(failed.status, 503);
  assert.equal(await readHttpText(failed, 64, "响应太大"), "稍后再试");
  await assert.rejects(requestHttp(base + "/redirect", {}));
  assert.equal(redirected, false);
  await assert.rejects(readHttpText(await requestHttp(base + "/large", {}), 12, "响应太大"), /响应太大/);
  await assert.rejects(requestHttp(base + "/stall", {}, 100), { name: "TimeoutError" });
});

test("wire guards validate executor approval protocol types, bot.approval-policy.set, RemoteRequest extensions, and AttentionAnswerSource branches", () => {
  const executor = { kind: "herdr", assignee: "herdr", label: "Herdr · Claude Code", terminal: "t7", where: "main", agent: "claude" } as const;
  const risk = { level: "low", category: "read_inspect", parseConfidence: "high", reasons: ["只读检查"], hardBlocked: false } as const;
  const policy = {
    mode: "custom",
    allowCategories: { readInspect: true, testLintBuild: true, workspaceEdit: false },
    customAllowCommandPrefixes: ["just check"],
    allowHerdrAutoApprove: true,
    llmAssistLowRisk: false,
    maxAutoApprovalsPerWork: 20,
    updatedAt: 1700000000000,
  } as const;

  assert.equal(approvalExecutorMeta(executor), true);
  assert.equal(approvalExecutorMeta({ ...executor, kind: "invalid" }), false);

  assert.equal(approvalRiskAssessment(risk), true);
  assert.equal(approvalRiskAssessment({ ...risk, level: "extreme" }), false);
  assert.equal(approvalRiskAssessment({ ...risk, parseConfidence: "medium" }), false);

  assert.equal(botApprovalPolicy(policy), true);
  assert.equal(botApprovalPolicy({ mode: "manual" }), true);
  assert.equal(botApprovalPolicy({ mode: "yolo" }), false);
  assert.equal(botApprovalPolicy({ mode: "custom", allowCategories: { readInspect: true } }), false);

  assert.equal(
    approvalAuditRecord({
      id: "aud-1",
      botId: "bot-1",
      workId: "w-1",
      assignmentId: "a-1",
      reportId: "r-1",
      executor,
      action: { kind: "command", description: "执行命令", content: "git status" },
      risk,
      decision: "approve",
      outcome: "approved",
      actor: { kind: "bot_policy", ruleId: "builtin:read_inspect" },
      deliveryMeta: { keys: ["1"], terminal: "t7" },
      createdAt: 1700000000000,
      settledAt: 1700000001000,
    }),
    true,
  );
  assert.equal(
    approvalAuditRecord({
      id: "aud-bad",
      botId: "bot-1",
      workId: "w-1",
      assignmentId: "a-1",
      reportId: "r-1",
      executor,
      action: { kind: "command", description: "执行命令" },
      risk,
      decision: "approve",
      outcome: "bogus_outcome",
      actor: { kind: "owner_card" },
      createdAt: 1700000000000,
    }),
    false,
  );

  assert.equal(
    remoteRequest({ kind: "approval", options: ["批准", "拒绝"], executor, risk, screenExcerpt: "Do you want to proceed?", singleShotOnly: true }),
    true,
  );
  assert.equal(remoteRequest({ kind: "approval", options: ["批准", "拒绝"], singleShotOnly: false }), false);
  assert.equal(remoteRequest({ kind: "external", executor, reason: "请在 Herdr 完成登录" }), true);
  assert.equal(remoteRequest({ kind: "question", questions: [], executor }), true);

  assert.equal(answeredVia({ kind: "bot_policy", ruleId: "builtin:read_inspect", riskLevel: "low" }), true);
  assert.equal(answeredVia({ kind: "herdr" }), true);
  assert.equal(answeredVia({ kind: "bot_policy", ruleId: "builtin:read_inspect", riskLevel: "bogus" }), false);

  assert.equal(panelQuery({ watch: "watch-1234", topic: "approvals" }), true);

  const setCmd = decodeHostMessage({ type: "bot.approval-policy.set", requestId: "req-1", botId: "b1", policy });
  assert.equal(setCmd.type, "bot.approval-policy.set");
  const resetCmd = decodeHostMessage({ type: "bot.approval-policy.set", requestId: "req-2", botId: "b1", policy: null });
  assert.equal(resetCmd.type, "bot.approval-policy.set");
  assert.throws(() => decodeHostMessage({ type: "bot.approval-policy.set", requestId: "req-3", botId: "b1", policy: { mode: "bad" } }));

  const upsertCmd = decodeHostMessage({ type: "bot.upsert", requestId: "req-4", bot: { id: "b1", name: "Bot", approvalPolicy: policy } });
  assert.equal(upsertCmd.type, "bot.upsert");
  const upsertReset = decodeHostMessage({ type: "bot.upsert", requestId: "req-5", bot: { id: "b1", name: "Bot", approvalPolicy: null } });
  assert.equal(upsertReset.type, "bot.upsert");

  assert.equal(isGuestCommand({ type: "bot.approval-policy.set" }), false);
});

test("shared collaborator boundaries: answerable cards project for shared bot while external/other-bot/ownership commands and panel approvals stay owner-only", async () => {
  for (const ownerCmd of ["bot.delete", "bot.upsert", "bot.approval-policy.set", "bot.skill.set", "share.create", "settings.update"]) {
    assert.equal(isGuestCommand({ type: ownerCmd }), false, ownerCmd);
  }
  for (const guestCmd of ["message.history", "message.send", "message.send-images", "message.send-files", "attention.reply"]) {
    assert.equal(isGuestCommand({ type: guestCmd }), true, guestCmd);
  }

  const principal = guestPrincipal(
    {
      grantId: "g-1",
      ownerAccountId: "owner-1",
      guestAccountId: "guest-1",
      ownerName: "Owner",
      guestName: "Guest",
      botId: "bot-1",
      botName: "Bot One",
      scope: "chat",
      createdAt: 1000,
    },
    () => true,
  );

  const herdrApproval: Attention = {
    id: "report-attention:herdr-1",
    botId: "bot-1",
    threadId: "dm:bot-1",
    workId: "w-1",
    assignmentId: "a-1",
    kind: "approval",
    question: "Herdr · Claude Code 请求执行命令：git status",
    options: ["批准", "拒绝"],
    state: "open",
    action: { kind: "command", description: "执行命令", content: "git status" },
    remoteRequest: {
      kind: "approval",
      options: ["批准", "拒绝"],
      executor: { kind: "herdr", assignee: "herdr", label: "Herdr · Claude Code", terminal: "t7", agent: "claude" },
      risk: { level: "low", category: "read_inspect", parseConfidence: "high", reasons: ["只读检查"], hardBlocked: false },
      singleShotOnly: true,
    },
    createdAt: 2000,
    requestedBy: "acct:guest-1",
    requestedByName: "Guest",
  };

  const t3Approval: Attention = {
    id: "report-attention:t3-1",
    botId: "bot-1",
    threadId: "dm:bot-1",
    workId: "w-1",
    assignmentId: "a-1",
    kind: "approval",
    question: "T3 Code 请求修改文件 src/app.ts",
    options: ["批准", "拒绝"],
    state: "open",
    remoteRequest: {
      kind: "approval",
      options: ["批准", "拒绝"],
      executor: { kind: "t3", assignee: "t3code", label: "T3 Code" },
    },
    createdAt: 2001,
    requestedBy: "me",
  };

  const normalDecision: Attention = {
    id: "dec-1",
    botId: "bot-1",
    threadId: "dm:bot-1",
    kind: "decision",
    question: "请选择方案 A 或 B",
    options: ["A", "B"],
    state: "open",
    createdAt: 2002,
    requestedBy: "me",
  };

  const ruleCard: Attention = {
    id: "rule-1",
    botId: "bot-1",
    threadId: "dm:bot-1",
    kind: "rule",
    question: "确认新规矩：代码任务交给后端",
    options: ["确认", "取消"],
    state: "open",
    createdAt: 2003,
    requestedBy: "me",
    rule: { id: "r-1", botId: "bot-1", name: "后端规矩", match: { keywords: ["代码"] }, assignee: "self", askFirst: false, enabled: false, confirmed: false },
  };

  const externalCard: Attention = {
    id: "ext-1",
    botId: "bot-1",
    threadId: "dm:bot-1",
    workId: "w-1",
    assignmentId: "a-1",
    kind: "external",
    question: "SECRET_EXTERNAL_LOGIN_TOKEN 请在宿主电脑完成登录",
    options: ["已在对方那边确认"],
    state: "open",
    remoteRequest: { kind: "external" },
    createdAt: 2004,
    requestedBy: "me",
  };

  const otherBotCard: Attention = {
    id: "other-bot-1",
    botId: "bot-2",
    threadId: "dm:bot-2",
    kind: "decision",
    question: "OTHER_BOT_SECRET_QUESTION",
    options: ["是", "否"],
    state: "open",
    createdAt: 2005,
    requestedBy: "me",
  };

  assert.equal(isExecutorPermissionAttention(herdrApproval), true);
  assert.equal(isExecutorPermissionAttention(t3Approval), true);
  assert.equal(isExecutorPermissionAttention(normalDecision), false);

  assert.equal(guestMayAnswer(principal, herdrApproval), true);
  assert.equal(guestMayAnswer(principal, t3Approval), true);
  assert.equal(guestMayAnswer(principal, normalDecision), true);
  assert.equal(guestMayAnswer(principal, ruleCard), true);
  assert.equal(guestMayAnswer(principal, externalCard), false);
  assert.equal(guestMayAnswer(principal, otherBotCard), false);
  assert.equal(guestMayAnswer({ ...principal, active: () => false }, normalDecision), false);

  const messages: Message[] = [
    {
      id: "m-ask-herdr",
      threadId: "dm:bot-1",
      author: { kind: "bot", id: "bot-1" },
      kind: "ask",
      text: herdrApproval.question,
      createdAt: 2000,
      requestId: `ask:${herdrApproval.id}`,
      attentionId: herdrApproval.id,
    },
    {
      id: "m-ask-ext",
      threadId: "dm:bot-1",
      author: { kind: "bot", id: "bot-1" },
      kind: "ask",
      text: externalCard.question,
      createdAt: 2004,
      requestId: `ask:${externalCard.id}`,
      attentionId: externalCard.id,
    },
  ];

  const projected = projectShareHistory(principal, messages, [herdrApproval, t3Approval, normalDecision, ruleCard, externalCard, otherBotCard]);
  assert.deepEqual(projected.attentions.map(a => a.id), [herdrApproval.id, t3Approval.id, normalDecision.id, ruleCard.id]);
  assert.ok(projected.attentions.every(a => a.viewerMayAnswer === true && a.workId === undefined && a.assignmentId === undefined));
  assert.deepEqual(projected.attentionPlaceholders.map(p => p.id), [externalCard.id]);
  const serialized = JSON.stringify(projected);
  assert.equal(serialized.includes("SECRET_EXTERNAL_LOGIN_TOKEN"), false);
  assert.equal(serialized.includes("OTHER_BOT_SECRET_QUESTION"), false);

  // Panel G3: topic="approvals" is owner-only, configuration hides approvalPolicy, work hides approvalAudit reports
  const bot: Bot = {
    id: "bot-1",
    threadId: "dm:bot-1",
    name: "Bot One",
    shape: "flower",
    color: "#F4B860",
    instructions: "hi",
    modelConfigId: "m1",
    folders: [],
    workspace: "/tmp/ws",
    homeHostId: "host-1",
    ownerEpoch: 1,
    placement: "active",
    ownershipStatus: "active",
    approvalPolicy: {
      mode: "custom",
      customAllowCommandPrefixes: ["just check"],
      allowCategories: { readInspect: true, testLintBuild: true, workspaceEdit: true },
    },
  };
  const work: Work = {
    id: "w-1",
    ownerBotId: "bot-1",
    threadId: "dm:bot-1",
    title: "测试事项",
    goal: "测试目标",
    criteria: [],
    scope: "/tmp/ws",
    state: "open",
    phase: "running",
    revision: 1,
    assignmentId: "a-1",
    artifactIds: [],
    progress: "进行中",
    createdAt: 1000,
    updatedAt: 2000,
    reviewAttempts: 0,
    sourceMessageIds: [],
    cwd: "/tmp/ws",
  };
  const snapshot: Snapshot = {
    modelConfigs: [{ id: "m1", name: "M1", provider: "p", model: "m", api: "openai-responses", baseUrl: "", apiKeyEnv: "", useCodexAuth: false, hasApiKey: true }],
    defaultModelConfigId: "m1",
    bots: [bot],
    threads: [{ id: "dm:bot-1", kind: "dm", members: [{ kind: "person", id: "me" }, { kind: "bot", id: "bot-1" }], conversationId: "1" }],
    messages: [],
    works: [work],
    assignments: [{ id: "a-1", workId: "w-1", assignee: "herdr", brief: {} as Snapshot["assignments"][number]["brief"], state: "running", attempt: 1, inputIds: [], createdAt: 1000 }],
    attentions: [],
    artifacts: [],
    rules: [],
    routines: [],
    memories: [],
    settings: defaultSettings(),
    connectors: [],
    sharedFolder: "/tmp/shared",
    typing: {},
    errors: {},
  };
  const reports: Report[] = [
    {
      id: "r-audit",
      assignmentId: "a-1",
      kind: "ready",
      text: "PRIVATE_AUDIT_COMMAND git status",
      approvalAudit: {
        id: "aud-1",
        botId: "bot-1",
        workId: "w-1",
        assignmentId: "a-1",
        reportId: "r-audit",
        executor: { kind: "herdr", assignee: "herdr", label: "Herdr" },
        action: { kind: "command", description: "执行命令", content: "git status" },
        risk: { level: "low", category: "read_inspect", parseConfidence: "high", reasons: [], hardBlocked: false },
        decision: "approve",
        outcome: "approved",
        actor: { kind: "bot_policy", ruleId: "builtin:read_inspect" },
        createdAt: 1500,
      },
      createdAt: 1500,
    },
  ];
  const bridge = {
    readPanelState: async () => snapshot,
    readPanelReports: async () => reports,
    readLocalState: async () => ({ snapshot, seq: 1, localBootstrapped: true, knownRemoteBotIds: [] }),
    readLocalArtifactPreview: async () => { throw new Error("unused"); },
  };
  const hub = new PanelHub();

  await assert.rejects(
    hub.read(bridge, "guest-1", "host-1", "Host", "bot-1", 1, { watch: "watch-guest-1", topic: "approvals" }, {
      kind: "guest",
      active: () => true,
      assertOwner: () => {},
    }),
    (err: unknown) => err instanceof Error && "code" in err && (err as { code?: string }).code === "SHARE_OWNER_ONLY",
  );

  const ownerApprovals = await hub.read(bridge, "owner-1", "host-1", "Host", "bot-1", 1, { watch: "watch-owner-1", topic: "approvals" }, {
    kind: "account",
    active: () => true,
    fileRefs: true,
  });
  assert.deepEqual(ownerApprovals, { version: "item", reset: true, sections: [] });

  const guestConfig = await hub.read(bridge, "guest-1", "host-1", "Host", "bot-1", 1, { watch: "watch-guest-2", topic: "configuration" }, {
    kind: "guest",
    active: () => true,
    assertOwner: () => {},
  });
  assert.equal(JSON.stringify(guestConfig).includes("just check"), false);
  assert.equal(JSON.stringify(guestConfig).includes("custom"), false);

  const guestWork = await hub.read(bridge, "guest-1", "host-1", "Host", "bot-1", 1, { watch: "watch-guest-3", topic: "work", item: "w-1" }, {
    kind: "guest",
    active: () => true,
    assertOwner: () => {},
  });
  assert.equal(JSON.stringify(guestWork).includes("PRIVATE_AUDIT_COMMAND"), false);

  // Panel G3: herdrPermission reports are also hidden from shared guests
  const herdrPermReports: Report[] = [
    ...reports,
    {
      id: "r-herdr-perm",
      assignmentId: "a-1",
      kind: "ready",
      text: "PRIVATE_HERDR_PERMISSION_PROMPT",
      herdrPermission: { terminal: "t9", agent: "claude", where: "deepbot / 任务" },
      createdAt: 1600,
    },
  ];
  const herdrBridge = { ...bridge, readPanelReports: async () => herdrPermReports };
  const guestWorkWithHerdrPerm = await hub.read(herdrBridge, "guest-1", "host-1", "Host", "bot-1", 1, { watch: "watch-guest-4", topic: "work", item: "w-1" }, {
    kind: "guest",
    active: () => true,
    assertOwner: () => {},
  });
  assert.equal(JSON.stringify(guestWorkWithHerdrPerm).includes("PRIVATE_HERDR_PERMISSION_PROMPT"), false);
});

test("Permissions.herdrBotApproval wire boundary accepts legacy 4-field and boolean values, rejects non-boolean", () => {
  const legacy4 = decodeHostMessage({
    type: "settings.update",
    requestId: "perm-legacy-4",
    settings: {
      permissions: { files: true, browser: true, confirmPublish: true, deleteFiles: false },
    },
  });
  assert.equal(legacy4.type, "settings.update");
  assert.equal(legacy4.settings.permissions?.herdrBotApproval, undefined);

  const enabled = decodeHostMessage({
    type: "settings.update",
    requestId: "perm-herdr-true",
    settings: {
      permissions: { files: true, browser: true, confirmPublish: true, deleteFiles: false, herdrBotApproval: true },
    },
  });
  assert.equal(enabled.type, "settings.update");
  assert.equal(enabled.settings.permissions?.herdrBotApproval, true);

  const disabled = decodeHostMessage({
    type: "settings.update",
    requestId: "perm-herdr-false",
    settings: {
      permissions: { files: true, browser: true, confirmPublish: true, deleteFiles: false, herdrBotApproval: false },
    },
  });
  assert.equal(disabled.type, "settings.update");
  assert.equal(disabled.settings.permissions?.herdrBotApproval, false);

  for (const bad of ["true", 1, null, {}]) {
    assert.throws(
      () =>
        decodeHostMessage({
          type: "settings.update",
          requestId: "perm-herdr-bad",
          settings: {
            permissions: { files: true, browser: true, confirmPublish: true, deleteFiles: false, herdrBotApproval: bad },
          },
        }),
      /无效/,
    );
  }
});
