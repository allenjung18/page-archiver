import { expect, it } from "vitest";
import { FRAME_ATTRIBUTES } from "./nesting.ts";
import { importHtml } from "./import.ts";
import { RefusedUrlError } from "./page-url.ts";

const attr = (text: string) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
const deep = (levels: number, tag = "div") => `<!doctype html><title>T</title>${`<${tag}>`.repeat(levels)}x`;
const framed = (html: string, frames: number, name = "srcdoc"): string => (frames ? framed(`<iframe ${name}="${attr(html)}"></iframe>`, frames - 1, name) : html);
const inBase64 = (html: string) => `<a href="data:text/html;base64,${Buffer.from(html).toString("base64")}">x</a>`;
const load = (html: string, reader = false) => importHtml(html, { url: "https://made.test/p", reader });
const ELEMENTS = /^the file holds a page with more than 2000 elements one inside the other: it is not saved$/;
const FRAMES = /^the file holds more than 20 frames one inside the other: it is not saved$/;

it.each([
  ["a page of 2,001 levels", deep(1999), ELEMENTS],
  ["a page of 100,000 levels", deep(100_000), ELEMENTS],
  ["a drawing", deep(20_000, "g").replace("<g>", "<svg>"), ELEMENTS],
  ["templates", deep(20_000, "template"), ELEMENTS],
  ["forms closed before what is in them", `<!doctype html><title>T</title>${"<form><div></form>".repeat(1500)}`, ELEMENTS],
  ["a template in forms closed before what is in them", `<!doctype html><title>T</title>${"<form><div></form>".repeat(990)}<template>${"<div>".repeat(100)}`, ELEMENTS],
  ["a page in a frame", framed(deep(20_000), 1), ELEMENTS],
  ["a page in a frame set aside", framed(deep(20_000), 1, FRAME_ATTRIBUTES[1]), ELEMENTS],
  ["a page in base64 that names the token", inBase64(`<meta name="pa-token">${deep(50_000)}`), ELEMENTS],
  ["21 frames", framed("x", 21), FRAMES],
  ["21 frames in a page in base64 that names the token", inBase64(framed("pa-token", 21)), FRAMES],
])("refuses %s, at once", (_, html, message) => {
  const start = performance.now();
  expect(() => load(html, true)).toThrow(expect.objectContaining({ constructor: RefusedUrlError, message: expect.stringMatching(message) }));
  expect(performance.now() - start).toBeLessThan(3000);
});

it.each([
  ["2,000 levels", deep(1998), "<div>".repeat(1998)],
  ["20 frames, the last of them 2,000 levels deep", framed(deep(1998), 20), "<iframe"],
])("imports a page of %s", (_, html, kept) => {
  expect(load(html).html).toContain(kept);
});

it("makes no reader copy of a page deeper than a browser nests one, and says so", () => {
  const { reader, warnings } = load(deep(512), true);
  expect(reader).toBeUndefined();
  expect(warnings).toContain("no reader copy: the page has more than 513 elements one inside the other");
});

it("makes a reader copy of a page as deep as a browser nests one", () => {
  const { reader } = load(`<!doctype html><title>T</title>${"<span>".repeat(510)}<p>${"Plain words of an article, in a row. ".repeat(40)}`, true);
  expect(reader?.html).toContain("Plain words of an article");
});
