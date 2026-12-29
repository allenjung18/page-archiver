import { spawn } from "node:child_process";
import fs, { chmodSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARCHIVE_FILE, importHtml, META_FILE, type Archive, type CaptureOptions, type PageMeta } from "@page-archiver/core";
import Database from "better-sqlite3";
import { indexEntry, removeIndexed } from "./db.ts";
import { DB_FILE, readCaptureFolder } from "./layout.ts";
import { AlreadySavedError, openLibrary, type Library, type LibraryErrorKind } from "./library.ts";
import { QueryError, toFtsQuery, type PageRecord } from "./search.ts";

function save(opts: { url: string; title: string; site?: string; body: string; savedAt: string }): string {
  const site = opts.site ? `<meta property="og:site_name" content="${opts.site}">` : "";
  const paragraphs = [opts.body, "The rest of the article is ordinary prose about the weather, the tides and the harbour, long enough that a reader view finds it worth keeping as the main text."]
    .map((p) => `<p>${p}</p>`)
    .join("\n");
  return `<!DOCTYPE html><html lang="en"><!--
 Page saved with SingleFile
 url: ${opts.url}
 saved date: ${opts.savedAt}
--><head><meta charset="utf-8"><title>${opts.title}</title>${site}</head>
<body><nav>Home · About</nav><article><h1>${opts.title}</h1>${paragraphs}</article></body></html>`;
}

const failure = (kind: LibraryErrorKind, message: RegExp | string): unknown =>
  expect.objectContaining({ kind, message: typeof message === "string" ? expect.stringContaining(message) : expect.stringMatching(message) });

let tmp: string;
let lib: Library;

function file(name: string, html: string): string {
  const p = join(tmp, name);
  writeFileSync(p, html);
  return p;
}

const ARTICLES = [
  { url: "https://gazette.example/tides", title: "Tides of the Inner Basin", site: "The Harbour Gazette", body: "The basin floods twice a day and the quayside cafés move their chairs.", savedAt: "2026-03-12T10:00:00Z" },
  { url: "https://blog.example/kelp", title: "Kelp in Winter", body: "Holdfasts grip the rock; the zanzibarite shelf is where the urchins gather.", savedAt: "2026-05-01T08:30:00Z" },
  { url: "https://notes.example/bells", title: "The Fog Bell", body: "No ships. Fog. I rang the bell all night, said the keeper's ledger.", savedAt: "2026-07-20T22:15:00Z" },
];

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "pa-library-"));
  lib = openLibrary(join(tmp, "lib"));
  for (const [i, a] of ARTICLES.entries()) await lib.importFile(file(`a${i}.html`, save(a)), { tags: i === 0 ? ["sea", "news"] : ["sea"] });
});

afterEach(() => {
  lib.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("the library folder", () => {
  it("says which URL to pass for a file saved from a URL with a password, and stores nothing of it", async () => {
    const f = file("signed-in.html", save({ ...ARTICLES[0]!, url: "https://bob:s3cret@gazette.example/new" }));
    const before = lib.list().length;
    await expect(lib.importFile(f)).rejects.toThrow(/^the file was saved from a URL with a user name or a password.*pass the URL without them$/);
    expect(lib.list()).toHaveLength(before);
  });

  it("writes each capture to YYYY/MM/<slug>-<id>/ with meta.json and the archive", () => {
    const pages = lib.list();
    expect(pages.map((p) => p.dir)).toEqual([
      expect.stringMatching(/^2026\/07\/the-fog-bell-[0-9a-z]{12}$/),
      expect.stringMatching(/^2026\/05\/kelp-in-winter-[0-9a-z]{12}$/),
      expect.stringMatching(/^2026\/03\/tides-of-the-inner-basin-[0-9a-z]{12}$/),
    ]);
    for (const p of pages) {
      expect(p.dir.endsWith(p.id)).toBe(true);
      expect(existsSync(lib.pathOf(p))).toBe(true);
      const meta = JSON.parse(readFileSync(lib.pathOf(p, META_FILE), "utf8")) as PageMeta;
      expect(meta.id).toBe(p.id);
      expect(p.bytes).toBe(["archive.html", "reader.html"].reduce((sum, name) => sum + statSync(lib.pathOf(p, name)).size, 0));
    }
  });
});

describe("search", () => {
  it("finds a word that appears in only one article, with the hit marked", () => {
    const hits = lib.search("zanzibarite");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ title: "Kelp in Winter", url: "https://blog.example/kelp", version: 1, versions: 1 });
    expect(hits[0]!.snippet).toContain("[zanzibarite]");
    expect(lib.search("Home")).toHaveLength(0);
  });

  it("puts a page with the word in its title before one that only repeats it in the text", async () => {
    const body = "quahog ".repeat(6);
    await lib.importFile(file("text.html", save({ url: "https://x.example/text", title: "Shellfish", body, savedAt: "2026-08-02T00:00:00Z" })));
    await lib.importFile(file("title.html", save({ url: "https://x.example/title", title: "Quahog", body: "clam ".repeat(6), savedAt: "2026-08-01T00:00:00Z" })));
    expect(lib.search("quahog").map((h) => h.title)).toEqual(["Quahog", "Shellfish"]);
  });

  it("makes the snippet as long as it is asked to", () => {
    const words = (snippetWords?: number) => lib.search("zanzibarite", { snippetWords })[0]!.snippet.split(/\s+/).length;
    expect(words(3)).toBe(3);
    expect(words()).toBe(16);
  });

  it("matches words, prefixes, phrases, either-or, titles and sites", () => {
    expect(lib.search("fog bell").map((h) => h.title)).toEqual(["The Fog Bell"]);
    expect(lib.search("zanzib*").map((h) => h.title)).toEqual(["Kelp in Winter"]);
    expect(lib.search('"rang the bell"').map((h) => h.title)).toEqual(["The Fog Bell"]);
    expect(lib.search('"bell rang"')).toHaveLength(0);
    expect(lib.search("urchins OR quayside").map((h) => h.title).sort()).toEqual(["Kelp in Winter", "Tides of the Inner Basin"]);
    expect(lib.search("Gazette").map((h) => h.title)).toEqual(["Tides of the Inner Basin"]);
    expect(lib.search("cafes").map((h) => h.title)).toEqual(["Tides of the Inner Basin"]);
    expect(lib.search("tides")[0]!.title).toBe("Tides of the Inner Basin");
  });

  it("never turns punctuation into an FTS5 syntax error", () => {
    for (const q of ["keeper's", "C++", 'a "b', "(", "OR", "-", "a AND", "*"]) {
      try {
        lib.search(q);
      } catch (err) {
        expect(err, q).toBeInstanceOf(QueryError);
      }
    }
    expect(lib.search("keeper's").map((h) => h.title)).toEqual(["The Fog Bell"]);
    expect(() => lib.search("NEAR(", { raw: true })).toThrow(QueryError);
  });

  it("refuses a NOT with no word before or after it, rather than search for what it would exclude", () => {
    for (const q of ["NOT zanzibarite", "zanzibarite NOT", "kelp NOT OR zanzibarite", "kelp OR NOT zanzibarite"]) {
      expect(() => toFtsQuery(q), q).toThrow(QueryError);
      expect(() => lib.search(q), q).toThrow(/^NOT needs a word on each side: /);
    }
    for (const q of ["harbour NOT zanzibarite", "harbour AND NOT zanzibarite"]) {
      expect(lib.search(q).map((h) => h.title).sort(), `${q}: NOT between two words still works`).toEqual(["The Fog Bell", "Tides of the Inner Basin"]);
    }
    expect(toFtsQuery("OR kelp AND")).toBe(`"kelp"`);
  });

  it("makes every malformed --raw query a query error, not an operational failure", () => {
    for (const q of ['"abc', "*", "NEAR(a b, x)", "NEAR(", "title:", "a AND"]) {
      expect(() => lib.search(q, { raw: true }), q).toThrow(QueryError);
    }
  });

  it("refuses a search with a NUL character, which SQLite would cut the query at", () => {
    for (const q of ["kelp\0", "\0kelp", "kelp \0 zanzibarite", '"rang the\0 bell"']) {
      for (const raw of [false, true]) {
        const run = () => lib.search(q, { raw });
        expect(run, `${JSON.stringify(q)}, raw ${raw}`).toThrow(QueryError);
        expect(run, `${JSON.stringify(q)}, raw ${raw}`).toThrow("a search cannot contain a NUL character");
      }
    }
  });

  it("filters by site, tag and date", () => {
    expect(lib.search("the", { site: "the harbour gazette" }).map((h) => h.title)).toEqual(["Tides of the Inner Basin"]);
    expect(lib.search("the", { site: "BLOG.example" }).map((h) => h.title)).toEqual(["Kelp in Winter"]);
    expect(lib.search("the", { site: "GAZETTE.example" }).map((h) => h.title), "the host of a page with a site name").toEqual(["Tides of the Inner Basin"]);
    expect(lib.search("the", { tags: ["news"] }).map((h) => h.title)).toEqual(["Tides of the Inner Basin"]);
    expect(lib.search("the", { tags: ["sea", "news"] })).toHaveLength(1);
    expect(lib.search("the", { tags: ["sea"] })).toHaveLength(3);
    expect(lib.list({ since: "2026-05-01" }).map((p) => p.title)).toEqual(["The Fog Bell", "Kelp in Winter"]);
    expect(lib.list({ until: "2026-05-01" }).map((p) => p.title)).toEqual(["Kelp in Winter", "Tides of the Inner Basin"]);
    expect(lib.list({ since: "2026-04-01", until: "2026-06-30" }).map((p) => p.title)).toEqual(["Kelp in Winter"]);
    expect(lib.list({ limit: 1 })).toHaveLength(1);
    for (const limit of [1.5, NaN, 1e20]) expect(() => lib.list({ limit }), String(limit)).toThrow(QueryError);
    expect(() => lib.list({ since: "May 2026" })).toThrow(QueryError);
  });

  it("filters from and up to an instant, both ends included", () => {
    const titles = (f: { since?: string; until?: string }) => lib.list(f).map((p) => p.title);
    expect(titles({ since: "2026-05-01T08:30:00.000Z" })).toEqual(["The Fog Bell", "Kelp in Winter"]);
    expect(titles({ since: "2026-05-01T08:30:00.001Z" })).toEqual(["The Fog Bell"]);
    expect(titles({ until: "2026-05-01T08:30:00.000Z" })).toEqual(["Kelp in Winter", "Tides of the Inner Basin"]);
    expect(titles({ until: "2026-05-01T08:29:59.999Z" })).toEqual(["Tides of the Inner Basin"]);
    for (const bad of ["2026-05", "2026-02-30", "2026-02-30T00:00:00.000Z", "2026-05-01T24:00:00.000Z", "+010000-01-01T00:00:00.000Z", "2026-05-01T08:30:00Z", "2026-05-01T08:30:00.000", "2026-05-01T99:30:00.000Z"]) expect(() => lib.list({ since: bad }), bad).toThrow(QueryError);
  });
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

describe("versions", () => {
  it("re-saving a URL adds version 2 and keeps version 1", async () => {
    const v1 = lib.search("zanzibarite")[0]!;
    const v1Archive = readFileSync(lib.pathOf(v1), "utf8");
    const again = { ...ARTICLES[1]!, body: "Holdfasts grip the rock; the zanzibarite shelf is quieter this year.", savedAt: "2026-09-02T09:00:00Z" };
    const v2 = await lib.importFile(file("again.html", save(again)));
    expect(v2.dir).toMatch(/^2026\/09\/kelp-in-winter-/);
    expect(v2).toMatchObject({ version: 2, versions: 2, versionOf: v1.id, url: v1.url });
    expect(v2.dir).not.toBe(v1.dir);
    expect(readFileSync(lib.pathOf(v1), "utf8")).toBe(v1Archive);
    expect(lib.get(v1.id)).toMatchObject({ version: 1, versions: 2 });
    expect(lib.versions(v1.url).map((v) => [v.id, v.version])).toEqual([[v1.id, 1], [v2.id, 2]]);
    expect(lib.list().filter((p) => p.url === v1.url).map((p) => p.id)).toEqual([v2.id]);
    expect(lib.list({ allVersions: true }).filter((p) => p.url === v1.url).map((p) => p.version)).toEqual([2, 1]);
    expect(lib.search("zanzibarite").map((h) => h.id)).toEqual([v2.id]);
    expect(lib.search("zanzibarite", { allVersions: true }).map((h) => h.id).sort()).toEqual([v1.id, v2.id].sort());
    lib.reindex();
    expect(lib.get(v2.id)).toMatchObject({ version: 2, versions: 2, versionOf: v1.id });
    await expect(lib.importFile(join(tmp, "again.html"))).rejects.toThrow(`already in the library as ${v2.id}`);
    await expect(lib.importFile(file("renamed.html", save(again)))).rejects.toThrow(`already in the library as ${v2.id}`);
  });

  it("a re-import keeps the tags of the version before it", async () => {
    const v1 = lib.search("zanzibarite")[0]!;
    lib.tag(v1.id, ["kelp"]);
    const v2 = await lib.importFile(file("again.html", save({ ...ARTICLES[1]!, body: "The zanzibarite shelf again.", savedAt: "2026-09-02T09:00:00Z" })), { tags: ["winter"] });
    expect(v2.tags).toEqual([...v1.tags, "kelp", "winter"]);
    expect(lib.list({ tags: ["kelp"] }).map((p) => p.id)).toEqual([v2.id]);
  });

  it.each([
    ["after", "000000000000", { version: 2, versionOf: "000000000000" }],
    ["before", "zzzzzzzzzzzz", { version: 1, versionOf: null }],
  ])("a second, different save of a URL with the same saved time takes its place by id, %s the first, and its tags", async (_, id, place) => {
    lib.remove(lib.search("zanzibarite")[0]!.id);
    const first = await lib.add(importHtml(save(ARTICLES[1]!), { id, tags: ["sea"] }));
    const twin = await lib.importFile(file("twin.html", save({ ...ARTICLES[1]!, body: "A different body about the zanzibarite shelf." })));
    expect(twin).toMatchObject({ ...place, versions: 2, capturedAt: first.capturedAt, tags: ["sea"] });
  });

  it("an older save of a URL slots in before the newer one", async () => {
    const older = { ...ARTICLES[2]!, savedAt: "2026-01-05T12:00:00Z", body: "An older entry about the bell." };
    const page = await lib.importFile(file("older.html", save(older)));
    expect(page).toMatchObject({ version: 1, versions: 2 });
    expect(page.versionOf).toBeNull();
  });
});

describe("save", () => {
  it("captures a URL the library holds as its next version", async () => {
    const seen: Array<CaptureOptions | undefined> = [];
    const saver = openLibrary(lib.root, {
      capture: async (url, opts) => {
        seen.push(opts);
        return importHtml(save({ ...ARTICLES[2]!, savedAt: "2026-10-01T00:00:00Z" }), { url, versionOf: opts?.versionOf, reader: opts?.extras?.reader, tags: opts?.tags });
      },
    });
    const v1 = lib.list({ allVersions: true }).find((p) => p.url === ARTICLES[2]!.url && p.version === 1)!;
    lib.tag(v1.id, ["bells"]);
    const { page } = await saver.save(ARTICLES[2]!.url, { extras: { mhtml: false }, tags: ["new"] });
    expect(seen[0]).toMatchObject({ versionOf: v1.id, tags: ["sea", "bells", "new"], extras: { reader: true, mhtml: false, png: true, pdf: true } });
    expect(page).toMatchObject({ version: 2, versions: 2, versionOf: v1.id });
    expect(page.tags).toEqual(["sea", "bells", "new"]);
    expect(lib.list({ tags: ["bells"] }).map((p) => p.id)).toEqual([page.id]);
    const { page: fresh } = await saver.save("https://new.example/page");
    expect(fresh).toMatchObject({ version: 1, versions: 1, versionOf: null });
    expect(seen[1]?.versionOf).toBeUndefined();
    saver.close();
  });

  const BELLS = ARTICLES[2]!;
  const metaOf = (page: PageRecord) => JSON.parse(readFileSync(lib.pathOf(page, META_FILE), "utf8")) as PageMeta;

  async function recapture(during: (v1: PageRecord, archive: Archive) => void | Promise<void>, tags: string[] = ["new"], html = save({ ...BELLS, savedAt: "2026-10-01T00:00:00Z" })) {
    const v1 = lib.list().find((p) => p.url === BELLS.url)!;
    const saver = openLibrary(lib.root, {
      capture: async (url, opts) => {
        const archive = importHtml(html, { url, versionOf: opts?.versionOf, tags: opts?.tags });
        await during(v1, archive);
        return archive;
      },
    });
    try {
      const { page, archive } = await saver.save(v1.url, { tags });
      return { v1, page, archive };
    } finally {
      saver.close();
    }
  }

  it("gives the new version the tags the page has when the capture ends, not when it began", async () => {
    const { page, archive } = await recapture((v1) => void lib.tag(v1.id, ["added-during"], ["sea"]));
    expect(page.tags).toEqual(["added-during", "new"]);
    expect(metaOf(page).tags).toEqual(["added-during", "new"]);
    expect(archive.meta.tags).toEqual(["added-during", "new"]);
    expect(lib.list({ tags: ["added-during"] }).map((p) => p.id)).toEqual([page.id]);
    expect(lib.list({ tags: ["sea"] }).map((p) => p.id)).not.toContain(page.id);
    lib.reindex();
    expect(lib.get(page.id).tags).toEqual(["added-during", "new"]);
  });

  it("keeps a tag given with the save, though the page lost that tag meanwhile", async () => {
    const { page } = await recapture((v1) => void lib.tag(v1.id, [], ["sea"]), ["sea"]);
    expect(page.tags).toEqual(["sea"]);
  });

  it("is a version of the one that was saved meanwhile, with its tags", async () => {
    let between: PageRecord | undefined;
    const { v1, page, archive } = await recapture(async () => {
      between = await lib.importFile(file("between.html", save({ ...BELLS, body: "The bell, again.", savedAt: "2026-09-01T00:00:00Z" })), { tags: ["mid"] });
    });
    expect(between).toMatchObject({ versionOf: v1.id });
    expect(page).toMatchObject({ version: 3, versionOf: between!.id, tags: ["sea", "mid", "new"] });
    expect(metaOf(page).versionOf).toBe(between!.id);
    expect(archive.meta.versionOf).toBe(between!.id);
  });

  it("is a first version when the one before it was deleted meanwhile", async () => {
    const { page } = await recapture((v1) => void lib.remove(v1.id));
    expect(page).toMatchObject({ version: 1, versions: 1, versionOf: null, tags: ["new"] });
    expect(metaOf(page)).not.toHaveProperty("versionOf");
  });

  it("is not a version of itself when a reindex lists it before the save does", async () => {
    const { v1, page } = await recapture((_, archive) => {
      Object.defineProperty(archive, "files", { get: () => ({ archive: "" }), set: () => lib.reindex() });
    });
    expect(page).toMatchObject({ version: 2, versionOf: v1.id, tags: ["sea", "new"] });
  });

  it("gives the new version a tag the page holds in meta.json, though the index lacks it", async () => {
    const { page } = await recapture((v1) => {
      lib.db.exec("CREATE TRIGGER no_tags BEFORE UPDATE OF tags ON pages BEGIN SELECT RAISE(ABORT, 'no room'); END");
      expect(() => lib.tag(v1.id, ["kelp"])).toThrow("tags saved, but not indexed");
      lib.db.exec("DROP TRIGGER no_tags");
    });
    expect(page.tags).toEqual(["sea", "kelp", "new"]);
  });

  it("takes the indexed tags of a page whose meta.json cannot be read", async () => {
    const { page } = await recapture((v1) => writeFileSync(lib.pathOf(v1, META_FILE), "{"));
    expect(page.tags).toEqual(["sea", "new"]);
  });

  it("leaves off the tags taken from the new version before the save lists it", async () => {
    const { page } = await recapture((_, archive) => {
      Object.defineProperty(archive, "files", {
        get: () => ({ archive: "" }),
        set: () => {
          lib.reindex();
          lib.tag(archive.meta.id, ["kept"], ["new", "sea"]);
        },
      });
    }, [" new "]);
    expect(page.tags).toEqual(["kept"]);
    expect(metaOf(page).tags).toEqual(["kept"]);
  });

  it("leaves off a tag taken from it before the save lists it, though the version before it has that tag", async () => {
    const { v1, page } = await recapture((v1, archive) => {
      lib.tag(v1.id, ["gained"]);
      Object.defineProperty(archive, "files", {
        get: () => ({ archive: "" }),
        set: () => {
          lib.reindex();
          lib.tag(archive.meta.id, [], ["gained"]);
        },
      });
    });
    expect(lib.get(v1.id).tags).toEqual(["sea", "gained"]);
    expect(page.tags).toEqual(["sea", "new"]);
  });

  it("takes the indexed tags of a page whose folder holds another page", async () => {
    const { page } = await recapture((v1) => {
      const other = lib.search("zanzibarite")[0]!;
      lib.tag(other.id, ["not-mine"]);
      writeFileSync(lib.pathOf(v1, META_FILE), readFileSync(lib.pathOf(other, META_FILE), "utf8"));
    });
    expect(page.tags).toEqual(["sea", "new"]);
  });

  it("takes the tags of the latest version, though that one is dated after the capture, and stays a version of the one before it", async () => {
    const first = lib.list().find((p) => p.url === BELLS.url)!;
    await lib.importFile(file("later.html", save({ ...BELLS, body: "The bell, later.", savedAt: "2099-01-01T00:00:00Z" })), { tags: ["keepme"] });
    const { v1, page } = await recapture(() => {});
    expect(v1.capturedAt).toBe("2099-01-01T00:00:00.000Z");
    expect(page).toMatchObject({ version: 2, versionOf: first.id, tags: ["sea", "keepme", "new"] });
  });

  it("gives an older copy that is imported none of the tags of the newer version", async () => {
    const old = await lib.importFile(file("old.html", save({ ...BELLS, body: "The bell, before.", savedAt: "2020-01-01T00:00:00Z" })), { tags: ["old"] });
    expect(old).toMatchObject({ version: 1, versionOf: null, tags: ["old"] });
  });

  it("adds only the tags given with it to a page that is saved already", async () => {
    const stored = lib.list().find((p) => p.url === BELLS.url)!;
    const refused = recapture((v1) => void lib.tag(v1.id, [], ["sea"]), ["again"], save(BELLS));
    await expect(refused).rejects.toThrow(`already in the library as ${stored.id}`);
    expect(lib.get(stored.id).tags).toEqual(["again"]);
  });
});

describe("importHtml", () => {
  it("adds an archive page-archiver made elsewhere under its own URL and capture time, once", async () => {
    const page0 = save({ url: "https://moor.example/heather", title: "Heather on the Moor", body: "The heather turns purple in August.", savedAt: "2026-08-14T06:00:00Z" });
    const made = importHtml(page0.replace(/<!--[\s\S]*?-->/, ""), { url: "https://moor.example/heather", savedAt: new Date("2026-08-14T06:00:00Z"), reader: false });
    const { archive, page } = await lib.importHtml(made.html, { tags: ["moor"], source: "the Chrome extension" });
    expect(page).toMatchObject({ url: "https://moor.example/heather", capturedAt: "2026-08-14T06:00:00.000Z", version: 1, versions: 1, tags: ["moor"] });
    expect(archive.warnings).toEqual(made.meta.warnings);
    expect(readFileSync(lib.pathOf(page), "utf8")).toContain("The heather turns purple in August.");
    await expect(lib.importHtml(made.html)).rejects.toBeInstanceOf(AlreadySavedError);
    await expect(lib.importHtml(made.html)).rejects.toThrow(`already in the library as ${page.id}`);
  });

  it("a page the library holds becomes its next version, keeping the tags", async () => {
    const v1 = lib.search("zanzibarite")[0]!;
    const made = importHtml(save({ ...ARTICLES[1]!, body: "The zanzibarite shelf, behind a login.", savedAt: "2026-10-20T07:00:00Z" }), { reader: false });
    const { page } = await lib.importHtml(made.html, { url: v1.url, tags: ["login"] });
    expect(page).toMatchObject({ version: 2, versionOf: v1.id, tags: ["sea", "login"] });
  });

  it("gives the new version the tags the page has when it is listed, not when the import began", async () => {
    const v1 = lib.search("zanzibarite")[0]!;
    const made = importHtml(save({ ...ARTICLES[1]!, body: "The zanzibarite shelf, behind a login.", savedAt: "2026-10-20T07:00:00Z" }), { reader: false });
    const importing = lib.importHtml(made.html, { url: v1.url, tags: ["login"] });
    lib.tag(v1.id, ["added-during"], ["sea"]);
    expect((await importing).page).toMatchObject({ version: 2, versionOf: v1.id, tags: ["added-during", "login"] });
  });
});

describe("a library that must be there already", () => {
  it.each([
    ["no folder", () => {}],
    ["an empty folder", (dir: string) => mkdirSync(dir)],
    ["a folder of other files", (dir: string) => mkdirSync(join(dir, "2026", "holiday"), { recursive: true })],
    ["photos kept by year and month", (dir: string) => mkdirSync(join(dir, "2026", "05", "holiday"), { recursive: true })],
    ["a copy of an index under another name", (dir: string) => {
      mkdirSync(dir);
      writeFileSync(join(dir, `${DB_FILE}.backup`), "x");
    }],
    ["a file", (dir: string) => writeFileSync(dir, "x")],
  ])("is refused, and not made, when the path has %s", (_, make) => {
    const dir = join(tmp, "typo");
    make(dir);
    const before = existsSync(dir) && statSync(dir).isDirectory() ? readdirSync(dir) : existsSync(dir);
    expect(() => openLibrary(dir, { mustExist: true })).toThrow(`no library in ${dir}: `);
    expect(existsSync(dir) && statSync(dir).isDirectory() ? readdirSync(dir) : existsSync(dir)).toEqual(before);
  });

  it.each([
    ["only its index", () => readdirSync(lib.root).forEach((n) => n.startsWith(DB_FILE) || rmSync(join(lib.root, n), { recursive: true })), 3],
    ["only its captures", () => rmSync(join(lib.root, DB_FILE)), 3],
    ["only a delete that was killed", () => {
      const page = lib.search("zanzibarite")[0]!;
      renameSync(join(lib.root, page.dir), join(lib.root, `.deleting-${page.id}-1`));
      readdirSync(lib.root).forEach((n) => n.startsWith(".") || rmSync(join(lib.root, n), { recursive: true }));
    }, 1],
    ["only a delete that was cut short while it erased", () => {
      readdirSync(lib.root).forEach((n) => rmSync(join(lib.root, n), { recursive: true }));
      mkdirSync(join(lib.root, ".deleted-0half0half00-1"));
    }, 0],
    ["only a save that was killed", () => {
      readdirSync(lib.root).forEach((n) => rmSync(join(lib.root, n), { recursive: true }));
      writeFileSync(join(lib.root, ".saving-0half0half00-999999"), "2026/05/half-0half0half00");
    }, 0],
  ])("opens with %s", (_, strip, pages) => {
    lib.close();
    const { root } = lib;
    lib = openLibrary(root);
    strip();
    lib.close();
    lib = openLibrary(root, { mustExist: true });
    expect(lib.list()).toHaveLength(pages);
  });

  it("names the file an index left behind, when that is all there is", () => {
    const dir = join(tmp, "left");
    mkdirSync(dir);
    writeFileSync(join(dir, `${DB_FILE}-journal`), "x");
    expect(() => openLibrary(dir, { mustExist: true })).toThrow(`${DB_FILE}-journal is there without ${DB_FILE}`);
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

function holdWriteLock(): Database.Database {
  const other = new Database(join(lib.root, DB_FILE));
  other.exec("BEGIN IMMEDIATE");
  return other;
}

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

describe("tags", () => {
  it("writes tags to meta.json, so they survive a rebuild", () => {
    const page = lib.search("zanzibarite")[0]!;
    expect(lib.tag(page.id.slice(0, 5), ["kelp", "to-read", "kelp"], ["sea"]).tags).toEqual(["kelp", "to-read"]);
    expect((JSON.parse(readFileSync(lib.pathOf(page, META_FILE), "utf8")) as PageMeta).tags).toEqual(["kelp", "to-read"]);
    lib.reindex();
    expect(lib.list({ tags: ["to-read"] }).map((p) => p.id)).toEqual([page.id]);
    expect(lib.tag(page.id, [], [" to-read "]).tags).toEqual(["kelp"]);
  });

  it("has the new meta.json on the disk before it replaces the old one", () => {
    const page = lib.search("zanzibarite")[0]!;
    const inode = () => statSync(lib.pathOf(page, META_FILE)).ino;
    const old = inode();
    const flushed: Array<{ file: number; listed: number }> = [];
    const sync = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => void flushed.push({ file: fs.fstatSync(fd).ino, listed: inode() }));
    lib.tag(page.id, ["kelp"]);
    sync.mockRestore();
    expect(flushed).toEqual([{ file: inode(), listed: old }]);
  });

  it("refuses a page whose folder holds another page, and changes nothing", () => {
    const page = lib.search("zanzibarite")[0]!;
    const other = lib.list().find((p) => p.id !== page.id)!;
    const held = readFileSync(lib.pathOf(other, META_FILE), "utf8");
    writeFileSync(lib.pathOf(page, META_FILE), held);
    expect(() => lib.tag(page.id, ["kelp"])).toThrow(failure("tag-refused", `not tagged: ${page.dir} holds page ${other.id}, not ${page.id}; pa reindex lists each page under the folder that holds it`));
    expect(readFileSync(lib.pathOf(page, META_FILE), "utf8")).toBe(held);
    expect(lib.get(page.id).tags).toEqual(["sea"]);
  });

  it("refuses a page whose meta.json is gone, in the words of the reader of it", () => {
    const page = lib.search("zanzibarite")[0]!;
    rmSync(lib.pathOf(page, META_FILE));
    expect(() => lib.tag(page.id, ["kelp"])).toThrow(failure("tag-unreadable", /^no meta\.json \(an unfinished capture\)$/));
    expect(lib.get(page.id).tags).toEqual(["sea"]);
  });

  it("refuses a page the index places outside the library's own folders, and changes nothing", () => {
    const page = lib.search("zanzibarite")[0]!;
    const outside = join(tmp, "outside");
    renameSync(join(lib.root, page.dir), outside);
    const held = readFileSync(join(outside, META_FILE), "utf8");
    const dir = relative(lib.root, outside);
    lib.db.prepare("UPDATE pages SET dir = ? WHERE id = ?").run(dir, page.id);
    expect(() => lib.tag(page.id, ["kelp"])).toThrow(failure("tag-refused", `not tagged: ${dir} is not a page's folder in this library; pa reindex lists each page under the folder that holds it`));
    expect(readFileSync(join(outside, META_FILE), "utf8")).toBe(held);
    expect(lib.get(page.id).tags).toEqual(["sea"]);
  });

  it("keeps the tags another process adds while it waits to write", () => {
    const page = lib.search("zanzibarite")[0]!;
    const other = openLibrary(lib.root);
    const transaction = lib.db.transaction.bind(lib.db);
    const spy = vi.spyOn(lib.db, "transaction").mockImplementationOnce(((fn: () => unknown) => {
      other.tag(page.id, ["theirs"]);
      return transaction(fn);
    }) as never);
    try {
      expect(lib.tag(page.id, ["mine"]).tags).toEqual(["sea", "theirs", "mine"]);
    } finally {
      spy.mockRestore();
      other.close();
    }
    expect((JSON.parse(readFileSync(lib.pathOf(page, META_FILE), "utf8")) as PageMeta).tags).toEqual(["sea", "theirs", "mine"]);
  });

  it("changes nothing while another process holds the write lock", () => {
    const page = lib.search("zanzibarite")[0]!;
    const before = readFileSync(lib.pathOf(page, META_FILE), "utf8");
    reopen({ busyTimeoutMs: 50 });
    const other = holdWriteLock();
    try {
      expect(() => lib.tag(page.id, ["kelp"])).toThrow(/^database is locked$/);
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    expect(readFileSync(lib.pathOf(page, META_FILE), "utf8")).toBe(before);
    expect(lib.get(page.id).tags).toEqual(["sea"]);
  });

  it("says that the tags are saved, and how to list them, when the index cannot take them", () => {
    const page = lib.search("zanzibarite")[0]!;
    lib.db.exec("CREATE TRIGGER no_tags BEFORE UPDATE OF tags ON pages BEGIN SELECT RAISE(ABORT, 'no room'); END");
    expect(() => lib.tag(page.id, ["kelp"])).toThrow(failure("tags-unlisted", /^tags saved, but not indexed \(no room\): pa reindex lists them$/));
    lib.db.exec("DROP TRIGGER no_tags");
    expect(lib.get(page.id).tags).toEqual(["sea"]);
    lib.reindex();
    expect(lib.get(page.id).tags).toEqual(["sea", "kelp"]);
  });

  it("does not say the tags are saved when meta.json cannot be written", () => {
    const page = lib.search("zanzibarite")[0]!;
    const before = readFileSync(lib.pathOf(page, META_FILE), "utf8");
    chmodSync(join(lib.root, page.dir), 0o500);
    try {
      expect(() => lib.tag(page.id, ["kelp"])).toThrow(/^EACCES/);
    } finally {
      chmodSync(join(lib.root, page.dir), 0o700);
    }
    expect(readFileSync(lib.pathOf(page, META_FILE), "utf8")).toBe(before);
    expect(lib.get(page.id).tags).toEqual(["sea"]);
  });

  it.each([
    ["the id of another page", (id: string) => id, /^id \w{12} is already used by 2026\/05\/kelp-in-winter-/],
    ["an id of the wrong form", (id: string) => `${id}/..`, /^meta\.json has a malformed id: /],
  ])("a reindex skips and names a folder whose meta.json has %s", (_, idFor, reason) => {
    const page = lib.search("zanzibarite")[0]!;
    const dir = "2026/08/copied";
    cpSync(join(lib.root, page.dir), join(lib.root, dir), { recursive: true });
    const meta = JSON.parse(readFileSync(join(lib.root, dir, META_FILE), "utf8")) as PageMeta;
    writeFileSync(join(lib.root, dir, META_FILE), JSON.stringify({ ...meta, id: idFor(page.id) }));
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [{ dir, reason: expect.stringMatching(reason) }] });
    expect(lib.get(page.id).dir).toBe(page.dir);
  });

  it("refuses a meta.json whose tags are not a list, and leaves it as it is", () => {
    const page = lib.search("zanzibarite")[0]!;
    const path = lib.pathOf(page, META_FILE);
    const edited = JSON.stringify({ ...(JSON.parse(readFileSync(path, "utf8")) as object), tags: "news" });
    writeFileSync(path, edited);
    expect(() => lib.tag(page.id, ["x"])).toThrow("meta.json tags is not a list of strings");
    expect(readFileSync(path, "utf8")).toBe(edited);
  });

  it("finds pages by unique id prefix and refuses an unknown or ambiguous one", () => {
    const [p] = lib.list();
    expect(lib.get(p!.id.slice(0, 6)).id).toBe(p!.id);
    expect(() => lib.get("zzzzzzzz")).toThrow(/no page/);
    expect(() => lib.get("ab")).toThrow(/not a page id/);
  });

  it("refuses a prefix two page ids share, and remove by it deletes nothing", () => {
    const base = lib.list()[0]!;
    const baseDir = lib.pathOf(base, "");
    const folders = ["abcd1111xxxx", "abcd2222xxxx"].map((id, i) => {
      const dir = join(lib.root, "2026/08", `twin-${id}`);
      mkdirSync(dir, { recursive: true });
      const meta = JSON.parse(readFileSync(join(baseDir, META_FILE), "utf8")) as PageMeta;
      writeFileSync(join(dir, META_FILE), JSON.stringify({ ...meta, id, url: `https://twins.example/${i}`, capturedAt: "2026-08-02T10:00:00Z" }));
      writeFileSync(join(dir, ARCHIVE_FILE), readFileSync(join(baseDir, ARCHIVE_FILE)));
      return dir;
    });
    lib.reindex();
    expect(lib.get("abcd1111xxxx").id).toBe("abcd1111xxxx");
    expect(() => lib.get("abcd")).toThrow(/more than one page id starts with abcd/);
    expect(() => lib.remove("abcd")).toThrow(/more than one page id starts with abcd/);
    for (const dir of folders) expect(existsSync(dir), dir).toBe(true);
  });
});

const leftovers = () => readdirSync(lib.root).filter((n) => n.startsWith(".delet"));
const idIn = (dir: string) => (JSON.parse(readFileSync(join(dir, META_FILE), "utf8")) as PageMeta).id;

function reopen(opts?: Parameters<typeof openLibrary>[1]): void {
  lib.close();
  lib = openLibrary(lib.root, opts);
}

describe("remove", () => {
  it("deletes the capture's folder and its index rows, and a rebuild does not bring it back", () => {
    const page = lib.search("zanzibarite")[0]!;
    const folder = lib.pathOf(page, "");
    expect(lib.remove(page.id).id).toBe(page.id);
    expect(existsSync(folder)).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(() => lib.get(page.id)).toThrow(/no page/);
    expect(() => lib.search("zanzibarite")).not.toThrow();
    expect(lib.search("zanzibarite")).toEqual([]);
    expect(lib.list()).toHaveLength(2);
    lib.reindex();
    expect(lib.list()).toHaveLength(2);
    expect(lib.search("zanzibarite")).toEqual([]);
    expect(() => lib.remove(page.id)).toThrow(/no page/);
  });

  it("a folder already gone from the disk still leaves the index", () => {
    const page = lib.search("zanzibarite")[0]!;
    rmSync(lib.pathOf(page, ""), { recursive: true });
    lib.remove(page.id);
    expect(() => lib.get(page.id)).toThrow(/no page/);
  });

  it("deleting version 1 keeps version 2 and renumbers it", async () => {
    const v1 = lib.search("zanzibarite")[0]!;
    const v2 = await lib.importFile(file("again.html", save({ ...ARTICLES[1]!, body: "The zanzibarite shelf again.", savedAt: "2026-09-02T09:00:00Z" })));
    lib.remove(v1.id);
    expect(lib.get(v2.id)).toMatchObject({ version: 1, versions: 1 });
    expect(lib.search("zanzibarite").map((h) => h.id)).toEqual([v2.id]);
  });

  it("finds a page whose folder was renamed, and deletes that folder", () => {
    const page = lib.search("zanzibarite")[0]!;
    const renamed = join(lib.root, "2026/05/my kelp page");
    renameSync(lib.pathOf(page, ""), renamed);
    const broken = join(lib.root, "2026/05/broken-bbbbbbbbbbbb");
    mkdirSync(broken);
    lib.remove(page.id);
    expect(existsSync(renamed)).toBe(false);
    expect(existsSync(broken)).toBe(true);
    expect(leftovers()).toEqual([]);
    expect(lib.reindex().indexed).toBe(2);
  });

  it("deletes the folder the index names, not a copy of it in another folder", () => {
    const page = lib.search("zanzibarite")[0]!;
    const copy = join(lib.root, "2026/05/copy");
    cpSync(lib.pathOf(page, ""), copy, { recursive: true });
    lib.remove(page.id);
    expect(existsSync(lib.pathOf(page, ""))).toBe(false);
    expect(idIn(copy)).toBe(page.id);
    expect(lib.list()).toHaveLength(2);
  });

  it("leaves another page's folder alone when it stands where the page's own was", () => {
    const [kelp, bell] = [lib.search("zanzibarite")[0]!, lib.search("ledger")[0]!];
    const moved = join(lib.root, "2026/05/moved");
    renameSync(lib.pathOf(kelp, ""), moved);
    renameSync(lib.pathOf(bell, ""), lib.pathOf(kelp, ""));
    lib.remove(kelp.id);
    expect(idIn(lib.pathOf(kelp, ""))).toBe(bell.id);
    expect(existsSync(moved)).toBe(false);
    lib.reindex();
    expect(lib.list().map((p) => p.id)).toContain(bell.id);
  });

  it.each(["../outside", "2026/05/..", "2026/05/x/.."])("never deletes a folder that is no capture's place, though the index says %s", (dir) => {
    const page = lib.search("zanzibarite")[0]!;
    const outside = join(lib.root, dir);
    for (const f of [META_FILE, ARCHIVE_FILE]) cpSync(lib.pathOf(page, f), join(outside, f));
    lib.db.prepare("UPDATE pages SET dir = ? WHERE id = ?").run(dir, page.id);
    lib.remove(page.id);
    expect(existsSync(join(outside, ARCHIVE_FILE))).toBe(true);
    expect(existsSync(lib.pathOf(page, ""))).toBe(false);
  });

  it.each([
    ["its meta.json cannot be read", (own: string) => writeFileSync(join(own, META_FILE), "{ not json")],
    [
      "its meta.json cannot be read and the index names another folder",
      (own: string, id: string) => {
        writeFileSync(join(own, META_FILE), "{ not json");
        lib.db.prepare("UPDATE pages SET dir = '2026/05/elsewhere' WHERE id = ?").run(id);
      },
    ],
    [
      "its meta.json cannot be read and its folder has a name of its own",
      (own: string) => {
        const renamed = join(lib.root, "2026/05/renamed");
        renameSync(own, renamed);
        lib.reindex();
        writeFileSync(join(renamed, META_FILE), "{ not json");
      },
    ],
    [
      "its folder was renamed and its meta.json cannot be read",
      (own: string) => {
        const renamed = join(lib.root, "2026/05/renamed");
        renameSync(own, renamed);
        writeFileSync(join(renamed, META_FILE), "{ not json");
      },
    ],
    [
      "its meta.json cannot be read and a copy stands in another folder",
      (own: string) => {
        const renamed = join(lib.root, "2026/05/renamed");
        renameSync(own, renamed);
        lib.reindex();
        cpSync(renamed, join(lib.root, "2026/05/copy"), { recursive: true });
        writeFileSync(join(renamed, META_FILE), "{ not json");
      },
    ],
    [
      "a folder named after it cannot be read and a copy stands in another folder",
      (own: string, id: string) => {
        cpSync(own, join(lib.root, "2026/05/copy"), { recursive: true });
        renameSync(own, join(lib.root, `2026/05/renamed-${id}`));
        writeFileSync(join(lib.root, `2026/05/renamed-${id}`, META_FILE), "{ not json");
      },
    ],
    [
      "two other folders hold its id",
      (own: string) => {
        cpSync(own, join(lib.root, "2026/05/copy"), { recursive: true });
        renameSync(own, join(lib.root, "2026/05/renamed"));
      },
    ],
  ])("refuses, and deletes nothing, when %s", (_, change) => {
    const page = lib.search("zanzibarite")[0]!;
    change(lib.pathOf(page, ""), page.id);
    const before = readdirSync(join(lib.root, "2026/05"));
    expect(() => lib.remove(page.id)).toThrow(/not deleted/);
    expect(readdirSync(join(lib.root, "2026/05"))).toEqual(before);
    expect(lib.get(page.id).id).toBe(page.id);
  });

  it.each([
    ["never moves the files when a writer holds the lock", "BEGIN IMMEDIATE", true],
    ["puts the files back when a reader stops the commit", "BEGIN; SELECT * FROM pages", false],
  ])("%s", (_, sql, untouched) => {
    reopen({ busyTimeoutMs: 100 });
    const page = lib.search("zanzibarite")[0]!;
    const monthChanged = () => statSync(join(lib.root, "2026/05")).mtimeMs;
    const before = monthChanged();
    const other = new Database(join(lib.root, DB_FILE));
    try {
      other.exec(sql);
      expect(() => lib.remove(page.id)).toThrow(/database is locked/);
      if (untouched) expect(monthChanged()).toBe(before);
    } finally {
      other.close();
    }
    expect(existsSync(lib.pathOf(page))).toBe(true);
    expect(leftovers()).toEqual([]);
    expect(lib.reindex().indexed).toBe(3);
    lib.remove(page.id);
    expect(existsSync(lib.pathOf(page))).toBe(false);
  });

  it("deletes a page that another process put back while it was being deleted", () => {
    const page = lib.search("zanzibarite")[0]!;
    const exec = lib.db.exec.bind(lib.db);
    let commits = 0;
    lib.db.exec = (sql) => {
      exec(sql);
      if (sql === "COMMIT" && ++commits === 1) openLibrary(lib.root).close();
      return lib.db;
    };
    expect(lib.remove(page.id).id).toBe(page.id);
    expect(commits).toBe(2);
    expect(existsSync(lib.pathOf(page, ""))).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(lib.list()).toHaveLength(2);
  });

  it("deletes a page that another process listed again and had not yet put back", () => {
    const page = lib.search("zanzibarite")[0]!;
    const other = openLibrary(lib.root);
    const transaction = other.db.transaction.bind(other.db);
    let made = 0;
    const killed = () => {
      throw new Error("killed");
    };
    other.db.transaction = ((run: () => void) => transaction(++made === 2 ? killed : run)) as typeof other.db.transaction;
    const exec = lib.db.exec.bind(lib.db);
    let commits = 0;
    lib.db.exec = (sql) => {
      exec(sql);
      if (sql === "COMMIT" && ++commits === 1) expect(() => other.reindex()).toThrow("killed");
      return lib.db;
    };
    expect(lib.remove(page.id).id).toBe(page.id);
    other.close();
    expect(commits).toBe(2);
    expect(existsSync(lib.pathOf(page, ""))).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(lib.list()).toHaveLength(2);
  });

  it("is done when another process put the page back and deleted it meanwhile", () => {
    const page = lib.search("zanzibarite")[0]!;
    const exec = lib.db.exec.bind(lib.db);
    let commits = 0;
    lib.db.exec = (sql) => {
      exec(sql);
      if (sql === "COMMIT" && ++commits === 1) {
        const other = openLibrary(lib.root);
        other.remove(page.id);
        other.close();
      }
      return lib.db;
    };
    expect(lib.remove(page.id).id).toBe(page.id);
    expect(leftovers()).toEqual([]);
    expect(lib.list()).toHaveLength(2);
  });

  it("erases the files though another process starts reading the index once the delete is committed", () => {
    reopen({ busyTimeoutMs: 100 });
    const page = lib.search("zanzibarite")[0]!;
    const other = new Database(join(lib.root, DB_FILE));
    const exec = lib.db.exec.bind(lib.db);
    lib.db.exec = (sql) => {
      exec(sql);
      if (sql === "COMMIT") other.exec("BEGIN; SELECT * FROM pages");
      return lib.db;
    };
    try {
      expect(lib.remove(page.id).id).toBe(page.id);
    } finally {
      other.close();
    }
    expect(leftovers()).toEqual([]);
    expect(lib.list()).toHaveLength(2);
  });

  it("says why when the index is locked before the folder is marked deleted, and the next open brings the page back", () => {
    reopen({ busyTimeoutMs: 100 });
    const page = lib.search("zanzibarite")[0]!;
    const other = new Database(join(lib.root, DB_FILE));
    const exec = lib.db.exec.bind(lib.db);
    lib.db.exec = (sql) => {
      exec(sql);
      if (sql === "COMMIT") other.exec("BEGIN IMMEDIATE");
      return lib.db;
    };
    try {
      expect(() => lib.remove(page.id)).toThrow(failure("delete-unfinished", /left the list, but its files are still in \.deleting-.*database is locked.*pa reindex puts them back/));
    } finally {
      other.close();
    }
    reopen();
    expect(existsSync(lib.pathOf(page))).toBe(true);
    expect(lib.get(page.id).dir).toBe(page.dir);
  });

  it("puts the files back before it lets another process write", () => {
    reopen({ busyTimeoutMs: 100 });
    const page = lib.search("zanzibarite")[0]!;
    const exec = lib.db.exec.bind(lib.db);
    const back: boolean[] = [];
    lib.db.exec = (sql) => {
      if (sql === "ROLLBACK") back.push(existsSync(lib.pathOf(page)));
      return exec(sql);
    };
    const other = new Database(join(lib.root, DB_FILE));
    try {
      other.exec("BEGIN; SELECT * FROM pages");
      expect(() => lib.remove(page.id)).toThrow(/database is locked/);
    } finally {
      other.close();
    }
    expect(back).toEqual([true]);
  });

  it("puts the files back when the database has already rolled the delete back", () => {
    const page = lib.search("zanzibarite")[0]!;
    const exec = lib.db.exec.bind(lib.db);
    lib.db.exec = (sql) => {
      if (sql !== "COMMIT") return exec(sql);
      exec("ROLLBACK");
      throw new Error("disk full");
    };
    expect(() => lib.remove(page.id)).toThrow(/^disk full$/);
    expect(existsSync(lib.pathOf(page))).toBe(true);
    expect(lib.get(page.id).id).toBe(page.id);
  });

  it("says why when the folder cannot be marked deleted, and the next open brings the page back", () => {
    const page = lib.search("zanzibarite")[0]!;
    const exec = lib.db.exec.bind(lib.db);
    lib.db.exec = (sql) => {
      exec(sql);
      if (sql === "COMMIT") chmodSync(lib.root, 0o555);
      return lib.db;
    };
    try {
      expect(() => lib.remove(page.id)).toThrow(failure("delete-unfinished", /left the list, but its files are still in \.deleting-.*EACCES.*pa reindex puts them back/));
    } finally {
      chmodSync(lib.root, 0o755);
    }
    reopen();
    expect(lib.get(page.id).dir).toBe(page.dir);
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("names both faults and the folder when the files cannot be put back", () => {
    const page = lib.search("zanzibarite")[0]!;
    const exec = lib.db.exec.bind(lib.db);
    lib.db.exec = (sql) => {
      if (sql !== "COMMIT") return exec(sql);
      mkdirSync(lib.pathOf(page, "in the way"), { recursive: true });
      throw new Error("disk full");
    };
    expect(() => lib.remove(page.id)).toThrow(failure("delete-undone", /^disk full; the files of .* are still in \.deleting-.*pa reindex/));
    lib.db.exec = exec;
    expect(lib.get(page.id).id).toBe(page.id);
    rmSync(lib.pathOf(page, ""), { recursive: true });
    expect(lib.reindex()).toMatchObject({ indexed: 3, skipped: [] });
  });

  it.each([
    ["moved", 0o555],
    ["looked into", 0o444],
  ])("fails and keeps the page listed when its folder cannot be %s", (_, mode) => {
    const page = lib.search("zanzibarite")[0]!;
    const month = join(lib.root, "2026/05");
    chmodSync(month, mode);
    try {
      expect(() => lib.remove(page.id)).toThrow(/^EACCES(?!.*still in)/);
    } finally {
      chmodSync(month, 0o755);
    }
    expect(lib.get(page.id).id).toBe(page.id);
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("says so when the files cannot be erased, and the next reindex that can erases them", () => {
    const page = lib.search("zanzibarite")[0]!;
    const stuck = lib.pathOf(page, "stuck");
    mkdirSync(stuck);
    writeFileSync(join(stuck, "file"), "x");
    chmodSync(stuck, 0o555);
    expect(() => lib.remove(page.id)).toThrow(failure("delete-unerased", /left the library, but its files are still in \.deleted-.*pa reindex/));
    const [left] = leftovers();
    try {
      expect(lib.reindex()).toMatchObject({ indexed: 2, skipped: [{ dir: left }] });
    } finally {
      chmodSync(join(lib.root, left!, "stuck"), 0o755);
    }
    expect(lib.reindex().skipped).toEqual([]);
    expect(leftovers()).toEqual([]);
  });
});

describe("a delete that was killed", () => {
  const settle = { "the next open": () => reopen(), "a reindex": () => void lib.reindex() };
  const kill = (page: { id: string; dir: string }) => renameSync(join(lib.root, page.dir), join(lib.root, `.deleting-${page.id}-99999`));

  it.each(Object.entries(settle))("before the page left the index is undone by %s", (_, run) => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    rmSync(join(lib.root, "2026/05"), { recursive: true });
    run();
    expect(idIn(lib.pathOf(page, ""))).toBe(page.id);
    expect(lib.search("zanzibarite").map((p) => p.id)).toEqual([page.id]);
    expect(leftovers()).toEqual([]);
  });

  it.each(Object.entries(settle))("once the page was marked deleted is finished by %s", (_, run) => {
    const page = lib.search("zanzibarite")[0]!;
    renameSync(lib.pathOf(page, ""), join(lib.root, `.deleted-${page.id}-99999`));
    removeIndexed(lib.db, page.id);
    run();
    expect(leftovers()).toEqual([]);
    expect(lib.list()).toHaveLength(2);
  });

  it.each([
    ["has lost the page", () => reopen()],
    ["has lost the page, by a reindex", () => void lib.reindex()],
    [
      "is of another schema version",
      () => {
        lib.db.pragma("user_version = 1");
        reopen();
      },
    ],
    [
      "is gone",
      () => {
        rmSync(join(lib.root, DB_FILE));
        reopen();
      },
    ],
  ])("is undone, not finished, when the index %s", (_, run) => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    removeIndexed(lib.db, page.id);
    run();
    expect(leftovers()).toEqual([]);
    expect(lib.search("zanzibarite").map((p) => p.dir)).toEqual([page.dir]);
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("keeps the files, and says so, while another folder is in their place", () => {
    const [kelp, bell] = [lib.search("zanzibarite")[0]!, lib.search("ledger")[0]!];
    kill(kelp);
    renameSync(lib.pathOf(bell, ""), lib.pathOf(kelp, ""));
    const left = [`.deleting-${kelp.id}-99999`];
    for (let i = 0; i < 2; i++) {
      expect(lib.reindex()).toMatchObject({ skipped: [{ dir: left[0], reason: expect.stringContaining(`${kelp.dir} is in the way`) }] });
      expect(lib.list()).toHaveLength(2);
      reopen();
      expect(leftovers()).toEqual(left);
    }
    expect(idIn(lib.pathOf(kelp, ""))).toBe(bell.id);
    renameSync(lib.pathOf(kelp, ""), lib.pathOf(bell, ""));
    reopen();
    expect(leftovers()).toEqual([]);
    expect(lib.search("zanzibarite").map((p) => p.id)).toEqual([kelp.id]);
  });

  it("does not list a page the index has lost while another folder is in its place", () => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    removeIndexed(lib.db, page.id);
    mkdirSync(lib.pathOf(page, ""));
    reopen();
    expect(leftovers()).toHaveLength(1);
    expect(lib.list()).toHaveLength(2);
    expect(lib.reindex().skipped).toContainEqual({ dir: leftovers()[0], reason: expect.stringContaining("is in the way") });
  });

  it("is undone though a copy of the page stands in another folder", () => {
    const page = lib.search("zanzibarite")[0]!;
    cpSync(lib.pathOf(page, ""), join(lib.root, "2026/05/copy"), { recursive: true });
    kill(page);
    reopen();
    expect(leftovers()).toEqual([]);
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("is undone to the folder the index names, though its meta.json is damaged", () => {
    const page = lib.search("zanzibarite")[0]!;
    renameSync(lib.pathOf(page, ""), join(lib.root, "2026/05/renamed"));
    lib.reindex();
    writeFileSync(join(lib.root, "2026/05/renamed", META_FILE), "{ not json");
    kill({ id: page.id, dir: "2026/05/renamed" });
    reopen();
    expect(leftovers()).toEqual([]);
    expect(existsSync(join(lib.root, "2026/05/renamed", META_FILE))).toBe(true);
    expect(lib.get(page.id).dir).toBe("2026/05/renamed");
  });

  it.each([
    [
      "a reader stops the commit",
      () => {
        const other = new Database(join(lib.root, DB_FILE));
        other.exec("BEGIN; SELECT * FROM pages");
        return () => other.close();
      },
    ],
    [
      "its files cannot be read",
      (left: string) => {
        chmodSync(join(left, "archive.html"), 0);
        chmodSync(join(left, "reader.html"), 0);
        return () => {
          chmodSync(join(left, "archive.html"), 0o644);
          chmodSync(join(left, "reader.html"), 0o644);
        };
      },
    ],
  ])("of a page the index has lost waits for a later open when %s", (_, block) => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    removeIndexed(lib.db, page.id);
    const unblock = block(join(lib.root, `.deleting-${page.id}-99999`));
    try {
      reopen();
      expect(leftovers()).toHaveLength(1);
      expect(existsSync(lib.pathOf(page))).toBe(false);
    } finally {
      unblock();
    }
    reopen();
    expect(leftovers()).toEqual([]);
    expect(lib.search("zanzibarite").map((p) => p.dir)).toEqual([page.dir]);
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("lists a page the index has lost before its files move back", () => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    removeIndexed(lib.db, page.id);
    chmodSync(join(lib.root, "2026/05"), 0o555);
    try {
      reopen();
    } finally {
      chmodSync(join(lib.root, "2026/05"), 0o755);
    }
    expect(lib.get(page.id).dir).toBe(page.dir);
    expect(leftovers()).toHaveLength(1);
    expect(lib.reindex()).toMatchObject({ indexed: 3, skipped: [] });
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("is finished by deleting the page again, though another process puts it back meanwhile", () => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    const exec = lib.db.exec.bind(lib.db);
    let commits = 0;
    lib.db.exec = (sql) => {
      exec(sql);
      if (sql === "COMMIT" && ++commits === 1) openLibrary(lib.root).close();
      return lib.db;
    };
    lib.remove(page.id);
    expect(existsSync(lib.pathOf(page))).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(lib.list()).toHaveLength(2);
  });

  it("keeps the files when the page is deleted again while a copy stands in another folder", () => {
    const page = lib.search("zanzibarite")[0]!;
    cpSync(lib.pathOf(page, ""), join(lib.root, "2026/05/copy"), { recursive: true });
    kill(page);
    expect(() => lib.remove(page.id)).toThrow(/more than one folder holds page .*\.deleting-.*not deleted/);
    expect(leftovers()).toHaveLength(1);
    expect(existsSync(join(lib.root, "2026/05/copy"))).toBe(true);
    expect(lib.get(page.id).id).toBe(page.id);
  });

  it("is undone inside the library, though the index names a place outside it", () => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    lib.db.prepare("UPDATE pages SET dir = '../outside' WHERE id = ?").run(page.id);
    reopen();
    expect(existsSync(join(lib.root, "../outside"))).toBe(false);
    expect(lib.get(page.id).dir).toBe(page.dir);
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("is finished by deleting the page again", () => {
    const [page, other] = [lib.search("zanzibarite")[0]!, lib.search("ledger")[0]!];
    kill(page);
    kill(other);
    lib.remove(page.id);
    expect(leftovers()).toEqual([`.deleting-${other.id}-99999`]);
    expect(() => lib.get(page.id)).toThrow(/no page/);
  });

  it("is settled under the write lock", () => {
    kill(lib.search("zanzibarite")[0]!);
    const { db } = lib;
    const other = new Database(join(lib.root, DB_FILE), { timeout: 0 });
    const prepare = db.prepare.bind(db);
    const tries: string[] = [];
    db.prepare = ((sql: string) => {
      if (sql === "SELECT dir FROM pages WHERE id = ?") {
        try {
          other.exec("BEGIN IMMEDIATE; ROLLBACK");
          tries.push("written");
        } catch (err) {
          tries.push((err as { code: string }).code);
        }
      }
      return prepare(sql);
    }) as typeof db.prepare;
    lib.reindex();
    other.close();
    expect(tries).toEqual(["SQLITE_BUSY", "SQLITE_BUSY"]);
  });

  it("does not hold up opening the library while another process writes", () => {
    const page = lib.search("zanzibarite")[0]!;
    kill(page);
    const other = holdWriteLock();
    try {
      const started = Date.now();
      reopen({ busyTimeoutMs: 5000 });
      expect(Date.now() - started).toBeLessThan(2500);
      expect(lib.db.pragma("busy_timeout", { simple: true })).toBe(5000);
      expect(leftovers()).toHaveLength(1);
    } finally {
      other.close();
    }
  });
});

describe("a killed delete's folder that holds another page", () => {
  let page: PageRecord;
  let other: PageRecord;
  let name: string;

  beforeEach(() => {
    [page, other] = lib.list() as [PageRecord, PageRecord];
    name = `.deleting-${page.id}-99999`;
    rmSync(lib.pathOf(page, ""), { recursive: true });
    renameSync(lib.pathOf(other, ""), join(lib.root, name));
  });

  it("is not erased by a delete", () => {
    expect(() => lib.remove(page.id)).toThrow(`${name} holds page ${other.id}: not deleted`);
    expect(leftovers()).toEqual([name]);
  });

  it("is not erased by a delete when its meta.json cannot be read", () => {
    writeFileSync(join(lib.root, name, META_FILE), "{ not json");
    expect(() => lib.remove(page.id)).toThrow(failure("delete-unreadable", `${name} cannot be checked`));
    expect(leftovers()).toEqual([name]);
  });

  it("refuses the delete of the page it holds, and keeps that page listed", () => {
    expect(() => lib.remove(other.id)).toThrow(`${name} holds page ${other.id}: not deleted`);
    expect(lib.get(other.id).id).toBe(other.id);
  });

  it.each([
    ["can", () => {}],
    ["cannot", () => writeFileSync(join(lib.root, name, META_FILE), "{ not json")],
  ])("does not hold up the delete of a third page when its meta.json %s be read", (_, prepare) => {
    const third = lib.list()[2]!;
    prepare();
    lib.remove(third.id);
    expect(existsSync(lib.pathOf(third, ""))).toBe(false);
    expect(leftovers()).toEqual([name]);
  });

  it.each([
    ["listed", () => {}],
    ["not listed", () => removeIndexed(lib.db, page.id)],
  ])("is reported, not put back, when the page it is named after is %s", (_, prepare) => {
    prepare();
    lib.close();
    lib = openLibrary(lib.root);
    expect(leftovers()).toEqual([name]);
    expect(existsSync(lib.pathOf(page, ""))).toBe(false);
    expect(lib.reindex().skipped).toContainEqual({ dir: name, reason: expect.stringContaining(`holds page ${other.id}`) });
    expect(leftovers()).toEqual([name]);
  });
});

function startDuringScan(begin: () => void): void {
  const early = `.saving-cccccccccccc-${process.pid}`;
  writeFileSync(join(lib.root, early), "2026/08/none-cccccccccccc");
  const kill = process.kill.bind(process);
  const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    spy.mockRestore();
    rmSync(join(lib.root, early));
    begin();
    return kill(pid, signal);
  });
}

describe("the way out that a refused delete names", () => {
  const damage = (dir: string) => writeFileSync(join(lib.root, dir, META_FILE), "{ not json");
  const DAMAGED = "Expected property name or '}' in JSON at position 2 (line 1 column 3)";
  const move = (from: string, to: string) => renameSync(join(lib.root, from), join(lib.root, to));
  const moveOut = (dir: string) => renameSync(join(lib.root, dir), join(tmp, `out-${dir.replaceAll("/", "-")}`));
  const refusal = (id: string, kind: LibraryErrorKind): string => {
    try {
      lib.remove(id);
    } catch (err) {
      expect(err).toHaveProperty("kind", kind);
      return (err as Error).message;
    }
    throw new Error("the delete was not refused");
  };
  const listed = () => lib.list().map((p) => p.id).sort();
  let page: PageRecord;
  let other: PageRecord;
  let third: PageRecord;
  let left: string;

  beforeEach(() => {
    page = lib.search("zanzibarite")[0]!;
    other = lib.search("ledger")[0]!;
    third = lib.list().find((p) => p.id !== page.id && p.id !== other.id)!;
    left = `.deleting-${page.id}-99999`;
  });

  it.each([
    ["the page's own folder", () => page.dir, () => {}],
    ["a killed delete's folder", () => left, () => move(page.dir, left)],
  ])("is to repair %s, or to move it out, when it cannot be read", (_, place, prepare) => {
    prepare();
    const dir = place();
    const meta = readFileSync(join(lib.root, dir, META_FILE), "utf8");
    damage(dir);
    expect(refusal(page.id, "delete-unreadable")).toBe(`${dir} cannot be checked (${DAMAGED}): not deleted; repair it or move it out of the library, then delete the page again`);
    moveOut(dir);
    lib.remove(page.id);
    expect(listed()).toEqual([other.id, third.id].sort());

    renameSync(join(tmp, `out-${dir.replaceAll("/", "-")}`), join(lib.root, page.dir));
    writeFileSync(join(lib.root, page.dir, META_FILE), meta);
    lib.reindex();
    lib.remove(page.id);
    expect(existsSync(lib.pathOf(page, ""))).toBe(false);
  });

  it("is to repair a folder, on one line, while a save writes another one", () => {
    const path = lib.pathOf(page, META_FILE);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), capturedAt: "bad\nskipped 2026/x" }));
    writeFileSync(join(lib.root, `.saving-bbbbbbbbbbbb-${process.pid}`), "2026/08/new-bbbbbbbbbbbb");
    expect(refusal(page.id, "delete-unreadable")).toMatch(/ cannot be checked \([^\n]*: bad\): not deleted; repair it or move it out of the library, then delete the page again$/);
  });

  it("is to repair a killed delete's folder where it is", () => {
    move(page.dir, left);
    const path = join(lib.root, left, META_FILE);
    const meta = readFileSync(path, "utf8");
    damage(left);
    expect(refusal(page.id, "delete-unreadable")).toContain("; repair it or");
    writeFileSync(path, meta);
    lib.remove(page.id);
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
    expect(existsSync(join(lib.root, left))).toBe(false);
  });

  it.each([
    ["the page the folder is named after", () => page, () => [other.id, third.id]],
    ["the page the folder holds", () => other, () => [third.id]],
  ])("is to move a mislabelled folder to its page's place, when %s is deleted", (_, target, kept) => {
    moveOut(page.dir);
    move(other.dir, left);
    const { id } = target();
    expect(refusal(id, "delete-mislabelled")).toBe(`${left} holds page ${other.id}: not deleted; move it to ${other.dir}, delete the page again, then run pa reindex`);
    move(left, other.dir);
    lib.remove(id);
    lib.reindex();
    expect(listed()).toEqual([...kept()].sort());
  });

  it("is a place the scan reads when the index has lost the page the folder holds, or names a taken one", () => {
    moveOut(page.dir);
    const own = other.dir;
    move(own, left);
    for (const change of [() => removeIndexed(lib.db, other.id), () => indexEntry(lib.db, { ...readCaptureFolder(lib.root, left), dir: third.dir })]) {
      change();
      expect(refusal(page.id, "delete-mislabelled")).toContain(`; move it to ${own}, delete`);
    }
    move(left, own);
    lib.remove(page.id);
    lib.reindex();
    expect(listed()).toEqual([other.id, third.id].sort());
  });

  it.each([
    ["in its own place", () => {}],
    ["in its own place but not listed", () => removeIndexed(lib.db, other.id)],
    [
      "in a renamed folder",
      () => {
        move(other.dir, "2026/07/renamed");
        lib.reindex();
      },
    ],
  ])("is to move a mislabelled folder out of the library when its page is there too, %s", (_, prepare) => {
    cpSync(lib.pathOf(other, ""), join(lib.root, left), { recursive: true });
    prepare();
    expect(refusal(page.id, "delete-mislabelled")).toBe(`${left} holds page ${other.id}: not deleted; move it out of the library, delete the page again, then run pa reindex`);
    moveOut(left);
    lib.remove(page.id);
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
    expect(listed()).toEqual([other.id, third.id].sort());
  });

  it.each([
    ["an empty folder", () => {}, () => "no meta.json (an unfinished capture); repair it or move it out"],
    ["a copy that lost its archive", (dir: string) => cpSync(join(lib.root, left, META_FILE), join(lib.root, dir, META_FILE)), (free: string) => `id ${other.id} is already used by ${free}; move it out`],
  ])("is a free name beside the page's place when %s is there", (_, fill, reason) => {
    const own = other.dir;
    move(own, left);
    mkdirSync(join(lib.root, own));
    fill(own);
    mkdirSync(join(lib.root, dirname(own), `moved-2-${basename(own)}`));
    const free = `${dirname(own)}/moved-3-${basename(own)}`;
    expect(refusal(page.id, "delete-mislabelled")).toBe(`${left} holds page ${other.id}: not deleted; move it to ${free}, delete the page again, then run pa reindex`);
    move(left, free);
    lib.remove(page.id);
    expect(lib.reindex().skipped).toContainEqual({ dir: own, reason: `${reason(free)} of the library, then run pa reindex again` });
    moveOut(own);
    lib.reindex();
    expect(listed()).toEqual([other.id, third.id].sort());
    expect(existsSync(lib.pathOf(lib.get(other.id)))).toBe(true);
  });

  it("names the month folder to make when it is gone", () => {
    const month = "2026/09";
    moveOut(page.dir);
    move(other.dir, left);
    const path = join(lib.root, left, META_FILE);
    const meta = JSON.parse(readFileSync(path, "utf8")) as PageMeta;
    writeFileSync(path, JSON.stringify({ ...meta, capturedAt: "2026-09-10T00:00:00.000Z" }));
    const home = `${month}/${basename(other.dir)}`;
    expect(refusal(page.id, "delete-mislabelled")).toContain(`; make the folder ${month} and move it to ${home}, delete`);
    mkdirSync(join(lib.root, month));
    move(left, home);
    lib.remove(page.id);
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
  });

  it.each([
    ["began before the scan", "before"],
    ["began during the scan", "during"],
    ["ended during the scan", "ended"],
  ])("is to wait for a save that %s", (_, when) => {
    const dir = "2026/08/new-bbbbbbbbbbbb";
    const begin = () => {
      mkdirSync(join(lib.root, dir), { recursive: true });
      writeFileSync(join(lib.root, `.saving-bbbbbbbbbbbb-${process.pid}`), dir);
    };
    moveOut(page.dir);
    if (when === "during") {
      mkdirSync(join(lib.root, dir), { recursive: true });
      startDuringScan(begin);
    } else begin();
    if (when === "ended") {
      const parse = JSON.parse;
      const spy = vi.spyOn(JSON, "parse").mockImplementation((text: string) => {
        if (text.includes('"capturedAt"')) {
          spy.mockRestore();
          rmSync(join(lib.root, `.saving-bbbbbbbbbbbb-${process.pid}`));
        }
        return parse(text) as unknown;
      });
    }
    expect(refusal(page.id, "delete-saving")).toBe(`${dir} is still being saved: not deleted; delete the page again when that save ends; if no save is running, repair it or move it out of the library, then delete the page again`);
    cpSync(lib.pathOf(other, ""), join(lib.root, dir), { recursive: true });
    writeFileSync(join(lib.root, dir, META_FILE), JSON.stringify({ ...JSON.parse(readFileSync(lib.pathOf(other, META_FILE), "utf8")), id: "bbbbbbbbbbbb" }));
    rmSync(join(lib.root, `.saving-bbbbbbbbbbbb-${process.pid}`), { force: true });
    lib.remove(page.id);
    expect(listed()).toEqual([other.id, third.id].sort());
  });

  it("is to move out the folder of a save that died, when another program has its process id", () => {
    const dir = "2026/08/new-bbbbbbbbbbbb";
    mkdirSync(join(lib.root, dir), { recursive: true });
    writeFileSync(join(lib.root, ".saving-bbbbbbbbbbbb-1"), dir);
    moveOut(page.dir);
    expect(refusal(page.id, "delete-saving")).toContain("; if no save is running, repair it or move it out of the library, then delete the page again");
    moveOut(dir);
    lib.remove(page.id);
    expect(listed()).toEqual([other.id, third.id].sort());
  });

  it.each([0, 1])("is to leave one of several folders that hold the page, whichever it is (%i)", (keep) => {
    cpSync(lib.pathOf(page, ""), join(lib.root, "2026/05/copy"), { recursive: true });
    move(page.dir, left);
    const holders = ["2026/05/copy", left];
    expect(refusal(page.id, "delete-many")).toBe(`more than one folder holds page ${page.id} (${holders.join(", ")}): not deleted; move all but one out of the library, then delete the page again`);
    moveOut(holders[1 - keep]!);
    lib.remove(page.id);
    expect(holders.map((dir) => existsSync(join(lib.root, dir)))).toEqual([false, false]);
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
  });
});

describe("the way out that a reindex names for a folder it skips", () => {
  const move = (from: string, to: string) => renameSync(join(lib.root, from), join(lib.root, to));
  const moveOut = (dir: string) => renameSync(join(lib.root, dir), join(tmp, "out"));
  const REPAIR = "repair it or move it out of the library, then run pa reindex again";
  const OUT = "move it out of the library, then run pa reindex again";
  let page: PageRecord;
  let other: PageRecord;
  let left: string;

  beforeEach(() => {
    page = lib.search("zanzibarite")[0]!;
    other = lib.search("ledger")[0]!;
    left = `.deleting-${page.id}-99999`;
  });

  it("is to move a killed delete's folder to the place of the page it holds", () => {
    moveOut(page.dir);
    move(other.dir, left);
    expect(lib.reindex().skipped).toEqual([{ dir: left, reason: `a delete that did not finish: ${left} holds page ${other.id}; move it to ${other.dir}, then run pa reindex again` }]);
    move(left, other.dir);
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
    expect(lib.get(other.id).dir).toBe(other.dir);
  });

  it("is to repair a killed delete's folder that cannot be read, or to move it out", () => {
    move(page.dir, left);
    removeIndexed(lib.db, page.id);
    const path = join(lib.root, left, META_FILE);
    const meta = readFileSync(path, "utf8");
    rmSync(path);
    expect(lib.reindex().skipped).toEqual([{ dir: left, reason: `a delete that did not finish: ${left} cannot be checked (no meta.json (an unfinished capture)); ${REPAIR}` }]);
    moveOut(left);
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
    renameSync(join(tmp, "out"), join(lib.root, left));
    writeFileSync(path, meta);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
  });

  it.each([
    ["another page", () => move(other.dir, page.dir), () => `move it to ${other.dir}, then run pa reindex again`, () => move(page.dir, other.dir), 3],
    ["a copy of the page", () => cpSync(join(lib.root, left), lib.pathOf(page, ""), { recursive: true }), () => OUT, () => moveOut(page.dir), 3],
    ["a folder that cannot be read", () => mkdirSync(lib.pathOf(page, "")), () => OUT, () => moveOut(page.dir), 3],
    [
      "a folder that cannot be read, when neither has the archive,",
      () => {
        mkdirSync(lib.pathOf(page, ""));
        rmSync(join(lib.root, left, ARCHIVE_FILE));
      },
      () => OUT,
      () => moveOut(page.dir),
      3,
    ],
  ])("is to move %s from the place of a killed delete's folder", (_, block, advice, follow, indexed) => {
    move(page.dir, left);
    block();
    for (let i = 0; i < 2; i++) expect(lib.reindex().skipped[0]).toEqual({ dir: left, reason: `a delete that did not finish: ${page.dir} is in the way; ${advice()}` });
    follow();
    expect(lib.reindex()).toEqual({ indexed, skipped: [] });
    expect(idIn(lib.pathOf(page, ""))).toBe(page.id);
  });

  it("is to move the folder of a killed save to the place of the page it holds", () => {
    const dir = "2026/05/unfinished-aaaaaaaaaaaa";
    const mark = ".saving-aaaaaaaaaaaa-99999999";
    move(other.dir, dir);
    writeFileSync(join(lib.root, mark), dir);
    for (let i = 0; i < 2; i++) {
      expect(lib.reindex().skipped).toEqual([{ dir: mark, reason: `a save that did not finish: ${dir} holds page ${other.id}; move it to ${other.dir}, then run pa reindex again` }]);
    }
    move(dir, other.dir);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
  });

  it("is decided by the one read of a killed save's folder", () => {
    const dir = "2026/05/unfinished-aaaaaaaaaaaa";
    const mark = ".saving-aaaaaaaaaaaa-99999999";
    move(other.dir, dir);
    writeFileSync(join(lib.root, mark), dir);
    const parse = JSON.parse;
    let reads = 0;
    const spy = vi.spyOn(JSON, "parse").mockImplementation((text: string) => {
      if (text.includes(`"${other.id}"`) && ++reads === 3) throw new Error("the read failed");
      return parse(text) as unknown;
    });
    try {
      openLibrary(lib.root).close();
    } finally {
      spy.mockRestore();
    }
    expect(reads).toBeGreaterThan(1);
    expect(existsSync(join(lib.root, mark))).toBe(true);
  });

  it("is to repair the folder of a killed save that cannot be read, or to move it out", () => {
    const dir = "2026/05/unfinished-aaaaaaaaaaaa";
    const mark = ".saving-aaaaaaaaaaaa-99999999";
    mkdirSync(join(lib.root, dir));
    writeFileSync(join(lib.root, dir, META_FILE), "[]");
    writeFileSync(join(lib.root, mark), dir);
    expect(lib.reindex().skipped).toEqual([
      { dir: mark, reason: `a save that did not finish: ${dir} cannot be checked (meta.json has no id); ${REPAIR}` },
      { dir, reason: `meta.json has no id; ${REPAIR}` },
    ]);
    moveOut(dir);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
  });

  it("is to keep the folder with the archive when two hold one page", () => {
    const copy = "2026/01/copy";
    mkdirSync(join(lib.root, copy), { recursive: true });
    cpSync(lib.pathOf(page, META_FILE), join(lib.root, copy, META_FILE));
    expect(lib.reindex().skipped).toEqual([{ dir: page.dir, reason: `id ${page.id} is already used by ${copy}; move ${copy} out of the library, then run pa reindex again` }]);
    moveOut(copy);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect(existsSync(lib.pathOf(lib.get(page.id)))).toBe(true);
  });

  it("is to move a killed delete's folder out when only the one in its place has the archive", () => {
    mkdirSync(join(lib.root, left));
    cpSync(lib.pathOf(page, META_FILE), join(lib.root, left, META_FILE));
    expect(lib.reindex().skipped[0]).toEqual({ dir: left, reason: `a delete that did not finish: ${page.dir} is in the way; move ${left} out of the library, then run pa reindex again` });
    moveOut(left);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("follows a one-line reason", () => {
    const dir = "2026/02/bad";
    mkdirSync(join(lib.root, dir), { recursive: true });
    writeFileSync(join(lib.root, dir, META_FILE), JSON.stringify({ ...JSON.parse(readFileSync(lib.pathOf(page, META_FILE), "utf8")), id: "aaaaaaaaaaaa", capturedAt: "bad\nskipped 2026/x" }));
    expect(lib.reindex().skipped).toEqual([{ dir, reason: expect.stringMatching(/^meta\.json has a malformed capturedAt [^\n]*: bad; repair it or move it out of the library, then run pa reindex again$/) }]);
  });

  it("is to repair a killed save's folder whose archive cannot be read, or to move it out", () => {
    const dir = "2026/05/unfinished-aaaaaaaaaaaa";
    const mark = ".saving-aaaaaaaaaaaa-99999999";
    mkdirSync(join(lib.root, dir, "archive.html"), { recursive: true });
    writeFileSync(join(lib.root, dir, META_FILE), JSON.stringify({ ...JSON.parse(readFileSync(lib.pathOf(page, META_FILE), "utf8")), id: "aaaaaaaaaaaa" }));
    writeFileSync(join(lib.root, mark), dir);
    expect(lib.reindex().skipped[0]).toEqual({ dir: mark, reason: `a save that did not finish: ${dir} cannot be checked (EISDIR: illegal operation on a directory, read); ${REPAIR}` });
    moveOut(dir);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
  });

  it("is to move the second folder of one page out", () => {
    const copy = "2026/08/copy";
    cpSync(lib.pathOf(page, ""), join(lib.root, copy), { recursive: true });
    expect(lib.reindex().skipped).toEqual([{ dir: copy, reason: `id ${page.id} is already used by ${page.dir}; ${OUT}` }]);
    moveOut(copy);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
  });

  it("is to run it again when the first folder of the page left during the scan", () => {
    const copy = "2026/08/copy";
    cpSync(lib.pathOf(page, ""), join(lib.root, copy), { recursive: true });
    const parse = JSON.parse;
    const spy = vi.spyOn(JSON, "parse").mockImplementation((text: string) => {
      const value = parse(text) as { id?: string };
      if (value.id === other.id) {
        spy.mockRestore();
        moveOut(page.dir);
      }
      return value;
    });
    expect(lib.reindex().skipped).toEqual([{ dir: copy, reason: `id ${page.id} is already used by ${page.dir}; that folder is gone now: run pa reindex again` }]);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect(lib.get(page.id).dir).toBe(copy);
  });
});

describe("a delete that meets a broken or replaced index", () => {
  const dbPath = () => join(lib.root, DB_FILE);
  const setAside = () => readdirSync(lib.root).filter((n) => n.startsWith(`${DB_FILE}.bad-`));
  let page: PageRecord;

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    page = lib.search("zanzibarite")[0]!;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function overwrite(ranges: Array<{ at: number; length: number }>): void {
    const fd = openSync(dbPath(), "r+");
    for (const { at, length } of ranges) writeSync(fd, Buffer.alloc(length, 0x5a), 0, length, at);
    closeSync(fd);
  }

  const breakHeader = () => overwrite([{ at: 16, length: 52 }]);

  function breakSearchText(): void {
    const pages = lib.db.prepare("SELECT pgoffset AS at, pgsize AS length FROM dbstat WHERE name = 'pages_fts_content'").all();
    lib.close();
    overwrite(pages as Array<{ at: number; length: number }>);
    lib = openLibrary(lib.root);
  }

  function atFirstCommit(run: (commit: () => void) => void): void {
    const db = lib.db;
    const exec = db.exec.bind(db);
    let commits = 0;
    db.exec = (sql) => {
      if (sql === "COMMIT" && ++commits === 1) run(() => void exec(sql));
      else exec(sql);
      return db;
    };
  }

  function expectDeleted(kept: number): void {
    expect(existsSync(lib.pathOf(page, ""))).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(lib.list().map((p) => p.title)).toEqual(["The Fog Bell", "Tides of the Inner Basin"]);
    expect(setAside()).toHaveLength(kept);
  }

  it("deletes the page once when the damage is found after its folder was moved", () => {
    breakSearchText();
    expect(lib.remove(page.id).id).toBe(page.id);
    expectDeleted(1);
  });

  it("deletes a page whose earlier delete was killed, when the damage is found after its folder was moved again", () => {
    breakSearchText();
    renameSync(lib.pathOf(page, ""), join(lib.root, `.deleting-${page.id}-99999`));
    expect(lib.remove(page.id).id).toBe(page.id);
    expectDeleted(1);
  });

  it("deletes the page it found first, though the new index lists another with the same prefix", () => {
    const twin = page.id.slice(0, 11) + (page.id.endsWith("0") ? "1" : "0");
    const dir = join(lib.root, `2026/05/twin-${twin}`);
    cpSync(lib.pathOf(page, ""), dir, { recursive: true });
    const meta = JSON.parse(readFileSync(join(dir, META_FILE), "utf8")) as PageMeta;
    writeFileSync(join(dir, META_FILE), JSON.stringify({ ...meta, id: twin }));
    breakSearchText();
    expect(lib.remove(page.id.slice(0, 11)).id).toBe(page.id);
    expect(existsSync(lib.pathOf(page))).toBe(false);
    expect(existsSync(dir)).toBe(true);
    const ids = lib.list().map((p) => p.id);
    expect(ids).toHaveLength(3);
    expect(ids).toContain(twin);
    expect(ids).not.toContain(page.id);
    expect(leftovers()).toEqual([]);
  });

  it("finishes the delete when the index breaks once it is committed", () => {
    atFirstCommit((commit) => {
      commit();
      breakHeader();
    });
    expect(lib.remove(page.id).id).toBe(page.id);
    expectDeleted(1);
  });

  it("finishes the delete when SQLite has rolled back before it reports the damage", () => {
    atFirstCommit((commit) => {
      commit();
      const { db } = lib;
      db.prepare = () => {
        db.exec("ROLLBACK");
        throw new Database.SqliteError("database disk image is malformed", "SQLITE_CORRUPT");
      };
    });
    expect(lib.remove(page.id).id).toBe(page.id);
    expectDeleted(1);
  });

  it("takes the page off an index that replaced this one once the delete was committed", () => {
    const newer = join(tmp, "newer.db");
    copyFileSync(dbPath(), newer);
    atFirstCommit((commit) => {
      commit();
      renameSync(newer, dbPath());
    });
    expect(lib.remove(page.id).id).toBe(page.id);
    expectDeleted(0);
  });

  it("deletes the page when another process builds a new index and puts the folder back before the commit", () => {
    atFirstCommit((commit) => {
      for (const suffix of ["-journal", ""]) renameSync(dbPath() + suffix, join(tmp, `moved.db${suffix}`));
      openLibrary(lib.root).close();
      expect(existsSync(lib.pathOf(page))).toBe(true);
      commit();
    });
    expect(lib.remove(page.id).id).toBe(page.id);
    expectDeleted(0);
  });

  it("deletes the page when the commit fails on a replaced index, and the new one was built while the folder was away", () => {
    const newer = join(tmp, "newer.db");
    copyFileSync(dbPath(), newer);
    const other = new Database(newer);
    removeIndexed(other, page.id);
    other.close();
    atFirstCommit((commit) => {
      for (const suffix of ["-journal", ""]) renameSync(dbPath() + suffix, join(tmp, `moved.db${suffix}`));
      renameSync(newer, dbPath());
      commit();
    });
    expect(lib.remove(page.id).id).toBe(page.id);
    expectDeleted(0);
  });

  it("finds no page when another process deleted it before the retry", () => {
    atFirstCommit(() => {
      const { db } = lib;
      const close = db.close.bind(db);
      db.close = () => {
        rmSync(lib.pathOf(page, ""), { recursive: true, force: true });
        return close();
      };
      throw new Database.SqliteError("database disk image is malformed", "SQLITE_CORRUPT");
    });
    expect(() => lib.remove(page.id)).toThrow(/^no page with id/);
    expectDeleted(1);
  });

  it("says where the files are when they are back, but the new index cannot be written", () => {
    lib.close();
    lib = openLibrary(lib.root, { busyTimeoutMs: 50 });
    const newer = join(tmp, "newer.db");
    copyFileSync(dbPath(), newer);
    const other = new Database(newer);
    removeIndexed(other, page.id);
    other.close();
    let writer: Database.Database | undefined;
    atFirstCommit((commit) => {
      for (const suffix of ["-journal", ""]) renameSync(dbPath() + suffix, join(tmp, `moved.db${suffix}`));
      renameSync(newer, dbPath());
      writer = new Database(dbPath());
      writer.exec("BEGIN IMMEDIATE");
      commit();
    });
    try {
      expect(() => lib.remove(page.id)).toThrow(failure("delete-undone", `not deleted: the files are back in ${page.dir}, but not indexed (database is locked): pa reindex adds them`));
    } finally {
      writer?.close();
    }
    expect(existsSync(lib.pathOf(page))).toBe(true);
    lib.reindex();
    expect(lib.get(page.id).dir).toBe(page.dir);
  });

  it("brings back a page whose delete was killed when an open library builds its index again", () => {
    renameSync(lib.pathOf(page, ""), join(lib.root, `.deleting-${page.id}-99999`));
    breakHeader();
    expect(lib.get(page.id).dir).toBe(page.dir);
    expect(existsSync(lib.pathOf(page))).toBe(true);
    expect(leftovers()).toEqual([]);
  });
});

describe("facets", () => {
  it("counts the sites and tags of each page's newest version", async () => {
    expect(lib.facets()).toEqual({
      sites: [
        { name: "blog.example", count: 1 },
        { name: "notes.example", count: 1 },
        { name: "The Harbour Gazette", count: 1 },
      ],
      tags: [
        { name: "sea", count: 3 },
        { name: "news", count: 1 },
      ],
    });
    await lib.importFile(file("again.html", save({ ...ARTICLES[1]!, body: "The zanzibarite shelf again.", savedAt: "2026-09-02T09:00:00Z" })), { tags: ["kelp"] });
    expect(lib.facets().tags).toEqual([
      { name: "sea", count: 3 },
      { name: "kelp", count: 1 },
      { name: "news", count: 1 },
    ]);
    for (const s of lib.facets().sites) expect(lib.list({ site: s.name })).toHaveLength(s.count);
  });

  it("counts under a site what choosing it lists: names in any case, and every page on a host", async () => {
    for (const [i, site] of ["GitHub", "Github", undefined].entries()) {
      await lib.importFile(file(`code${i}.html`, save({ url: `https://code.example/${i}`, title: `Code ${i}`, body: "Merge it.", savedAt: `2026-08-0${i + 1}T00:00:00Z`, ...(site ? { site } : {}) })));
    }
    expect(lib.facets().sites).toEqual([
      { name: "code.example", count: 3 },
      { name: "GitHub", count: 2 },
      { name: "blog.example", count: 1 },
      { name: "notes.example", count: 1 },
      { name: "The Harbour Gazette", count: 1 },
    ]);
    for (const s of lib.facets().sites) expect(lib.list({ site: s.name }), s.name).toHaveLength(s.count);
  });
});
