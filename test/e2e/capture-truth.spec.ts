import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import { capture } from "@page-archiver/core";

const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const HIDDEN = '<img loading="lazy" style="display: none" src="/late.png">';
const COPIES = { mhtml: true, png: true, pdf: true };

let origin: string;
let first: string;
let opened: number;
let refetched: boolean;
let go: ServerResponse | undefined;
let late: ServerResponse | undefined;

const copyWarnings = (warnings: string[]) => warnings.filter((w) => !w.startsWith("network not idle"));
const picture = (res: ServerResponse) => res.writeHead(200, { "Content-Type": "image/png" }).end(PIXEL);
const server = createServer((req, res) => {
  if (req.url === "/go") go = res;
  else if (req.url === "/late.png") {
    late = res;
    go?.end();
  } else if (req.url === "/moved") {
    res.end();
    if (late) picture(late);
  } else if (req.url === "/cut.png" && (req.headers["sec-fetch-dest"] === "image" || !refetched)) {
    res.writeHead(200, { "Content-Type": "image/png", "Content-Length": 1000 }).write(PIXEL);
    setTimeout(() => res.destroy(), 50);
  } else if (req.url === "/cut.png") picture(res);
  else if (req.url === "/busy") res.writeHead(200, { "Content-Type": "text/html" }).end("<script>onmessage = () => { const end = Date.now() + 3000; while (Date.now() < end); }</script>");
  else res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html><title>Page</title>${opened++ ? '<p>Second page.</p><script>fetch("/moved")</script>' : `<p>First page.</p>${first}`}`);
});

test.beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

test.beforeEach(() => {
  opened = 0;
  refetched = false;
  go = late = undefined;
});

test.afterAll(() => {
  server.closeAllConnections();
  server.close();
});

test("a page that reloads as its last image is fetched keeps its archive and loses the copies of what came after", async ({ browser }) => {
  first = `${HIDDEN}<script>fetch("/go").then(() => location.reload())</script>`;
  const { html, mhtml, png, pdf, warnings } = await capture(origin, { browser, extras: COPIES, idleCapMs: 300 });
  expect(html).toContain("First page.");
  expect([mhtml, png, pdf]).toEqual([undefined, undefined, undefined]);
  expect(copyWarnings(warnings)).toEqual(["MHTML copy", "screenshot", "PDF"].map((what) => `no ${what}: the page had moved on from the one in the archive`));
});

test("a page that reloads while its frames are read loses the copies", async ({ browser }) => {
  first = `<iframe src="${origin.replace("127.0.0.1", "localhost")}busy"></iframe><script>
    const frame = document.querySelector("iframe");
    new MutationObserver(() => { frame.contentWindow.postMessage("", "*"); setTimeout(() => location.reload(), 1000); }).observe(frame, { attributes: true });
  </script>`;
  const { html, png, warnings } = await capture(origin, { browser, extras: { png: true } });
  expect(html).toContain("First page.");
  expect(opened).toBe(2);
  expect(png).toBeUndefined();
  expect(warnings).toContain("no screenshot: the page had moved on from the one in the archive");
});

test("a page that moves on while its screenshot is made loses the screenshot", async ({ browser }) => {
  first = `<input type="password"><p style="height: 9000px"></p><script>
    new MutationObserver(() => location.assign("/second")).observe(document.querySelector("input"), { attributes: true });
  </script>`;
  const { html, png, warnings } = await capture(origin, { browser, extras: { png: true } });
  expect(html).toContain("First page.");
  expect(opened).toBe(2);
  expect(png).toBeUndefined();
  expect(warnings).toEqual(["no screenshot: the page had moved on from the one in the archive"]);
});

test("a page that only changes its address keeps its copies", async ({ browser }) => {
  first = `${HIDDEN}<script>fetch("/go").then(() => { history.pushState(null, "", "/elsewhere"); return fetch("/moved"); })</script>`;
  const { mhtml, png, pdf, warnings } = await capture(origin, { browser, extras: COPIES, idleCapMs: 300 });
  expect([mhtml, png, pdf].map(Boolean)).toEqual([true, true, true]);
  expect(copyWarnings(warnings)).toEqual([]);
});

for (const [what, again, kept, expected] of [
  ["is fetched again", true, `src="data:image/png;base64,${PIXEL.toString("base64")}"`, []],
  ["and does so again when fetched is set aside with a warning", false, "/cut.png", [expect.stringMatching(/\/cut\.png: fetch failed \(.*\); set aside$/)]],
] as const) {
  test(`an image whose response breaks off ${what}`, async ({ browser }) => {
    refetched = again;
    first = '<img src="/cut.png">';
    const { html, warnings } = await capture(origin, { browser });
    expect(html).toContain(kept);
    expect(html).not.toContain('base64,"');
    expect(warnings).toEqual(expected);
  });
}

test("a page that scrolls smoothly is scrolled all the way and is back at its top when it is read", async ({ browser }) => {
  first = `<style>html { scroll-behavior: smooth }</style><p style="height: 9000px"></p><b>Middle</b><p style="height: 9000px"></p>
    <script>
      addEventListener("scroll", () => document.body.setAttribute("data-y", String(scrollY)));
      new IntersectionObserver(([seen]) => { if (seen.isIntersecting) seen.target.textContent = "Middle seen"; }).observe(document.querySelector("b"));
    </script>`;
  const { html } = await capture(origin, { browser });
  expect(html).toContain('data-y="0"');
  expect(html).toContain("<b>Middle seen</b>");
});
