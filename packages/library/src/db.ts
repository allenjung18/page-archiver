import { closeSync, existsSync, fstatSync, openSync, readSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { META_FILE } from "@page-archiver/core";
import Database from "better-sqlite3";
import { DB_FILE, readCaptureFolder, readMeta, scanLibrary, type FolderEntry, type Skipped } from "./layout.ts";
import { QueryError } from "./search.ts";
import { urlKey, VERSIONS_VIEW } from "./versions.ts";

export const BUSY_TIMEOUT_MS = 10_000;

export const SCHEMA_VERSION = 2;

const APPLICATION_ID = 0x50414c42;
const SQLITE_MAGIC = "SQLite format 3\0";
const APPLICATION_ID_AT = 68;
const UNMARKED_INDEX = "page_versions pages pages_captured_at pages_fts pages_fts_config pages_fts_content pages_fts_data pages_fts_docsize pages_fts_idx pages_url_key";

const SNIPPET_MARKS = /[\uE000\uE001]/g;
const unmarked = (text: string) => text.replace(SNIPPET_MARKS, "");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pages (
  rowid INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  dir TEXT NOT NULL,
  url TEXT NOT NULL,
  url_key TEXT NOT NULL,
  host TEXT,
  canonical_url TEXT,
  title TEXT NOT NULL,
  byline TEXT,
  site TEXT,
  excerpt TEXT,
  lang TEXT,
  captured_at TEXT NOT NULL,
  version_of TEXT,
  tags TEXT NOT NULL,
  sha256 TEXT,
  bytes INTEGER NOT NULL,
  has_reader INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pages_url_key ON pages (url_key, captured_at);
CREATE INDEX IF NOT EXISTS pages_captured_at ON pages (captured_at);
CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5 (
  title, byline, site, text,
  tokenize = 'unicode61 remove_diacritics 2'
);
${VERSIONS_VIEW};
`;

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

const DROP = `
DROP VIEW IF EXISTS page_versions;
DROP TABLE IF EXISTS pages_fts;
DROP TABLE IF EXISTS pages;
`;

export interface RebuildReport {
  indexed: number;
  skipped: Skipped[];
}

function isLost(err: unknown): boolean {
  const code = (err as { code?: string }).code ?? "";
  return code === "SQLITE_NOTADB" || code === "SQLITE_READONLY_DBMOVED" || code.startsWith("SQLITE_CORRUPT");
}

const isSqlError = (err: unknown) => (err as { code?: string } | undefined)?.code === "SQLITE_ERROR";

const statOf = (path: string) => statSync(path, { bigint: true, throwIfNoEntry: false });
const inodeOf = (path: string) => statOf(path)?.ino;

function createEmpty(path: string): bigint {
  const fd = openSync(path, "a");
  try {
    return fstatSync(fd, { bigint: true }).ino;
  } finally {
    closeSync(fd);
  }
}

function headerId(path: string): number | undefined {
  const header = Buffer.alloc(APPLICATION_ID_AT + 4);
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return 0;
    throw err;
  }
  try {
    readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  const unwritten = header.every((byte) => byte === 0);
  if (!unwritten && header.toString("latin1", 0, SQLITE_MAGIC.length) !== SQLITE_MAGIC) return undefined;
  return header.readUInt32BE(APPLICATION_ID_AT);
}

function assertMayOpen(path: string): void {
  const id = headerId(path);
  if (id !== 0 && id !== APPLICATION_ID) throw notOurs(path);
}

const notOurs = (path: string) =>
  new Error(`${path} is not a page-archiver index, or is too damaged to tell: choose another library folder, or move that file away together with any -journal, -wal or -shm file beside it`);

const SIDE_FILES = ["-journal", "-wal", "-shm"];

const LOOK_AGAIN_FOR_MS = 250;
const LOOK_AGAIN_EVERY_MS = 10;

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function findOrCreate(path: string): bigint {
  const until = performance.now() + LOOK_AGAIN_FOR_MS;
  for (;;) {
    const found = inodeOf(path);
    if (found !== undefined) return found;
    const left = SIDE_FILES.find((suffix) => existsSync(path + suffix));
    if (left === undefined) return createEmpty(path);
    if (performance.now() < until || inodeOf(path) !== undefined) {
      pause(LOOK_AGAIN_EVERY_MS);
      continue;
    }
    throw new Error(`${path}${left} is there without ${DB_FILE}, and a new index could destroy it: put it with the file it belongs to, or delete it if that was a page-archiver index`);
  }
}

function openFound(path: string, inode: bigint): Database.Database | undefined {
  try {
    return new Database(path, { fileMustExist: true });
  } catch (err) {
    if (inodeOf(path) === inode) throw err;
    return undefined;
  }
}

function keptName(path: string): string | undefined {
  const file = statOf(path);
  return file && `${path}.bad-${file.birthtime.toISOString().replace(/[:.]/g, "-")}-${file.ino}`;
}

function isHalfSetAside(path: string): boolean {
  const kept = keptName(path);
  return kept !== undefined && SIDE_FILES.some((suffix) => existsSync(kept + suffix));
}

function setAside(path: string, judged: bigint, knownOurs: boolean, busyTimeoutMs: number): boolean {
  const lock = new Database(`${path}.lock`, { timeout: busyTimeoutMs });
  try {
    return lock.transaction(() => renameJudged(path, judged, knownOurs)).immediate();
  } catch (err) {
    if (!isLost(err)) throw err;
    throw new Error(`${path} could not be set aside, because ${path}.lock is not a lock file: delete ${path}.lock and run this again`, { cause: err });
  } finally {
    lock.close();
  }
}

function renameJudged(path: string, judged: bigint, knownOurs: boolean): boolean {
  const kept = keptName(path);
  if (kept === undefined || inodeOf(path) !== judged) return false;
  const id = headerId(path);
  if (id !== APPLICATION_ID && !(knownOurs && id === 0)) throw notOurs(path);
  console.warn(`${path} could not be read as an index: keeping it as ${kept}, and building a new one from the folders`);
  for (const suffix of [...SIDE_FILES, ""]) keep(path + suffix, kept + suffix);
  return true;
}

function keep(from: string, to: string): void {
  while (existsSync(to)) to += "-again";
  try {
    renameSync(from, to);
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") throw err;
  }
}

const idOf = (db: Database.Database) => db.pragma("application_id", { simple: true });

function isOurs(db: Database.Database): boolean {
  const id = idOf(db);
  if (id === APPLICATION_ID) return true;
  const names = db.prepare("SELECT name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY name").pluck().all().join(" ");
  const unused = names === "" && db.pragma("user_version", { simple: true }) === 0;
  return id === 0 && (unused || names === UNMARKED_INDEX);
}

function assertOurs(db: Database.Database): void {
  if (db.transaction(isOurs)(db)) return;
  throw notOurs(db.name);
}

function holds(db: Database.Database, check: (db: Database.Database) => boolean): boolean {
  try {
    return db.transaction(check)(db);
  } catch {
    return false;
  }
}

function hasBrokenText(db: Database.Database): boolean {
  const listed = db.prepare("SELECT 1 FROM sqlite_master WHERE sql GLOB 'CREATE VIRTUAL TABLE pages_fts USING fts5 (*'").get() !== undefined;
  if (!listed || !isOurs(db)) return false;
  try {
    db.prepare("SELECT rowid FROM pages_fts LIMIT 1").get();
    return false;
  } catch (err) {
    return isSqlError(err);
  }
}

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

const isCurrent = (db: Database.Database) => (db.pragma("user_version", { simple: true }) as number) === SCHEMA_VERSION;

export function ensureIndex(db: Database.Database, root: string): RebuildReport | null {
  assertOurs(db);
  if (isCurrent(db)) return null;
  const scan = scanLibrary(root);
  return db.transaction(() => (isCurrent(db) ? null : rebuild(db, root, scan))).immediate();
}

export function rebuildIndex(db: Database.Database, root: string): RebuildReport {
  const scan = scanLibrary(root);
  return db.transaction(() => rebuild(db, root, scan)).immediate();
}

function rebuild(db: Database.Database, root: string, scan: { entries: FolderEntry[]; skipped: Skipped[] }): RebuildReport {
  assertOurs(db);
  const has = (dir: string) => existsSync(join(root, dir, META_FILE));
  const entries: FolderEntry[] = [];
  const skipped = [...scan.skipped];
  for (const e of scan.entries) {
    if (!has(e.dir)) continue;
    try {
      entries.push({ ...e, meta: readMeta(root, e.dir) });
    } catch (err) {
      skipped.push({ dir: e.dir, reason: (err as Error).message });
    }
  }
  const scanned = new Set(entries.map((e) => e.meta.id));
  const hasPages = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pages'").get() !== undefined;
  const rows = hasPages ? (db.prepare("SELECT id, dir FROM pages").all() as Array<{ id: string; dir: string }>) : [];
  for (const row of rows) {
    if (scanned.has(row.id) || !has(row.dir)) continue;
    try {
      entries.push(readCaptureFolder(root, row.dir));
    } catch {
      // a folder that cannot be read now is the next reindex's to report
    }
  }
  db.exec(DROP);
  db.exec(SCHEMA);
  for (const e of entries) indexEntry(db, e);
  db.exec("INSERT INTO pages_fts (pages_fts) VALUES ('optimize')");
  db.pragma(`application_id = ${APPLICATION_ID}`);
  db.pragma(`user_version = ${SCHEMA_VERSION}`);
  return { indexed: entries.length, skipped };
}

export function indexEntry(db: Database.Database, entry: FolderEntry): void {
  const m = entry.meta;
  const bytes = Object.values(m.bytes ?? {}).reduce((a: number, b) => a + (typeof b === "number" ? b : 0), 0);
  const write = db.transaction(() => {
    const old = db.prepare("SELECT rowid FROM pages WHERE id = ?").get(m.id) as { rowid: number } | undefined;
    if (old) {
      db.prepare("DELETE FROM pages_fts WHERE rowid = ?").run(old.rowid);
      db.prepare("DELETE FROM pages WHERE rowid = ?").run(old.rowid);
    }
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO pages (id, dir, url, url_key, host, canonical_url, title, byline, site, excerpt, lang,
                            captured_at, version_of, tags, sha256, bytes, has_reader)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        m.id,
        entry.dir,
        m.url,
        urlKey(m.url),
        hostOf(m.url),
        m.canonicalUrl ?? null,
        m.title,
        m.byline ?? null,
        m.site ?? null,
        m.excerpt ?? null,
        m.lang ?? null,
        new Date(m.capturedAt).toISOString(),
        m.versionOf ?? null,
        JSON.stringify(m.tags ?? []),
        m.sha256 ?? null,
        bytes,
        entry.hasReader ? 1 : 0,
      );
    db.prepare("INSERT INTO pages_fts (rowid, title, byline, site, text) VALUES (?, ?, ?, ?, ?)").run(
      lastInsertRowid,
      unmarked(m.title),
      unmarked(m.byline ?? ""),
      unmarked(m.site ?? ""),
      unmarked(entry.text),
    );
  });
  write.immediate();
}

export function setIndexedTags(db: Database.Database, id: string, tags: readonly string[]): void {
  db.transaction(() => db.prepare("UPDATE pages SET tags = ? WHERE id = ?").run(JSON.stringify(tags), id)).immediate();
}

export function removeIndexed(db: Database.Database, id: string): void {
  db.transaction(() => {
    const row = db.prepare("SELECT rowid FROM pages WHERE id = ?").get(id) as { rowid: number } | undefined;
    if (!row) return;
    db.prepare("DELETE FROM pages_fts WHERE rowid = ?").run(row.rowid);
    db.prepare("DELETE FROM pages WHERE rowid = ?").run(row.rowid);
  }).immediate();
}
