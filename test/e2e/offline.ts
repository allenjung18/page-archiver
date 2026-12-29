import { readFileSync } from "node:fs";
import type { Browser, Page } from "@playwright/test";
import { ARCHIVE_CSP } from "@page-archiver/core";
import { VIEWPORT } from "./env.ts";

export const ARCHIVE_URL = "http://archive.localhost/archive.html";

export interface CspViolation {
  directive: string;
  blockedURI: string;
  sample: string;
}

export interface OfflineOpen {
  blocked: string[];
  violations: CspViolation[];
  screenshot: Buffer;
}

export async function openOffline(
  browser: Browser,
  archiveFile: string,
  opts: { csp?: boolean; inspect?: (page: Page) => Promise<void> } = {},
): Promise<OfflineOpen> {
  const body = readFileSync(archiveFile);
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  await context.setOffline(true);
  const blocked: string[] = [];
  const violations: CspViolation[] = [];
  try {
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (request.url() === ARCHIVE_URL && request.isNavigationRequest()) {
        const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8" };
        if (opts.csp !== false) headers["content-security-policy"] = ARCHIVE_CSP;
        await route.fulfill({ status: 200, headers, body });
        return;
      }
      blocked.push(`${request.resourceType()} ${request.url()}`);
      await route.abort("blockedbyclient");
    });
    await context.exposeBinding("__paCspViolation", (_source, v: CspViolation) => {
      violations.push(v);
    });
    await context.addInitScript(() => {
      const report = (window as unknown as { __paCspViolation: (v: unknown) => void })
        .__paCspViolation;
      document.addEventListener("securitypolicyviolation", (e) => {
        report({ directive: e.effectiveDirective, blockedURI: e.blockedURI, sample: e.sample });
      });
    });
    const page = await context.newPage();
    const response = await page.goto(ARCHIVE_URL, { waitUntil: "load" });
    if (response?.status() !== 200) throw new Error(`archive did not load: ${response?.status()}`);
    await page.waitForLoadState("networkidle");
    await page.evaluate(async () => {
      await (Reflect.get(Object.getPrototypeOf(document), "fonts", document) as FontFaceSet).ready;
      const decodes = [...document.querySelectorAll("img")].map((img) => img.decode().catch(() => undefined));
      await Promise.race([Promise.all(decodes), new Promise((r) => setTimeout(r, 5_000))]);
      for (let i = 0; i < 2; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
    });
    if (opts.inspect) await opts.inspect(page);
    const screenshot = await page.screenshot({ fullPage: true, animations: "disabled", caret: "hide" });
    return { blocked, violations, screenshot };
  } finally {
    await context.close();
  }
}
