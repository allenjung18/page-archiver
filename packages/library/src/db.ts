import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type Database from "better-sqlite3";
import { clearOnce, withoutWaiting } from "./erase.ts";
import { isBusy } from "./errors.ts";
import { assertMayOpen, findOrCreate, hasBrokenText, holds, idOf, inodeOf, isHalfSetAside, isLost, isOurs, isSqlError, openFound, setAside } from "./index-file.ts";
import { DB_FILE } from "./layout.ts";
import { ensureIndex } from "./rebuild.ts";
import { QueryError } from "./search.ts";
import { assertCurrent, OutdatedIndexError } from "./shape.ts";

export { ensureIndex, rebuildIndex, type RebuildReport } from "./rebuild.ts";
export { indexEntry, removeIndexed, setIndexedTags } from "./schema.ts";
export { SCHEMA_VERSION } from "./shape.ts";

export const BUSY_TIMEOUT_MS = 10_000;
const TRY_LOCK_EVERY_MS = 50;

export interface Index {
  readonly db: Database.Database;
  run<T>(use: (db: Database.Database) => T): T;
  inTurn<T>(write: () => T): Promise<T>;
  close(): void;
}

function busyErrorOf(tryLock: () => void): unknown {
  try {
    tryLock();
    return null;
  } catch (err) {
    return isBusy(err) ? err : null;
  }
}

function takingTurns(tryLock: () => void, timeoutMs: number): Index["inTurn"] {
  let last: Promise<unknown> = Promise.resolve();
  return (write) => {
    const until = performance.now() + timeoutMs;
    const turn = last.then(async () => {
      for (let busy = busyErrorOf(tryLock); busy; busy = busyErrorOf(tryLock)) {
        if (performance.now() >= until) throw busy;
        await sleep(TRY_LOCK_EVERY_MS);
      }
      return write();
    });
    last = turn.catch(() => {});
    return turn;
  };
}

function assertCurrentUnlessBusy(db: Database.Database): void {
  try {
    withoutWaiting(db, () => assertCurrent(db));
  } catch (err) {
    if (!isBusy(err)) throw err;
  }
}

function bringUpToDate(db: Database.Database, root: string, isFirst = true): void {
  try {
    ensureIndex(db, root);
    withoutWaiting(db, () => clearOnce(db, () => {}));
  } catch (err) {
    if (!isFirst || !(err instanceof OutdatedIndexError)) throw err;
    bringUpToDate(db, root, false);
  }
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

  function open(waitMs = timeoutMs): { db: Database.Database; inode: bigint; unmarked: boolean } {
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
        opened.pragma(`busy_timeout = ${waitMs}`);
        opened.pragma("secure_delete = ON");
        bringUpToDate(opened, root);
        opened.pragma(`busy_timeout = ${timeoutMs}`);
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

  function reopen(waitMs?: number): void {
    db.close();
    ({ db, inode, unmarked } = open(waitMs));
  }

  const isReplaced = (): boolean => !closed && (!db.open || inodeOf(path) !== inode);

  function tryLock(): void {
    if (isReplaced()) reopen(0);
    withoutWaiting(db, () => db.exec("BEGIN IMMEDIATE; ROLLBACK"));
  }

  return {
    get db() {
      return db;
    },
    run(use) {
      if (isReplaced()) reopen();
      try {
        assertCurrentUnlessBusy(db);
        return use(db);
      } catch (err) {
        if (!(err instanceof OutdatedIndexError)) {
          if (!canRetry(err, inode, db)) throw err;
          db.close();
          setAside(path, inode, unmarked, timeoutMs);
        }
        reopen();
        return use(db);
      }
    },
    inTurn: takingTurns(tryLock, timeoutMs),
    close() {
      closed = true;
      db.close();
    },
  };
}
