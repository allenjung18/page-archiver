import fs, { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importHtml } from "@page-archiver/core";
import { openLibrary, type Library } from "./library.ts";
import { DEAD, hiddenIn, markIn, newLibrary, page, removeLibrary, URL_ } from "./saving.testkit.ts";

let root: string;
let lib: Library;

beforeEach(() => {
  ({ root, lib } = newLibrary());
});

afterEach(() => {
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
  const ways: Record<string, () => Promise<string[]>> = {
    save: async () => {
      lib.close();
      lib = openLibrary(root, { capture: async (url, opts) => importHtml(page(), { url, tags: opts?.tags }) });
      return (await lib.save(URL_)).archive.warnings;
    },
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
    ["importFile", MARK],
  ])("is a saved page with a warning that names them, and pa reindex erases them: %s, %s", async (way, kept) => {
    keepOnDisk(kept);
    const warnings = await ways[way]!();
    const left = hiddenIn(root);
    expect(left.some((name) => kept.test(name))).toBe(true);
    expect(warnings.at(-1)).toBe(leftText(left));
    expect(lib.list()).toHaveLength(1);

    diskIsWellAgain();
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    });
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
});
