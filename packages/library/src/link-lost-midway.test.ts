import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importHtml } from "@page-archiver/core";
import { removeIndexed } from "./db.ts";
import { ARTICLES, failure, newPage, onceWritten, removeLibrary, save, seededLibrary } from "./library.testkit.ts";
import { openLibrary, type Library } from "./library.ts";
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
  const ANOTHER = save({ ...ARTICLES[1]!, body: "<p>Another text of the same page.</p>", savedAt: "2026-08-01T08:30:00Z" });

  async function cutOff(meanwhile?: () => Promise<void>, begin = () => lib.importHtml(ANOTHER, { tags: ["later"] })): Promise<PageRecord> {
    const noted: [string, string][] = [];
    whenLookingForACopyIn(lib, () => {
      for (const name of marks()) noted.push([name.replace(/-\d+(?=\.json$|$)/, "-999999999"), readFileSync(join(lib.root, name), "utf8")]);
    });
    const { page: newer } = await begin();
    vi.restoreAllMocks();
    unlistIn(lib, lib.root, newer);
    await meanwhile?.();
    for (const [name, text] of noted) writeFileSync(join(lib.root, name), text);
    return newer;
  }

  const versionOf = ({ dir }: PageRecord) => (JSON.parse(readFileSync(join(lib.root, dir, "meta.json"), "utf8")) as { versionOf?: string }).versionOf;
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
  ])("keeps the tags it began with when the disk of the version before it %s during the first look", async (_, before, during) => {
    const newer = await cutOff();
    removeIndexed(lib.db, page.id);
    before();
    onReadOf("2026/08", during);
    expect(settleSaves(lib.db, lib.root)).toEqual([]);
    expect([...lib.get(newer.id).tags].sort()).toEqual(["later", "sea"]);
  });

  const AFTER = "2026-07-01T08:30:00.000Z";
  const LATER = "2026-09-01T08:30:00.000Z";
  type Notes = Record<string, unknown>;

  it.each<[string, { at?: string; edit?: (notes: Notes) => Notes; pid?: number; tags: string[]; isNamed: boolean }]>([
    ["takes the tags of one listed since that is dated after it", { at: AFTER, tags: ["between", "later"], isNamed: true }],
    ["keeps its tags when the one listed since is dated before it", { at: "2026-04-01T08:30:00.000Z", tags: ["later", "sea"], isNamed: false }],
    ["keeps its tags when the one listed since is of the same millisecond", { tags: ["later", "sea"], isNamed: false }],
    ["keeps its tags when the notes of an older release do not say how it is dated", { at: AFTER, edit: (notes) => ({ ...notes, fromAt: undefined }), tags: ["later", "sea"], isNamed: false }],
    ["keeps its tags when it is dated after the cut-off save", { at: AFTER, edit: (notes) => ({ ...notes, fromAt: LATER }), tags: ["later", "sea"], isNamed: false }],
    ["takes the tags of the latest one while its process runs, and does not name it", { at: LATER, edit: (notes) => ({ ...notes, fromLatest: true }), pid: 1, tags: ["between", "later"], isNamed: false }],
  ])("whose version before it is away %s", async (_, { at = page.capturedAt, edit = (notes) => notes, pid = 999999999, tags, isNamed }) => {
    let between = page;
    const newer = await cutOff(async () => {
      ({ page: between } = await lib.importHtml(save({ ...ARTICLES[1]!, body: "<p>Listed since.</p>", savedAt: at })));
      lib.tag(between.id, ["between"], ["sea"]);
    });
    const [mark, notes] = ["", ".json"].map((end) => join(lib.root, `.saving-${newer.id}-999999999${end}`)) as [string, string];
    writeFileSync(notes, JSON.stringify(edit(JSON.parse(readFileSync(notes, "utf8")) as Notes)));
    for (const path of [mark, notes]) renameSync(path, path.replace("999999999", String(pid)));
    removeIndexed(lib.db, page.id);
    loseTheMonthBefore();
    expect(settleSaves(lib.db, lib.root)).toEqual([]);
    expect([...lib.get(newer.id).tags].sort()).toEqual(tags);
    expect(versionOf(newer)).toBe(isNamed ? between.id : page.id);
  });

  it.each<[string, () => void, string[]]>([
    ["keeps the tags it began with beside those of one listed since that never had them", loseTheMonthBefore, ["between", "later", "sea"]],
    ["takes only the tags of the one listed since when the version before it was deleted", () => rmSync(join(lib.root, page.dir), { recursive: true }), ["between", "later"]],
  ])("%s", async (_, lose, tags) => {
    let between = page;
    const newer = await cutOff(async () => {
      removeIndexed(lib.db, page.id);
      ({ page: between } = await lib.importHtml(save({ ...ARTICLES[1]!, body: "<p>Listed since.</p>", savedAt: AFTER }), { tags: ["between"] }));
    });
    lose();
    expect(settleSaves(lib.db, lib.root)).toEqual([]);
    expect([...lib.get(newer.id).tags].sort()).toEqual(tags);
    expect(versionOf(newer)).toBe(between.id);
  });

  it("takes the tags of one listed since also when it was captured from its address", async () => {
    lib.close();
    lib = openLibrary(lib.root, { capture: async (url, opts) => importHtml(ANOTHER, { url, tags: opts?.tags, versionOf: opts?.versionOf }) });
    const meanwhile = async () => {
      const { page: between } = await lib.importHtml(save({ ...ARTICLES[1]!, body: "<p>Listed since.</p>", savedAt: AFTER }));
      lib.tag(between.id, ["between"], ["sea"]);
    };
    const newer = await cutOff(meanwhile, () => lib.save(ARTICLES[1]!.url, { tags: ["later"] }));
    removeIndexed(lib.db, page.id);
    loseTheMonthBefore();
    expect(settleSaves(lib.db, lib.root)).toEqual([]);
    expect([...lib.get(newer.id).tags].sort()).toEqual(["between", "later"]);
  });

  it("takes the tags given to the one listed since between two tries, when the first could not list it", async () => {
    let between = page;
    const newer = await cutOff(async () => void ({ page: between } = await lib.importHtml(save({ ...ARTICLES[1]!, body: "<p>Listed since.</p>", savedAt: AFTER }))));
    removeIndexed(lib.db, page.id);
    loseTheMonthBefore();
    lib.db.exec("CREATE TRIGGER no_insert BEFORE INSERT ON pages BEGIN SELECT RAISE(ABORT, 'no room'); END");
    expect(settleSaves(lib.db, lib.root)).toMatchObject([{ reason: "a save that did not finish: no room" }]);
    lib.db.exec("DROP TRIGGER no_insert");
    lib.tag(between.id, ["noted"]);
    expect(settleSaves(lib.db, lib.root)).toEqual([]);
    expect([...lib.get(newer.id).tags].sort()).toEqual(["later", "noted", "sea"]);
  });

  it("does not take back a tag taken off the one listed since between two tries", async () => {
    let between = page;
    const newer = await cutOff(async () => {
      removeIndexed(lib.db, page.id);
      ({ page: between } = await lib.importHtml(save({ ...ARTICLES[1]!, body: "<p>Listed since.</p>", savedAt: AFTER }), { tags: ["wrong"] }));
    });
    loseTheMonthBefore();
    lib.db.exec("CREATE TRIGGER no_insert BEFORE INSERT ON pages BEGIN SELECT RAISE(ABORT, 'no room'); END");
    expect(settleSaves(lib.db, lib.root)).toMatchObject([{ reason: "a save that did not finish: no room" }]);
    lib.db.exec("DROP TRIGGER no_insert");
    lib.tag(between.id, ["right"], ["wrong"]);
    expect(settleSaves(lib.db, lib.root)).toEqual([]);
    expect([...lib.get(newer.id).tags].sort()).toEqual(["later", "right", "sea"]);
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
    expect(versionOf(newer)).toBe(before());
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
