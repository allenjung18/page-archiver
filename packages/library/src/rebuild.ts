import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { META_FILE } from "@page-archiver/core";
import type Database from "better-sqlite3";
import { clearOnce, warnNotCleared, withBigCache, writesElsewhere } from "./erase.ts";
import { assertOurs } from "./index-file.ts";
import { isCaptureDir, readCaptureFolder, readListableMeta, scanLibrary, withMeta, type FolderEntry, type Skipped } from "./layout.ts";
import { stillUnreached, unreachedFolders } from "./left-out.ts";
import { copyIndex, createTables, indexEntry, mergeText, removeIndexed } from "./schema.ts";
import { assertNotNewer, isOutdated } from "./shape.ts";

export interface RebuildReport {
  indexed: number;
  skipped: Skipped[];
}

export interface Build extends RebuildReport {
  unreached: string[];
  version: unknown;
}

interface Scan {
  entries: FolderEntry[];
  skipped: Skipped[];
  unreached: string[];
}

const BESIDE = "beside";
const BUILD_CACHE_KIB = 256_000;

export function ensureIndex(db: Database.Database, root: string): RebuildReport | null {
  assertOurs(db);
  if (!isOutdated(db)) return null;
  const report = buildAndCopy(db, root, () => isOutdated(db));
  clearOnce(db, () => {});
  return report;
}

export function rebuildIndex(db: Database.Database, root: string): Build {
  const report = buildAndCopy(db, root, () => {
    assertNotNewer(db);
    return true;
  })!;
  clearOnce(db, warnNotCleared);
  return report;
}

function buildAndCopy(db: Database.Database, root: string, isNeeded: () => boolean): Build | null {
  if (!db.transaction(isNeeded).immediate()) return null;
  const scan = { unreached: unreachedFolders(root), ...scanLibrary(root) };
  db.exec(`ATTACH '' AS ${BESIDE}`);
  try {
    db.pragma(`${BESIDE}.synchronous = OFF`);
    db.pragma(`${BESIDE}.secure_delete = OFF`);
    db.pragma(`${BESIDE}.cache_size = -${BUILD_CACHE_KIB}`);
    db.transaction(() => {
      createTables(db, BESIDE);
      for (const e of scan.entries) indexEntry(db, e, BESIDE);
      mergeText(db, BESIDE, "optimize");
    })();
    return readyToCopy(db, () =>
      db
        .transaction(() => {
          if (!isNeeded()) return null;
          const now = lookAgain(db, root, scan);
          catchUp(db, scan.entries, now.entries);
          copyIndex(db, BESIDE, now.skipped.length + now.unreached.length);
          return { indexed: now.entries.length, skipped: now.skipped, unreached: now.unreached, version: writesElsewhere(db) };
        })
        .immediate(),
    );
  } finally {
    db.exec(`DETACH ${BESIDE}`);
  }
}

function readyToCopy<T>(db: Database.Database, copy: () => T): T {
  db.pragma("legacy_alter_table = ON");
  db.pragma("main.secure_delete = OFF");
  db.unsafeMode(true);
  try {
    return withBigCache(db, copy);
  } finally {
    db.unsafeMode(false);
    db.pragma("main.secure_delete = ON");
    db.pragma("legacy_alter_table = OFF");
  }
}

function lookAgain(db: Database.Database, root: string, scan: Scan): Scan {
  assertOurs(db);
  const has = (dir: string) => existsSync(join(root, dir, META_FILE));
  const entries: FolderEntry[] = [];
  const skipped = [...scan.skipped];
  for (const e of scan.entries) {
    if (!has(e.dir)) continue;
    try {
      const meta = readListableMeta(root, e.dir);
      entries.push(isDeepStrictEqual(meta, e.meta) ? e : withMeta(root, e, meta));
    } catch (err) {
      skipped.push({ dir: e.dir, reason: (err as Error).message });
    }
  }
  const scanned = new Set(entries.map((e) => e.meta.id));
  const hasPages = db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'pages'").get() !== undefined;
  const rows = hasPages ? (db.prepare("SELECT id, dir FROM main.pages").all() as Array<{ id: string; dir: string }>) : [];
  for (const row of rows) {
    if (scanned.has(row.id) || !isCaptureDir(row.dir) || !has(row.dir)) continue;
    try {
      entries.push(readCaptureFolder(root, row.dir));
    } catch {
      continue;
    }
  }
  return { entries, skipped, unreached: stillUnreached(root, scan.unreached, new Set(entries.map((e) => e.dir))) };
}

function catchUp(db: Database.Database, before: readonly FolderEntry[], now: readonly FolderEntry[]): void {
  const kept = new Set(now);
  const had = new Set(before);
  for (const e of before) if (!kept.has(e)) removeIndexed(db, e.meta.id, BESIDE);
  for (const e of now) if (!had.has(e)) indexEntry(db, e, BESIDE);
  mergeText(db, BESIDE, "flush");
}
