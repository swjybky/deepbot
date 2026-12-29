import { statSync } from "node:fs";
import { join } from "node:path";
import type { Storage } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";

/** After a checkpoint the WAL file shrinks back to this size instead of keeping its largest one. */
const WAL_SIZE_LIMIT = 16 * 1024 * 1024;

export function sessionDatabasePath(dataDir: string): string {
  const path = join(dataDir, "session.sqlite");
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ? join(path, "board.sqlite") : path;
}

export async function openSessionStorage(dataDir: string): Promise<Storage> {
  const database = await openNodeSqliteDatabase(sessionDatabasePath(dataDir));
  await database.exec(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT}`);
  return SqliteStorage.open(database);
}
