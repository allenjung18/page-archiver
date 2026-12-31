import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { FONT_ENTRIES } from "./font-entries.ts";

const FONT = readFileSync(new URL("../../fixtures/assets/fonts/pacifico-latin-400-normal.woff2", import.meta.url));

test("Chromium takes and passes over the font entries the table says", async ({ page }) => {
  const asked = new Set<string>();
  const faces = FONT_ENTRIES.map(([entry], i) => `@font-face { font-family: f${i}; src: ${entry.replace("$U", `/first-${i}`)}, url(/second-${i}) }`);
  const texts = FONT_ENTRIES.map((_, i) => `<p style="font-family: f${i}">x</p>`);
  await page.route("http://fonts.test/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/") return route.fulfill({ contentType: "text/html", body: `<!doctype html><style>${faces.join("\n")}</style>${texts.join("")}` });
    asked.add(pathname.slice(1));
    return route.fulfill({ contentType: "font/woff2", body: FONT });
  });
  await page.goto("http://fonts.test/");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const took = FONT_ENTRIES.map(([entry], i) => [entry, asked.has(`first-${i}`)]);
  expect(took).toEqual(FONT_ENTRIES);
  expect(asked.size, "one request a face").toBe(FONT_ENTRIES.length);
});
