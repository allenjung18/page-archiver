import { existsSync } from "node:fs";
import { expect, test, type Browser } from "@playwright/test";
import { capture, importHtml, writeCapture, type Archive } from "@page-archiver/core";
import { openFromDisk, serving } from "./from-disk.ts";

const HANDLER = `console.log('page script ran'); new Image().src = 'http://evil.test/beacon'`;
const nestedTables = (times: number, late = `<img src onerror="${HANDLER}">`): string =>
  times ? `<math><mtext><table><mglyph><style></math>${nestedTables(times - 1, late)}</style></mglyph></table></mtext></math>` : late;
const atThreeDepths = (late?: string) => [1, 2, 3].map((times) => nestedTables(times, late)).join("");
const NESTED_TABLES = atThreeDepths();
const TEXT = `<h1>Tides</h1>${"<p>The tide comes in twice a day, and the moon decides how far up the beach it reaches.</p>".repeat(8)}`;
const attribute = (html: string) => html.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
const written = (html: string) => `<xmp id="x"></xmp><script>document.getElementById("x").textContent = ${JSON.stringify(`</xmp>${html}`)}</script>`;
const inFrame = (html: string) => `<iframe srcdoc="${attribute(html)}"></iframe>`;
const page = (body: string) => `<!doctype html><title>Tides</title><article>${TEXT}</article>${body}`;

const PAGE_URL = "http://public.test/tides";

const servingPage = (browser: Browser, body: string) => serving(browser, { [PAGE_URL]: { contentType: "text/html", body } });

const saves: Array<[what: string, save: (browser: Browser) => Promise<Archive>]> = [
  ["a captured page", (browser) => capture(PAGE_URL, { browser: servingPage(browser, page(written(NESTED_TABLES))) })],
  ["a frame of a captured page", (browser) => capture(PAGE_URL, { browser: servingPage(browser, page(inFrame(written(NESTED_TABLES)))) })],
  ["an imported file", async () => importHtml(page(NESTED_TABLES), { url: PAGE_URL })],
  ["a frame of an imported file", async () => importHtml(page(inFrame(NESTED_TABLES)), { url: PAGE_URL })],
];

for (const [what, save] of saves) {
  test(`markup that reads differently the second time runs no script from ${what}`, async ({ browser }, testInfo) => {
    const archive = await save(browser);
    const files = await writeCapture(testInfo.outputPath("page"), archive);
    expect(await openFromDisk(browser, files.archive)).toEqual([]);
    expect(archive.stats.removed.attributes).toBe(3);
  });
}

test("a picture that only the second reading of a captured page shows is not fetched when it is opened", async ({ browser }, testInfo) => {
  const late = atThreeDepths(`<img src="http://evil.test/late.png">`);
  const files = await writeCapture(testInfo.outputPath("page"), await capture(PAGE_URL, { browser: servingPage(browser, page(written(late))) }));
  expect(await openFromDisk(browser, files.archive)).toEqual([]);
});

test("a page whose markup never reads the same twice is refused, and nothing is written", async ({ browser }, testInfo) => {
  const outDir = testInfo.outputPath("refused");
  await expect(capture(PAGE_URL, { browser: servingPage(browser, page(written(nestedTables(20)))), outDir })).rejects.toThrow(/^refused: the HTML reads differently each time it is parsed/);
  expect(existsSync(outDir)).toBe(false);
});
