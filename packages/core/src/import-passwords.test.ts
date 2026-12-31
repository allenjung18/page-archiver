import { expect, it } from "vitest";
import { importHtml } from "./import.ts";

const URL_OF_PAGE = "https://a.test/k";
const page = (body: string) => `<!doctype html><title>T</title>${body}`;
const stored = (body: string, url = URL_OF_PAGE) => importHtml(page(body), { url, reader: false }).html;

it.each([
  ["a tab in a url()", `<style>p{background:url("https://bob:s3\tcret@a.test/i.png")}</style>`, `url("https://a.test/i.png")`],
  ["a tab in a url() of a style attribute", `<p style="b:url('https://bob:s3&#9;cret@a.test/i.png')">x</p>`, `b:url('https://a.test/i.png')`],
  ["a tab in the scheme of a url()", `<style>p{b:url("ht\ttps://bob:s3cret@a.test/i.png")}</style>`, `url("ht\ttps://a.test/i.png")`],
  ["a tab in the host of a url()", `<style>p{b:url("//bob:s3cret@a.t\test/i.png")}</style>`, `url("//a.t\test/i.png")`],
  ["a newline written as a CSS escape", `<style>p{b:url("https://bob:s3\\a cret@a.test/i.png")}</style>`, `url("https://a.test/i.png")`],
  ["a CSS escape in an unquoted url()", `<style>p{b:url(https://bob:s3cret\\40 a.test/i.png)}</style>`, `url("https://a.test/i.png")`],
  ["a tab in an image-set()", `<style>p{b:image-set("https://bob:s3\tcret@a.test/i.png" 1x)}</style>`, `image-set("https://a.test/i.png" 1x)`],
  ["a tab in an @import", `<style>@import/**/"https://bob:s3\tcret@a.test/i.css" print;</style>`, `@import/**/"https://a.test/i.css" print;`],
  ["a tab in a custom property", `<style>p{--i:"https://bob:s3\tcret@a.test/i.png"}</style>`, `--i:"https://a.test/i.png"`],
  ["a newline in the host of a link in a link", `<a href="/r?u=https://bob:s3cret@a.te\nst/">x</a>`, `href="/r?u=https://a.te\nst/"`],
  ["a newline in a link in a link set aside", `<img data-page-archiver-unfetched-src="r?u=https://b\nob@a.test/">`, `src="r?u=https://a.test/"`],
  ["a newline in the host of a link in a data attribute", `<a data-to="/r?u=https://bob:s3cret@a.te\nst/">x</a>`, `data-to="/r?u=https://a.te\nst/"`],
  ["a newline in a link without slashes in a link", `<a href="/r?u=https:bob:s3\ncret@a.test/">x</a>`, `href="/r?u=https:a.test/"`],
  ["a user name alone in a data attribute", `<a data-to="//bob@a.test/i">x</a>`, `data-to="//a.test/i"`],
  ["a quote and an escaped newline in a url()", `<style>p{b:url('https://bob:s3\tcret@a.test/"\\a .png')}</style>`, `url("https://a.test/\\"\\a .png")`],
  ["a newline in an encoded link in a link", `<a href="/r?u=https%3A%2F%2Fbob%3As3\ncret%40a.test%2F">x</a>`, `href="/r?u=https%3A%2F%2Fa.test%2F"`],
  ["a space and a tab in a data attribute", `<img data-src="https://bob:s3 c\tret@a.test/i.png">`, `data-src="https://a.test/i.png"`],
  ["a tab in the user name in a data attribute", `<img data-src="https://bo&#9;b:s3cret@a.test">`, `data-src="https://a.test"`],
  ["a tab after the colon in a data attribute", `<img data-src="https://bob:&#9;s3cret@a.test">`, `data-src="https://a.test"`],
  ["a tab in a user name alone in a data attribute", `<img data-src="https://s3&#9;cret@a.test">`, `data-src="https://a.test"`],
  ["a space in the user name in a data attribute", `<img data-src="https://bob smith:s3cret@a.test">`, `data-src="https://a.test"`],
  ["a login that reads like a host in a data attribute", `<img data-src="https://bob.x:12 s3cret@a.test/i.png">`, `data-src="https://a.test/i.png"`],
  ["a space in the user name before a query in a data attribute", `<img data-src="https://bob x@a.test?i">`, `data-src="https://a.test?i"`],
  ["a newline after the slashes of a link in text", `<p data-n="see https://\nbob:s3cret@a.test ok">x</p>`, `data-n="see https://a.test ok"`],
  ["a newline in a login that reads like a host in text", `<p data-n="see https://bob.x:1\ns3cret@a.test/i">x</p>`, `data-n="see https://a.test/i"`],
  ["a newline in a longdesc", `<img longdesc="https://bob.x\ncret@a.test">`, `longdesc="https://a.test"`],
  ["a tab in an encoded link in a url()", `<style>p{b:url("/r?u=https%3A%2F%2Fbob%3As3\tcret%40a.test%2F")}</style>`, `url("/r?u=https%3A%2F%2Fa.test%2F")`],
  ["a style end tag written as a CSS escape in a url()", `<style>p{b:url("https://bob:s3\tcret@a.test/\\3c /style>\\3c img src=x>")}</style>`, `url("https://a.test/\\3c /style>\\3c img src=x>")}</style>`],
  ["a space in a password in one line of CSS", `<p style="b:url('https://bob:s3 cret@a.test/i.png')">x</p>`, `url(&quot;https://a.test/i.png&quot;)`],
  ...["data-src", "data-lazy-src", "data-original", "data-lazyload", "data-href", "data-url", "data-page-archiver-unfetched-data-src", "data-page-archiver-unfetched-data-original"].map((name) => [`white space in a ${name}`, `<img ${name}="https://bob.x s3cret@a.test">`, `${name}="https://a.test"`]),
  ["a password with a quote after a number in text", `<p data-n='https://bob:12" s3cret@a.test'>x</p>`, `data-n="https://a.test"`],
  ["a password of punctuation and a word behind a name with a dot in text", `<p data-n='https://bob.x:* s3cret@a.test'>x</p>`, `data-n="https://a.test"`],
  ["a password of a number, a mark and a tab in text", `<p data-n="https://bob.x:12*&#9;@a.test">x</p>`, `data-n="https://a.test"`],
  ["a password of a number and two tabs in text", `<p data-n="https://bob.x:12*&#9;&#9;@a.test">x</p>`, `data-n="https://a.test"`],
  ["a password of a number and a tab before an encoded @ in text", `<p data-n="https://bob.x:12*&#9;%40a.test">x</p>`, `data-n="https://a.test"`],
  ["a tab in a lowsrc", `<img lowsrc="https://bob.x&#9;s3cret@a.test">`, `lowsrc="https://a.test"`],
])("reads %s as a browser does, and drops the password in it", (_, body, clean) => {
  expect(stored(body)).toContain(clean);
});

it.each([
  "https: write to bob@a.test",
  "https: note: ask bob@a.test",
  "https://a.test\nbob@a.test",
  "https://a.test:8443 by bob@a.test",
  "https://b.test/\nhttps://a.test\nbob@a.test",
  "write to https:\nbob@a.test",
  "//TODO: ask bob@a.test",
  "see https://\na.test:8443\nbob@a.test",
  "see https://a.test.\nbob@a.test",
  "see https://a.test:8443.\nbob@a.test",
  "(https://a.test:8443)\nbob@a.test",
  "is it https://a.test or bob@a.test? ask",
  "https: write to bob@a.test/",
  "https://a.test: ask bob@a.test",
  "https://a.test:8443  bob@a.test",
  "https://a.test:8443, @bob can ask carol@a.test",
  ...[`"`, "'", "}", "*", "…", "`", ">", "”", `"},`, "**."].map((mark) => `https://a.test:8443${mark} or ask bob@a.test`),
  "see https://a.test:8443*\nbob@a.test",
])("keeps the text %j of a data attribute whole, on an http page too", (text) => {
  const written = text.replaceAll('"', "&quot;");
  for (const url of [URL_OF_PAGE, "http://a.test/k"]) expect(stored(`<p data-note="${written}">x</p>`, url)).toContain(`data-note="${written}"`);
});

it("leaves CSS that holds no password as it is written", () => {
  const css = `@import "//b.test/a\\20 b.css";p{b:url("https://bob@b.test/\tx");c:url( //a.test/\\40 );--n:"https://a.test:8443\\a by bob@a.test";--m:"https://a.test:8443, or bob@a.test";content:"\\201c https://a.test\\a bob@a.test"}`;
  expect(stored(`<style>${css}</style>`)).toContain(`<style>${css}</style>`);
});

it("reads a stylesheet with an @ and thousands of nested image-set()s in one go", () => {
  const css = `p{b:${"image-set(".repeat(50_000)}"https://bob:s3\tcret@a.test/i.png" 1x${")".repeat(50_000)}}`;
  const start = performance.now();
  expect(stored(`<style>${css}</style>`)).toContain(`("https://a.test/i.png" 1x)`);
  expect(performance.now() - start).toBeLessThan(5000);
});

it.each([
  ["many split passwords", "http://u\t:p@a.test/ ".repeat(50_000)],
  ["a long run of commas", `https://a.b${",".repeat(200_000)}:p@a.test`],
  ["a long run of quotes", `https://a.b:1${"'".repeat(200_000)}:p@a.test`],
])("reads an attribute with %s in one go", (_, value) => {
  const start = performance.now();
  expect(stored(`<p data-n="${value}">x</p>`)).not.toContain(":p@");
  expect(performance.now() - start).toBeLessThan(5000);
});
