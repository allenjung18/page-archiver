import { chmodSync, mkdirSync, readdirSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importHtml, type Archive } from "@page-archiver/core";
import { ARTICLES, failure, removeLibrary, save, seededLibrary } from "./library.testkit.ts";
import { type Library } from "./library.ts";

const GONE = "is a link to a folder that is not there; connect its disk, or repair or remove the link";
const CLOSED = "cannot be read (EACCES: permission denied); put that right";

let tmp: string;
let lib: Library;
let closed: string[];

beforeEach(async () => {
  closed = [];
  ({ tmp, lib } = await seededLibrary());
});

afterEach(() => {
  for (const dir of closed) chmodSync(dir, 0o700);
  removeLibrary(lib, tmp);
});

const lose = () => renameSync(join(tmp, "disk"), join(tmp, "away"));
const find = () => renameSync(join(tmp, "away"), join(tmp, "disk"));
const forbid = (dir: string, mode: number) => (closed.push(dir), chmodSync(dir, mode));
const marks = () => readdirSync(lib.root).filter((n) => n.startsWith("."));
const isListed = (id: string) => lib.list({ allVersions: true }).some((p) => p.id === id);

function link(dir: string): void {
  mkdirSync(join(tmp, "disk"));
  mkdirSync(join(tmp, "disk/linked"));
  symlinkSync(join(tmp, "disk/linked"), join(lib.root, dir));
}

const newPage = () => importHtml(save({ ...ARTICLES[1]!, body: "<p>Another text of the same page.</p>", savedAt: "2027-05-01T08:30:00Z" }), { tags: ["own"] });

function onceWritten(archive: Archive, run: () => void): Archive {
  let { files } = archive;
  return Object.defineProperty(archive, "files", {
    get: () => files,
    set(written: Archive["files"]) {
      files = written;
      run();
    },
  });
}

function duringTheWrite(archive: Archive, run: () => void): Archive {
  const { html } = archive;
  let isRun = false;
  return Object.defineProperty(archive, "html", {
    get() {
      if (!isRun) run();
      isRun = true;
      return html;
    },
  });
}

describe("a new save in a year on another disk", () => {
  it("is kept and listed after when the disk goes away before it is listed", async () => {
    link("2027");
    const archive = newPage();
    const { id } = archive.meta;
    await expect(lib.add(onceWritten(archive, lose))).rejects.toThrow(failure("saved-unlisted", `, but not indexed: 2027 ${GONE}, then run pa reindex, which adds it`));
    expect(marks()).toEqual([`.saving-${id}-${process.pid}`]);
    expect(isListed(id)).toBe(false);
    find();
    expect(lib.reindex()).toEqual({ indexed: 4, skipped: [] });
    expect(lib.get(id).tags).toEqual(["own"]);
    expect(marks()).toEqual([]);
  });

  it.each<[string, () => void, string]>([
    ["goes away", lose, `${GONE}, then save the page again; 2027/05/\\S+ may still hold part of it$`],
    ["may not be read any more", () => forbid(join(tmp, "disk"), 0o000), "cannot be read \\(EACCES: permission denied\\); put that right, then save the page again; 2027/05/\\S+ still holds part of the page: EACCES"],
  ])("is not saved when the disk %s while it is written, and says where part of it can be", async (_, during, why) => {
    link("2027");
    await expect(lib.add(duringTheWrite(newPage(), during))).rejects.toThrow(failure("save-unerased", new RegExp(`^not saved: 2027 ${why}`)));
    expect(marks()).toEqual([]);
  });

  it.each<[string, () => void, string]>([
    ["leads nowhere", lose, GONE],
    ["may not be read", () => forbid(join(tmp, "disk"), 0o000), CLOSED],
  ])("is refused when the link %s, and leaves nothing", async (_, before, why) => {
    link("2027");
    before();
    await expect(lib.add(newPage())).rejects.toThrow(`not saved: 2027 ${why}, then save the page again`);
    expect(marks()).toEqual([]);
  });
});
