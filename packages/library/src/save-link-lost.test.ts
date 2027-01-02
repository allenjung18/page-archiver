import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Archive } from "@page-archiver/core";
import { ARTICLES, failure, newPage, onceWritten, removeLibrary, save, seededLibrary } from "./library.testkit.ts";
import { openLibrary, type Library } from "./library.ts";
import { type PageRecord } from "./search.ts";

const GONE = "is a link to a folder that is not there; connect its disk, or repair or remove the link";
const RECONNECT = "is a link to a folder that is not there; connect its disk or repair the link, then run pa reindex, which adds it unless it is a copy that is not needed";
const CLOSED = "cannot be read (EACCES: permission denied); put that right";

const away = (...expected: Parameters<typeof failure>): unknown => expect.objectContaining({ ...(failure(...expected) as { sample: object }).sample, isAway: true });

let tmp: string;
let lib: Library;
let page: PageRecord;
let closed: string[];

beforeEach(async () => {
  closed = [];
  ({ tmp, lib } = await seededLibrary());
  page = lib.get(lib.search("zanzibarite")[0]!.id);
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
  if (existsSync(join(lib.root, dir))) renameSync(join(lib.root, dir), join(tmp, "disk/linked"));
  else mkdirSync(join(tmp, "disk/linked"));
  symlinkSync(join(tmp, "disk/linked"), join(lib.root, dir));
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
    await expect(lib.add(onceWritten(archive, lose))).rejects.toThrow(away("saved-unlisted", `, but not indexed: 2027 ${RECONNECT}`));
    expect(marks()).toEqual([`.saving-${id}-${process.pid}`]);
    expect(isListed(id)).toBe(false);
    find();
    expect(lib.reindex()).toEqual({ indexed: 4, skipped: [] });
    expect(lib.get(id).tags).toEqual(["own"]);
    expect(marks()).toEqual([]);
  });

  it("is kept and listed after when the folder of the library goes away before it is listed", async () => {
    const archive = newPage();
    const away = join(tmp, "away");
    await expect(lib.add(onceWritten(archive, () => renameSync(lib.root, away)))).rejects.toThrow(failure("saved-unlisted", `, but not indexed: ${lib.root} is not there; connect its disk, then run pa reindex`));
    renameSync(away, lib.root);
    expect(lib.reindex()).toEqual({ indexed: 4, skipped: [] });
    expect(isListed(archive.meta.id)).toBe(true);
  });

  it("is kept, and the message asks for an update first, when the index is of a newer version too", async () => {
    link("2027");
    const archive = newPage();
    const spoil = () => {
      lib.db.pragma("user_version = 99");
      lose();
    };
    await expect(lib.add(onceWritten(archive, spoil))).rejects.toThrow(failure("saved-unlisted", "connect its disk or repair the link; library.db was made by a newer version of pa: update this one"));
    expect(marks()).toEqual([`.saving-${archive.meta.id}-${process.pid}`]);
  });

  it("is kept when the folder of the library may not be opened before it is listed", async () => {
    link("2027");
    const archive = newPage();
    await expect(lib.add(onceWritten(archive, () => forbid(lib.root, 0o000)))).rejects.toThrow(failure("saved-unlisted", `; put that right, then run pa reindex`));
    chmodSync(lib.root, 0o700);
    expect(marks()).toEqual([`.saving-${archive.meta.id}-${process.pid}`]);
  });

  it("is not said to be waiting when another process settled it before the disk went away", async () => {
    link("2027");
    const settle = () => {
      const other = openLibrary(lib.root);
      other.reindex();
      other.close();
      lose();
    };
    await expect(lib.add(onceWritten(newPage(), settle))).rejects.toThrow(away("save-gone", "was settled by another process, which listed the page, deleted it, or found it in the library already; 2027 is a link"));
  });

  it.each<[string, () => void, string]>([
    ["goes away", lose, `${GONE}, then save the page again; 2027/05/\\S+ may still hold part of it: delete that folder once it can be reached$`],
    ["may not be read any more", () => forbid(join(tmp, "disk"), 0o000), "cannot be read \\(EACCES: permission denied\\); put that right, then save the page again; 2027/05/\\S+ still holds part of the page: EACCES"],
  ])("is not saved when the disk %s while it is written, and says where part of it can be", async (_, during, why) => {
    link("2027");
    await expect(lib.add(duringTheWrite(newPage(), during))).rejects.toThrow(away("save-unerased", new RegExp(`^not saved: 2027 ${why}`)));
    expect(marks()).toEqual([]);
  });

  it.each<[string, () => void, string]>([
    ["leads nowhere", lose, GONE],
    ["may not be read", () => forbid(join(tmp, "disk"), 0o000), CLOSED],
  ])("is refused when the link %s, and leaves nothing", async (_, before, why) => {
    link("2027");
    before();
    await expect(lib.add(newPage())).rejects.toThrow(failure("save-unreached", `not saved: 2027 ${why}, then save the page again`));
    expect(marks()).toEqual([]);
  });
});

describe("an earlier delete of a page that is still listed", () => {
  const leaveADelete = () => {
    const name = `.deleted-${page.id}-99999`;
    mkdirSync(join(lib.root, name));
    writeFileSync(join(lib.root, name, "archive.html"), "left");
    return name;
  };

  it("leaves the page in the list while its link leads nowhere", async () => {
    const name = leaveADelete();
    link("2026");
    lose();
    await lib.importHtml(save({ ...ARTICLES[1]!, body: "<p>Of 2027.</p>", savedAt: "2027-05-01T08:30:00Z" }));
    expect(isListed(page.id)).toBe(true);
    expect(marks()).toEqual([name]);
    find();
    expect(lib.reindex()).toEqual({ indexed: 4, skipped: [] });
    expect(marks()).toEqual([]);
  });

  it("takes the page out of the list when its folder is gone", async () => {
    leaveADelete();
    renameSync(join(lib.root, page.dir), join(tmp, "out"));
    await lib.importHtml(save({ ...ARTICLES[1]!, body: "<p>Of 2027.</p>", savedAt: "2027-05-01T08:30:00Z" }));
    expect(isListed(page.id)).toBe(false);
    expect(marks()).toEqual([]);
  });
});
