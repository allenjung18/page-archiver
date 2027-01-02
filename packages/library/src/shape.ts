import type Database from "better-sqlite3";
import { firstLine } from "./errors.ts";
import { DB_FILE } from "./layout.ts";

export const SCHEMA_VERSION = 6;

export class IndexVersionError extends Error {}

export class OutdatedIndexError extends IndexVersionError {
  constructor() {
    super(`${DB_FILE} was made by an earlier version of pa: stop that one, then run pa reindex`);
  }
}

export const whyAndWhat = (err: unknown, remedy: string, after = ""): string => (err instanceof IndexVersionError ? `: ${err.message}${after}` : ` (${firstLine(err)}): ${remedy}`);

const versionOf = (db: Database.Database) => db.pragma("user_version", { simple: true }) as number;

export function assertNotNewer(db: Database.Database, version = versionOf(db)): void {
  if (version > SCHEMA_VERSION) {
    throw new IndexVersionError(`${DB_FILE} was made by a newer version of pa: update this one, and start pa serve again if it runs; to stay with this version, move ${DB_FILE} out of the library and run pa reindex`);
  }
}

export function isOutdated(db: Database.Database): boolean {
  const version = versionOf(db);
  assertNotNewer(db, version);
  return version < SCHEMA_VERSION;
}

export function assertCurrent(db: Database.Database): void {
  if (isOutdated(db)) throw new OutdatedIndexError();
}

export function reading<T>(db: Database.Database, read: () => T): T {
  return db.transaction(() => {
    assertCurrent(db);
    return read();
  })();
}
