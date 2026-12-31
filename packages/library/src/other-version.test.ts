import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { indexEntry, openIndex, rebuildIndex, removeIndexed, SCHEMA_VERSION, setIndexedTags } from "./db.ts";
import { settleDeletes } from "./deletes.ts";
import { clearOnce } from "./erase.ts";
import { DB_FILE, readCaptureFolder } from "./layout.ts";
import { markTold, tellLeftOut } from "./left-out.ts";
import { openLibrary, type Library } from "./library.ts";
import { ARTICLES, fileIn, removeLibrary, save, seededLibrary } from "./library.testkit.ts";
import { ensureIndex } from "./rebuild.ts";
import { settleSaves } from "./saves.ts";
import { findPage, listFacets, listPages, searchPages } from "./search.ts";
import { settleTags } from "./tags.ts";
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

  it("builds the index anew once, not for ever, when an earlier version rebuilds it while it is opened", () => {
    const { pragma } = Database.prototype;
    let rebuilds = 0;
    vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, ...args) {
      if (args[0] === "busy_timeout = 0" && rebuilds > 0) {
        rebuilds--;
        other.exec(OLDER);
      }
      return pragma.apply(this, args);
    });
    rebuilds = 1;
    const index = openIndex(lib.root);
    expect([rebuilds, versionIn(), listPages(index.db).length]).toEqual([0, SCHEMA_VERSION, 3]);
    index.close();
    rebuilds = 2;
    expect(() => openIndex(lib.root)).toThrow("made by an earlier version of pa: stop that one");
  });

  it("starts a use again once, not for ever, when an earlier version rebuilds the index during each", () => {
    const index = openIndex(lib.root);
    let uses = 0;
    const list = () =>
      index.run((db) => {
        uses++;
        other.pragma(`user_version = ${SCHEMA_VERSION - 1}`);
        return listPages(db);
      });
    expect(list).toThrow("made by an earlier version of pa: stop that one");
    expect(uses).toBe(2);
    index.close();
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
    ["a cut-off save is settled", (db, id, dir) => {
      writeFileSync(join(lib.root, `.saving-${id}-999999`), dir);
      expect(settleSaves(db, lib.root)).toEqual([]);
    }],
    ["a cut-off tag change is settled", (db, id) => {
      writeFileSync(join(lib.root, `.tagging-${id}-1`), "");
      expect(settleTags(db, lib.root)).toEqual([]);
    }],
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

  it.each<[string, number, string]>([
    ["a later", SCHEMA_VERSION + 1, REFUSED],
    ["an earlier", SCHEMA_VERSION - 1, "made by an earlier version of pa"],
  ])("does not mark %s version's index as cleared when it was built after the check", (_, version, refusal) => {
    other.exec("INSERT INTO pages_fts (pages_fts, rank) VALUES ('secure-delete', 0)");
    const { pragma } = lib.db;
    let isRebuilt = false;
    vi.spyOn(lib.db, "pragma").mockImplementation(function (this: Database.Database, ...args) {
      if (args[0] === "main.data_version" && !isRebuilt) {
        isRebuilt = true;
        other.pragma(`user_version = ${version}`);
      }
      return pragma.apply(this, args);
    });
    expect(() => clearOnce(lib.db, () => {})).toThrow(refusal);
    expect(other.prepare("SELECT v FROM pages_fts_config WHERE k = 'secure-delete'").pluck().get()).toBe(0);
  });

  it("clears nothing in a later version's index", () => {
    other.exec(`INSERT INTO pages_fts (pages_fts, rank) VALUES ('secure-delete', 0); ${NEWER}`);
    const before = other.pragma("main.data_version");
    expect(() => clearOnce(lib.db, () => {})).toThrow(REFUSED);
    expect(other.pragma("main.data_version")).toEqual(before);
    expect(other.prepare("SELECT v FROM pages_fts_config WHERE k = 'secure-delete'").pluck().get()).toBe(0);
  });

  it("builds the index of version 5 anew, which has no readings of its own and no joined kana", () => {
    other.pragma("user_version = 5");
    expect(lib.list()).toHaveLength(3);
    expect(versionIn()).toBeGreaterThan(5);
  });

  it.each<[string, number, () => unknown]>([
    ["an open", SCHEMA_VERSION - 1, () => ensureIndex(lib.db, lib.root)],
    ["a reindex", SCHEMA_VERSION, () => rebuildIndex(lib.db, lib.root)],
  ])("does not copy the index of %s over one that a later version built meanwhile", (_, version, build) => {
    other.pragma(`user_version = ${version}`);
    const { exec } = lib.db;
    vi.spyOn(lib.db, "exec").mockImplementation(function (this: Database.Database, sql) {
      if (sql.startsWith("ATTACH")) other.exec(NEWER);
      return exec.call(this, sql);
    });
    expect(build).toThrow(REFUSED);
    expect(versionIn()).toBe(SCHEMA_VERSION + 1);
    expect(other.prepare("SELECT count(state) FROM pages").pluck().get()).toBe(3);
  });

  it("does not build over a later version's index", () => {
    other.exec(NEWER);
    expect(() => rebuildIndex(lib.db, lib.root)).toThrow(REFUSED);
    expect(versionIn()).toBe(SCHEMA_VERSION + 1);
  });
});

describe.each([["an older", OLDER], ["a newer", NEWER]])("the count of left-out folders when %s version rebuilds the index", (_, rebuild) => {
  const LONG_AGO = 1;
  const toldAt = () => other.prepare("SELECT told_at FROM pages_left_out").pluck().get();

  beforeEach(() => {
    writeFileSync(lib.pathOf(kelp(), "meta.json"), "{");
    lib.reindex();
    lib.db.prepare("UPDATE pages_left_out SET told_at = ?").run(LONG_AGO);
  });

  it.each<[string, () => void]>([
    ["before it is read", () => other.exec(rebuild)],
    ["before the pages are listed", () => vi.spyOn(Date, "now").mockImplementationOnce(() => {
      other.exec(rebuild);
      return 1e13;
    })],
  ])("is neither said nor noted: %s", (_, arrange) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    arrange();
    tellLeftOut(lib.db, lib.root);
    expect(versionIn()).not.toBe(SCHEMA_VERSION);
    expect(warn).not.toHaveBeenCalled();
    expect(toldAt()).toBe(LONG_AGO);
  });

  it("is not said from that index when a folder cannot be read", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const year = join(lib.root, "2027");
    mkdirSync(year);
    chmodSync(year, 0);
    other.exec(rebuild);
    tellLeftOut(lib.db, lib.root);
    chmodSync(year, 0o755);
    expect(warn).not.toHaveBeenCalled();
  });

  it("is not noted as told once it is said", () => {
    vi.spyOn(console, "warn").mockImplementation(() => void other.exec(rebuild));
    tellLeftOut(lib.db, lib.root);
    expect(versionIn()).not.toBe(SCHEMA_VERSION);
    expect(toldAt()).toBe(LONG_AGO);
  });

  it("is not noted as told by the reindex before it", () => {
    const { version } = rebuildIndex(lib.db, lib.root);
    other.exec(rebuild);
    markTold(lib.db, version);
    expect(toldAt()).toBeNull();
  });
});
