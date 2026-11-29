import { statSync } from "node:fs";
import { join } from "node:path";
import type { Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

export function sessionDatabasePath(dataDir: string): string {
  const path = join(dataDir, "session.sqlite");
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ? join(path, "board.sqlite") : path;
}

export async function openSessionStorage(dataDir: string): Promise<Storage> {
  return openNodeSqliteStorage(sessionDatabasePath(dataDir));
}
