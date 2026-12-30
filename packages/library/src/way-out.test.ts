import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARCHIVE_FILE, META_FILE, type PageMeta } from "@page-archiver/core";
import { indexEntry, removeIndexed } from "./db.ts";
import { readCaptureFolder } from "./layout.ts";
import { openLibrary, type Library, type LibraryErrorKind } from "./library.ts";
import { type PageRecord } from "./search.ts";
import { idIn, seededLibrary, removeLibrary } from "./library.testkit.ts";

let tmp: string;
let lib: Library;

beforeEach(async () => {
  ({ tmp, lib } = await seededLibrary());
});

afterEach(() => {
  removeLibrary(lib, tmp);
});

function startDuringScan(begin: () => void): void {
  const early = `.saving-cccccccccccc-${process.pid}`;
  writeFileSync(join(lib.root, early), "2026/08/none-cccccccccccc");
  const kill = process.kill.bind(process);
  const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    spy.mockRestore();
    rmSync(join(lib.root, early));
    begin();
    return kill(pid, signal);
  });
}

describe("the way out that a refused delete names", () => {
  const damage = (dir: string) => writeFileSync(join(lib.root, dir, META_FILE), "{ not json");
  const DAMAGED = "Expected property name or '}' in JSON at position 2 (line 1 column 3)";
  const move = (from: string, to: string) => renameSync(join(lib.root, from), join(lib.root, to));
  const moveOut = (dir: string) => renameSync(join(lib.root, dir), join(tmp, `out-${dir.replaceAll("/", "-")}`));
  const refusal = (id: string, kind: LibraryErrorKind): string => {
    try {
      lib.remove(id);
    } catch (err) {
      expect(err).toHaveProperty("kind", kind);
      return (err as Error).message;
    }
    throw new Error("the delete was not refused");
  };
  const listed = () => lib.list().map((p) => p.id).sort();
  let page: PageRecord;
  let other: PageRecord;
  let third: PageRecord;
  let left: string;

  beforeEach(() => {
    page = lib.search("zanzibarite")[0]!;
    other = lib.search("ledger")[0]!;
    third = lib.list().find((p) => p.id !== page.id && p.id !== other.id)!;
    left = `.deleting-${page.id}-99999`;
  });

  it.each([
    ["the page's own folder", () => page.dir, () => {}],
    ["a killed delete's folder", () => left, () => move(page.dir, left)],
  ])("is to repair %s, or to move it out, when it cannot be read", (_, place, prepare) => {
    prepare();
    const dir = place();
    const meta = readFileSync(join(lib.root, dir, META_FILE), "utf8");
    damage(dir);
    expect(refusal(page.id, "delete-unreadable")).toBe(`${dir} cannot be checked (${DAMAGED}): not deleted; repair it or move it out of the library, then delete the page again`);
    moveOut(dir);
    lib.remove(page.id);
    expect(listed()).toEqual([other.id, third.id].sort());

    renameSync(join(tmp, `out-${dir.replaceAll("/", "-")}`), join(lib.root, page.dir));
    writeFileSync(join(lib.root, page.dir, META_FILE), meta);
    lib.reindex();
    lib.remove(page.id);
    expect(existsSync(lib.pathOf(page, ""))).toBe(false);
  });

  it("is to repair a folder, on one line, while a save writes another one", () => {
    const path = lib.pathOf(page, META_FILE);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), capturedAt: "bad\nskipped 2026/x" }));
    writeFileSync(join(lib.root, `.saving-bbbbbbbbbbbb-${process.pid}`), "2026/08/new-bbbbbbbbbbbb");
    expect(refusal(page.id, "delete-unreadable")).toMatch(/ cannot be checked \([^\n]*: bad\): not deleted; repair it or move it out of the library, then delete the page again$/);
  });

  it("is to repair a killed delete's folder where it is", () => {
    move(page.dir, left);
    const path = join(lib.root, left, META_FILE);
    const meta = readFileSync(path, "utf8");
    damage(left);
    expect(refusal(page.id, "delete-unreadable")).toContain("; repair it or");
    writeFileSync(path, meta);
    lib.remove(page.id);
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
    expect(existsSync(join(lib.root, left))).toBe(false);
  });

  it.each([
    ["the page the folder is named after", () => page, () => [other.id, third.id]],
    ["the page the folder holds", () => other, () => [third.id]],
  ])("is to move a mislabelled folder to its page's place, when %s is deleted", (_, target, kept) => {
    moveOut(page.dir);
    move(other.dir, left);
    const { id } = target();
    expect(refusal(id, "delete-mislabelled")).toBe(`${left} holds page ${other.id}: not deleted; move it to ${other.dir}, delete the page again, then run pa reindex`);
    move(left, other.dir);
    lib.remove(id);
    lib.reindex();
    expect(listed()).toEqual([...kept()].sort());
  });

  it("is a place the scan reads when the index has lost the page the folder holds, or names a taken one", () => {
    moveOut(page.dir);
    const own = other.dir;
    move(own, left);
    for (const change of [() => removeIndexed(lib.db, other.id), () => indexEntry(lib.db, { ...readCaptureFolder(lib.root, left), dir: third.dir })]) {
      change();
      expect(refusal(page.id, "delete-mislabelled")).toContain(`; move it to ${own}, delete`);
    }
    move(left, own);
    lib.remove(page.id);
    lib.reindex();
    expect(listed()).toEqual([other.id, third.id].sort());
  });

  it.each([
    ["in its own place", () => {}],
    ["in its own place but not listed", () => removeIndexed(lib.db, other.id)],
    [
      "in a renamed folder",
      () => {
        move(other.dir, "2026/07/renamed");
        lib.reindex();
      },
    ],
  ])("is to move a mislabelled folder out of the library when its page is there too, %s", (_, prepare) => {
    cpSync(lib.pathOf(other, ""), join(lib.root, left), { recursive: true });
    prepare();
    expect(refusal(page.id, "delete-mislabelled")).toBe(`${left} holds page ${other.id}: not deleted; move it out of the library, delete the page again, then run pa reindex`);
    moveOut(left);
    lib.remove(page.id);
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
    expect(listed()).toEqual([other.id, third.id].sort());
  });

  it.each([
    ["an empty folder", () => {}, () => "no meta.json (an unfinished capture); repair it or move it out"],
    ["a copy that lost its archive", (dir: string) => cpSync(join(lib.root, left, META_FILE), join(lib.root, dir, META_FILE)), (free: string) => `id ${other.id} is already used by ${free}; move it out`],
  ])("is a free name beside the page's place when %s is there", (_, fill, reason) => {
    const own = other.dir;
    move(own, left);
    mkdirSync(join(lib.root, own));
    fill(own);
    mkdirSync(join(lib.root, dirname(own), `moved-2-${basename(own)}`));
    const free = `${dirname(own)}/moved-3-${basename(own)}`;
    expect(refusal(page.id, "delete-mislabelled")).toBe(`${left} holds page ${other.id}: not deleted; move it to ${free}, delete the page again, then run pa reindex`);
    move(left, free);
    lib.remove(page.id);
    expect(lib.reindex().skipped).toContainEqual({ dir: own, reason: `${reason(free)} of the library, then run pa reindex again` });
    moveOut(own);
    lib.reindex();
    expect(listed()).toEqual([other.id, third.id].sort());
    expect(existsSync(lib.pathOf(lib.get(other.id)))).toBe(true);
  });

  it("names the month folder to make when it is gone", () => {
    const month = "2026/09";
    moveOut(page.dir);
    move(other.dir, left);
    const path = join(lib.root, left, META_FILE);
    const meta = JSON.parse(readFileSync(path, "utf8")) as PageMeta;
    writeFileSync(path, JSON.stringify({ ...meta, capturedAt: "2026-09-10T00:00:00.000Z" }));
    const home = `${month}/${basename(other.dir)}`;
    expect(refusal(page.id, "delete-mislabelled")).toContain(`; make the folder ${month} and move it to ${home}, delete`);
    mkdirSync(join(lib.root, month));
    move(left, home);
    lib.remove(page.id);
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
  });

  it.each([
    ["began before the scan", "before"],
    ["began during the scan", "during"],
    ["ended during the scan", "ended"],
  ])("is to wait for a save that %s", (_, when) => {
    const dir = "2026/08/new-bbbbbbbbbbbb";
    const begin = () => {
      mkdirSync(join(lib.root, dir), { recursive: true });
      writeFileSync(join(lib.root, `.saving-bbbbbbbbbbbb-${process.pid}`), dir);
    };
    moveOut(page.dir);
    if (when === "during") {
      mkdirSync(join(lib.root, dir), { recursive: true });
      startDuringScan(begin);
    } else begin();
    if (when === "ended") {
      const parse = JSON.parse;
      const spy = vi.spyOn(JSON, "parse").mockImplementation((text: string) => {
        if (text.includes('"capturedAt"')) {
          spy.mockRestore();
          rmSync(join(lib.root, `.saving-bbbbbbbbbbbb-${process.pid}`));
        }
        return parse(text) as unknown;
      });
    }
    expect(refusal(page.id, "delete-saving")).toBe(`${dir} is still being saved: not deleted; delete the page again when that save ends; if no save is running, repair it or move it out of the library, then delete the page again`);
    cpSync(lib.pathOf(other, ""), join(lib.root, dir), { recursive: true });
    writeFileSync(join(lib.root, dir, META_FILE), JSON.stringify({ ...JSON.parse(readFileSync(lib.pathOf(other, META_FILE), "utf8")), id: "bbbbbbbbbbbb" }));
    rmSync(join(lib.root, `.saving-bbbbbbbbbbbb-${process.pid}`), { force: true });
    lib.remove(page.id);
    expect(listed()).toEqual([other.id, third.id].sort());
  });

  it("is to move out the folder of a save that died, when another program has its process id", () => {
    const dir = "2026/08/new-bbbbbbbbbbbb";
    mkdirSync(join(lib.root, dir), { recursive: true });
    writeFileSync(join(lib.root, ".saving-bbbbbbbbbbbb-1"), dir);
    moveOut(page.dir);
    expect(refusal(page.id, "delete-saving")).toContain("; if no save is running, repair it or move it out of the library, then delete the page again");
    moveOut(dir);
    lib.remove(page.id);
    expect(listed()).toEqual([other.id, third.id].sort());
  });

  it.each([0, 1])("is to leave one of several folders that hold the page, whichever it is (%i)", (keep) => {
    cpSync(lib.pathOf(page, ""), join(lib.root, "2026/05/copy"), { recursive: true });
    move(page.dir, left);
    const holders = ["2026/05/copy", left];
    expect(refusal(page.id, "delete-many")).toBe(`more than one folder holds page ${page.id} (${holders.join(", ")}): not deleted; move all but one out of the library, then delete the page again`);
    moveOut(holders[1 - keep]!);
    lib.remove(page.id);
    expect(holders.map((dir) => existsSync(join(lib.root, dir)))).toEqual([false, false]);
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
  });
});

describe("the way out that a reindex names for a folder it skips", () => {
  const move = (from: string, to: string) => renameSync(join(lib.root, from), join(lib.root, to));
  const moveOut = (dir: string) => renameSync(join(lib.root, dir), join(tmp, "out"));
  const REPAIR = "repair it or move it out of the library, then run pa reindex again";
  const OUT = "move it out of the library, then run pa reindex again";
  let page: PageRecord;
  let other: PageRecord;
  let left: string;

  beforeEach(() => {
    page = lib.search("zanzibarite")[0]!;
    other = lib.search("ledger")[0]!;
    left = `.deleting-${page.id}-99999`;
  });

  it("is to move a killed delete's folder to the place of the page it holds", () => {
    moveOut(page.dir);
    move(other.dir, left);
    expect(lib.reindex().skipped).toEqual([{ dir: left, reason: `a delete that did not finish: ${left} holds page ${other.id}; move it to ${other.dir}, then run pa reindex again` }]);
    move(left, other.dir);
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
    expect(lib.get(other.id).dir).toBe(other.dir);
  });

  it("is to repair a killed delete's folder that cannot be read, or to move it out", () => {
    move(page.dir, left);
    removeIndexed(lib.db, page.id);
    const path = join(lib.root, left, META_FILE);
    const meta = readFileSync(path, "utf8");
    rmSync(path);
    expect(lib.reindex().skipped).toEqual([{ dir: left, reason: `a delete that did not finish: ${left} cannot be checked (no meta.json (an unfinished capture)); ${REPAIR}` }]);
    moveOut(left);
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
    renameSync(join(tmp, "out"), join(lib.root, left));
    writeFileSync(path, meta);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
  });

  it.each([
    ["another page", () => move(other.dir, page.dir), () => `move it to ${other.dir}, then run pa reindex again`, () => move(page.dir, other.dir), 3],
    ["a copy of the page", () => cpSync(join(lib.root, left), lib.pathOf(page, ""), { recursive: true }), () => OUT, () => moveOut(page.dir), 3],
    ["a folder that cannot be read", () => mkdirSync(lib.pathOf(page, "")), () => OUT, () => moveOut(page.dir), 3],
    [
      "a folder that cannot be read, when neither has the archive,",
      () => {
        mkdirSync(lib.pathOf(page, ""));
        rmSync(join(lib.root, left, ARCHIVE_FILE));
      },
      () => OUT,
      () => moveOut(page.dir),
      3,
    ],
  ])("is to move %s from the place of a killed delete's folder", (_, block, advice, follow, indexed) => {
    move(page.dir, left);
    block();
    for (let i = 0; i < 2; i++) expect(lib.reindex().skipped[0]).toEqual({ dir: left, reason: `a delete that did not finish: ${page.dir} is in the way; ${advice()}` });
    follow();
    expect(lib.reindex()).toEqual({ indexed, skipped: [] });
    expect(idIn(lib.pathOf(page, ""))).toBe(page.id);
  });

  it("is to move the folder of a killed save to the place of the page it holds", () => {
    const dir = "2026/05/unfinished-aaaaaaaaaaaa";
    const mark = ".saving-aaaaaaaaaaaa-99999999";
    move(other.dir, dir);
    writeFileSync(join(lib.root, mark), dir);
    for (let i = 0; i < 2; i++) {
      expect(lib.reindex().skipped).toEqual([{ dir: mark, reason: `a save that did not finish: ${dir} holds page ${other.id}; move it to ${other.dir}, then run pa reindex again` }]);
    }
    move(dir, other.dir);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
  });

  it("is decided by the one read of a killed save's folder", () => {
    const dir = "2026/05/unfinished-aaaaaaaaaaaa";
    const mark = ".saving-aaaaaaaaaaaa-99999999";
    move(other.dir, dir);
    writeFileSync(join(lib.root, mark), dir);
    const parse = JSON.parse;
    let reads = 0;
    const spy = vi.spyOn(JSON, "parse").mockImplementation((text: string) => {
      if (text.includes(`"${other.id}"`) && ++reads === 3) throw new Error("the read failed");
      return parse(text) as unknown;
    });
    try {
      openLibrary(lib.root).close();
    } finally {
      spy.mockRestore();
    }
    expect(reads).toBeGreaterThan(1);
    expect(existsSync(join(lib.root, mark))).toBe(true);
  });

  it("is to repair the folder of a killed save that cannot be read, or to move it out", () => {
    const dir = "2026/05/unfinished-aaaaaaaaaaaa";
    const mark = ".saving-aaaaaaaaaaaa-99999999";
    mkdirSync(join(lib.root, dir));
    writeFileSync(join(lib.root, dir, META_FILE), "[]");
    writeFileSync(join(lib.root, mark), dir);
    expect(lib.reindex().skipped).toEqual([
      { dir: mark, reason: `a save that did not finish: ${dir} cannot be checked (meta.json has no id); ${REPAIR}` },
      { dir, reason: `meta.json has no id; ${REPAIR}` },
    ]);
    moveOut(dir);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
  });

  it("is to keep the folder with the archive when two hold one page", () => {
    const copy = "2026/01/copy";
    mkdirSync(join(lib.root, copy), { recursive: true });
    cpSync(lib.pathOf(page, META_FILE), join(lib.root, copy, META_FILE));
    expect(lib.reindex().skipped).toEqual([{ dir: page.dir, reason: `id ${page.id} is already used by ${copy}; move ${copy} out of the library, then run pa reindex again` }]);
    moveOut(copy);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect(existsSync(lib.pathOf(lib.get(page.id)))).toBe(true);
  });

  it("is to keep the folder with the whole archive when the other's is empty", () => {
    const copy = "2026/01/copy";
    cpSync(lib.pathOf(page, ""), join(lib.root, copy), { recursive: true });
    writeFileSync(join(lib.root, copy, ARCHIVE_FILE), "");
    expect(lib.reindex().skipped).toEqual([{ dir: page.dir, reason: `id ${page.id} is already used by ${copy}; move ${copy} out of the library, then run pa reindex again` }]);
  });

  it("is to move a killed delete's folder out when only the one in its place has the archive", () => {
    mkdirSync(join(lib.root, left));
    cpSync(lib.pathOf(page, META_FILE), join(lib.root, left, META_FILE));
    expect(lib.reindex().skipped[0]).toEqual({ dir: left, reason: `a delete that did not finish: ${page.dir} is in the way; move ${left} out of the library, then run pa reindex again` });
    moveOut(left);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("follows a one-line reason", () => {
    const dir = "2026/02/bad";
    mkdirSync(join(lib.root, dir), { recursive: true });
    writeFileSync(join(lib.root, dir, META_FILE), JSON.stringify({ ...JSON.parse(readFileSync(lib.pathOf(page, META_FILE), "utf8")), id: "aaaaaaaaaaaa", capturedAt: "bad\nskipped 2026/x" }));
    expect(lib.reindex().skipped).toEqual([{ dir, reason: expect.stringMatching(/^meta\.json has a malformed capturedAt [^\n]*: bad; repair it or move it out of the library, then run pa reindex again$/) }]);
  });

  it("is to repair a killed save's folder whose archive cannot be read, or to move it out", () => {
    const dir = "2026/05/unfinished-aaaaaaaaaaaa";
    const mark = ".saving-aaaaaaaaaaaa-99999999";
    mkdirSync(join(lib.root, dir, "archive.html"), { recursive: true });
    writeFileSync(join(lib.root, dir, META_FILE), JSON.stringify({ ...JSON.parse(readFileSync(lib.pathOf(page, META_FILE), "utf8")), id: "aaaaaaaaaaaa" }));
    writeFileSync(join(lib.root, mark), dir);
    expect(lib.reindex().skipped[0]).toEqual({ dir: mark, reason: `a save that did not finish: ${dir} cannot be checked (EISDIR: illegal operation on a directory, read); ${REPAIR}` });
    moveOut(dir);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
  });

  it("is to move the second folder of one page out", () => {
    const copy = "2026/08/copy";
    cpSync(lib.pathOf(page, ""), join(lib.root, copy), { recursive: true });
    expect(lib.reindex().skipped).toEqual([{ dir: copy, reason: `id ${page.id} is already used by ${page.dir}; ${OUT}` }]);
    moveOut(copy);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
  });

  it("is to run it again when the first folder of the page left during the scan", () => {
    const copy = "2026/08/copy";
    cpSync(lib.pathOf(page, ""), join(lib.root, copy), { recursive: true });
    const parse = JSON.parse;
    const spy = vi.spyOn(JSON, "parse").mockImplementation((text: string) => {
      const value = parse(text) as { id?: string };
      if (value.id === other.id) {
        spy.mockRestore();
        moveOut(page.dir);
      }
      return value;
    });
    expect(lib.reindex().skipped).toEqual([{ dir: copy, reason: `id ${page.id} is already used by ${page.dir}; that folder is gone now: run pa reindex again` }]);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect(lib.get(page.id).dir).toBe(copy);
  });
});
