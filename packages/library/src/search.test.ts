import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Library } from "./library.ts";
import { QueryError, toFtsQuery } from "./search.ts";
import { save, ARTICLES, fileIn, seededLibrary, removeLibrary } from "./library.testkit.ts";

let tmp: string;
let lib: Library;

const file = (name: string, html: string) => fileIn(tmp, name, html);

function newLibraryEach(): void {
  beforeEach(async () => {
    ({ tmp, lib } = await seededLibrary());
  });

  afterEach(() => {
    removeLibrary(lib, tmp);
  });
}

describe("search", () => {
  newLibraryEach();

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

  it("still needs the words after a NOT and its word", async () => {
    for (const [i, body] of ["cats and a zebra", "cats, dogs and a zebra", "cats and dogs", "cats", "a zebra", "owls"].entries()) {
      await lib.importFile(file(`n${i}.html`, save({ url: `https://n.example/${i}`, title: `N${i}`, body, savedAt: "2026-08-01T00:00:00Z" })));
    }
    for (const [query, found] of [
      ["cats NOT dogs zebra", ["N0"]],
      ["cats NOT dogs AND zebra", ["N0"]],
      ["cats NOT dogs NOT zebra", ["N3"]],
      ["owls OR cats NOT dogs zebra", ["N0", "N5"]],
      ["cats NOT dogs zebra OR owls", ["N0", "N5"]],
    ] as const) {
      expect(lib.search(query).map((h) => h.title).sort(), query).toEqual(found);
    }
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

describe("search in text written without spaces", () => {
  const pages = [
    ["Japanese", "私は東京に住んでいます。新しいiPhoneをスーパーで買った。わーーい！"],
    ["Chinese", "他在北京大学学习中文，住在海淀区。"],
    ["Thai", "ฉันอยู่ที่กรุงเทพมหานครกับเพื่อนที่ดีมาก"],
    ["Mixed", "Tokyo (東京) is large, and so is its harbour hotel."],
    ["Korean", "서울에서 만나요"],
  ] as const;

  beforeAll(async () => {
    ({ tmp, lib } = await seededLibrary());
    for (const [i, [title, body]] of pages.entries()) {
      await lib.importFile(file(`u${i}.html`, save({ url: `https://u.example/${i}`, title, body, savedAt: "2026-08-01T00:00:00Z" })));
    }
  });

  afterAll(() => {
    removeLibrary(lib, tmp);
  });

  it.each<[string, string[], boolean?]>([
    ["東京", ["Japanese", "Mixed"]],
    ["京", ["Chinese", "Japanese", "Mixed"]],
    ["京東", []],
    ["大学 北京", ["Chinese"]],
    ['"東京に住"', ["Japanese"]],
    ["スーパー", ["Japanese"]],
    ["わー", ["Japanese"]],
    ["東京 NOT iphone", ["Mixed"]],
    ["hotel NOT 東京", []],
    ["harbour NOT 東京 NOT 北京 NOT 서울에서 NOT กรุงเทพ", ["Kelp in Winter", "The Fog Bell", "Tides of the Inner Basin"]],
    ["zanzibarite OR 北京", ["Chinese", "Kelp in Winter"]],
    ["iPhone", ["Japanese"]],
    ["harbour NOT iPhone", ["Chinese", "Kelp in Winter", "Korean", "Mixed", "Thai", "The Fog Bell", "Tides of the Inner Basin"]],
    ["東京 iPho*", ["Japanese"]],
    ["กรุงเทพ", ["Thai"]],
    ["ดี", ["Thai"]],
    ["ดา", []],
    ["서울에서", ["Korean"]],
    ["서울", []],
    ["東京", ["Japanese", "Mixed"], true],
    ["text:東京 NOT 住*", ["Mixed"], true],
    ['"東京に" OR title:zanzibarite', ["Japanese"], true],
  ])("finds the pages for %s", (query, found, raw = false) => {
    expect(lib.search(query, { raw }).map((h) => h.title).sort()).toEqual(found);
  });

  it("shows the text around a hit as it is on the page", () => {
    const [hit] = lib.search("東京 NOT hotel");
    expect(hit!.snippet).toContain("私は[東京]に住んでいます。新しいiPhone");
  });

  it("orders and scores the pages for a word of a spaced language as if there were no such text", () => {
    const hits = (query: string) => lib.search(query).map(({ id, score, snippet }) => ({ id, score, snippet }));
    const words = ["harbour", "the", "harbour hotel", "tokyo OR tides"];
    const plain = lib.db
      .prepare("SELECT p.id, bm25(pages_fts, 10.0, 2.0, 2.0, 1.0) AS score, snippet(pages_fts, -1, '[', ']', '…', 16) AS snippet FROM pages_fts JOIN pages p ON p.rowid = pages_fts.rowid WHERE pages_fts MATCH ? ORDER BY score, p.captured_at DESC, p.id");
    for (const word of words) expect(hits(word), word).toEqual(plain.all(toFtsQuery(word)));
  });

  it("indexes only the pages with such text a second time", () => {
    const stored = lib.db.prepare("SELECT p.title FROM pages_fts_unspaced u JOIN pages p ON p.rowid = u.rowid ORDER BY p.title").pluck().all();
    expect(stored).toEqual(["Chinese", "Japanese", "Mixed", "Thai"]);
  });

  it("does not find a newer page by the text of a deleted one", async () => {
    const add = (name: string, body: string) => lib.importFile(file(`${name}.html`, save({ url: `https://u.example/${name}`, title: name, body, savedAt: "2026-08-02T00:00:00Z" })));
    await add("weather", "明日の天気");
    lib.remove(lib.search("天気")[0]!.id);
    await add("later", "Clear skies tomorrow.");
    expect(lib.search("天気")).toEqual([]);
    expect(lib.search("skies").map((h) => h.title)).toEqual(["later"]);
  });
});

describe("facets", () => {
  newLibraryEach();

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
