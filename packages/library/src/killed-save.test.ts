import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importHtml, META_FILE } from "@page-archiver/core";
import Database from "better-sqlite3";
import type { Job, Stop } from "../../../test/killed-save/child.ts";
import { rebuildIndex } from "./db.ts";
import { AlreadySavedError, DB_FILE, openLibrary, type Library, type PageRecord } from "./index.ts";

const CHILD = fileURLToPath(new URL("../../../test/killed-save/child.ts", import.meta.url));
const URL_ = "https://blog.example/kelp";
const page = (day: string, body: string) => `<!DOCTYPE html><html lang="en"><!--
 Page saved with SingleFile
 url: ${URL_}
 saved date: ${day}T08:30:00Z
--><head><meta charset="utf-8"><title>Kelp in Winter</title></head><body><article><h1>Kelp in Winter</h1><p>${body}</p></article></body></html>`;
const HTML = page("2026-06-01", "The zanzibarite shelf is where the urchins gather.");

const MARK = "/\\.saving-[0-9a-z]{12}-\\d+$";
const TAGS_MARK = "/\\.saving-[0-9a-z]{12}-\\d+\\.json$";
const META = "/meta\\.json$";
const MARK_WRITTEN: Stop = { when: "after", call: "write", path: MARK };
const FILES_IN_PLACE: Stop = { when: "after", call: "move", path: META };
const META_REWRITTEN: Stop = { when: "after", call: "move", path: META, nth: 2 };
const TAGS_MARK_WRITTEN: Stop = { when: "after", call: "move", path: TAGS_MARK };
const TAGS_MARK_SETTLED: Stop = { ...TAGS_MARK_WRITTEN, nth: 2 };
const META_NOT_REWRITTEN: Stop = { ...META_REWRITTEN, when: "before" };
const LISTED: Stop = { when: "before", call: "erase", path: TAGS_MARK };
const TAGS_MARK_ERASED: Stop = { when: "after", call: "erase", path: TAGS_MARK };
const MARKS_ERASED: Stop = { when: "after", call: "erase", path: MARK };

let root: string;
let lib: Library;
let child: ChildProcess | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pa-killed-"));
  lib = openLibrary(root);
});

afterEach(async () => {
  await kill();
  lib.close();
  rmSync(root, { recursive: true, force: true });
});

async function kill(): Promise<NodeJS.Signals | null> {
  const killed = child;
  child = undefined;
  if (!killed) return null;
  if (killed.exitCode === null && killed.signalCode === null) {
    const exited = once(killed, "exit");
    killed.kill("SIGKILL");
    await exited;
  }
  return killed.signalCode;
}

function stopped(saver: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const ended = () => reject(new Error("the save ended before it reached the stop"));
    saver.once("exit", ended);
    saver.stdout!.once("data", () => {
      saver.off("exit", ended);
      resolve();
    });
  });
}

const saveKilledAt = (stop: Stop, meanwhile?: () => Promise<unknown>) => killedAt({ root, html: HTML, tags: ["new"], stops: meanwhile ? [MARK_WRITTEN, stop] : [stop] }, meanwhile);

async function pausedAt(job: Job, meanwhile?: () => Promise<unknown>, stderr: "inherit" | "pipe" = "inherit"): Promise<ChildProcess> {
  child = spawn(process.execPath, ["--no-warnings", CHILD, JSON.stringify(job)], { stdio: ["pipe", "pipe", stderr] });
  await stopped(child);
  if (meanwhile) {
    await meanwhile();
    child.stdin!.write("\n");
    await stopped(child);
  }
  return child;
}

async function killedAt(job: Job, meanwhile?: () => Promise<unknown>): Promise<void> {
  await pausedAt(job, meanwhile);
  expect(await kill()).toBe("SIGKILL");
}

function reopen(): void {
  lib.close();
  lib = openLibrary(root);
}

const names = (pattern: RegExp) => readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => pattern.test(name));
const folders = () => names(/^\d{4}\/\d{2}\/[^/]+$/);
const hidden = () => names(/^\.(saving|tagging|delet)[^/]*$/);
const read = (name: string): unknown => JSON.parse(readFileSync(join(root, name), "utf8"));
const tagsOnDisk = ({ dir }: PageRecord) => (read(join(dir, META_FILE)) as { tags: string[] }).tags;
const tagsIndexed = (): string[][] => {
  const db = new Database(join(root, DB_FILE));
  try {
    return (db.prepare("SELECT tags FROM pages").pluck().all() as string[]).map((tags) => JSON.parse(tags) as string[]);
  } finally {
    db.close();
  }
};
const captures = () => lib.list({ allVersions: true });

describe("a save killed", () => {
  const SEA = ["sea"];
  const GIVEN = ["sea", "new"];
  const CARRIED = ["sea", "late", "new"];
  it.each<[string, Stop, { meta: string[] | null; mark: string[] | null; folders: number; rows: number; marks: number }]>([
    ["when only half its mark is written", TAGS_MARK_WRITTEN, { meta: null, mark: SEA, folders: 1, rows: 1, marks: 1 }],
    ["before its folder is made", MARK_WRITTEN, { meta: null, mark: SEA, folders: 1, rows: 1, marks: 2 }],
    ["before its meta.json is in place", { when: "before", call: "move", path: META }, { meta: null, mark: SEA, folders: 2, rows: 1, marks: 2 }],
    ["when its files are in place", FILES_IN_PLACE, { meta: GIVEN, mark: SEA, folders: 2, rows: 1, marks: 2 }],
    ["when its mark says which tags its meta.json is to hold", TAGS_MARK_WRITTEN, { meta: GIVEN, mark: SEA, folders: 2, rows: 1, marks: 2 }],
    ["when its tags are in its meta.json and not in its mark", META_REWRITTEN, { meta: CARRIED, mark: SEA, folders: 2, rows: 1, marks: 2 }],
    ["when its tags are in its mark, before its index row", TAGS_MARK_SETTLED, { meta: CARRIED, mark: CARRIED, folders: 2, rows: 1, marks: 2 }],
    ["when its index row is committed", LISTED, { meta: CARRIED, mark: CARRIED, folders: 2, rows: 2, marks: 2 }],
    ["when half its mark is erased", TAGS_MARK_ERASED, { meta: CARRIED, mark: null, folders: 2, rows: 2, marks: 1 }],
  ])("%s is listed once or not at all, and once after a retry, with its tags", async (_, stop, left) => {
    const { page: first } = await lib.importHtml(page("2026-05-01", "Kelp, earlier."), { tags: ["sea"] });
    const tagFirst = async () => lib.tag(first.id, ["late"]);
    await saveKilledAt(stop, left.meta ? tagFirst : undefined);
    const [saving] = names(/\/meta\.json$/).filter((name) => !name.startsWith(first.dir));
    const [mark] = hidden().filter((name) => name.endsWith(".json"));
    expect({
      meta: saving ? (read(saving) as { tags: string[] }).tags : null,
      mark: mark ? (read(mark) as { had: string[] }).had : null,
      folders: folders().length,
      rows: tagsIndexed().length,
      marks: hidden().length,
    }).toEqual(left);
    if (!left.meta) await tagFirst();

    reopen();
    const listed = left.meta ? 2 : 1;
    const saved = { tags: CARRIED, version: 2, versionOf: first.id };
    const both = [expect.objectContaining(saved), expect.objectContaining({ id: first.id, tags: ["sea", "late"] })];
    expect(captures()).toEqual(both.slice(2 - listed));
    expect(lib.search("zanzibarite")).toHaveLength(listed - 1);
    expect(hidden()).toEqual([]);
    if (left.meta) expect(names(/\/\.page-archiver-/)).toEqual([]);

    const retry = lib.importHtml(HTML, { tags: ["new"] });
    if (listed === 2) await expect(retry).rejects.toThrow(AlreadySavedError);
    else await retry;
    expect(captures()).toEqual(both);
    expect(tagsOnDisk(captures()[0]!)).toEqual(CARRIED);
    expect(names(/\/meta\.json$/)).toHaveLength(2);
    expect(lib.reindex().indexed).toBe(2);
    expect(captures()).toEqual(both);
  }, 30_000);
});

describe("a save killed when its tags are in its meta.json and not in its mark", () => {
  it("does not bring back a tag removed since from the version before it", async () => {
    const { page: first } = await lib.importHtml(page("2026-05-01", "Kelp, earlier."), { tags: ["sea"] });
    await saveKilledAt(META_REWRITTEN, async () => lib.tag(first.id, ["late"]));
    lib.tag(first.id, [], ["late"]);
    reopen();
    expect(captures().map(({ tags }) => tags)).toEqual([["sea", "new"], ["sea"]]);
  }, 30_000);
});

describe("a save killed as its tags are carried over, and tagged before it is settled", () => {
  type Change = [add: string[], drop: string[]];
  it.each<[string, Stop, { page?: Change; before?: Change; tags: string[] }]>([
    ["keeps a tag off that was taken off it", META_REWRITTEN, { page: [[], ["late"]], tags: ["sea", "new"] }],
    ["keeps a tag that was put on it, and not one the version before it lost", META_REWRITTEN, { page: [["kept"], []], before: [[], ["late"]], tags: ["sea", "kept", "new"] }],
    ["keeps both changes, and takes the tags its meta.json never got", META_NOT_REWRITTEN, { page: [["kept"], ["new"]], tags: ["sea", "late", "kept"] }],
  ])("%s", async (_, stop, { page: change, before, tags }) => {
    const { page: first } = await lib.importHtml(page("2026-05-01", "Kelp, earlier."), { tags: ["sea"] });
    await saveKilledAt(stop, async () => lib.tag(first.id, ["late"]));
    rebuildIndex(lib.db, root);
    if (change) lib.tag(captures()[0]!.id, ...change);
    if (before) lib.tag(first.id, ...before);
    reopen();
    expect(captures()[0]!.tags).toEqual(tags);
    expect(tagsOnDisk(captures()[0]!)).toEqual(tags);
    expect(names(/\.tmp-/)).toEqual([]);
  }, 30_000);
});

describe("a tag change killed", () => {
  it.each<[string, Stop, { index: string[]; tags: string[] }]>([
    ["before its meta.json is in place", { when: "before", call: "move", path: META }, { index: ["sea"], tags: ["sea"] }],
    ["when its meta.json is in place", FILES_IN_PLACE, { index: ["sea"], tags: ["sea", "late"] }],
    ["when it is indexed", { when: "before", call: "erase", path: "/\\.tagging-[^/]*$" }, { index: ["sea", "late"], tags: ["sea", "late"] }],
  ])("%s leaves the index and the page with the same tags once the library is opened", async (_, stop, left) => {
    const { page: saved } = await lib.importHtml(HTML, { tags: ["sea"] });
    await killedAt({ root, tag: saved.id, tags: ["late"], stops: [stop] });
    expect(tagsIndexed()).toEqual([left.index]);
    expect(hidden()).toHaveLength(1);
    reopen();
    expect(tagsIndexed()).toEqual([left.tags]);
    expect(tagsOnDisk(saved)).toEqual(left.tags);
    expect(hidden()).toEqual([]);
  }, 30_000);
});

describe("a save killed when its files are in place", () => {
  it("is listed even when its work folder cannot be erased", async () => {
    await saveKilledAt(FILES_IN_PLACE);
    const [work] = names(/\/\.page-archiver-saving$/);
    chmodSync(join(root, work!), 0o555);
    try {
      reopen();
      expect(captures()).toHaveLength(1);
    } finally {
      chmodSync(join(root, work!), 0o755);
    }
  }, 30_000);
});

describe("a save killed while it is refused as a copy of a page saved meanwhile", () => {
  const THEIRS = ["theirs"];
  const BOTH = ["theirs", "new"];
  it.each<[string, Stop, { meta: string[]; index: string[]; folders: number; marks: number }]>([
    ["when its files are in place", FILES_IN_PLACE, { meta: THEIRS, index: THEIRS, folders: 2, marks: 2 }],
    ["when its tags are in that page's meta.json and not in the index", META_REWRITTEN, { meta: BOTH, index: THEIRS, folders: 2, marks: 2 }],
    ["when its folder is dropped", { when: "after", call: "move", path: "/\\.deleted-[^/]*$" }, { meta: BOTH, index: BOTH, folders: 1, marks: 3 }],
    ["when its mark is erased", MARKS_ERASED, { meta: BOTH, index: BOTH, folders: 1, marks: 0 }],
  ])("%s leaves that page listed once, with the tags of both", async (_, stop, left) => {
    let theirs: PageRecord | undefined;
    await saveKilledAt(stop, async () => (theirs = (await lib.importHtml(HTML, { tags: THEIRS })).page));
    expect({ meta: tagsOnDisk(theirs!), index: tagsIndexed()[0], folders: folders().length, marks: hidden().length }).toEqual(left);
    reopen();
    expect(captures()).toEqual([expect.objectContaining({ id: theirs!.id, tags: BOTH, versions: 1 })]);
    expect(tagsOnDisk(theirs!)).toEqual(BOTH);
    expect(folders()).toEqual([theirs!.dir]);
    expect(hidden()).toEqual([]);
  }, 30_000);
});

describe("a save killed while it is refused as a copy, and the page it is a copy of tagged before it is settled", () => {
  it.each<[string, Stop, { drop: string; tags: string[] }]>([
    ["does not give back a tag it had given, before its folder is dropped", { when: "before", call: "move", path: "/\\.deleted-[^/]*$" }, { drop: "new", tags: ["theirs"] }],
    ["does not give back a tag it had given, before that tag is in the index", META_REWRITTEN, { drop: "new", tags: ["theirs"] }],
    ["still gives a tag it had not given", META_NOT_REWRITTEN, { drop: "theirs", tags: ["new"] }],
  ])("%s", async (_, stop, { drop, tags }) => {
    let theirs: PageRecord | undefined;
    await saveKilledAt(stop, async () => (theirs = (await lib.importHtml(HTML, { tags: ["theirs"] })).page));
    lib.tag(theirs!.id, [], [drop]);
    reopen();
    expect(captures()).toEqual([expect.objectContaining({ id: theirs!.id, tags })]);
    expect(tagsOnDisk(theirs!)).toEqual(tags);
    expect(folders()).toEqual([theirs!.dir]);
    expect(names(/\.tmp-/)).toEqual([]);
  }, 30_000);
});

describe("a running save that another process settles as a copy of a page saved meanwhile", () => {
  it("does not give its tag back once it is taken off that page", async () => {
    let theirs: PageRecord | undefined;
    const running = await pausedAt({ root, html: HTML, tags: ["new"], stops: [MARK_WRITTEN, FILES_IN_PLACE] }, async () => (theirs = (await lib.importHtml(HTML, { tags: ["theirs"] })).page), "pipe");
    reopen();
    expect(captures()).toEqual([expect.objectContaining({ id: theirs!.id, tags: ["theirs", "new"] })]);
    lib.tag(theirs!.id, [], ["new"]);
    let said = "";
    running.stderr!.on("data", (text) => (said += String(text)));
    const ended = once(running, "close");
    running.stdin!.write("\n");
    await ended;
    expect(said).toContain(`already in the library as ${theirs!.id}\n`);
    expect(captures()).toEqual([expect.objectContaining({ id: theirs!.id, tags: ["theirs"] })]);
    expect(tagsOnDisk(theirs!)).toEqual(["theirs"]);
    expect(folders()).toEqual([theirs!.dir]);
    expect(hidden()).toEqual([]);
  }, 30_000);
});

describe("a save killed while it is refused as a copy of a page that has its tag", () => {
  it("does not give the tag back once it is taken off that page", async () => {
    let theirs: PageRecord | undefined;
    await saveKilledAt({ when: "before", call: "move", path: "/\\.deleted-[^/]*$" }, async () => (theirs = (await lib.importHtml(HTML, { tags: ["theirs", "new"] })).page));
    lib.tag(theirs!.id, [], ["new"]);
    reopen();
    expect(captures()).toEqual([expect.objectContaining({ id: theirs!.id, tags: ["theirs"] })]);
    expect(folders()).toEqual([theirs!.dir]);
  }, 30_000);
});

describe("a save killed beside another page captured in the same millisecond", () => {
  it("keeps its own tags and takes none of the other page's, which keeps them", async () => {
    const other = importHtml(page("2026-06-01", "Kelp, too."), { id: "zzzzzzzzzzzz", tags: ["theirs"] });
    await saveKilledAt(TAGS_MARK_SETTLED, () => lib.add(other));
    const [cutOff] = names(/\/meta\.json$/).filter((name) => !name.includes(other.meta.id));
    expect(read(cutOff!)).toMatchObject({ tags: ["theirs", "new"] });
    reopen();
    expect(captures().map(({ id, tags }) => [id === other.meta.id, tags])).toEqual([[true, ["theirs"]], [false, ["new"]]]);
    expect(hidden()).toEqual([]);
  }, 30_000);
});
