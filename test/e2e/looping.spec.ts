import { existsSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import { capture } from "@page-archiver/core";

const STOPPED = "the page stopped answering: one of its scripts may be running without end";
const LOOP = "for (;;) {}";
const FRAME = '<iframe srcdoc="<p>Frame.</p>"></iframe>';
const watch = (selector: string) => `<script>new MutationObserver(() => { ${LOOP} }).observe(document.querySelector("${selector}"), { attributes: true })</script>`;

let origin: string;
let html: string;
let go: ServerResponse | undefined;
const server = createServer((req, res) => {
  if (req.url === "/go") go = res;
  else if (req.url === "/late.png") go?.end();
  else if (req.url === "/never.png") return;
  else res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html><title>Busy</title><p>Text.</p>${html}`);
});

test.beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

test.afterAll(() => {
  server.closeAllConnections();
  server.close();
});

for (const [when, body, timeoutMs, deadlineMs] of [
  ["while it loads", `<script>${LOOP}</script>`, 1_000, undefined],
  ["after it loaded", `<script>addEventListener("load", () => setTimeout(() => { ${LOOP} }, 100))</script>`, undefined, 1_500],
  ["in a frame", `<iframe srcdoc="<script>setTimeout(() => { ${LOOP} }, 300)</script>"></iframe>`, undefined, 1_500],
  ["as it is scrolled", `<p style="height: 5000px"></p><script>addEventListener("scroll", () => { ${LOOP} })</script>`, undefined, 1_500],
  ["as its frames are marked for the snapshot", FRAME + watch("iframe"), undefined, 1_500],
  ["as its last image is fetched", `<img loading="lazy" style="display: none" src="/late.png"><script>fetch("/go").then(() => { ${LOOP} })</script>`, undefined, 1_500],
] as const) {
  test(`a page whose script loops for ever ${when} ends the capture with a plain error and nothing left`, async ({ browser }) => {
    html = body;
    const outDir = test.info().outputPath("out");
    const failed = await capture(origin, { browser, outDir, timeoutMs, idleCapMs: 300 }, deadlineMs).catch((err: Error) => err.message);
    expect(failed).toBe(STOPPED);
    expect(existsSync(outDir)).toBe(false);
    expect(browser.contexts()).toHaveLength(0);
  });
}

test("a page that answers but does not finish loading in time is not said to loop", async ({ browser }) => {
  html = '<img src="/never.png">';
  await expect(capture(origin, { browser, timeoutMs: 1_000 })).rejects.toThrow(/^page\.goto: Timeout 1000ms exceeded/);
});

test("a page that starts to loop as its picture is made loses the picture, not the archive", async ({ browser }) => {
  html = `<input type="password">${watch("input")}`;
  const { html: archived, png, warnings } = await capture(origin, { browser, extras: { png: true } }, 1_500);
  expect(archived).toContain("Text.");
  expect(png).toBeUndefined();
  expect(warnings).toEqual([expect.stringMatching(/^no screenshot: /)]);
});
