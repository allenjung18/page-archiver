import type Database from "better-sqlite3";
import { APPLICATION_ID, isSqlError } from "./index-file.ts";
import { storedBytes, type FolderEntry } from "./layout.ts";
import { urlKey, VERSIONS_VIEW } from "./versions.ts";

export const SCHEMA_VERSION = 2;

const SNIPPET_MARKS = /[\uE000\uE001]/g;
const unmarked = (text: string) => text.replace(SNIPPET_MARKS, "");

const MAIN = "main";

const tablesIn = (schema: string) => `
CREATE TABLE ${schema}.pages (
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
CREATE VIRTUAL TABLE ${schema}.pages_fts USING fts5 (
  title, byline, site, text,
  tokenize = 'unicode61 remove_diacritics 2'
);
`;

const LOOKUPS = `
CREATE INDEX pages_url_key ON pages (url_key, captured_at);
CREATE INDEX pages_captured_at ON pages (captured_at);
${VERSIONS_VIEW};
`;

const DROP_LOOKUPS = `
DROP VIEW IF EXISTS main.page_versions;
DROP INDEX IF EXISTS main.pages_url_key;
DROP INDEX IF EXISTS main.pages_captured_at;
`;

const TEXT_TABLES = ["data", "idx", "content", "docsize", "config"] as const;

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

export const isCurrent = (db: Database.Database): boolean => db.pragma("user_version", { simple: true }) === SCHEMA_VERSION;

export function createTables(db: Database.Database, schema: string): void {
  db.exec(tablesIn(schema));
}

function putAside(db: Database.Database, name: string): boolean {
  try {
    db.exec(`ALTER TABLE main.${name} RENAME TO old_${name}`);
    return true;
  } catch (err) {
    if (!isSqlError(err)) throw err;
    db.exec(`DROP TABLE main.${name}`);
    return false;
  }
}

export function copyIndex(db: Database.Database, from: string): void {
  db.exec(DROP_LOOKUPS);
  const old = db.prepare("SELECT name FROM main.sqlite_master WHERE type = 'table' AND name IN ('pages_fts', 'pages') ORDER BY name DESC").pluck().all() as string[];
  const aside = old.filter((name) => putAside(db, name));
  createTables(db, MAIN);
  db.exec(`INSERT INTO main.pages SELECT * FROM ${from}.pages`);
  for (const part of TEXT_TABLES) db.exec(`DELETE FROM main.pages_fts_${part}; INSERT INTO main.pages_fts_${part} SELECT * FROM ${from}.pages_fts_${part}`);
  db.exec(LOOKUPS);
  for (const name of aside) db.exec(`DROP TABLE main.old_${name}`);
  db.pragma(`main.application_id = ${APPLICATION_ID}`);
  db.pragma(`main.user_version = ${SCHEMA_VERSION}`);
}

export function indexEntry(db: Database.Database, entry: FolderEntry, schema = MAIN): void {
  const m = entry.meta;
  const write = db.transaction(() => {
    const old = db.prepare(`SELECT rowid FROM ${schema}.pages WHERE id = ?`).get(m.id) as { rowid: number } | undefined;
    if (old) {
      db.prepare(`DELETE FROM ${schema}.pages_fts WHERE rowid = ?`).run(old.rowid);
      db.prepare(`DELETE FROM ${schema}.pages WHERE rowid = ?`).run(old.rowid);
    }
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO ${schema}.pages (id, dir, url, url_key, host, canonical_url, title, byline, site, excerpt, lang,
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
        storedBytes(m),
        entry.hasReader ? 1 : 0,
      );
    db.prepare(`INSERT INTO ${schema}.pages_fts (rowid, title, byline, site, text) VALUES (?, ?, ?, ?, ?)`).run(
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

export function removeIndexed(db: Database.Database, id: string, schema = MAIN): void {
  db.transaction(() => {
    const row = db.prepare(`SELECT rowid FROM ${schema}.pages WHERE id = ?`).get(id) as { rowid: number } | undefined;
    if (!row) return;
    db.prepare(`DELETE FROM ${schema}.pages_fts WHERE rowid = ?`).run(row.rowid);
    db.prepare(`DELETE FROM ${schema}.pages WHERE rowid = ?`).run(row.rowid);
  }).immediate();
}
