import fs, { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importHtml, META_FILE } from "@page-archiver/core";
import Database from "better-sqlite3";
import { indexEntry, removeIndexed } from "./db.ts";
import { DB_FILE, listCaptureFolders, readCaptureFolder } from "./layout.ts";
import { AlreadySavedError, openLibrary, type Library } from "./library.ts";
import type { PageRecord } from "./search.ts";
import { URL_, DEAD, page, newLibrary, removeLibrary, reopened, hiddenIn, markIn, unlistIn, atPidCheck, twinIn, saveCutOffIn } from "./saving.testkit.ts";

let root: string;
let lib: Library;

beforeEach(() => {
  ({ root, lib } = newLibrary());
});

afterEach(() => {
  removeLibrary(lib, root);
});

const reopen = () => {
  lib = reopened(lib, root);
};

const hidden = () => hiddenIn(root);
const mark = (saved: { id: string; dir: string }, pid = DEAD) => markIn(root, saved, pid);
const unlist = (saved: PageRecord, pid = DEAD) => unlistIn(lib, root, saved, pid);

const whenScanning = (use: () => void) => {
  const readdir = fs.readdirSync;
  let started = false;
  vi.spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof readdir>) => {
    if (!started && args[0] === join(root, "2026/05")) {
      started = true;
      use();
    }
    return readdir(...args);
  }) as typeof readdir);
  syncBuiltinESMExports();
};

const twinOf = (saved: PageRecord) => twinIn(root, saved);
const saveCutOffBeforeTheIndex = (tags?: string[]) => saveCutOffIn(lib, root, tags);

describe("a save cut off before the page was listed", () => {
  it("is listed once by the next open", async () => {
    await saveCutOffBeforeTheIndex();
    reopen();
    expect(lib.search("zanzibarite")).toHaveLength(1);
    expect(hidden()).toEqual([]);
  });

  it("is refused as already saved when it is tried again in the same process", async () => {
    await saveCutOffBeforeTheIndex();
    await expect(lib.importHtml(page())).rejects.toThrow(AlreadySavedError);
    expect(lib.list({ allVersions: true })).toHaveLength(1);
    expect(listCaptureFolders(root)).toHaveLength(1);
  });

  it("is the version before the next capture of its URL", async () => {
    await saveCutOffBeforeTheIndex();
    lib.close();
    lib = openLibrary(root, { capture: async (url, opts) => importHtml(page("Captured again.").replace("2026-05-01", "2026-06-01"), { url, versionOf: opts?.versionOf }) });
    unlist(lib.list()[0]!);
    const { archive, page: next } = await lib.save(URL_);
    expect(next.versions).toBe(2);
    expect(archive.meta.versionOf).toBe(lib.versions(URL_).find((v) => v.id !== next.id)!.id);
  });

  it("is listed once by a reindex, and is not reported", async () => {
    const { page: saved } = await lib.importHtml(page());
    unlist(saved);
    expect(lib.reindex()).toEqual({ indexed: 1, skipped: [] });
    expect(hidden()).toEqual([]);
  });

  it("is listed when an open library meets a replaced index", async () => {
    const { page: saved } = await lib.importHtml(page());
    unlist(saved);
    rmSync(join(root, DB_FILE));
    expect(lib.list().map((p) => p.id)).toEqual([saved.id]);
    expect(hidden()).toEqual([]);
  });

  it("is dropped when the same page is listed already", async () => {
    const { page: saved } = await lib.importHtml(page());
    mark(twinOf(saved));
    reopen();
    expect(lib.list({ allVersions: true }).map((p) => p.id)).toEqual([saved.id]);
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
    expect(hidden()).toEqual([]);
  });

  it("is listed once by a reindex when the index had lost the older copy, and is counted once", async () => {
    const { page: saved } = await lib.importHtml(page());
    const twin = twinOf(saved);
    removeIndexed(lib.db, saved.id);
    mark(twin);
    expect(lib.reindex()).toEqual({ indexed: 1, skipped: [] });
    expect(lib.list({ allVersions: true }).map((p) => p.id)).toEqual([saved.id]);
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
  });

  it("is listed once when a reader kept the second copy from being dropped", async () => {
    const { page: saved } = await lib.importHtml(page());
    const twin = twinOf(saved);
    lib.reindex();
    mark(twin);
    const reader = new Database(join(root, DB_FILE));
    const rows = reader.prepare("SELECT id FROM pages").iterate();
    rows.next();
    reopen();
    rows.return!();
    reader.close();
    reopen();
    expect(lib.list({ allVersions: true }).map((p) => p.id)).toEqual([saved.id]);
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
    expect(hidden()).toEqual([]);
  });

  it("is taken off the list when its drop was cut off after another process had cleared its mark", async () => {
    const { page: saved } = await lib.importHtml(page());
    const twin = twinOf(saved);
    lib.reindex();
    renameSync(join(root, twin.dir), join(root, `.deleted-${twin.id}-${DEAD}`));
    reopen();
    expect(lib.list({ allVersions: true }).map((p) => p.id)).toEqual([saved.id]);
    expect(hidden()).toEqual([]);
  });

  it("keeps the dropped files until the page is off the list", async () => {
    const { page: saved } = await lib.importHtml(page());
    renameSync(join(root, saved.dir), join(root, `.deleted-${saved.id}-${DEAD}`));
    const reader = new Database(join(root, DB_FILE));
    const prepare = lib.db.prepare.bind(lib.db);
    vi.spyOn(lib.db, "prepare").mockImplementation((sql: string) => {
      if (lib.db.inTransaction && !reader.inTransaction) reader.exec("BEGIN; SELECT * FROM pages");
      return prepare(sql) as never;
    });
    expect(() => lib.reindex()).toThrow("database is locked");
    reader.close();
    reopen();
    expect(lib.list()).toEqual([]);
    expect(hidden()).toEqual([]);
  });

  it("stays listed when files of an earlier delete of it are left", async () => {
    const { page: saved } = await lib.importHtml(page());
    mkdirSync(join(root, `.deleted-${saved.id}-${DEAD}`));
    reopen();
    expect(lib.list().map((p) => p.id)).toEqual([saved.id]);
    expect(hidden()).toEqual([]);
  });

  it("is listed once by a reindex in a library opened for it, when the index was lost", async () => {
    const { page: saved } = await lib.importHtml(page());
    mark(twinOf(saved));
    removeIndexed(lib.db, saved.id);
    lib.close();
    lib = openLibrary(root, { settleOnOpen: false });
    expect(lib.reindex()).toEqual({ indexed: 1, skipped: [] });
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
  });

  it.each([
    ["its folder has lost its meta.json", (saved: PageRecord) => rmSync(join(root, saved.dir, META_FILE)), (saved: PageRecord) => saved.dir],
    ["the mark names another folder, which is gone", () => {}, (saved: PageRecord) => `2026/04/kelp-${saved.id}`],
    ["its folder was renamed", (saved: PageRecord) => renameSync(join(root, saved.dir), join(root, "2026/05/renamed")), (saved: PageRecord) => saved.dir],
  ])("stays listed when %s", async (_, damage, dir) => {
    const { page: saved } = await lib.importHtml(page());
    damage(saved);
    mark({ id: saved.id, dir: dir(saved) });
    reopen();
    expect(lib.list().map((p) => p.id)).toEqual([saved.id]);
  });

  it("is still settled when the dropped copy cannot be erased", async () => {
    const { page: saved } = await lib.importHtml(page());
    const twin = twinOf(saved);
    const locked = join(root, twin.dir, ".locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "file"), "");
    chmodSync(locked, 0o500);
    mark(twin);
    expect(lib.reindex()).toEqual({ indexed: 1, skipped: [] });
    const [left] = hidden();
    expect(left).toMatch(/^\.deleted-0twin0twin00-/);
    chmodSync(join(root, left!, ".locked"), 0o700);
  });

  it("is listed once when the index is built again from both folders", async () => {
    const { page: saved } = await lib.importHtml(page());
    mark(twinOf(saved));
    lib.close();
    rmSync(join(root, DB_FILE));
    reopen();
    expect(lib.list({ allVersions: true }).map((p) => p.id)).toEqual([saved.id]);
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
  });

  it.each([
    ["has lost its folder", (dir: string) => rmSync(join(root, dir), { recursive: true })],
    ["has lost its archive", (dir: string) => rmSync(join(root, dir, "archive.html"))],
    ["has another page in its folder", (dir: string) => writeFileSync(join(root, dir, META_FILE), readFileSync(join(root, dir, META_FILE), "utf8").replace(/"id": "[^"]+"/, '"id": "0other0other"'))],
  ])("is kept when the listed copy %s", async (_, damage) => {
    const { page: saved } = await lib.importHtml(page());
    const twin = twinOf(saved);
    mark(twin);
    damage(saved.dir);
    reopen();
    expect(lib.list({ allVersions: true }).map((p) => p.id)).toContain(twin.id);
    expect(existsSync(join(root, twin.dir, "archive.html"))).toBe(true);
  });
});

describe("a save cut off while its files were being written", () => {
  const unfinished = { id: "0half0half00", dir: "2026/05/half-0half0half00" };
  beforeEach(() => {
    mkdirSync(join(root, unfinished.dir), { recursive: true });
    writeFileSync(join(root, unfinished.dir, "archive.html"), page());
  });

  it("is not listed, and does not stop the page from being saved again", async () => {
    mark(unfinished);
    reopen();
    expect(hidden()).toEqual([]);
    await lib.importHtml(page());
    expect(lib.list({ allVersions: true })).toHaveLength(1);
  });

  it("is listed when its writer finishes the files and dies while they are looked at", async () => {
    const { page: saved } = await lib.importHtml(page());
    unlist(saved);
    const meta = join(root, saved.dir, META_FILE);
    renameSync(meta, `${meta}.later`);
    atPidCheck(1, () => renameSync(`${meta}.later`, meta));
    reopen();
    expect(lib.list().map((p) => p.id)).toEqual([saved.id]);
  });

  it("is listed when its writer makes the folder, finishes and dies while it is looked at", async () => {
    const { page: saved } = await lib.importHtml(page());
    unlist(saved);
    const dir = join(root, saved.dir);
    renameSync(dir, join(root, ".later"));
    atPidCheck(1, () => renameSync(join(root, ".later"), dir));
    reopen();
    expect(lib.list().map((p) => p.id)).toEqual([saved.id]);
  });

  it.each([
    ["while it is settled", 1, DEAD],
    ["while it is looked at after that", 3, process.pid],
  ])("does not fail a reindex, nor is its mark reported, when the mark is cleared meanwhile: %s", (_, nth, pid) => {
    mark(unfinished, pid);
    atPidCheck(nth, () => rmSync(join(root, `.saving-${unfinished.id}-${pid}`)));
    writeFileSync(join(root, unfinished.dir, META_FILE), '{"id": "0ha');
    expect(lib.reindex().skipped.map((s) => s.dir)).toEqual([unfinished.dir]);
  });

  it.each([
    ["this user's", process.pid],
    ["another user's", 1],
  ])("keeps its mark while the process that writes it is running: %s", (_, pid) => {
    mark(unfinished, pid);
    reopen();
    expect(hidden()).toEqual([`.saving-${unfinished.id}-${pid}`]);
  });

  it("is not reported by a reindex when its writer is still writing the meta.json", () => {
    writeFileSync(join(root, unfinished.dir, META_FILE), '{"id": "0ha');
    mark(unfinished, process.pid);
    expect(lib.reindex()).toEqual({ indexed: 0, skipped: [] });
    expect(hidden()).toHaveLength(1);
  });

  const list = () => {
    writeFileSync(join(root, unfinished.dir, META_FILE), JSON.stringify({ id: unfinished.id, url: URL_, title: "Kelp in Winter", capturedAt: "2026-05-01T08:30:00.000Z" }));
    indexEntry(lib.db, readCaptureFolder(root, unfinished.dir));
  };
  const unmark = () => rmSync(join(root, `.saving-${unfinished.id}-${process.pid}`));
  const erase = () => rmSync(join(root, unfinished.dir), { recursive: true });
  it.each([
    ["is still running when it ends", () => {}, 0],
    ["is listed before it ends", () => (list(), unmark()), 1],
    ["fails before it ends", () => (erase(), unmark()), 0],
  ])("is not reported by a reindex when its save starts during the scan and %s", (_, meanwhile, indexed) => {
    const folder = join(root, unfinished.dir);
    renameSync(folder, join(root, ".later"));
    whenScanning(() => {
      mark(unfinished, process.pid);
      renameSync(join(root, ".later"), folder);
    });
    const transaction = lib.db.transaction.bind(lib.db);
    vi.spyOn(lib.db, "transaction").mockImplementationOnce(transaction).mockImplementationOnce((run) => {
      meanwhile();
      return transaction(run);
    });
    expect(lib.reindex()).toEqual({ indexed, skipped: [] });
  });

  it("is still reported as a second folder of its page when a reindex lists it from its mark", async () => {
    const { page: saved } = await lib.importHtml(page());
    const copy = `2026/05/a-copy-${saved.id}`;
    cpSync(join(root, saved.dir), join(root, copy), { recursive: true });
    unlist(saved);
    expect(lib.reindex().skipped).toContainEqual({ dir: saved.dir, reason: `id ${saved.id} is already used by ${copy}; move it out of the library, then run pa reindex again` });
    expect(lib.get(saved.id).dir).toBe(saved.dir);
  });

  it("is not reported by a reindex when its mark is still being written too", () => {
    writeFileSync(join(root, unfinished.dir, META_FILE), '{"id": "0ha');
    mark({ ...unfinished, dir: "" }, process.pid);
    expect(lib.reindex()).toEqual({ indexed: 0, skipped: [] });
  });

  it("is reported by a reindex, and keeps its mark, when its meta.json cannot be read", () => {
    writeFileSync(join(root, unfinished.dir, META_FILE), '{"id": "0ha');
    mark(unfinished);
    expect(lib.reindex().skipped).toContainEqual({ dir: `.saving-${unfinished.id}-${DEAD}`, reason: expect.stringMatching(/^a save that did not finish: /) });
    expect(hidden()).toHaveLength(1);
  });
});

describe("a mark that does not fit its folder", () => {
  it("never lists a page under another page's mark", async () => {
    const { page: saved } = await lib.importHtml(page());
    unlist(saved);
    renameSync(join(root, `.saving-${saved.id}-${DEAD}`), join(root, `.saving-0other0other-${DEAD}`));
    reopen();
    expect(lib.list()).toEqual([]);
    expect(existsSync(lib.pathOf(saved))).toBe(true);
  });

  it("never reads a folder outside the library's own", async () => {
    const { page: saved } = await lib.importHtml(page());
    unlist(saved);
    renameSync(join(root, saved.dir), join(root, "elsewhere"));
    mark({ id: saved.id, dir: "elsewhere" });
    reopen();
    expect(lib.list()).toEqual([]);
    expect(existsSync(join(root, "elsewhere", META_FILE))).toBe(true);
  });
});

describe("a killed save and a delete", () => {
  it("leaves a page deleted that was listed before its mark was cleared", async () => {
    const { page: saved } = await lib.importHtml(page());
    mark(saved);
    lib.remove(saved.id);
    reopen();
    expect(lib.list()).toEqual([]);
    expect(hidden()).toEqual([]);
  });

  it("lists the page once when both were killed", async () => {
    const { page: saved } = await lib.importHtml(page());
    mark(saved);
    renameSync(join(root, saved.dir), join(root, `.deleting-${saved.id}-${DEAD}`));
    reopen();
    expect(lib.list().map((p) => p.id)).toEqual([saved.id]);
    expect(existsSync(lib.pathOf(saved))).toBe(true);
    expect(hidden()).toEqual([]);
  });
});

describe("a killed delete and a new import", () => {
  it("refuses the page the delete had not removed, in a library that was open all along", async () => {
    const { page: saved } = await lib.importHtml(page());
    removeIndexed(lib.db, saved.id);
    renameSync(join(root, saved.dir), join(root, `.deleting-${saved.id}-${DEAD}`));
    await expect(lib.importHtml(page())).rejects.toThrow(`already in the library as ${saved.id}`);
    reopen();
    expect(lib.list({ allVersions: true }).map((p) => p.id)).toEqual([saved.id]);
  });
});

describe("a killed delete of a page that is saved again already", () => {
  it("ends as a delete", async () => {
    const { page: saved } = await lib.importHtml(page());
    const twin = twinOf(saved);
    renameSync(join(root, twin.dir), join(root, `.deleting-${twin.id}-${DEAD}`));
    reopen();
    expect(lib.list({ allVersions: true }).map((p) => p.id)).toEqual([saved.id]);
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
    expect(hidden()).toEqual([]);
  });
});
