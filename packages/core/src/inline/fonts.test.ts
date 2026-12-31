import postcss, { type AtRule } from "postcss";
import { describe, expect, it } from "vitest";
import type { Resource } from "../resources.ts";
import { inlineCss, type CssContext } from "./css.ts";
import { isUrlEntry } from "./css-scan.ts";
import { toDataUri } from "./datauri.ts";
import { createFontFilter, faceKey, isFontFile, normalizeUnicodeRange, normalizeWeight, pruneFontSrc, splitSrc, type FontFaceInfo } from "./fonts.ts";

const WOFF2 = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0, 0, 0, 0]);

function face(o: Partial<FontFaceInfo> & { family: string }): FontFaceInfo {
  return { style: "normal", weight: "normal", stretch: "normal", unicodeRange: "U+0-10FFFF", status: "loaded", ...o };
}

function rule(css: string): AtRule {
  return postcss.parse(css).first as AtRule;
}

describe("font face keys", () => {
  it("normalize the way a browser reports a face and the way a stylesheet writes it", () => {
    expect(faceKey({ family: "My Face", weight: "bold", unicodeRange: "U+0-FF, U+131" })).toBe(
      faceKey({ family: `"My Face"`, weight: "700", style: "normal", unicodeRange: "U+0000-00FF,U+0131" }),
    );
    expect(normalizeWeight("300 500")).toBe("300 500");
    expect(normalizeWeight("400 400")).toBe("400");
    expect(normalizeWeight(undefined)).toBe("400");
    expect(normalizeUnicodeRange("U+4??")).toBe("1024-1279");
    expect(normalizeUnicodeRange(undefined)).toBe("0-1114111");
    expect(normalizeUnicodeRange("U+0100-02BA, U+0000-00FF")).toBe("0-698");
  });
});

describe("createFontFilter", () => {
  const filter = createFontFilter([
    face({ family: "Body", unicodeRange: "U+0-FF", status: "loaded" }),
    face({ family: "Body", unicodeRange: "U+100-24F", status: "unloaded" }),
    face({ family: "Icons", weight: "700", status: "error" }),
  ])!;

  it("keeps loaded faces, drops faces the page never loaded, keeps faces it does not know", () => {
    expect(filter.decide(rule(`@font-face { font-family: Body; src: url(a.woff2); unicode-range: U+0000-00FF; }`))).toBe("keep");
    expect(filter.decide(rule(`@font-face { font-family: "body"; src: url(b.woff2); unicode-range: U+0100-024F; }`))).toBe("drop");
    expect(filter.decide(rule(`@font-face { font-family: Icons; font-weight: bold; src: url(i.woff2); }`))).toBe("drop");
    expect(filter.decide(rule(`@font-face { font-family: Unknown; src: url(u.woff2); }`))).toBe("keep");
    expect(filter.decide(rule(`@font-face { src: url(nofamily.woff2); }`))).toBe("keep");
    expect(filter.dropped).toBe(2);
  });

  it("is absent when the snapshot has no font list (every rule kept)", () => {
    expect(createFontFilter(undefined)).toBeUndefined();
  });
});

describe("src lists", () => {
  it("split on top-level commas only", () => {
    expect(splitSrc(`local("A, B"), url("x,y.woff2") format("woff2"), url(z.woff)`)).toEqual([`local("A, B")`, `url("x,y.woff2") format("woff2")`, `url(z.woff)`]);
  });

  it("keep local() and the url() the browser loaded; unchanged when it fetched none", async () => {
    const src = `local(Body), url(a.woff2) format("woff2"), url(a.woff) format("woff")`;
    const prune = (fetched: string[], usable: string[]) =>
      pruneFontSrc(src, { isUrl: isUrlEntry, fetched: (e) => fetched.some((u) => e.includes(u)), isFont: async (e) => usable.some((u) => e.includes(u)) });
    const only = (kept: string) => `local(Body), ${kept}`;
    const woff2 = `url(a.woff2) format("woff2")`;
    const woff = `url(a.woff) format("woff")`;
    expect(await prune(["a.woff)"], ["a.woff)"])).toBe(only(woff));
    expect(await prune(["a.woff2", "a.woff)"], ["a.woff2", "a.woff)"]), "another face may have fetched the second").toBe(only(woff2));
    expect(await prune(["a.woff2", "a.woff)"], ["a.woff)"]), "the browser went on from one that failed").toBe(only(woff));
    expect(await prune(["a.woff2", "a.woff)"], []), "never the whole list").toBe(only(woff2));
    expect(await prune([], ["a.woff2"])).toBe(src);
  });
});

describe("inlineCss with a font filter", () => {
  it("drops unloaded faces before anything is fetched, and inlines only the fetched src", async () => {
    const asked: string[] = [];
    const ctx: CssContext = {
      async get(url): Promise<Resource | null> {
        asked.push(url);
        return { url, mime: "font/woff2", bytes: WOFF2 };
      },
      warn: () => undefined,
      fonts: createFontFilter([face({ family: "Body", status: "loaded" }), face({ family: "Spare", status: "unloaded" })]),
      fetched: (u) => u === "http://s.test/f/body.woff2",
    };
    const out = await inlineCss(
      `@font-face { font-family: Body; src: url(f/body.woff2) format("woff2"), url(f/body.woff) format("woff"); }
       @media screen { @font-face { font-family: Spare; src: url(f/spare.woff2); } }
       p { font-family: Body; }`,
      "http://s.test/site.css",
      ctx,
    );
    expect(asked).toEqual(["http://s.test/f/body.woff2"]);
    expect(out).not.toContain("Spare");
    expect(out).not.toContain("body.woff)");
    expect(out).toContain(`src: url("data:font/woff2;base64,${WOFF2.toString("base64")}") format("woff2")`);
    expect(ctx.fonts!.dropped).toBe(1);
  });
});

it.each([
  ["the first font, though another face or a preload fetched the next", "ok.woff2", "ok.woff", "ok.woff2"],
  ["a font over the picture fetched for something else", "ok.woff2", "picture.svg", "ok.woff2"],
  ["the one after a file that is no font", "picture.svg", "ok.woff", "ok.woff"],
  ["the one after an answer that is not to be had", "gone.woff2", "ok.woff", "ok.woff"],
  ["the first when none is a font", "picture.svg", "gone.woff", "picture.svg"],
])("of two fetched src entries keeps %s", async (_, first, second, kept) => {
  const files: Record<string, Resource> = {
    "ok.woff2": { url: "", mime: "font/woff2", bytes: WOFF2 },
    "ok.woff": { url: "", mime: "font/woff", bytes: Buffer.from("wOFF") },
    "picture.svg": { url: "", mime: "image/svg+xml", bytes: Buffer.from("<svg/>") },
  };
  const ctx: CssContext = { get: async (url) => files[url.slice("http://s.test/".length)] ?? null, warn: () => undefined, fetched: () => true };
  const { mime, bytes } = files[kept]!;
  const out = await inlineCss(`@font-face{src:url(${first}),url(${second})}`, "http://s.test/", ctx);
  expect(out).toBe(`@font-face{src:url("${toDataUri(bytes, mime)}")}`);
});

it.each([
  [`url(f.woff2) format("woff2 supports variations")`, `url(f.woff2) format("woff2-variations")`],
  [`url(f.ttf#x) format("svg")`, `url("f.ttf?format(svg)") format( truetype )`],
  [`url(f.ttf#iefix) FORMAT( 'embedded-opentype' )`, `url(f.ttf)`],
  [`url(f.ttc) format("nope") tech(variations)`, `url(f.ttc) format("collection") tech(variations)`],
])("of two entries for one fetched file passes over %s, whose format() Chromium does not know", async (refused, used) => {
  const check = { isUrl: isUrlEntry, fetched: () => true, isFont: async () => true };
  expect(await pruneFontSrc(`${refused}, ${used}`, check)).toBe(used);
  const onlyRefused = { ...check, fetched: (entry: string) => entry !== used };
  expect(await pruneFontSrc(`${refused}, ${used}`, onlyRefused), "never a file the page did not fetch").toBe(refused);
});

it.each(["woff2", "WOFF", "truetype", "opentype", "collection", "woff-variations", "truetype-variations", "opentype-variations"])("knows the format %s", async (format) => {
  const first = `url(a) format("${format}")`;
  expect(await pruneFontSrc(`${first}, url(b)`, { isUrl: isUrlEntry, fetched: () => true, isFont: async () => true })).toBe(first);
});

it.each(["wOFF", "wOF2", "OTTO", "true", "ttcf", "\0\x01\0\0"])("knows a font file by its first bytes, %j", (start) => {
  expect(isFontFile(Buffer.from(`${start}....`))).toBe(true);
});

describe("a face still loading", () => {
  it("is kept: a frame snapshotted before its fonts were ready still needs it", () => {
    const filter = createFontFilter([face({ family: "Late", status: "loading" })])!;
    expect(filter.decide(rule(`@font-face { font-family: Late; src: url(l.woff2); }`))).toBe("keep");
    expect(filter.dropped).toBe(0);
  });
});
