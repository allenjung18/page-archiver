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
let frameScript: string;
let cutLater: ServerResponse | undefined;
let slowAsked: number;
let onceAsked: number;
let onceIsPage: boolean;
let cutOnce: Set<string>;
let resets: number;

const copyWarnings = (warnings: string[]) => warnings.filter((w) => !w.startsWith("network not idle"));
const picture = (res: ServerResponse) => res.writeHead(200, { "Content-Type": "image/png" }).end(PIXEL);
const server = createServer((req, res) => {
  if (req.url === "/go") go = res;
  else if (req.url === "/late.png") {
    late = res;
    go?.end();
    if (cutLater) {
      cutLater.destroy();
      setTimeout(() => picture(res), 300);
    }
  } else if (req.url === "/moved") {
    res.end();
    if (late) picture(late);
  } else if (req.url === "/reset.png") {
    if (resets-- > 0) req.socket.resetAndDestroy();
    else picture(res);
  } else if (req.url === "/cut.png" && (req.headers["sec-fetch-dest"] === "image" || !refetched)) {
    res.writeHead(200, { "Content-Type": "image/png", "Content-Length": 1000 }).write(PIXEL);
    setTimeout(() => res.destroy(), 50);
  } else if (req.url === "/cut.png") picture(res);
  else if (req.url === "/slow.png") {
    slowAsked++;
    if (slowAsked > 1) picture(res);
    else {
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": 1000 }).flushHeaders();
      setTimeout(() => res.destroy(), 6000);
    }
  } else if (req.url === "/once.png") {
    const headers = { "Content-Type": "image/png", "Cache-Control": "no-store" };
    onceAsked++;
    if (onceAsked === 1) res.writeHead(200, headers).end(PIXEL);
    else if (onceAsked > 2 && onceIsPage) res.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><p>Sign in.</p>");
    else {
      res.writeHead(200, { ...headers, "Content-Length": 1000 }).flushHeaders();
      setTimeout(() => res.destroy(), 50);
    }
  } else if (req.url === "/cut-later-frame") {
    cutLater = res.writeHead(200, { "Content-Type": "text/html", "Content-Length": 9000 });
    res.write("<p>As far as it came.</p>");
  } else if (req.url?.startsWith("/cut-then-") && cutOnce.has(req.url)) {
    if (req.url === "/cut-then-none") res.writeHead(204).end();
    else res.writeHead(200, req.url === "/cut-then-file" ? { "Content-Type": "text/html", "Content-Disposition": "attachment" } : { "Content-Type": "application/zip" }).end("PK");
  } else if (req.url?.startsWith("/cut-frame") || req.url?.startsWith("/cut-then-")) {
    const again = req.url.startsWith("/cut-then-");
    if (again) cutOnce.add(req.url);
    const next = again ? req.url : (new URL(req.url, origin).searchParams.get("next") ?? "");
    res.writeHead(200, { "Content-Type": "text/html", "Content-Length": 9000 }).write(`<!doctype html><p>As far as it came.</p><script>${next && `setTimeout(() => location.assign("${next}"), 400)`}</script>`);
    setTimeout(() => res.destroy(), 200);
  } else if (req.url === "/none") {
    res.writeHead(204).end();
  } else if (req.url === "/outer-frame") {
    res.writeHead(200, { "Content-Type": "text/html" }).end('<iframe src="/cut-frame?inner"></iframe>');
  } else if (req.url === "/moving-cut-frame") {
    res.writeHead(200, { "Content-Type": "text/html", "Content-Length": 9000 }).write('<p>Moved.</p><script>history.replaceState(null, "", "/new-address")</script>');
    setTimeout(() => res.destroy(), 200);
  } else if (req.url === "/unfinished-frame") {
    res.writeHead(200, { "Content-Type": "text/html", "Content-Length": 9000 }).write('<p>Not all of it.</p><script>if (!location.hash) setTimeout(() => location.assign("/whole-frame"), 200)</script>');
  } else if (req.url === "/late-frame") setTimeout(() => res.writeHead(200, { "Content-Type": "text/html" }).end("<p>Late frame.</p>"), 2000);
  else if (req.url === "/refused-frame") res.writeHead(200, { "Content-Type": "text/html", "X-Frame-Options": "DENY" }).end("<p>Refused.</p>");
  else if (req.url === "/download-frame") res.writeHead(200, { "Content-Type": "text/html" }).end('<p>Offers a file.</p><script>location.assign("/cut-file")</script>');
  else if (req.url === "/cut-file") {
    res.writeHead(200, { "Content-Type": "application/zip", "Content-Disposition": "attachment", "Content-Length": 1000 }).write("PK");
    setTimeout(() => res.destroy(), 200);
  } else if (req.url === "/whole-frame") res.writeHead(200, { "Content-Type": "text/html" }).end('<p>Whole frame.</p><script>fetch("/moved")</script>');
  else if (req.url?.split("?")[0] === "/frame") res.writeHead(200, { "Content-Type": "text/html" }).end(`<p>Frame as archived.</p><script>${frameScript}</script>`);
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
  go = late = cutLater = undefined;
  slowAsked = 0;
  onceAsked = 0;
  onceIsPage = false;
  cutOnce = new Set();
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

for (const [what, times, kept, expected] of [
  ["once is fetched again", 1, `src="data:image/png;base64,${PIXEL.toString("base64")}"`, []],
  ["twice is set aside with one warning", 2, "/reset.png", [expect.stringMatching(/\/reset\.png: fetch failed \(.*ECONNRESET\); set aside$/)]],
] as const) {
  test(`an image whose connection is reset before any answer ${what}`, async ({ browser }) => {
    resets = times;
    first = '<img loading="lazy" style="display: none" src="/reset.png">';
    const { html, warnings } = await capture(origin, { browser });
    expect(html).toContain(kept);
    expect(warnings).toEqual(expected);
    expect(resets).toBe(times === 1 ? -1 : 0);
  });
}

for (const [what, isPage] of [
  ["breaks off again", false],
  ["gets an HTML page", true],
] as const) {
  test(`an image that loaded whole and breaks off when the page asks again is archived as it was when the archive's own fetch ${what}`, async ({ browser }) => {
    onceIsPage = isPage;
    first = `<img src="/once.png"><script>addEventListener("load", () => fetch("/once.png").then((r) => r.blob()).catch(() => 0))</script>`;
    const { html, warnings } = await capture(origin, { browser });
    expect(html).toContain(`src="data:image/png;base64,${PIXEL.toString("base64")}"`);
    expect(warnings).toEqual([]);
    expect(onceAsked).toBe(3);
  });
}

test("an image that breaks off while the archive waits for it is not requested by the browser again", async ({ browser }) => {
  first = '<img loading="lazy" src="/slow.png">';
  const { html } = await capture(origin, { browser, idleCapMs: 300 });
  expect(html).toContain(`src="data:image/png;base64,${PIXEL.toString("base64")}"`);
  expect(slowAsked).toBe(2);
});

test("a frame whose own HTML breaks off is archived as far as it came, with a warning", async ({ browser }) => {
  const paths = ["cut-frame", "cut-frame?next=/cut-file", "cut-frame?next=/none", "cut-then-none", "outer-frame", "moving-cut-frame", "whole-frame", "refused-frame", "download-frame"];
  first = `${paths.map((path) => `<iframe src="/${path}"></iframe>`).join("")}<iframe id="mended" src="/cut-frame?mended"></iframe>
    <script>setTimeout(() => (document.querySelector("#mended").srcdoc = "<p>Mended.</p>"), 400)</script>`;
  const { html, warnings } = await capture(origin, { browser });
  expect(html).toContain("As far as it came.");
  expect(html).toContain("Whole frame.");
  expect(html).toContain("Mended.");
  const broken = ["cut-frame", "cut-frame?inner", "cut-frame?next=/cut-file", "cut-frame?next=/none", "cut-then-none", "new-address"];
  expect(warnings.filter((w) => w.includes("broke off")).sort()).toEqual(broken.map((at) => `frame ${origin}${at}: its HTML broke off; archived as far as it came`));
});

test("a frame that broke off keeps its warning when its own address then answers with a download", async ({ browser }) => {
  first = '<iframe src="/cut-then-file"></iframe><iframe src="/cut-then-zip"></iframe>';
  const { html, warnings } = await capture(origin, { browser });
  expect(html.split("As far as it came.")).toHaveLength(3);
  expect(warnings).toEqual(["cut-then-file", "cut-then-zip"].map((at) => `frame ${origin}${at}: its HTML broke off; archived as far as it came`));
});

test("a page is not waited for when all that is left to arrive are documents its frames have moved on from", async ({ browser }) => {
  first = `<iframe src="/unfinished-frame"></iframe><iframe id="blank" src="/unfinished-frame#blank"></iframe><iframe id="gone" src="/unfinished-frame#gone"></iframe>
    <script>setTimeout(() => { document.querySelector("#blank").src = "about:blank"; document.querySelector("#gone").remove(); }, 400)</script>`;
  const { html, warnings } = await capture(origin, { browser, idleCapMs: 5000 });
  expect(html).toContain("Whole frame.");
  expect(html).not.toContain("Not all of it.");
  expect(warnings).toEqual([]);
});

test("a page is not waited for either when its frame had taken the address of an earlier 204 before it moved on", async ({ browser }) => {
  first = `<iframe src="/none"></iframe><script>addEventListener("load", () => {
    const f = document.querySelector("iframe");
    f.src = "/unfinished-frame#stay";
    const shown = setInterval(() => {
      if (f.contentWindow.location.hash !== "#stay") return;
      clearInterval(shown);
      f.contentWindow.history.replaceState(null, "", "/none");
      f.src = "about:blank";
    }, 20);
  })</script>`;
  const { html, warnings } = await capture(origin, { browser, idleCapMs: 5000 });
  expect(html).not.toContain("Not all of it.");
  expect(warnings).toEqual([]);
});

test("a page is waited for when it is still on its way to a frame whose blank page moves to a fragment", async ({ browser }) => {
  first = `<iframe></iframe><script>addEventListener("load", () => {
    const f = document.querySelector("iframe");
    f.src = "/late-frame";
    setTimeout(() => { f.contentWindow.location.hash = "part"; }, 200);
  })</script>`;
  const { html, warnings } = await capture(origin, { browser });
  expect(html).toContain("Late frame.");
  expect(warnings).toEqual([]);
});

test("a frame that breaks off while the archive is made has the warning too", async ({ browser }) => {
  first = `${HIDDEN}<script>addEventListener("load", () => { const f = document.createElement("iframe"); f.src = "/cut-later-frame"; document.body.append(f); })</script>`;
  const { html, warnings, meta } = await capture(origin, { browser, idleCapMs: 300 });
  const warning = `frame ${origin}cut-later-frame: its HTML broke off; archived as far as it came`;
  expect(html).toContain("As far as it came.");
  expect(warnings).toContain(warning);
  expect(meta.warnings).toContain(warning);
});

for (const [what, style, script, warned] of [
  ["opens another page", "", 'location.assign("/whole-frame")', true],
  ["opens a page of another site", "", 'location.assign(`http://localhost:${location.port}/whole-frame`)', true],
  ["reloads", "", "location.reload()", true],
  ["only changes its address", "", '{ history.pushState(null, "", "/elsewhere"); fetch("/moved"); }', false],
  ["adds another frame", "", '{ const f = parent.document.createElement("iframe"); f.src = "/whole-frame"; parent.document.body.append(f); }', false],
  ["opens another page where it is not shown", "display: none", 'location.assign("/whole-frame")', false],
  ["opens another page in a box of one pixel", "border: 0; width: 1px; height: 1px", 'location.assign("/whole-frame")', false],
] as const) {
  test(`a frame that ${what} after it was archived ${warned ? "keeps the copies, with a warning" : "is no warning"}`, async ({ browser }) => {
    frameScript = `if (performance.getEntriesByType("navigation")[0].type === "reload") fetch("/moved"); else fetch("/go").then(() => ${script})`;
    first = `${HIDDEN}<iframe style="${style}" src="/frame"></iframe>`;
    const { html, mhtml, png, pdf, warnings } = await capture(origin, { browser, extras: COPIES, idleCapMs: 300 });
    expect(html).toContain("Frame as archived.");
    expect([mhtml, png, pdf].map(Boolean)).toEqual([true, true, true]);
    const warning = `frame ${origin}frame: opened another page after it was archived; that one may show in the MHTML copy, screenshot, PDF`;
    expect(copyWarnings(warnings)).toEqual(warned ? [warning] : []);
  });
}

for (const [what, extras, copy, src, name] of [
  ["a user name and password", { png: true }, "screenshot", () => `${origin}frame?next=https://bob:s3cret@a.test/`, () => `${origin}frame?next=https://a.test/`],
  ["its own markup", { pdf: true }, "PDF", () => `data:text/html,<input type=password value=s3cret><script>fetch("${origin}go", { mode: "no-cors" }).then(() => location.assign("${origin}whole-frame"))</script>`, () => "data:text/html"],
] as const) {
  test(`a warning about a frame that opens another page leaves out ${what}, and names only the copies made`, async ({ browser }) => {
    frameScript = 'fetch("/go").then(() => location.assign("/whole-frame"))';
    first = `${HIDDEN}<iframe src='${src()}'></iframe>`;
    const { warnings, meta } = await capture(origin, { browser, extras, idleCapMs: 300 });
    expect(copyWarnings(warnings)).toEqual([`frame ${name()}: opened another page after it was archived; that one may show in the ${copy}`]);
    expect(JSON.stringify(meta)).not.toContain("s3cret");
  });
}

test("a frame that opens another page is no warning when no copies are made", async ({ browser }) => {
  frameScript = 'fetch("/go").then(() => location.assign("/whole-frame"))';
  first = `${HIDDEN}<iframe src="/frame"></iframe>`;
  const { html, warnings } = await capture(origin, { browser, idleCapMs: 300 });
  expect(html).toContain("Frame as archived.");
  expect(copyWarnings(warnings)).toEqual([]);
});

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
