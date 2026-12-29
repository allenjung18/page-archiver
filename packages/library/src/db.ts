import { existsSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { META_FILE } from "@page-archiver/core";
import Database from "better-sqlite3";
import { DB_FILE, readCaptureFolder, readMeta, scanLibrary, type FolderEntry, type Skipped } from "./layout.ts";
import { urlKey, VERSIONS_VIEW } from "./versions.ts";

export const BUSY_TIMEOUT_MS = 10_000;

export const SCHEMA_VERSION = 2;

const APPLICATION_ID = 0x50414c42;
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

export const FTS_COLUMNS = ["title", "byline", "site", "text"] as const;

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

const inodeOf = (path: string) => statSync(path, { bigint: true, throwIfNoEntry: false })?.ino;

function setAside(path: string, judged: bigint | undefined): void {
  if (inodeOf(path) !== judged) return;
  const kept = `${path}.bad-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  for (const suffix of ["-journal", "-wal", "-shm", ""]) {
    if (existsSync(path + suffix)) renameSync(path + suffix, kept + suffix);
  }
  console.warn(`${path} could not be read as an index: kept as ${kept}, and a new one is built from the folders`);
}

function assertOurs(db: Database.Database): void {
  const id = db.pragma("application_id", { simple: true });
  if (id === APPLICATION_ID) return;
  const names = db.prepare("SELECT name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY name").pluck().all().join(" ");
  if (id === 0 && (names === "" || names === UNMARKED_INDEX)) return;
  throw new Error(`${db.name} is not a page-archiver index: choose another library folder, or move that file away`);
}

export interface Index {
  readonly db: Database.Database;
  run<T>(use: (db: Database.Database) => T): T;
  close(): void;
}

export function openIndex(root: string, busyTimeoutMs: number = BUSY_TIMEOUT_MS): Index {
  const path = join(root, DB_FILE);
  let closed = false;
  let { db, inode } = open();

  function open(): { db: Database.Database; inode: bigint | undefined } {
    for (let attempt = 0; ; attempt++) {
      const before = inodeOf(path);
      let opened: Database.Database | undefined;
      try {
        opened = new Database(path);
        opened.pragma(`busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))}`);
        ensureIndex(opened, root);
        return { db: opened, inode: before ?? inodeOf(path) };
      } catch (err) {
        opened?.close();
        if (attempt > 0 || !isLost(err)) throw err;
        setAside(path, before);
      }
    }
  }

  function reopen(): void {
    db.close();
    ({ db, inode } = open());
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
        if (!isLost(err)) throw err;
        db.close();
        setAside(path, inode);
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
