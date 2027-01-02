import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeIndexed } from "./db.ts";
import { ARTICLES, failure, newPage, onceWritten, removeLibrary, save, seededLibrary } from "./library.testkit.ts";
import { type Library } from "./library.ts";
import { settleSaves } from "./saves.ts";
import { unlistIn, whenLookingForACopyIn } from "./saving.testkit.ts";
import { type PageRecord } from "./search.ts";

const once = vi.hoisted(() => ({ by: "read", asked: "", run: null as (() => void) | null }));

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const runOnce = (path: unknown, by = "read") => {
    const then = typeof path === "string" && by === once.by && once.asked && path.endsWith(once.asked) ? once.run : null;
    if (then) once.run = null;
    then?.();
  };
  const readFile = (...args: Parameters<typeof fs.readFileSync>) => {
    runOnce(args[0]);
    return fs.readFileSync(...args);
  };
  const readDir = (...args: Parameters<typeof fs.readdirSync>) => {
    runOnce(args[0]);
    return fs.readdirSync(...args);
  };
  const exists = (path: Parameters<typeof fs.existsSync>[0]) => {
    runOnce(path, "look");
    return fs.existsSync(path);
  };
  return { ...fs, readFileSync: readFile, readdirSync: readDir, existsSync: exists };
});

const AWAY = "is a link to a folder that is not there; connect its disk, or repair or remove the link";
const ID = "0twin0twin00";
const MARK = `.saving-${ID}-999999999`;

let tmp: string;
let lib: Library;
let page: PageRecord;
let other: PageRecord;

beforeEach(async () => {
  ({ tmp, lib } = await seededLibrary());
  page = lib.get(lib.search("zanzibarite")[0]!.id);
  other = lib.list().find((p) => p.id !== page.id)!;
});

afterEach(() => {
  once.run = null;
  vi.restoreAllMocks();
  removeLibrary(lib, tmp);
});

const lose = () => renameSync(join(tmp, "disk"), join(tmp, "away"));
const find = () => renameSync(join(tmp, "away"), join(tmp, "disk"));
const isListed = (id = page.id) => lib.list({ allVersions: true }).some((p) => p.id === id);
const marks = () => readdirSync(lib.root).filter((n) => n.startsWith("."));

function onReadOf(asked: string, run: () => void): void {
  Object.assign(once, { by: "read", asked, run });
}

function onLookAt(asked: string, run: () => void): void {
  Object.assign(once, { by: "look", asked, run });
}

function onADisk(year: string): void {
  mkdirSync(join(tmp, "disk", year, "05"), { recursive: true });
  symlinkSync(join(tmp, "disk", year), join(lib.root, year));
}

describe("a save that was cut off, while the disk of its year goes away", () => {
  const dir = `2027/05/kelp-in-winter-${ID}`;

  const kept = [{ dir: MARK, reason: `a save that did not finish: 2027 ${AWAY}, then run pa reindex again` }];

  const cutOff = (own: string[]) => {
    onADisk("2027");
    cpSync(join(lib.root, page.dir), join(lib.root, dir), { recursive: true });
    const meta = JSON.parse(readFileSync(join(lib.root, dir, "meta.json"), "utf8")) as object;
    writeFileSync(join(lib.root, dir, "meta.json"), JSON.stringify({ ...meta, id: ID, tags: ["sea", ...own] }));
    writeFileSync(join(lib.root, MARK), dir);
    writeFileSync(join(lib.root, `${MARK}.json`), JSON.stringify({ had: ["sea"], own, lost: [], from: page.id }));
  };

  it.each([
    ["as its folder is looked for", ["own"], () => onLookAt(`${dir}/meta.json`, () => onLookAt(`${dir}/meta.json`, lose))],
    ["once the same page is found in another year", ["own"], () => onReadOf(`${dir}/meta.json`, () => onReadOf(`${page.dir}/meta.json`, lose))],
    ["as it is dropped for that page, which has its tags", [], () => onReadOf(`${dir}/meta.json`, () => onReadOf(`${page.dir}/meta.json`, () => onReadOf(`${dir}/meta.json`, () => onReadOf(`${page.dir}/meta.json`, lose))))],
  ])("keeps its mark when it goes %s, and is settled after", (_, own, arrange) => {
    cutOff(own);
    arrange();
    expect(settleSaves(lib.db, lib.root)).toEqual(kept);
    expect(marks()).toEqual([MARK, `${MARK}.json`]);
    find();
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect(lib.get(page.id).tags).toEqual(expect.arrayContaining(own));
    expect(marks()).toEqual([]);
  });
});

describe("a new save whose disk goes away once it is written", () => {
  const findAndLose = (id: string) => () => {
    find();
    onLookAt(id, lose);
  };

  it.each<[string, (id: string) => void]>([
    ["comes back while its link is looked at", () => onLookAt(lib.root, find)],
    ["comes back and goes away again", (id) => onLookAt(id, findAndLose(id))],
  ])("keeps its mark when the disk %s", async (_, next) => {
    onADisk("2027");
    const archive = newPage();
    const { id } = archive.meta;
    const leave = () => {
      lose();
      next(id);
    };
    await expect(lib.add(onceWritten(archive, leave))).rejects.toThrow(failure("saved-unlisted", "): pa reindex adds it"));
    expect(marks()).toEqual([`.saving-${id}-${process.pid}`]);
  });
});

describe("a save that was cut off, whose mark leads to no folder", () => {
  it.each([
    ["holds a NUL", "2026/05/a\0b"],
    ["names a folder whose name is too long", `2026/05/${"x".repeat(300)}`],
    ["names a folder below a file", "2026/05/note.txt"],
  ])("is over when the mark %s", (_, dir) => {
    writeFileSync(join(lib.root, "2026/05/note.txt"), "a note");
    writeFileSync(join(lib.root, MARK), dir);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect(marks()).toEqual([]);
  });
});

describe("a new version whose save was cut off", () => {
  async function cutOff(): Promise<PageRecord> {
    const noted: [string, string][] = [];
    whenLookingForACopyIn(lib, () => {
      for (const name of marks()) noted.push([name.replace(/-\d+(?=\.json$|$)/, "-999999999"), readFileSync(join(lib.root, name), "utf8")]);
    });
    const { page: newer } = await lib.importHtml(save({ ...ARTICLES[1]!, body: "<p>Another text of the same page.</p>", savedAt: "2026-08-01T08:30:00Z" }), { tags: ["later"] });
    unlistIn(lib, lib.root, newer);
    for (const [name, text] of noted) writeFileSync(join(lib.root, name), text);
    return newer;
  }

  const loseAnotherYear = () => symlinkSync(join(tmp, "nowhere"), join(lib.root, "2019"));
  const loseTheMonthBefore = () => {
    mkdirSync(join(tmp, "disk"));
    renameSync(join(lib.root, "2026/05"), join(tmp, "disk/05"));
    symlinkSync(join(tmp, "disk/05"), join(lib.root, "2026/05"));
    lose();
  };

  it("keeps the tags it began with when the folder of the version before it leads nowhere", async () => {
    const newer = await cutOff();
    loseTheMonthBefore();
    expect(lib.reindex()).toMatchObject({ skipped: [{ dir: "2026/05" }] });
    expect([...lib.get(newer.id).tags].sort()).toEqual(["later", "sea"]);
  });

  it.each([
    ["comes back", () => loseTheMonthBefore(), find],
    ["goes away", () => (loseTheMonthBefore(), find()), lose],
  ])("keeps the tags it began with when the disk of the version before it %s during the search", async (_, before, during) => {
    const newer = await cutOff();
    removeIndexed(lib.db, page.id);
    before();
    onReadOf("2026/08", during);
    expect(settleSaves(lib.db, lib.root)).toEqual([]);
    expect([...lib.get(newer.id).tags].sort()).toEqual(["later", "sea"]);
  });

  it("keeps the tags it began with when the version before it is in its place and only the index lacks it", async () => {
    const newer = await cutOff();
    removeIndexed(lib.db, page.id);
    expect(settleSaves(lib.db, lib.root)).toEqual([]);
    expect([...lib.get(newer.id).tags].sort()).toEqual(["later", "sea"]);
  });

  it("has the tags given since to the version before it, whose folder leads nowhere and which is still in the index", async () => {
    const newer = await cutOff();
    lib.tag(page.id, ["noted"]);
    loseTheMonthBefore();
    expect(settleSaves(lib.db, lib.root)).toEqual([]);
    expect([...lib.get(newer.id).tags].sort()).toEqual(["later", "noted", "sea"]);
  });

  it.each<[string, () => void, string[], () => string | undefined]>([
    ["has the tags given since to the version before it", () => lib.tag(page.id, ["noted"]), ["sea", "noted", "later"], () => page.id],
    ["has no tags of a deleted version before it, and does not name it", () => lib.remove(page.id), ["later"], () => undefined],
  ])("%s, when only a folder that never held it leads nowhere", async (_, change, tags, before) => {
    const newer = await cutOff();
    loseAnotherYear();
    change();
    expect(lib.reindex()).toMatchObject({ skipped: [{ dir: "2019" }] });
    expect([...lib.get(newer.id).tags].sort()).toEqual([...tags].sort());
    expect((JSON.parse(readFileSync(join(lib.root, newer.dir, "meta.json"), "utf8")) as { versionOf?: string }).versionOf).toBe(before());
    expect(marks()).toEqual([]);
  });
});

describe("a delete while another folder cannot be reached", () => {
  it("is refused when the disk that holds the page comes back during the search", () => {
    onADisk("2027");
    renameSync(join(lib.root, page.dir), join(lib.root, "2027/05/moved"));
    lose();
    onReadOf(`${other.dir}/meta.json`, find);
    expect(() => lib.remove(page.id)).toThrow(failure("delete-unreadable", "2027 is a link to a folder that is not there, and may hold the page: not deleted"));
    expect(isListed()).toBe(true);
    lib.remove(page.id);
    expect(isListed()).toBe(false);
    expect(existsSync(join(tmp, "disk/2027/05/moved"))).toBe(false);
  });

  it("is refused when the disk that holds the page goes away as the search begins", () => {
    onADisk("2025");
    renameSync(join(lib.root, page.dir), join(lib.root, "2025/05/moved"));
    onReadOf("/2026", lose);
    expect(() => lib.remove(page.id)).toThrow(failure("delete-unreadable", "2025 is a link to a folder that is not there, and may hold the page: not deleted"));
    expect(isListed()).toBe(true);
  });

  it("is refused when the disk of the page goes away once the page is found", () => {
    onADisk("2025");
    renameSync(join(lib.root, page.dir), join(lib.root, "2025/05/moved"));
    lib.reindex();
    onReadOf(lib.root, lose);
    expect(() => lib.remove(page.id)).toThrow(failure("delete-unreadable", "2025 is a link to a folder that is not there, and may hold the page: not deleted"));
    expect(isListed()).toBe(true);
  });

  it("works for a page in its place while another year may not be read", () => {
    onADisk("2027");
    chmodSync(join(tmp, "disk/2027"), 0o000);
    try {
      lib.remove(page.id);
    } finally {
      chmodSync(join(tmp, "disk/2027"), 0o700);
    }
    expect(isListed()).toBe(false);
  });

  it("does not ask for a broken link outside the library that the index names", () => {
    symlinkSync(join(tmp, "nowhere"), join(tmp, "dangling"));
    lib.db.prepare("UPDATE pages SET dir = '../dangling/05/x' WHERE id = ?").run(page.id);
    lib.remove(page.id);
    expect(existsSync(lib.pathOf(page))).toBe(false);
  });
});
