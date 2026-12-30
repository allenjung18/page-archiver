import { pathToFileURL } from "node:url";
import type { Browser } from "@playwright/test";

export interface Served {
  contentType: string;
  body: string | Buffer;
}

export function serving(browser: Browser, files: Record<string, Served>): Browser {
  return {
    newContext: async (options: Parameters<Browser["newContext"]>[0]) => {
      const context = await browser.newContext(options);
      await context.route("**/*", (route) => {
        const file = files[route.request().url()];
        return file ? route.fulfill(file) : route.abort();
      });
      return context;
    },
  } as unknown as Browser;
}

export async function openFromDisk(browser: Browser, file: string): Promise<string[]> {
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
