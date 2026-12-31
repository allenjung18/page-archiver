import { expect, it } from "vitest";
import { FRAME_ATTRIBUTES } from "./nesting.ts";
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
const framed = (html: string, frames: number, and = "&amp;"): string => (frames ? framed(`<iframe srcdoc='${html.replaceAll("&", and).replaceAll("'", "&#39;")}'></iframe>`, frames - 1, and) : html);
const inBytes = (bytes: Buffer, type = "") => page(`<a href="data:text/html${attr(type)};base64,${bytes.toString("base64")}">x</a>`);
const utf16 = (text: string) => Buffer.from(text, "utf16le");
const bigEndian = (text: string) => utf16(text).swap16();
const escaped = (bytes: Buffer) => bytes.toString("hex").replace(/../g, "%$&");
const JAPANESE = SERVER_PAGE.replace("pa-token", "pa-\u001b(Btoken");
const JAPANESE_LINK = `\u001b(B${linked(SERVER_PAGE, 1).replace("data:", "data&colon;")} `;
const behind = (text: string, times: number): string => (times ? behind(attr(text), times - 1) : text);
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
  ...['"a>b"', "<", "%3E"].map((value) => [`in a link whose type holds ${value}`, page(`<a href="data:text/html${attr(`;x=${value}`)};base64,${base64(SERVER_PAGE)}">x</a>`)]),
  ["in base64 after the same bytes in plain, both behind four references", page(`<a href="data:,${behind(`data&colon;,${attr(JAPANESE_LINK)}data&colon;;base64,${base64(JAPANESE_LINK)}`, 4)}">x</a>`)],
  ["in a url() after an open tag in another", page(`<style>p{b:url("data:image/svg+xml,%3Cstyle%3E");c:url("data:text/html,${encoded(SERVER_PAGE)}")}</style>`)],
  ["in base64 in UTF-16, by its byte order mark", inBytes(utf16(`\ufeff${SERVER_PAGE}`))],
  ["in base64 in UTF-16, big-endian, by its byte order mark", inBytes(bigEndian(`\ufeff${SERVER_PAGE}`))],
  ["in base64 in UTF-16, by a byte order mark that outranks its type", inBytes(utf16(`\ufeff${SERVER_PAGE}`), ";charset=utf-8")],
  ["in base64 in UTF-16, by its type", inBytes(utf16(SERVER_PAGE), ";charset=utf-16")],
  ["in base64 in UTF-16, by its type in quotes", inBytes(utf16(SERVER_PAGE), '; Charset="UTF-16LE"')],
  ["in base64 in UTF-16, big-endian, by its type", inBytes(bigEndian(SERVER_PAGE), ";charset=utf-16be")],
  ["in base64 in a Japanese charset, by its type", inBytes(Buffer.from(JAPANESE), ";charset=iso-2022-jp")],
  ["in base64 in a Japanese charset, by its own meta", inBytes(Buffer.from(`<meta charset="iso-2022-jp">${JAPANESE}`))],
  ["in base64 in a Japanese charset, by a meta after one in a comment", inBytes(Buffer.from(`<!--<meta charset=utf-8>--><meta charset="iso-2022-jp">${JAPANESE}`))],
  ["in base64 in a Japanese charset, by a meta after a long title", inBytes(Buffer.from(`<title>${"x".repeat(1100)}</title><meta charset="iso-2022-jp">${JAPANESE}`))],
  ["in base64 in a Japanese charset, by its XML declaration", inBytes(Buffer.from(`<?xml version="1.0" encoding="iso-2022-jp"?>${JAPANESE}`))],
  ["in base64 in a Japanese charset, with Japanese text in the tag", inBytes(Buffer.from(JAPANESE.replace("<meta ", '<meta \u001b$B">\u001bx">\u001b(B ')), ";charset=iso-2022-jp")],
  ["in base64 in UTF-16, by its XML declaration", inBytes(utf16(`<?xml version="1.0"?>${SERVER_PAGE}`))],
  ["in base64 in UTF-16, by its type after another charset in quotes", inBytes(utf16(SERVER_PAGE), ';x="a;charset=utf-8";charset=utf-16')],
  ["in base64 with a type longer than 500 characters", inBytes(Buffer.from(SERVER_PAGE), `;x=${"a".repeat(600)}`)],
  ["in base64 between marks of a Japanese charset it is not in", inBytes(Buffer.from(`\u001b$B${SERVER_PAGE}\u001b(B`))],
  ["in a link of a link in base64, behind the same page in plain text", page(`<a href="data:text/html,${encoded(linked(SERVER_PAGE, 1).replace("data:", "data&colon;"))} data:text/html;base64,${base64(linked(SERVER_PAGE, 1).replace("data:", "data&colon;"))}">x</a>`)],
  ["in percent escapes in UTF-16", page(`<a href="data:text/html;charset=utf-16,${escaped(utf16(SERVER_PAGE))}">x</a>`)],
  ["in base64 in UTF-16, behind the same bytes as an image", page(["image/png", "text/html;charset=utf-16"].map((type) => `<img src="data:${type};base64,${utf16(SERVER_PAGE).toString("base64")}">`).join("").replace('"><img src="', " "))],
  ["in a link of a link in base64 in UTF-16, written data&colon;", inBytes(utf16(linked(SERVER_PAGE, 1).replace("data:", "data&colon;")), ";charset=utf-16")],
  ...["d&#x9\nata:", "d&#9\rata:", "da&#10\n&#xAta:", "d\na\tta:"].map((scheme) => [`in a link of a link in base64, written ${JSON.stringify(scheme)}`, inBase64(linked(SERVER_PAGE, 1).replace("data:", scheme))]),
  ["in a link with a line break and a tab in its scheme", page(`<a href="d\na\tta:text/html,${encoded(SERVER_PAGE)}">x</a>`)],
  ["in a link of a link, cut by an encoded line break", page(`<a href="data:text/html,${encoded(`<a href='da\nta:text/html,${encoded(SERVER_PAGE)}'>x</a>`)}">x</a>`)],
  ...["&#38;", "&#x26;", "&#038;", "&#X026;", "&#38"].map((and) => [`in a frame seven frames deep in a link in base64, with each & written ${and}`, inBase64(framed(SERVER_PAGE.replace("pa-token", "pa&#45;token"), 7, and))]),
])("refuses a file that carries the server's write token %s, without repeating it", (_, html) => {
  expect(() => load(html)).toThrow(/^(?!.*0123456789)the file holds a page of the page-archiver server, which carries the write token: it is not saved$/);
});

it("imports a page with a pa-token meta that is not the server's", () => {
  expect(load(page(meta("public-assistance") + frame(page(meta("abc123"))))).html).toContain(`<meta name="pa-token" content="public-assistance">`);
});

it("imports a page whose data: URI holds a pa-token meta that is not the server's, or cannot be read", () => {
  const kept = [`data:text/html;charset=utf-16;base64,${utf16(page(meta("abc123"))).toString("base64")}`, `data:text/html;charset=made-up;base64,${base64(page(meta("abc123")))}`, `data:text/html;base64,${base64(page(meta("abc123")))}`, `data:text/html;base64,${base64(page(`<p>pa&#45;token, data&colon; and &lt;meta name="pa-token" content="${TOKEN}"&gt;</p>${meta("abc&#49;23")}`))}`, "data:text/html;base64,pa-token!", "data:text/html,100%&pa-token"];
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

it.each(["", "&#27;(B"])("reads links written with one more reference each in one go, each after %j", (mark) => {
  const start = performance.now();
  const links = Array.from({ length: 300 }, (_, i) => `data&colon;,${mark}`.replaceAll("&", `&${"amp;".repeat(i)}`)).join("");
  expect(load(page(`<a href="data:text/plain,${links}">x</a>`)).html).toContain("data:text/plain,");
  expect(performance.now() - start).toBeLessThan(2000);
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
