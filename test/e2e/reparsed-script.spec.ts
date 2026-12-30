import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { expect, test, type Browser } from "@playwright/test";
import { capture, importHtml, writeCapture, type Archive } from "@page-archiver/core";

const HANDLER = `console.log('page script ran'); new Image().src = 'http://evil.test/beacon'`;
const nestedForms = (times: number, late = `<img src onerror="${HANDLER}">`): string =>
  times ? `<form><math><mtext></form><form><mglyph><style></math></form>${nestedForms(times - 1, late)}</style></mglyph></form></mtext></math></form>` : late;
const atThreeDepths = (late?: string) => [1, 2, 3].map((times) => nestedForms(times, late)).join("");
const NESTED_FORMS = atThreeDepths();
const TEXT = `<h1>Tides</h1>${"<p>The tide comes in twice a day, and the moon decides how far up the beach it reaches.</p>".repeat(8)}`;
const attribute = (html: string) => html.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
const written = (html: string) => `<xmp id="x"></xmp><script>document.getElementById("x").textContent = ${JSON.stringify(`</xmp>${html}`)}</script>`;
const inFrame = (html: string) => `<iframe srcdoc="${attribute(html)}"></iframe>`;
const page = (body: string) => `<!doctype html><title>Tides</title><article>${TEXT}</article>${body}`;

const PAGE_URL = "http://public.test/tides";

function serving(browser: Browser, body: string): Browser {
  return {
    newContext: async (options: Parameters<Browser["newContext"]>[0]) => {
      const context = await browser.newContext(options);
      await context.route("**/*", (route) => (route.request().url() === PAGE_URL ? route.fulfill({ contentType: "text/html", body }) : route.abort()));
      return context;
    },
  } as unknown as Browser;
}

async function openFromDisk(browser: Browser, file: string): Promise<string[]> {
  const context = await browser.newContext();
  try {
    const seen: string[] = [];
    await context.route(/^http/, (route) => {
      seen.push(route.request().url());
      return route.abort();
    });
    const opened = await context.newPage();
    opened.on("console", (m) => seen.push(m.text()));
    await opened.goto(pathToFileURL(file).href, { waitUntil: "load" });
    await opened.waitForTimeout(300);
    return seen;
  } finally {
    await context.close();
  }
}

const saves: Array<[what: string, save: (browser: Browser) => Promise<Archive>]> = [
  ["a captured page", (browser) => capture(PAGE_URL, { browser: serving(browser, page(written(NESTED_FORMS))) })],
  ["a frame of a captured page", (browser) => capture(PAGE_URL, { browser: serving(browser, page(inFrame(written(NESTED_FORMS)))) })],
  ["an imported file", async () => importHtml(page(NESTED_FORMS), { url: PAGE_URL })],
  ["a frame of an imported file", async () => importHtml(page(inFrame(NESTED_FORMS)), { url: PAGE_URL })],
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
  const files = await writeCapture(testInfo.outputPath("page"), await capture(PAGE_URL, { browser: serving(browser, page(written(late))) }));
  expect(await openFromDisk(browser, files.archive)).toEqual([]);
});

test("a page whose markup never reads the same twice is refused, and nothing is written", async ({ browser }, testInfo) => {
  const outDir = testInfo.outputPath("refused");
  await expect(capture(PAGE_URL, { browser: serving(browser, page(written(nestedForms(20)))), outDir })).rejects.toThrow(/^refused: the HTML reads differently each time it is parsed/);
  expect(existsSync(outDir)).toBe(false);
});
