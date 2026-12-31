import { describe, expect, it } from "vitest";
import { captureFolder, resolveLibraryDir, slugify } from "./layout.ts";
import { archiveText, MAX_TEXT, readerText } from "./text.ts";
import { toFtsQuery } from "./search.ts";
import { urlKey } from "./versions.ts";

describe("resolveLibraryDir", () => {
  it("takes the flag, else $PA_LIBRARY, else ~/Archive/pages", () => {
    expect(resolveLibraryDir("/x/lib", { PA_LIBRARY: "/y" }, "/home/u")).toBe("/x/lib");
    expect(resolveLibraryDir(undefined, { PA_LIBRARY: "~/pages" }, "/home/u")).toBe("/home/u/pages");
    expect(resolveLibraryDir(undefined, {}, "/home/u")).toBe("/home/u/Archive/pages");
    expect(resolveLibraryDir("", {}, "/home/u")).toBe("/home/u/Archive/pages");
  });
});

describe("slugify and captureFolder", () => {
  it("makes short ASCII slugs", () => {
    expect(slugify("Tides of the Inner Basin")).toBe("tides-of-the-inner-basin");
    expect(slugify("Café — naïve résumé!")).toBe("cafe-naive-resume");
    expect(slugify("日本語")).toBe("page");
    expect(slugify("   ")).toBe("page");
    const long = slugify("a very long title that goes on and on well past the sixty character limit of a slug");
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long).toBe("a-very-long-title-that-goes-on-and-on-well-past-the-sixty");
  });

  it("files a capture under the UTC year and month it was taken", () => {
    expect(captureFolder({ id: "0a1b2c3d4e5f", title: "Kelp", capturedAt: "2026-12-31T23:30:00-05:00" })).toBe("2027/01/kelp-0a1b2c3d4e5f");
    expect(() => captureFolder({ id: "0a1b2c3d4e5f", title: "Kelp", capturedAt: "soon" })).toThrow(/capturedAt/);
  });
});

describe("indexed text", () => {
  it("is the reader copy's article without its header, else the archive's visible body", () => {
    const reader = `<html><head><title>T</title></head><body><article><header><h1>T</h1><p class="pa-byline">B</p></header>
      <div class="pa-content"><p>One <b>two</b></p><p>three</p></div></article></body></html>`;
    expect(readerText(reader)).toBe("One two three");
    const archive = `<html><head><title>No</title><style>.x{}</style></head><body><p>Seen</p><script>no()</script>
      <div><template shadowrootmode="open"><span>shadow text</span></template></div><noscript>no</noscript></body></html>`;
    expect(archiveText(archive)).toBe("Seen shadow text");
  });

  it.each(["<svg><text>drawn</text></svg>", "<math><mi>x</mi></math>", "<iframe>framed</iframe>", "<object>fallback</object>", "<canvas>fallback</canvas>"])("leaves out %s", (hidden) => {
    expect(archiveText(`<body><p>Seen</p>${hidden}<p>too</p></body>`)).toBe("Seen too");
  });

  it.each([
    ["<span>T</span>he", "The"],
    ["un<em>believ</em>able", "unbelievable"],
    ["H<sub>2</sub>O", "H2O"],
    ["one <b>two</b> three", "one two three"],
    ["<div>Intro<p>Body</p>after</div>end", "Intro Body after end"],
    ["one<br>two<hr>three", "one two three"],
    ["<ul>List<li>one</li><li>two</li></ul>", "List one two"],
    ["<table><tr><td>a</td><td>b</td></tr></table>", "a b"],
    ["<label>Size</label><select><option>S<option>M</select><button>Buy</button>", "Size S M Buy"],
    ["one<progress>two</progress>three", "one two three"],
    ["one<input>two<meter>three</meter><progress>four</progress><output>five</output>six", "one two three four five six"],
    ["<ruby>WWW<rt>World Wide Web</rt></ruby>", "WWW World Wide Web"],
    ["<p>この<ruby>漢<rt>かん</rt>字<rt>じ</rt></ruby>を読む。</p><p>次</p>", "この漢字を読む。 かんじ 次"],
    ["<ruby>東<rp>(</rp><rt>とう</rt><rp>)</rp></ruby><ruby>京<rp>(</rp><rt>きょう</rt><rp>)</rp></ruby>都", "東京都 とう きょう"],
    ["<ruby><rb>日</rb><rb>本</rb><rtc><rt>に<b>ほ</b></rt><rt>ん</rt></rtc></ruby>", "日本 にほん"],
    ["<ruby>北<rt>běi</rt>京<rt>jīng</rt></ruby> today", "北京 today běi jīng"],
    ["<ruby>韓國<rt>한국</rt></ruby>은 <ruby>WWW<rt>ワールド</rt></ruby>", "韓國은 WWW ワールド 한국"],
    ["<ruby>漢<rt>かん</rt></ruby>page <ruby><rt>かな</rt></ruby>", "漢page かな かん"],
    ["<ruby>Tokyo<rp>(</rp><rt>とうきょう</rt><rp>)</rp></ruby>を", "Tokyo ( とうきょう ) を"],
    ["<ruby><x-b>東</x-b><rt>ひがし</rt></ruby>京", "東 京 ひがし"],
    ["<ruby>\n  漢\n  <rt>かん</rt>\n</ruby>の本", "漢 の本 かん"],
    ["<ruby>𠮟<rt>しか</rt></ruby>る", "𠮟る しか"],
    ["<ruby>か\u3099<rt>ga</rt></ruby>く", "か\u3099く ga"],
    ["<ruby>本はWWW<rt>Web</rt></ruby>の話", "本はWWW Web の話"],
    ["<ruby>漢<rt>か<br>ん</rt>字</ruby>", "漢字 か ん"],
    ["<ruby>漢<rt>kan</rt><rt>han</rt></ruby>字", "漢字 kan han"],
    ["<ruby><b>漢</b> <rt>かん</rt></ruby>字", "漢 字 かん"],
    ["<ruby>日<rt>に<b><rt>ち</rt></b></rt>本<rt>ほん</rt></ruby>", "日本 に ち ほん"],
    ["<x-card>One</x-card><x-card>Two</x-card>", "One Two"],
  ])("keeps words whole, and apart from the next block: %s", (body, text) => {
    expect(archiveText(`<body>${body}</body>`)).toBe(text);
    expect(readerText(`<body><h1>T</h1><div class="pa-content">${body}</div></body>`)).toBe(text);
  });

  it("reads a page nested thousands of levels deep", () => {
    const deep = `${"<div>".repeat(8_000)}<p class="pa-content">deep</p>`;
    expect(archiveText(`<body><p>Seen</p>${deep}</body>`)).toBe("Seen deep");
    expect(readerText(`<body><p>Seen</p>${deep}</body>`)).toBe("deep");
  });

  it("reads the first article of a reader copy, also from a template", () => {
    const article = (text: string) => `<div class="pa-content">${text}</div>`;
    expect(readerText(`<body>${article("first")}${article("second")}</body>`)).toBe("first");
    expect(readerText(`<body><p>Seen</p><template>${article("kept")}</template></body>`)).toBe("kept");
  });

  it("leaves out the title of a page that has frames and no body", () => {
    expect(archiveText("<html><head><title>No</title></head><frameset></frameset></html>")).toBe("");
  });

  it("stops at the longest text the index takes", () => {
    expect(archiveText(`<body>${"a".repeat(MAX_TEXT + 1)}</body>`)).toHaveLength(MAX_TEXT);
    expect(MAX_TEXT).toBe(2 * 1024 * 1024);
  });
});

describe("toFtsQuery", () => {
  it("quotes words, keeps prefixes, phrases and operators between words", () => {
    expect(toFtsQuery("fog bell")).toBe('"fog" "bell"');
    expect(toFtsQuery("zanz*")).toBe('"zanz"*');
    expect(toFtsQuery('"rang the bell" keeper\'s')).toBe('"rang the bell" "keeper\'s"');
    expect(toFtsQuery("a OR b")).toBe('"a" OR "b"');
    expect(toFtsQuery("OR a OR OR b AND")).toBe('"a" OR "b"');
    expect(toFtsQuery('say "hi')).toBe('"say" "hi"');
    expect(toFtsQuery("a OR b NOT c d NOT e OR f")).toBe('"a" OR "b" "d" NOT "c" NOT "e" OR "f"');
    expect(() => toFtsQuery("- * ()")).toThrow(/nothing to search/);
  });
});

describe("urlKey", () => {
  it("ignores the fragment", () => {
    expect(urlKey("https://a.test/p?q=1#section")).toBe("https://a.test/p?q=1");
    expect(urlKey("not a url")).toBe("not a url");
  });
});
