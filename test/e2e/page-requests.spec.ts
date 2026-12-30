import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import { pageRequests } from "../../packages/core/src/page-requests.ts";

test.use({ userAgent: async ({ browser }, use) => use(void browser) });

test("a request without cookies looks like the browser's own and carries none of the reader's", async ({ browser }) => {
  const server = createServer((req, res) => res.end(JSON.stringify({ cookie: req.headers.cookie ?? null, agent: req.headers["user-agent"] })));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const context = await browser.newContext();
  const page = await context.newPage();
  const requests = pageRequests(page);
  try {
    await context.addCookies([{ name: "sid", value: "1", url, httpOnly: true, sameSite: "Strict" }]);
    const agent = await page.evaluate(() => navigator.userAgent);
    expect(await (await requests.withCookies.get(url)).json()).toEqual({ cookie: "sid=1", agent });
    expect(await (await requests.withoutCookies.get(url)).json()).toEqual({ cookie: null, agent });
  } finally {
    await requests.close();
    await context.close();
    server.close();
  }
});
