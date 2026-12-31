import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type FolderEntry } from "./layout.ts";
import { type Library } from "./library.ts";
import { indexEntry, removeIndexed } from "./schema.ts";
import { QueryError, toFtsQuery } from "./search.ts";
import { archiveText } from "./text.ts";
import { save, ARTICLES, fileIn, seededLibrary, removeLibrary } from "./library.testkit.ts";

let tmp: string;
let lib: Library;

const file = (name: string, html: string) => fileIn(tmp, name, html);

const add = (id: string, title: string, text: string, site?: string) =>
  indexEntry(lib.db, { dir: id, hasReader: false, text, meta: { id, url: `https://u.example/${id}`, title, site, capturedAt: "2026-08-02T00:00:00.000Z" } as FolderEntry["meta"] });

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

  it("still needs the words after a NOT and its word", () => {
    for (const [i, body] of ["cats and a zebra", "cats, dogs and a zebra", "cats and dogs", "cats", "a zebra", "owls"].entries()) add(`n${i}`, `N${i}`, body);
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
  const indexed: Array<[title: string, text: string, site?: string]> = [
    ["Eat", "ฉันกินข้าว"],
    ["Bite", "ฉันกัดฟัน"],
    ["Lao", "ຂ້ອຍກິນເຂົ້າ"],
    ["Khmer", "ខ្ញុំញ៉ាំបាយ"],
    ["Burmese", "ကျွန်တော်ထမင်းစားသည်"],
    ["Bopomofo", "ㄅㄆㄇㄈ"],
    ["Half width", "ﾃﾞｰﾀとカメラを保存、ｳｪﾌﾞpage"],
    ["Site only", "A page in English.", "毎日新聞"],
  ];

  beforeAll(async () => {
    ({ tmp, lib } = await seededLibrary());
    for (const [i, [title, body]] of pages.entries()) {
      await lib.importFile(file(`u${i}.html`, save({ url: `https://u.example/${i}`, title, body, savedAt: "2026-08-01T00:00:00Z" })));
    }
    for (const [title, text, site] of indexed) add(title, title, text, site);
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
    ["กิน", ["Eat"]],
    ["ก", ["Thai"]],
    ["ກິນ", ["Lao"]],
    ["ກ", []],
    ["បាយ", ["Khmer"]],
    ["ញ", []],
    ["ထမင်း", ["Burmese"]],
    ["စ", []],
    ["ㄆㄇ", ["Bopomofo"]],
    ["ﾃﾞ", ["Half width"]],
    ["メラ", ["Half width"]],
    ["page NOT english", ["Half width"]],
    ["pag* NOT english", ["Half width"]],
    ["新聞", ["Site only"]],
    ["서울에서", ["Korean"]],
    ["서울", []],
    ["東京", ["Japanese", "Mixed"], true],
    ["text:東京 NOT 住*", ["Mixed"], true],
    ['"東京に" OR title:zanzibarite', ["Japanese"], true],
  ])("finds the pages for %s", (query, found, raw = false) => {
    expect(lib.search(query, { raw }).map((h) => h.title).sort()).toEqual([...found].sort());
  });

  it.each<[string, string, string]>([
    ["漢字", "<ruby>漢<rt>かん</rt>字<rt>じ</rt></ruby>の本", "[漢字]の本"],
    ["漢字の本", "<ruby>漢<rt>かん</rt>字<rt>じ</rt></ruby>の本", "[漢字の本]"],
    ["かんじ", "<ruby>漢<rt>かん</rt>字<rt>じ</rt></ruby>の本", "[かんじ]"],
    ["がくせい", "か\u3099くせいのハ\u309aン", "[か\u3099くせい]のハ\u309aン"],
    ["か\u3099くせい", "がくせいのパン", "[がくせい]のパン"],
    ["か\u3099くせい", "か\u3099くせいのパン", "[か\u3099くせい]のパン"],
    ["パン", "か\u3099くせいのハ\u309aン", "か\u3099くせいの[ハ\u309aン]"],
    ["くせい", "か\u3099くせいのハ\u309aン", "か\u3099[くせい]のハ\u309aン"],
    ["せいの", "あ\u3099くせいのか\u0331", "あ\u3099く[せいの]か\u0331"],
  ])("finds %s in %s, and shows the text as it is on the page", (query, html, snippet) => {
    add("written", "Reader", archiveText(`<body><p>${html}</p></body>`));
    const hit = lib.search(query).find((h) => h.id === "written");
    removeIndexed(lib.db, "written");
    expect(hit?.snippet).toContain(snippet);
  });

  it("takes a kana for another only when both have the same mark", () => {
    add("apart", "Reader", "か\u3099くせい");
    const found = ["かくせい", "か\u309aくせい"].map((query) => lib.search(query).length);
    removeIndexed(lib.db, "apart");
    expect(found).toEqual([0, 0]);
  });

  it("shows the text around a hit as it is on the page", () => {
    const [hit] = lib.search("東京 NOT hotel");
    expect(hit!.snippet).toContain("私は[東京]に住んでいます。新しいiPhone");
    expect(lib.search("東京 hotel")[0]!.snippet).toContain("Tokyo ([東京]) is large");
    expect(lib.search("学习", { snippetWords: 5 })[0]!.snippet.match(/\p{sc=Han}/gu)).toHaveLength(10);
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
    expect(stored).toEqual(["Chinese", "Japanese", "Mixed", "Thai", ...indexed.map(([title]) => title)].sort());
  });

  it.each([
    ["whelk", "Whelk handbook"],
    ["whelk limpet", "Whelk limpet handbook"],
    ["whelk NOT cockle", "Whelk handbook"],
    ["whelk OR limpet", "Whelk handbook"],
    ["whelk", "whelkの図鑑"],
    ["whelk limpet", "whelk limpetの図鑑"],
    ["whelk NOT cockle", "whelkの図鑑"],
    ["whelk OR limpet", "whelkの図鑑"],
    ["whelk OR 図鑑", "whelkの図鑑"],
    ["海 OR 図鑑", "図鑑の本"],
  ])("puts the page with the words in its title first when many pages in such text have them: %s, %s", (query, title) => {
    lib.db.transaction(() => {
      for (let i = 0; i < 40; i++) add(`text${i}`, `貝 ${i}`, `貝と${["whelk cockle", "limpet", "whelk cockle", "limpet", "whelk limpet cockle"][i % 5]}の話。${"海".repeat(200)}`);
      for (const name of ["a", "b"]) add(name, "Notes", `One whelk and one limpet. ${"clam ".repeat(300)}`);
      add("titled", title, "Shells.");
    })();
    expect(lib.search(query, { limit: 1 }).map((h) => h.title)).toEqual([title]);
  });

  it("puts the page with the words in its title first for a raw query, and counts no word left out", () => {
    lib.db.transaction(() => {
      for (let i = 0; i < 80; i++) add(`text${i}`, `貝 ${i}`, `貝と${["teredo", "nassa", "teredo", "nassa", "貝"][i % 5]}の話。${"海".repeat(200)}`);
    })();
    add("titled", "Teredo handbook", "Shells.");
    expect(lib.search("teredo OR nassa", { raw: true, limit: 1 }).map((h) => h.title)).toEqual(["Teredo handbook"]);
    expect(lib.search("teredo", { raw: true }).map((h) => h.score)).toEqual(lib.search("teredo").map((h) => h.score));
    add("sponge", "海綿の本", "鳥");
    add("coral", "珊瑚の本", `murexの話。${"海".repeat(400)}`);
    expect(lib.search("海綿 NOT 珊瑚 OR murex").map((h) => h.id)).toEqual(["sponge", "coral"]);
  });

  it("puts a page with the word in its title first, also when it is joined to such text", () => {
    add("weak", "Notes", `One mention of quahog. ${"clam ".repeat(200)}`);
    lib.db.transaction(() => {
      for (let i = 0; i < 20; i++) add(`text${i}`, `貝 ${i}`, `貝とquahogの話。${"海".repeat(200)}`);
    })();
    add("zenith", "quahogの入門", "貝の本");
    expect(lib.search("quahog", { limit: 1 }).map((h) => h.title)).toEqual(["quahogの入門"]);
    expect(lib.search("quahog")).toHaveLength(22);
    add("handbook", "Curlew handbook", "Birds.");
    add("mention", "雑記", `${"海".repeat(3000)}のcurlewの${"海".repeat(3000)}`);
    expect(lib.search("curlew").map((h) => h.title)).toEqual(["Curlew handbook", "雑記"]);
    add("guide", "curlewの本", "鳥");
    const [guide, handbook] = ["guide", "handbook"].map((id) => lib.search("curlew").find((h) => h.id === id)!.score) as [number, number];
    expect(guide / handbook).toBeGreaterThan(0.6);
    expect(guide / handbook).toBeLessThan(1.6);
    add("one", "winkleの本", "鳥");
    add("both", "winkleとabaloneの本", "鳥");
    expect(lib.search("winkle OR abalone").map((h) => h.id)).toEqual(["both", "one"]);
    add("aside", "海の本", "海の入門書");
    expect(lib.search("入門").map((h) => h.title)).toEqual(["quahogの入門", "海の本"]);
  });

  it("orders the few pages in such text among many in English", () => {
    lib.db.transaction(() => {
      for (let i = 0; i < 300; i++) add(`text${i}`, `Notes ${i}`, `${i % 10 ? "Clams" : "One scallop"} and ${"tide ".repeat(20)}`);
      add("titled", "scallopの本", "鷲");
      add("body", "鷲の本", `海とscallopの話。${"海".repeat(40)}`);
      add("rare", "鷲の話", "磯巾着の本");
    })();
    const ids = (query: string, limit: number) => lib.search(query, { limit }).map((h) => h.id);
    expect(ids("scallop", 1)).toEqual(["titled"]);
    expect(ids("scallop OR 磯巾着", 2)).toEqual(["rare", "titled"]);
    expect(ids("鷲", 3)).toEqual(["rare", "body", "titled"]);
  });

  it("marks every hit of a page that also has the word between spaces", () => {
    add("twice", "Twice", "蒸気 engine. 蒸気船に乗る。");
    expect(lib.search("蒸気")[0]!.snippet).toContain("[蒸気] engine. [蒸気]船に乗る。");
  });

  it.each<[string, (rowid: number) => void]>([
    ["this version", (rowid) => removeIndexed(lib.db, (lib.db.prepare("SELECT id FROM pages WHERE rowid = ?").get(rowid) as { id: string }).id)],
    ["an earlier one", (rowid) => ["pages_fts", "pages"].forEach((table) => lib.db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(rowid))],
  ])("does not find a newer page by the text of one that %s deleted", (_, remove) => {
    add("gone", "Weather", "明日の天気");
    remove(lib.db.prepare("SELECT rowid FROM pages WHERE id = 'gone'").pluck().get() as number);
    add("plain", "Later", "Clear skies.");
    expect(lib.search("天気")).toEqual([]);
    add("next", "Work", "明日の仕事");
    expect(lib.search("仕事").map((h) => h.title)).toEqual(["Work"]);
    for (const id of ["plain", "next"]) removeIndexed(lib.db, id);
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
