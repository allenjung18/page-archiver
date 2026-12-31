import { chmodSync, closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importHtml } from "@page-archiver/core";
import Database from "better-sqlite3";
import { openIndex, SCHEMA_VERSION } from "./db.ts";
import { DB_FILE } from "./layout.ts";
import { openLibrary, type Library, type LibraryOptions } from "./library.ts";
import { BEFORE_THE_ID } from "./library.testkit.ts";

const probe = vi.hoisted(() => ({ db: null as Database.Database | null, inTransaction: [] as boolean[], after: null as null | ((r: { entries: { dir: string }[] }) => void), renames: Infinity, renamed: null as null | (() => void), looking: null as null | ((path: string) => void), opening: {} as Record<string, (path: string) => void> }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    existsSync: (path: string) => {
      const found = real.existsSync(path);
      if (found) probe.looking?.(path);
      return found;
    },
    statSync: (path: string, options: object) => {
      const stat = real.statSync(path, options);
      if (stat) probe.looking?.(path);
      return stat;
    },
    openSync: (path: string, flags: string) => {
      const first = probe.opening[flags];
      delete probe.opening[flags];
      first?.(path);
      return real.openSync(path, flags);
    },
    renameSync: (from: string, to: string) => {
      if (probe.renames-- <= 0) throw new Error("stopped here");
      real.renameSync(from, to);
      const then = probe.renamed;
      probe.renamed = null;
      then?.();
    },
  };
});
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
  probe.renames = Infinity;
  probe.looking = null;
  probe.opening = {};
  vi.restoreAllMocks();
  lib.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("a tag whose meta.json cannot be put in place", () => {
  it("fails, and leaves the tags and the folder as they were", () => {
    const page = lib.list()[0]!;
    const names = readdirSync(join(lib.root, page.dir));
    probe.renames = 0;
    try {
      expect(() => lib.tag(page.id, ["kelp"])).toThrow("stopped here");
    } finally {
      probe.renames = Infinity;
    }
    expect(readdirSync(join(lib.root, page.dir))).toEqual(names);
    expect(lib.get(page.id).tags).toEqual(page.tags);
  });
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

const breakHeader = (path: string) => overwrite(path, 16, Buffer.alloc(52, 0x5a));

const CHANGE_COUNTER_AT = 24;

function breakTables(path: string): void {
  const pageSize = 4096;
  overwrite(path, pageSize, Buffer.alloc(statSync(path).size - pageSize, 0x5a));
}

function breakIdsOf(db: Database.Database): void {
  const root = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'sqlite_autoindex_pages_1'").pluck().get() as number;
  overwrite(db.name, (root - 1) * 4096, Buffer.alloc(4096, 0x5a));
  overwrite(db.name, CHANGE_COUNTER_AT, Buffer.alloc(4, 0x5a));
}

const noConfig = "DROP TABLE pages_fts_config";
const noContent = "DROP TABLE pages_fts_content";
const oldFormat = "UPDATE pages_fts_config SET v = 99 WHERE k = 'version'";

function damage(sql: string): void {
  const db = new Database(dbPath());
  try {
    db.unsafeMode();
    db.exec(sql);
  } finally {
    db.close();
  }
}

describe("a library.db that is not ours", () => {
  const foreign: Array<[string, string]> = [
    ["a pages table of its own", "CREATE TABLE pages (id TEXT, dir TEXT, note TEXT); INSERT INTO pages VALUES ('a', 'b', 'keep me')"],
    ["our schema version by chance", `CREATE TABLE notes (note TEXT); INSERT INTO notes VALUES ('keep me'); PRAGMA user_version = ${SCHEMA_VERSION}`],
    ["no tables but its own application id", "PRAGMA application_id = 7"],
    ["no tables but a schema version", `PRAGMA user_version = ${SCHEMA_VERSION}`],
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

  it("is refused by a reindex when it was copied over the index of an open library", () => {
    const path = join(tmp, "theirs.db");
    const theirs = new Database(path);
    theirs.exec(foreign[0]![1]);
    theirs.close();
    copyFileSync(path, dbPath());
    expect(() => lib.reindex()).toThrow(/not a page-archiver index/);
    const after = new Database(dbPath(), { readonly: true });
    const notes = after.prepare("SELECT note FROM pages").pluck().all();
    after.close();
    expect(notes).toEqual(["keep me"]);
  });

  it.each<[string, Buffer]>([
    ["an encrypted database", Buffer.alloc(65536, 0xa7)],
    ["a text file", Buffer.from("milk, eggs, bread\n")],
    ["a file of one byte", Buffer.from("x")],
  ])("is refused and left as it was, with the files beside it: %s", (_, bytes) => {
    const root = join(tmp, "elsewhere");
    mkdirSync(root);
    const names = [DB_FILE, `${DB_FILE}-journal`, `${DB_FILE}-wal`];
    writeFileSync(join(root, names[0]!), bytes);
    for (const name of names.slice(1)) writeFileSync(join(root, name), "theirs");
    expect(() => openLibrary(root).close()).toThrow(/not a page-archiver index/);
    expect(readdirSync(root).sort()).toEqual(names);
    expect(readFileSync(join(root, DB_FILE)).equals(bytes)).toBe(true);
  });

  it.each<[string, string, number, Buffer]>([
    ["a newer file format under its own application id", "PRAGMA application_id = 7", 18, Buffer.from([3, 3])],
    ["a damaged schema under its own application id", "PRAGMA application_id = 7", 100, Buffer.alloc(8, 0x5a)],
    ["a damaged schema and no application id", "PRAGMA application_id = 0", 100, Buffer.alloc(8, 0x5a)],
  ])("is refused and left as it was when SQLite cannot read it: %s", (_, sql, at, damage) => {
    const root = join(tmp, "elsewhere");
    mkdirSync(root);
    const path = join(root, DB_FILE);
    const theirs = new Database(path);
    theirs.exec(`CREATE TABLE notes (note TEXT); ${sql}`);
    theirs.close();
    overwrite(path, at, damage);
    const before = readFileSync(path);
    expect(() => openLibrary(root).close()).toThrow(/not a page-archiver index/);
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(readdirSync(root).filter((n) => n.includes(".bad-"))).toEqual([]);
  });

  it("is refused with the advice to move the files beside it too", () => {
    const root = join(tmp, "elsewhere");
    mkdirSync(root);
    writeFileSync(join(root, DB_FILE), "notes");
    expect(() => openLibrary(root).close()).toThrow(/together with any -journal, -wal or -shm file beside it/);
  });

  it("is refused and left as it was when it is all zeros", () => {
    const root = join(tmp, "elsewhere");
    mkdirSync(root);
    writeFileSync(join(root, DB_FILE), Buffer.alloc(8192));
    expect(() => openLibrary(root).close()).toThrow(/not a page-archiver index/);
    expect(readFileSync(join(root, DB_FILE)).equals(Buffer.alloc(8192))).toBe(true);
  });

  it("is refused before the files beside it are read when it has its own application id and a damaged schema", () => {
    const root = join(tmp, "elsewhere");
    mkdirSync(root);
    const path = join(root, DB_FILE);
    const theirs = new Database(path);
    theirs.exec("CREATE TABLE notes (note TEXT); PRAGMA application_id = 7");
    theirs.close();
    overwrite(path, 100, Buffer.alloc(8, 0x5a));
    for (const suffix of ["-journal", "-wal"]) writeFileSync(path + suffix, "theirs");
    expect(() => openLibrary(root).close()).toThrow(/not a page-archiver index/);
    for (const suffix of ["-journal", "-wal"]) expect(readFileSync(path + suffix, "utf8")).toBe("theirs");
  });

  it.each(["-journal", "-wal", "-shm"])("keeps its %s file, and builds no index, when only library.db was moved away", (suffix) => {
    const root = join(tmp, "elsewhere");
    mkdirSync(root);
    writeFileSync(join(root, DB_FILE + suffix), "theirs");
    expect(() => openLibrary(root).close()).toThrow(`${DB_FILE}${suffix} is there without`);
    expect(readdirSync(root)).toEqual([DB_FILE + suffix]);
    expect(readFileSync(join(root, DB_FILE + suffix), "utf8")).toBe("theirs");
  });

  it("keeps its -journal file, and builds no index, when only library.db was moved away under an open library", () => {
    renameSync(dbPath(), join(tmp, "moved.db"));
    writeFileSync(dbPath() + "-journal", "theirs");
    expect(() => lib.list()).toThrow(`${DB_FILE}-journal is there without`);
    expect(readdirSync(lib.root)).not.toContain(DB_FILE);
    expect(readFileSync(dbPath() + "-journal", "utf8")).toBe("theirs");
  });

  it("is refused when it is written over a marked index that replaced an open one made before the application id", () => {
    lib.db.exec(BEFORE_THE_ID);
    lib.close();
    lib = openLibrary(lib.root);
    const newer = join(tmp, "newer.db");
    copyFileSync(dbPath(), newer);
    const marked = new Database(newer);
    marked.pragma(`application_id = ${0x50414c42}`);
    marked.close();
    renameSync(newer, dbPath());
    expect(lib.list()).toHaveLength(2);
    const from = join(tmp, "notes.db");
    const theirs = new Database(from);
    theirs.exec("CREATE TABLE notes (note TEXT)");
    theirs.close();
    overwrite(from, 100, Buffer.alloc(8, 0x5a));
    writeFileSync(dbPath(), readFileSync(from));
    expect(() => lib.list()).toThrow(/not a page-archiver index/);
    expect(setAside()).toEqual([]);
  });

  it("is refused and left as it was when it appears while a new library is opened", () => {
    const root = join(tmp, "elsewhere");
    probe.opening["a"] = (path) => writeFileSync(path, "theirs");
    expect(() => openLibrary(root).close()).toThrow(/not a page-archiver index/);
    expect(readFileSync(join(root, DB_FILE), "utf8")).toBe("theirs");
  });

  it("is refused and left as it was when it is damaged, has no application id and is written over an open index", () => {
    const from = join(tmp, "notes.db");
    const theirs = new Database(from);
    theirs.exec("CREATE TABLE notes (note TEXT)");
    theirs.close();
    overwrite(from, 100, Buffer.alloc(8, 0x5a));
    writeFileSync(dbPath(), readFileSync(from));
    expect(() => lib.list()).toThrow(/not a page-archiver index/);
    expect(readFileSync(dbPath()).equals(readFileSync(from))).toBe(true);
    expect(setAside()).toEqual([]);
  });

  it.each([
    ["an index", ""],
    ["an index made before the application id", BEFORE_THE_ID],
  ])("is refused and left as it was when it is written over %s that is open", (_, sql) => {
    lib.db.exec(sql);
    lib.close();
    lib = openLibrary(lib.root);
    const opaque = Buffer.alloc(65536, 0xa7);
    writeFileSync(dbPath(), opaque);
    expect(() => lib.list()).toThrow(/not a page-archiver index/);
    expect(readFileSync(dbPath()).equals(opaque)).toBe(true);
    expect(setAside()).toEqual([]);
  });

  it.each([
    ["sound", "CREATE TABLE notes (note TEXT)"],
    ["broken", `CREATE VIRTUAL TABLE pages_fts USING fts5 (note); ${noConfig}`],
  ])("is refused by a search and left as it was when it has %s tables and is written over an open index made before the application id", (_, sql) => {
    lib.db.exec(BEFORE_THE_ID);
    lib.close();
    lib = openLibrary(lib.root);
    const from = join(tmp, "notes.db");
    const theirs = new Database(from);
    theirs.unsafeMode();
    theirs.exec(sql);
    theirs.close();
    writeFileSync(dbPath(), readFileSync(from));
    expect(() => lib.search("quillet")).toThrow();
    expect(readFileSync(dbPath()).equals(readFileSync(from))).toBe(true);
    expect(setAside()).toEqual([]);
  });

  it("is refused when it has the tables of our index under another application id", () => {
    lib.db.pragma("application_id = 7");
    lib.close();
    expect(() => openLibrary(lib.root).close()).toThrow(/not a page-archiver index/);
  });

  it("does not catch an index of ours made before it carried an application id", () => {
    lib.db.exec(BEFORE_THE_ID);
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

  it("is kept under one name with its journal when the renames were cut short and run again", () => {
    lib.close();
    breakHeader(dbPath());
    const { size } = statSync(dbPath());
    writeFileSync(`${dbPath()}-journal`, Buffer.alloc(512));
    probe.renames = 1;
    expect(() => openLibrary(lib.root).close()).toThrow("stopped here");
    expect(console.warn, "said before the first rename").toHaveBeenCalledOnce();
    probe.renames = Infinity;
    const later = new Date(Date.now() + 60_000);
    utimesSync(dbPath(), later, later);
    writeFileSync(`${dbPath()}-journal`, Buffer.alloc(100));
    openLibrary(lib.root).close();
    const kept = setAside().sort();
    expect(kept).toEqual([kept[0], `${kept[0]}-journal`, `${kept[0]}-journal-again`]);
    expect(kept.map((n) => statSync(join(lib.root, n)).size)).toEqual([size, 512, 100]);
  });

  it("is kept with its journal when it was made before the application id and the renames were cut short", () => {
    lib.db.exec(BEFORE_THE_ID);
    lib.db.pragma("user_version = 1");
    lib.close();
    breakTables(dbPath());
    writeFileSync(`${dbPath()}-shm`, "side");
    probe.renames = 3;
    expect(() => openLibrary(lib.root).close()).toThrow("stopped here");
    probe.renames = Infinity;
    lib = openLibrary(lib.root);
    expect(lib.list()).toHaveLength(2);
    const kept = setAside().sort();
    expect(kept).toEqual([kept[0], `${kept[0]}-shm`]);
  });

  it("is waited for while another process has written its pages but not yet its header", () => {
    const root = join(tmp, "fresh");
    mkdirSync(root);
    const other = new Database(join(root, DB_FILE));
    other.pragma("cache_size = 1");
    other.exec("BEGIN IMMEDIATE; CREATE TABLE filler (x)");
    const fill = other.prepare("INSERT INTO filler VALUES (zeroblob(3000))");
    for (let i = 0; i < 200; i++) fill.run();
    const written = readFileSync(join(root, DB_FILE));
    expect(written.length).toBeGreaterThan(4096);
    expect(written.subarray(0, 100).equals(Buffer.alloc(100))).toBe(true);
    expect(() => openLibrary(root, { busyTimeoutMs: 20 })).toThrow(/locked/);
    other.exec("ROLLBACK");
    other.close();
    openLibrary(root).close();
  });

  it("is opened when another process creates it, with a journal, just as a new library is opened", () => {
    const root = join(tmp, "fresh");
    mkdirSync(root);
    const journal = join(root, `${DB_FILE}-journal`);
    writeFileSync(journal, "");
    probe.looking = (path) => {
      if (path === journal) writeFileSync(join(root, DB_FILE), "", { flag: "a" });
    };
    openLibrary(root).close();
    expect(readdirSync(root)).toEqual([DB_FILE]);
  });

  it("is made anew when its journal follows it away a few looks later", () => {
    const root = join(tmp, "fresh");
    mkdirSync(root);
    const journal = join(root, `${DB_FILE}-journal`);
    writeFileSync(journal, "");
    let looks = 0;
    probe.looking = (path) => {
      if (path === journal && ++looks === 4) rmSync(journal);
    };
    openLibrary(root).close();
    expect(readdirSync(root)).toEqual([DB_FILE]);
  });

  it.each<[string, (move: () => void) => void]>([
    ["once it was seen to be there", (move) => (probe.looking = (path) => path === dbPath() && move())],
    ["just before its header is read", (move) => (probe.opening["r"] = move)],
  ])("is not made anew beside the journal it leaves when it is moved away alone %s", (_, when) => {
    lib.close();
    const journal = `${dbPath()}-journal`;
    writeFileSync(journal, "theirs");
    when(() => {
      probe.looking = null;
      renameSync(dbPath(), join(tmp, "moved.db"));
    });
    expect(() => openLibrary(lib.root).close()).toThrow(`${DB_FILE}-journal is there without`);
    expect(readdirSync(lib.root)).not.toContain(DB_FILE);
    expect(readFileSync(journal, "utf8")).toBe("theirs");
  });

  it.skipIf(process.getuid?.() === 0)("is reported, and not tried for ever, when it can no longer be opened after its header was read", () => {
    lib.close();
    probe.opening["r"] = () => {
      probe.looking = (path) => path === dbPath() && chmodSync(path, 0);
    };
    expect(() => openLibrary(lib.root).close()).toThrow("unable to open database file");
  });

  it.skipIf(process.getuid?.() === 0).each([
    ["could not be opened at first", 0],
    ["could be opened", 0o644],
  ])("is still set aside when it took the place of the one whose header was read, and %s", (_, mode) => {
    lib.close();
    const damaged = join(tmp, "damaged.db");
    copyFileSync(dbPath(), damaged);
    breakHeader(damaged);
    chmodSync(damaged, mode);
    probe.opening["r"] = () => {
      probe.looking = (path) => {
        if (path !== dbPath()) return;
        probe.looking = null;
        renameSync(path, join(tmp, "moved.db"));
        renameSync(damaged, path);
        probe.opening["r"] = () => chmodSync(path, 0o644);
      };
    };
    lib = openLibrary(lib.root);
    expect(lib.list()).toHaveLength(2);
    expect(setAside()).toHaveLength(1);
  });

  it("is still set aside when it took the place of one whose half-done move was finished first", () => {
    lib.close();
    const damaged = join(tmp, "damaged.db");
    copyFileSync(dbPath(), damaged);
    breakHeader(damaged);
    const { birthtime, ino } = statSync(dbPath(), { bigint: true });
    writeFileSync(`${dbPath()}.bad-${birthtime.toISOString().replace(/[:.]/g, "-")}-${ino}-journal`, "");
    probe.renamed = () => renameSync(damaged, dbPath());
    lib = openLibrary(lib.root);
    expect(lib.list()).toHaveLength(2);
    expect(setAside()).toHaveLength(3);
  });

  it("is opened when it was made while the last look for it was held up", () => {
    lib.close();
    const made = join(tmp, "made.db");
    renameSync(dbPath(), made);
    const journal = `${dbPath()}-journal`;
    writeFileSync(journal, "");
    probe.looking = (path) => {
      if (path !== journal) return;
      probe.looking = null;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      renameSync(made, dbPath());
    };
    lib = openLibrary(lib.root);
    expect(lib.list()).toHaveLength(2);
  });

  it("is built again when another process moves it away just before its header is read", () => {
    lib.close();
    probe.opening["r"] = (path) => rmSync(path);
    lib = openLibrary(lib.root);
    expect(lib.list()).toHaveLength(2);
  });

  it("is kept as it was under another name, which the warning gives", () => {
    lib.close();
    breakHeader(dbPath());
    const before = readFileSync(dbPath());
    openLibrary(lib.root).close();
    const [kept] = setAside();
    expect(readFileSync(join(lib.root, kept!)).equals(before)).toBe(true);
    expect(vi.mocked(console.warn).mock.calls).toEqual([[expect.stringContaining(kept!)]]);
  });

  it.each([
    ["by a query", SCHEMA_VERSION],
    ["by the rebuild on open", 1],
  ])("is set aside when it was made before the application id and its tables are found damaged %s", (_, version) => {
    lib.db.exec(BEFORE_THE_ID);
    lib.db.pragma(`user_version = ${version}`);
    lib.close();
    breakTables(dbPath());
    lib = openLibrary(lib.root);
    expect(lib.list()).toHaveLength(2);
    expect(setAside()).toHaveLength(1);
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

  it.each<[string, string, string, () => unknown[] | number]>([
    ["a search", "the settings are gone", noConfig, () => lib.search("quillet")],
    ["a search", "the text is gone", noContent, () => lib.search("quillet")],
    ["a search", "the format is unknown", oldFormat, () => lib.search("quillet")],
    ["a search", "the settings are gone from the index of unspaced text", "DROP TABLE pages_fts_unspaced_config", () => lib.search("quillet")],
    ["a search", "the lengths are gone from the index of unspaced text", "DROP TABLE pages_fts_unspaced_docsize", () => lib.search("quillet")],
    ["a raw search", "the settings are gone", noConfig, () => lib.search("quillet", { raw: true })],
    ["a raw search", "the text is gone", noContent, () => lib.search("quillet", { raw: true })],
    ["a reindex", "the settings are gone", noConfig, () => lib.reindex().indexed - 1],
  ])("is set aside and rebuilt by %s when %s in its full-text table", (_, __, sql, use) => {
    lib.close();
    damage(sql);
    lib = openLibrary(lib.root);
    const found = use();
    expect(typeof found === "number" ? found : found.length).toBe(1);
    expect(lib.list()).toHaveLength(2);
    expect(setAside()).toHaveLength(1);
  });

  it("is set aside and rebuilt by a delete when its full-text table lost its text", () => {
    lib.close();
    damage(noContent);
    lib = openLibrary(lib.root);
    const [first, second] = lib.list();
    lib.remove(first!.id);
    expect(lib.list().map((p) => p.id)).toEqual([second!.id]);
    expect(setAside()).toHaveLength(1);
  });

  it.each([
    ["with", ""],
    ["made before", BEFORE_THE_ID],
  ])("is set aside on open when it is outdated, %s the application id, and its full-text table has an unknown format", (_, sql) => {
    lib.close();
    damage(`${sql}; ${oldFormat}; PRAGMA user_version = 1`);
    lib = openLibrary(lib.root);
    expect(lib.search("quillet")).toHaveLength(1);
    expect(setAside()).toHaveLength(1);
  });

  it.each<[string, () => unknown, RegExp]>([
    ["a raw search with an open quote", () => lib.search('"quillet', { raw: true }), /not an FTS5 query.*unterminated string/],
    ["a raw search for an unknown column", () => lib.search("nowhere:quillet", { raw: true }), /not an FTS5 query.*no such column/],
    ["a statement with an unknown table", () => {
      const index = openIndex(lib.root);
      try {
        index.run((db) => db.prepare("SELECT * FROM nowhere"));
      } finally {
        index.close();
      }
    }, /no such table/],
  ])("is left alone by %s", (_, use, message) => {
    const { ino } = statSync(dbPath());
    expect(use).toThrow(message);
    expect(statSync(dbPath()).ino).toBe(ino);
    expect(setAside()).toEqual([]);
    expect(lib.search("quillet")).toHaveLength(1);
  });

  it("is left alone when a request fails for a reason of its own, though its full-text table is damaged", () => {
    lib.close();
    damage(noConfig);
    lib = openLibrary(lib.root);
    expect(() => lib.get("nowhere1")).toThrow(/no page with id/);
    expect(setAside()).toEqual([]);
  });

  it.each([
    ["in another table", ""],
    ["in a plain table of that name", "CREATE TABLE pages_fts (note TEXT PRIMARY KEY) WITHOUT ROWID;"],
    ["in an FTS5 table of another name", "CREATE VIRTUAL TABLE body_fts USING fts5 (note);"],
  ])("is left alone by a failed search when a later version keeps its text %s", (_, sql) => {
    damage(`DROP TABLE pages_fts; ${sql} PRAGMA user_version = 99`);
    expect(() => lib.search("quillet")).toThrow(/no such (table|column)/);
    expect(setAside()).toEqual([]);
  });

  it.each([
    ["fts4", "fts4 (note, content=nowhere)"],
    ["fts4 with the words of an FTS5 table in it", 'fts4 ("x USING fts5 (", content=nowhere)'],
    ["fts5vocab", "fts5vocab (nowhere, row)"],
  ])("is left alone when a later version's pages_fts is %s and fails a read", (_, table) => {
    const index = openIndex(lib.root);
    try {
      damage(`DROP TABLE pages_fts; CREATE VIRTUAL TABLE pages_fts USING ${table}; PRAGMA user_version = 99`);
      expect(() => index.run((db) => db.prepare("SELECT rowid FROM pages_fts LIMIT 1").get())).toThrow(/SQL logic error|no such fts5 table/);
    } finally {
      index.close();
    }
    expect(setAside()).toEqual([]);
  });

  it("is set aside and rebuilt by an open library when its header breaks", () => {
    breakHeader(dbPath());
    expect(lib.list()).toHaveLength(2);
    expect(setAside()).toHaveLength(1);
  });

  it("is set aside and rebuilt by a reindex that finds the damage when it settles a tag change that was cut off", () => {
    const { id } = lib.list()[0]!;
    lib.tag(id, ["kelp"]);
    writeFileSync(join(lib.root, `.tagging-${id}-1`), "");
    const begin = lib.db.transaction.bind(lib.db);
    let begun = 0;
    vi.spyOn(lib.db, "transaction").mockImplementation(((job: () => unknown) => {
      if (!lib.db.inTransaction && ++begun === 2) breakIdsOf(lib.db);
      return begin(job);
    }) as typeof lib.db.transaction);
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
    expect(setAside()).toHaveLength(1);
    expect(lib.get(id).tags).toEqual(["kelp"]);
    expect(readdirSync(lib.root).filter((name) => name.startsWith(".tagging-"))).toEqual([]);
  });

  it("takes the write-ahead files another program still holds along with it", () => {
    lib.close();
    const holder = new Database(dbPath());
    holder.pragma("journal_mode = WAL");
    holder.pragma(`user_version = ${SCHEMA_VERSION}`);
    breakTables(dbPath());
    lib = openLibrary(lib.root);
    expect(lib.list()).toHaveLength(2);
    holder.close();
    expect(setAside().map((n) => n.replace(/^.*Z-\d+/, "")).sort()).toEqual(["", "-shm", "-wal"]);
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

  it.each(["-journal", "-wal", "-shm"])("is still set aside after the renames were cut short, though it can be read without its %s", (suffix) => {
    lib.close();
    const header = readFileSync(dbPath()).subarray(0, 100);
    breakHeader(dbPath());
    writeFileSync(`${dbPath()}-journal`, Buffer.alloc(512));
    probe.renames = 1;
    expect(() => openLibrary(lib.root).close()).toThrow("stopped here");
    probe.renames = Infinity;
    const moved = join(lib.root, setAside()[0]!);
    renameSync(moved, moved.replace(/-journal$/, suffix));
    overwrite(dbPath(), 0, header);
    lib = openLibrary(lib.root);
    expect(lib.list()).toHaveLength(2);
    const kept = setAside().sort();
    expect(kept).toEqual([kept[0], `${kept[0]}${suffix}`]);
  });

  it("names the lock file when that is what cannot be used", () => {
    lib.close();
    breakHeader(dbPath());
    writeFileSync(`${dbPath()}.lock`, Buffer.alloc(4096, 0x5a));
    expect(() => openLibrary(lib.root).close()).toThrow(/library\.db\.lock/);
    expect(setAside()).toEqual([]);
  });

  it("is not refused when another process builds it while its owner is being checked", () => {
    const root = join(tmp, "fresh");
    const real = Database.prototype.pragma;
    let raced = false;
    const spy = vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, source, options) {
      if (source === "user_version" && !raced) {
        raced = true;
        try {
          openLibrary(root, { busyTimeoutMs: 0 }).close();
        } catch (err) {
          expect(err).toMatchObject({ code: "SQLITE_BUSY" });
        }
      }
      return real.call(this, source, options);
    });
    const fresh = openLibrary(root);
    spy.mockRestore();
    const pages = fresh.list();
    fresh.close();
    expect(raced).toBe(true);
    expect(pages).toEqual([]);
  });

  function failNextQuery(code: string, first: () => void = () => {}): void {
    const spy = vi.spyOn(Database.prototype, "prepare").mockImplementation(() => {
      spy.mockRestore();
      first();
      throw new Database.SqliteError("disk I/O error", code);
    });
  }

  it("is left alone by a disk error while its file is in place", () => {
    failNextQuery("SQLITE_IOERR_READ");
    expect(() => lib.list()).toThrow("disk I/O error");
    expect(setAside()).toEqual([]);
    expect(lib.list()).toHaveLength(2);
  });

  it("is left alone by a mistyped search when a disk error stops the check of its full-text table", () => {
    const prepare = Database.prototype.prepare;
    vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql: string) {
      if (/^SELECT rowid FROM pages_fts/.test(sql)) throw new Database.SqliteError("disk I/O error", "SQLITE_IOERR_READ");
      return prepare.call(this, sql);
    });
    expect(() => lib.search('"quillet', { raw: true })).toThrow(/not an FTS5 query/);
    expect(setAside()).toEqual([]);
  });

  it("is built again when its file is moved away during a query", () => {
    failNextQuery("SQLITE_IOERR_DELETE_NOENT", () => rmSync(dbPath()));
    expect(lib.list()).toHaveLength(2);
    expect(setAside()).toEqual([]);
  });

  it("is left to the process that is setting it aside", () => {
    lib.close();
    breakHeader(dbPath());
    const inode = statSync(dbPath()).ino;
    const healer = new Database(`${dbPath()}.lock`);
    healer.exec("BEGIN IMMEDIATE");
    try {
      expect(() => openLibrary(lib.root, { busyTimeoutMs: 50 }).close()).toThrow(/locked/);
    } finally {
      healer.close();
    }
    expect(statSync(dbPath()).ino).toBe(inode);
    expect(setAside()).toEqual([]);
  });

  it("is built again when the new file is deleted during its first scan", () => {
    lib.close();
    rmSync(dbPath());
    probe.after = () => {
      probe.after = null;
      rmSync(dbPath());
    };
    lib = openLibrary(lib.root);
    expect(lib.list()).toHaveLength(2);
    expect(setAside()).toEqual([]);
  });

  it("is followed when it was replaced while the library was being opened", () => {
    lib.close();
    const newer = join(tmp, "newer.db");
    copyFileSync(dbPath(), newer);
    const edit = new Database(newer);
    edit.exec("DELETE FROM pages WHERE rowid = 1");
    edit.close();
    const real = Database.prototype.pragma;
    const spy = vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, source, options) {
      const value = real.call(this, source, options);
      if (source === "user_version") renameSync(newer, dbPath());
      return value;
    });
    lib = openLibrary(lib.root);
    spy.mockRestore();
    expect(lib.list()).toHaveLength(1);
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

describe("an index replaced under an open library", () => {
  const url = "https://x.example/gorsemoth";
  const lateHtml = page("Late", "gorsemoth", "2026-03-01T00:00:00Z");
  const again = (versionOf?: string) =>
    importHtml(lateHtml.replace("Late", "Later").replace("2026-03", "2026-04"), { url, ...(versionOf ? { versionOf } : {}) });
  let lateId: string;
  let replace: () => void;

  async function openOnOlderIndex(options: LibraryOptions = {}): Promise<void> {
    const older = join(tmp, "older.db");
    const newer = join(tmp, "newer.db");
    copyFileSync(dbPath(), older);
    lateId = (await lib.importHtml(lateHtml)).page.id;
    lib.close();
    renameSync(dbPath(), newer);
    renameSync(older, dbPath());
    lib = openLibrary(lib.root, options);
    replace = () => renameSync(newer, dbPath());
  }

  const reads: Array<[string, (l: Library) => unknown]> = [
    ["list", (l) => l.list()],
    ["search", (l) => l.search("gorsemoth")],
    ["get", (l) => l.get(lateId)],
    ["versions", (l) => l.versions(url)],
    ["facets", (l) => l.facets()],
    ["db after a query", (l) => (l.list(), l.db.prepare("SELECT id FROM pages ORDER BY id").all())],
  ];

  it.each(reads)("is read by %s", async (_, read) => {
    await openOnOlderIndex();
    replace();
    const seen = read(lib);
    const other = openLibrary(lib.root);
    const expected = read(other);
    other.close();
    expect(seen).toEqual(expected);
    expect(JSON.stringify(seen)).toMatch(new RegExp(`${lateId}|"count":3|"pages":3`));
  });

  it("gives an import its previous version", async () => {
    await openOnOlderIndex();
    replace();
    const { page: saved } = await lib.importHtml(lateHtml.replace("Late", "Later").replace("2026-03", "2026-04"));
    expect(saved.versionOf).toBe(lateId);
  });

  it("gives a save its previous version", async () => {
    await openOnOlderIndex({ capture: async (_, opts) => again(opts?.versionOf) });
    replace();
    expect((await lib.save(url)).page.versionOf).toBe(lateId);
  });

  it.each<[string, (l: Library) => unknown, string[]]>([
    ["a tag", (l) => l.tag(lateId, ["mine"]), ["mine"]],
    ["a removal", (l) => l.remove(lateId), []],
  ])("takes %s that had changed the folder when it was replaced", async (_, change, tags) => {
    await openOnOlderIndex();
    replace();
    lib.list();
    copyFileSync(dbPath(), join(tmp, "newer.db"));
    probe.renamed = replace;
    change(lib);
    expect(lib.facets().tags.map((t) => t.name)).toEqual(tags);
    expect(lib.versions(url)).toHaveLength(tags.length);
    expect(setAside()).toEqual([]);
  });

  it("takes a save whose capture was running when it was replaced", async () => {
    await openOnOlderIndex({
      capture: async () => {
        replace();
        return again();
      },
    });
    const { page: saved } = await lib.save(url);
    expect(lib.versions(url).map((v) => v.id).sort()).toEqual([saved.id, lateId].sort());
  });
});

it("a wait for an index that was closed meanwhile ends, so the write that follows can say why", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-db-closed-"));
  const index = openIndex(root);
  index.close();
  await expect(index.inTurn(() => "wrote")).resolves.toBe("wrote");
  rmSync(root, { recursive: true, force: true });
});

it("the writes that wait for one index run in the order they came, whenever it is free, and one that fails stops no other", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-db-turns-"));
  const index = openIndex(root);
  const other = new Database(join(root, DB_FILE));
  const ran: string[] = [];
  other.exec("BEGIN IMMEDIATE");
  const first = index.inTurn(() => {
    ran.push("first");
    throw new Error("the first failed");
  });
  const refused = expect(first).rejects.toThrow("the first failed");
  await new Promise((resolve) => setTimeout(resolve, 25));
  const second = index.inTurn(() => ran.push("second"));
  await new Promise((resolve) => setTimeout(resolve, 35));
  other.exec("ROLLBACK");
  await refused;
  await second;
  expect(ran).toEqual(["first", "second"]);
  other.close();
  index.close();
  rmSync(root, { recursive: true, force: true });
});

it("a write whose wait for the index ran out is not tried", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-db-wait-"));
  const index = openIndex(root, 100);
  const other = new Database(join(root, DB_FILE));
  other.exec("BEGIN IMMEDIATE");
  const write = vi.fn();
  await expect(index.inTurn(write)).rejects.toThrow("database is locked");
  expect(write).not.toHaveBeenCalled();
  other.close();
  index.close();
  rmSync(root, { recursive: true, force: true });
});

it("a wait for an index whose file was replaced looks at the new file, without stopping, and leaves its own waiting time", async () => {
  const root = mkdtempSync(join(tmpdir(), "pa-db-replaced-"));
  const index = openIndex(root, 1_500);
  rmSync(join(root, DB_FILE));
  openIndex(root).close();
  const other = new Database(join(root, DB_FILE));
  other.exec("BEGIN EXCLUSIVE");
  const write = index.inTurn(() => index.run((db) => db.exec("BEGIN IMMEDIATE; COMMIT")));
  setTimeout(() => other.exec("ROLLBACK"), 100);
  await write;
  expect(index.db.pragma("busy_timeout", { simple: true })).toBe(1_500);
  other.close();
  index.close();
  rmSync(root, { recursive: true, force: true });
});
