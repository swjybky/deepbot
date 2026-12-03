import { createHash } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { AuthService } from "./auth.ts";
import { CoordinatorDb } from "./db.ts";
import { CoordinatorServer } from "./server.ts";

const COORDINATOR_TABLES = [
  "accounts",
  "invites",
  "devices",
  "device_sessions",
  "bot_leases",
  "migrations",
  "auth_challenges",
  "bot_share_invites",
  "bot_share_grants",
] as const;

type DbInspection = {
  integrity: string;
  foreignKeyErrors: number;
  journalMode: string;
  missingTables: string[];
  counts: Record<string, number>;
};

function argValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  return undefined;
}

function hasFlag(args: readonly string[], name: string): boolean {
  return args.includes(name);
}

function printHelp() {
  console.log(`@deepbot/coordinator CLI

用法：node src/cli.ts <子命令> [选项]

子命令：
  serve         启动 HTTP/WSS 协调服务
                  --db <sqlite路径> --host <地址> --port <端口> --single-account <1|0>
  provision     预置唯一/指定账号（支持安全 stdin 录入）
                  --email <邮箱> [--password <口令> | --password-stdin] [--db <sqlite路径>]
  create-invite 签发一次性注册邀请码
                  [--email <邮箱>] [--ttl-hours <小时, 默认24>] [--db <sqlite路径>]
  backup        对 SQLite 执行一致性在线备份并校验 integrity 与 SHA-256
                  --db <sqlite路径> --out <备份文件路径>
  verify-db     以只读方式核验 SQLite 完整性、外键与元数据表结构
                  --db <sqlite路径>
  healthcheck   探测协调服务 /health 状态（可选核验发布版本号）
                  [--url <完整URL> | --host <地址> --port <端口>] [--timeout-ms <毫秒>] [--expect-release <版本>]
  help          显示本帮助信息`);
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function inspectDb(db: DatabaseSync): DbInspection {
  const integrityRows = db.prepare("PRAGMA integrity_check;").all() as Array<{ integrity_check?: unknown }>;
  const integrity =
    integrityRows.length === 1 && integrityRows[0]?.integrity_check === "ok"
      ? "ok"
      : integrityRows.map((row) => String(row.integrity_check ?? "")).join("; ") || "unknown";

  const fkRows = db.prepare("PRAGMA foreign_key_check;").all();
  const foreignKeyErrors = fkRows.length;

  const journalRow = db.prepare("PRAGMA journal_mode;").get() as { journal_mode?: unknown } | undefined;
  const journalMode = typeof journalRow?.journal_mode === "string" ? journalRow.journal_mode : "unknown";

  const tableRows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%';")
    .all() as Array<{ name?: unknown }>;
  const presentTables = new Set(tableRows.map((row) => String(row.name ?? "")));
  const missingTables = COORDINATOR_TABLES.filter((table) => !presentTables.has(table));

  const counts: Record<string, number> = {};
  for (const table of COORDINATOR_TABLES) {
    if (!presentTables.has(table)) continue;
    const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table};`).get() as { cnt?: unknown } | undefined;
    counts[table] = Number(row?.cnt ?? 0);
  }

  return { integrity, foreignKeyErrors, journalMode, missingTables, counts };
}

function buildHealthUrl(args: readonly string[]): URL {
  const explicitUrl = argValue(args, "--url");
  if (explicitUrl) {
    const parsed = new URL(explicitUrl);
    if (!parsed.pathname || parsed.pathname === "/") {
      parsed.pathname = "/health";
    }
    return parsed;
  }
  const rawHost = (argValue(args, "--host") ?? process.env.DEEPBOT_COORDINATOR_HOST ?? "127.0.0.1").trim();
  const rawPort = argValue(args, "--port") ?? process.env.DEEPBOT_COORDINATOR_PORT ?? "8787";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`无效端口号：${rawPort}`);
  }
  let connectHost = rawHost || "127.0.0.1";
  if (connectHost === "0.0.0.0" || connectHost === "*") {
    connectHost = "127.0.0.1";
  } else if (connectHost === "::" || connectHost === "[::]") {
    connectHost = "[::1]";
  } else if (connectHost.includes(":") && !connectHost.startsWith("[")) {
    connectHost = `[${connectHost}]`;
  }
  return new URL(`http://${connectHost}:${port}/health`);
}

function assertExistingDbFile(dbPath: string): void {
  if (!existsSync(dbPath)) {
    throw new Error(`数据库文件不存在：${dbPath}`);
  }
  if (!statSync(dbPath).isFile()) {
    throw new Error(`数据库路径不是普通文件：${dbPath}`);
  }
}

async function handleBackup(dbPath: string, args: readonly string[]): Promise<void> {
  const rawOut = argValue(args, "--out");
  if (!rawOut) {
    throw new Error("用法：node src/cli.ts backup --db <sqlite路径> --out <备份文件路径>");
  }
  assertExistingDbFile(dbPath);
  const outPath = resolve(rawOut);
  mkdirSync(dirname(outPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${outPath}.tmp.${process.pid}.${Date.now()}`;

  try {
    let pages = 0;
    const sourceDb = new DatabaseSync(dbPath);
    try {
      sourceDb.exec("PRAGMA busy_timeout = 5000;");
      pages = await backup(sourceDb, tmpPath);
    } finally {
      sourceDb.close();
    }

    chmodSync(tmpPath, 0o600);

    let info: DbInspection;
    const verifyDb = new DatabaseSync(tmpPath, { readOnly: true });
    try {
      info = inspectDb(verifyDb);
    } finally {
      verifyDb.close();
    }

    if (info.integrity !== "ok") {
      throw new Error(`备份完整性校验失败：${info.integrity}`);
    }
    if (info.foreignKeyErrors !== 0) {
      throw new Error(`备份外键校验失败：发现 ${info.foreignKeyErrors} 条异常`);
    }

    const sha256 = await sha256File(tmpPath);
    const sizeBytes = statSync(tmpPath).size;
    renameSync(tmpPath, outPath);

    console.log(
      JSON.stringify({
        ok: true,
        dbPath,
        backupPath: outPath,
        pages,
        sizeBytes,
        sha256,
        integrity: info.integrity,
        foreignKeyErrors: info.foreignKeyErrors,
        counts: info.counts,
        createdAt: Date.now(),
      }),
    );
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

function handleVerifyDb(dbPath: string): void {
  if (!existsSync(dbPath) || !statSync(dbPath).isFile()) {
    console.error(
      JSON.stringify({
        ok: false,
        code: "DB_NOT_FOUND",
        dbPath,
        message: `数据库文件不存在：${dbPath}`,
      }),
    );
    process.exit(1);
  }

  const sizeBytes = statSync(dbPath).size;
  let db: DatabaseSync | undefined;
  try {
    try {
      db = new DatabaseSync(dbPath);
      db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;");
    } catch {
      db?.close();
      db = new DatabaseSync(dbPath, { readOnly: true });
    }
    const info = inspectDb(db);
    const ok = info.integrity === "ok" && info.foreignKeyErrors === 0 && info.missingTables.length === 0;
    const report = {
      ok,
      dbPath,
      sizeBytes,
      journalMode: info.journalMode,
      integrity: info.integrity,
      foreignKeyErrors: info.foreignKeyErrors,
      missingTables: info.missingTables,
      counts: info.counts,
    };
    if (ok) {
      console.log(JSON.stringify(report));
    } else {
      console.error(JSON.stringify(report));
      process.exit(1);
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        ok: false,
        code: "DB_VERIFY_FAILED",
        dbPath,
        sizeBytes,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exit(1);
  } finally {
    db?.close();
  }
}

async function handleHealthcheck(args: readonly string[]): Promise<void> {
  const url = buildHealthUrl(args);
  const rawTimeout = argValue(args, "--timeout-ms") ?? "3000";
  const timeoutMs = Number(rawTimeout);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`无效超时时间：${rawTimeout}`);
  }
  const expectRelease = argValue(args, "--expect-release")?.trim();

  let response: Response;
  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json" },
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        ok: false,
        code: "HEALTH_UNREACHABLE",
        url: url.toString(),
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exit(1);
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    console.error(
      JSON.stringify({
        ok: false,
        code: "HEALTH_INVALID_JSON",
        url: url.toString(),
        status: response.status,
        message: "健康检查接口返回非 JSON 响应",
      }),
    );
    process.exit(1);
  }

  const health =
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  const baseValid =
    response.status === 200 &&
    health !== undefined &&
    health.ok === true &&
    health.status === "ok" &&
    typeof health.version === "number";

  if (!baseValid) {
    console.error(
      JSON.stringify({
        ok: false,
        code: "HEALTH_UNHEALTHY",
        url: url.toString(),
        status: response.status,
        health: parsed,
      }),
    );
    process.exit(1);
  }

  if (expectRelease && health.releaseVersion !== expectRelease) {
    console.error(
      JSON.stringify({
        ok: false,
        code: "RELEASE_VERSION_MISMATCH",
        url: url.toString(),
        status: response.status,
        expectedRelease: expectRelease,
        actualRelease: health.releaseVersion ?? null,
        health,
      }),
    );
    process.exit(1);
  }

  console.log(JSON.stringify({ ok: true, url: url.toString(), status: response.status, health }));
}

async function main() {
  const args = process.argv.slice(2);
  const subcommand = args[0] ?? "serve";
  if (subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    printHelp();
    return;
  }

  const dbPath = resolve(argValue(args, "--db") ?? process.env.DEEPBOT_COORDINATOR_DB ?? "./coordinator.sqlite");
  const singleAccount = (argValue(args, "--single-account") ?? process.env.DEEPBOT_COORDINATOR_SINGLE_ACCOUNT ?? "1") !== "0";

  if (subcommand === "provision") {
    const email = argValue(args, "--email");
    const passwordFlag = argValue(args, "--password");
    const passwordStdin = hasFlag(args, "--password-stdin");
    if (passwordStdin && passwordFlag !== undefined) {
      throw new Error("不能同时指定 --password 与 --password-stdin");
    }
    const password = passwordStdin
      ? readFileSync(0, "utf8").replace(/\r?\n$/, "")
      : (passwordFlag ?? process.env.DEEPBOT_COORDINATOR_PASSWORD);
    if (!email || !password) {
      throw new Error(
        "用法：node src/cli.ts provision --email <邮箱> [--password <口令> | --password-stdin] [--db <sqlite路径>]",
      );
    }
    const db = new CoordinatorDb(dbPath);
    try {
      const auth = new AuthService(db, { singleAccount });
      const created = auth.provisionAccount(email, password);
      console.log(JSON.stringify({ ok: true, ...created, dbPath }));
    } finally {
      db.close();
    }
    return;
  }

  if (subcommand === "create-invite") {
    const email = argValue(args, "--email");
    const ttlHours = Number(argValue(args, "--ttl-hours") ?? "24");
    const db = new CoordinatorDb(dbPath);
    try {
      const auth = new AuthService(db, { singleAccount });
      const invite = auth.createInvite({
        ...(email ? { email } : {}),
        ...(Number.isFinite(ttlHours) ? { ttlMs: ttlHours * 3600_000 } : {}),
      });
      console.log(JSON.stringify({ ok: true, ...invite, dbPath }));
    } finally {
      db.close();
    }
    return;
  }

  if (subcommand === "backup") {
    await handleBackup(dbPath, args);
    return;
  }

  if (subcommand === "verify-db") {
    handleVerifyDb(dbPath);
    return;
  }

  if (subcommand === "healthcheck") {
    await handleHealthcheck(args);
    return;
  }

  if (subcommand === "serve") {
    const host = argValue(args, "--host") ?? process.env.DEEPBOT_COORDINATOR_HOST ?? "127.0.0.1";
    const port = Number(argValue(args, "--port") ?? process.env.DEEPBOT_COORDINATOR_PORT ?? "8787");
    const server = new CoordinatorServer({ dbPath, host, port, singleAccount });
    const listening = await server.start();
    const releaseVersion = process.env.DEEPBOT_COORDINATOR_RELEASE_VERSION?.trim();
    console.log(
      JSON.stringify({
        ok: true,
        status: "listening",
        ...listening,
        dbPath,
        singleAccount,
        ...(releaseVersion ? { releaseVersion } : {}),
      }),
    );
    const shutdown = async () => {
      await server.close();
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    return;
  }

  throw new Error(`未知子命令：${subcommand}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
