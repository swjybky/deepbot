// Minimal better-sqlite3 compatibility shim backed by Node 24's built-in node:sqlite.
// Alma's Herdr session readers only open SQLite files in readonly mode and call
// prepare().get() / prepare().all() / pragma() / close().
import { DatabaseSync } from "node:sqlite";

interface BetterSqliteOptions {
  readonly?: boolean;
  fileMustExist?: boolean;
  timeout?: number;
}

class StatementShim {
  private readonly stmt: ReturnType<DatabaseSync["prepare"]>;
  constructor(stmt: ReturnType<DatabaseSync["prepare"]>) {
    this.stmt = stmt;
  }
  get(...params: unknown[]): unknown {
    return this.stmt.get(...(params as []));
  }
  all(...params: unknown[]): unknown[] {
    return this.stmt.all(...(params as []));
  }
  run(...params: unknown[]): unknown {
    return this.stmt.run(...(params as []));
  }
  iterate(...params: unknown[]): IterableIterator<unknown> {
    return this.stmt.iterate(...(params as []));
  }
  pluck(): this {
    return this;
  }
}

export default class Database {
  private readonly db: DatabaseSync;
  constructor(filename: string, options?: BetterSqliteOptions) {
    this.db = new DatabaseSync(filename, {
      readOnly: options?.readonly === true,
      open: true,
    });
  }
  prepare(sql: string): StatementShim {
    return new StatementShim(this.db.prepare(sql));
  }
  exec(sql: string): this {
    this.db.exec(sql);
    return this;
  }
  pragma(sql: string, opts?: { simple?: boolean }): unknown {
    try {
      const rows = this.db.prepare(`PRAGMA ${sql}`).all() as Record<string, unknown>[];
      if (opts?.simple) {
        const first = rows[0];
        if (!first) return undefined;
        const keys = Object.keys(first);
        return keys.length ? first[keys[0]!] : undefined;
      }
      return rows;
    } catch {
      return undefined;
    }
  }
  close(): this {
    try {
      this.db.close();
    } catch {}
    return this;
  }
}
