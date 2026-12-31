import { listedUrl } from "@page-archiver/core";
import type Database from "better-sqlite3";
import { APPLICATION_ID, isSqlError, TEXT_INDEX, TEXT_INDEXES, UNSPACED_INDEX } from "./index-file.ts";
import { listedCanonical, storedBytes, type FolderEntry } from "./layout.ts";
import { assertCurrent, SCHEMA_VERSION } from "./shape.ts";
import { isUnspaced, spread, wordMarks } from "./unspaced.ts";
import { isWhole, urlKey, VERSIONS_VIEW } from "./versions.ts";

const SNIPPET_MARKS = /[\uE000\uE001]/g;
const unmarked = (text: string) => text.replace(SNIPPET_MARKS, "");

const MAIN = "main";
export const LEFT_OUT = "pages_left_out";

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
  is_whole INTEGER NOT NULL,
  version_of TEXT,
  tags TEXT NOT NULL,
  sha256 TEXT,
  bytes INTEGER NOT NULL,
  has_reader INTEGER NOT NULL
);
CREATE VIRTUAL TABLE ${schema}.${TEXT_INDEX} USING fts5 (
  title, byline, site, text,
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE VIRTUAL TABLE ${schema}.${UNSPACED_INDEX} USING fts5 (
  title, byline, site, text,
  tokenize = "unicode61 remove_diacritics 2 tokenchars '${wordMarks()}'"
);
`;

const LOOKUPS = `
CREATE INDEX pages_url_key ON pages (url_key, captured_at);
CREATE INDEX pages_captured_at ON pages (captured_at);
${VERSIONS_VIEW};
CREATE TRIGGER pages_unspaced AFTER DELETE ON pages BEGIN DELETE FROM ${UNSPACED_INDEX} WHERE rowid = old.rowid; END;
CREATE TABLE ${LEFT_OUT} (folders INTEGER NOT NULL, told_at INTEGER);
`;

const DROP_LOOKUPS = `
DROP TRIGGER IF EXISTS main.pages_unspaced;
DROP VIEW IF EXISTS main.page_versions;
DROP INDEX IF EXISTS main.pages_url_key;
DROP INDEX IF EXISTS main.pages_captured_at;
DROP TABLE IF EXISTS main.${LEFT_OUT};
`;

const TEXT_TABLES = ["data", "idx", "content", "docsize", "config"] as const;

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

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

export function copyIndex(db: Database.Database, from: string, leftOut: number): void {
  db.exec(DROP_LOOKUPS);
  const old = db.prepare(`SELECT name FROM main.sqlite_master WHERE type = 'table' AND name IN ('${UNSPACED_INDEX}', '${TEXT_INDEX}', 'pages') ORDER BY name DESC`).pluck().all() as string[];
  const aside = old.filter((name) => putAside(db, name));
  createTables(db, MAIN);
  db.exec(`INSERT INTO main.pages SELECT * FROM ${from}.pages`);
  for (const index of TEXT_INDEXES) {
    for (const part of TEXT_TABLES) db.exec(`DELETE FROM main.${index}_${part}; INSERT INTO main.${index}_${part} SELECT * FROM ${from}.${index}_${part}`);
  }
  db.exec(LOOKUPS);
  if (leftOut) db.prepare(`INSERT INTO main.${LEFT_OUT} (folders) VALUES (?)`).run(leftOut);
  for (const name of aside) db.exec(`DROP TABLE main.old_${name}`);
  db.pragma(`main.application_id = ${APPLICATION_ID}`);
  db.pragma(`main.user_version = ${SCHEMA_VERSION}`);
}

function dropRow(db: Database.Database, schema: string, rowid: number): void {
  for (const table of [...TEXT_INDEXES, "pages"]) db.prepare(`DELETE FROM ${schema}.${table} WHERE rowid = ?`).run(rowid);
}

function addText(db: Database.Database, table: string, rowid: number | bigint, texts: readonly string[]): void {
  db.prepare(`INSERT INTO ${table} (rowid, title, byline, site, text) VALUES (?, ?, ?, ?, ?)`).run(rowid, ...texts);
}

export function mergeText(db: Database.Database, schema: string, how: "optimize" | "flush"): void {
  for (const index of TEXT_INDEXES) db.exec(`INSERT INTO ${schema}.${index} (${index}) VALUES ('${how}')`);
}

export function indexEntry(db: Database.Database, entry: FolderEntry, schema = MAIN): void {
  const m = entry.meta;
  const title = entry.hasUrlAsTitle ? listedUrl(m.title) : m.title;
  const write = db.transaction(() => {
    if (schema === MAIN) assertCurrent(db);
    const old = db.prepare(`SELECT rowid FROM ${schema}.pages WHERE id = ?`).get(m.id) as { rowid: number } | undefined;
    if (old) dropRow(db, schema, old.rowid);
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO ${schema}.pages (id, dir, url, url_key, host, canonical_url, title, byline, site, excerpt, lang,
                            captured_at, is_whole, version_of, tags, sha256, bytes, has_reader)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        m.id,
        entry.dir,
        listedUrl(m.url),
        urlKey(m.url),
        hostOf(m.url),
        listedCanonical(m),
        title,
        m.byline ?? null,
        m.site ?? null,
        m.excerpt ?? null,
        m.lang ?? null,
        new Date(m.capturedAt).toISOString(),
        isWhole(m) ? 1 : 0,
        m.versionOf ?? null,
        JSON.stringify(m.tags ?? []),
        m.sha256 ?? null,
        storedBytes(m),
        entry.hasReader ? 1 : 0,
      );
    const texts = [title, m.byline ?? "", m.site ?? "", entry.text].map(unmarked);
    addText(db, `${schema}.${TEXT_INDEX}`, lastInsertRowid, texts);
    if (texts.some(isUnspaced)) addText(db, `${schema}.${UNSPACED_INDEX}`, lastInsertRowid, texts.map(spread));
  });
  write.immediate();
}

export function setIndexedTags(db: Database.Database, id: string, tags: readonly string[]): void {
  db.transaction(() => {
    assertCurrent(db);
    db.prepare("UPDATE pages SET tags = ? WHERE id = ?").run(JSON.stringify(tags), id);
  }).immediate();
}

export function removeIndexed(db: Database.Database, id: string, schema = MAIN): void {
  db.transaction(() => {
    if (schema === MAIN) assertCurrent(db);
    const row = db.prepare(`SELECT rowid FROM ${schema}.pages WHERE id = ?`).get(id) as { rowid: number } | undefined;
    if (row) dropRow(db, schema, row.rowid);
  }).immediate();
}
