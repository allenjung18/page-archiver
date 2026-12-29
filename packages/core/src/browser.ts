import { chromium, type Browser, type BrowserContext, type BrowserContextOptions } from "playwright";

export const VIEWPORT = { width: 1280, height: 900 } as const;

export function contextOptions(): BrowserContextOptions {
  return { viewport: { ...VIEWPORT }, deviceScaleFactor: 1, bypassCSP: true };
}

export interface BrowserOptions {
  profileDir?: string | undefined;
  headed?: boolean | undefined;
  browser?: Browser | undefined;
}

export interface BrowserSession {
  context: BrowserContext;
  close(): Promise<void>;
}

export async function openBrowser(opts: BrowserOptions = {}): Promise<BrowserSession> {
  if (opts.profileDir) {
    const context = await chromium.launchPersistentContext(opts.profileDir, { ...contextOptions(), headless: !opts.headed });
    return { context, close: () => context.close() };
  }
  if (opts.browser) {
    const context = await opts.browser.newContext(contextOptions());
    return { context, close: () => context.close() };
  }
  const browser = await chromium.launch({ headless: !opts.headed });
  try {
    const context = await browser.newContext(contextOptions());
    return { context, close: () => browser.close() };
  } catch (err) {
    await browser.close();
    throw err;
  }
}
