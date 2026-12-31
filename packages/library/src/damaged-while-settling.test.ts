import { existsSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { removeIndexed } from "./db.ts";
import { DB_FILE } from "./layout.ts";
import { openLibrary, type Library } from "./library.ts";
import type { PageRecord } from "./search.ts";
import { hiddenIn, markIn, newLibrary, page, removeLibrary } from "./saving.testkit.ts";

let root: string;
let lib: Library;
let saved: PageRecord;

beforeEach(async () => {
  ({ root, lib } = newLibrary());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  ({ page: saved } = await lib.importHtml(page(), { tags: ["kelp"] }));
});

afterEach(() => {
  removeLibrary(lib, root);
});

const setAside = () => readdirSync(root).filter((name) => name.startsWith(`${DB_FILE}.bad-`) && !name.endsWith("-journal"));

const failsOnce = (query: string, code: string) => {
  const prepare = lib.db.prepare.bind(lib.db);
  let failed = false;
  vi.spyOn(lib.db, "prepare").mockImplementation((sql: string) => {
    if (!failed && lib.db.inTransaction && sql.startsWith(query)) {
      failed = true;
      throw new Database.SqliteError("the index failed", code);
    }
    return prepare(sql) as never;
  });
};

const cutOff = {
  "a delete": ["SELECT dir FROM pages", () => renameSync(join(root, saved.dir), join(root, `.deleting-${saved.id}-1`))],
  "a save": [
    "SELECT id, dir FROM pages WHERE url_key = ? AND sha256",
    () => {
      removeIndexed(lib.db, saved.id);
      markIn(root, saved);
    },
  ],
  "a tag change": ["SELECT id, dir FROM pages WHERE id", () => writeFileSync(join(root, `.tagging-${saved.id}-1`), "")],
} as const;

describe("a reindex that settles what was cut off", () => {
  it.each(Object.entries(cutOff))("sets a damaged index aside, and is enough on its own: %s", (_, [query, cut]) => {
    cut();
    failsOnce(query, "SQLITE_CORRUPT_INDEX");
    expect(lib.reindex()).toEqual({ indexed: 1, skipped: [] });
    expect(setAside()).toHaveLength(1);
    expect(lib.get(saved.id)).toMatchObject({ dir: saved.dir, tags: ["kelp"] });
    expect(existsSync(lib.pathOf(saved))).toBe(true);
    expect(hiddenIn(root)).toEqual([]);
  });

  it.each(Object.entries(cutOff))("ends at an I/O error of an index that is still in its place, and leaves that there: %s", (_, [query, cut]) => {
    cut();
    failsOnce(query, "SQLITE_IOERR_WRITE");
    expect(() => lib.reindex()).toThrow("the index failed");
    expect(setAside()).toEqual([]);
    expect(lib.reindex()).toEqual({ indexed: 1, skipped: [] });
    expect(lib.get(saved.id)).toMatchObject({ dir: saved.dir, tags: ["kelp"] });
    expect(hiddenIn(root)).toEqual([]);
  });

  it("sets a damaged index aside when the tags of a page that was saved again are passed on", async () => {
    const aside = join(root, "aside");
    renameSync(join(root, saved.dir), aside);
    removeIndexed(lib.db, saved.id);
    const { page: again } = await lib.importHtml(page());
    renameSync(aside, join(root, `.deleting-${saved.id}-1`));
    failsOnce("UPDATE pages SET tags", "SQLITE_CORRUPT_INDEX");
    expect(lib.reindex()).toEqual({ indexed: 1, skipped: [] });
    expect(setAside()).toHaveLength(1);
    expect(lib.list()).toMatchObject([{ id: again.id, tags: ["kelp"] }]);
    expect(hiddenIn(root)).toEqual([]);
  });

  it("goes on in the new index when another process sets the old one aside before the tags are in it", () => {
    cutOff["a tag change"][1]();
    const prepare = lib.db.prepare.bind(lib.db);
    let moved = false;
    vi.spyOn(lib.db, "prepare").mockImplementation((sql: string) => {
      const statement = prepare(sql);
      if (moved || !lib.db.inTransaction || !sql.startsWith(cutOff["a tag change"][0])) return statement as never;
      moved = true;
      prepare("UPDATE pages SET tags = '[]'").run();
      for (const suffix of ["-journal", ""]) renameSync(join(root, DB_FILE + suffix), join(root, `${DB_FILE}.bad-1${suffix}`));
      openLibrary(root).close();
      return statement as never;
    });
    expect(lib.reindex()).toEqual({ indexed: 1, skipped: [] });
    expect(moved).toBe(true);
    expect(lib.get(saved.id).tags).toEqual(["kelp"]);
    expect(hiddenIn(root)).toEqual([]);
  });
});
