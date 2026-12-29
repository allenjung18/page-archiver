import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { DB_FILE } from "./layout.ts";
import { openLibrary, type Library } from "./library.ts";

const probe = vi.hoisted(() => ({ db: null as Database.Database | null, inTransaction: [] as boolean[], after: null as null | ((r: { entries: { dir: string }[] }) => void) }));
vi.mock("./layout.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./layout.ts")>();
  return {
    ...real,
    scanLibrary: (root: string) => {
      if (probe.db) probe.inTransaction.push(probe.db.inTransaction);
      const result = real.scanLibrary(root);
      probe.after?.(result);
      return result;
    },
  };
});

const page = (title: string, word: string, savedAt: string) => `<!DOCTYPE html><html lang="en"><!--
 Page saved with SingleFile
 url: https://x.example/${word}
 saved date: ${savedAt}
--><head><meta charset="utf-8"><title>${title}</title></head><body><article><h1>${title}</h1><p>The ${word} is in this one, with enough ordinary prose around it about tides and weather that a reader view keeps it.</p></article></body></html>`;

let tmp: string;
let lib: Library;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "pa-db-"));
  lib = openLibrary(join(tmp, "lib"));
  for (const [i, w] of ["quillet", "brandle"].entries()) {
    const f = join(tmp, `${w}.html`);
    writeFileSync(f, page(`Page ${i}`, w, `2026-0${i + 1}-01T00:00:00Z`));
    await lib.importFile(f);
  }
  probe.db = lib.db;
  probe.inTransaction.length = 0;
  probe.after = null;
});

afterEach(() => {
  probe.db = null;
  probe.after = null;
  vi.restoreAllMocks();
  lib.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("rebuilding the index", () => {
  it("reads the folders before it takes the write lock, so a long scan holds up no other writer", () => {
    expect(lib.reindex().indexed).toBe(2);
    expect(probe.inTransaction, "inside a transaction when the folders were scanned").toEqual([false]);
  });

  it("keeps a page another process added after the scan, and drops one it removed", async () => {
    const f = join(tmp, "late.html");
    writeFileSync(f, page("Late", "gorsemoth", "2026-03-01T00:00:00Z"));
    const late = await lib.importFile(f);
    const gone = lib.search("quillet")[0]!;
    probe.after = (result) => {
      result.entries = result.entries.filter((e) => e.dir !== late.dir);
      renameSync(join(lib.root, gone.dir), join(lib.root, `.deleting-${gone.id}-1`));
    };
    expect(lib.reindex().skipped).toEqual([]);
    expect(lib.search("gorsemoth").map((p) => p.id), "the page added after the scan").toEqual([late.id]);
    expect(lib.search("quillet"), "the page removed after the scan").toEqual([]);
  });

  it("keeps a tag another process wrote after the scan", () => {
    const other = openLibrary(lib.root);
    const target = lib.search("quillet")[0]!;
    probe.after = () => {
      probe.after = null;
      other.tag(target.id, ["mine"]);
    };
    lib.reindex();
    other.close();
    expect(lib.get(target.id).tags).toEqual(["mine"]);
    expect(lib.list({ tags: ["mine"] }).map((p) => p.id)).toEqual([target.id]);
  });

  it("skips and names a page whose meta.json broke after the scan", () => {
    const target = lib.search("quillet")[0]!;
    probe.after = () => writeFileSync(join(lib.root, target.dir, "meta.json"), "{ not json");
    const report = lib.reindex();
    expect(report.indexed).toBe(1);
    expect(report.skipped.map((s) => s.dir)).toEqual([target.dir]);
  });
});

const dbPath = () => join(lib.root, DB_FILE);
const setAside = () => readdirSync(lib.root).filter((n) => n.startsWith(`${DB_FILE}.bad-`));

function overwrite(path: string, at: number, bytes: Buffer): void {
  const fd = openSync(path, "r+");
  writeSync(fd, bytes, 0, bytes.length, at);
  closeSync(fd);
}

const breakHeader = (path: string) => overwrite(path, 0, Buffer.alloc(100, 0x5a));

function breakTables(path: string): void {
  const pageSize = 4096;
  overwrite(path, pageSize, Buffer.alloc(statSync(path).size - pageSize, 0x5a));
}

describe("a library.db that is not ours", () => {
  const foreign: Array<[string, string]> = [
    ["a pages table of its own", "CREATE TABLE pages (id TEXT, dir TEXT, note TEXT); INSERT INTO pages VALUES ('a', 'b', 'keep me')"],
    ["our schema version by chance", "CREATE TABLE notes (note TEXT); INSERT INTO notes VALUES ('keep me'); PRAGMA user_version = 2"],
    ["no tables but its own application id", "PRAGMA application_id = 7"],
  ];

  it.each(foreign)("is refused and left as it was: %s", (_, sql) => {
    const root = join(tmp, "elsewhere");
    mkdirSync(root);
    const path = join(root, DB_FILE);
    const theirs = new Database(path);
    theirs.exec(sql);
    theirs.close();
    const before = readFileSync(path);
    expect(() => openLibrary(root).close()).toThrow(/not a page-archiver index/);
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(readdirSync(root)).toEqual([DB_FILE]);
  });

  it("is kept under another name, with its journal, when it cannot be read", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const root = join(tmp, "elsewhere");
    mkdirSync(root);
    const opaque = Buffer.alloc(65536, 0xa7);
    writeFileSync(join(root, DB_FILE), opaque);
    writeFileSync(join(root, `${DB_FILE}-journal`), Buffer.alloc(512));
    openLibrary(root).close();
    const kept = readdirSync(root).filter((n) => n.startsWith(`${DB_FILE}.bad-`)).sort();
    expect(kept).toHaveLength(2);
    expect(readFileSync(join(root, kept[0]!)).equals(opaque)).toBe(true);
    expect(kept[1]).toBe(`${kept[0]}-journal`);
    expect(readFileSync(join(root, kept[1]!))).toHaveLength(512);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]![0]).toContain(kept[0]);
  });

  it("does not catch an index of ours made before it carried an application id", () => {
    lib.db.pragma("application_id = 0");
    lib.db.exec("ANALYZE");
    lib.close();
    lib = openLibrary(lib.root);
    expect(lib.list()).toHaveLength(2);
    lib.reindex();
    lib.db.exec("CREATE TABLE extra (x)");
    lib.close();
    lib = openLibrary(lib.root);
    expect(lib.list()).toHaveLength(2);
  });
});

describe("an index that cannot be used", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("is left alone when the open fails only because another process is writing", () => {
    lib.db.pragma("user_version = 99");
    const inode = statSync(dbPath()).ino;
    const writer = new Database(dbPath());
    writer.exec("BEGIN IMMEDIATE");
    try {
      expect(() => openLibrary(lib.root, { busyTimeoutMs: 50 }).close()).toThrow(/locked/);
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
    }
    expect(statSync(dbPath()).ino).toBe(inode);
    expect(setAside()).toEqual([]);
  });

  it.each([
    ["reindex", () => lib.reindex().indexed],
    ["list", () => lib.list().length],
  ])("is set aside and rebuilt by %s when its tables are damaged under a good header", (_, use) => {
    lib.close();
    breakTables(dbPath());
    lib = openLibrary(lib.root);
    expect(use()).toBe(2);
    expect(lib.search("quillet")).toHaveLength(1);
    expect(setAside()).toHaveLength(1);
  });

  it("is set aside and rebuilt by an open library when its header breaks", () => {
    breakHeader(dbPath());
    expect(lib.list()).toHaveLength(2);
    expect(setAside()).toHaveLength(1);
  });

  it("takes the write-ahead files another program still holds along with it", () => {
    lib.close();
    const holder = new Database(dbPath());
    holder.pragma("journal_mode = WAL");
    holder.pragma("user_version = 2");
    breakTables(dbPath());
    lib = openLibrary(lib.root);
    expect(lib.list()).toHaveLength(2);
    holder.close();
    expect(setAside().map((n) => n.replace(/^.*Z/, "")).sort()).toEqual(["", "-shm", "-wal"]);
    expect(readdirSync(lib.root).filter((n) => /-(wal|shm)$/.test(n) && !n.includes(".bad-"))).toEqual([]);
  });

  it("is set aside on open when the rebuild finds the damage", () => {
    lib.db.pragma("user_version = 99");
    lib.close();
    breakTables(dbPath());
    lib = openLibrary(lib.root);
    expect(lib.list()).toHaveLength(2);
    expect(setAside()).toHaveLength(1);
  });

  it("is replaced under an open library, whose reads and saves go to the new file", async () => {
    breakHeader(dbPath());
    const other = openLibrary(lib.root);
    const f = join(tmp, "late.html");
    writeFileSync(f, page("Late", "gorsemoth", "2026-03-01T00:00:00Z"));
    const late = await other.importFile(f);
    expect(lib.search("gorsemoth").map((p) => p.id)).toEqual([late.id]);
    lib.tag(late.id, ["mine"]);
    expect(other.get(late.id).tags).toEqual(["mine"]);
    expect(setAside()).toHaveLength(1);
    other.close();
  });

  it("is not set aside twice when another process healed it first", () => {
    lib.db.pragma("user_version = 99");
    lib.close();
    let healed = 0;
    probe.after = () => {
      probe.after = null;
      renameSync(dbPath(), join(tmp, "moved.db"));
      openLibrary(lib.root).close();
      healed = statSync(dbPath()).ino;
    };
    lib = openLibrary(lib.root);
    expect(healed).not.toBe(0);
    expect(statSync(dbPath()).ino).toBe(healed);
    expect(setAside()).toEqual([]);
    expect(lib.list()).toHaveLength(2);
  });

  it("is given up on when the rebuilt file breaks too", () => {
    lib.close();
    breakHeader(dbPath());
    let breaks = 0;
    probe.after = () => {
      if (++breaks <= 3) writeFileSync(dbPath(), Buffer.alloc(8192, 0x5a));
    };
    expect(() => openLibrary(lib.root).close()).toThrow(/not a database/);
    expect(breaks).toBe(1);
  });

  it("stays on one handle while its file is not replaced, from the first open of a new library", () => {
    const fresh = openLibrary(join(tmp, "fresh"));
    const handle = fresh.db;
    fresh.list();
    const same = fresh.db === handle;
    fresh.close();
    expect(same).toBe(true);
  });

  it("is used again once a foreign file that took its place is gone", () => {
    const ours = join(tmp, "ours.db");
    renameSync(dbPath(), ours);
    const theirs = new Database(dbPath());
    theirs.exec("CREATE TABLE notes (note TEXT)");
    theirs.close();
    expect(() => lib.list()).toThrow(/not a page-archiver index/);
    rmSync(dbPath());
    renameSync(ours, dbPath());
    expect(lib.list()).toHaveLength(2);
  });

  it("is not opened again after the library is closed", () => {
    lib.close();
    rmSync(dbPath());
    expect(() => lib.list()).toThrow(/not open/);
    expect(readdirSync(lib.root)).not.toContain(DB_FILE);
  });
});
