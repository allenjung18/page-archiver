import dns from "node:dns";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Page } from "@playwright/test";
import { capture } from "@page-archiver/core";
import { pageRequests } from "../../packages/core/src/page-requests.ts";

test.use({ userAgent: async ({ browser }, use) => use(void browser) });

const OTHER = "other.example";
const { lookup } = dns.promises;
let port: number;
let url: string;
let answer: (req: IncomingMessage, res: ServerResponse) => void;
const server = createServer((req, res) => answer(req, res));

const hiddenImage = (src: string) => `<!doctype html><title>Page</title><p>Text.</p><img loading="lazy" style="display: none" src="${src}">`;

test.beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  url = `http://127.0.0.1:${port}/`;
  const local = (host: string, options: object) => lookup(host === OTHER ? "127.0.0.1" : host, options);
  dns.promises.lookup = local as typeof lookup;
});

test.afterAll(() => {
  dns.promises.lookup = lookup;
  server.closeAllConnections();
  server.close();
});

async function withRequests(page: Page, use: (requests: Awaited<ReturnType<typeof pageRequests>>) => Promise<void>): Promise<void> {
  const requests = await pageRequests(page);
  try {
    await use(requests);
  } finally {
    await requests.close();
  }
}

test("a request without cookies looks like the browser's own and carries none of the reader's", async ({ page }) => {
  answer = (req, res) => res.end(JSON.stringify({ cookie: req.headers.cookie ?? null, agent: req.headers["user-agent"] }));
  await page.context().addCookies([{ name: "sid", value: "1", url, httpOnly: true, sameSite: "Strict" }]);
  const agent = await page.evaluate(() => navigator.userAgent);
  await withRequests(page, async ({ withCookies, withoutCookies }) => {
    expect(await (await withCookies.get(url)).json()).toEqual({ cookie: "sid=1", agent });
    expect(await (await withoutCookies.get(url)).json()).toEqual({ cookie: null, agent });
  });
});

test("a request without cookies needs nothing of a page that crashed", async ({ page }) => {
  answer = (_, res) => res.end("ok");
  await withRequests(page, async ({ withoutCookies }) => {
    const crashed = page.waitForEvent("crash");
    void page.goto("chrome://crash").catch(() => undefined);
    await crashed;
    expect(await (await withoutCookies.get(url)).text()).toBe("ok");
  });
});

test("no request is sent once the requests of a page are closed", async ({ page }) => {
  let asked = 0;
  answer = (_, res) => res.end(String(++asked));
  const requests = await pageRequests(page);
  await requests.close();
  await expect(requests.withoutCookies.get(url)).rejects.toThrow("the capture is over");
  expect(asked).toBe(0);
});

test("a capture does not send another site the cookie it set one redirect earlier", async ({ browser }) => {
  const cookies: (string | undefined)[] = [];
  answer = (req, res) => {
    if (req.url === "/") return res.writeHead(200, { "Content-Type": "text/html" }).end(hiddenImage(`http://${OTHER}:${port}/set.png`));
    if (req.url === "/set.png") return res.writeHead(302, { "Set-Cookie": "seen=1; Path=/", Location: "/read.png" }).end();
    if (req.url === "/read.png") cookies.push(req.headers.cookie);
    return res.writeHead(404).end();
  };
  await capture(url, { browser, idleCapMs: 300 });
  expect(cookies).toEqual([undefined]);
});

test("a capture that fails drops the requests it still has open to other sites", async ({ browser }) => {
  let go: ServerResponse | undefined;
  let dropped = false;
  answer = (req, res) => {
    if (req.url === "/go") go = res;
    else if (req.url === "/late.png") {
      res.on("close", () => (dropped = true));
      go?.end();
    } else res.writeHead(200, { "Content-Type": "text/html" }).end(`${hiddenImage(`http://${OTHER}:${port}/late.png`)}<script>fetch("/go").then(() => { for (;;) {} })</script>`);
  };
  await expect(capture(url, { browser, idleCapMs: 300 }, 1_500)).rejects.toThrow("the page stopped answering");
  await expect.poll(() => dropped, { timeout: 5_000 }).toBe(true);
});
