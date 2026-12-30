import { join } from "node:path";
import type Database from "better-sqlite3";
import { assertMayOpen, findOrCreate, hasBrokenText, holds, idOf, inodeOf, isHalfSetAside, isLost, isOurs, isSqlError, openFound, setAside } from "./index-file.ts";
import { DB_FILE } from "./layout.ts";
import { ensureIndex } from "./schema.ts";
import { QueryError } from "./search.ts";

export { ensureIndex, indexEntry, rebuildIndex, removeIndexed, SCHEMA_VERSION, setIndexedTags, type RebuildReport } from "./schema.ts";

export const BUSY_TIMEOUT_MS = 10_000;

export interface Index {
  readonly db: Database.Database;
  run<T>(use: (db: Database.Database) => T): T;
  close(): void;
}

export function openIndex(root: string, busyTimeoutMs: number = BUSY_TIMEOUT_MS): Index {
  const path = join(root, DB_FILE);
  let closed = false;
  const timeoutMs = Math.max(0, Math.floor(busyTimeoutMs));
  let { db, inode, unmarked } = open();

  function canRetry(err: unknown, used: bigint, on: Database.Database): boolean {
    const movedAway = ((err as { code?: string }).code ?? "").startsWith("SQLITE_IOERR") && inodeOf(path) !== used;
    if (movedAway || isLost(err)) return true;
    return isSqlError(err instanceof QueryError ? err.cause : err) && holds(on, hasBrokenText);
  }

  function open(): { db: Database.Database; inode: bigint; unmarked: boolean } {
    let healed = false;
    for (;;) {
      const before = findOrCreate(path);
      assertMayOpen(path);
      if (isHalfSetAside(path)) {
        setAside(path, before, true, timeoutMs);
        continue;
      }
      const opened = openFound(path, before);
      if (!opened) continue;
      try {
        opened.pragma(`busy_timeout = ${timeoutMs}`);
        ensureIndex(opened, root);
        return { db: opened, inode: before, unmarked: idOf(opened) === 0 };
      } catch (err) {
        const retry = !healed && canRetry(err, before, opened);
        const knownOurs = retry && holds(opened, isOurs);
        opened.close();
        if (!retry) throw err;
        healed = setAside(path, before, knownOurs, timeoutMs);
      }
    }
  }

  function reopen(): void {
    db.close();
    ({ db, inode, unmarked } = open());
  }

  return {
    get db() {
      return db;
    },
    run(use) {
      if (!closed && (!db.open || inodeOf(path) !== inode)) reopen();
      try {
        return use(db);
      } catch (err) {
        if (!canRetry(err, inode, db)) throw err;
        db.close();
        setAside(path, inode, unmarked, timeoutMs);
        reopen();
        return use(db);
      }
    },
    close() {
      closed = true;
      db.close();
    },
  };
}
