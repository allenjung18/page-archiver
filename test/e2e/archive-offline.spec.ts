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
];

for (const [what, files] of pages) {
  test(`a saved page asks the network for nothing when it is opened: ${what}`, async ({ browser }, testInfo) => {
    const served = Object.fromEntries(Object.entries(files).map(([path, file]) => [SITE + path, file]));
    const saved = await writeCapture(testInfo.outputPath("page"), await capture(`${SITE}/`, { browser: serving(browser, served) }));
    expect(await openFromDisk(browser, saved.archive)).toEqual([]);
  });
}
