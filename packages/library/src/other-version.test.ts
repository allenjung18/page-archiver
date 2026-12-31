import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { indexEntry, openIndex, rebuildIndex, removeIndexed, SCHEMA_VERSION, setIndexedTags } from "./db.ts";
import { settleDeletes } from "./deletes.ts";
import { clearOnce } from "./erase.ts";
import { DB_FILE, readCaptureFolder } from "./layout.ts";
import { openLibrary, type Library } from "./library.ts";
import { ARTICLES, fileIn, removeLibrary, save, seededLibrary } from "./library.testkit.ts";
import { findPage, listFacets, listPages, searchPages } from "./search.ts";
import { previousVersion, versionsOf } from "./versions.ts";

let tmp: string;
let lib: Library;
let other: Database.Database;

const OLDER = `DROP VIEW page_versions; DROP TRIGGER pages_unspaced; DROP TABLE pages_fts_unspaced; DELETE FROM pages_fts; PRAGMA user_version = ${SCHEMA_VERSION - 1}`;
const NEWER = `DROP VIEW page_versions; ALTER TABLE pages RENAME COLUMN is_whole TO state; PRAGMA user_version = ${SCHEMA_VERSION + 1}`;
const REFUSED = "library.db was made by a newer version of pa: update this one, and start pa serve again if it runs; to stay with this version, move library.db out of the library and run pa reindex";
const KELP = ARTICLES[1]!;

const versionIn = () => other.pragma("user_version", { simple: true });
const kelp = () => listPages(lib.db).find((p) => p.url === KELP.url)!;
const again = () => fileIn(tmp, "again.html", save({ ...KELP, savedAt: "2026-09-02T09:00:00Z" }));

beforeEach(async () => {
  ({ tmp, lib } = await seededLibrary());
  other = new Database(join(lib.root, DB_FILE));
});

afterEach(() => {
  vi.restoreAllMocks();
  other.close();
  removeLibrary(lib, tmp);
});

const USES: Array<[string, (id: string) => unknown, unknown]> = [
  ["a list", () => lib.list().length, 3],
  ["a search", () => lib.search("zanzibarite").length, 1],
  ["a page", (id) => lib.get(id).title, KELP.title],
  ["the filters", () => lib.facets().tags, [{ name: "sea", count: 3 }, { name: "news", count: 1 }]],
  ["the versions of a page", () => lib.versions(KELP.url).length, 1],
  ["a tag", (id) => lib.tag(id, ["kelp"]).tags, ["sea", "kelp"]],
  ["a save", async () => (await lib.importFile(again())).version, 2],
  ["a delete", (id) => [lib.remove(id).id === id, lib.list().length], [true, 2]],
  ["a reindex", () => lib.reindex().indexed, 3],
];

describe("an open library whose index another version of pa has rebuilt", () => {
  it.each(USES)("builds an earlier version's index anew for %s", async (_, use, expected) => {
    const { id } = kelp();
    other.exec(OLDER);
    expect(await use(id)).toEqual(expected);
    expect(versionIn()).toBe(SCHEMA_VERSION);
  });

  it.each(USES)("refuses a later version's index for %s, and leaves the library as it is", async (_, use) => {
    const { id, dir } = kelp();
    other.exec(NEWER);
    await expect((async () => use(id))()).rejects.toThrow(REFUSED);
    expect(versionIn()).toBe(SCHEMA_VERSION + 1);
    expect(other.prepare("SELECT tags, state FROM pages WHERE id = ?").get(id)).toEqual({ tags: '["sea"]', state: 1 });
    expect(other.prepare("SELECT count(*) FROM pages").pluck().get()).toBe(3);
    expect(readCaptureFolder(lib.root, dir).meta.tags).toEqual(["sea"]);
  });

  it("refuses to open a later version's index", () => {
    other.exec(NEWER);
    expect(() => openLibrary(lib.root)).toThrow(REFUSED);
    expect(versionIn()).toBe(SCHEMA_VERSION + 1);
  });

  it("goes on once the index is of its own version again", () => {
    other.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    expect(() => lib.list()).toThrow(REFUSED);
    other.pragma(`user_version = ${SCHEMA_VERSION}`);
    expect(lib.list()).toHaveLength(3);
  });

  it.each<[string, (db: Database.Database, id: string, dir: string) => unknown]>([
    ["a list", (db) => listPages(db)],
    ["a search", (db) => searchPages(db, "zanzibarite")],
    ["a page", (db, id) => findPage(db, id)],
    ["the filters", (db) => listFacets(db)],
    ["the version before", (db) => previousVersion(db, KELP.url, "2027-01-01T00:00:00.000Z")],
    ["the versions of a page", (db) => versionsOf(db, KELP.url)],
    ["a new entry", (db, _, dir) => indexEntry(db, readCaptureFolder(lib.root, dir))],
    ["new tags", (db, id) => setIndexedTags(db, id, ["kelp"])],
    ["a removal", (db, id) => removeIndexed(db, id)],
    ["the clearing of removed text", (db) => clearOnce(db, () => {})],
    ["a cut-off delete is settled", (db, id, dir) => {
      const set = join(lib.root, `.deleting-${id}-1`);
      if (existsSync(join(lib.root, dir))) {
        renameSync(join(lib.root, dir), set);
        db.prepare("DELETE FROM pages WHERE id = ?").run(id);
      }
      expect(settleDeletes(db, lib.root)).toEqual([]);
    }],
  ])("starts again when that happens after the check and before %s", (_, use) => {
    const { id, dir } = kelp();
    const index = openIndex(lib.root);
    const versions: unknown[] = [];
    index.run((db) => {
      versions.push(db.pragma("user_version", { simple: true }));
      if (versions.length === 1) other.pragma(`user_version = ${SCHEMA_VERSION - 1}`);
      use(db, id, dir);
    });
    index.close();
    expect(versions).toEqual([SCHEMA_VERSION, SCHEMA_VERSION]);
    expect(versionIn()).toBe(SCHEMA_VERSION);
  });

  it("gives a use of its own no index of another version, and lets it run when the index is locked", () => {
    const index = openIndex(lib.root);
    const pages = () => index.run((db) => [db.pragma("user_version", { simple: true }), db.prepare("SELECT count(*) FROM pages").pluck().get()]);
    try {
      other.exec(OLDER);
      expect(pages()).toEqual([SCHEMA_VERSION, 3]);
      other.exec("BEGIN EXCLUSIVE");
      expect(index.run(() => "used")).toBe("used");
      other.exec("ROLLBACK");
      other.exec(NEWER);
      expect(pages).toThrow(REFUSED);
    } finally {
      index.close();
    }
  });

  it("lets no other version in between the check and the reads", () => {
    other.pragma("busy_timeout = 0");
    const { pragma } = lib.db;
    let refused: unknown;
    vi.spyOn(lib.db, "pragma").mockImplementation(function (this: Database.Database, ...args) {
      const result = pragma.apply(this, args);
      if (args[0] === "user_version" && lib.db.inTransaction) {
        try {
          other.exec(NEWER);
        } catch (err) {
          refused = err;
        }
      }
      return result;
    });
    expect(listFacets(lib.db).sites).not.toEqual([]);
    expect(refused).toMatchObject({ code: "SQLITE_BUSY" });
  });

  it("clears nothing in a later version's index", () => {
    other.exec(`INSERT INTO pages_fts (pages_fts, rank) VALUES ('secure-delete', 0); ${NEWER}`);
    expect(() => clearOnce(lib.db, () => {})).toThrow(REFUSED);
    expect(other.prepare("SELECT v FROM pages_fts_config WHERE k = 'secure-delete'").pluck().get()).toBe(0);
  });

  it("does not build over a later version's index", () => {
    other.exec(NEWER);
    expect(() => rebuildIndex(lib.db, lib.root)).toThrow(REFUSED);
    expect(versionIn()).toBe(SCHEMA_VERSION + 1);
  });
});
