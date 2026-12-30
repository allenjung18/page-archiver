import { expect, test } from "@playwright/test";
import { capture, writeCapture } from "@page-archiver/core";
import { openFromDisk, serving, type Served } from "./from-disk.ts";

const SITE = "http://public.test";
const BEACON = "http://evil.test/beacon.png";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const page = (body: string, head = ""): Served => ({ contentType: "text/html", body: `<!doctype html><title>Tides</title>${head}<h1>Tides</h1>${body}` });

const pages: Array<[what: string, files: Record<string, Served>]> = [
  [
    "an image whose Content-Type ends the CSS string it is written into",
    {
      "/": page(`<p style="background: url(/evil.png)">The tide comes in twice a day.</p>`, `<style>body { background: url(/evil.png) }</style>`),
      "/evil.png": { contentType: `image/png"),url("${BEACON}`, body: PNG },
    },
  ],
  [
    "a <picture> in a sprite file",
    {
      "/": page(`<svg width="40" height="40"><use href="/s.svg#a"/></svg>`),
      "/s.svg": {
        contentType: "image/svg+xml",
        body: `<svg xmlns="http://www.w3.org/2000/svg"><symbol id="a"><foreignObject width="40" height="40"><picture xmlns="http://www.w3.org/1999/xhtml"><source srcset="${BEACON}"/><img/></picture></foreignObject></symbol></svg>`,
      },
    },
  ],
  [
    "an animated <image> whose id a link in a shadow root has too",
    {
      "/": page(
        `<div><template shadowrootmode="open"><svg><a id="t"></a></svg></template></div>` +
          `<svg width="40" height="40"><image id="t" width="40" height="40"/><set href="#t" attributeName="href" to="${BEACON}"/></svg>`,
      ),
    },
  ],
  [
    "an animated <image> in a shadow root whose id a link of the page has too",
    {
      "/": page(
        `<svg><a id="t"></a></svg>` +
          `<div><template shadowrootmode="open"><svg width="40" height="40"><image id="t" width="40" height="40"/><set href="#t" attributeName="href" to="${BEACON}"/></svg></template></div>`,
      ),
    },
  ],
  [
    "an @import right behind the <!-- of a stylesheet",
    {
      "/": page("", `<link rel="stylesheet" href="/a.css"><style><!--@import "${BEACON}";--></style>`),
      "/a.css": { contentType: "text/css", body: `<!--@import "${BEACON}";-->` },
    },
  ],
  [
    "a sprite file with a data: stylesheet whose scheme is split by a tab",
    {
      "/": page(`<svg width="40" height="40"><use href="/s.svg#a"/></svg>`),
      "/s.svg": {
        contentType: "image/svg+xml",
        body: `<svg xmlns="http://www.w3.org/2000/svg"><symbol id="a"><foreignObject><link xmlns="http://www.w3.org/1999/xhtml" rel="stylesheet" href="da&#9;ta:text/css,@import '${BEACON}';"/></foreignObject></symbol></svg>`,
      },
    },
  ],
  ...[
    ["%74%", "t%"],
    ["t&#9;u", "tu"],
    ["t&nbsp;", "t&nbsp;", "t"],
    ["%EF%BB%BFt", "\ufefft", "t"],
    ["%C3%A9%FF", "\u00c3\u00a9\u00ff", "\u00e9\ufffd"],
  ].map(([href, image, link = href]): [string, Record<string, Served>] => [
    `an animated <image> found by #${href}, beside a link with the id ${link}`,
    {
      "/": page(
        `<svg width="40" height="40"><a id="${link}"></a><image id="${image}" width="40" height="40"/><set href="#${href}" attributeName="href" to="${BEACON}"/></svg>`,
        `<meta charset="utf-8">`,
      ),
    },
  ]),
  ...[
    ["a hash named url", "", `<style>#url(a" )"){}h1 { background: url(${BEACON}); --q: "a"}}</style>`],
    ["an at-rule named url", "", `<style>@url(a" )");@import "${BEACON}";}</style>`],
    ["a url( right after <!--", "", `<style><!--url(a" ){}h1 { background: url(${BEACON}) }/*"*/</style>`],
    ["a hash named url in an if()", `<p style='background: if(style(--z: #url(a" )")): none; else: url(${BEACON}))'>Tide</p>`, ""],
    ["a hash named url, in an image-set()", "", `<style>#url(a" )"){}h1 { background: image-set("${BEACON}" 1x); --q: "a"}}</style>`],
  ].map(([what, body, head]): [string, Record<string, Served>] => [`a live URL behind ${what} and a stray quote`, { "/": page(body!, head) }]),
  ...[
    ["an @layer rule with a comment that holds an @import", `<style>@layer a /*;@import url(${BEACON});*/;h1 { color: red }</style>`],
    ["an at-rule with a string that holds an @import", `<style>/**/ @x";@import '${BEACON}';";h1 { color: red }</style>`],
    ["a slash, an @layer rule with an @import in a comment", `<style>/x@layer a /*;@import url(${BEACON});*/;h1 { color: red }</style>`],
  ].map(([what, head]): [string, Record<string, Served>] => [what!, { "/": page("", head) }]),
  ...[
    ["a tag in a comment in an SVG <title>", `<svg><title>Tide<!--</title><img src=${BEACON}>--></title></svg>`],
    ["a tag in the CSS of an SVG <xmp>", `<svg><xmp><foreignObject><style>/*</xmp><img src=${BEACON}>*/</style></foreignObject></xmp></svg>`],
    ["a tag in a comment in a MathML <noframes>", `<math><noframes><!--</noframes><img src=${BEACON}>--></noframes></math>`],
  ].map(([what, body]): [string, Record<string, Served>] => [what!, { "/": page(body!) }]),
];

for (const [what, files] of pages) {
  test(`a saved page asks the network for nothing when it is opened: ${what}`, async ({ browser }, testInfo) => {
    const served = Object.fromEntries(Object.entries(files).map(([path, file]) => [SITE + path, file]));
    const saved = await writeCapture(testInfo.outputPath("page"), await capture(`${SITE}/`, { browser: serving(browser, served) }));
    expect(await openFromDisk(browser, saved.archive)).toEqual([]);
  });
}
