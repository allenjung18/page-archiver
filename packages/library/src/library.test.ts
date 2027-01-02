import fs, { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARCHIVE_FILE, META_FILE, type PageMeta } from "@page-archiver/core";
import { DB_FILE } from "./layout.ts";
import { openLibrary, type Library } from "./library.ts";
import { save, failure, ARTICLES, fileIn, seededLibrary, removeLibrary, reopened, leftoversIn, holdWriteLockOn } from "./library.testkit.ts";

let tmp: string;
let lib: Library;

const file = (name: string, html: string) => fileIn(tmp, name, html);
const holdWriteLock = () => holdWriteLockOn(lib);

function reopen(opts?: Parameters<typeof openLibrary>[1]): void {
  lib = reopened(lib, opts);
}

beforeEach(async () => {
  ({ tmp, lib } = await seededLibrary());
});

afterEach(() => {
  removeLibrary(lib, tmp);
});

describe("the library folder", () => {
  it("says which URL to pass for a file saved from a URL with a password, and stores nothing of it", async () => {
    const f = file("signed-in.html", save({ ...ARTICLES[0]!, url: "https://bob:s3cret@gazette.example/new" }));
    const before = lib.list().length;
    await expect(lib.importFile(f)).rejects.toThrow(/^the file was saved from a URL with a user name or a password.*pass the URL without them$/);
    expect(lib.list()).toHaveLength(before);
  });

  it("writes each capture to YYYY/MM/<slug>-<id>/ with meta.json and the archive", () => {
    const pages = lib.list();
    expect(pages.map((p) => p.dir)).toEqual([
      expect.stringMatching(/^2026\/07\/the-fog-bell-[0-9a-z]{12}$/),
      expect.stringMatching(/^2026\/05\/kelp-in-winter-[0-9a-z]{12}$/),
      expect.stringMatching(/^2026\/03\/tides-of-the-inner-basin-[0-9a-z]{12}$/),
    ]);
    for (const p of pages) {
      expect(p.dir.endsWith(p.id)).toBe(true);
      expect(existsSync(lib.pathOf(p))).toBe(true);
      const meta = JSON.parse(readFileSync(lib.pathOf(p, META_FILE), "utf8")) as PageMeta;
      expect(meta.id).toBe(p.id);
      expect(p.bytes).toBe(["archive.html", "reader.html"].reduce((sum, name) => sum + statSync(lib.pathOf(p, name)).size, 0));
    }
  });
});

describe("a library that must be there already", () => {
  it.each([
    ["no folder", () => {}],
    ["an empty folder", (dir: string) => mkdirSync(dir)],
    ["a folder of other files", (dir: string) => mkdirSync(join(dir, "2026", "holiday"), { recursive: true })],
    ["photos kept by year and month", (dir: string) => mkdirSync(join(dir, "2026", "05", "holiday"), { recursive: true })],
    ["a copy of an index under another name", (dir: string) => {
      mkdirSync(dir);
      writeFileSync(join(dir, `${DB_FILE}.backup`), "x");
    }],
    ["a file", (dir: string) => writeFileSync(dir, "x")],
  ])("is refused, and not made, when the path has %s", (_, make) => {
    const dir = join(tmp, "typo");
    make(dir);
    const before = existsSync(dir) && statSync(dir).isDirectory() ? readdirSync(dir) : existsSync(dir);
    expect(() => openLibrary(dir, { mustExist: true })).toThrow(`no library in ${dir}: `);
    expect(existsSync(dir) && statSync(dir).isDirectory() ? readdirSync(dir) : existsSync(dir)).toEqual(before);
  });

  it.each([
    ["only its index", () => readdirSync(lib.root).forEach((n) => n.startsWith(DB_FILE) || rmSync(join(lib.root, n), { recursive: true })), 3],
    ["only its captures", () => rmSync(join(lib.root, DB_FILE)), 3],
    ["only a delete that was killed", () => {
      const page = lib.search("zanzibarite")[0]!;
      renameSync(join(lib.root, page.dir), join(lib.root, `.deleting-${page.id}-1`));
      readdirSync(lib.root).forEach((n) => n.startsWith(".") || rmSync(join(lib.root, n), { recursive: true }));
    }, 1],
    ["only a delete that was cut short while it erased", () => {
      readdirSync(lib.root).forEach((n) => rmSync(join(lib.root, n), { recursive: true }));
      mkdirSync(join(lib.root, ".deleted-0half0half00-1"));
    }, 0],
    ["only a save that was killed", () => {
      readdirSync(lib.root).forEach((n) => rmSync(join(lib.root, n), { recursive: true }));
      writeFileSync(join(lib.root, ".saving-0half0half00-999999"), "2026/05/half-0half0half00");
    }, 0],
  ])("opens with %s", (_, strip, pages) => {
    lib.close();
    const { root } = lib;
    lib = openLibrary(root);
    strip();
    lib.close();
    lib = openLibrary(root, { mustExist: true });
    expect(lib.list()).toHaveLength(pages);
  });

  it("says that a disk is away, and makes nothing, when every year is a link to one that is not there", () => {
    const dir = join(tmp, "linked");
    mkdirSync(dir);
    for (const year of ["2025", "2026"]) symlinkSync(join(tmp, "away", year), join(dir, year));
    expect(() => openLibrary(dir, { mustExist: true })).toThrow(`${dir} has no index and no page that can be read, and 2025, 2026 in it cannot be reached, as when a disk is not connected: `);
    expect(readdirSync(dir)).toEqual(["2025", "2026"]);
  });

  it.each(["", "/"])("names the link and what to do when the library is itself a link to a disk that is away: lib%s", (end) => {
    const link = join(tmp, "linked");
    symlinkSync(join(tmp, "away"), link);
    expect(() => openLibrary(`${link}${end}`, { mustExist: true })).toThrow(`no library in ${link}${end}: linked is a link to a folder that is not there; connect its disk or repair the link, then run this again`);
  });

  it("says that a library in a folder that may not be looked into cannot be read", () => {
    const shut = join(tmp, "shut");
    mkdirSync(join(shut, "in/lib"), { recursive: true });
    chmodSync(shut, 0o000);
    try {
      expect(() => openLibrary(join(shut, "in/lib"), { mustExist: true })).toThrow(/^no library in .*: lib cannot be read \(EACCES: permission denied\); put that right, then run this again$/);
    } finally {
      chmodSync(shut, 0o755);
    }
  });

  it("names the file an index left behind, when that is all there is", () => {
    const dir = join(tmp, "left");
    mkdirSync(dir);
    writeFileSync(join(dir, `${DB_FILE}-journal`), "x");
    expect(() => openLibrary(dir, { mustExist: true })).toThrow(`${DB_FILE}-journal is there without ${DB_FILE}`);
  });
});

describe("tags", () => {
  it("writes tags to meta.json, so they survive a rebuild", () => {
    const page = lib.search("zanzibarite")[0]!;
    expect(lib.tag(page.id.slice(0, 5), ["kelp", "to-read", "kelp"], ["sea"]).tags).toEqual(["kelp", "to-read"]);
    expect((JSON.parse(readFileSync(lib.pathOf(page, META_FILE), "utf8")) as PageMeta).tags).toEqual(["kelp", "to-read"]);
    lib.reindex();
    expect(lib.list({ tags: ["to-read"] }).map((p) => p.id)).toEqual([page.id]);
    expect(lib.tag(page.id, [], [" to-read "]).tags).toEqual(["kelp"]);
  });

  it("has the new meta.json on the disk before it replaces the old one", () => {
    const page = lib.search("zanzibarite")[0]!;
    const inode = () => statSync(lib.pathOf(page, META_FILE)).ino;
    const old = inode();
    const marked = () => readdirSync(lib.root).filter((name) => name.startsWith(".tagging-")).map((name) => statSync(join(lib.root, name)).ino);
    const flushed: Array<{ file: number; marked: number[]; listed: number }> = [];
    const sync = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => void flushed.push({ file: fs.fstatSync(fd).ino, marked: marked(), listed: inode() }));
    lib.tag(page.id, ["kelp"]);
    sync.mockRestore();
    const mark = flushed[0]!.file;
    expect(flushed).toEqual([{ file: mark, marked: [mark], listed: old }, { file: inode(), marked: [mark], listed: old }]);
  });

  it("refuses a page whose folder holds another page, and changes nothing", () => {
    const page = lib.search("zanzibarite")[0]!;
    const other = lib.list().find((p) => p.id !== page.id)!;
    const held = readFileSync(lib.pathOf(other, META_FILE), "utf8");
    writeFileSync(lib.pathOf(page, META_FILE), held);
    expect(() => lib.tag(page.id, ["kelp"])).toThrow(failure("tag-refused", `not tagged: ${page.dir} holds page ${other.id}, not ${page.id}; pa reindex lists each page under the folder that holds it`));
    expect(readFileSync(lib.pathOf(page, META_FILE), "utf8")).toBe(held);
    expect(lib.get(page.id).tags).toEqual(["sea"]);
  });

  it("refuses a page whose meta.json is gone, in the words of the reader of it", () => {
    const page = lib.search("zanzibarite")[0]!;
    rmSync(lib.pathOf(page, META_FILE));
    expect(() => lib.tag(page.id, ["kelp"])).toThrow(failure("tag-unreadable", /^no meta\.json \(an unfinished capture\)$/));
    expect(lib.get(page.id).tags).toEqual(["sea"]);
  });

  it("refuses a page the index places outside the library's own folders, and changes nothing", () => {
    const page = lib.search("zanzibarite")[0]!;
    const outside = join(tmp, "outside");
    renameSync(join(lib.root, page.dir), outside);
    const held = readFileSync(join(outside, META_FILE), "utf8");
    const dir = relative(lib.root, outside);
    lib.db.prepare("UPDATE pages SET dir = ? WHERE id = ?").run(dir, page.id);
    expect(() => lib.tag(page.id, ["kelp"])).toThrow(failure("tag-refused", `not tagged: ${dir} is not a page's folder in this library; pa reindex lists each page under the folder that holds it`));
    expect(readFileSync(join(outside, META_FILE), "utf8")).toBe(held);
    expect(lib.get(page.id).tags).toEqual(["sea"]);
  });

  it("keeps the tags another process adds while it waits to write", () => {
    const page = lib.search("zanzibarite")[0]!;
    const other = openLibrary(lib.root);
    const transaction = lib.db.transaction.bind(lib.db);
    const spy = vi.spyOn(lib.db, "transaction").mockImplementationOnce(((fn: () => unknown) => {
      other.tag(page.id, ["theirs"]);
      return transaction(fn);
    }) as never);
    try {
      expect(lib.tag(page.id, ["mine"]).tags).toEqual(["sea", "theirs", "mine"]);
    } finally {
      spy.mockRestore();
      other.close();
    }
    expect((JSON.parse(readFileSync(lib.pathOf(page, META_FILE), "utf8")) as PageMeta).tags).toEqual(["sea", "theirs", "mine"]);
  });

  it("changes nothing while another process holds the write lock", () => {
    const page = lib.search("zanzibarite")[0]!;
    const before = readFileSync(lib.pathOf(page, META_FILE), "utf8");
    reopen({ busyTimeoutMs: 50 });
    const other = holdWriteLock();
    try {
      expect(() => lib.tag(page.id, ["kelp"])).toThrow(/^database is locked$/);
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    expect(readFileSync(lib.pathOf(page, META_FILE), "utf8")).toBe(before);
    expect(lib.get(page.id).tags).toEqual(["sea"]);
  });

  it("says that the tags are saved, and how to list them, when the index cannot take them", () => {
    const page = lib.search("zanzibarite")[0]!;
    lib.db.exec("CREATE TRIGGER no_tags BEFORE UPDATE OF tags ON pages BEGIN SELECT RAISE(ABORT, 'no room'); END");
    expect(() => lib.tag(page.id, ["kelp"])).toThrow(failure("tags-unlisted", /^tags saved, but not indexed \(no room\): pa reindex lists them$/));
    lib.db.exec("DROP TRIGGER no_tags");
    expect(lib.get(page.id).tags).toEqual(["sea"]);
    lib.reindex();
    expect(lib.get(page.id).tags).toEqual(["sea", "kelp"]);
  });

  it.each([
    ["the next open", () => reopen()],
    ["the next import", () => lib.importFile(fileIn(tmp, "again.html", save({ ...ARTICLES[2]!, body: "The bell, again.", savedAt: "2026-09-01T00:00:00Z" })))],
    ["a reindex", () => void lib.reindex()],
  ])("lists tags saved and not indexed with %s", async (_, settle) => {
    const page = lib.search("zanzibarite")[0]!;
    lib.db.exec("CREATE TRIGGER no_tags BEFORE UPDATE OF tags ON pages BEGIN SELECT RAISE(ABORT, 'no room'); END");
    expect(() => lib.tag(page.id, ["kelp"])).toThrow(failure("tags-unlisted", "tags saved"));
    lib.db.exec("DROP TRIGGER no_tags");
    await settle();
    expect(lib.get(page.id).tags).toEqual(["sea", "kelp"]);
    expect(leftoversIn(lib)).toEqual([]);
  });

  it("lists them once the page can be read, when it could not be at first", () => {
    const page = lib.search("zanzibarite")[0]!;
    const held = JSON.parse(readFileSync(lib.pathOf(page, META_FILE), "utf8")) as PageMeta;
    writeFileSync(join(lib.root, `.tagging-${page.id}-1`), "");
    writeFileSync(join(lib.root, ".tagging-0gone0gone00-1"), "");
    writeFileSync(lib.pathOf(page, META_FILE), "{");
    reopen();
    expect(leftoversIn(lib)).toEqual([`.tagging-${page.id}-1`]);
    writeFileSync(lib.pathOf(page, META_FILE), JSON.stringify({ ...held, tags: ["late"] }));
    reopen();
    expect(lib.get(page.id).tags).toEqual(["late"]);
    expect(leftoversIn(lib)).toEqual([]);
  });

  it("still reports a reindex that finds the index locked when it comes to those tags", () => {
    const page = lib.search("zanzibarite")[0]!;
    const mark = `.tagging-${page.id}-1`;
    reopen({ busyTimeoutMs: 20 });
    writeFileSync(join(lib.root, mark), "");
    const count = lib.list().length;
    lib.db.prepare("DELETE FROM pages WHERE id = ?").run(page.id);
    const begin = lib.db.transaction.bind(lib.db);
    let other: ReturnType<typeof holdWriteLock> | null = null;
    vi.spyOn(lib.db, "transaction").mockImplementation(((job: () => unknown) => {
      if (!lib.db.inTransaction && lib.db.prepare("SELECT 1 FROM pages WHERE id = ?").get(page.id)) other ??= holdWriteLock();
      return begin(job);
    }) as typeof lib.db.transaction);
    try {
      expect(lib.reindex()).toEqual({ indexed: count, skipped: [{ dir: mark, reason: "a tag change that is not indexed yet: database is locked" }] });
    } finally {
      other!.close();
    }
  });

  it("refuses a page the index gives an id with a path in it before it names a file after it", () => {
    lib.db.prepare("UPDATE pages SET id = 'aaaa/gone' WHERE id = ?").run(lib.search("zanzibarite")[0]!.id);
    expect(() => lib.tag("aaaa", ["kelp"])).toThrow(failure("tag-refused", "not tagged"));
  });

  it("names no file of a page the index places outside the library's own folders", () => {
    const page = lib.search("zanzibarite")[0]!;
    expect(() => lib.pathOf({ ...page, dir: "../outside" })).toThrow(failure("page-misplaced", /^\.\.\/outside is not a page's folder in this library; pa reindex lists each page under the folder that holds it$/));
  });

  it("does not say the tags are saved when meta.json cannot be written", () => {
    const page = lib.search("zanzibarite")[0]!;
    const before = readFileSync(lib.pathOf(page, META_FILE), "utf8");
    chmodSync(join(lib.root, page.dir), 0o500);
    try {
      expect(() => lib.tag(page.id, ["kelp"])).toThrow(/^EACCES/);
    } finally {
      chmodSync(join(lib.root, page.dir), 0o700);
    }
    expect(readFileSync(lib.pathOf(page, META_FILE), "utf8")).toBe(before);
    expect(lib.get(page.id).tags).toEqual(["sea"]);
    expect(leftoversIn(lib)).toEqual([]);
  });

  it.each([
    ["the id of another page", (id: string) => id, /^id \w{12} is already used by 2026\/05\/kelp-in-winter-/],
    ["an id of the wrong form", (id: string) => `${id}/..`, /^meta\.json has a malformed id: /],
  ])("a reindex skips and names a folder whose meta.json has %s", (_, idFor, reason) => {
    const page = lib.search("zanzibarite")[0]!;
    const dir = "2026/08/copied";
    cpSync(join(lib.root, page.dir), join(lib.root, dir), { recursive: true });
    const meta = JSON.parse(readFileSync(join(lib.root, dir, META_FILE), "utf8")) as PageMeta;
    writeFileSync(join(lib.root, dir, META_FILE), JSON.stringify({ ...meta, id: idFor(page.id) }));
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [{ dir, reason: expect.stringMatching(reason) }] });
    expect(lib.get(page.id).dir).toBe(page.dir);
  });

  it("refuses a meta.json whose tags are not a list, and leaves it as it is", () => {
    const page = lib.search("zanzibarite")[0]!;
    const path = lib.pathOf(page, META_FILE);
    const edited = JSON.stringify({ ...(JSON.parse(readFileSync(path, "utf8")) as object), tags: "news" });
    writeFileSync(path, edited);
    expect(() => lib.tag(page.id, ["x"])).toThrow("meta.json tags is not a list of strings");
    expect(readFileSync(path, "utf8")).toBe(edited);
  });

  it("finds pages by unique id prefix and refuses an unknown or ambiguous one", () => {
    const [p] = lib.list();
    expect(lib.get(p!.id.slice(0, 6)).id).toBe(p!.id);
    expect(() => lib.get("zzzzzzzz")).toThrow(/no page/);
    expect(() => lib.get("ab")).toThrow(/not a page id/);
  });

  it("refuses a prefix two page ids share, and remove by it deletes nothing", () => {
    const base = lib.list()[0]!;
    const baseDir = lib.pathOf(base, "");
    const folders = ["abcd1111xxxx", "abcd2222xxxx"].map((id, i) => {
      const dir = join(lib.root, "2026/08", `twin-${id}`);
      mkdirSync(dir, { recursive: true });
      const meta = JSON.parse(readFileSync(join(baseDir, META_FILE), "utf8")) as PageMeta;
      writeFileSync(join(dir, META_FILE), JSON.stringify({ ...meta, id, url: `https://twins.example/${i}`, capturedAt: "2026-08-02T10:00:00Z" }));
      writeFileSync(join(dir, ARCHIVE_FILE), readFileSync(join(baseDir, ARCHIVE_FILE)));
      return dir;
    });
    lib.reindex();
    expect(lib.get("abcd1111xxxx").id).toBe("abcd1111xxxx");
    expect(() => lib.get("abcd")).toThrow(/more than one page id starts with abcd/);
    expect(() => lib.remove("abcd")).toThrow(/more than one page id starts with abcd/);
    for (const dir of folders) expect(existsSync(dir), dir).toBe(true);
  });
});
