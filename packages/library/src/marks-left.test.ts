import fs, { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importHtml } from "@page-archiver/core";
import { AlreadySavedError, openLibrary, type Library } from "./library.ts";
import { DEAD, hiddenIn, markIn, newLibrary, page, removeLibrary, URL_ } from "./saving.testkit.ts";

let root: string;
let lib: Library;

beforeEach(() => {
  ({ root, lib } = newLibrary());
});

afterEach(() => {
  diskIsWellAgain();
  removeLibrary(lib, root);
});

const keepOnDisk = (kept: RegExp) => {
  const real = fs.rmSync;
  vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
    if (kept.test(String(path))) throw new Error(`EACCES: permission denied, unlink '${String(path)}'`);
    real(path, options);
  });
  syncBuiltinESMExports();
};

const diskIsWellAgain = () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
};

const MARK = /\.saving-\w+-\d+$/;
const CARRIED = /\.saving-\w+-\d+\.json$/;

const leftText = (names: string[]) =>
  `the page is saved and in the list, but ${names.join(" and ")} could not be erased (EACCES: permission denied): once that is put right, pa reindex erases what is left (stop pa serve first, if it runs)`;

describe("a save whose marks cannot be erased", () => {
  const captureKelp = () => {
    lib.close();
    lib = openLibrary(root, { capture: async (url, opts) => importHtml(page(), { url, tags: opts?.tags }) });
    return lib.save(URL_);
  };
  const saverIsGone = () =>
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    });
  const ways: Record<string, () => Promise<string[]>> = {
    save: async () => (await captureKelp()).archive.warnings,
    importHtml: async () => (await lib.importHtml(page())).archive.warnings,
    add: async () => {
      const archive = importHtml(page(), { url: URL_ });
      await lib.add(archive);
      return archive.warnings;
    },
    importFile: async () => {
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      const file = join(root, "kelp.html");
      writeFileSync(file, page());
      await lib.importFile(file);
      return warned.mock.calls.map(([text]) => String(text));
    },
  };

  it.each([
    ["save", MARK],
    ["importHtml", MARK],
    ["importHtml", CARRIED],
    ["add", MARK],
    ["importFile", MARK, "warning: kelp.html: "],
  ])("is a saved page with a warning that names them, and pa reindex erases them: %s, %s", async (way, kept, before = "") => {
    keepOnDisk(kept);
    const warnings = await ways[way]!();
    const left = hiddenIn(root);
    expect(left.some((name) => kept.test(name))).toBe(true);
    expect(warnings.at(-1)).toBe(before + leftText(left));
    expect(lib.list()).toHaveLength(1);

    diskIsWellAgain();
    saverIsGone();
    expect(lib.reindex()).toEqual({ indexed: 1, skipped: [] });
    expect(hiddenIn(root)).toEqual([]);
  });

  it.each([
    ["the page is listed", true, "its page is in the list, but "],
    ["the page's folder is gone", false, ""],
  ])("says at a reindex what is left and what to do, when %s", async (_, isThere, said) => {
    const { page: saved } = await lib.importHtml(page());
    markIn(root, saved);
    if (!isThere) fs.rmSync(join(root, saved.dir), { recursive: true });
    const mark = `.saving-${saved.id}-${DEAD}`;
    keepOnDisk(MARK);
    expect(lib.reindex()).toEqual({
      indexed: isThere ? 1 : 0,
      skipped: [{ dir: mark, reason: `a save that did not finish: ${said}${mark} could not be erased (EACCES: permission denied); put that right, then run pa reindex again` }],
    });
    diskIsWellAgain();
    expect(lib.reindex().skipped).toEqual([]);
    expect(hiddenIn(root)).toEqual([]);
  });

  it.each([
    ["the mark", MARK],
    ["the tag notes", CARRIED],
  ])("says at a reindex what is left and what to do while the process that saved the page still runs: %s", async (_, kept) => {
    keepOnDisk(kept);
    const { page: saved } = await lib.importHtml(page());
    const mark = `.saving-${saved.id}-${process.pid}`;
    writeFileSync(join(root, mark), saved.dir);
    const left = kept === MARK ? mark : `${mark}.json`;
    expect(lib.reindex()).toEqual({
      indexed: 1,
      skipped: [{ dir: left, reason: `its page is in the list, but ${left} could not be erased (EACCES: permission denied); put that right, then run pa reindex again (stop pa serve first, if it runs)` }],
    });
  });

  it("names what is left once when the process that saved the page ends during the reindex", async () => {
    keepOnDisk(CARRIED);
    const { page: saved } = await lib.importHtml(page());
    const mark = `.saving-${saved.id}-999999`;
    fs.renameSync(join(root, `.saving-${saved.id}-${process.pid}.json`), join(root, `${mark}.json`));
    writeFileSync(join(root, mark), saved.dir);
    vi.spyOn(process, "kill").mockImplementation(() => {
      if (fs.existsSync(join(root, mark))) return true;
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    });
    expect(lib.reindex().skipped).toEqual([{ dir: `${mark}.json`, reason: expect.stringMatching(/^its page is in the list/) }]);
  });

  it.each([
    ["its page", true],
    ["nothing", false],
  ])("names at a reindex the tag notes that cannot be erased, and settles the other saves, when they stand beside %s", async (_, isMarked) => {
    const { page: saved } = await lib.importHtml(page());
    const mark = `.saving-${saved.id}-${DEAD}`;
    if (isMarked) markIn(root, saved);
    writeFileSync(join(root, `${mark}.json`), JSON.stringify({ had: [], own: [], lost: [], from: null, fromLatest: false }));
    writeFileSync(join(root, `.saving-otherother12-${DEAD}`), "2026/01/gone-other");
    keepOnDisk(CARRIED);
    const told = { indexed: 1, skipped: [{ dir: `${mark}.json`, reason: "the notes of a save that has ended could not be erased (EACCES: permission denied); put that right, then run pa reindex again" }] };
    expect(lib.reindex()).toEqual(told);
    expect(hiddenIn(root)).toEqual([`${mark}.json`]);
    expect(lib.reindex()).toEqual(told);
    diskIsWellAgain();
    expect(lib.reindex().skipped).toEqual([]);
    expect(hiddenIn(root)).toEqual([]);
  });

  it("keeps the tags the page was saved with, when the version before it is tagged anew before the reindex", async () => {
    const { page: older } = await lib.importHtml(page(), { url: URL_, tags: ["sea"], savedAt: new Date("2026-01-01T00:00:00Z") });
    keepOnDisk(MARK);
    lib.close();
    lib = openLibrary(root, { capture: async (url, opts) => importHtml(page().replace("</body>", "<p>new</p></body>"), { url, tags: opts?.tags }) });
    const { page: saved } = await lib.save(URL_);
    expect(saved.tags).toEqual(["sea"]);
    diskIsWellAgain();
    await lib.tag(older.id, ["later"], ["sea"]);
    saverIsGone();
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
    expect(lib.get(saved.id).tags).toEqual(["sea"]);
    expect(hiddenIn(root)).toEqual([]);
  });

  it("says of two imports of one file at once only that one is saved", async () => {
    keepOnDisk(MARK);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const file = join(root, "kelp.html");
    writeFileSync(file, page());
    const results = await Promise.allSettled([lib.importFile(file), lib.importFile(file)]);
    expect(results.map((r) => (r.status === "rejected" ? r.reason instanceof AlreadySavedError : "saved"))).toEqual(expect.arrayContaining(["saved", true]));
    expect(warned).toHaveBeenCalledTimes(1);
  });

  it("warns of an import that found its page listed, and then deleted", async () => {
    const { page: listed } = await lib.importHtml(page());
    keepOnDisk(MARK);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const file = join(root, "kelp.html");
    writeFileSync(file, page());
    const removed = lib.inTurn(async () => lib.remove(listed.id));
    const { id } = await lib.importFile(file);
    await removed;
    expect(id).not.toBe(listed.id);
    expect(warned.mock.calls.map(([text]) => String(text))).toEqual([expect.stringContaining(id)]);
  });
});

describe("a save that fails, and whose marks cannot be erased", () => {
  const failing = async (use: () => void) => {
    const archive = importHtml(page(), { url: URL_ });
    const reader = {
      get html(): string {
        use();
        throw new Error("no space left on device");
      },
    };
    return lib.add({ ...archive, reader: reader as never });
  };

  it.each<[string, () => Promise<unknown>, object]>([
    ["its files cannot be written", () => failing(() => keepOnDisk(MARK)), { message: "no space left on device" }],
    ["its folder cannot be erased either", () => failing(() => keepOnDisk(/kelp-in-winter-\w+$|\.saving-/)), { kind: "save-unerased", message: expect.stringMatching(/^no space left on device; 2026\/05\/kelp-in-winter-\w+ still holds part of the page: EACCES/) }],
    [
      "its folder is gone",
      () => {
        keepOnDisk(MARK);
        const archive = importHtml(page(), { url: URL_ });
        Object.defineProperty(archive, "files", {
          get: () => ({ archive: "" }),
          set: () => fs.rmSync(join(root, "2026"), { recursive: true }),
        });
        lib.close();
        lib = openLibrary(root, { capture: async () => archive });
        return lib.save(URL_);
      },
      { kind: "save-gone", message: expect.stringMatching(/^not saved: 2026\/05\/kelp-in-winter-\w+ is gone/) },
    ],
  ])("says why it failed when %s", async (_, run, reason) => {
    await expect(run()).rejects.toMatchObject(reason);
    expect(hiddenIn(root)).toEqual([expect.stringMatching(MARK)]);
  });
});
