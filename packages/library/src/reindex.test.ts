import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ARCHIVE_FILE, META_FILE } from "@page-archiver/core";
import Database from "better-sqlite3";
import { indexEntry } from "./db.ts";
import { DB_FILE, readCaptureFolder } from "./layout.ts";
import { openLibrary, type Library } from "./library.ts";
import { save, failure, fileIn, seededLibrary, removeLibrary, holdWriteLockOn } from "./library.testkit.ts";

let tmp: string;
let lib: Library;

const file = (name: string, html: string) => fileIn(tmp, name, html);
const holdWriteLock = () => holdWriteLockOn(lib);

beforeEach(async () => {
  ({ tmp, lib } = await seededLibrary());
});

afterEach(() => {
  removeLibrary(lib, tmp);
});

describe("reindex", () => {
  it("rebuilds the same index from the folders after library.db is deleted", async () => {
    const queries = ["zanzibarite", "the", "bell OR tides", "sea"];
    const before = { list: lib.list({ allVersions: true }), hits: queries.map((q) => lib.search(q)) };
    lib.close();
    rmSync(join(lib.root, DB_FILE));
    lib = openLibrary(lib.root);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect({ list: lib.list({ allVersions: true }), hits: queries.map((q) => lib.search(q)) }).toEqual(before);
    expect(before.hits[0]).toHaveLength(1);
  });

  it("never reads a folder outside the library's own, though the index names it", () => {
    const page = lib.search("zanzibarite")[0]!;
    renameSync(lib.pathOf(page, ""), join(tmp, "outside"));
    lib.db.prepare("UPDATE pages SET dir = '../outside' WHERE id = ?").run(page.id);
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
    expect(lib.list().map(({ id }) => id)).not.toContain(page.id);
  });

  it("builds a missing index on open", () => {
    const pages = lib.list();
    lib.close();
    rmSync(join(lib.root, DB_FILE));
    lib = openLibrary(lib.root);
    expect(existsSync(join(lib.root, DB_FILE))).toBe(true);
    expect(lib.list()).toEqual(pages);
  });

  it("keeps a page whose saved date is past the year 9999, filed under the file's own time", async () => {
    const far = file("far.html", save({ url: "https://far.example/p", title: "Far Future", body: "A vellichor ledger.", savedAt: "Sat Jan 01 10000 00:00:00 GMT+0000" }));
    utimesSync(far, new Date("2019-02-03T04:05:06Z"), new Date("2019-02-03T04:05:06Z"));
    const page = await lib.importFile(far);
    lib.reindex();
    expect(lib.list(), "pages after a reindex").toHaveLength(4);
    expect(page.capturedAt).toBe("2019-02-03T04:05:06.000Z");
    expect(page.dir).toBe(`2019/02/far-future-${page.id}`);
    expect(lib.search("vellichor").map((p) => p.id)).toEqual([page.id]);
  });

  it("passes over unfinished and broken folders, and says which", () => {
    mkdirSync(join(lib.root, "2026/08/half-done-aaaaaaaaaaaa"), { recursive: true });
    writeFileSync(join(lib.root, "2026/08/half-done-aaaaaaaaaaaa", ARCHIVE_FILE), "<p>x");
    mkdirSync(join(lib.root, "2026/08/broken-bbbbbbbbbbbb"), { recursive: true });
    writeFileSync(join(lib.root, "2026/08/broken-bbbbbbbbbbbb", META_FILE), "{ not json");
    const report = lib.reindex();
    expect(report.indexed).toBe(3);
    expect(report.skipped.map((s) => s.dir)).toEqual(["2026/08/broken-bbbbbbbbbbbb", "2026/08/half-done-aaaaaaaaaaaa"]);
    expect(report.skipped[1]!.reason).toMatch(/no meta\.json/);
  });
});

describe("the index file", () => {
  it("is rebuilt when it is damaged, or of another schema version", () => {
    const pages = lib.list();
    lib.close();
    writeFileSync(join(lib.root, DB_FILE), readFileSync(join(lib.root, DB_FILE)).fill(0x5a, 100));
    lib = openLibrary(lib.root);
    expect(lib.list()).toEqual(pages);
    lib.db.pragma("user_version = 99");
    lib.db.exec("DELETE FROM pages");
    lib.close();
    lib = openLibrary(lib.root);
    expect(lib.list()).toEqual(pages);
  });

  it("can be rebuilt while another handle has it open", async () => {
    const other = openLibrary(lib.root);
    await lib.importFile(file("new.html", save({ url: "https://x.example/n", title: "Late Arrival", body: "A quorbleflint arrives.", savedAt: "2026-08-01T00:00:00Z" })));
    expect(other.reindex().indexed).toBe(4);
    expect(lib.search("quorbleflint")).toHaveLength(1);
    expect(other.search("quorbleflint")).toHaveLength(1);
    other.close();
    const raw = new Database(join(lib.root, DB_FILE), { readonly: true });
    expect(raw.prepare("SELECT count(*) AS n FROM pages").get()).toEqual({ n: 4 });
    raw.close();
  });
});

describe("another process holding the write lock", () => {
  it("does not stop a read-only command from opening the library", () => {
    lib.close();
    const other = holdWriteLock();
    try {
      const root = lib.root;
      expect(() => (lib = openLibrary(root, { busyTimeoutMs: 200 })), "opening a current index for reading").not.toThrow();
      expect(lib.list()).toHaveLength(3);
      expect(lib.search("zanzibarite")).toHaveLength(1);
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
  }, 30_000);

  it("makes an index write wait out a write lock another process holds, not fail at once", async () => {
    const page = lib.list()[0]!;
    const entry = readCaptureFolder(lib.root, page.dir);
    const driver = createRequire(import.meta.url).resolve("better-sqlite3");
    const hold = `const D = require(${JSON.stringify(driver)}); const db = new D(process.argv[1]); db.exec("BEGIN IMMEDIATE"); console.log("held"); setTimeout(() => { db.exec("COMMIT"); db.close(); }, 500);`;
    const holder = spawn(process.execPath, ["-e", hold, join(lib.root, DB_FILE)], { stdio: ["ignore", "pipe", "inherit"] });
    const exited = new Promise((done) => holder.on("exit", done));
    await new Promise<void>((held, failed) => {
      holder.stdout.on("data", (chunk: Buffer) => chunk.toString().includes("held") && held());
      holder.on("exit", () => failed(new Error("the lock holder exited before it held the lock")));
    });
    try {
      const started = Date.now();
      expect(() => indexEntry(lib.db, entry), "an index write while another process writes").not.toThrow();
      expect(Date.now() - started, "waited for the other process's commit").toBeGreaterThanOrEqual(250);
    } finally {
      holder.kill();
      await exited;
    }
    expect(lib.get(page.id).title).toBe(page.title);
  }, 30_000);

  it("makes a save that cannot be indexed say where it was saved and how to index it", async () => {
    lib.close();
    lib = openLibrary(lib.root, { busyTimeoutMs: 200 });
    const other = holdWriteLock();
    try {
      const html = save({ url: "https://x.example/late", title: "Locked Out", body: "A plinthwort waits.", savedAt: "2026-08-02T00:00:00Z" });
      await expect(lib.importHtml(html)).rejects.toThrow(failure("saved-unlisted", /^saved to 2026\/08\/locked-out-[0-9a-z]{12}, but not indexed \(database is locked\): pa reindex adds it$/));
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    expect(lib.reindex().indexed).toBe(4);
    expect(lib.search("plinthwort")).toHaveLength(1);
  }, 30_000);
});
