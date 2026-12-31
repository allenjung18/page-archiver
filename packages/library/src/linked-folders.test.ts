import { existsSync, mkdirSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { failure, removeLibrary, seededLibrary } from "./library.testkit.ts";
import { openLibrary, type Library } from "./library.ts";
import { type PageRecord } from "./search.ts";

const disk = vi.hoisted(() => ({ isApart: false }));

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const renameAcross = (from: string, to: string) => {
    if (disk.isApart) throw Object.assign(new Error(`EXDEV: cross-device link not permitted, rename '${from}' -> '${to}'`), { code: "EXDEV" });
    fs.renameSync(from, to);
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

afterEach(() => {
  disk.isApart = false;
  removeLibrary(lib, tmp);
});

function linkTo(target: string, dir: string): void {
  mkdirSync(dirname(target), { recursive: true });
  renameSync(join(lib.root, dir), target);
  symlinkSync(relative(dirname(join(lib.root, dir)), target), join(lib.root, dir));
}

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

  it("is refused when the link leads to itself, and works once the link is removed", () => {
    renameSync(join(lib.root, "2026"), join(tmp, "away"));
    symlinkSync("2026", join(lib.root, "2026"));
    expect(() => lib.remove(page.id)).toThrow(failure("delete-unreadable", "2026 is a link to a folder that is not there"));
    unlinkSync(join(lib.root, "2026"));
    lib.remove(page.id);
    expect(isListed()).toBe(false);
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
