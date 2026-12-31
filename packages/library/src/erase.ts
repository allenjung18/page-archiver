import type Database from "better-sqlite3";
import { isLost, TEXT_INDEX, TEXT_INDEXES } from "./index-file.ts";
import { mergeText } from "./schema.ts";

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

export function clearOnce(db: Database.Database): void {
  try {
    if (db.prepare(`SELECT v FROM main.${TEXT_INDEX}_config WHERE k = 'secure-delete'`).pluck().get() === ERASES) return;
    mergeText(db, "main", "optimize");
    withBigCache(db, () => db.exec("VACUUM"));
    for (const index of TEXT_INDEXES) db.exec(`INSERT INTO main.${index} (${index}, rank) VALUES ('secure-delete', ${ERASES})`);
    emptyLog(db);
  } catch (err) {
    if (isLost(err)) throw err;
  }
}
