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
const IN_ALL = /^the file holds too many elements more than 100 levels deep: it is not saved$/;
const side = (count: number, html: string) => `<!doctype html><title>T</title>${framed(html, 1).repeat(count)}`;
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
  ["60 deep frames side by side", side(60, deep(1900)), IN_ALL],
  ["60 deep templates side by side", `<!doctype html><title>T</title>${`<template>${"<div>".repeat(1900)}</template>`.repeat(60)}`, IN_ALL],
  ["many elements side by side in a deep page", deep(1900) + "<p>a</p>".repeat(100_000), IN_ALL],
  ["8 deep frames, and 8 more in a page in base64 that names the token", side(8, deep(1900)) + inBase64(`<meta name="pa-token">${side(8, deep(1900))}`), IN_ALL],
  ["14 deep frames after 100,000 paragraphs of a flat page", `<!doctype html><title>T</title>${"<p>a</p>".repeat(100_000)}${framed(deep(1900), 1).repeat(14)}`, IN_ALL],
  ["many lines across a deep page", deep(1900) + "<hr>".repeat(20_000), IN_ALL],
  ["many end tags with nothing to close in a deep page", deep(1900) + "</li>".repeat(20_000), IN_ALL],
  ["200 deep pages in base64 that name the token", Array.from({ length: 200 }, (_, i) => inBase64(`<meta name="pa-token" content="${i}">${deep(1900)}`)).join(""), IN_ALL],
])("refuses %s, at once", (_, html, message) => {
  const start = performance.now();
  expect(() => load(html, true)).toThrow(expect.objectContaining({ constructor: RefusedUrlError, message: expect.stringMatching(message) }));
  expect(performance.now() - start).toBeLessThan(3000);
});

it.each([
  ["2,000 levels", deep(1998), "<div>".repeat(1998)],
  ["20 frames, the last of them 2,000 levels deep", framed(deep(1998), 20), "<iframe"],
  ["500 frames side by side, each 90 levels deep", side(500, deep(88)), "<iframe"],
  ["10 pages in links that name the token, each 1,900 levels deep", Array.from({ length: 10 }, (_, i) => `<a href="data:text/html,${attr(`<meta name="pa-token" content="${i}">${deep(1900)}`)}">x</a>`).join(""), "data:text"],
  ["220,000 paragraphs, 99 levels deep", deep(95) + `<section>${"<p>a</p>".repeat(1000)}</section>`.repeat(220), "<p>a</p>"],
  ["10 pages in base64 that name the token, each 1,900 levels deep", Array.from({ length: 10 }, (_, i) => inBase64(`<meta name="pa-token" content="${i}">${deep(1900)}`)).join(""), "base64"],
  ["10 frames side by side, each 1,900 levels deep", side(10, deep(1900)), "<iframe"],
  ["40,000 closed paragraphs as deep as a browser nests them", deep(505) + "<p>a</p>".repeat(40_000), "<p>a</p>"],
  ["40,000 paragraphs with no end tag as deep as a browser nests them", deep(505) + "<p>a".repeat(40_000), "<p>a</p>"],
])("imports a page of %s", (_, html, kept) => {
  expect(load(html).html).toContain(kept);
}, 30_000);

it("makes no reader copy of a page deeper than a browser nests one, and says so", () => {
  const { reader, warnings } = load(deep(512), true);
  expect(reader).toBeUndefined();
  expect(warnings).toContain("no reader copy: the page has more than 513 elements one inside the other");
});

it("makes a reader copy of a page as deep as a browser nests one", () => {
  const { reader } = load(`<!doctype html><title>T</title>${"<span>".repeat(510)}<p>${"Plain words of an article, in a row. ".repeat(40)}`, true);
  expect(reader?.html).toContain("Plain words of an article");
});
