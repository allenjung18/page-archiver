import { request, type APIRequestContext, type Page } from "playwright";

type Get = Pick<APIRequestContext, "get">;

export interface PageRequests {
  withCookies: Get;
  withoutCookies: Get;
}

async function userAgentOf(page: Page): Promise<string> {
  const cdp = await page.context().newCDPSession(page);
  try {
    return (await cdp.send("Browser.getVersion")).userAgent;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

export function pageRequests(page: Page): PageRequests & { close(): Promise<void> } {
  let plain: Promise<APIRequestContext> | undefined;
  const open = async () => request.newContext({ userAgent: await userAgentOf(page) });
  return {
    withCookies: page.context().request,
    withoutCookies: { get: async (url, options) => (await (plain ??= open())).get(url, options) },
    close: async () => (await plain?.catch(() => undefined))?.dispose(),
  };
}
