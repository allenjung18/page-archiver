import fs, { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assemble, importHtml, META_FILE, newPageId } from "@page-archiver/core";
import Database from "better-sqlite3";
import { indexEntry, rebuildIndex, removeIndexed } from "./db.ts";
import { DB_FILE, listCaptureFolders, readCaptureFolder } from "./layout.ts";
import { AlreadySavedError, openLibrary, type Library } from "./library.ts";
import type { PageRecord } from "./search.ts";

const URL_ = "https://blog.example/kelp";
const DEAD = 999_999_999;
const page = (body = "The zanzibarite shelf is where the urchins gather.") => `<!DOCTYPE html><html lang="en"><!--
 Page saved with SingleFile
 url: ${URL_}
 saved date: 2026-05-01T08:30:00Z
--><head><meta charset="utf-8"><title>Kelp in Winter</title></head><body><article><h1>Kelp in Winter</h1><p>${body}</p></article></body></html>`;

let root: string;
let lib: Library;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pa-saving-"));
  lib = openLibrary(root, { busyTimeoutMs: 50 });
});

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  lib.close();
  rmSync(root, { recursive: true, force: true });
});

const reopen = () => {
  lib.close();
  lib = openLibrary(root, { busyTimeoutMs: 50 });
};
const hidden = () => readdirSync(root).filter((name) => /^\.(saving|delet)/.test(name));
const mark = (saved: { id: string; dir: string }, pid = DEAD) => writeFileSync(join(root, `.saving-${saved.id}-${pid}`), saved.dir);
const unlist = (saved: PageRecord, pid = DEAD) => {
  removeIndexed(lib.db, saved.id);
  mark(saved, pid);
};
const atPidCheck = (nth: number, use: () => void) => {
  const kill = process.kill.bind(process);
  let checks = 0;
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (++checks === nth) use();
    return kill(pid, signal);
  });
};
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
const twinOf = (saved: PageRecord): PageRecord => {
  const id = "0twin0twin00";
  const dir = `2026/05/kelp-in-winter-${id}`;
  cpSync(join(root, saved.dir), join(root, dir), { recursive: true });
  const meta = JSON.parse(readFileSync(join(root, dir, META_FILE), "utf8")) as object;
  writeFileSync(join(root, dir, META_FILE), JSON.stringify({ ...meta, id }));
  return { ...saved, id, dir };
};

async function saveCutOffBeforeTheIndex(tags: string[] = []): Promise<void> {
  const other = new Database(join(root, DB_FILE));
  other.exec("BEGIN IMMEDIATE");
  try {
    await expect(lib.importHtml(page(), { tags })).rejects.toThrow("but not indexed");
  } finally {
    other.exec("ROLLBACK");
    other.close();
  }
  expect(lib.list()).toEqual([]);
}

const whenLookingForACopy = (use: () => void) => {
  const prepare = lib.db.prepare.bind(lib.db);
  vi.spyOn(lib.db, "prepare").mockImplementation((sql: string) => {
    if (lib.db.inTransaction && sql.includes("sha256 = ?")) use();
    return prepare(sql) as never;
  });
};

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
    const locked = join(root, twin.dir, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "file"), "");
    chmodSync(locked, 0o500);
    mark(twin);
    expect(lib.reindex()).toEqual({ indexed: 1, skipped: [] });
    const [left] = hidden();
    expect(left).toMatch(/^\.deleted-0twin0twin00-/);
    chmodSync(join(root, left!, "locked"), 0o700);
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

describe("a save whose files cannot all be written", () => {
  it("fails, and leaves no part of the page behind", async () => {
    const archive = await importHtml(page());
    const full = {
      get html(): string {
        throw new Error("no space left on device");
      },
    };
    await expect(lib.add({ ...archive, reader: full as never })).rejects.toThrow("no space left on device");
    expect(hidden()).toEqual([]);
    expect(readdirSync(join(root, "2026", "05"))).toEqual([]);
    const added = await lib.add(archive);
    expect(added.id).toBe(archive.meta.id);
    await expect(lib.add({ ...archive, reader: full as never })).rejects.toThrow(`${added.dir} already exists in the library`);
    expect(lib.reindex()).toEqual({ indexed: 1, skipped: [] });
  });

  it("leaves the folder to another save that is writing it", async () => {
    const archive = await importHtml(page());
    const full = {
      get html(): string {
        throw new Error("no space left on device");
      },
    };
    const [first, second] = await Promise.allSettled([lib.add(archive), lib.add({ ...archive, reader: full as never })]);
    expect(first.status).toBe("fulfilled");
    expect(second.status).toBe("rejected");
    expect(lib.list().map((p) => p.id)).toEqual([archive.meta.id]);
  });

  it("says so when the part that was written cannot be erased", async () => {
    const archive = await importHtml(page());
    const month = join(root, "2026", "05");
    const full = {
      get html(): string {
        chmodSync(month, 0o500);
        throw new Error("no space left on device");
      },
    };
    try {
      await expect(lib.add({ ...archive, reader: full as never })).rejects.toMatchObject({ kind: "save-unerased", message: expect.stringMatching(/^no space left on device; 2026\/05\/kelp-in-winter-\w+ still holds part of the page: EACCES/) });
    } finally {
      chmodSync(month, 0o700);
    }
    expect(hidden()).toEqual([]);
  });
});

describe("a save of a page the library holds, listed after it was cut off", () => {
  const dated = (day: string, body: string) => page(body).replace("2026-05-01", day);
  const metaIn = (saved: { dir: string }) => JSON.parse(readFileSync(join(root, saved.dir, META_FILE), "utf8")) as { id: string; tags: string[]; versionOf?: string };
  const settles: Array<[string, () => void]> = [
    ["the next open", () => reopen()],
    ["a reindex", () => void lib.reindex()],
    ["an index built again", () => {
      lib.close();
      rmSync(join(root, DB_FILE));
      reopen();
    }],
  ];
  let v1: PageRecord;

  beforeEach(async () => {
    v1 = (await lib.importHtml(page(), { tags: ["sea"] })).page;
  });

  async function cutOff(save: (saver: Library) => Promise<unknown>, day = "2026-06-01", id = newPageId(), html?: string): Promise<{ id: string; dir: string; mark: string }> {
    const before = listCaptureFolders(root);
    const other = new Database(join(root, DB_FILE));
    other.exec("BEGIN IMMEDIATE");
    const saver = openLibrary(root, { busyTimeoutMs: 0, capture: async (url, opts) => importHtml(html ?? dated(day, `Captured with ${opts?.tags?.join()}.`), { id, url, tags: opts?.tags, versionOf: opts?.versionOf }) });
    try {
      await expect(save(saver)).rejects.toThrow("but not indexed");
    } finally {
      other.close();
      saver.close();
    }
    const dir = listCaptureFolders(root).find((d) => !before.includes(d))!;
    const saved = metaIn({ dir }).id;
    const dead = `.saving-${saved}-${DEAD}`;
    for (const name of hidden().filter((n) => n.includes(saved))) renameSync(join(root, name), join(root, name.replace(`.saving-${saved}-${process.pid}`, dead)));
    return { id: saved, dir, mark: join(root, dead) };
  }
  const recapture = (tags = ["new"], day?: string, id?: string, html?: string) => cutOff((saver) => saver.save(URL_, { tags }), day, id, html);
  const takeMarks = () => {
    const left = hidden().map((name) => ({ name, text: readFileSync(join(root, name), "utf8") }));
    for (const { name } of left) rmSync(join(root, name));
    return () => {
      for (const { name, text } of left) writeFileSync(join(root, name), text);
    };
  };
  const settleWithoutCommit = () => {
    const reader = new Database(join(root, DB_FILE));
    const rows = reader.prepare("SELECT id FROM pages").iterate();
    rows.next();
    reopen();
    rows.return!();
    reader.close();
    expect(hidden()).not.toEqual([]);
  };

  it.each(settles)("has the tags the page before it has by then, and its own: %s", async (_, settle) => {
    const v2 = await recapture();
    lib.tag(v1.id, ["added"], ["sea"]);
    settle();
    expect(lib.get(v2.id)).toMatchObject({ tags: ["added", "new"], versionOf: v1.id });
    expect(metaIn(v2)).toMatchObject({ tags: ["added", "new"], versionOf: v1.id });
    expect(hidden()).toEqual([]);
  }, 20_000);

  it.each(settles)("is a first version when the one before it was deleted: %s", async (_, settle) => {
    const v2 = await recapture();
    lib.remove(v1.id);
    settle();
    expect(lib.get(v2.id)).toMatchObject({ version: 1, versionOf: null, tags: ["new"] });
  });

  it.each(settles)("passes its tags on to the ones captured after it, when all were cut off: %s", async (_, settle) => {
    const days = ["2026-06-01", "2026-06-02", "2026-06-03", "2026-06-04", "2026-06-05"];
    const saves: Array<{ id: string }> = [];
    for (const day of days) saves.push(await recapture([day], day));
    lib.tag(v1.id, ["added"], ["sea"]);
    settle();
    expect(saves.map(({ id }) => lib.get(id).tags)).toEqual(days.map((_day, i) => ["added", ...days.slice(0, i + 1)]));
    expect(saves.map(({ id }) => lib.get(id).versionOf)).toEqual([v1.id, ...saves.slice(0, -1).map(({ id }) => id)]);
    expect(hidden()).toEqual([]);
  }, 20_000);

  it("takes the tags of the latest version, though that one is dated after the capture", async () => {
    await lib.importHtml(dated("2099-01-01", "Kelp, later."), { tags: ["later"] });
    const v2 = await recapture();
    rebuildIndex(lib.db, root);
    settleWithoutCommit();
    reopen();
    expect(lib.get(v2.id)).toMatchObject({ tags: ["sea", "later", "new"], versionOf: v1.id });
  });

  it("takes none of the tags of a newer version when it was an import of an older copy", async () => {
    const old = await cutOff((saver) => saver.importHtml(dated("2020-01-01", "Kelp, before."), { tags: ["old"] }));
    reopen();
    expect(lib.get(old.id)).toMatchObject({ version: 1, tags: ["old"], versionOf: null });
  });

  it("keeps the changes a person made to its own tags before it was settled", async () => {
    const v2 = await recapture();
    rebuildIndex(lib.db, root);
    lib.tag(v2.id, ["kept"], ["new", "sea"]);
    reopen();
    expect(lib.get(v2.id)).toMatchObject({ tags: ["kept"], versionOf: v1.id });
    expect(metaIn(v2).tags).toEqual(["kept"]);
  });

  it("follows the changes made after a settle that could not be committed", async () => {
    const v2 = await recapture(["new", "dropped"]);
    rebuildIndex(lib.db, root);
    lib.tag(v2.id, ["kept"], ["dropped", "sea"]);
    lib.tag(v1.id, ["dropped", "gained"]);
    settleWithoutCommit();
    expect(metaIn(v2).tags).toEqual(["gained", "new", "kept"]);
    lib.tag(v1.id, ["late"], ["gained"]);
    reopen();
    expect(lib.get(v2.id).tags).toEqual(["late", "new", "kept"]);
    expect(hidden()).toEqual([]);
  });

  it("keeps a tag a person took off and put back between two settles", async () => {
    const v2 = await recapture();
    rebuildIndex(lib.db, root);
    lib.tag(v2.id, [], ["sea", "new"]);
    settleWithoutCommit();
    lib.tag(v2.id, ["sea"]);
    settleWithoutCommit();
    lib.tag(v1.id, [], ["sea"]);
    reopen();
    expect(lib.get(v2.id).tags).toEqual(["sea"]);
  });

  it("takes none of the tags of one captured after it, cut off too, when the first settle could not be committed", async () => {
    const v2 = await recapture(["two"], "2026-06-01");
    const v3 = await recapture(["three"], "2026-06-02");
    settleWithoutCommit();
    lib.reindex();
    expect(lib.get(v2.id)).toMatchObject({ tags: ["sea", "two"], versionOf: v1.id });
    expect(lib.get(v3.id)).toMatchObject({ tags: ["sea", "two", "three"], versionOf: v2.id });
  });

  it.each(settles)("takes none of the tags of a newer version listed before it: %s", async (_, settle) => {
    const v2 = await recapture(["two"]);
    const putBack = takeMarks();
    await lib.importHtml(dated("2026-07-01", "Kelp in July."), { tags: ["three"] });
    putBack();
    settle();
    expect(lib.get(v2.id)).toMatchObject({ tags: ["sea", "two"], versionOf: v1.id });
  });

  it("passes its tags on to a new save once it is listed, though its mark is still there", async () => {
    const v2 = await recapture();
    const putBack = takeMarks();
    lib.reindex();
    lib.close();
    lib = openLibrary(root, {
      capture: async (url, opts) => {
        putBack();
        return importHtml(dated("2026-07-01", "Kelp in July."), { url, tags: opts?.tags, versionOf: opts?.versionOf });
      },
    });
    const { page: v3 } = await lib.save(URL_, { tags: ["own"] });
    expect(v3).toMatchObject({ tags: ["sea", "new", "own"], versionOf: v2.id });
  });

  it.each(settles)("is a version of the one before it when both were captured in the same millisecond: %s", async (_, settle) => {
    const second = await recapture(["b"], "2026-06-01", "000000000002");
    const first = await recapture(["a"], "2026-06-01", "000000000001");
    settle();
    expect(lib.get(first.id)).toMatchObject({ tags: ["sea", "a"], versionOf: v1.id });
    expect(lib.get(second.id)).toMatchObject({ tags: ["sea", "a", "b"], versionOf: first.id });
  });

  describe.each([
    ["a capture", (saver: Library) => saver.save(URL_, { tags: ["new"] })],
    ["an import", (saver: Library) => saver.importHtml(dated("2026-05-01", "Kelp, later."), { tags: ["new"] })],
  ])("%s", (_, save) => {
    it.each([
      ["000000000000", { version: 2, versionOf: "000000000000" }],
      ["zzzzzzzzzzzz", { version: 1, versionOf: null }],
    ])("has the tags of the one it began from, captured in the same millisecond, and its place by id: %s", async (id, place) => {
      lib.remove(v1.id);
      const began = await lib.add(importHtml(page(), { id, tags: ["sea"] }));
      const v2 = await cutOff(save, "2026-05-01");
      lib.tag(began.id, ["added"], ["sea"]);
      reopen();
      expect(lib.get(v2.id)).toMatchObject({ ...place, tags: ["added", "new"] });
    });
  });

  it.each(settles.slice(1))("keeps the tags and the version it began with when the one before it cannot be read: %s", async (_, settle) => {
    const v2 = await recapture();
    writeFileSync(join(root, v1.dir, META_FILE), '{"id": "');
    settle();
    expect(metaIn(v2)).toMatchObject({ tags: ["sea", "new"], versionOf: v1.id });
    expect(lib.get(v2.id)).toMatchObject({ tags: ["sea", "new"], versionOf: v1.id });
  });

  it.each(settles)("gives its own tags to the page it is a copy of: %s", async (_, settle) => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    lib.tag(v1.id, ["added"], ["sea"]);
    settle();
    expect(lib.list().map(({ id }) => id)).toEqual([v1.id]);
    expect(lib.get(v1.id).tags).toEqual(["added", "new"]);
    expect(metaIn(v1).tags).toEqual(["added", "new"]);
    expect(existsSync(join(root, v2.dir))).toBe(false);
    expect(hidden()).toEqual([]);
  });

  it("gives its own tags to the page it is a copy of when the first settle could not be committed", async () => {
    await recapture(["new"], "2026-05-01", undefined, page());
    settleWithoutCommit();
    reopen();
    expect(lib.list({ tags: ["new"] }).map(({ id }) => id)).toEqual([v1.id]);
    expect(metaIn(v1).tags).toEqual(["sea", "new"]);
    expect(hidden()).toEqual([]);
  });

  it.each([
    ["gone", null],
    ["still running", process.ppid],
  ])("keeps its folder and its tags while the page it is a copy of cannot be tagged: its process is %s", async (_, pid) => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    if (pid) for (const name of hidden()) renameSync(join(root, name), join(root, name.replace(/-\d+(?=$|\.json$)/, `-${pid}`)));
    chmodSync(join(root, v1.dir), 0o555);
    try {
      reopen();
    } finally {
      chmodSync(join(root, v1.dir), 0o755);
    }
    expect(metaIn(v2).tags).toEqual(["sea", "new"]);
    reopen();
    expect(lib.list({ allVersions: true }).map(({ id, tags }) => ({ id, tags }))).toEqual([{ id: v1.id, tags: ["sea", "new"] }]);
    expect(hidden()).toEqual([]);
  });

  it("gives the page it is a copy of a tag written into its meta.json by hand with spaces round it", async () => {
    const v2 = await recapture([], "2026-05-01", undefined, page());
    writeFileSync(join(root, v2.dir, META_FILE), JSON.stringify({ ...metaIn(v2), tags: ["sea", " hand "] }));
    reopen();
    expect(lib.get(v1.id).tags).toEqual(["sea", "hand"]);
  });

  it("gives the page it is a copy of a tag put on it while it was being settled", async () => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    rebuildIndex(lib.db, root);
    const other = openLibrary(root, { settleOnOpen: false });
    const transaction = lib.db.transaction.bind(lib.db);
    const late: string[] = [];
    const tagIt = () => {
      if (lib.db.inTransaction || late.length > 9 || !existsSync(join(root, v2.dir))) return;
      late.push(`late ${late.length}`);
      other.tag(v2.id, late);
    };
    vi.spyOn(lib.db, "transaction").mockImplementation((run) => {
      tagIt();
      const made = transaction(run);
      const immediate = (...args: Parameters<typeof made>) => {
        const result = made.immediate(...args);
        tagIt();
        return result;
      };
      return Object.assign((...args: Parameters<typeof made>) => made(...args), { ...made, immediate }) as typeof made;
    });
    lib.reindex();
    other.close();
    expect(late.length).toBeGreaterThan(2);
    expect(lib.get(v1.id).tags).toEqual(["sea", "new", ...late]);
  }, 20_000);

  it("is not reported when it is a copy whose folder another process erased while it was waited for", async () => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    whenLookingForACopy(() => rmSync(join(root, v2.dir), { recursive: true, force: true }));
    expect(lib.reindex().skipped).toEqual([]);
    expect(lib.list().map(({ id }) => id)).toEqual([v1.id]);
    expect(hidden()).toEqual([]);
  });

  it("waits for the one captured before it, cut off too, when the index was locked for that one only", async () => {
    const v2 = await recapture(["two"], "2026-06-01");
    const v3 = await recapture(["three"], "2026-06-02");
    const writer = new Database(join(root, DB_FILE));
    writer.exec("BEGIN IMMEDIATE");
    atPidCheck(2, () => writer.close());
    await lib.importHtml(page("Another page."), { url: "https://example.com/another" });
    expect(writer.open).toBe(false);
    reopen();
    expect(lib.get(v3.id)).toMatchObject({ tags: ["sea", "two", "three"], versionOf: v2.id });
  });

  it("is listed though the one tried before it cannot be read", async () => {
    const broken = await recapture(["two"], "2026-06-01");
    const v3 = await recapture(["three"], "2026-06-02");
    writeFileSync(join(root, broken.dir, META_FILE), "{");
    reopen();
    expect(lib.get(v3.id)).toMatchObject({ tags: ["sea", "three"], versionOf: v1.id });
  });

  it("has the tags the page before it has when its own could not be written the first time", async () => {
    const v2 = await recapture();
    lib.tag(v1.id, ["added"], ["sea"]);
    chmodSync(join(root, v2.dir), 0o555);
    reopen();
    chmodSync(join(root, v2.dir), 0o755);
    reopen();
    expect(lib.get(v2.id).tags).toEqual(["added", "new"]);
  });

  it.each([
    ["save", (saver: Library, tags: string[]) => saver.save(URL_, { tags })],
    ["import", (saver: Library, tags: string[]) => saver.importHtml(page("Kelp, imported."), { url: URL_, tags })],
  ])("keeps a tag given with spaces round it that the page before it loses: %s", async (_, begin) => {
    const v2 = await cutOff((saver) => begin(saver, [" sea ", "new"]));
    lib.tag(v1.id, [], ["sea"]);
    reopen();
    expect(lib.get(v2.id).tags).toEqual(["new", "sea"]);
  });

  it("gives the page it is a copy of the tags a person left on it", async () => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    rebuildIndex(lib.db, root);
    lib.tag(v2.id, ["kept"], ["new"]);
    reopen();
    expect(lib.get(v1.id).tags).toEqual(["sea", "kept"]);
  });

  it("has a mark that is on the disk before its files are", async () => {
    const flushed: Array<{ ino: number; size: number; folders: number }> = [];
    const sync = fs.fsyncSync;
    vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      const { ino, size } = fs.fstatSync(fd);
      flushed.push({ ino, size, folders: listCaptureFolders(root).length });
      sync(fd);
    });
    const v2 = await recapture();
    const marks = [`${v2.mark}.json`, v2.mark].map((file) => {
      const { ino, size } = statSync(file);
      return { ino, size, folders: 1 };
    });
    expect(flushed).toEqual(marks);
  });

  it.each(["", '{"had": ["se', "null", "[]", '{"had": "sea", "own": ["new"], "lost": []}', '{"had": ["sea"], "own": [1], "lost": []}', '{"had": ["sea"], "own": ["new"], "lost": 1}'])("is listed with the tags it began with when those in its mark cannot be read: %s", async (text) => {
    const v2 = await recapture();
    lib.tag(v1.id, ["added"], ["sea"]);
    writeFileSync(`${v2.mark}.json`, text);
    reopen();
    expect(lib.get(v2.id)).toMatchObject({ tags: ["sea", "new"], versionOf: v1.id });
    expect(hidden()).toEqual([]);
  });

  it("is listed with the tags it began with when its mark names only the folder", async () => {
    const v2 = await recapture();
    expect(readFileSync(v2.mark, "utf8")).toBe(v2.dir);
    rmSync(`${v2.mark}.json`);
    lib.tag(v1.id, ["added"], ["sea"]);
    reopen();
    expect(lib.get(v2.id)).toMatchObject({ tags: ["sea", "new"], versionOf: v1.id });
  });

  it.each([
    ["is empty", () => ""],
    ["is cut short", (dir: string) => dir.slice(0, -4)],
    ["is not a folder's name", () => "\0\0\0"],
  ])("is listed when its mark %s", async (_, text) => {
    const v2 = await recapture();
    writeFileSync(v2.mark, text(v2.dir));
    lib.tag(v1.id, ["added"], ["sea"]);
    reopen();
    expect(lib.get(v2.id)).toMatchObject({ tags: ["added", "new"], versionOf: v1.id });
    expect(hidden()).toEqual([]);
  });

  it.each([
    ["is erased", DEAD, DEAD, 0],
    ["is left alone while its process runs", process.pid, DEAD, 2],
    ["is left alone where a running process writes it", DEAD, process.pid, 1],
  ])("keeps its tags when it was settled from the folder's name alone, and what is left of its mark %s", async (_, pid, writer, left) => {
    const v2 = await recapture();
    rmSync(v2.mark);
    renameSync(`${v2.mark}.json`, join(root, `.saving-${v2.id}-${pid}.json`));
    writeFileSync(join(root, `.saving-${v2.id}-${pid}.json.tmp-${writer}`), "{");
    rebuildIndex(lib.db, root);
    lib.tag(v1.id, ["added"], ["sea"]);
    reopen();
    expect(lib.get(v2.id).tags).toEqual(["sea", "new"]);
    expect(hidden()).toHaveLength(left);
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
    vi.spyOn(lib.db, "transaction").mockImplementationOnce((run) => {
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

describe("a listed page that has lost its folder", () => {
  it("can be imported again", async () => {
    const { page: lost } = await lib.importHtml(page());
    rmSync(join(root, lost.dir), { recursive: true });
    const { page: again } = await lib.importHtml(page());
    expect(existsSync(lib.pathOf(again))).toBe(true);
  });
});

describe("the same page imported again while another process writes the index", () => {
  it("is refused at once, and is not stored a second time", async () => {
    const { page: saved } = await lib.importHtml(page());
    const other = new Database(join(root, DB_FILE));
    other.exec("BEGIN IMMEDIATE");
    try {
      await expect(lib.importHtml(page())).rejects.toThrow(new RegExp(`^already in the library as ${saved.id}$`));
    } finally {
      other.close();
    }
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
    expect(hidden()).toEqual([]);
  });
});

describe("tags given with a page that is saved already", () => {
  const tagsIn = (saved: PageRecord) => (JSON.parse(readFileSync(join(root, saved.dir, META_FILE), "utf8")) as { tags: string[] }).tags;

  it("are added to the listed page by an import", async () => {
    const { page: saved } = await lib.importHtml(page(), { tags: ["sea"] });
    await expect(lib.importHtml(page(), { tags: ["kelp", " "] })).rejects.toThrow(new RegExp(`^already in the library as ${saved.id}$`));
    expect(lib.get(saved.id).tags).toEqual(["sea", "kelp"]);
    expect(tagsIn(saved)).toEqual(["sea", "kelp"]);
  });

  it("are added to the listed page when both were written at once", async () => {
    const results = await Promise.allSettled([lib.importHtml(page(), { tags: ["one"] }), lib.importHtml(page(), { tags: ["two"] })]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const [listed] = lib.list({ allVersions: true });
    expect([...listed!.tags].sort()).toEqual(["one", "two"]);
    expect([...tagsIn(listed!)].sort()).toEqual(["one", "two"]);
  });

  it("are added to the listed page by a capture handed to add", async () => {
    const { page: saved } = await lib.importHtml(page(), { tags: ["sea"] });
    await expect(lib.add(importHtml(page(), { tags: ["kelp"] }))).rejects.toThrow(AlreadySavedError);
    expect(lib.get(saved.id).tags).toEqual(["sea", "kelp"]);
  });

  it("are named as not added when the listed page cannot be tagged", async () => {
    const { page: saved } = await lib.importHtml(page());
    const other = new Database(join(root, DB_FILE));
    other.exec("BEGIN IMMEDIATE");
    try {
      const refused = await lib.importHtml(page(), { tags: ["kelp"] }).catch((err: unknown) => err);
      expect(refused).toBeInstanceOf(AlreadySavedError);
      expect(refused).toMatchObject({ id: saved.id, message: `already in the library as ${saved.id}; tagging it failed: database is locked` });
    } finally {
      other.close();
    }
    expect(tagsIn(saved)).toEqual([]);
  });
});

describe("two captures of one URL in the same millisecond", () => {
  const captured = async (url: string) => {
    const snap = { html: page(), baseUrl: url, url, title: "", manifest: [], fonts: [], warnings: [] };
    const { html } = await assemble({
      tree: { snap, url, depth: 0, children: new Map() },
      sourceUrl: url,
      captureId: newPageId(),
      capturedAt: new Date("2026-06-01T10:00:00.000Z"),
      resolver: { get: async () => null, warnings: [] } as unknown as Parameters<typeof assemble>[0]["resolver"],
    });
    return importHtml(html);
  };

  beforeEach(() => {
    lib.close();
    lib = openLibrary(root, { busyTimeoutMs: 50, capture: captured });
  });

  it("are both saved, and either file is refused when it is imported again", async () => {
    const saved = await Promise.all([lib.save(URL_), lib.save(URL_)]);
    expect(lib.list({ allVersions: true }).map((p) => p.id).sort()).toEqual(saved.map(({ page: p }) => p.id).sort());
    for (const { page: p } of saved) await expect(lib.importFile(lib.pathOf(p))).rejects.toThrow(`already in the library as ${p.id}`);
    expect(lib.list({ allVersions: true })).toHaveLength(2);
  });

  it("are both listed by the next open when both saves were cut off", async () => {
    const saved = await Promise.all([lib.save(URL_), lib.save(URL_)]);
    for (const { page: p } of saved) unlist(p);
    reopen();
    expect(lib.list({ allVersions: true }).map((p) => p.id).sort()).toEqual(saved.map(({ page: p }) => p.id).sort());
    expect(hidden()).toEqual([]);
  });
});

describe("the same page imported twice at once", () => {
  it("is stored once, and the other import is refused with the listed page's id", async () => {
    const results = await Promise.allSettled([lib.importHtml(page()), lib.importHtml(page())]);
    const [listed, ...more] = lib.list({ allVersions: true });
    expect(more).toEqual([]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected")!;
    expect(refused.reason).toBeInstanceOf(AlreadySavedError);
    expect((refused.reason as AlreadySavedError).id).toBe(listed!.id);
    expect(listCaptureFolders(root)).toEqual([listed!.dir]);
    expect(hidden()).toEqual([]);
  });

  it("is stored once when the index is replaced while both are written", async () => {
    const both = Promise.allSettled([lib.importHtml(page()), lib.importHtml(page())]);
    rmSync(join(root, DB_FILE));
    expect((await both).map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(lib.list({ allVersions: true })).toHaveLength(1);
    expect(listCaptureFolders(root)).toHaveLength(1);
    expect(hidden()).toEqual([]);
  });

  it("is refused with the listed page's id when another process has dropped the second copy already", async () => {
    const { page: saved } = await lib.importHtml(page());
    const second = importHtml(page());
    Object.defineProperty(second, "files", {
      get: () => ({ archive: "" }),
      set: () => openLibrary(root).close(),
    });
    await expect(lib.add(second)).rejects.toThrow(`already in the library as ${saved.id}`);
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
  });

  it("does not promise that a reindex adds a page that was deleted before it was listed", async () => {
    const archive = importHtml(page());
    Object.defineProperty(archive, "files", {
      get: () => ({ archive: "" }),
      set: () => rmSync(join(root, "2026"), { recursive: true }),
    });
    lib.close();
    lib = openLibrary(root, { capture: async () => archive });
    await expect(lib.save(URL_)).rejects.toThrow(expect.objectContaining({ kind: "save-gone", message: expect.stringMatching(/^not saved: .* is gone/) as string }));
    expect(hidden()).toEqual([]);
  });

  it("returns the metadata as it was written when the version before it was deleted meanwhile", async () => {
    const { page: first } = await lib.importHtml(page());
    lib.close();
    lib = openLibrary(root, {
      capture: async (url, opts) => {
        openLibrary(root).remove(first.id);
        return importHtml(page("Kelp, later."), { url, tags: opts?.tags, versionOf: opts?.versionOf });
      },
    });
    const { archive, page: saved } = await lib.save(URL_);
    expect(archive.meta).toEqual(JSON.parse(readFileSync(join(root, saved.dir, META_FILE), "utf8")));
  });

  it.each([
    ["000000000000", { version: 2, versionOf: "000000000000" }],
    ["zzzzzzzzzzzz", { version: 1, versionOf: null }],
  ])("takes its place by id beside one saved during the capture and captured in the same millisecond: %s", async (id, place) => {
    lib.close();
    lib = openLibrary(root, {
      capture: async (url, opts) => {
        const other = openLibrary(root);
        await other.add(importHtml(page(), { id, tags: ["sea"] }));
        other.close();
        return importHtml(page("Kelp, later."), { url, tags: opts?.tags });
      },
    });
    const { page: saved, archive } = await lib.save(URL_);
    expect(saved).toMatchObject({ ...place, tags: ["sea"] });
    expect(archive.meta.versionOf ?? null).toBe(place.versionOf);
  });

  it("takes the tags of one captured in the same millisecond that was listed during the import, though numbered after it", async () => {
    const twin = await lib.add(importHtml(page(), { id: "zzzzzzzzzzzz", tags: ["sea"] }));
    const away = join(root, ".away");
    renameSync(join(root, twin.dir), away);
    lib.reindex();
    const importing = lib.importHtml(page("Kelp, later."), { tags: ["own"] });
    renameSync(away, join(root, twin.dir));
    lib.reindex();
    const { page: saved } = await importing;
    expect(saved).toMatchObject({ version: 1, versionOf: null, tags: ["sea", "own"] });
  });

  it("keeps only its own tags when another process lists it, beside one of the same millisecond that is numbered after it", async () => {
    await saveCutOffBeforeTheIndex(["own"]);
    await lib.add(importHtml(page("Kelp, later."), { id: "zzzzzzzzzzzz", tags: ["sea"] }));
    reopen();
    expect(lib.get(lib.versions(URL_)[0]!.id)).toMatchObject({ version: 1, versions: 2, versionOf: null, tags: ["own"] });
  });

  it.each([
    ["", () => {}],
    [", though another process listed it first", () => openLibrary(root).close()],
    [
      ", though another process could not commit its listing",
      () => {
        const reader = new Database(join(root, DB_FILE));
        const rows = reader.prepare("SELECT id FROM pages").iterate();
        rows.next();
        openLibrary(root).close();
        rows.return!();
        reader.close();
      },
    ],
  ])("takes the tags of a newer version that was saved during the capture%s", async (_, meanwhile) => {
    await lib.importHtml(page(), { tags: ["sea"] });
    lib.close();
    lib = openLibrary(root, {
      capture: async (url, opts) => {
        const other = openLibrary(root);
        await other.importHtml(page("Kelp, much later.").replace("2026-05-01", "2099-01-01"), { tags: ["late"] });
        other.close();
        const archive = importHtml(page("Kelp, later."), { url, tags: opts?.tags, versionOf: opts?.versionOf });
        return Object.defineProperty(archive, "files", { get: () => ({ archive: "" }), set: meanwhile });
      },
    });
    expect((await lib.save(URL_, { tags: ["own"] })).page.tags).toEqual(["sea", "late", "own"]);
  });

  it("is refused as a copy of a page that cannot be tagged, and says so", async () => {
    const { page: saved } = await lib.importHtml(page());
    lib.close();
    lib = openLibrary(root, { capture: async (url, opts) => importHtml(page(), { url, tags: opts?.tags, versionOf: opts?.versionOf }) });
    chmodSync(join(root, saved.dir), 0o555);
    try {
      await expect(lib.save(URL_, { tags: ["own"] })).rejects.toThrow(`already in the library as ${saved.id}; tagging it failed`);
    } finally {
      chmodSync(join(root, saved.dir), 0o755);
    }
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
  });

  it.each(["ABORT", "ROLLBACK"])("is refused as a copy of a page whose tags cannot be indexed, and says so: %s", async (how) => {
    const { page: saved } = await lib.importHtml(page());
    lib.db.exec(`CREATE TRIGGER no_tags BEFORE UPDATE OF tags ON pages BEGIN SELECT RAISE(${how}, 'no room'); END`);
    lib.close();
    lib = openLibrary(root, { capture: async (url, opts) => importHtml(page(), { url, tags: opts?.tags, versionOf: opts?.versionOf }) });
    await expect(lib.save(URL_, { tags: ["own"] })).rejects.toThrow(
      `already in the library as ${saved.id}; tagging it failed: tags saved, but not indexed (no room): pa reindex lists them`,
    );
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
    expect(hidden()).toEqual([]);
  });

  it("tags the page it is a copy of once", async () => {
    const { page: saved } = await lib.importHtml(page());
    lib.db.exec("CREATE TRIGGER once BEFORE UPDATE OF tags ON pages WHEN old.tags LIKE '%own%' BEGIN SELECT RAISE(ABORT, 'tagged twice'); END");
    lib.close();
    lib = openLibrary(root, { capture: async (url, opts) => importHtml(page(), { url, tags: opts?.tags, versionOf: opts?.versionOf }) });
    const refused = await lib.save(URL_, { tags: ["own"] }).catch((err: unknown) => err);
    expect(refused).toMatchObject({ id: saved.id, message: `already in the library as ${saved.id}` });
    expect(lib.get(saved.id).tags).toEqual(["own"]);
  });

  it.each([
    ["", 0o755],
    [" and the page it is a copy of cannot be tagged", 0o555],
  ])("keeps its folder and its tags for the next open when the index stays busy%s", async (_, mode) => {
    const { page: saved } = await lib.importHtml(page());
    chmodSync(join(root, saved.dir), mode);
    const reader = new Database(join(root, DB_FILE));
    const rows = reader.prepare("SELECT id FROM pages").iterate();
    lib.close();
    lib = openLibrary(root, {
      busyTimeoutMs: 50,
      capture: async (url, opts) => {
        rows.next();
        return importHtml(page(), { url, tags: opts?.tags, versionOf: opts?.versionOf });
      },
    });
    try {
      await expect(lib.save(URL_, { tags: ["own"] })).rejects.toThrow("but not indexed (database is locked): pa reindex adds it");
    } finally {
      rows.return!();
      reader.close();
      chmodSync(join(root, saved.dir), 0o755);
    }
    reopen();
    expect(lib.list({ tags: ["own"], allVersions: true }).map(({ id }) => id)).toEqual([saved.id]);
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
    expect(hidden()).toEqual([]);
  });

  it("says its tags were not added when the page it tagged is gone and the other copy cannot be tagged", async () => {
    const { page: saved } = await lib.importHtml(page());
    const twin = twinOf(saved);
    indexEntry(lib.db, readCaptureFolder(root, twin.dir));
    const tagsOf = ({ dir }: PageRecord) => (JSON.parse(readFileSync(join(root, dir, META_FILE), "utf8")) as { tags: string[] }).tags;
    lib.close();
    lib = openLibrary(root, { capture: async (url, opts) => importHtml(page(), { url, tags: opts?.tags, versionOf: opts?.versionOf }) });
    whenLookingForACopy(() => {
      if (existsSync(join(root, saved.dir)) && tagsOf(saved).includes("own")) rmSync(join(root, saved.dir), { recursive: true });
    });
    chmodSync(join(root, twin.dir), 0o555);
    try {
      await expect(lib.save(URL_, { tags: ["own"] })).rejects.toThrow(`already in the library as ${twin.id}; tagging it failed`);
    } finally {
      chmodSync(join(root, twin.dir), 0o755);
    }
    expect(tagsOf(twin)).toEqual([]);
  });

  it("lists the tags the page has by then", async () => {
    whenLookingForACopy(() => {
      const meta = join(root, listCaptureFolders(root)[0]!, META_FILE);
      writeFileSync(meta, JSON.stringify({ ...(JSON.parse(readFileSync(meta, "utf8")) as object), tags: ["sea"] }));
    });
    expect((await lib.importHtml(page())).page.tags).toEqual(["sea"]);
  });

  it("is no version of itself when another process listed it first", async () => {
    whenLookingForACopy(() => indexEntry(lib.db, readCaptureFolder(root, listCaptureFolders(root)[0]!)));
    expect((await lib.importHtml(page())).page.versionOf).toBeNull();
  });

  it("keeps other processes from writing between the look for a listed copy and the listing", async () => {
    const other = new Database(join(root, DB_FILE), { timeout: 0 });
    const tried: string[] = [];
    whenLookingForACopy(() => {
      try {
        other.exec("BEGIN IMMEDIATE; ROLLBACK");
        tried.push("written");
      } catch (err) {
        tried.push((err as { code: string }).code);
      }
    });
    await lib.importHtml(page());
    other.close();
    expect(tried).toEqual(["SQLITE_BUSY"]);
  });

  it("leaves no mark when the files cannot be written", async () => {
    writeFileSync(join(root, "2026"), "in the way");
    await expect(lib.importHtml(page())).rejects.toThrow(/^(EEXIST|ENOTDIR): [^;]*$/);
    expect(hidden()).toEqual([]);
  });
});
