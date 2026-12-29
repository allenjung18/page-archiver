import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importHtml, META_FILE } from "@page-archiver/core";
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

  it.each([
    ["this user's", process.pid],
    ["another user's", 1],
  ])("keeps its mark while the process that writes it is running: %s", (_, pid) => {
    mark(unfinished, pid);
    reopen();
    expect(hidden()).toEqual([`.saving-${unfinished.id}-${pid}`]);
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

  it("leaves no mark when the files cannot be written", async () => {
    writeFileSync(join(root, "2026"), "in the way");
    await expect(lib.importHtml(page())).rejects.toThrow();
    expect(hidden()).toEqual([]);
  });
});
