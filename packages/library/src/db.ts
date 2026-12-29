import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { META_FILE } from "@page-archiver/core";
import Database from "better-sqlite3";
import { DB_FILE, readCaptureFolder, scanLibrary, type FolderEntry, type Skipped } from "./layout.ts";
import { urlKey, VERSIONS_VIEW } from "./versions.ts";

export const BUSY_TIMEOUT_MS = 10_000;

export const SCHEMA_VERSION = 2;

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

function isUnreadable(err: unknown): boolean {
  const code = (err as { code?: string }).code ?? "";
  return code === "SQLITE_NOTADB" || code.startsWith("SQLITE_CORRUPT");
}

export function openIndex(root: string, busyTimeoutMs: number = BUSY_TIMEOUT_MS): Database.Database {
  const path = join(root, DB_FILE);
  for (let attempt = 0; ; attempt++) {
    let db: Database.Database | undefined;
    try {
      db = new Database(path);
      db.pragma(`busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))}`);
      ensureIndex(db, root);
      return db;
    } catch (err) {
      db?.close();
      if (attempt > 0 || !isUnreadable(err)) throw err;
      for (const p of [path, `${path}-journal`, `${path}-wal`, `${path}-shm`]) rmSync(p, { force: true });
    }
  }
}

const isCurrent = (db: Database.Database) => (db.pragma("user_version", { simple: true }) as number) === SCHEMA_VERSION;

export function ensureIndex(db: Database.Database, root: string): RebuildReport | null {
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
  const entries = scan.entries.filter((e) => has(e.dir));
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
  db.pragma(`user_version = ${SCHEMA_VERSION}`);
  return { indexed: entries.length, skipped: scan.skipped };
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
