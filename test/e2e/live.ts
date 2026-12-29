import { expect, type Browser, type Page } from "@playwright/test";
import { VIEWPORT } from "./env.ts";

export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState("load");
  await page.waitForLoadState("networkidle");
  await page.evaluate(async (step) => {
    const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
    for (let y = 0; y < document.querySelector("html")!.scrollHeight; y += step) {
      window.scrollTo(0, y);
      await frame();
      await frame();
    }
    window.scrollTo(0, document.querySelector("html")!.scrollHeight);
    await frame();
  }, VIEWPORT.height);
  await page.waitForLoadState("networkidle");
  await page.evaluate(async () => {
    window.scrollTo(0, 0);
    await (Reflect.get(Object.getPrototypeOf(document), "fonts", document) as FontFaceSet).ready;
    const decodes = [...document.querySelectorAll("img")].map((img) => img.decode().catch(() => undefined));
    await Promise.race([Promise.all(decodes), new Promise((r) => setTimeout(r, 5_000))]);
  });
}

export const LIVE_DISMISS: Readonly<Record<string, string>> = {
  "cookie-wall": "#onetrust-reject-all-handler",
};

export const LIVE_BROKEN: Readonly<Record<string, RegExp[]>> = {
  unfetched: [/\/img\/gone-pixel\.gif$/],
  "private-host": [/^http:\/\/localhost:\d+\/img\/figure\.png$/],
};

export async function screenshotLive(browser: Browser, url: string, opts: { dismiss?: string; broken?: RegExp[] } = {}): Promise<Buffer> {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: "load" });
    if (opts.dismiss) await page.click(opts.dismiss);
    await settle(page);
    const broken = await page.evaluate(() =>
      [...document.querySelectorAll("img")]
        .filter((img) => !img.complete || img.naturalWidth === 0)
        .map((img) => img.getAttribute("src") ?? img.getAttribute("data-src") ?? "(no src)"),
    );
    const expected = opts.broken ?? [];
    expect(broken, `images that did not load on the live page ${url}`).toHaveLength(expected.length);
    expected.forEach((re, i) => expect(broken[i]).toMatch(re));
    return await page.screenshot({ fullPage: true, animations: "disabled", caret: "hide" });
  } finally {
    await context.close();
  }
}
