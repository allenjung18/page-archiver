import fs, { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARCHIVE_FILE, importHtml, META_FILE, MHTML_FILE, newPageId, PDF_FILE, PNG_FILE, READER_FILE } from "@page-archiver/core";
import Database from "better-sqlite3";
import { rebuildIndex, removeIndexed } from "./db.ts";
import { DB_FILE, listCaptureFolders } from "./layout.ts";
import { openLibrary, type Library } from "./library.ts";
import type { PageRecord } from "./search.ts";
import { URL_, DEAD, page, newLibrary, removeLibrary, reopened, hiddenIn, atPidCheck, whenLookingForACopyIn } from "./saving.testkit.ts";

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
const whenLookingForACopy = (use: () => void) => whenLookingForACopyIn(lib, use);

describe("a save of a page the library holds, listed after it was cut off", () => {
  const dated = (day: string, body: string) => page(body).replace("2026-05-01", day);
  const metaIn = (saved: { dir: string }) => JSON.parse(readFileSync(join(root, saved.dir, META_FILE), "utf8")) as { id: string; tags: string[]; versionOf?: string; bytes: object };
  const settles: Array<[string, () => void]> = [
    ["the next open", () => reopen()],
    ["a reindex", () => void lib.reindex()],
    ["an index built again", () => {
      lib.close();
      rmSync(join(root, DB_FILE));
      reopen();
    }],
  ];
  const STAGED = `${META_FILE}.tmp-5`;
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
  const settleWithoutErase = () => {
    const erase = fs.rmSync;
    let erased = 0;
    fs.rmSync = (path, options) => {
      if (/\.saving-|\.tmp-5$/.test(String(path)) && ++erased > 1) throw new Error("stopped here");
      erase(path, options);
    };
    syncBuiltinESMExports();
    try {
      reopen();
    } finally {
      fs.rmSync = erase;
      syncBuiltinESMExports();
    }
    expect(erased).toBeGreaterThan(1);
  };
  const settleWithoutMove = (target: string) => {
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (String(to).startsWith(join(root, target))) throw new Error("stopped here");
      rename(from, to);
    };
    syncBuiltinESMExports();
    try {
      reopen();
    } finally {
      fs.renameSync = rename;
      syncBuiltinESMExports();
    }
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

  it("gives its own tags to the page it is a copy of when only the index still has them there", async () => {
    lib.tag(v1.id, ["new"]);
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    lib.db.exec("CREATE TRIGGER no_tags BEFORE UPDATE OF tags ON pages BEGIN SELECT RAISE(ABORT, 'no room'); END");
    expect(() => lib.tag(v1.id, [], ["sea", "new"])).toThrow("tags saved, but not indexed");
    lib.db.exec("DROP TRIGGER no_tags");
    expect({ meta: metaIn(v1).tags, index: lib.get(v1.id).tags }).toEqual({ meta: [], index: ["sea", "new"] });
    reopen();
    expect({ meta: metaIn(v1).tags, index: lib.get(v1.id).tags }).toEqual({ meta: ["new"], index: ["new"] });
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

  it("gives the page it is a copy of only what it had not given before, when a tag was put on it since", async () => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    settleWithoutCommit();
    lib.tag(v1.id, [], ["new"]);
    writeFileSync(join(root, v2.dir, META_FILE), JSON.stringify({ ...metaIn(v2), tags: [...metaIn(v2).tags, "late"] }));
    reopen();
    expect(lib.list({ allVersions: true }).map(({ id, tags }) => ({ id, tags }))).toEqual([{ id: v1.id, tags: ["sea", "late"] }]);
  });

  it.each([
    ["was given its tag", []],
    ["had its tag already", ["new"]],
  ])("does not give a tag again that was taken off, when the page it is a copy of %s and the next settling is cut off too", async (_, had) => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    lib.tag(v1.id, had, []);
    settleWithoutCommit();
    lib.tag(v1.id, [], ["new"]);
    writeFileSync(join(root, v2.dir, META_FILE), JSON.stringify({ ...metaIn(v2), tags: [...metaIn(v2).tags, "late"] }));
    settleWithoutMove(join(v1.dir, META_FILE));
    settleWithoutMove(join(v1.dir, META_FILE));
    reopen();
    expect(lib.list({ allVersions: true }).map(({ id, tags }) => ({ id, tags }))).toEqual([{ id: v1.id, tags: ["sea", "late"] }]);
    expect(readdirSync(join(root, v1.dir)).filter((name) => name.includes(".tmp-"))).toEqual([]);
  });

  it("gives its tags again when the page it gave them to was deleted and saved anew", async () => {
    await recapture(["new"], "2026-05-01", undefined, page());
    settleWithoutCommit();
    lib.remove(v1.id);
    const anew = await lib.add(importHtml(page(), { tags: ["anew"] }));
    reopen();
    expect(lib.list({ allVersions: true }).map(({ id, tags }) => ({ id, tags }))).toEqual([{ id: anew.id, tags: ["anew", "new"] }]);
  });

  it.each([
    ["its tags", { tags: 1 }],
    ["the tags it was giving", { tags: [], due: { tags: 1, staged: "meta.json.tmp-1" } }],
    ["its temporary name", { tags: [], due: { tags: ["new"], staged: "../meta.json.tmp-1" } }],
  ])("gives its tags when what its mark says it gave cannot be read: %s", async (_, given) => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    const began = JSON.parse(readFileSync(`${v2.mark}.json`, "utf8")) as object;
    writeFileSync(`${v2.mark}.json`, JSON.stringify({ ...began, given: { to: v1.id, ...given } }));
    reopen();
    expect(lib.list({ allVersions: true }).map(({ id, tags }) => ({ id, tags }))).toEqual([{ id: v1.id, tags: ["sea", "new"] }]);
  });

  it.each(["../meta.json.tmp-1", 1])("goes by the tags of its meta.json when its mark gives no temporary name that can be used: %s", async (staged) => {
    const v2 = await recapture();
    settleWithoutMove(join(v2.dir, META_FILE));
    const began = JSON.parse(readFileSync(`${v2.mark}.json`, "utf8")) as { next: object };
    writeFileSync(`${v2.mark}.json`, JSON.stringify({ ...began, next: { ...began.next, staged } }));
    reopen();
    expect(lib.get(v2.id).tags).toEqual(["sea", "new"]);
  });

  it("leaves no temporary file in its folder when its meta.json could not be written twice", async () => {
    const v2 = await recapture();
    settleWithoutMove(join(v2.dir, META_FILE));
    settleWithoutMove(join(v2.dir, META_FILE));
    reopen();
    expect(lib.get(v2.id).tags).toEqual(["sea", "new"]);
    expect(readdirSync(join(root, v2.dir)).filter((name) => name.includes(".tmp-"))).toEqual([]);
  });

  it("leaves no temporary file with the page it is a copy of when the tag it was giving was taken off it", async () => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    settleWithoutMove(join(v1.dir, META_FILE));
    writeFileSync(join(root, v2.dir, META_FILE), JSON.stringify({ ...metaIn(v2), tags: [] }));
    reopen();
    expect(lib.list({ allVersions: true }).map(({ id, tags }) => ({ id, tags }))).toEqual([{ id: v1.id, tags: ["sea"] }]);
    expect(readdirSync(join(root, v1.dir)).filter((name) => name.includes(".tmp-"))).toEqual([]);
  });

  it("leaves the page it is a copy of with the tags of its meta.json in the index, when cut off as its folder is dropped", async () => {
    await recapture(["new"], "2026-05-01", undefined, page());
    settleWithoutCommit();
    const index = new Database(join(root, DB_FILE));
    index.prepare("UPDATE pages SET tags = ? WHERE id = ?").run(JSON.stringify(["sea"]), v1.id);
    index.close();
    settleWithoutMove(".deleted-");
    expect(lib.get(v1.id).tags).toEqual(["sea", "new"]);
  });

  it("leaves no temporary file in its folder when its mark cannot be written", async () => {
    const v2 = await recapture();
    const inTheWay = `${v2.mark}.json.tmp-${process.pid}`;
    mkdirSync(inTheWay);
    reopen();
    expect(readdirSync(join(root, v2.dir)).filter((name) => name.includes(".tmp-"))).toEqual([]);
    rmSync(inTheWay, { recursive: true });
    reopen();
    expect(lib.get(v2.id).tags).toEqual(["sea", "new"]);
  });

  it.each([
    ["gone", null, []],
    ["still running, and is left the mark that says which tags were given", process.ppid, [expect.stringMatching(/^\.saving-.*\.json$/)]],
  ])("keeps its folder and its tags while the page it is a copy of cannot be tagged: its process is %s", async (_, pid, left) => {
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
    expect(hidden()).toEqual(left);
  });

  it("is listed with no mark left when it is no copy, though its process is still running", async () => {
    const v2 = await recapture(["new"], "2026-05-01");
    for (const name of hidden()) renameSync(join(root, name), join(root, name.replace(/-\d+(?=$|\.json$)/, `-${process.ppid}`)));
    reopen();
    expect(lib.get(v2.id).tags).toEqual(["sea", "new"]);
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

  it.each([
    ["lacks its screenshot", () => {}],
    ["has an empty screenshot, as its meta.json says", () => {
      writeFileSync(join(root, v1.dir, PNG_FILE), "");
      writeFileSync(join(root, v1.dir, META_FILE), JSON.stringify({ ...metaIn(v1), bytes: { ...metaIn(v1).bytes, png: 0 } }));
    }],
    ["has a folder of that name", () => mkdirSync(join(root, v1.dir, PNG_FILE))],
  ])("is listed, and keeps its files, when the page it is a copy of %s", async (_, change) => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    writeFileSync(join(root, v2.dir, PNG_FILE), "a picture");
    change();
    reopen();
    expect(lib.list({ allVersions: true }).map(({ id }) => id).sort()).toEqual([v1.id, v2.id].sort());
    expect(readFileSync(join(root, v2.dir, PNG_FILE), "utf8")).toBe("a picture");
  });

  it.each([PNG_FILE, PDF_FILE, MHTML_FILE, READER_FILE])("is listed, and keeps its files, when %s of the page it is a copy of is empty", async (name) => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    writeFileSync(join(root, v2.dir, name), "whole");
    writeFileSync(join(root, v1.dir, name), "");
    reopen();
    expect(lib.list({ allVersions: true }).map(({ id }) => id).sort()).toEqual([v1.id, v2.id].sort());
    expect(readFileSync(join(root, v2.dir, name), "utf8")).toBe("whole");
  });

  it("gives the page it is a copy of none of the tags it took from the one before it when it was cut off as it was listed", async () => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    const began = JSON.parse(readFileSync(`${v2.mark}.json`, "utf8")) as object;
    const next = { had: ["sea", "late", "new"], own: ["new"], lost: [] };
    writeFileSync(`${v2.mark}.json`, JSON.stringify({ ...began, next }));
    writeFileSync(join(root, v2.dir, META_FILE), JSON.stringify({ ...metaIn(v2), tags: next.had }));
    reopen();
    expect(lib.list({ allVersions: true }).map(({ id, tags }) => ({ id, tags }))).toEqual([{ id: v1.id, tags: ["sea", "new"] }]);
  });

  it("does not bring back a tag removed since when it was cut off twice as it was listed", async () => {
    const v2 = await recapture();
    lib.tag(v1.id, ["late"]);
    const began = JSON.parse(readFileSync(`${v2.mark}.json`, "utf8")) as object;
    const next = { had: ["sea", "late", "new"], own: ["new"], lost: [] };
    writeFileSync(`${v2.mark}.json`, JSON.stringify({ ...began, next }));
    writeFileSync(join(root, v2.dir, META_FILE), JSON.stringify({ ...metaIn(v2), tags: next.had }));
    lib.tag(v1.id, [], ["late"]);
    chmodSync(join(root, v2.dir), 0o500);
    reopen();
    chmodSync(join(root, v2.dir), 0o700);
    expect(metaIn(v2).tags).toEqual(next.had);
    reopen();
    expect(lib.get(v2.id).tags).toEqual(["sea", "new"]);
  });

  it.each<[string, (v2: { dir: string }) => Promise<{ change: object; dir: string }>]>([
    ["for the page it is no copy of any more", async () => {
      rmSync(join(root, v1.dir, ARCHIVE_FILE));
      return { change: { given: { to: v1.id, tags: [], due: { tags: ["new"], staged: STAGED } } }, dir: v1.dir };
    }],
    ["for a page before another one that it is a copy of now", async () => {
      rmSync(join(root, v1.dir, ARCHIVE_FILE));
      await lib.importHtml(page());
      return { change: { given: { to: v1.id, tags: [], due: { tags: ["new"], staged: STAGED } } }, dir: v1.dir };
    }],
    ["for itself, when the page it began from is not in the index", async (v2) => {
      removeIndexed(lib.db, v1.id);
      rmSync(join(root, v1.dir, ARCHIVE_FILE));
      return { change: { next: { had: ["sea"], own: [], lost: [], staged: STAGED } }, dir: v2.dir };
    }],
  ])("leaves no meta.json that a cut-off settle wrote %s", async (_, prepare) => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    const left = takeMarks();
    const { change, dir } = await prepare(v2);
    left();
    writeFileSync(`${v2.mark}.json`, JSON.stringify({ ...(JSON.parse(readFileSync(`${v2.mark}.json`, "utf8")) as object), ...change }));
    writeFileSync(join(root, dir, STAGED), "{}");
    reopen();
    expect(hidden()).toEqual([]);
    expect(existsSync(join(root, dir, META_FILE))).toBe(true);
    expect(existsSync(join(root, dir, STAGED))).toBe(false);
  });

  it("leaves a file outside the library's own folders, though the index places there the page it was giving its tags to", async () => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    const outside = join(root, "2026/outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, STAGED), "{}");
    writeFileSync(`${v2.mark}.json`, JSON.stringify({ ...(JSON.parse(readFileSync(`${v2.mark}.json`, "utf8")) as object), given: { to: v1.id, tags: [], due: { tags: ["new"], staged: STAGED } } }));
    lib.db.prepare("UPDATE pages SET dir = '2026/outside' WHERE id = ?").run(v1.id);
    reopen();
    expect(hidden()).toEqual([]);
    expect(existsSync(join(outside, STAGED))).toBe(true);
  });

  it("keeps its tag when it is stopped while its unfinished files are erased, and is a copy again later", async () => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    writeFileSync(`${v2.mark}.json`, JSON.stringify({ ...(JSON.parse(readFileSync(`${v2.mark}.json`, "utf8")) as object), given: { to: v1.id, tags: [], due: { tags: ["new"], staged: STAGED } } }));
    writeFileSync(join(root, v1.dir, STAGED), "{}");
    const archive = join(root, v1.dir, ARCHIVE_FILE);
    renameSync(archive, `${archive}.away`);
    settleWithoutErase();
    renameSync(`${archive}.away`, archive);
    reopen();
    expect(lib.list({ allVersions: true }).flatMap(({ tags }) => tags)).toContain("new");
  });

  it("is dropped as a copy when the page's folder lacks only its unfinished files, and an empty note is in both", async () => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    for (const { dir } of [v1, v2]) writeFileSync(join(root, dir, "note.txt"), "");
    writeFileSync(join(root, v2.dir, ".DS_Store"), "");
    writeFileSync(join(root, v2.dir, `${META_FILE}.tmp-${DEAD}`), "{");
    reopen();
    expect(listCaptureFolders(root)).toEqual([v1.dir]);
  });

  it.each([
    ["is empty", ""],
    ["is cut short", page().slice(0, -20)],
  ])("is listed, and keeps its files, when the archive of the page it is a copy of %s", async (_, text) => {
    const v2 = await recapture(["new"], "2026-05-01", undefined, page());
    writeFileSync(join(root, v1.dir, ARCHIVE_FILE), text);
    reopen();
    expect(lib.list({ allVersions: true }).map(({ id }) => id).sort()).toEqual([v1.id, v2.id].sort());
    expect(existsSync(join(root, v2.dir, ARCHIVE_FILE))).toBe(true);
  });

  it.each([
    ["is dropped as a copy of a page whose archive has text", "text", 1],
    ["is listed beside a page whose archive is empty", "", 2],
  ])("%s when that page's meta.json gives no sizes", async (_, text, folders) => {
    await recapture(["new"], "2026-05-01", undefined, page());
    writeFileSync(join(root, v1.dir, ARCHIVE_FILE), text);
    writeFileSync(join(root, v1.dir, META_FILE), JSON.stringify({ ...metaIn(v1), bytes: undefined }));
    reopen();
    expect(listCaptureFolders(root)).toHaveLength(folders);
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
