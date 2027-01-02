import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARCHIVE_FILE, META_FILE, type PageMeta } from "@page-archiver/core";
import Database from "better-sqlite3";
import { removeIndexed } from "./db.ts";
import { DB_FILE } from "./layout.ts";
import { openLibrary, type Library, type LibraryErrorKind } from "./library.ts";
import { type PageRecord } from "./search.ts";
import { save, failure, ARTICLES, idIn, fileIn, seededLibrary, removeLibrary, reopened, leftoversIn } from "./library.testkit.ts";

let tmp: string;
let lib: Library;

const file = (name: string, html: string) => fileIn(tmp, name, html);
const leftovers = () => leftoversIn(lib);

function reopen(opts?: Parameters<typeof openLibrary>[1]): void {
  lib = reopened(lib, opts);
}

beforeEach(async () => {
  ({ tmp, lib } = await seededLibrary());
});

afterEach(() => {
  removeLibrary(lib, tmp);
});

describe("remove", () => {
  it("deletes the capture's folder and its index rows, and a rebuild does not bring it back", () => {
    const page = lib.search("zanzibarite")[0]!;
    const folder = lib.pathOf(page, "");
    expect(lib.remove(page.id).id).toBe(page.id);
    expect(existsSync(folder)).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(() => lib.get(page.id)).toThrow(/no page/);
    expect(() => lib.search("zanzibarite")).not.toThrow();
    expect(lib.search("zanzibarite")).toEqual([]);
    expect(lib.list()).toHaveLength(2);
    lib.reindex();
    expect(lib.list()).toHaveLength(2);
    expect(lib.search("zanzibarite")).toEqual([]);
    expect(() => lib.remove(page.id)).toThrow(/no page/);
  });

  it("a folder already gone from the disk still leaves the index", () => {
    const page = lib.search("zanzibarite")[0]!;
    rmSync(lib.pathOf(page, ""), { recursive: true });
    lib.remove(page.id);
    expect(() => lib.get(page.id)).toThrow(/no page/);
  });

  it("deleting version 1 keeps version 2 and renumbers it", async () => {
    const v1 = lib.search("zanzibarite")[0]!;
    const v2 = await lib.importFile(file("again.html", save({ ...ARTICLES[1]!, body: "The zanzibarite shelf again.", savedAt: "2026-09-02T09:00:00Z" })));
    lib.remove(v1.id);
    expect(lib.get(v2.id)).toMatchObject({ version: 1, versions: 1 });
    expect(lib.search("zanzibarite").map((h) => h.id)).toEqual([v2.id]);
  });

  it("finds a page whose folder was renamed, and deletes that folder", () => {
    const page = lib.search("zanzibarite")[0]!;
    const renamed = join(lib.root, "2026/05/my kelp page");
    renameSync(lib.pathOf(page, ""), renamed);
    const broken = join(lib.root, "2026/05/broken-bbbbbbbbbbbb");
    mkdirSync(broken);
    lib.remove(page.id);
    expect(existsSync(renamed)).toBe(false);
    expect(existsSync(broken)).toBe(true);
    expect(leftovers()).toEqual([]);
    expect(lib.reindex().indexed).toBe(2);
  });

  it("deletes the folder the index names, not a copy of it in another folder", () => {
    const page = lib.search("zanzibarite")[0]!;
    const copy = join(lib.root, "2026/05/copy");
    cpSync(lib.pathOf(page, ""), copy, { recursive: true });
    lib.remove(page.id);
    expect(existsSync(lib.pathOf(page, ""))).toBe(false);
    expect(idIn(copy)).toBe(page.id);
    expect(lib.list()).toHaveLength(2);
  });

  it("leaves another page's folder alone when it stands where the page's own was", () => {
    const [kelp, bell] = [lib.search("zanzibarite")[0]!, lib.search("ledger")[0]!];
    const moved = join(lib.root, "2026/05/moved");
    renameSync(lib.pathOf(kelp, ""), moved);
    renameSync(lib.pathOf(bell, ""), lib.pathOf(kelp, ""));
    lib.remove(kelp.id);
    expect(idIn(lib.pathOf(kelp, ""))).toBe(bell.id);
    expect(existsSync(moved)).toBe(false);
    lib.reindex();
    expect(lib.list().map((p) => p.id)).toContain(bell.id);
  });

  it.each(["../outside", "2026/05/..", "2026/05/x/.."])("never deletes a folder that is no capture's place, though the index says %s", (dir) => {
    const page = lib.search("zanzibarite")[0]!;
    const outside = join(lib.root, dir);
    for (const f of [META_FILE, ARCHIVE_FILE]) cpSync(lib.pathOf(page, f), join(outside, f));
    lib.db.prepare("UPDATE pages SET dir = ? WHERE id = ?").run(dir, page.id);
    lib.remove(page.id);
    expect(existsSync(join(outside, ARCHIVE_FILE))).toBe(true);
    expect(existsSync(lib.pathOf(page, ""))).toBe(false);
  });

  it.each([
    ["its meta.json cannot be read", (own: string) => writeFileSync(join(own, META_FILE), "{ not json")],
    [
      "its meta.json cannot be read and the index names another folder",
      (own: string, id: string) => {
        writeFileSync(join(own, META_FILE), "{ not json");
        lib.db.prepare("UPDATE pages SET dir = '2026/05/elsewhere' WHERE id = ?").run(id);
      },
    ],
    [
      "its meta.json cannot be read and its folder has a name of its own",
      (own: string) => {
        const renamed = join(lib.root, "2026/05/renamed");
        renameSync(own, renamed);
        lib.reindex();
        writeFileSync(join(renamed, META_FILE), "{ not json");
      },
    ],
    [
      "its folder was renamed and its meta.json cannot be read",
      (own: string) => {
        const renamed = join(lib.root, "2026/05/renamed");
        renameSync(own, renamed);
        writeFileSync(join(renamed, META_FILE), "{ not json");
      },
    ],
    [
      "its meta.json cannot be read and a copy stands in another folder",
      (own: string) => {
        const renamed = join(lib.root, "2026/05/renamed");
        renameSync(own, renamed);
        lib.reindex();
        cpSync(renamed, join(lib.root, "2026/05/copy"), { recursive: true });
        writeFileSync(join(renamed, META_FILE), "{ not json");
      },
    ],
    [
      "a folder named after it cannot be read and a copy stands in another folder",
      (own: string, id: string) => {
        cpSync(own, join(lib.root, "2026/05/copy"), { recursive: true });
        renameSync(own, join(lib.root, `2026/05/renamed-${id}`));
        writeFileSync(join(lib.root, `2026/05/renamed-${id}`, META_FILE), "{ not json");
      },
    ],
    [
      "two other folders hold its id",
      (own: string) => {
        cpSync(own, join(lib.root, "2026/05/copy"), { recursive: true });
        renameSync(own, join(lib.root, "2026/05/renamed"));
      },
    ],
  ])("refuses, and deletes nothing, when %s", (_, change) => {
    const page = lib.search("zanzibarite")[0]!;
    change(lib.pathOf(page, ""), page.id);
    const before = readdirSync(join(lib.root, "2026/05"));
    expect(() => lib.remove(page.id)).toThrow(/not deleted/);
    expect(readdirSync(join(lib.root, "2026/05"))).toEqual(before);
    expect(lib.get(page.id).id).toBe(page.id);
  });

  it.each([
    ["never moves the files when a writer holds the lock", "BEGIN IMMEDIATE", true],
    ["puts the files back when a reader stops the commit", "BEGIN; SELECT * FROM pages", false],
  ])("%s", (_, sql, untouched) => {
    reopen({ busyTimeoutMs: 100 });
    const page = lib.search("zanzibarite")[0]!;
    const monthChanged = () => statSync(join(lib.root, "2026/05")).mtimeMs;
    const before = monthChanged();
    const other = new Database(join(lib.root, DB_FILE));
    try {
      other.exec(sql);
      expect(() => lib.remove(page.id)).toThrow(/database is locked/);
      if (untouched) expect(monthChanged()).toBe(before);
    } finally {
      other.close();
    }
    expect(existsSync(lib.pathOf(page))).toBe(true);
    expect(leftovers()).toEqual([]);
    expect(lib.reindex().indexed).toBe(3);
    lib.remove(page.id);
    expect(existsSync(lib.pathOf(page))).toBe(false);
  });

  it("deletes a page that another process put back while it was being deleted", () => {
    const page = lib.search("zanzibarite")[0]!;
    const exec = lib.db.exec.bind(lib.db);
    let commits = 0;
    lib.db.exec = (sql) => {
      exec(sql);
      if (sql === "COMMIT" && ++commits === 1) openLibrary(lib.root).close();
      return lib.db;
    };
    expect(lib.remove(page.id).id).toBe(page.id);
    expect(commits).toBe(2);
    expect(existsSync(lib.pathOf(page, ""))).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(lib.list()).toHaveLength(2);
  });

  it("deletes a page that another process listed again and had not yet put back", () => {
    const page = lib.search("zanzibarite")[0]!;
    const other = openLibrary(lib.root);
    const transaction = other.db.transaction.bind(other.db);
    let made = 0;
    const killed = () => {
      throw new Error("killed");
    };
    other.db.transaction = ((run: () => void) => transaction(++made === 2 ? killed : run)) as typeof other.db.transaction;
    const exec = lib.db.exec.bind(lib.db);
    let commits = 0;
    lib.db.exec = (sql) => {
      exec(sql);
      if (sql === "COMMIT" && ++commits === 1) expect(() => other.reindex()).toThrow("killed");
      return lib.db;
    };
    expect(lib.remove(page.id).id).toBe(page.id);
    other.close();
    expect(commits).toBe(2);
    expect(existsSync(lib.pathOf(page, ""))).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(lib.list()).toHaveLength(2);
  });

  it("is done when another process put the page back and deleted it meanwhile", () => {
    const page = lib.search("zanzibarite")[0]!;
    const exec = lib.db.exec.bind(lib.db);
    let commits = 0;
    lib.db.exec = (sql) => {
      exec(sql);
      if (sql === "COMMIT" && ++commits === 1) {
        const other = openLibrary(lib.root);
        other.remove(page.id);
        other.close();
      }
      return lib.db;
    };
    expect(lib.remove(page.id).id).toBe(page.id);
    expect(leftovers()).toEqual([]);
    expect(lib.list()).toHaveLength(2);
  });

  it("is not called undone when the index is locked as it looks whether another process listed the page again", () => {
    reopen({ busyTimeoutMs: 100 });
    const page = lib.search("zanzibarite")[0]!;
    const other = new Database(join(lib.root, DB_FILE));
    const exec = lib.db.exec.bind(lib.db);
    let commits = 0;
    lib.db.exec = (sql) => {
      exec(sql);
      if (sql === "COMMIT" && ++commits === 1) rmSync(join(lib.root, leftovers()[0]!), { recursive: true });
      if (sql === "ROLLBACK") other.exec("BEGIN EXCLUSIVE");
      return lib.db;
    };
    try {
      expect(() => lib.remove(page.id)).toThrow(failure("delete-unfinished", "the list cannot be read to see if it is back (database is locked)"));
    } finally {
      other.close();
    }
    expect(lib.list()).toHaveLength(2);
  });

  it("erases the files though another process starts reading the index once the delete is committed", () => {
    reopen({ busyTimeoutMs: 100 });
    const page = lib.search("zanzibarite")[0]!;
    const other = new Database(join(lib.root, DB_FILE));
    const exec = lib.db.exec.bind(lib.db);
    lib.db.exec = (sql) => {
      exec(sql);
      if (sql === "COMMIT") other.exec("BEGIN; SELECT * FROM pages");
      return lib.db;
    };
    try {
      expect(lib.remove(page.id).id).toBe(page.id);
    } finally {
      other.close();
    }
    expect(leftovers()).toEqual([]);
    expect(lib.list()).toHaveLength(2);
  });

  it("says why when the index is locked before the folder is marked deleted, and the next open brings the page back", () => {
    reopen({ busyTimeoutMs: 100 });
    const page = lib.search("zanzibarite")[0]!;
    const other = new Database(join(lib.root, DB_FILE));
    const exec = lib.db.exec.bind(lib.db);
    lib.db.exec = (sql) => {
      exec(sql);
      if (sql === "COMMIT") other.exec("BEGIN IMMEDIATE");
      return lib.db;
    };
    try {
      expect(() => lib.remove(page.id)).toThrow(failure("delete-unfinished", /left the list, but its files are still in \.deleting-.*database is locked.*pa reindex puts them back/));
    } finally {
      other.close();
    }
    reopen();
    expect(existsSync(lib.pathOf(page))).toBe(true);
    expect(lib.get(page.id).dir).toBe(page.dir);
  });

  it("puts the files back before it lets another process write", () => {
    reopen({ busyTimeoutMs: 100 });
    const page = lib.search("zanzibarite")[0]!;
    const exec = lib.db.exec.bind(lib.db);
    const back: boolean[] = [];
    lib.db.exec = (sql) => {
      if (sql === "ROLLBACK") back.push(existsSync(lib.pathOf(page)));
      return exec(sql);
    };
    const other = new Database(join(lib.root, DB_FILE));
    try {
      other.exec("BEGIN; SELECT * FROM pages");
      expect(() => lib.remove(page.id)).toThrow(/database is locked/);
    } finally {
      other.close();
    }
    expect(back).toEqual([true]);
  });

  it("puts the files back when the database has already rolled the delete back", () => {
    const page = lib.search("zanzibarite")[0]!;
    const exec = lib.db.exec.bind(lib.db);
    lib.db.exec = (sql) => {
      if (sql !== "COMMIT") return exec(sql);
      exec("ROLLBACK");
      throw new Error("disk full");
    };
    expect(() => lib.remove(page.id)).toThrow(/^disk full$/);
    expect(existsSync(lib.pathOf(page))).toBe(true);
    expect(lib.get(page.id).id).toBe(page.id);
  });

  it("says why when the folder cannot be marked deleted, and the next open brings the page back", () => {
    const page = lib.search("zanzibarite")[0]!;
    const exec = lib.db.exec.bind(lib.db);
    lib.db.exec = (sql) => {
      exec(sql);
      if (sql === "COMMIT") chmodSync(lib.root, 0o555);
      return lib.db;
    };
    try {
      expect(() => lib.remove(page.id)).toThrow(failure("delete-unfinished", /left the list, but its files are still in \.deleting-.*EACCES.*pa reindex puts them back/));
    } finally {
      chmodSync(lib.root, 0o755);
    }
    reopen();
    expect(lib.get(page.id).dir).toBe(page.dir);
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("names both faults and the folder when the files cannot be put back", () => {
    const page = lib.search("zanzibarite")[0]!;
    const exec = lib.db.exec.bind(lib.db);
    lib.db.exec = (sql) => {
      if (sql !== "COMMIT") return exec(sql);
      mkdirSync(lib.pathOf(page, "in the way"), { recursive: true });
      throw new Error("disk full");
    };
    expect(() => lib.remove(page.id)).toThrow(failure("delete-undone", /^disk full; the files of .* are still in \.deleting-.*pa reindex/));
    lib.db.exec = exec;
    expect(lib.get(page.id).id).toBe(page.id);
    rmSync(lib.pathOf(page, ""), { recursive: true });
    expect(lib.reindex()).toMatchObject({ indexed: 3, skipped: [] });
  });

  it.each<[string, LibraryErrorKind, number, RegExp]>([
    ["moved", "delete-unmoved", 0o555, /^2026\/05\/kelp-in-winter-\w+ cannot be moved to the top folder of the library \(EACCES: permission denied\): not deleted; put that right, then delete the page again$/],
    ["looked into", "delete-unreadable", 0o444, /^2026\/05\/kelp-in-winter-\w+ cannot be read \(EACCES: permission denied\), and may hold the page: not deleted; put that right/],
  ])("fails and keeps the page listed when its folder cannot be %s", (_, kind, mode, said) => {
    const page = lib.search("zanzibarite")[0]!;
    const month = join(lib.root, "2026/05");
    chmodSync(month, mode);
    try {
      expect(() => lib.remove(page.id)).toThrow(failure(kind, said));
    } finally {
      chmodSync(month, 0o755);
    }
    expect(lib.get(page.id).id).toBe(page.id);
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("says so when the files cannot be erased, and the next reindex that can erases them", () => {
    const page = lib.search("zanzibarite")[0]!;
    const stuck = lib.pathOf(page, "stuck");
    mkdirSync(stuck);
    writeFileSync(join(stuck, "file"), "x");
    chmodSync(stuck, 0o555);
    expect(() => lib.remove(page.id)).toThrow(failure("delete-unerased", /left the library, but its files are still in \.deleted-.*pa reindex/));
    const [left] = leftovers();
    try {
      expect(lib.reindex()).toMatchObject({ indexed: 2, skipped: [{ dir: left }] });
    } finally {
      chmodSync(join(lib.root, left!, "stuck"), 0o755);
    }
    expect(lib.reindex().skipped).toEqual([]);
    expect(leftovers()).toEqual([]);
  });
});

describe("a delete that meets a broken or replaced index", () => {
  const dbPath = () => join(lib.root, DB_FILE);
  const setAside = () => readdirSync(lib.root).filter((n) => n.startsWith(`${DB_FILE}.bad-`));
  let page: PageRecord;

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    page = lib.search("zanzibarite")[0]!;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function overwrite(ranges: Array<{ at: number; length: number }>): void {
    const fd = openSync(dbPath(), "r+");
    for (const { at, length } of ranges) writeSync(fd, Buffer.alloc(length, 0x5a), 0, length, at);
    closeSync(fd);
  }

  const breakHeader = () => overwrite([{ at: 16, length: 52 }]);

  function breakSearchText(): void {
    const pages = lib.db.prepare("SELECT pgoffset AS at, pgsize AS length FROM dbstat WHERE name = 'pages_fts_content'").all();
    lib.close();
    overwrite(pages as Array<{ at: number; length: number }>);
    lib = openLibrary(lib.root);
  }

  function atFirstCommit(run: (commit: () => void) => void): void {
    const db = lib.db;
    const exec = db.exec.bind(db);
    let commits = 0;
    db.exec = (sql) => {
      if (sql === "COMMIT" && ++commits === 1) run(() => void exec(sql));
      else exec(sql);
      return db;
    };
  }

  function expectDeleted(kept: number): void {
    expect(existsSync(lib.pathOf(page, ""))).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(lib.list().map((p) => p.title)).toEqual(["The Fog Bell", "Tides of the Inner Basin"]);
    expect(setAside()).toHaveLength(kept);
  }

  it("deletes the page once when the damage is found after its folder was moved", () => {
    breakSearchText();
    expect(lib.remove(page.id).id).toBe(page.id);
    expectDeleted(1);
  });

  it("deletes a page whose earlier delete was killed, when the damage is found after its folder was moved again", () => {
    breakSearchText();
    renameSync(lib.pathOf(page, ""), join(lib.root, `.deleting-${page.id}-99999`));
    expect(lib.remove(page.id).id).toBe(page.id);
    expectDeleted(1);
  });

  it("deletes the page it found first, though the new index lists another with the same prefix", () => {
    const twin = page.id.slice(0, 11) + (page.id.endsWith("0") ? "1" : "0");
    const dir = join(lib.root, `2026/05/twin-${twin}`);
    cpSync(lib.pathOf(page, ""), dir, { recursive: true });
    const meta = JSON.parse(readFileSync(join(dir, META_FILE), "utf8")) as PageMeta;
    writeFileSync(join(dir, META_FILE), JSON.stringify({ ...meta, id: twin }));
    breakSearchText();
    expect(lib.remove(page.id.slice(0, 11)).id).toBe(page.id);
    expect(existsSync(lib.pathOf(page))).toBe(false);
    expect(existsSync(dir)).toBe(true);
    const ids = lib.list().map((p) => p.id);
    expect(ids).toHaveLength(3);
    expect(ids).toContain(twin);
    expect(ids).not.toContain(page.id);
    expect(leftovers()).toEqual([]);
  });

  it("finishes the delete when the index breaks once it is committed", () => {
    atFirstCommit((commit) => {
      commit();
      breakHeader();
    });
    expect(lib.remove(page.id).id).toBe(page.id);
    expectDeleted(1);
  });

  it("finishes the delete when SQLite has rolled back before it reports the damage", () => {
    atFirstCommit((commit) => {
      commit();
      const { db } = lib;
      db.prepare = () => {
        db.exec("ROLLBACK");
        throw new Database.SqliteError("database disk image is malformed", "SQLITE_CORRUPT");
      };
    });
    expect(lib.remove(page.id).id).toBe(page.id);
    expectDeleted(1);
  });

  it("takes the page off an index that replaced this one once the delete was committed", () => {
    const newer = join(tmp, "newer.db");
    copyFileSync(dbPath(), newer);
    atFirstCommit((commit) => {
      commit();
      renameSync(newer, dbPath());
    });
    expect(lib.remove(page.id).id).toBe(page.id);
    expectDeleted(0);
  });

  it("deletes the page when another process builds a new index and puts the folder back before the commit", () => {
    atFirstCommit((commit) => {
      for (const suffix of ["-journal", ""]) renameSync(dbPath() + suffix, join(tmp, `moved.db${suffix}`));
      openLibrary(lib.root).close();
      expect(existsSync(lib.pathOf(page))).toBe(true);
      commit();
    });
    expect(lib.remove(page.id).id).toBe(page.id);
    expectDeleted(0);
  });

  it("deletes the page when the commit fails on a replaced index, and the new one was built while the folder was away", () => {
    const newer = join(tmp, "newer.db");
    copyFileSync(dbPath(), newer);
    const other = new Database(newer);
    removeIndexed(other, page.id);
    other.close();
    atFirstCommit((commit) => {
      for (const suffix of ["-journal", ""]) renameSync(dbPath() + suffix, join(tmp, `moved.db${suffix}`));
      renameSync(newer, dbPath());
      commit();
    });
    expect(lib.remove(page.id).id).toBe(page.id);
    expectDeleted(0);
  });

  it("finds no page when another process deleted it before the retry", () => {
    atFirstCommit(() => {
      const { db } = lib;
      const close = db.close.bind(db);
      db.close = () => {
        rmSync(lib.pathOf(page, ""), { recursive: true, force: true });
        return close();
      };
      throw new Database.SqliteError("database disk image is malformed", "SQLITE_CORRUPT");
    });
    expect(() => lib.remove(page.id)).toThrow(/^no page with id/);
    expectDeleted(1);
  });

  it("says where the files are when they are back, but the new index cannot be written", () => {
    lib.close();
    lib = openLibrary(lib.root, { busyTimeoutMs: 50 });
    const newer = join(tmp, "newer.db");
    copyFileSync(dbPath(), newer);
    const other = new Database(newer);
    removeIndexed(other, page.id);
    other.close();
    let writer: Database.Database | undefined;
    atFirstCommit((commit) => {
      for (const suffix of ["-journal", ""]) renameSync(dbPath() + suffix, join(tmp, `moved.db${suffix}`));
      renameSync(newer, dbPath());
      writer = new Database(dbPath());
      writer.exec("BEGIN IMMEDIATE");
      commit();
    });
    try {
      expect(() => lib.remove(page.id)).toThrow(failure("delete-undone", `not deleted: the files are back in ${page.dir}, but not indexed (database is locked): pa reindex adds them`));
    } finally {
      writer?.close();
    }
    expect(existsSync(lib.pathOf(page))).toBe(true);
    lib.reindex();
    expect(lib.get(page.id).dir).toBe(page.dir);
  });

  it("brings back a page whose delete was killed when an open library builds its index again", () => {
    renameSync(lib.pathOf(page, ""), join(lib.root, `.deleting-${page.id}-99999`));
    breakHeader();
    expect(lib.get(page.id).dir).toBe(page.dir);
    expect(existsSync(lib.pathOf(page))).toBe(true);
    expect(leftovers()).toEqual([]);
  });
});
