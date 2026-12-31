import { chmodSync, cpSync, lstatSync, mkdirSync, readdirSync, renameSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { DB_FILE } from "./layout.ts";
import { openLibrary, type Library } from "./library.ts";
import { ARTICLES, fileIn, removeLibrary, save, seededLibrary } from "./library.testkit.ts";

const BUILT = "INSERT INTO beside.pages_fts (pages_fts) VALUES ('optimize')";
const CAUGHT_UP = "INSERT INTO beside.pages_fts (pages_fts) VALUES ('flush')";
const COPIED = "DROP TABLE main.old_pages";
let tmp: string;
let lib: Library;
const path = () => join(lib.root, DB_FILE);
const titles = (l: Library) => l.list().map((p) => p.title).sort();
const checkText = (l: Library) => l.db.exec("INSERT INTO pages_fts (pages_fts, rank) VALUES ('integrity-check', 1)");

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
