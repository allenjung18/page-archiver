import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { META_FILE } from "@page-archiver/core";
import type { Library } from "./library.ts";
import { failure, removeLibrary, seededLibrary } from "./library.testkit.ts";
import type { PageRecord } from "./search.ts";

let tmp: string;
let lib: Library;
let kelp: PageRecord;
let bell: PageRecord;

beforeEach(async () => {
  ({ tmp, lib } = await seededLibrary());
  kelp = lib.search("zanzibarite")[0]!;
  bell = lib.search("ledger")[0]!;
});

afterEach(() => {
  removeLibrary(lib, tmp);
});

const list = (page: PageRecord, dir: string) => {
  lib.db.prepare("UPDATE pages SET dir = ? WHERE id = ?").run(dir, page.id);
  return lib.get(page.id);
};
const breakMeta = (page: PageRecord) => writeFileSync(lib.pathOf(page, META_FILE), "{ not json");

describe("the path a page is opened at", () => {
  it.each([
    ["holds another page", () => {}, () => `${bell.dir} holds page ${bell.id}, not ${kelp.id}; pa reindex lists each page`],
    ["has another page's name, and a damaged meta.json", () => breakMeta(bell), () => `${bell.dir} cannot be checked`],
    ["has another page's name, and no meta.json", () => rmSync(lib.pathOf(bell, META_FILE)), () => `${bell.dir} cannot be checked`],
  ])("is refused, and no file is changed, when the listed folder %s", (_, change, said) => {
    change();
    const before = readFileSync(lib.pathOf(bell));
    const misplaced = list(kelp, bell.dir);
    expect(() => lib.openPath(misplaced)).toThrow(failure("page-misplaced", said()));
    expect(readFileSync(lib.pathOf(bell))).toEqual(before);
    lib.reindex();
    expect(lib.openPath(lib.get(kelp.id))).toBe(join(lib.root, kelp.dir, "archive.html"));
  });

  it.each([
    ["was renamed", () => renameSync(lib.pathOf(kelp, ""), join(lib.root, "2026/05/renamed")), "2026/05/renamed"],
    ["has a damaged meta.json", () => breakMeta(kelp), null],
    ["has a malformed id in its meta.json", () => writeFileSync(lib.pathOf(kelp, META_FILE), '{ "id": "KELP" }'), null],
    ["has no meta.json", () => rmSync(lib.pathOf(kelp, META_FILE)), null],
    ["is gone", () => rmSync(lib.pathOf(kelp, ""), { recursive: true }), null],
  ])("is given when the page's own folder %s", (_, change, dir) => {
    mkdirSync(join(lib.root, "2026/05"), { recursive: true });
    change();
    const page = list(kelp, dir ?? kelp.dir);
    expect(lib.openPath(page, "reader.html")).toBe(join(lib.root, page.dir, "reader.html"));
  });

  it("is refused when the page's own folder names another page, with tags that are damaged", () => {
    writeFileSync(lib.pathOf(kelp, META_FILE), JSON.stringify({ id: bell.id, tags: 1 }));
    expect(() => lib.openPath(kelp)).toThrow(failure("page-misplaced", `${kelp.dir} holds page ${bell.id}`));
  });
});
