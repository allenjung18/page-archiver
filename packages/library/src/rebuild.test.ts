import { chmodSync, cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { META_FILE } from "@page-archiver/core";
import { DB_FILE } from "./layout.ts";
import { openLibrary, type Library } from "./library.ts";
import { ensureIndex } from "./rebuild.ts";
import { ARTICLES, fileIn, removeLibrary, save, seededLibrary } from "./library.testkit.ts";

const BUILT = "INSERT INTO beside.pages_fts (pages_fts) VALUES ('optimize')";
const CAUGHT_UP = "INSERT INTO beside.pages_fts (pages_fts) VALUES ('flush')";
const COPIED = "DROP TABLE main.old_pages";
let tmp: string;
let lib: Library;
const path = () => join(lib.root, DB_FILE);
const titles = (l: Library) => l.list().map((p) => p.title).sort();
const checkText = (l: Library) => {
  for (const index of ["pages_fts", "pages_fts_unspaced"]) l.db.exec(`INSERT INTO ${index} (${index}, rank) VALUES ('integrity-check', 1)`);
};

beforeEach(async () => {
  ({ tmp, lib } = await seededLibrary());
});

afterEach(() => {
  vi.restoreAllMocks();
  removeLibrary(lib, tmp);
});

function once(after: string, run: () => void): void {
  const exec = Database.prototype.exec;
  let ran = false;
  vi.spyOn(Database.prototype, "exec").mockImplementation(function (this: Database.Database, sql) {
    exec.call(this, sql);
    if (!ran && sql === after) {
      ran = true;
      run();
    }
    return this;
  });
}

it("a reindex leaves readers and writers free while it builds, and keeps what they did", () => {
  const other = openLibrary(lib.root, { busyTimeoutMs: 0 });
  const [first, second] = other.list();
  let seen = 0;
  once(BUILT, () => {
    seen = other.list().length;
    other.tag(first!.id, ["late"]);
    other.remove(second!.id);
  });
  expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
  expect(seen).toBe(3);
  for (const l of [lib, other]) {
    expect(l.list({ tags: ["late"] }).map((p) => p.id)).toEqual([first!.id]);
    expect(titles(l)).toHaveLength(2);
    checkText(l);
  }
  other.close();
});

it.each([
  ["while the new index is built", BUILT],
  ["while the old one is put aside", "ALTER TABLE main.pages_fts RENAME TO old_pages_fts"],
  ["while the new index is copied in", COPIED],
])("a reindex that ends %s leaves the old index whole", (_, step) => {
  const killed = join(tmp, "killed");
  const before = titles(lib);
  const files = readdirSync(lib.root);
  let there: string[] = [];
  lib.db.pragma("main.cache_size = -123");
  once(step, () => {
    cpSync(lib.root, killed, { recursive: true });
    there = readdirSync(killed).filter((name) => name !== `${DB_FILE}-journal`);
    throw new Error("disk full");
  });
  expect(() => lib.reindex()).toThrow("disk full");
  expect(there, "no other file, so none to clear up").toEqual(files);
  const next = openLibrary(killed);
  for (const l of [lib, next]) {
    expect(titles(l)).toEqual(before);
    checkText(l);
    expect(l.reindex().indexed).toBe(3);
  }
  next.close();
  expect(lib.db.pragma("main.cache_size", { simple: true })).toBe(-123);
  expect(() => lib.db.exec("DELETE FROM pages_fts_data"), "the tables of the text index are guarded again").toThrow(/may not be modified/);
});

it("two reindexes at once both end well, and keep a tag written between them", () => {
  const other = openLibrary(lib.root);
  const { id } = lib.list()[0]!;
  once(BUILT, () => {
    expect(other.reindex().indexed).toBe(3);
    other.tag(id, ["between"]);
  });
  expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
  for (const l of [lib, other]) expect(l.list({ tags: ["between"] }).map((p) => p.id)).toEqual([id]);
  other.close();
});

it.each(["DELETE", "WAL"])("in %s mode a library that reindexed goes on saving and searching, and so does one that was open", async (mode) => {
  lib.db.pragma(`journal_mode = ${mode}`);
  const other = openLibrary(lib.root);
  expect(other.search("zanzibarite")).toHaveLength(1);
  lib.reindex();
  for (const [l, word] of [[lib, "quokka"], [other, "wombat"]] as const) {
    await l.importFile(fileIn(tmp, `${word}.html`, save({ ...ARTICLES[0]!, url: `https://x.example/${word}`, body: `About the ${word}.` })));
    for (const reader of [lib, other]) {
      expect(reader.search(word)).toHaveLength(1);
      expect(reader.search("zanzibarite")).toHaveLength(1);
      checkText(reader);
    }
  }
  other.close();
});

it("a reindex keeps the index file, its permissions and a link to it", () => {
  const elsewhere = join(tmp, "elsewhere");
  mkdirSync(elsewhere);
  const real = join(elsewhere, "real.db");
  renameSync(path(), real);
  symlinkSync(real, path());
  chmodSync(real, 0o600);
  const { ino } = statSync(real);
  expect(lib.reindex().indexed).toBe(3);
  expect(lstatSync(path()).isSymbolicLink()).toBe(true);
  expect(readdirSync(elsewhere)).toEqual(["real.db"]);
  expect(statSync(real)).toMatchObject({ ino });
  expect(statSync(real).mode & 0o777).toBe(0o600);
});

it("no other writer comes between the last look at the folders and the copy", () => {
  const other = new Database(path(), { timeout: 0 });
  let begin: unknown;
  once(CAUGHT_UP, () => {
    try {
      other.exec("BEGIN IMMEDIATE");
    } catch (err) {
      begin = err;
    }
  });
  lib.reindex();
  other.close();
  expect(begin).toMatchObject({ code: "SQLITE_BUSY" });
});

it("an open of an index from before the index of unspaced text builds it anew, once, and finds what it found and more", async () => {
  await lib.importFile(fileIn(tmp, "both.html", save({ url: "https://u.example/1", title: "Both", body: "un<em>believ</em>able 東京に住む", savedAt: "2026-08-01T00:00:00Z" })));
  lib.db.exec("DROP TABLE pages_fts_unspaced; DELETE FROM pages_fts; INSERT INTO pages_fts (rowid, title, text) SELECT rowid, title, 'zanzibarite unbeliev able' FROM pages");
  lib.db.pragma("user_version = 2");
  lib.close();
  const exec = vi.spyOn(Database.prototype, "exec");
  lib = openLibrary(lib.root);
  const found = (query: string) => lib.search(query).map((h) => h.title);
  expect(["zanzibarite", "fog bell", "unbelievable", "東京"].map(found)).toEqual([["Kelp in Winter"], ["The Fog Bell"], ["Both"], ["Both"]]);
  lib.close();
  lib = openLibrary(lib.root);
  expect(exec.mock.calls.filter(([sql]) => sql === BUILT)).toHaveLength(1);
});

it("a page damaged while an open builds the index is counted as left out", () => {
  const meta = lib.pathOf(lib.list()[0]!, META_FILE);
  lib.close();
  rmSync(path());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  once(BUILT, () => writeFileSync(meta, "{"));
  lib = openLibrary(lib.root);
  expect(lib.list()).toHaveLength(2);
  expect(vi.mocked(console.warn).mock.calls).toEqual([[expect.stringMatching(/^1 folder was left out /)]]);
});

it("an open that finds the index built by another meanwhile keeps that one", () => {
  lib.db.pragma("user_version = 1");
  lib.close();
  once(BUILT, () => {
    const other = openLibrary(lib.root);
    other.db.exec("UPDATE pages SET title = 'built by the other'");
    other.close();
  });
  lib = openLibrary(lib.root);
  expect(titles(lib)).toEqual(Array(3).fill("built by the other"));
});

it("readers go on while the new index is copied in", () => {
  const other = openLibrary(lib.root, { busyTimeoutMs: 0 });
  lib.db.pragma("main.cache_size = 1");
  let seen = 0;
  once(COPIED, () => {
    seen = other.list().length;
  });
  lib.reindex();
  other.close();
  expect(seen).toBe(3);
});

it("a page whose meta.json goes wrong while the new index is built is skipped", () => {
  const { dir } = lib.list()[0]!;
  const file = join(lib.root, dir, META_FILE);
  once(BUILT, () => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), site: 7 })));
  expect(lib.reindex()).toEqual({ indexed: 2, skipped: [{ dir, reason: expect.stringContaining("has a site that is not text") }] });
});

it("an index that another process finished while this one waited for the lock is not built again", () => {
  lib.db.pragma("user_version = 1");
  const transaction = lib.db.transaction.bind(lib.db);
  vi.spyOn(lib.db, "transaction").mockImplementationOnce(transaction).mockImplementationOnce((run) => {
    openLibrary(lib.root).close();
    return transaction(run);
  });
  const ran = vi.spyOn(Database.prototype, "exec");
  expect(ensureIndex(lib.db, lib.root)).toBeNull();
  expect(ran.mock.calls.filter(([sql]) => sql === BUILT)).toHaveLength(1);
});

it("an index that has to be built is not begun while another process writes", () => {
  lib.db.pragma("user_version = 1");
  lib.close();
  const other = new Database(path());
  other.exec("BEGIN IMMEDIATE");
  let built = false;
  once(BUILT, () => {
    built = true;
  });
  expect(() => openLibrary(lib.root, { busyTimeoutMs: 0 })).toThrow(/locked/);
  other.close();
  expect(built).toBe(false);
});

describe.each(["data", "idx", "content", "docsize", "config"])("an index that lost its pages_fts_%s table", (part) => {
  beforeEach(() => {
    lib.db.unsafeMode(true);
    lib.db.exec(`DROP TABLE pages_fts_${part}`);
  });

  it("is built anew by a reindex", () => {
    expect(lib.reindex().indexed).toBe(3);
  });

  it("is built anew by an open of an outdated one", () => {
    lib.db.pragma("user_version = 1");
    lib.close();
    lib = openLibrary(lib.root);
  });

  afterEach(() => {
    expect(lib.search("zanzibarite")).toHaveLength(1);
    checkText(lib);
  });
});

it("a reindex leaves the views and tables that someone added as they were, whatever their names", () => {
  lib.db.exec("CREATE VIEW mine AS SELECT title FROM pages");
  expect(lib.reindex().indexed).toBe(3);
  lib.db.exec("CREATE VIEW broken AS SELECT * FROM nowhere; CREATE TABLE old_pages_fts (a); CREATE VIEW old_pages AS SELECT 1");
  expect(lib.reindex().indexed).toBe(3);
  expect(lib.db.prepare("SELECT * FROM mine").all()).toHaveLength(3);
  for (const theirs of ["old_pages_fts", "old_pages"]) expect(() => lib.db.prepare(`SELECT * FROM ${theirs}`)).not.toThrow();
  expect(lib.db.pragma("legacy_alter_table", { simple: true })).toBe(0);
});
