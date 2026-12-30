import { extractReader, renderReader } from "@page-archiver/core";
import { expect, test, type Page } from "@playwright/test";

const PHONE = { width: 375, height: 700 };
const COLUMN = PHONE.width - 40;
const PROSE = "<p>The keeper wrote one line a night in the ledger, and nobody read it for forty years. The tide, the wind and the lamp oil were all he ever noted, until one night in March.</p>".repeat(4);

const widthOf = (page: Page, selector: string) => page.locator(selector).first().evaluate((el) => el.getBoundingClientRect().width);
const svg = (attrs: string) => `<p>See <svg ${attrs}><rect width="100%" height="100%"></rect></svg> here.</p>`;

interface Case {
  name: string;
  body: string;
  dir?: string;
  path?: string;
  check?: (page: Page) => Promise<void>;
}

const icon = async (page: Page) => {
  const box = await page.locator(".pa-content svg").boundingBox();
  expect(Math.max(box!.width, box!.height)).toBeLessThanOrEqual(24);
};
const width = (selector: string, expected: number) => async (page: Page) => expect(await widthOf(page, selector)).toBeCloseTo(expected, 0);

const CASES: Case[] = [
  { name: "long source URL", body: "", path: `/story?utm=${"a".repeat(200)}` },
  { name: "long word", body: `<p>${"w".repeat(200)}</p>` },
  {
    name: "wide table",
    body: `<table><tr>${"<th>Measurement</th>".repeat(8)}</tr><tr>${"<td>1234567890</td>".repeat(8)}</tr></table>`,
    check: async (page) => {
      const table = await page.locator(".pa-content table").evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth, mode: getComputedStyle(el).overflowX }));
      expect(table.mode).toBe("auto");
      expect(table.client).toBeLessThanOrEqual(COLUMN);
      expect(table.scroll).toBeGreaterThan(table.client);
    },
  },
  ...["iframe", "embed", "object"].map((tag) => ({
    name: `wide ${tag}`,
    body: `<p><${tag} width="560" height="315" ${tag === "object" ? "data" : "src"}="https://www.youtube.com/embed/abc"></${tag}></p>`,
    check: async (page: Page) => {
      const box = await page.locator(`.pa-content ${tag}`).boundingBox();
      expect(box!.width).toBeLessThanOrEqual(COLUMN);
      expect(box!.height).toBeGreaterThan(300);
    },
  })),
  {
    name: "right-to-left quote",
    dir: "rtl",
    body: "<blockquote><p>A quoted line.</p></blockquote>",
    check: async (page) => {
      const sides = await page.locator("blockquote").evaluate((el) => {
        const s = getComputedStyle(el);
        return [s.borderRightWidth, s.paddingRight, s.borderLeftWidth, s.paddingLeft];
      });
      expect(sides).toEqual(["3px", "18px", "0px", "0px"]);
    },
  },
  { name: "icon", body: svg(`viewBox="0 0 16 16"`), check: icon },
  { name: "icon at the size limit, comma-separated", body: svg(`viewBox="0,0,64,64"`), check: icon },
  { name: "tall icon", body: svg(`viewBox="0 0 8 64"`), check: icon },
  { name: "small viewBox with only a height", body: svg(`viewBox="0 0 16 16" height="16"`), check: icon },
  { name: "wide icon", body: svg(`viewBox="0 0 64 8"`), check: icon },
  { name: "wide illustration", body: svg(`viewBox="0 0 800 40"`), check: width(".pa-content svg", COLUMN) },
  { name: "tall illustration", body: svg(`viewBox="0 0 40 800"`), check: width(".pa-content svg", COLUMN) },
  { name: "illustration just over the limit", body: svg(`viewBox="0 0 65 65"`), check: width(".pa-content svg", COLUMN) },
  { name: "small viewBox with a width", body: svg(`viewBox="0 0 16 16" width="200"`), check: width(".pa-content svg", 200) },
  {
    name: "small viewBox nested in an illustration",
    body: `<p>A chart: <svg viewBox="0 0 800 400"><g><svg viewBox="0 0 16 8"><rect width="100%" height="100%"></rect></svg></g></svg></p>`,
    check: width(".pa-content rect", COLUMN),
  },
];

test("the reader copy fits a phone-width screen", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.route(/^https?:/, (route) => route.fulfill({ contentType: "text/html", body: "<p>player</p>" }));
  for (const c of CASES) {
    await test.step(c.name, async () => {
      const url = `https://example.com${c.path ?? "/story"}`;
      const source = `<!doctype html><html lang="en" dir="${c.dir ?? "ltr"}"><head><title>The ledger</title></head><body><article><h1>The ledger</h1>${PROSE}${c.body}${PROSE}</article></body></html>`;
      await page.setContent(renderReader(extractReader(source, url)!, { url, capturedAt: new Date(0) }));
      expect(await page.evaluate(() => document.documentElement.scrollWidth), "page width").toBeLessThanOrEqual(PHONE.width);
      await c.check?.(page);
    });
  }
});
