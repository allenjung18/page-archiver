import { describe, expect, it } from "vitest";
import { parseDocument, serializeDocument } from "../dom.ts";
import type { Resource } from "../resources.ts";
import { summarizeWarnings } from "../warnings.ts";
import { inlineCss } from "./css.ts";
import { isHtmlPage, isWholeHtmlPage } from "./datauri.ts";
import { inlineDocument, UNFETCHED_ATTRIBUTE_PREFIX, type HtmlContext } from "./html.ts";

const PAGE = `<!doctype html><html><head><meta name="pa-token" content="c0ffee"></head></html>`;
const URL_OF_IT = "http://127.0.0.1:47320/";
const FAILED = `${URL_OF_IT}: fetch failed (the answer is an HTML page); set aside`;

function answering(body: string | Buffer, mime: string) {
  const warnings: string[] = [];
  const answer: Resource = { url: URL_OF_IT, mime, bytes: Buffer.from(body) };
  const ctx: HtmlContext = { baseUrl: "http://127.0.0.1:4000/", get: async () => answer, warn: (m) => warnings.push(m), fetched: () => true };
  return { ctx, warnings };
}

describe("isHtmlPage", () => {
  it.each([
    ["a doctype", "<!DOCTYPE html><p>x"],
    ["a doctype after a byte order mark and blank lines", "\ufeff\r\n\t <!doctype html>"],
    ["an XHTML page", `<?xml version="1.0"?>\n<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "x">`],
    ["comments first", "<!-- a --><!-- b -->\n<html lang=en>"],
    ["an empty comment first", "<!--><html>"],
    ["no doctype", "<HEAD><title>x</title>"],
    ["a common tag in capitals", "<DIV>x</DIV>"],
    ["a page that begins with a script", "<script src=x></script>"],
  ])("is true for %s", (_, text) => {
    expect(isHtmlPage(Buffer.from(text))).toBe(true);
  });

  it.each([
    ["a sheet", "html{color:red}"],
    ["a sheet inside comment marks", "<!-- body{color:red} -->"],
    ["a sheet after a comment mark", "<!-- body{color:red}"],
    ["a sheet inside a style tag", "<style>body{color:red}</style>"],
    ["an SVG image", `<?xml version="1.0"?><!-- drawn --><!DOCTYPE svg><svg><title>x</title></svg>`],
    ["an unclosed declaration", "<?xml "],
    ["a tag that only begins like one of HTML's", "<header-map/>"],
    ["nothing", ""],
  ])("is false for %s", (_, text) => {
    expect(isHtmlPage(Buffer.from(text))).toBe(false);
  });
});

const PAGE_STARTS = "html head body title meta".split(" ");
const FRAGMENT_STARTS = "link base script noscript iframe div main section article header footer nav aside form table h1 h2 h3 h4 h5 h6 p a b i span center font br hr ul ol dl pre img button strong".split(" ");

it.each([...PAGE_STARTS, ...FRAGMENT_STARTS])("isHtmlPage knows <%s>, whose start drops a sheet only when it opens a whole page", (tag) => {
  const answer = Buffer.from(`<${tag}>`);
  expect(isHtmlPage(answer)).toBe(true);
  expect(isWholeHtmlPage(answer)).toBe(PAGE_STARTS.includes(tag));
});

it("keeps a sheet that begins with a notice of the server's, by a link and by an @import", async () => {
  const { ctx, warnings } = answering("<br />\n<b>Notice</b>: x in <b>/s.php</b>\nbody{margin:0}\n.kept{color:red}", "text/css");
  expect(await inlineCss(`@import "/f";`, ctx.baseUrl, ctx)).toContain(".kept{color:red}");
  const doc = parseDocument(`<link rel="stylesheet" href="/f">`);
  await inlineDocument(doc, ctx);
  expect(serializeDocument(doc)).toContain(".kept{color:red}");
  expect(warnings).toEqual([]);
});

describe("a file that the site answers with an HTML page", () => {
  it.each([
    ["a url()", `.a{background:url(${URL_OF_IT})}`],
    ["a font", `@font-face{font-family:F;src:url(${URL_OF_IT})}`],
    ["an @import", `@import "${URL_OF_IT}";`],
  ])("is set aside in CSS: %s", async (_, css) => {
    for (const mime of ["text/html; charset=utf-8", "text/css", "image/png", ""]) {
      const { ctx, warnings } = answering(PAGE, mime);
      const out = await inlineCss(css, ctx.baseUrl, ctx);
      expect(out, mime).toContain(URL_OF_IT);
      expect(out, mime).toContain("page-archiver unfetched");
      expect(out, mime).not.toMatch(/data:[^,]|pa-token/);
      expect(warnings, mime).toEqual([FAILED]);
      expect(summarizeWarnings(warnings)).toEqual(["1 resource could not be loaded, set aside"]);
    }
  });

  it.each([
    ["a stylesheet link", `<link rel="stylesheet" href="${URL_OF_IT}">`, "href"],
    ["an image", `<img src="${URL_OF_IT}">`, "src"],
    ["a poster", `<video poster="${URL_OF_IT}"></video>`, "poster"],
    ["an SVG image", `<svg><image href="${URL_OF_IT}"/></svg>`, "href"],
    ["a mask image", `<svg><rect mask="image-set('${URL_OF_IT}' 1x)"/></svg>`, "mask"],
    ["an animated image", `<svg><image><set attributeName="href" to="${URL_OF_IT}"/></image></svg>`, "to"],
  ])("is set aside in the page: %s", async (_, html, name) => {
    const { ctx, warnings } = answering(PAGE, "image/png");
    const doc = parseDocument(html);
    await inlineDocument(doc, ctx);
    const out = serializeDocument(doc);
    expect(out).toContain(`${UNFETCHED_ATTRIBUTE_PREFIX}${name}="${URL_OF_IT}"`);
    expect(out).not.toMatch(/data:[^,]|pa-token/);
    expect(warnings).toEqual([FAILED]);
  });

  it("is not an image for an <object>, or for a string in a custom property, whatever type it declares", async () => {
    const { ctx, warnings } = answering(PAGE, "image/png");
    const doc = parseDocument(`<object data="${URL_OF_IT}"></object><p style="--u:'${URL_OF_IT}'"></p>`);
    await inlineDocument(doc, ctx);
    const out = serializeDocument(doc);
    expect(out).toContain(`<object ${UNFETCHED_ATTRIBUTE_PREFIX}data="${URL_OF_IT}">`);
    expect(out).toContain(`style="--u:'${URL_OF_IT}'"`);
    expect(warnings).toEqual([`object ${URL_OF_IT}: text/html is not an image; set aside`]);
  });

  it("is named in one warning, however often the page asks for it", async () => {
    const { ctx, warnings } = answering(PAGE, "text/html");
    await inlineCss(`.a{background:url(${URL_OF_IT})}.b{background:url(${URL_OF_IT})}`, ctx.baseUrl, ctx);
    expect(warnings).toEqual([FAILED]);
  });
});

describe("a file that the site answers with an HTML page after it once loaded whole", () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><g id="i"><title>whole</title></g></svg>');
  const had = (mime: string, bytes: Buffer, now = PAGE) => {
    const { ctx, warnings } = answering(now, "text/html");
    const get = async (url: string) => ({ ...(await ctx.get(url))!, earlier: async () => ({ url, mime, bytes }) });
    return { ctx: { ...ctx, get }, warnings };
  };

  it.each([
    ["an image", `<img src="/f">`, "image/png", PNG, PNG.toString("base64")],
    ["an <object>", `<object data="/f"></object>`, "image/png", PNG, PNG.toString("base64")],
    ["a string in a custom property", `<p style="--u:'/f'"></p>`, "image/png", PNG, PNG.toString("base64")],
    ["a stylesheet", `<link rel="stylesheet" href="/f">`, "text/css", Buffer.from(".whole{}"), ".whole{}"],
    ["a sprite", `<svg><use href="/f#i"/></svg>`, "image/svg+xml", SVG, "<title>whole</title>"],
  ])("is taken from that answer: %s", async (_, html, mime, bytes, kept) => {
    const { ctx, warnings } = had(mime, bytes);
    const doc = parseDocument(html);
    await inlineDocument(doc, ctx);
    expect(serializeDocument(doc)).toContain(kept);
    expect(warnings).toEqual([]);
  });

  it("is taken from the new answer when that is a stylesheet, one that begins with a stray tag too", async () => {
    const { ctx } = had("text/css", Buffer.from(".whole{}"), "<p>notice</p>.now{}");
    const doc = parseDocument(`<link rel="stylesheet" href="/f">`);
    await inlineDocument(doc, ctx);
    expect(serializeDocument(doc)).toContain(".now{}");
  });

  it("is set aside when that answer was a page too", async () => {
    const { ctx, warnings } = had("text/html", Buffer.from(PAGE));
    expect(await inlineCss(`.a{background:url(${URL_OF_IT})}.b{background:url(${URL_OF_IT})}`, ctx.baseUrl, ctx)).not.toMatch(/data:[^,]/);
    expect(new Set(warnings)).toEqual(new Set([FAILED]));
  });
});

it.each([
  ["an image", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "background:url(/f)"],
  ["a font", Buffer.from("wOF2xxxx"), "src:url(/f)"],
  ["an SVG image", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), "background:url(/f)"],
])("inlines %s served as text/html, as before", async (_, bytes, decl) => {
  const { ctx, warnings } = answering(bytes, "text/html");
  expect(await inlineCss(`.a{${decl}}`, ctx.baseUrl, ctx)).toContain(bytes.toString("base64"));
  expect(warnings).toEqual([]);
});

it("inlines a sheet served as text/html, by a link and by an @import, as before", async () => {
  const { ctx, warnings } = answering(".served{color:red}", "text/html");
  expect(await inlineCss(`@import "/f";`, ctx.baseUrl, ctx)).toContain(".served{color:red}");
  const doc = parseDocument(`<link rel="stylesheet" href="/f">`);
  await inlineDocument(doc, ctx);
  expect(serializeDocument(doc)).toContain("<style>.served{color:red}</style>");
  expect(warnings).toEqual([]);
});
