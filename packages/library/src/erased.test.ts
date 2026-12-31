import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { indexEntry } from "./db.ts";
import { TEXT_INDEXES } from "./index-file.ts";
import { DB_FILE, readCaptureFolder } from "./layout.ts";
import { openLibrary, type Library } from "./library.ts";
import { fileIn, holdWriteLockOn, removeLibrary, reopened, save, seededLibrary } from "./library.testkit.ts";
import type { PageRecord } from "./search.ts";
import { spread } from "./unspaced.ts";

const WORDS = { text: "jxhunter", title: "jxheadline", url: "jxaddress", tag: "jxlabel", japanese: spread("灯台") };
let tmp: string;
let lib: Library;
let page: PageRecord;
let others: Database.Database[];

beforeEach(async () => {
  others = [];
  ({ tmp, lib } = await seededLibrary());
  const html = save({ url: `https://notes.example/${WORDS.url}`, title: `The ${WORDS.title} page`, body: `The keeper wrote ${WORDS.text} in the ledger. 灯台の日誌`, savedAt: "2026-08-01T08:00:00Z" });
  page = await lib.importFile(fileIn(tmp, "secret.html", html), { tags: [WORDS.tag] });
  lib = reopened(lib);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of others) db.close();
  removeLibrary(lib, tmp);
});

function connect(): Database.Database {
  const db = new Database(join(lib.root, DB_FILE), { timeout: 0 });
  others.push(db);
  return db;
}

function wordsLeft(): string[] {
  const names = readdirSync(lib.root).filter((name) => name.startsWith(DB_FILE));
  const bytes = names.map((name) => readFileSync(join(lib.root, name), "latin1").toLowerCase()).join("\n");
  return Object.values(WORDS).filter((word) => bytes.includes(Buffer.from(word.slice(1)).toString("latin1").toLowerCase()));
}

function stopErasing(db: Database.Database): void {
  for (const index of TEXT_INDEXES) db.exec(`INSERT INTO ${index} (${index}, rank) VALUES ('secure-delete', 0)`);
}

function clearedFlag(): unknown {
  return lib.db.prepare("SELECT v FROM pages_fts_config WHERE k = 'secure-delete'").pluck().get();
}

function deleteWithoutErasing(db: Database.Database): void {
  stopErasing(db);
  const { rowid } = db.prepare("SELECT rowid FROM pages WHERE id = ?").get(page.id) as { rowid: number };
  db.prepare("DELETE FROM pages_fts WHERE rowid = ?").run(rowid);
  db.prepare("DELETE FROM pages WHERE rowid = ?").run(rowid);
  rmSync(join(lib.root, page.dir), { recursive: true });
}

function isSound(): void {
  for (const index of TEXT_INDEXES) lib.db.exec(`INSERT INTO ${index} (${index}, rank) VALUES ('integrity-check', 1)`);
}

function writtenElsewhere(mode: string): void {
  lib.db.pragma(`journal_mode = ${mode}`);
  connect().exec("UPDATE pages SET title = title || '.'");
}

it.each(["delete", "wal"])("a deleted page's words are in no byte of the index, with journal mode %s and the library still open elsewhere", (mode) => {
  writtenElsewhere(mode);
  expect(wordsLeft()).toEqual(Object.values(WORDS));
  lib.remove(page.id);
  expect(wordsLeft()).toEqual([]);
  expect(lib.search("urchins")).toHaveLength(1);
  isSound();
});

it.each(["delete", "wal"])("a tag that was taken off is in no byte of the index, with journal mode %s and the library still open elsewhere", (mode) => {
  writtenElsewhere(mode);
  lib.tag(page.id, ["a tag of its own that is longer than the one before"], [WORDS.tag]);
  expect(wordsLeft()).toEqual([WORDS.text, WORDS.title, WORDS.url, WORDS.japanese]);
});

it("the words a page had before its row was written again are in no byte of the index", () => {
  const entry = readCaptureFolder(lib.root, page.dir);
  indexEntry(lib.db, { ...entry, dir: "2026/08/none", text: "nothing", meta: { ...entry.meta, title: "None", excerpt: "", url: "https://notes.example/other", tags: [] } });
  expect(wordsLeft()).toEqual([]);
  isSound();
});

it.each(["delete", "wal"])("a reindex leaves nothing of a page whose folder is gone, and does not grow the index, with journal mode %s", (mode) => {
  writtenElsewhere(mode);
  const pages = () => lib.db.pragma("page_count", { simple: true });
  rmSync(join(lib.root, page.dir), { recursive: true });
  lib.reindex();
  const before = pages();
  expect(wordsLeft()).toEqual([]);
  lib.reindex();
  expect(pages()).toBe(before);
});

it("a page deleted right after a reindex leaves nothing", () => {
  lib.reindex();
  lib.remove(page.id);
  expect(wordsLeft()).toEqual([]);
});

it("a delete does not wait for a program that is reading, and the next open clears what it left", () => {
  writtenElsewhere("wal");
  others[0]!.exec("BEGIN; SELECT count(*) FROM pages");
  const start = performance.now();
  lib.remove(page.id);
  expect(performance.now() - start).toBeLessThan(3000);
  others[0]!.exec("COMMIT");
  lib = reopened(lib);
  expect(wordsLeft()).toEqual([]);
});

it("a delete stands when the write-ahead log cannot be emptied", () => {
  const pragma = lib.db.pragma.bind(lib.db);
  vi.spyOn(lib.db, "pragma").mockImplementation((source, options) => {
    if (source.startsWith("wal_checkpoint")) throw new Error("disk I/O error");
    return pragma(source, options);
  });
  expect(lib.remove(page.id).id).toBe(page.id);
  expect(lib.list()).toHaveLength(3);
});

it.each(["delete", "wal"])("opening a library whose index did not erase clears what earlier deletes left, with journal mode %s", (mode) => {
  writtenElsewhere(mode);
  deleteWithoutErasing(connect());
  expect(wordsLeft()).toEqual(Object.values(WORDS));
  lib = reopened(lib);
  expect(wordsLeft()).toEqual([]);
  expect(lib.list()).toHaveLength(3);
  expect(lib.search("urchins")).toHaveLength(1);
  isSound();
});

it("an index of the version before is built again once, with every page and nothing of a deleted one", () => {
  const kept = lib.list({ allVersions: true }).filter((p) => p.id !== page.id);
  const old = connect();
  deleteWithoutErasing(old);
  old.exec("DROP VIEW page_versions; DROP TABLE pages_left_out; ALTER TABLE pages DROP COLUMN is_whole; PRAGMA user_version = 3");
  expect(wordsLeft()).toEqual(Object.values(WORDS));
  lib = reopened(lib);
  expect(lib.list({ allVersions: true })).toEqual(kept);
  expect(wordsLeft()).toEqual([]);
  isSound();
  lib.db.exec("UPDATE pages SET title = 'not built again'");
  lib = reopened(lib);
  expect(lib.list().map((p) => p.title)).toEqual(kept.map(() => "not built again"));
});

function onExec(part: string, during: (run: () => void) => void): void {
  const { exec } = Database.prototype;
  vi.spyOn(Database.prototype, "exec").mockImplementation(function (this: Database.Database, sql) {
    if (sql.includes(part)) during(() => exec.call(this, sql));
    else exec.call(this, sql);
    return this;
  });
}

it.each(["'optimize'", "VACUUM"])("what another program deletes right after the %s of a clearing is cleared by the next open", (step) => {
  stopErasing(connect());
  let deleted = false;
  onExec(step, (run) => {
    run();
    if (!deleted) deleteWithoutErasing(others[0]!);
    deleted = true;
  });
  lib = reopened(lib);
  vi.restoreAllMocks();
  expect(clearedFlag()).toBe(0);
  lib = reopened(lib);
  expect(clearedFlag()).toBe(1);
  expect(wordsLeft()).toEqual([]);
});

it("no other program can write between the last look for its writes and the mark that the index is clean", () => {
  stopErasing(connect());
  const { pragma } = Database.prototype;
  const writes: string[] = [];
  vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, source, options) {
    const value = pragma.call(this, source, options);
    if (source !== "main.data_version") return value;
    try {
      others[0]!.exec("BEGIN IMMEDIATE; ROLLBACK");
      writes.push("let in");
    } catch {
      writes.push("kept out");
    }
    return value;
  });
  lib = reopened(lib);
  expect(writes).toEqual(["let in", "kept out"]);
});

it("an open that builds the index says nothing when another program writes while it is cleared, and the next open clears what that one deleted", () => {
  connect().pragma("user_version = 0");
  let clearings = 0;
  onExec("VACUUM", (vacuum) => {
    vacuum();
    if (clearings++) deleteWithoutErasing(others[0]!);
    else others[0]!.exec("UPDATE pages SET title = title || '.'");
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  lib = reopened(lib);
  expect(warn).not.toHaveBeenCalled();
  expect(clearedFlag()).toBe(0);
  expect(wordsLeft()).toContain(WORDS.text);
  vi.restoreAllMocks();
  lib = reopened(lib);
  expect(clearedFlag()).toBe(1);
  expect(wordsLeft()).toEqual([]);
});

it("a delete says so when another program wrote while the index was cleared", () => {
  stopErasing(connect());
  onExec("VACUUM", (vacuum) => {
    vacuum();
    others[0]!.exec("UPDATE pages SET title = title || '.'");
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  lib.remove(page.id);
  expect(warn.mock.calls).toEqual([[expect.stringContaining("another program wrote to the index meanwhile")]]);
});

it.each<[string, () => unknown]>([
  ["delete", () => lib.remove(page.id)],
  ["reindex", () => {
    rmSync(join(lib.root, page.dir), { recursive: true });
    lib.reindex();
  }],
])("a %s that has no room to clear the index says so and stands, and the next open clears it", (_, change) => {
  stopErasing(connect());
  onExec("VACUUM", () => {
    throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  change();
  expect(warn.mock.calls).toEqual([[expect.stringContaining("(database or disk is full): run pa reindex")]]);
  expect(wordsLeft()).toContain(WORDS.title);
  vi.restoreAllMocks();
  lib = reopened(lib);
  expect(lib.list()).toHaveLength(3);
  expect(wordsLeft()).toEqual([]);
});

it("a delete that finds an uncleared index busy fails after one wait", () => {
  stopErasing(connect());
  others.push(holdWriteLockOn(lib));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  lib = reopened(lib, { busyTimeoutMs: 0 });
  expect(() => lib.remove(page.id)).toThrow("database is locked");
  expect(warn).not.toHaveBeenCalled();
});

it("a cut-off delete that the next open settles leaves nothing in a write-ahead log", () => {
  writtenElsewhere("wal");
  renameSync(join(lib.root, page.dir), join(lib.root, `.deleted-${page.id}-1`));
  lib = reopened(lib);
  expect(lib.list()).toHaveLength(3);
  expect(wordsLeft()).toEqual([]);
});

it("damage that is found while an index is cleared sets it aside, and the pages are listed again", () => {
  const db = connect();
  stopErasing(db);
  const at = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'pages_url_key'").pluck().get() as number;
  const size = db.pragma("page_size", { simple: true }) as number;
  db.close();
  lib.close();
  const bytes = readFileSync(join(lib.root, DB_FILE)).fill(0x5a, (at - 1) * size, at * size);
  writeFileSync(join(lib.root, DB_FILE), bytes);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  lib = openLibrary(lib.root);
  expect(readdirSync(lib.root).filter((name) => name.includes(".bad-"))).toHaveLength(1);
  expect(lib.list()).toHaveLength(4);
});

it("an index that is busy when it is opened is cleared by the next delete", () => {
  deleteWithoutErasing(connect());
  const other = holdWriteLockOn(lib);
  others.push(other);
  lib = reopened(lib);
  expect(lib.list()).toHaveLength(3);
  expect(wordsLeft()).toEqual(Object.values(WORDS));
  other.exec("ROLLBACK");
  lib.remove(lib.list()[0]!.id);
  expect(wordsLeft()).toEqual([]);
});

it("an index that was cleared once is not written again by an open", () => {
  const before = connect().pragma("data_version", { simple: true });
  const other = openLibrary(lib.root);
  other.close();
  expect(others[0]!.pragma("data_version", { simple: true })).toBe(before);
});
