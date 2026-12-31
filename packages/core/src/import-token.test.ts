import { expect, it } from "vitest";
import { FRAME_ATTRIBUTES } from "./file-base.ts";
import { importHtml } from "./import.ts";

const TOKEN = "0123456789abcdef".repeat(3);
const page = (body: string) => `<!doctype html><title>T</title>${body}`;
const meta = (content: string) => `<meta name="pa-token" content="${content}">`;
const attr = (text: string) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
const frame = (html: string, name = "srcdoc") => `<iframe ${name}="${attr(html)}"></iframe>`;
const base64 = (text: string) => Buffer.from(text).toString("base64");
const encoded = (text: string) => encodeURIComponent(text);
const SERVER_PAGE = page(meta(TOKEN));
const linked = (html: string, links: number): string => (links ? linked(`<a href="data:text/html,${attr(html)}">x</a>`, links - 1) : html);
const inBase64 = (html: string) => page(`<a href="data:text/html;base64,${base64(html)}">x</a>`);
const framed = (html: string, frames: number): string => (frames ? framed(frame(html), frames - 1) : html);
const load = (html: string) => importHtml(html, { url: "https://made.test/p", reader: false });

it.each([
  ["in the page", page(meta(TOKEN))],
  ["in a frame's srcdoc", page(frame(page(meta(TOKEN))))],
  ["in a frame's srcdoc set aside", page(frame(page(meta(TOKEN)), FRAME_ATTRIBUTES[1]))],
  ["in a frame of a frame", page(frame(page(frame(page(meta(TOKEN))))))],
  ["in a template", page(`<template>${meta(TOKEN)}</template>`)],
  ["in an image", page(`<img src="data:image/png;base64,${base64(SERVER_PAGE)}">`)],
  ["in an image of a list", page(`<img srcset="/a.png 1x, data:image/png,${encoded(SERVER_PAGE)} 2x">`)],
  ["in an image of a list, in base64", page(`<img srcset="data:image/png;base64,${base64(SERVER_PAGE.padEnd(Math.ceil(SERVER_PAGE.length / 3) * 3))} 2, /a.png 1x">`)],
  ["in a url()", page(`<style>p{background:url("data:image/png;base64,${base64(SERVER_PAGE)}")}</style>`)],
  ["in a url() with CSS escapes", page(`<style>p{background:url("data:text/html,${SERVER_PAGE.replaceAll('"', '\\"')}")}</style>`)],
  ["in a style attribute", page(`<p style="background:url(data:;base64,${base64(SERVER_PAGE)})">x</p>`)],
  ["in a link", page(`<a href="data:text/html,${encoded(SERVER_PAGE)}">x</a>`)],
  ["in a link, unencoded", page(`<a href='data:text/html,${SERVER_PAGE}'>x</a>`)],
  ["in a link, in base64 cut by spaces and escapes", page(`<a href="DATA:text/html; BASE64 ,${base64(SERVER_PAGE).replace(/.{20}/g, "$&\n%20").replaceAll("=", "%3D")}">x</a>`)],
  ["in a link, cut by line breaks", page(`<a href="da\nta:text/html,${encoded(SERVER_PAGE).replace("pa-token", "pa-\ntoken")}">x</a>`)],
  ["in a frame's address set aside", page(`<iframe data-page-archiver-unfetched-src="data:text/html;base64,${base64(SERVER_PAGE)}"></iframe>`)],
  ["in a data: URI of a frame's srcdoc", page(frame(page(`<img src="data:;base64,${base64(SERVER_PAGE)}">`)))],
  ["in a data: URI of a data: URI", page(`<a href="data:text/html;base64,${base64(page(`<img src="data:;base64,${base64(SERVER_PAGE)}">`))}">x</a>`)],
  ["in a link of a link, encoded twice", page(`<a href="data:text/html,${encoded(page(`<a href="data:text/html,${encoded(SERVER_PAGE)}">x</a>`))}">x</a>`)],
  ["in a link of a link, with its quotes written &quot;", page(linked(SERVER_PAGE, 2))],
  ["in a link four links deep, with quotes written &quot; again and again", page(linked(SERVER_PAGE, 5))],
  ["in a link of a link, behind the end of a text area", page(linked(`</textarea>${linked(SERVER_PAGE, 1)}`, 1))],
  ["in a link of a link in a link in base64", page(`<a href="data:;base64,${base64(linked(SERVER_PAGE, 2))}">x</a>`)],
  ["in a link of a link, with its quotes written &quot; and encoded", page(`<a href="data:text/html,${encoded(`<a href="data:text/html,${encoded(attr(SERVER_PAGE))}">x</a>`)}">x</a>`)],
  ["in a link of a link, in base64 with characters written as numbers", page(`<a href="data:text/html,${attr(`<a href="data:;base64,${base64(SERVER_PAGE).replace(/^./, (c) => `&#${c.charCodeAt(0)};`)}">x</a>`)}">x</a>`)],
  ["in a link, behind an icon of its own", page(`<a href="data:text/html,${encoded(`<link rel="icon" href="data:image/png;base64,aGk=">${SERVER_PAGE}`)}">x</a>`)],
  ["in a url() after another in base64", page(`<style>p{b:url(data:;base64,aGk=);c:url(data:;base64,${base64(SERVER_PAGE)})}</style>`)],
  ["in a link in base64, with the token's name written with a reference", inBase64(SERVER_PAGE.replace("pa-token", "pa&#45;token"))],
  ["in a frame of a link in base64, with the token's name written with a reference", inBase64(frame(SERVER_PAGE.replace("pa-token", "pa&#45;token")))],
  ["in a frame seven frames deep in a link in base64, with the token's name written with a reference", inBase64(framed(SERVER_PAGE.replace("pa-token", "pa&#45;token"), 7))],
  ["in a link in base64, with the token's name written with references to references", inBase64(frame(SERVER_PAGE.replace("pa-token", "pa&#45;token")).replace("&amp;#45;", "&#38;#45;"))],
  ["in a frame of a link in base64, with its tags written with references too", inBase64(frame(SERVER_PAGE.replace("pa-token", "pa&#45;token")).replaceAll("<!", "&lt;!").replaceAll("<meta", "&lt;meta"))],
  ["in a link in base64, with a slash after the tag's name", inBase64(SERVER_PAGE.replace("<meta ", "<meta/"))],
  ...["data&colon;", "data&#58;", "d&#x61;ta:", "da&Tab;ta:", "da&NewLine;ta:", ..."dat:DAT\t\n\r".split("").flatMap((c) => [`&#0${c.charCodeAt(0)};`, `&#x0${c.charCodeAt(0).toString(16)};`].map((ref) => (c < " " ? `da${ref}ta:` : "data:".replace(c.toLowerCase(), ref))))].map((scheme) => [`in a link of a link in base64, written ${scheme}`, inBase64(linked(SERVER_PAGE, 1).replace("data:", scheme))]),
  ["in a link of a frame of a link in base64, written data&colon;", inBase64(frame(linked(SERVER_PAGE, 1).replace("data:", "data&colon;")))],
  ["in base64 in a link of a link in base64, written data&colon;", inBase64(inBase64(SERVER_PAGE).replace("data:", "data&colon;"))],
  ["in a url() after an open tag in another", page(`<style>p{b:url("data:image/svg+xml,%3Cstyle%3E");c:url("data:text/html,${encoded(SERVER_PAGE)}")}</style>`)],
])("refuses a file that carries the server's write token %s, without repeating it", (_, html) => {
  expect(() => load(html)).toThrow(/^(?!.*0123456789)the file holds a page of the page-archiver server, which carries the write token: it is not saved$/);
});

it("imports a page with a pa-token meta that is not the server's", () => {
  expect(load(page(meta("public-assistance") + frame(page(meta("abc123"))))).html).toContain(`<meta name="pa-token" content="public-assistance">`);
});

it("imports a page whose data: URI holds a pa-token meta that is not the server's, or cannot be read", () => {
  const kept = [`data:text/html;base64,${base64(page(meta("abc123")))}`, `data:text/html;base64,${base64(page(`<p>pa&#45;token, data&colon; and &lt;meta name="pa-token" content="${TOKEN}"&gt;</p>${meta("abc&#49;23")}`))}`, "data:text/html;base64,pa-token!", "data:text/html,100%&pa-token"];
  const { html } = load(page(kept.map((href) => `<a href="${href}">x</a>`).join("")));
  for (const href of kept) expect(html).toContain(href.replace("&", "&amp;"));
});

it("reads a stylesheet with many data: URIs and a class named like the token in one go", () => {
  const css = 'p{b:url("data:image/svg+xml,%3Csvg/%3E")}'.repeat(3000) + "data:".repeat(20000) + ".spa-token{}";
  const start = performance.now();
  expect(load(page(`<style>${css}</style>`)).html).toContain(".spa-token");
  expect(performance.now() - start).toBeLessThan(5000);
});

it("reads data: URIs nested in base64, each with a reference written many times over, in one go", () => {
  const nested = Array.from({ length: 14 }).reduce<string>((inner) => `data:;base64,${base64(inner)}&amp;amp;amp;amp;`, "x");
  const start = performance.now();
  expect(load(page(`<a href="${nested}">x</a>`)).html).toContain("data:;base64,");
  expect(performance.now() - start).toBeLessThan(5000);
});

it("reads a deeply nested page in base64 that has a meta and a reference of its own in one go", () => {
  const start = performance.now();
  expect(load(inBase64(`<meta name="x">&amp;${"<div>".repeat(50_000)}`)).html).toContain("data:text/html;base64,");
  expect(performance.now() - start).toBeLessThan(5000);
});

it("reads a reference written many times over in a page in base64 that has a meta in one go", () => {
  const start = performance.now();
  expect(load(inBase64(`<meta name="x&${"#38;".repeat(20_000)}">`)).html).toContain("data:text/html;base64,");
  expect(performance.now() - start).toBeLessThan(5000);
});
