import { request, type APIRequestContext, type Page } from "playwright";

type Get = Pick<APIRequestContext, "get">;

export interface PageRequests {
  withCookies: Get;
  withoutCookies: Get;
}

export async function pageRequests(page: Page): Promise<PageRequests & { close(): Promise<void> }> {
  const userAgent = await page.evaluate(() => navigator.userAgent);
  const opened: Promise<APIRequestContext>[] = [];
  let closed = false;
  return {
    withCookies: page.context().request,
    withoutCookies: {
      get: async (url, options) => {
        if (closed) throw new Error("the capture is over");
        const client = request.newContext({ userAgent });
        opened.push(client);
        return (await client).get(url, options);
      },
    },
    close: async () => {
      closed = true;
      await Promise.all(opened.map(async (client) => (await client).dispose().catch(() => undefined)));
    },
  };
}
