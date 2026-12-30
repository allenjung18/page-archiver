import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importHtml, META_FILE } from "@page-archiver/core";
import Database from "better-sqlite3";
import type { Job, Stop } from "../../../test/killed-save/child.ts";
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

async function saveKilledAt(stop: Stop, meanwhile?: () => Promise<unknown>): Promise<void> {
  const job: Job = { root, html: HTML, tags: ["new"], stops: meanwhile ? [MARK_WRITTEN, stop] : [stop] };
  child = spawn(process.execPath, ["--no-warnings", CHILD, JSON.stringify(job)], { stdio: ["pipe", "pipe", "inherit"] });
  await stopped(child);
  if (meanwhile) {
    await meanwhile();
    child.stdin!.write("\n");
    await stopped(child);
  }
  expect(await kill()).toBe("SIGKILL");
}

function reopen(): void {
  lib.close();
  lib = openLibrary(root);
}

const names = (pattern: RegExp) => readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => pattern.test(name));
const folders = () => names(/^\d{4}\/\d{2}\/[^/]+$/);
const hidden = () => names(/^\.(saving|delet)[^/]*$/);
const tagsOnDisk = ({ dir }: PageRecord) => (JSON.parse(readFileSync(join(root, dir, META_FILE), "utf8")) as { tags: string[] }).tags;
const rows = (): number => {
  const db = new Database(join(root, DB_FILE));
  try {
    return db.prepare("SELECT count(*) FROM pages").pluck().get() as number;
  } finally {
    db.close();
  }
};
const captures = () => lib.list({ allVersions: true });

describe("a save killed", () => {
  it.each<[string, Stop, { folders: number; metas: number; rows: number; marks: number }, number]>([
    ["when only half its mark is written", TAGS_MARK_WRITTEN, { folders: 1, metas: 1, rows: 1, marks: 1 }, 1],
    ["before its folder is made", MARK_WRITTEN, { folders: 1, metas: 1, rows: 1, marks: 2 }, 1],
    ["before its meta.json is in place", { when: "before", call: "move", path: META }, { folders: 2, metas: 1, rows: 1, marks: 2 }, 1],
    ["when its files are in place", FILES_IN_PLACE, { folders: 2, metas: 2, rows: 1, marks: 2 }, 2],
    ["when its tags are in its meta.json and not in its mark", META_REWRITTEN, { folders: 2, metas: 2, rows: 1, marks: 2 }, 2],
    ["when its tags are in its mark, before its index row", { ...TAGS_MARK_WRITTEN, nth: 2 }, { folders: 2, metas: 2, rows: 1, marks: 2 }, 2],
    ["when its index row is committed", LISTED, { folders: 2, metas: 2, rows: 2, marks: 2 }, 2],
    ["when half its mark is erased", TAGS_MARK_ERASED, { folders: 2, metas: 2, rows: 2, marks: 1 }, 2],
  ])("%s is listed once or not at all, and once after a retry, with its tags", async (_, stop, left, listed) => {
    const { page: first } = await lib.importHtml(page("2026-05-01", "Kelp, earlier."), { tags: ["sea"] });
    await saveKilledAt(stop);
    expect({ folders: folders().length, metas: names(/\/meta\.json$/).length, rows: rows(), marks: hidden().length }).toEqual(left);

    reopen();
    const saved = { tags: ["sea", "new"], version: 2, versionOf: first.id };
    const both = [expect.objectContaining(saved), expect.objectContaining({ id: first.id, tags: ["sea"] })];
    expect(captures()).toEqual(both.slice(2 - listed));
    expect(lib.search("zanzibarite")).toHaveLength(listed - 1);
    expect(hidden()).toEqual([]);

    const retry = lib.importHtml(HTML, { tags: ["new"] });
    if (listed === 2) await expect(retry).rejects.toThrow(AlreadySavedError);
    else await retry;
    expect(captures()).toEqual(both);
    expect(tagsOnDisk(captures()[0]!)).toEqual(saved.tags);
    expect(names(/\/meta\.json$/)).toHaveLength(2);
    expect(lib.reindex().indexed).toBe(2);
    expect(captures()).toEqual(both);
  }, 30_000);
});

describe("a save killed while it is refused as a copy of a page saved meanwhile", () => {
  it.each<[string, Stop]>([
    ["when its files are in place", FILES_IN_PLACE],
    ["when its tags are in that page's meta.json and not in the index", META_REWRITTEN],
    ["when its folder is dropped", { when: "after", call: "move", path: "/\\.deleted-[^/]*$" }],
    ["when its mark is erased", MARKS_ERASED],
  ])("%s leaves that page listed once, with the tags of both", async (_, stop) => {
    await saveKilledAt(stop, () => lib.importHtml(HTML, { tags: ["theirs"] }));
    reopen();
    expect(captures()).toEqual([expect.objectContaining({ tags: ["theirs", "new"], versions: 1 })]);
    expect(tagsOnDisk(captures()[0]!)).toEqual(["theirs", "new"]);
    expect(folders()).toEqual([captures()[0]!.dir]);
    expect(hidden()).toEqual([]);
  }, 30_000);
});

describe("a save killed beside another page captured in the same millisecond", () => {
  it("keeps its own tags and takes none of the other page's, which keeps them", async () => {
    const other = importHtml(page("2026-06-01", "Kelp, too."), { id: "zzzzzzzzzzzz", tags: ["theirs"] });
    await saveKilledAt(TAGS_MARK_WRITTEN, () => lib.add(other));
    const [cutOff] = names(/\/meta\.json$/).filter((name) => !name.includes(other.meta.id));
    expect(JSON.parse(readFileSync(join(root, cutOff!), "utf8"))).toMatchObject({ tags: ["theirs", "new"] });
    reopen();
    expect(captures().map(({ id, tags }) => [id === other.meta.id, tags])).toEqual([[true, ["theirs"]], [false, ["new"]]]);
    expect(hidden()).toEqual([]);
  }, 30_000);
});
