import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARCHIVE_FILE, META_FILE } from "@page-archiver/core";
import Database from "better-sqlite3";
import { indexEntry, openIndex } from "./db.ts";
import { DB_FILE, readCaptureFolder } from "./layout.ts";
import { openLibrary, type Library } from "./library.ts";
import { save, failure, fileIn, seededLibrary, removeLibrary, reopened, holdWriteLockOn } from "./library.testkit.ts";

let tmp: string;
let lib: Library;

const file = (name: string, html: string) => fileIn(tmp, name, html);
const holdWriteLock = () => holdWriteLockOn(lib);

beforeEach(async () => {
  ({ tmp, lib } = await seededLibrary());
});

afterEach(() => {
  vi.restoreAllMocks();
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

  describe.each<[string, object, RegExp]>([
    ...["byline", "site", "excerpt", "lang", "canonicalUrl", "sha256", "versionOf"].map((name): [string, object, RegExp] => [`a ${name} that is not text`, { [name]: { a: 1 } }, new RegExp(`has a ${name} that is not text`)]),
    ["a number for its site", { site: 0 }, /has a site that is not text/],
    ["a scheme no save takes", { url: "javascript:alert('s3cret')" }, /has a url that no save takes/],
    ["a user name and password in its URL", { url: "https://bob:s3cret@x.example/" }, /has a url that no save takes/],
    ["a URL that is none", { url: "s3cret" }, /has a url that no save takes/],
    ["a size past all numbers", { bytes: { archive: "HUGE" } }, /has a size that is not a number/],
  ])("given a page with %s", (_, wrong, reason) => {
    let bad: string;
    let text: string;
    beforeEach(() => {
      const page = lib.search("zanzibarite")[0]!;
      bad = lib.pathOf(page, META_FILE);
      text = JSON.stringify({ ...(JSON.parse(readFileSync(bad, "utf8")) as object), ...wrong }).replace('"HUGE"', "1e999");
      writeFileSync(bad, text);
    });

    it("skips that one folder, and says why without the URL", () => {
      const report = lib.reindex();
      expect(report).toEqual({ indexed: 2, skipped: [{ dir: expect.stringContaining("kelp-in-winter") as string, reason: expect.stringMatching(reason) as string }] });
      expect(report.skipped[0]!.reason).not.toContain("s3cret");
      expect(lib.list()).toHaveLength(2);
      expect(readFileSync(bad, "utf8")).toBe(text);
    });

    it("tags and deletes it while it is still listed", () => {
      const page = lib.search("zanzibarite")[0]!;
      expect(lib.tag(page.id, ["late"]).tags).toContain("late");
      lib.remove(page.id);
      expect(existsSync(bad)).toBe(false);
      expect(lib.list()).toHaveLength(2);
    });

    it("lists the others when an open builds the index", () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      lib.close();
      rmSync(join(lib.root, DB_FILE));
      lib = openLibrary(lib.root);
      expect(lib.list()).toHaveLength(2);
      expect(readFileSync(bad, "utf8")).toBe(text);
    });
  });

  it("does not quote a meta.json that is not JSON", () => {
    writeFileSync(lib.pathOf(lib.list()[0]!, META_FILE), "s3cret");
    expect(lib.reindex().skipped[0]!.reason).toMatch(/^meta\.json is not valid JSON; /);
  });
});

describe("folders left out when an open builds the index", () => {
  const warned = () => vi.mocked(console.warn).mock.calls;
  const spoil = (word: string) => writeFileSync(lib.pathOf(lib.search(word)[0]!, META_FILE), "{");
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it.each<[string, () => void]>([
    ["when the index is gone", () => rmSync(join(lib.root, DB_FILE))],
    ["when it is of another version", () => {
      const db = new Database(join(lib.root, DB_FILE));
      db.pragma("user_version = 1");
      db.close();
    }],
  ])("are counted in one warning %s, and not again", (_, prepare) => {
    spoil("zanzibarite");
    spoil("ledger");
    lib.close();
    prepare();
    lib = openLibrary(lib.root);
    lib.list();
    expect(warned()).toEqual([[`2 folders were left out when the index of ${lib.root} was built: run pa reindex, which names each one and says why`]]);
    expect(console.log).not.toHaveBeenCalled();
    lib.close();
    lib = openLibrary(lib.root);
    expect(warned()).toHaveLength(1);
  });

  it("are counted when an open library builds it", () => {
    spoil("zanzibarite");
    rmSync(join(lib.root, DB_FILE));
    expect(lib.list()).toHaveLength(2);
    expect(warned()).toEqual([[expect.stringMatching(/^1 folder was left out /)]]);
    const other = openLibrary(lib.root);
    other.reindex();
    other.close();
    expect(lib.list()).toHaveLength(2);
    const copy = join(tmp, "copy.db");
    cpSync(join(lib.root, DB_FILE), copy);
    renameSync(copy, join(lib.root, DB_FILE));
    expect(lib.list()).toHaveLength(2);
    expect(warned(), "an index that another process replaced").toHaveLength(1);
  });

  it("do not stop an open that finds the new index locked when it counts them", () => {
    spoil("zanzibarite");
    lib.close();
    rmSync(join(lib.root, DB_FILE));
    const prepare = Database.prototype.prepare;
    let other: Database.Database | undefined;
    let waits: unknown;
    vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql: string) {
      if (sql === "SELECT dir FROM pages" && !other) {
        waits = this.pragma("busy_timeout", { simple: true });
        other = new Database(join(lib.root, DB_FILE));
        other.exec("BEGIN EXCLUSIVE");
      }
      return prepare.call(this, sql) as ReturnType<typeof prepare>;
    });
    lib = openLibrary(lib.root, { busyTimeoutMs: 5000 });
    expect(other).toBeDefined();
    expect(waits).toBe(0);
    other!.close();
    expect(warned()).toEqual([[expect.stringMatching(/^1 folder was left out /)]]);
  });

  const builtByAProcessThatDied = () => {
    lib.close();
    rmSync(join(lib.root, DB_FILE));
    openIndex(lib.root).close();
  };
  const reopen = () => (lib = reopened(lib));

  it("are counted by the next open when the process that built the index died before it said so", () => {
    spoil("zanzibarite");
    builtByAProcessThatDied();
    mkdirSync(join(lib.root, "2026/08/put-there-later-aaaaaaaaaaaa"), { recursive: true });
    reopen();
    reopen();
    expect(warned()).toEqual([[expect.stringMatching(/^at least 1 folder was left out /)]]);
  });

  it("are counted again a day later, until none of them is left out", () => {
    const at = vi.spyOn(Date, "now");
    const start = Date.parse("2026-09-01T00:00:00Z");
    const hours = (n: number) => at.mockReturnValue(start + n * 3_600_000);
    hours(0);
    const kelp = lib.pathOf(lib.search("zanzibarite")[0]!, META_FILE);
    const intact = readFileSync(kelp);
    spoil("zanzibarite");
    spoil("ledger");
    builtByAProcessThatDied();
    reopen();
    hours(23);
    reopen();
    expect(warned()).toHaveLength(1);
    rmSync(dirname(lib.pathOf(lib.list()[0]!)), { recursive: true });
    writeFileSync(kelp, intact);
    lib.reindex();
    hours(46.99);
    reopen();
    expect(warned(), "a day after the report of a reindex, not of the last warning").toHaveLength(1);
    for (const day of [47, 71]) {
      hours(day);
      reopen();
    }
    const again = [expect.stringMatching(/^1 folder was left out /)];
    expect(warned().slice(1)).toEqual([again, again]);
    rmSync(join(kelp, "../../../07"), { recursive: true });
    hours(20);
    reopen();
    expect(lib.db.prepare("SELECT * FROM pages_left_out").all(), "looked at again though the clock was set back").toEqual([]);
    expect(warned()).toHaveLength(3);
  });

  it("are left to the report when that open is for a reindex", () => {
    spoil("zanzibarite");
    lib.close();
    rmSync(join(lib.root, DB_FILE));
    lib = openLibrary(lib.root, { settleOnOpen: false });
    expect(lib.reindex().skipped).toHaveLength(1);
    lib.list();
    expect(warned()).toEqual([]);
  });

  it("are not counted while a save is still writing them", () => {
    const dir = "2026/08/half-done-aaaaaaaaaaaa";
    mkdirSync(join(lib.root, dir), { recursive: true });
    writeFileSync(join(lib.root, `.saving-aaaaaaaaaaaa-${process.pid}`), dir);
    lib.close();
    rmSync(join(lib.root, DB_FILE));
    lib = openLibrary(lib.root);
    expect(warned()).toEqual([]);
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    renameSync(join(lib.root, `.saving-aaaaaaaaaaaa-${process.pid}`), join(lib.root, `.saving-aaaaaaaaaaaa-${dead}`));
    reopen();
    expect(warned(), "once that save was killed").toEqual([[expect.stringMatching(/^1 folder was left out /)]]);
  });

  const whenTheRowsAreRead = (run: () => void, justBefore = () => {}) => {
    const prepare = Database.prototype.prepare;
    let ran = false;
    vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql: string) {
      const statement = prepare.call(this, sql) as ReturnType<typeof prepare>;
      if (ran || sql !== "SELECT dir FROM pages") return statement;
      ran = true;
      justBefore();
      const rows = statement.pluck().all();
      run();
      return { pluck: () => ({ all: () => rows }) } as unknown as typeof statement;
    });
  };

  it.each([
    ["none", true, []],
    ["one", false, [[expect.stringMatching(/^1 folder was left out /)]]],
  ])("are said by the next open when another process builds the index while this one finds %s", (_, repaired, first) => {
    const left = lib.pathOf(lib.search("zanzibarite")[0]!, META_FILE);
    const later = lib.pathOf(lib.search("ledger")[0]!, META_FILE);
    writeFileSync(left, "{");
    builtByAProcessThatDied();
    if (repaired) rmSync(dirname(left), { recursive: true });
    whenTheRowsAreRead(() => {
      writeFileSync(later, "{");
      const other = new Database(join(lib.root, DB_FILE));
      other.pragma("user_version = 1");
      other.close();
      openIndex(lib.root).close();
    });
    reopen();
    expect(warned()).toEqual(first);
    reopen();
    expect(warned().slice(first.length)).toEqual([[expect.stringMatching(repaired ? /^1 folder was left out / : /^2 folders were left out /)]]);
  });

  it.each([
    ["delete", []],
    ["wal", [2]],
  ])("are read so that another process cannot store its own count unseen, with journal mode %s", (mode, kept) => {
    const left = lib.pathOf(lib.search("zanzibarite")[0]!, META_FILE);
    writeFileSync(left, "{");
    builtByAProcessThatDied();
    rmSync(dirname(left), { recursive: true });
    const other = new Database(join(lib.root, DB_FILE), { timeout: 0 });
    other.pragma(`journal_mode = ${mode}`);
    const stored: number[] = [];
    const { pragma } = Database.prototype;
    vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, source, options) {
      if (source === "main.data_version" && !stored.length) {
        try {
          stored.push(other.prepare("UPDATE pages_left_out SET folders = 2").run().changes);
        } catch {
          stored.push(0);
        }
      }
      return pragma.call(this, source, options);
    });
    reopen();
    expect(stored).toEqual([kept.length]);
    expect(other.prepare("SELECT folders FROM pages_left_out").pluck().all()).toEqual(kept);
    other.close();
  });

  it("are not mixed up with a page that is deleted, or a save that starts, ends or fails, while they are counted", () => {
    const left = lib.search("zanzibarite")[0]!;
    const folder = dirname(lib.pathOf(left, META_FILE));
    const { dir: listed } = lib.search("ledger")[0]!;
    writeFileSync(join(folder, META_FILE), "{");
    builtByAProcessThatDied();
    rmSync(folder, { recursive: true });
    let started = 0;
    const start = () => {
      const id = String(++started).padStart(12, "a");
      const dir = `2026/08/saved-${id}`;
      const mark = join(lib.root, `.saving-${id}-${process.pid}`);
      writeFileSync(mark, dir);
      mkdirSync(join(lib.root, dir), { recursive: true });
      return { mark, folder: join(lib.root, dir) };
    };
    const ends = start().mark;
    let fails = start();
    const deleteListed = () => {
      const other = new Database(join(lib.root, DB_FILE));
      other.prepare("DELETE FROM pages WHERE dir = ?").run(listed);
      other.close();
      rmSync(join(lib.root, listed), { recursive: true });
    };
    const kill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      rmSync(fails.folder, { recursive: true });
      rmSync(fails.mark);
      fails = start();
      return kill(pid, signal);
    });
    whenTheRowsAreRead(() => rmSync(ends), deleteListed);
    reopen();
    expect(existsSync(ends)).toBe(false);
    expect(started).toBeGreaterThan(2);
    expect(warned()).toEqual([]);
  });

  const onADisk = (part: string) => {
    const link = join(lib.root, part);
    const disk = join(tmp, "disk");
    const away = join(tmp, "away");
    renameSync(link, disk);
    symlinkSync(disk, link);
    return { link, unmount: () => renameSync(disk, away), mount: () => renameSync(away, disk) };
  };
  const kept = () => lib.db.prepare("SELECT folders FROM pages_left_out").pluck().all();
  const kelpFolder = () => lib.search("zanzibarite")[0]!.dir;

  const later = (days: number) => vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-01T00:00:00Z") + days * 25 * 3_600_000);
  const cannotBeReached = (dir: string) => [expect.stringContaining(`${dir} in ${lib.root} cannot be reached`)];

  it.each<[string, () => string, boolean]>([
    ["year", () => "2026", true],
    ["month", () => "2026/05", false],
    ["page", kelpFolder, false],
  ])("are said once the disk their linked %s folder is on is back, and forgotten when the link is gone", (_, part, holdsListed) => {
    later(0);
    const dir = part();
    const disk = onADisk(dir);
    spoil("zanzibarite");
    builtByAProcessThatDied();
    disk.unmount();
    reopen();
    const away = holdsListed ? [] : [cannotBeReached(dir)];
    expect(warned()).toEqual(away);
    disk.mount();
    later(1);
    reopen();
    expect(warned().slice(away.length)).toEqual([[expect.stringMatching(/^1 folder was left out /)]]);
    unlinkSync(disk.link);
    writeFileSync(join(lib.root, "1999"), "a file, not a year");
    mkdirSync(join(lib.root, "2025/01"), { recursive: true });
    for (const stray of ["notes", "2025/notes", "2025/01/.#lock"]) symlinkSync("nowhere", join(lib.root, stray));
    later(2);
    reopen();
    expect(kept()).toEqual([]);
    expect(warned()).toHaveLength(away.length + 1);
  });

  it("are said without the ones on a disk that is away, and with them once it is back", () => {
    const disk = onADisk("2026/05");
    spoil("zanzibarite");
    spoil("ledger");
    builtByAProcessThatDied();
    disk.unmount();
    reopen();
    expect(warned()).toEqual([[expect.stringMatching(/^1 folder was left out /)], cannotBeReached("2026/05")]);
    disk.mount();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 3_600_000);
    reopen();
    expect(warned().slice(2)).toEqual([[expect.stringMatching(/^2 folders were left out /)]]);
  });

  it.each([
    ["goes away", false],
    ["comes back", true],
  ])("are kept when their disk %s while they are counted", (_, isAway) => {
    const { unmount, mount } = onADisk("2026/05");
    spoil("zanzibarite");
    builtByAProcessThatDied();
    if (isAway) unmount();
    whenTheRowsAreRead(() => {}, isAway ? mount : unmount);
    reopen();
    expect(warned()).toEqual([]);
    expect(kept()).toEqual([1]);
  });

  it.each([
    ["clears what is left of the old index", "exec", "DETACH beside"],
    ["gets its report ready", "prepare", "SELECT count(*) FROM pages"],
  ] as const)("are said by the next open when another process builds the index while a reindex %s", (_, method, step) => {
    spoil("zanzibarite");
    const later = lib.pathOf(lib.search("ledger")[0]!, META_FILE);
    const original = Database.prototype[method] as (sql: string) => never;
    const pragma = Database.prototype.pragma;
    let isDue = false;
    let built = false;
    vi.spyOn(Database.prototype, method).mockImplementation(function (this: Database.Database, sql: string) {
      isDue ||= sql === step;
      return original.call(this, sql);
    });
    vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, sql, options) {
      if (isDue && !built && !this.inTransaction) {
        built = true;
        writeFileSync(later, "{");
        const other = new Database(join(lib.root, DB_FILE));
        other.pragma("user_version = 1");
        other.close();
        openIndex(lib.root).close();
      }
      return pragma.call(this, sql, options);
    });
    expect(lib.reindex().skipped.map(({ dir }) => dir)).toEqual([expect.stringContaining("kelp")]);
    expect(built).toBe(true);
    reopen();
    expect(warned()).toEqual([[expect.stringMatching(/^2 folders were left out /)]]);
  });

  it("are said by the next open when a reindex stopped before its report was ready", () => {
    spoil("zanzibarite");
    const prepare = Database.prototype.prepare;
    const stopped = vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql: string) {
      if (sql === "SELECT count(*) FROM pages") throw new Error("stopped here");
      return prepare.call(this, sql) as ReturnType<typeof prepare>;
    });
    expect(() => lib.reindex()).toThrow("stopped here");
    stopped.mockRestore();
    reopen();
    expect(warned()).toEqual([[expect.stringMatching(/^1 folder was left out /)]]);
  });
});

describe("the index file", () => {
  it("is rebuilt when it is damaged, or of another schema version", () => {
    const pages = lib.list();
    lib.close();
    writeFileSync(join(lib.root, DB_FILE), readFileSync(join(lib.root, DB_FILE)).fill(0x5a, 100));
    lib = openLibrary(lib.root);
    expect(lib.list()).toEqual(pages);
    lib.db.pragma("user_version = 1");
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
