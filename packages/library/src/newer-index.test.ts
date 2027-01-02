import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { META_FILE } from "@page-archiver/core";
import { SCHEMA_VERSION } from "./db.ts";
import { listedTwin, removePage, settleDeletes } from "./deletes.ts";
import { clearOnce } from "./erase.ts";
import { DB_FILE, readCaptureFolder } from "./layout.ts";
import { type Library } from "./library.ts";
import { ARTICLES, failure, leftoversIn, removeLibrary, save, seededLibrary } from "./library.testkit.ts";
import { writeCarried } from "./marks.ts";
import { settleSaves } from "./saves.ts";
import { DEAD, markIn, twinIn } from "./saving.testkit.ts";
import { type PageRecord } from "./search.ts";
import { changeTags, settleTags } from "./tags.ts";

const disk = vi.hoisted(() => ({ beforeTheNextTry: null as (() => void) | null, atTheNextLook: null as (() => void) | null }));

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const renameAcross = (from: string, to: string) => {
    const { beforeTheNextTry } = disk;
    if (!beforeTheNextTry || !to.includes("/.deleted-")) return fs.renameSync(from, to);
    throw Object.defineProperty(new Error("EXDEV: cross-device link not permitted"), "code", {
      get() {
        beforeTheNextTry();
        disk.beforeTheNextTry = null;
        return "EXDEV";
      },
    });
  };
  const readdirSync = (...args: Parameters<typeof fs.readdirSync>) => {
    const look = disk.atTheNextLook;
    disk.atTheNextLook = null;
    look?.();
    return fs.readdirSync(...args);
  };
  return { ...fs, renameSync: renameAcross, readdirSync };
});

const NEWER = `DROP VIEW page_versions; ALTER TABLE pages RENAME COLUMN dir TO folder; ALTER TABLE pages RENAME COLUMN captured_at TO at; ALTER TABLE pages RENAME COLUMN url_key TO address; PRAGMA user_version = ${SCHEMA_VERSION + 1}`;
const REFUSED = "library.db was made by a newer version of pa: update this one, and start pa serve again if it runs; to stay with this version, move library.db out of the library and run pa reindex";
const BACK = "; if the page is in the list again after that, delete it again";
const KELP = ARTICLES[1]!;

let tmp: string;
let lib: Library;
let other: Database.Database;
let page: PageRecord;

beforeEach(async () => {
  ({ tmp, lib } = await seededLibrary());
  other = new Database(join(lib.root, DB_FILE));
  page = lib.list().find((p) => p.url === KELP.url)!;
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(disk, { beforeTheNextTry: null, atTheNextLook: null });
  other.close();
  removeLibrary(lib, tmp);
});

const replaceIndex = () => void other.exec(NEWER);
const count = () => other.prepare("SELECT count(*) FROM pages").pluck().get();

function whenRunAgain<T>(use: (db: Database.Database) => T): T {
  try {
    use(lib.db);
  } catch {
    replaceIndex();
    return use(lib.db);
  }
  replaceIndex();
  return use(lib.db);
}

function after(method: "exec" | "pragma", sql: string, use: () => void): void {
  const real = lib.db[method] as (...args: unknown[]) => unknown;
  let isDone = false;
  vi.spyOn(lib.db, method).mockImplementation(function (this: Database.Database, ...args: unknown[]) {
    const result = real.apply(this, args);
    if (args[0] === sql && !isDone) {
      isDone = true;
      use();
    }
    return result as never;
  });
}

describe("an index that a newer version of pa replaces after the check", () => {
  it.each<[string, () => unknown]>([
    ["the look for a copy with the same bytes", () => listedTwin(lib.db, lib.root, readCaptureFolder(lib.root, page.dir).meta)],
    ["a cut-off delete whose page is not listed", () => {
      renameSync(lib.pathOf(page, ""), join(lib.root, `.deleting-${page.id}-1`));
      return settleDeletes(lib.db, lib.root);
    }],
    ["a cut-off delete whose files are to be erased", () => {
      renameSync(lib.pathOf(page, ""), join(lib.root, `.deleted-${page.id}-1`));
      return settleDeletes(lib.db, lib.root);
    }],
  ])("is refused, not read: %s", (_, use) => {
    replaceIndex();
    expect(use).toThrow(REFUSED);
    expect(count()).toBe(3);
  });

  it("is refused when it comes between the two looks for a copy", () => {
    const { meta } = readCaptureFolder(lib.root, page.dir);
    const replacing = Object.defineProperty({ ...meta, sha256: "other" }, "sourceSha256", {
      get() {
        if (other.pragma("user_version", { simple: true }) === SCHEMA_VERSION) replaceIndex();
        return "source";
      },
    });
    expect(() => listedTwin(lib.db, lib.root, replacing)).toThrow(REFUSED);
  });

  it("keeps the mark of a cut-off tag change when that index does not list the page", () => {
    const mark = join(lib.root, `.tagging-${page.id}-1`);
    writeFileSync(mark, "");
    replaceIndex();
    other.prepare("DELETE FROM pages WHERE id = ?").run(page.id);
    expect(() => settleTags(lib.db, lib.root)).toThrow(REFUSED);
    expect(existsSync(mark)).toBe(true);
  });

  it("is refused before a cut-off save whose copy cannot be moved aside is listed after all", () => {
    const copy = twinIn(lib.root, page);
    markIn(lib.root, copy);
    writeCarried(lib.root, `.saving-${copy.id}-${DEAD}`, { had: [], own: [], lost: [], from: page.id, fromDir: page.dir, fromLatest: false });
    disk.beforeTheNextTry = replaceIndex;
    expect(() => settleSaves(lib.db, lib.root)).toThrow(REFUSED);
    expect(disk.beforeTheNextTry).toBeNull();
  });

  it.each([
    ["the count", () => {}],
    ["the folders that were skipped", () => writeFileSync(lib.pathOf(page, META_FILE), "{")],
  ])("is refused by a reindex that has just built one: %s", (_, arrange) => {
    arrange();
    after("exec", "DETACH beside", () => (disk.atTheNextLook = replaceIndex));
    expect(() => lib.reindex()).toThrow(REFUSED);
  });

  it.each<[string, "pragma" | "exec", string]>([
    ["before the merge", "pragma", "main.data_version"],
    ["while the file is written anew", "exec", "VACUUM"],
  ])("is refused by the clearing of removed text, also without one of the text indexes: %s", (_, method, sql) => {
    other.exec("INSERT INTO pages_fts (pages_fts, rank) VALUES ('secure-delete', 0)");
    after(method, sql, () => other.exec(`DROP TRIGGER pages_unspaced; DROP TABLE pages_fts_unspaced; PRAGMA user_version = ${SCHEMA_VERSION + 1}`));
    const onFailure = vi.fn();
    expect(() => clearOnce(lib.db, onFailure)).toThrow(REFUSED);
    expect(onFailure).not.toHaveBeenCalled();
  });
});

describe("what is left to do when a newer version's index cannot take a change", () => {
  it("gives the reason for a page saved and not listed, and not a reindex, which would be refused too", async () => {
    const { archive } = await lib.importHtml(save({ ...KELP, url: "https://blog.example/other" }));
    const fresh = { ...archive, meta: { ...archive.meta, id: "0new00new000", sha256: "0".repeat(64) } };
    replaceIndex();
    await expect(lib.add(fresh)).rejects.toThrow(failure("saved-unlisted", new RegExp(`^saved to 2026/05/\\S+, but not indexed: ${REFUSED}$`)));
  });

  it("gives the reason for tags written and not listed", () => {
    expect(() => changeTags(whenRunAgain, lib.root, page.id, ["kelp"], [])).toThrow(failure("tags-unlisted", new RegExp(`^tags saved, but not indexed: ${REFUSED}$`)));
  });

  it("gives the reason for files of a deleted page that are not erased", () => {
    after("pragma", "wal_checkpoint(TRUNCATE)", replaceIndex);
    expect(() => lib.remove(page.id)).toThrow(failure("delete-unfinished", new RegExp(`^the page left the list, but its files are still in \\.deleting-${page.id}-\\d+: ${REFUSED}${BACK}$`)));
    expect(leftoversIn(lib)).toHaveLength(1);
  });

  it("gives the reason when it cannot see whether a deleted page is back", () => {
    after("pragma", "wal_checkpoint(TRUNCATE)", () => leftoversIn(lib).forEach((name) => rmSync(join(lib.root, name), { recursive: true })));
    after("exec", "ROLLBACK", replaceIndex);
    expect(() => lib.remove(page.id)).toThrow(
      failure("delete-unfinished", new RegExp(`^the page left the list, but another process moved its files meanwhile, and the list cannot be read to see if it is back: ${REFUSED}${BACK}$`)),
    );
  });

  it("gives the reason when the files of a failed delete are back and not listed", () => {
    const { exec } = lib.db;
    vi.spyOn(lib.db, "exec").mockImplementation(function (this: Database.Database, sql) {
      if (sql === "COMMIT") throw new Error("no room");
      return exec.call(this, sql);
    });
    expect(() => removePage(whenRunAgain, lib.root, page.id)).toThrow(failure("delete-undone", new RegExp(`^not deleted: the files are back in ${page.dir}, but not indexed: ${REFUSED}$`)));
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });
});
