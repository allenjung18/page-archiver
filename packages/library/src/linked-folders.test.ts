import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importHtml } from "@page-archiver/core";
import { type LibraryErrorKind } from "./errors.ts";
import { ARTICLES, failure, removeLibrary, save, seededLibrary } from "./library.testkit.ts";
import { listCaptureFolders } from "./layout.ts";
import { openLibrary, type Library } from "./library.ts";
import { markIn, twinIn } from "./saving.testkit.ts";
import { type PageRecord } from "./search.ts";

const disk = vi.hoisted(() => ({ isApart: false, onceAside: null as (() => void) | null }));

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const isInTheYear = (path: string) => path.includes("/lib/2026/");
  const renameAcross = (from: string, to: string) => {
    if (disk.isApart && isInTheYear(from) !== isInTheYear(to)) throw Object.assign(new Error(`EXDEV: cross-device link not permitted, rename '${from}' -> '${to}'`), { code: "EXDEV" });
    fs.renameSync(from, to);
    const then = isInTheYear(from) && !isInTheYear(to) ? disk.onceAside : null;
    if (then) disk.onceAside = null;
    then?.();
  };
  return { ...fs, renameSync: renameAcross };
});

let tmp: string;
let lib: Library;
let page: PageRecord;

beforeEach(async () => {
  ({ tmp, lib } = await seededLibrary());
  page = lib.get(lib.search("zanzibarite")[0]!.id);
});

let closed: string[] = [];

afterEach(() => {
  disk.isApart = false;
  disk.onceAside = null;
  for (const dir of closed) chmodSync(dir, 0o700);
  closed = [];
  removeLibrary(lib, tmp);
});

function linkTo(target: string, dir: string): void {
  mkdirSync(dirname(target), { recursive: true });
  renameSync(join(lib.root, dir), target);
  symlinkSync(relative(dirname(join(lib.root, dir)), target), join(lib.root, dir));
}

function forbid(dir: string, mode = 0o000): void {
  closed.push(dir);
  chmodSync(dir, mode);
}

const allow = () => closed.forEach((dir) => chmodSync(dir, 0o700));

const isListed = () => lib.list().some((p) => p.id === page.id);

describe("a delete in a library with linked folders", () => {
  it.each([
    ["year", "2026", "disk/2026"],
    ["month", "2026/05", "disk/2026/05"],
    ["month, to another month of the library", "2026/05", "lib/2025/05"],
  ])("erases the page behind the link, and keeps the link and the other pages: %s", (_, dir, target) => {
    linkTo(join(tmp, target), dir);
    const others = lib.list().filter((p) => p.id !== page.id);
    lib.remove(page.id);
    expect(isListed()).toBe(false);
    expect(existsSync(lib.pathOf(page))).toBe(false);
    expect(readdirSync(join(lib.root, "2026/05"))).toEqual([]);
    expect(others.every((p) => existsSync(lib.pathOf(p)))).toBe(true);
    expect(readdirSync(lib.root).filter((n) => n.startsWith("."))).toEqual([]);
  });

  it.each([
    ["year", "2026"],
    ["month", "2026/05"],
    ["page", ""],
  ])("is refused while the link leads to no folder, and works once it does: %s", (_, linked) => {
    const dir = linked || page.dir;
    const away = join(tmp, "away");
    linkTo(join(tmp, "disk"), dir);
    renameSync(join(tmp, "disk"), away);
    expect(() => lib.remove(page.id)).toThrow(failure("delete-unreadable", `${dir} is a link to a folder that is not there, and may hold the page: not deleted; connect its disk, or repair or remove the link, then delete the page again`));
    expect(isListed()).toBe(true);
    renameSync(away, join(tmp, "disk"));
    lib.remove(page.id);
    expect(isListed()).toBe(false);
  });

  it.each([
    ["to itself", "2026"],
    ["below a file", "library.db/2026"],
  ])("is refused when the link leads %s, and works once the link is removed", (_, target) => {
    renameSync(join(lib.root, "2026"), join(tmp, "away"));
    symlinkSync(target, join(lib.root, "2026"));
    expect(() => lib.remove(page.id)).toThrow(failure("delete-unreadable", "2026 is a link to a folder that is not there"));
    unlinkSync(join(lib.root, "2026"));
    lib.remove(page.id);
    expect(isListed()).toBe(false);
  });

  const MAY_HOLD = "cannot be read (EACCES: permission denied), and may hold the page: not deleted; put that right, then delete the page again";
  it.each<[string, () => string, () => string, () => string]>([
    ["a year whose disk may not be entered", () => "2026", () => join(tmp, "disk"), () => "2026"],
    ["a month whose disk may not be entered", () => "2026/05", () => join(tmp, "disk"), () => "2026/05"],
    ["a page whose disk may not be entered", () => page.dir, () => join(tmp, "disk"), () => page.dir],
    ["a year that may not be read itself", () => "2026", () => join(tmp, "disk/linked"), () => "2026/05"],
    ["a month that may not be read itself", () => "2026/05", () => join(tmp, "disk/linked"), () => page.dir],
  ])("is refused while the link may not be read, and works once it may: %s", (_, linked, barred, named) => {
    linkTo(join(tmp, "disk/linked"), linked());
    forbid(barred());
    expect(() => lib.remove(page.id)).toThrow(failure("delete-unreadable", `${named()} ${MAY_HOLD}`));
    expect(isListed()).toBe(true);
    allow();
    lib.remove(page.id);
    expect(isListed()).toBe(false);
  });

  it.each([
    ["leads nowhere", () => renameSync(join(tmp, "disk"), join(tmp, "away")), "2025 is a link to a folder that is not there, and may hold the page: not deleted"],
    ["may not be read", () => forbid(join(tmp, "disk/2025")), `2025 ${MAY_HOLD}`],
  ])("is refused while the page is not in its place and another linked year %s", (_, lose, message) => {
    linkTo(join(tmp, "disk/2025"), "2026");
    renameSync(join(lib.root, "2026"), join(lib.root, "2025"));
    lose();
    expect(() => lib.remove(page.id)).toThrow(failure("delete-unreadable", message));
    expect(isListed()).toBe(true);
  });

  it.each([
    ["leads nowhere", () => renameSync(join(tmp, "disk"), join(tmp, "away")), "2026 is a link to a folder that is not there"],
    ["may not be read", () => forbid(join(tmp, "disk")), `2026 ${MAY_HOLD}`],
  ])("is refused when a copy is found elsewhere while the link to the page's own place %s", (_, lose, message) => {
    cpSync(join(lib.root, page.dir), join(lib.root, "2024/05/copy"), { recursive: true });
    linkTo(join(tmp, "disk/2026"), "2026");
    lose();
    expect(() => lib.remove(page.id)).toThrow(failure("delete-unreadable", message));
    expect(isListed()).toBe(true);
    expect(existsSync(join(lib.root, "2024/05/copy"))).toBe(true);
  });

  it("finds a page moved elsewhere in the library while another link leads nowhere", () => {
    symlinkSync(join(tmp, "nowhere"), join(lib.root, "2024"));
    renameSync(join(lib.root, page.dir), join(lib.root, "2026/05/renamed"));
    lib.remove(page.id);
    expect(existsSync(join(lib.root, "2026/05/renamed"))).toBe(false);
  });

  it.each(["2026", "2026/05"])("is refused when the link leads into another library, which keeps its page: %s", (dir) => {
    const root = join(tmp, "other");
    linkTo(join(root, dir), dir);
    const other = openLibrary(root);
    try {
      other.reindex();
      expect(() => lib.remove(page.id)).toThrow(failure("delete-elsewhere", `${page.dir} is in another library, through a link: not deleted; delete the page there, or remove the link, then delete the page again`));
      expect(isListed()).toBe(true);
      expect(existsSync(other.pathOf(page))).toBe(true);
      other.remove(page.id);
      lib.remove(page.id);
      expect(isListed()).toBe(false);
    } finally {
      other.close();
    }
  });

  it.each([
    ["year, to a year that is a link", "2026", "2026"],
    ["month, into a year that is a link", "2026/05", "2026"],
    ["month, to a month that is a link", "2026/05", "2026/05"],
  ])("is refused when the other library keeps the folder behind a link of its own: %s", (_, dir, theirs) => {
    const root = join(tmp, "other");
    linkTo(join(root, dir), dir);
    renameSync(join(root, theirs), join(tmp, "disk"));
    symlinkSync("../".repeat(theirs.split("/").length) + "disk", join(root, theirs));
    openLibrary(root).close();
    expect(() => lib.remove(page.id)).toThrow(failure("delete-elsewhere", `${page.dir} is in another library, through a link`));
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("is refused when the way to the other library has a link in a folder that is one", () => {
    const root = join(tmp, "other");
    linkTo(join(root, "2026"), "2026");
    openLibrary(root).close();
    mkdirSync(join(tmp, "far/away"), { recursive: true });
    symlinkSync("../../other/2026", join(tmp, "far/away/2026"));
    symlinkSync("far/away", join(tmp, "near"));
    unlinkSync(join(lib.root, "2026"));
    symlinkSync(join(tmp, "near/2026"), join(lib.root, "2026"));
    expect(() => lib.remove(page.id)).toThrow(failure("delete-elsewhere", `${page.dir} is in another library, through a link`));
  });

  it("is refused when the way to the other library goes up from a linked folder", () => {
    const root = join(tmp, "other");
    linkTo(join(root, "2026"), "2026");
    openLibrary(root).close();
    mkdirSync(join(root, "attic"));
    symlinkSync("other/attic", join(tmp, "near"));
    unlinkSync(join(lib.root, "2026"));
    symlinkSync("../near/../2026", join(lib.root, "2026"));
    expect(() => lib.remove(page.id)).toThrow(failure("delete-elsewhere", `${page.dir} is in another library, through a link`));
  });

  it("works when the link goes up from another link of the library", () => {
    linkTo(join(tmp, "disk/2026"), "2026");
    mkdirSync(join(tmp, "disk/attic"));
    symlinkSync("../disk/attic", join(lib.root, "near"));
    unlinkSync(join(lib.root, "2026"));
    symlinkSync("near/../2026", join(lib.root, "2026"));
    lib.remove(page.id);
    expect(isListed()).toBe(false);
  });

  it("works when the link leads to a folder of another library that is not one of its months", () => {
    const root = join(tmp, "other");
    linkTo(join(root, "attic/05"), "2026/05");
    openLibrary(root).close();
    lib.remove(page.id);
    expect(isListed()).toBe(false);
  });

  it("does not take a link to a file for one that may hold the page", () => {
    renameSync(join(lib.root, page.dir), join(tmp, "out"));
    writeFileSync(join(tmp, "note.txt"), "a note");
    symlinkSync(join(tmp, "note.txt"), join(lib.root, "2026/05/note.txt"));
    lib.remove(page.id);
    expect(isListed()).toBe(false);
  });

  it("is refused when the folder is on another disk, and works once the folder is moved out", () => {
    linkTo(join(tmp, "disk/2026"), "2026");
    disk.isApart = true;
    expect(() => lib.remove(page.id)).toThrow(failure("delete-elsewhere", `${page.dir} is on another disk than the library: not deleted; move it out of the library, then delete the page again`));
    expect(isListed()).toBe(true);
    expect(existsSync(lib.pathOf(page))).toBe(true);
    disk.isApart = false;
    renameSync(join(lib.root, page.dir), join(tmp, "out"));
    disk.isApart = true;
    lib.remove(page.id);
    expect(isListed()).toBe(false);
  });

  it("works when the library.db beside the linked folder is another program's", () => {
    linkTo(join(tmp, "disk/2026"), "2026");
    const theirs = new Database(join(tmp, "disk/library.db"));
    theirs.pragma("application_id = 1");
    theirs.exec("CREATE TABLE books (title)");
    theirs.close();
    lib.remove(page.id);
    expect(isListed()).toBe(false);
  });
});

describe("what was cut off in a library with linked folders", () => {
  const cutOffDelete = () => {
    const name = `.deleting-${page.id}-99999`;
    renameSync(join(lib.root, page.dir), join(lib.root, name));
    return name;
  };
  const cutOffSave = async () => {
    const newer = await lib.add(importHtml(save({ ...ARTICLES[1]!, body: "<p>Another text of the same page.</p>" }), { tags: ["later"] }));
    const name = `.saving-${page.id}-999999999`;
    writeFileSync(join(lib.root, name), page.dir);
    writeFileSync(join(lib.root, `${name}.json`), JSON.stringify({ had: [], own: page.tags, lost: [], from: newer.id }));
    return name;
  };
  const lost = {
    away: { lose: () => renameSync(join(tmp, "disk"), join(tmp, "away")), find: () => renameSync(join(tmp, "away"), join(tmp, "disk")), why: "is a link to a folder that is not there; connect its disk, or repair or remove the link, then run pa reindex again" },
    closed: { lose: () => forbid(join(tmp, "disk")), find: allow, why: "cannot be read (EACCES: permission denied); put that right, then run pa reindex again" },
  };

  it.each<[string, () => string, keyof typeof lost]>([
    ["year leads nowhere", () => "2026", "away"],
    ["month leads nowhere", () => "2026/05", "away"],
    ["page leads nowhere", () => page.dir, "away"],
    ["year may not be read", () => "2026", "closed"],
  ])("a delete keeps the files and says why while the link of the %s, and is put back after", (_, linked, how) => {
    const name = cutOffDelete();
    const dir = linked();
    if (dir === page.dir) mkdirSync(join(lib.root, dir));
    linkTo(join(tmp, "disk/linked"), dir);
    lost[how].lose();
    expect(lib.reindex().skipped).toContainEqual({ dir: name, reason: `a delete that did not finish: ${dir} ${lost[how].why}` });
    expect(existsSync(join(lib.root, name, "archive.html"))).toBe(true);
    if (dir === page.dir) unlinkSync(join(lib.root, dir));
    else lost[how].find();
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect(existsSync(lib.pathOf(page))).toBe(true);
    expect(existsSync(join(lib.root, name))).toBe(false);
  });

  it("a delete whose place is on another disk now keeps the files, says where they go, and is over once they are there", () => {
    const name = cutOffDelete();
    disk.isApart = true;
    const told = { indexed: 2, skipped: [{ dir: name, reason: `a delete that did not finish: ${page.dir} is on another disk than the library; move ${name} to ${page.dir}, then run pa reindex again` }] };
    expect(lib.reindex()).toEqual(told);
    expect(lib.reindex()).toEqual(told);
    expect(existsSync(join(lib.root, name, "archive.html"))).toBe(true);
    disk.isApart = false;
    renameSync(join(lib.root, name), join(lib.root, page.dir));
    disk.isApart = true;
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
  });

  it("a delete whose month may not be written to keeps the files and says why", () => {
    const name = cutOffDelete();
    forbid(join(lib.root, "2026/05"), 0o500);
    expect(lib.reindex().skipped).toEqual([{ dir: name, reason: `a delete that did not finish: ${name} cannot be moved to ${page.dir} (EACCES: permission denied); put that right, then run pa reindex again` }]);
    expect(existsSync(join(lib.root, name, "archive.html"))).toBe(true);
  });

  it.each<[string, () => string, () => void, string, () => void]>([
    ["the link to its year leads nowhere", () => "2026", () => lost.away.lose(), lost.away.why, () => lost.away.find()],
    ["its folder may not be entered", () => `${page.dir}/meta.json`, () => forbid(join(lib.root, page.dir)), lost.closed.why, allow],
  ])("a save keeps what it knows of the tags while %s, and is listed with them after", async (_, dir, lose, why, find) => {
    const name = await cutOffSave();
    linkTo(join(tmp, "disk/2026"), "2026");
    lose();
    expect(lib.reindex().skipped).toContainEqual({ dir: name, reason: `a save that did not finish: ${dir()} ${why}` });
    find();
    expect(lib.reindex()).toEqual({ indexed: 4, skipped: [] });
    expect(lib.get(page.id).tags).toEqual(expect.arrayContaining([...page.tags, "later"]));
    expect(existsSync(join(lib.root, name))).toBe(false);
  });

  it("a new version keeps the tags it took from the one before while the link to that one's month leads nowhere", async () => {
    const { page: newer } = await lib.importHtml(save({ ...ARTICLES[1]!, body: "<p>Another text of the same page.</p>", savedAt: "2026-08-01T08:30:00Z" }), { tags: ["later"] });
    const name = `.saving-${newer.id}-999999999`;
    writeFileSync(join(lib.root, name), newer.dir);
    writeFileSync(join(lib.root, `${name}.json`), JSON.stringify({ had: page.tags, own: ["later"], lost: [], from: page.id }));
    linkTo(join(tmp, "disk/linked"), "2026/05");
    lost.away.lose();
    expect(lib.reindex()).toMatchObject({ indexed: 3, skipped: [{ dir: "2026/05" }] });
    expect(lib.get(newer.id).tags).toEqual([...page.tags, "later"]);
    lost.away.find();
    expect(lib.reindex()).toEqual({ indexed: 4, skipped: [] });
    expect(lib.get(newer.id).tags).toEqual([...page.tags, "later"]);
  });
});

describe("a move that is undone while the disk of the year goes away", () => {
  const GONE = "2026 is a link to a folder that is not there; connect its disk, or repair or remove the link";
  const lose = () => renameSync(join(tmp, "disk"), join(tmp, "away"));
  const find = () => renameSync(join(tmp, "away"), join(tmp, "disk"));

  it("leaves the files of a delete in the library, says why, and puts them back after", () => {
    linkTo(join(tmp, "disk/2026"), "2026");
    lib.db.exec("CREATE TRIGGER no_delete BEFORE DELETE ON pages BEGIN SELECT RAISE(ABORT, 'no room'); END");
    disk.onceAside = lose;
    expect(() => lib.remove(page.id)).toThrow(failure("delete-undone", `(${GONE}): pa reindex puts them back`));
    lib.db.exec("DROP TRIGGER no_delete");
    find();
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("says why a copy of a listed page is not back in its place, and the listed page stays whole", async () => {
    linkTo(join(tmp, "disk/2026"), "2026");
    disk.onceAside = () => {
      lose();
      throw new Error("no room");
    };
    await expect(lib.add(importHtml(save(ARTICLES[1]!), {}))).rejects.toThrow(
      failure("save-gone", new RegExp(`^no room; 2026/05/\\S+ is a copy of a page that is in the library already, and is not back in its place: 2026 is a link to a folder that is not there\\. There is nothing to put right: the next command erases the copy, \\.deleted-`)),
    );
    expect(readdirSync(lib.root).filter((n) => n.startsWith("."))).toEqual([expect.stringMatching(/^\.deleted-/)]);
    openLibrary(lib.root).close();
    expect(readdirSync(lib.root).filter((n) => n.startsWith("."))).toEqual([]);
    find();
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it.each<[string, string, string[], LibraryErrorKind]>([
    ["gives the tags of a copy that is not back in its place to the listed page", "", ["sea", "own"], "save-gone"],
    ["says that those tags are saved when only the index refuses them", "; tags saved, but not indexed (no room): pa reindex lists them", ["sea"], "save-tags-unlisted"],
  ])("%s", async (_, said, tags, kind) => {
    const month = join(lib.root, "2026/05");
    if (said) lib.db.exec("CREATE TRIGGER no_tags BEFORE UPDATE OF tags ON pages BEGIN SELECT RAISE(ABORT, 'no room'); END");
    disk.onceAside = () => {
      forbid(month, 0o555);
      throw new Error("no room");
    };
    const refused = await lib.add(importHtml(save(ARTICLES[1]!), { tags: ["own"] })).catch((err: unknown) => err as Error);
    allow();
    expect(refused).toEqual(failure(kind, /^no room; .* is not back in its place: /));
    expect((refused as Error).message.replace(/^.*erases the copy, \.deleted-[\w-]+/, "")).toBe(said);
    expect(lib.get(page.id).tags).toEqual(tags);
    expect((JSON.parse(readFileSync(lib.pathOf(page, "meta.json"), "utf8")) as { tags: string[] }).tags).toEqual(["sea", "own"]);
  });

  it("says nothing of tags that the listed page was given before its disk went away", async () => {
    linkTo(join(tmp, "disk/2026"), "2026");
    lib.close();
    lib = openLibrary(lib.root, { capture: async (url, opts) => importHtml(save(ARTICLES[1]!), { url, tags: opts?.tags, versionOf: opts?.versionOf }) });
    disk.onceAside = () => {
      lose();
      throw new Error("no room");
    };
    await expect(lib.save(ARTICLES[1]!.url, { tags: ["own"] })).rejects.toThrow(failure("save-gone", /erases the copy, \.deleted-[\w-]+$/));
    find();
    expect(lib.get(page.id).tags).toEqual(["sea", "own"]);
  });

  it("says that the tags of a copy were not added when the listed page cannot be reached either", async () => {
    linkTo(join(tmp, "disk/2026"), "2026");
    disk.onceAside = () => {
      lose();
      throw new Error("no room");
    };
    await expect(lib.add(importHtml(save(ARTICLES[1]!), { tags: ["own"] }))).rejects.toThrow(
      failure("save-untagged", new RegExp(`the next command erases the copy, \\.deleted-[\\w-]+; its tags were not added to page ${page.id} \\(.+\\): once that is put right, add them there$`)),
    );
    find();
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect(lib.get(page.id).tags).toEqual(page.tags);
  });

  it("asks for the disk when the copy is of a save that was cut off, and erases it after", () => {
    linkTo(join(tmp, "disk/2026"), "2026");
    const copy = twinIn(lib.root, page);
    markIn(lib.root, copy);
    disk.onceAside = () => {
      lose();
      throw new Error("no room");
    };
    expect(lib.reindex().skipped).toContainEqual({ dir: expect.stringMatching(/^\.saving-/), reason: expect.stringMatching(/is not back in its place: 2026 is a link to a folder that is not there; connect its disk, or repair or remove the link, then run pa reindex again$/) });
    find();
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect(readdirSync(lib.root).filter((n) => n.startsWith("."))).toEqual([]);
  });
});

describe("a copy of a listed page in a year on another disk", () => {
  const copyOf = (n: number) => importHtml(save(ARTICLES[n]!), { tags: ["own"] });
  const marks = () => readdirSync(lib.root).filter((n) => n.startsWith("."));

  it("is listed as a page of its own when it is saved, and nothing is lost", async () => {
    disk.isApart = true;
    const copy = await lib.add(copyOf(1));
    expect(copy.id).not.toBe(page.id);
    expect(lib.list({ allVersions: true }).map((p) => p.id)).toEqual(expect.arrayContaining([page.id, copy.id]));
    expect([page, copy].every((p) => existsSync(lib.pathOf(p)))).toBe(true);
    expect(marks()).toEqual([]);
    expect(lib.reindex()).toEqual({ indexed: 4, skipped: [] });
  });

  it("is listed with its tags when its save was cut off", () => {
    const id = "0twin0twin00";
    const dir = `2026/05/kelp-in-winter-${id}`;
    cpSync(join(lib.root, page.dir), join(lib.root, dir), { recursive: true });
    const meta = JSON.parse(readFileSync(join(lib.root, dir, "meta.json"), "utf8")) as object;
    writeFileSync(join(lib.root, dir, "meta.json"), JSON.stringify({ ...meta, id, tags: ["sea", "own"] }));
    writeFileSync(join(lib.root, `.saving-${id}-999999999`), dir);
    writeFileSync(join(lib.root, `.saving-${id}-999999999.json`), JSON.stringify({ had: ["sea"], own: ["own"], lost: [], from: page.id }));
    disk.isApart = true;
    expect(lib.reindex()).toEqual({ indexed: 4, skipped: [] });
    expect([id, page.id].map((p) => lib.get(p).tags)).toEqual([["sea", "own"], expect.arrayContaining(["own"])]);
    expect(listCaptureFolders(lib.root)).toContain(dir);
    expect(marks()).toEqual([]);
  });
});
