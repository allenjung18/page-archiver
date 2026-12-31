import fs, { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importHtml, META_FILE } from "@page-archiver/core";
import { listCaptureFolders, readMeta } from "./layout.ts";
import { openLibrary, type Library } from "./library.ts";
import type { PageRecord } from "./search.ts";
import { newLibrary, page, removeLibrary, reopened, URL_ } from "./saving.testkit.ts";

let root: string;
let lib: Library;
let saved: PageRecord;

beforeEach(async () => {
  ({ root, lib } = newLibrary());
  ({ page: saved } = await lib.importHtml(page()));
});

afterEach(() => {
  removeLibrary(lib, root);
});

const saveACopy = (whenCaptured: () => void, tags = ["own"]) => {
  lib.close();
  lib = openLibrary(root, {
    capture: async (url, opts) => {
      whenCaptured();
      return importHtml(page(), { url, tags: opts?.tags, versionOf: opts?.versionOf });
    },
  });
  return lib.save(URL_, { tags }).catch((err: unknown) => err as Error);
};

const failing = (name: "writeFileSync" | "rmSync", when: (path: string, text: string) => boolean) => {
  const real = fs[name] as (...args: unknown[]) => void;
  vi.spyOn(fs, name).mockImplementation((...args: unknown[]) => {
    if (when(String(args[0]), String(args[1]))) throw new Error("EIO: i/o error");
    real(...args);
  });
  syncBuiltinESMExports();
};

const diskIsWellAgain = () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
};

describe("a save that is refused as a copy", () => {
  it("says that the tags are saved when the page holds them, though the index refused them and nothing more can be written", async () => {
    lib.db.exec("CREATE TRIGGER no_tags BEFORE UPDATE OF tags ON pages BEGIN SELECT RAISE(ABORT, 'no room'); END");
    const refused = await saveACopy(() => failing("writeFileSync", (path) => path.includes(META_FILE) && readMeta(root, saved.dir).tags.includes("own")));
    expect(refused).toMatchObject({ id: saved.id, message: `already in the library as ${saved.id}; tags saved, but not indexed (EIO: i/o error): pa reindex lists them` });
    expect(readMeta(root, saved.dir).tags).toEqual(["own"]);
    expect(lib.get(saved.id).tags).toEqual([]);
  });

  it.each([
    ["with a tag", ["own"]],
    ["without one", []],
  ])("says so though the mark of the save cannot be erased: %s", async (_, tags) => {
    const refused = await saveACopy(() => failing("rmSync", (path) => path.startsWith(join(root, ".saving-"))), tags);
    expect(refused).toMatchObject({ id: saved.id, message: `already in the library as ${saved.id}` });
    expect(lib.get(saved.id).tags).toEqual(tags);
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
  });

  it.each([
    ["has the tag", ["own"], () => {}, ""],
    ["lacks the tag", [], () => {}, "; tagging it failed: EIO: i/o error"],
    ["can no longer be read", ["own"], () => fs.renameSync(join(root, saved.dir), join(root, "aside")), "; tagging it failed: EIO: i/o error"],
  ])("says whether the tags are missing, when an import cannot write and the page %s", async (_, tags, change, said) => {
    lib.tag(saved.id, tags);
    failing("writeFileSync", (path) => {
      if (!path.includes(".tagging-")) return false;
      change();
      return true;
    });
    const refused = await lib.importHtml(page(), { tags: ["own"] }).catch((err: unknown) => err as Error);
    expect(refused).toMatchObject({ id: saved.id, message: `already in the library as ${saved.id}${said}` });
  });

  it("is saved whole when neither its mark nor the index can be changed, and settled later into one page with its tag", async () => {
    const files = () => listCaptureFolders(root).map((dir) => readFileSync(join(root, dir, META_FILE), "utf8"));
    lib.tag(saved.id, ["own"]);
    const kept = files();
    const refused = await saveACopy(() => {
      failing("writeFileSync", (_, text) => text.includes('"given"'));
      const prepare = lib.db.prepare.bind(lib.db);
      vi.spyOn(lib.db, "prepare").mockImplementation((sql: string) => {
        if (lib.db.inTransaction && /^SELECT rowid FROM (main\.)?pages WHERE id/.test(sql)) throw new Error("no room");
        return prepare(sql) as never;
      });
    });
    expect(refused).toMatchObject({ kind: "saved-unlisted", message: expect.stringMatching(/^saved to .*, but not indexed \(no room\): pa reindex adds it$/) });
    expect(files()).toHaveLength(2);
    expect(files()).toEqual(expect.arrayContaining(kept));
    diskIsWellAgain();
    lib = reopened(lib, root);
    lib.reindex();
    expect(lib.list({ allVersions: true })).toMatchObject([{ tags: ["own"] }]);
    expect(listCaptureFolders(root)).toHaveLength(1);
  });
});
