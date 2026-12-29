import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assemble, importHtml, META_FILE, newPageId } from "@page-archiver/core";
import Database from "better-sqlite3";
import { removeIndexed } from "./db.ts";
import { DB_FILE, listCaptureFolders } from "./layout.ts";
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
const twinOf = (saved: PageRecord): PageRecord => {
  const id = "0twin0twin00";
  const dir = `2026/05/kelp-in-winter-${id}`;
  cpSync(join(root, saved.dir), join(root, dir), { recursive: true });
  const meta = JSON.parse(readFileSync(join(root, dir, META_FILE), "utf8")) as object;
  writeFileSync(join(root, dir, META_FILE), JSON.stringify({ ...meta, id }));
  return { ...saved, id, dir };
};

async function saveCutOffBeforeTheIndex(): Promise<void> {
  const other = new Database(join(root, DB_FILE));
  other.exec("BEGIN IMMEDIATE");
  try {
    await expect(lib.importHtml(page())).rejects.toThrow("but not indexed");
  } finally {
    other.exec("ROLLBACK");
    other.close();
  }
  expect(lib.list()).toEqual([]);
}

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
    lib = openLibrary(root, { capture: async (url, opts) => importHtml(page("Captured again."), { url, versionOf: opts?.versionOf }) });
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
      await expect(lib.add({ ...archive, reader: full as never })).rejects.toThrow(/^no space left on device; 2026\/05\/kelp-in-winter-\w+ still holds part of the page: EACCES/);
    } finally {
      chmodSync(month, 0o700);
    }
    expect(hidden()).toEqual([]);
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

  it.each([
    ["before the rebuild", 1, process.pid],
    ["after the rebuild", 2, DEAD],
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
    await expect(lib.add(archive)).rejects.toThrow(/^not saved: .* is gone/);
    expect(hidden()).toEqual([]);
  });

  const whenLookingForACopy = (use: () => void) => {
    const prepare = lib.db.prepare.bind(lib.db);
    vi.spyOn(lib.db, "prepare").mockImplementation((sql: string) => {
      if (lib.db.inTransaction && sql.includes("id <> ?")) use();
      return prepare(sql) as never;
    });
  };

  it("lists the tags the page has by then", async () => {
    whenLookingForACopy(() => {
      const meta = join(root, listCaptureFolders(root)[0]!, META_FILE);
      writeFileSync(meta, JSON.stringify({ ...(JSON.parse(readFileSync(meta, "utf8")) as object), tags: ["sea"] }));
    });
    expect((await lib.importHtml(page())).page.tags).toEqual(["sea"]);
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
