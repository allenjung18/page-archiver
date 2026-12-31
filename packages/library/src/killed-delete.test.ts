import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { META_FILE, PDF_FILE } from "@page-archiver/core";
import Database from "better-sqlite3";
import { indexEntry, removeIndexed } from "./db.ts";
import { DB_FILE, readCaptureFolder, readMeta } from "./layout.ts";
import { openLibrary, type Library } from "./library.ts";
import { type PageRecord } from "./search.ts";
import { failure, idIn, seededLibrary, removeLibrary, reopened, leftoversIn, holdWriteLockOn } from "./library.testkit.ts";

let tmp: string;
let lib: Library;

const holdWriteLock = () => holdWriteLockOn(lib);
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

describe("a delete that was killed", () => {
  const settle = { "the next open": () => reopen(), "a reindex": () => void lib.reindex() };
  const kill = (page: { id: string; dir: string }) => renameSync(join(lib.root, page.dir), join(lib.root, `.deleting-${page.id}-99999`));

  it.each(Object.entries(settle))("before the page left the index is undone by %s", (_, run) => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    rmSync(join(lib.root, "2026/05"), { recursive: true });
    run();
    expect(idIn(lib.pathOf(page, ""))).toBe(page.id);
    expect(lib.search("zanzibarite").map((p) => p.id)).toEqual([page.id]);
    expect(leftovers()).toEqual([]);
  });

  it("is undone when the page was saved again without a file it has", async () => {
    const page = lib.search("zanzibarite")[0]!;
    const other = "0twin0twin00";
    const dir = page.dir.replace(page.id, other);
    cpSync(lib.pathOf(page, ""), join(lib.root, dir), { recursive: true });
    writeFileSync(join(lib.root, dir, META_FILE), readFileSync(lib.pathOf(page, META_FILE), "utf8").replace(page.id, other));
    writeFileSync(lib.pathOf(page, PDF_FILE), "a print");
    lib.reindex();
    kill(page);
    removeIndexed(lib.db, page.id);
    reopen();
    expect(readFileSync(lib.pathOf(page, PDF_FILE), "utf8")).toBe("a print");
    expect(lib.list({ allVersions: true }).map(({ id }) => id)).toContain(page.id);
  });

  it.each(Object.entries(settle))("once the page was marked deleted is finished by %s", (_, run) => {
    const page = lib.search("zanzibarite")[0]!;
    renameSync(lib.pathOf(page, ""), join(lib.root, `.deleted-${page.id}-99999`));
    removeIndexed(lib.db, page.id);
    run();
    expect(leftovers()).toEqual([]);
    expect(lib.list()).toHaveLength(2);
  });

  it.each([
    ["has lost the page", () => reopen()],
    ["has lost the page, by a reindex", () => void lib.reindex()],
    [
      "is of another schema version",
      () => {
        lib.db.pragma("user_version = 1");
        reopen();
      },
    ],
    [
      "is gone",
      () => {
        rmSync(join(lib.root, DB_FILE));
        reopen();
      },
    ],
  ])("is undone, not finished, when the index %s", (_, run) => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    removeIndexed(lib.db, page.id);
    run();
    expect(leftovers()).toEqual([]);
    expect(lib.search("zanzibarite").map((p) => p.dir)).toEqual([page.dir]);
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("keeps the files, and says so, while another folder is in their place", () => {
    const [kelp, bell] = [lib.search("zanzibarite")[0]!, lib.search("ledger")[0]!];
    kill(kelp);
    renameSync(lib.pathOf(bell, ""), lib.pathOf(kelp, ""));
    const left = [`.deleting-${kelp.id}-99999`];
    for (let i = 0; i < 2; i++) {
      expect(lib.reindex()).toMatchObject({ skipped: [{ dir: left[0], reason: expect.stringContaining(`${kelp.dir} is in the way`) }] });
      expect(lib.list()).toHaveLength(2);
      reopen();
      expect(leftovers()).toEqual(left);
    }
    expect(idIn(lib.pathOf(kelp, ""))).toBe(bell.id);
    renameSync(lib.pathOf(kelp, ""), lib.pathOf(bell, ""));
    reopen();
    expect(leftovers()).toEqual([]);
    expect(lib.search("zanzibarite").map((p) => p.id)).toEqual([kelp.id]);
  });

  it("does not list a page the index has lost while another folder is in its place", () => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    removeIndexed(lib.db, page.id);
    mkdirSync(lib.pathOf(page, ""));
    reopen();
    expect(leftovers()).toHaveLength(1);
    expect(lib.list()).toHaveLength(2);
    expect(lib.reindex().skipped).toContainEqual({ dir: leftovers()[0], reason: expect.stringContaining("is in the way") });
  });

  it("is undone though a copy of the page stands in another folder", () => {
    const page = lib.search("zanzibarite")[0]!;
    cpSync(lib.pathOf(page, ""), join(lib.root, "2026/05/copy"), { recursive: true });
    kill(page);
    reopen();
    expect(leftovers()).toEqual([]);
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it.each([
    ["is finished", 1, []],
    ["is undone, for the file only it holds,", 2, ["page.png"]],
  ])("%s when the file the page came from was imported again as another archive", async (_what, versions, extra) => {
    const file = "<!doctype html><title>Gorse</title><p>The gorse is out.</p>";
    const { page } = await lib.importHtml(file, { url: "https://moor.example/gorse" });
    const path = lib.pathOf(page, META_FILE);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), sha256: "0".repeat(64) }));
    const aside = join(tmp, "aside");
    for (const name of extra) writeFileSync(join(lib.pathOf(page, ""), name), "png");
    renameSync(lib.pathOf(page, ""), aside);
    lib.reindex();
    const again = await lib.importHtml(file, { url: "https://moor.example/gorse" });
    renameSync(aside, join(lib.root, `.deleting-${page.id}-99999`));
    lib.reindex();
    expect(leftovers()).toEqual([]);
    expect(lib.list().filter((p) => p.url === page.url)).toMatchObject([{ versions }]);
    expect(existsSync(lib.pathOf(again.page))).toBe(true);
  });

  it("is undone to the folder the index names, though its meta.json is damaged", () => {
    const page = lib.search("zanzibarite")[0]!;
    renameSync(lib.pathOf(page, ""), join(lib.root, "2026/05/renamed"));
    lib.reindex();
    writeFileSync(join(lib.root, "2026/05/renamed", META_FILE), "{ not json");
    kill({ id: page.id, dir: "2026/05/renamed" });
    reopen();
    expect(leftovers()).toEqual([]);
    expect(existsSync(join(lib.root, "2026/05/renamed", META_FILE))).toBe(true);
    expect(lib.get(page.id).dir).toBe("2026/05/renamed");
  });

  it.each([
    [
      "a reader stops the commit",
      () => {
        const other = new Database(join(lib.root, DB_FILE));
        other.exec("BEGIN; SELECT * FROM pages");
        return () => other.close();
      },
    ],
    [
      "its files cannot be read",
      (left: string) => {
        chmodSync(join(left, "archive.html"), 0);
        chmodSync(join(left, "reader.html"), 0);
        return () => {
          chmodSync(join(left, "archive.html"), 0o644);
          chmodSync(join(left, "reader.html"), 0o644);
        };
      },
    ],
  ])("of a page the index has lost waits for a later open when %s", (_, block) => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    removeIndexed(lib.db, page.id);
    const unblock = block(join(lib.root, `.deleting-${page.id}-99999`));
    try {
      reopen();
      expect(leftovers()).toHaveLength(1);
      expect(existsSync(lib.pathOf(page))).toBe(false);
    } finally {
      unblock();
    }
    reopen();
    expect(leftovers()).toEqual([]);
    expect(lib.search("zanzibarite").map((p) => p.dir)).toEqual([page.dir]);
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("lists a page the index has lost before its files move back", () => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    removeIndexed(lib.db, page.id);
    chmodSync(join(lib.root, "2026/05"), 0o555);
    try {
      reopen();
    } finally {
      chmodSync(join(lib.root, "2026/05"), 0o755);
    }
    expect(lib.get(page.id).dir).toBe(page.dir);
    expect(leftovers()).toHaveLength(1);
    expect(lib.reindex()).toMatchObject({ indexed: 3, skipped: [] });
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("is finished by deleting the page again, though another process puts it back meanwhile", () => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    const exec = lib.db.exec.bind(lib.db);
    let commits = 0;
    lib.db.exec = (sql) => {
      exec(sql);
      if (sql === "COMMIT" && ++commits === 1) openLibrary(lib.root).close();
      return lib.db;
    };
    lib.remove(page.id);
    expect(existsSync(lib.pathOf(page))).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(lib.list()).toHaveLength(2);
  });

  it("keeps the files when the page is deleted again while a copy stands in another folder", () => {
    const page = lib.search("zanzibarite")[0]!;
    cpSync(lib.pathOf(page, ""), join(lib.root, "2026/05/copy"), { recursive: true });
    kill(page);
    expect(() => lib.remove(page.id)).toThrow(/more than one folder holds page .*\.deleting-.*not deleted/);
    expect(leftovers()).toHaveLength(1);
    expect(existsSync(join(lib.root, "2026/05/copy"))).toBe(true);
    expect(lib.get(page.id).id).toBe(page.id);
  });

  it("is undone inside the library, though the index names a place outside it", () => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    lib.db.prepare("UPDATE pages SET dir = '../outside' WHERE id = ?").run(page.id);
    reopen();
    expect(existsSync(join(lib.root, "../outside"))).toBe(false);
    expect(lib.get(page.id).dir).toBe(page.dir);
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("is finished by deleting the page again", () => {
    const [page, other] = [lib.search("zanzibarite")[0]!, lib.search("ledger")[0]!];
    kill(page);
    kill(other);
    lib.remove(page.id);
    expect(leftovers()).toEqual([`.deleting-${other.id}-99999`]);
    expect(() => lib.get(page.id)).toThrow(/no page/);
  });

  it("is settled under the write lock", () => {
    kill(lib.search("zanzibarite")[0]!);
    const { db } = lib;
    const other = new Database(join(lib.root, DB_FILE), { timeout: 0 });
    const prepare = db.prepare.bind(db);
    const tries: string[] = [];
    db.prepare = ((sql: string) => {
      if (sql === "SELECT dir FROM pages WHERE id = ?") {
        try {
          other.exec("BEGIN IMMEDIATE; ROLLBACK");
          tries.push("written");
        } catch (err) {
          tries.push((err as { code: string }).code);
        }
      }
      return prepare(sql);
    }) as typeof db.prepare;
    lib.reindex();
    other.close();
    expect(tries).toEqual(["SQLITE_BUSY", "SQLITE_BUSY"]);
  });

  it("does not hold up opening the library while another process writes", () => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    const other = holdWriteLock();
    try {
      const started = Date.now();
      reopen({ busyTimeoutMs: 5000 });
      expect(Date.now() - started).toBeLessThan(2500);
      expect(lib.db.pragma("busy_timeout", { simple: true })).toBe(5000);
      expect(leftovers()).toHaveLength(1);
    } finally {
      other.close();
    }
  });

  describe("while the page was saved again as another", () => {
    const again = "0twin0twin00";
    const versions = () => lib.list({ allVersions: true }).filter(({ url }) => url === "https://blog.example/kelp");

    const saveAgain = (page: PageRecord, tags = ["own"]) => {
      const dir = page.dir.replace(page.id, again);
      cpSync(lib.pathOf(page, ""), join(lib.root, dir), { recursive: true });
      writeFileSync(join(lib.root, dir, META_FILE), JSON.stringify({ ...readMeta(lib.root, page.dir), id: again, tags }));
      kill(page);
      indexEntry(lib.db, readCaptureFolder(lib.root, dir));
      return dir;
    };

    it.each(Object.entries(settle))("leaves the new copy alone in the list, with the tags of both, by %s", (_, run) => {
      const dir = saveAgain(lib.search("zanzibarite")[0]!);
      run();
      expect(versions()).toMatchObject([{ id: again, tags: ["own", "sea"] }]);
      expect(readMeta(lib.root, dir).tags).toEqual(["own", "sea"]);
      expect(leftovers()).toEqual([]);
    });

    it("gives the new copy the tags also when the index has lost the old one", () => {
      const page = lib.search("zanzibarite")[0]!;
      saveAgain(page);
      removeIndexed(lib.db, page.id);
      reopen();
      expect(versions()).toMatchObject([{ id: again, tags: ["own", "sea"] }]);
      expect(leftovers()).toEqual([]);
    });

    it.each([
      ["address", { url: "https://blog.example/other" }],
      ["bytes", { sha256: "0".repeat(64), sourceSha256: undefined }],
      ["byline, one that a reindex refuses,", { byline: 5 }],
    ])("keeps both when the listed one's own meta.json gives another %s than the index", (_, change) => {
      const page = lib.search("zanzibarite")[0]!;
      const file = join(lib.root, saveAgain(page), META_FILE);
      writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, "utf8")) as object), ...change }));
      reopen();
      expect(lib.list({ allVersions: true }).map(({ id }) => id)).toEqual(expect.arrayContaining([again, page.id]));
      expect(existsSync(join(lib.root, page.dir))).toBe(true);
    });

    it.each([
      ["only the old one has a file", PDF_FILE, null],
      ["a file put in by hand is not the same in the two", "notes.txt", "other notes"],
      ["such a file is named like a property of every object", "constructor", "other notes"],
    ])("keeps both when %s", (_, name, theirs) => {
      const page = lib.search("zanzibarite")[0]!;
      const dir = saveAgain(page);
      if (theirs) writeFileSync(join(lib.root, dir, name), theirs);
      writeFileSync(join(lib.root, `.deleting-${page.id}-99999`, name), "the old one's");
      reopen();
      expect(versions().map(({ id }) => id).sort()).toEqual([again, page.id].sort());
      expect(readFileSync(join(lib.root, page.dir, name), "utf8")).toBe("the old one's");
    });

    it.each([
      ["its row is as it was", null],
      ["its row names a place outside the library", "../outside"],
    ])("does not list the old one without its files while the new one cannot be given its tags: %s", (_, dir) => {
      const page = lib.search("zanzibarite")[0]!;
      const kept = join(lib.root, saveAgain(page));
      if (dir) lib.db.prepare("UPDATE pages SET dir = ? WHERE id = ?").run(dir, page.id);
      chmodSync(kept, 0o555);
      try {
        reopen();
        expect(versions().map(({ id }) => id)).toEqual([again]);
        expect(leftovers()).toEqual([`.deleting-${page.id}-99999`]);
      } finally {
        chmodSync(kept, 0o755);
      }
      reopen();
      expect(versions()).toMatchObject([{ id: again, tags: ["own", "sea"] }]);
      expect(leftovers()).toEqual([]);
    });

    it("gives the cause and the way out when the index undoes the whole change", () => {
      const dir = saveAgain(lib.search("zanzibarite")[0]!);
      lib.db.exec("CREATE TRIGGER no_tags BEFORE UPDATE OF tags ON pages BEGIN SELECT RAISE(ROLLBACK, 'no room'); END");
      expect(() => lib.reindex()).toThrow(new RegExp(`cannot be written to ${dir}, .* \\(no room\\); put that right, or move \\.deleting-\\S+ out of the library`));
      lib.db.exec("DROP TRIGGER no_tags");
      expect(lib.reindex().skipped).toEqual([]);
      expect(versions()).toMatchObject([{ id: again, tags: ["own", "sea"] }]);
    });

    it.each(["ABORT", "ROLLBACK"])("loses no tag when the index refuses the tags at first: %s", (how) => {
      const page = lib.search("zanzibarite")[0]!;
      saveAgain(page);
      lib.db.exec(`CREATE TRIGGER no_tags BEFORE UPDATE OF tags ON pages BEGIN SELECT RAISE(${how}, 'no room'); END`);
      reopen();
      expect(leftovers()).toContain(`.deleting-${page.id}-99999`);
      lib.db.exec("DROP TRIGGER no_tags");
      reopen();
      expect(versions()).toMatchObject([{ id: again, tags: ["own", "sea"] }]);
      expect(leftovers()).toEqual([]);
    });

    it("is finished though the new copy cannot be written, when that has the tags already", () => {
      const dir = join(lib.root, saveAgain(lib.search("zanzibarite")[0]!, ["own", "sea"]));
      chmodSync(dir, 0o555);
      try {
        expect(lib.reindex().skipped).toEqual([]);
      } finally {
        chmodSync(dir, 0o755);
      }
      expect(versions()).toMatchObject([{ id: again, tags: ["own", "sea"] }]);
      expect(leftovers()).toEqual([]);
    });

    it.each([
      ["the cause is put right", (_: string, putRight: () => void) => putRight(), ["own", "sea"]],
      ["the old copy is moved out", (left: string) => renameSync(join(lib.root, left), join(tmp, "moved-out")), ["own"]],
    ])("keeps the files, and says what to do, when the new copy cannot be given the tags: %s", (_, remedy, tags) => {
      const page = lib.search("zanzibarite")[0]!;
      const dir = saveAgain(page);
      const left = `.deleting-${page.id}-99999`;
      const putRight = () => chmodSync(join(lib.root, dir), 0o755);
      chmodSync(join(lib.root, dir), 0o555);
      try {
        expect(lib.reindex().skipped).toEqual([
          {
            dir: left,
            reason: `a delete that did not finish: the tags of ${left} cannot be written to ${dir}, the new copy of its page (EACCES: permission denied); put that right, or move ${left} out of the library if its tags can go, then run pa reindex again`,
          },
        ]);
        expect(readMeta(lib.root, left).tags).toEqual(["sea"]);
        remedy(left, putRight);
        expect(lib.reindex().skipped).toEqual([]);
      } finally {
        putRight();
      }
      expect(versions()).toMatchObject([{ id: again, tags }]);
      expect(leftovers()).toEqual([]);
    });
  });
});

describe("a killed delete's folder that holds another page", () => {
  let page: PageRecord;
  let other: PageRecord;
  let name: string;

  beforeEach(() => {
    [page, other] = lib.list() as [PageRecord, PageRecord];
    name = `.deleting-${page.id}-99999`;
    rmSync(lib.pathOf(page, ""), { recursive: true });
    renameSync(lib.pathOf(other, ""), join(lib.root, name));
  });

  it("is not erased by a delete", () => {
    expect(() => lib.remove(page.id)).toThrow(`${name} holds page ${other.id}: not deleted`);
    expect(leftovers()).toEqual([name]);
  });

  it("is not erased by a delete when its meta.json cannot be read", () => {
    writeFileSync(join(lib.root, name, META_FILE), "{ not json");
    expect(() => lib.remove(page.id)).toThrow(failure("delete-unreadable", `${name} cannot be checked`));
    expect(leftovers()).toEqual([name]);
  });

  it("refuses the delete of the page it holds, and keeps that page listed", () => {
    expect(() => lib.remove(other.id)).toThrow(`${name} holds page ${other.id}: not deleted`);
    expect(lib.get(other.id).id).toBe(other.id);
  });

  it.each([
    ["can", () => {}],
    ["cannot", () => writeFileSync(join(lib.root, name, META_FILE), "{ not json")],
  ])("does not hold up the delete of a third page when its meta.json %s be read", (_, prepare) => {
    const third = lib.list()[2]!;
    prepare();
    lib.remove(third.id);
    expect(existsSync(lib.pathOf(third, ""))).toBe(false);
    expect(leftovers()).toEqual([name]);
  });

  it.each([
    ["listed", () => {}],
    ["not listed", () => removeIndexed(lib.db, page.id)],
  ])("is reported, not put back, when the page it is named after is %s", (_, prepare) => {
    prepare();
    lib.close();
    lib = openLibrary(lib.root);
    expect(leftovers()).toEqual([name]);
    expect(existsSync(lib.pathOf(page, ""))).toBe(false);
    expect(lib.reindex().skipped).toContainEqual({ dir: name, reason: expect.stringContaining(`holds page ${other.id}`) });
    expect(leftovers()).toEqual([name]);
  });
});
