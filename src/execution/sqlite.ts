/**
 * The narrow slice of `node:sqlite`'s `DatabaseSync` the app's stores need.
 *
 * Typed structurally so adjacent domains (background jobs, model observations)
 * can define their own tables on the kernel's single database without either
 * importing `node:sqlite` into a browser module graph or opening a second
 * connection. One file, one writer, one durability contract.
 */

export interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteHandle {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}

/** The handle plus the transaction wrapper that owns it. */
export interface SqliteAccess {
  db: SqliteHandle;
  tx: <T>(fn: () => T) => T;
}
