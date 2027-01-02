import type Database from "better-sqlite3";
import { firstLine } from "./errors.ts";
import { isLost, TEXT_INDEX, TEXT_INDEXES } from "./index-file.ts";
import { mergeText } from "./schema.ts";
import { assertCurrent, IndexVersionError, reading } from "./shape.ts";

const ERASES = 1;
const BIG_CACHE_KIB = 1_000_000;

export function withoutWaiting<T>(db: Database.Database, use: () => T): T {
  const timeout = db.pragma("busy_timeout", { simple: true }) as number;
  db.pragma("busy_timeout = 0");
  try {
    return use();
  } finally {
    db.pragma(`busy_timeout = ${timeout}`);
  }
}

export function withBigCache<T>(db: Database.Database, use: () => T): T {
  const cache = db.pragma("main.cache_size", { simple: true }) as number;
  db.pragma(`main.cache_size = -${BIG_CACHE_KIB}`);
  try {
    return use();
  } finally {
    db.pragma(`main.cache_size = ${cache}`);
  }
}

export function emptyLog(db: Database.Database): void {
  try {
    withoutWaiting(db, () => db.pragma("wal_checkpoint(TRUNCATE)"));
  } catch {
    return;
  }
}

export const writesElsewhere = (db: Database.Database): unknown => db.pragma("main.data_version", { simple: true });

function clear(db: Database.Database): void {
  const before = writesElsewhere(db);
  const merge = db.transaction(() => {
    assertCurrent(db);
    mergeText(db, "main", "optimize");
  });
  merge.immediate();
  withBigCache(db, () => db.exec("VACUUM"));
  const markClean = db.transaction(() => {
    assertCurrent(db);
    if (writesElsewhere(db) !== before) throw new Error("another program wrote to the index meanwhile");
    for (const index of TEXT_INDEXES) db.exec(`INSERT INTO main.${index} (${index}, rank) VALUES ('secure-delete', ${ERASES})`);
  });
  markClean.immediate();
}

export function clearOnce(db: Database.Database, onFailure: (err: unknown) => void): void {
  try {
    const erases = reading(db, () => db.prepare(`SELECT v FROM main.${TEXT_INDEX}_config WHERE k = 'secure-delete'`).pluck().get());
    if (erases !== ERASES) clear(db);
  } catch (err) {
    if (isLost(err) || err instanceof IndexVersionError) throw err;
    onFailure(err);
  }
}

export function warnNotCleared(err: unknown): void {
  console.warn(`the index can still hold text of deleted pages (${firstLine(err)}): run pa reindex when the disk has room and nothing else uses the library`);
}
