import { readdirSync, readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { basename } from "node:path";
import { expect, test } from "@playwright/test";
import { verifyStamp, readStamp } from "@page-archiver/core";
import { startServer } from "@page-archiver/server";
import { diffScreenshots } from "./compare.ts";
import { fixtureUrl } from "./env.ts";
import { launchWithExtension } from "./extension.ts";
import { resultKey } from "../../packages/extension/src/protocol.ts";
import { screenshotLive, settle } from "./live.ts";
import { openOffline } from "./offline.ts";

const MAX_DIFF = 0.01;

type Area = { get(k: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void> };
type Session = { chrome: { storage: { local: Area; session: Area }; tabs: { query(q: { active: boolean }): Promise<{ id: number }[]> } } };

async function closedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

test("the popup names a page without a title by its URL, without a login in an address inside it", async () => {
  const server = createHttpServer((_, res) => res.setHeader("content-type", "text/html").end("<p>kelp</p>"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const ext = await launchWithExtension();
  try {
    const at = `http://127.0.0.1:${(server.address() as { port: number }).port}/a%20%20b/`;
    const page = await ext.context.newPage();
    for (const end of ["", "%2F".repeat(2000)]) {
      await page.goto(`${at}https://r\u00e9ader:s3cret@blog.example/${end}`);
      const popup = await ext.openPopup(await ext.tabId(page));
      await expect(popup.locator("#page")).toHaveText(`${at}https://blog.example/${end}`);
      await popup.close();
    }
  } finally {
    await ext.close();
    server.close();
  }
});

test("the popup saves a fixture page into the library through the server, with its tags, and it opens offline", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const server = await startServer({ library: testInfo.outputPath("library"), port: 0 });
  const ext = await launchWithExtension();
  try {
    await ext.setServer(server.url);
    const url = fixtureUrl("import-chain");
    const page = await ext.context.newPage();
    await page.goto(url);
    await settle(page);
    const tabId = await ext.tabId(page);

    const popup = await ext.openPopup(tabId);
    await expect(popup.locator("#page")).toHaveText("An @import chain");
    await popup.locator("#tags").fill("fixtures, extension fixtures");
    await popup.locator("#save").click();
    await expect(popup.locator("#status")).toHaveText(/^Saved ✓/, { timeout: 60_000 });

    const pages = server.library.list();
    expect(pages).toHaveLength(1);
    const saved = pages[0]!;
    expect(saved).toMatchObject({ url, tags: ["fixtures", "extension fixtures"], version: 1 });
    const html = readFileSync(server.library.pathOf(saved), "utf8");
    expect(html, "no script survives").not.toMatch(/<script/i);
    expect(verifyStamp(html), "the stamp matches the file").toBe(true);
    expect(readStamp(html)["source-url"]).toBe(url);
    const meta = JSON.parse(readFileSync(server.library.pathOf(saved, "meta.json"), "utf8")) as { warnings: string[] };
    expect(meta.warnings).toEqual([expect.stringMatching(/css\/shared\/type\.css: @import \S+\/css\/chain\/main\.css is a cycle; dropped$/)]);

    const opened = await openOffline(browser, server.library.pathOf(saved));
    expect(opened.blocked, "requests the archive made").toEqual([]);
    expect(opened.violations, "CSP violations the archive raised").toEqual([]);

    const [library] = await Promise.all([ext.context.waitForEvent("page"), popup.locator("#open").click()]);
    await expect(library).toHaveURL(server.url);
    await popup.close();
    const again = await ext.openPopup(tabId);
    await expect(again.locator("#status")).toHaveText(/^Saved ✓/);
    await expect(again.locator("#open")).toBeVisible();
  } finally {
    await ext.close();
    await server.close();
  }
});

// eslint-disable-next-line no-empty-pattern -- Playwright wants a destructuring pattern to see this test uses no fixture
test("the popup saves the page as the tab had it, not as the server would fetch it", async ({}, testInfo) => {
  test.setTimeout(120_000);
  const origin = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      `<!doctype html><title>Signed-in Notes</title><article><h1>Signed-in Notes</h1><p id="note"></p><p>${"The page keeps its notes in the tab. ".repeat(20)}</p><canvas id="later"></canvas></article>` +
        `<script>window.show = () => { document.getElementById("note").textContent = sessionStorage.getItem("note") || "no note"; }; window.show();</script>`,
    );
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(origin.address() as { port: number }).port}/notes`;
  const server = await startServer({ library: testInfo.outputPath("library"), port: 0 });
  const ext = await launchWithExtension();
  try {
    await ext.setServer(server.url);
    const page = await ext.context.newPage();
    await page.goto(url);
    await page.evaluate(() => {
      sessionStorage.setItem("note", "the tab-only note quillfeather");
      (window as unknown as { show(): void }).show();
    });
    const tabId = await ext.tabId(page);
    const popup = await ext.openPopup(tabId);
    await popup.locator("#save").click();
    await expect(popup.locator("#status")).toHaveText(/^Saved ✓/, { timeout: 60_000 });

    const [saved] = server.library.list();
    const html = readFileSync(server.library.pathOf(saved!), "utf8");
    expect(html, "the text only this tab had").toContain("the tab-only note quillfeather");
    expect(html).not.toContain("no note");
    expect(await page.evaluate(() => document.querySelector("canvas")!.getContext("webgl") !== null), "the page can still start WebGL on a canvas it had not used yet").toBe(true);
    expect(server.library.search("quillfeather").map((h) => h.url)).toEqual([url]);
  } finally {
    await ext.close();
    await server.close();
    origin.close();
    origin.closeAllConnections();
  }
});

const SCROLL_READS = ["ownerDocument", "getBoundingClientRect", "clientTop", "parentElement", "children", "getAttribute", "setAttribute"];

test("a page whose elements are named like the properties a save reads is saved, its frames too", async () => {
  test.setTimeout(120_000);
  const rows = '<p style="height:100px">Row</p>'.repeat(4);
  const scrolled = (name: string) =>
    `<div class="box"><form><input name="${name}" type="hidden">${rows}</form></div><form class="box"><input name="${name}" type="hidden">${rows}</form>
    <style>.box { height: 50px; overflow: auto }</style><script>for (const box of document.querySelectorAll(".box")) Reflect.set(Element.prototype, "scrollTop", 40, box)</script>`;
  const pages: Record<string, string> = {
    __pageArchiver: '<div id="__pageArchiver"></div>',
    tagName: '<form><input name="tagName"></form>',
    ...Object.fromEntries(SCROLL_READS.map((name) => [name, scrolled(name)])),
    shadowRoot: '<fieldset name="shadowRoot" form="inner"><form id="inner"></form></fieldset>',
  };
  const origin = createHttpServer((req, res) => {
    const name = req.url!.slice(1);
    res.writeHead(200, { "content-type": "text/html" });
    res.end(name === "frame" ? "<!doctype html><p>Text of the frame</p>" : `<!doctype html><title>${name}</title>${pages[name] ?? ""}<iframe src="/frame"></iframe>`);
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const server = await startServer({ library: test.info().outputPath("library"), port: 0 });
  const ext = await launchWithExtension();
  try {
    await ext.setServer(server.url);
    for (const name of Object.keys(pages)) {
      const page = await ext.context.newPage();
      const url = `http://127.0.0.1:${(origin.address() as { port: number }).port}/${name}`;
      await page.goto(url);
      const popup = await ext.openPopup(await ext.tabId(page));
      await popup.locator("#save").click();
      await expect.soft(popup.locator("#status"), name).toHaveText(/^Saved ✓/, { timeout: 20_000 });
      const saved = server.library.list().find((p) => p.url === url);
      const html = saved ? readFileSync(server.library.pathOf(saved), "utf8") : "";
      expect.soft(html, `${name}: the frame's text`).toContain("Text of the frame");
      if (SCROLL_READS.includes(name)) expect.soft(html.match(/scroll-padding-top:\d+px|scroll-initial-target:nearest/g), `${name}: both scroll positions`).toHaveLength(4);
      await popup.close();
    }
  } finally {
    await ext.close();
    await server.close();
    origin.close();
    origin.closeAllConnections();
  }
});

const count = (hay: string, needle: string | RegExp) => hay.split(needle).length - 1;

const CHECKS: Record<string, (html: string) => void> = {
  "web-fonts": (html) => {
    expect(count(html, /@font-face\s*\{/)).toBe(1);
    expect(count(html, "data:font/woff2;base64,")).toBe(1);
    expect(html).not.toContain("data:font/woff;base64,");
  },
  iframes: (html) => {
    expect(html).not.toMatch(/<iframe[^>]*\ssrc=/);
    expect(html).not.toContain("data-page-archiver-frame");
    expect(html).toContain("Rendered by the frame's own script.");
    expect(html).toContain("Same-origin frame, its text set by its own script.");
    expect(html).toContain("Built by the parent");
    expect(html).toContain("Two frames deep, on the other origin.");
  },
};

for (const fixture of Object.keys(CHECKS)) {
  test(`${fixture}: with no server running the popup downloads archive.html, which opens offline and matches the live page`, async ({ browser }, testInfo) => {
    test.setTimeout(120_000);
    const url = fixtureUrl(fixture);
    const live = await screenshotLive(browser, url);
    const ext = await launchWithExtension();
    try {
      await ext.setServer(`http://127.0.0.1:${await closedPort()}/`);
      const page = await ext.context.newPage();
      await page.goto(url);
      await settle(page);
      const tabId = await ext.tabId(page);

      const popup = await ext.openPopup(tabId);
      await popup.locator("#save").click();
      await expect(popup.locator("#status")).toHaveText(/^Downloaded \S+ instead: the library server is not running/, { timeout: 60_000 });
      const result = await ext.worker.evaluate(
        async (key) => (await (globalThis as unknown as { chrome: { storage: { session: { get(k: string): Promise<Record<string, unknown>> } } } }).chrome.storage.session.get(key))[key],
        resultKey(tabId, url),
      ) as { kind: string; downloadId: number; filename: string; warnings: string[] };
      expect(result.kind).toBe("downloaded");
      const file = await ext.downloaded(result.downloadId);
      expect(file.startsWith(ext.downloads), `${file} is in the profile's own downloads folder`).toBe(true);
      await expect(popup.locator("#status"), "it names the file Chrome wrote").toContainText(`Downloaded ${basename(file)} instead`);

      const html = readFileSync(file, "utf8");
      expect(html, "no script survives").not.toMatch(/<script/i);
      expect(html, "no event-handler attribute survives").not.toMatch(/\son[a-z]+\s*=/i);
      expect(verifyStamp(html), "the stamp matches the file").toBe(true);
      expect(readStamp(html)["source-url"]).toBe(url);
      expect(result.warnings, "capture warnings").toEqual([]);
      CHECKS[fixture]!(html);

      const opened = await openOffline(browser, file);
      await testInfo.attach("archive.png", { body: opened.screenshot, contentType: "image/png" });
      expect(opened.blocked, "requests the archive made").toEqual([]);
      expect(opened.violations, "CSP violations the archive raised").toEqual([]);
      const diff = diffScreenshots(live, opened.screenshot);
      if (diff.diffPng) await testInfo.attach("diff.png", { body: diff.diffPng, contentType: "image/png" });
      expect(diff.ratio, diff.detail).toBeLessThanOrEqual(MAX_DIFF);
    } finally {
      await ext.close();
    }
  });
}

test("a file the page fetched under another fragment is one the page fetched", async () => {
  test.setTimeout(120_000);
  const font = readFileSync(new URL("../../fixtures/assets/fonts/pacifico-latin-400-normal.woff2", import.meta.url));
  const asked: string[] = [];
  const origin = createHttpServer((req, res) => {
    asked.push(req.url!);
    if (req.url === "/f.woff2") return res.writeHead(200, { "content-type": "font/woff2" }).end(font);
    if (req.url === "/i.svg") return res.writeHead(200, { "content-type": "image/svg+xml" }).end('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>');
    if (req.url !== "/") return res.writeHead(404).end();
    return res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Fragments</title><link rel="preload" as="font" crossorigin href="/f.woff2"><style>
      @font-face { font-family: F; src: url(/f.eot) format("embedded-opentype"), url(/f.woff2#iefix) format("woff2") }
      :root { --a: "/i.svg#a"; --b: "/i.svg#b" }
      p { font-family: F; background: image-set(var(--a) 1x) } div { background: image-set(var(--b) 1x) }</style><p>Text</p><div>Text</div>`);
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const server = await startServer({ library: test.info().outputPath("library"), port: 0 });
  const ext = await launchWithExtension();
  try {
    await ext.setServer(server.url);
    const page = await ext.context.newPage();
    await page.goto(`http://127.0.0.1:${(origin.address() as { port: number }).port}/`);
    const popup = await ext.openPopup(await ext.tabId(page));
    await popup.locator("#save").click();
    await expect(popup.locator("#status")).toHaveText(/^Saved ✓/, { timeout: 60_000 });
    const html = readFileSync(server.library.pathOf(server.library.list()[0]!), "utf8");
    expect(html).toContain(`src: url("data:font/woff2;base64,${font.toString("base64")}") format("woff2") }`);
    expect(html).toMatch(/--a: "data:image\/svg\+xml[^"]*#a"; --b: "data:image\/svg\+xml[^"]*#b"/);
    expect(asked).not.toContain("/f.eot");
  } finally {
    await ext.close();
    await server.close();
    origin.close();
    origin.closeAllConnections();
  }
});

test("a save Chrome cuts off by stopping the extension is reported on the badge and in the popup", async () => {
  test.setTimeout(120_000);
  const origin = createHttpServer((req, res) => {
    if (req.url !== "/") return;
    res.writeHead(200, { "content-type": "text/html" });
    res.end('<!doctype html><title>Slow</title><p>Text</p><img src="/never.png" loading="lazy" style="margin-top:9000px">');
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const ext = await launchWithExtension();
  try {
    const page = await ext.context.newPage();
    await page.goto(`http://127.0.0.1:${(origin.address() as { port: number }).port}/`);
    const tabId = await ext.tabId(page);
    const popup = await ext.openPopup(tabId);
    const watcher = await ext.context.newPage();
    await watcher.goto(`chrome-extension://${ext.extensionId}/manifest.json`);
    const badge = () => watcher.evaluate((id) => (globalThis as unknown as { chrome: { action: { getBadgeText(d: { tabId: number }): Promise<string> } } }).chrome.action.getBadgeText({ tabId: id }), tabId);
    const asked = new Promise<void>((resolve) => origin.on("request", (req) => req.url === "/never.png" && resolve()));
    await popup.locator("#save").click();
    await asked;
    expect(await badge()).toBe("…");
    await popup.close();
    const devtools = await ext.context.newCDPSession(watcher);
    await devtools.send("ServiceWorker.enable");
    await devtools.send("ServiceWorker.stopAllWorkers");
    await expect.poll(badge, "with no popup open to wake it").toBe("!");
    const again = await ext.openPopup(tabId);
    await expect(again.locator("#status")).toHaveText("Not saved: Chrome stopped the extension during the save");
  } finally {
    await ext.close();
    origin.close();
    origin.closeAllConnections();
  }
});

test("a page the server may not keep is not saved, and nothing is downloaded, with the server running or not", async () => {
  test.setTimeout(120_000);
  const server = await startServer({ library: test.info().outputPath("library"), port: 0 });
  const ext = await launchWithExtension();
  let running = true;
  try {
    await ext.setServer(server.url);
    const tabs: number[] = [];
    for (const url of [server.url, fixtureUrl("news-article").replace("://", "://bob:s3cret@")]) {
      const page = await ext.context.newPage();
      await page.goto(url);
      tabs.push(await ext.tabId(page));
    }
    for (const up of [true, false]) {
      if (!up) {
        expect(server.library.list()).toEqual([]);
        await server.close();
        running = false;
      }
      for (const [i, why] of [/^Not saved: this is a page of the page-archiver server/, /^Not saved: this is a URL with a user name or a password/].entries()) {
        const popup = await ext.openPopup(tabs[i]!);
        await popup.locator("#save").click();
        await expect(popup.locator("#status")).toHaveText(why, { timeout: 60_000 });
        await popup.close();
      }
    }
    expect(readdirSync(ext.downloads)).toEqual([]);
  } finally {
    await ext.close();
    if (running) await server.close();
  }
});

test("the popup takes a corrected server address, wraps a long message and looks busy only while a save runs", async () => {
  test.setTimeout(120_000);
  const origin = createHttpServer((req, res) => {
    if (req.url !== "/") return;
    res.writeHead(200, { "content-type": "text/html" });
    res.end('<!doctype html><title>Slow</title><img src="/never.png" loading="lazy" style="margin-top:9000px">');
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(origin.address() as { port: number }).port}/`;
  const ext = await launchWithExtension();
  try {
    await (await ext.context.newPage()).goto("data:text/html,no address to save");
    const dataTab = await ext.worker.evaluate(async () => (await (globalThis as unknown as Session).chrome.tabs.query({ active: true }))[0]!.id);
    const never = await ext.openPopup(dataTab);
    await expect(never.locator("#save")).toBeDisabled();
    await expect(never.locator("#save")).toHaveCSS("cursor", "default");

    await never.locator("summary").click();
    await never.locator("#server").fill("localhost:47781");
    await never.getByRole("button", { name: "Set" }).click();
    await never.locator("#server").fill("http://127.0.0.1:47781/");
    await never.locator("#server").press("Enter");
    await expect(never.getByRole("status").filter({ hasText: "Set ✓" })).toBeVisible();
    await expect.poll(() => ext.worker.evaluate(async () => (await (globalThis as unknown as Session).chrome.storage.local.get("server"))["server"])).toBe("http://127.0.0.1:47781/");

    const page = await ext.context.newPage();
    await page.goto(url);
    const tabId = await ext.tabId(page);
    await ext.worker.evaluate(async (key) => (globalThis as unknown as Session).chrome.storage.session.set({ [key]: { kind: "failed", url: "", error: "x".repeat(200), since: 1 } }), resultKey(tabId, url));
    const popup = await ext.openPopup(tabId);
    await expect(popup.locator("#status")).toContainText("xxxx");
    expect(await popup.locator("main").evaluate((main) => main.scrollWidth)).toBeLessThanOrEqual(332);

    const asked = new Promise<void>((resolve) => origin.on("request", (req) => req.url === "/never.png" && resolve()));
    await popup.locator("#tags").press("Enter");
    await asked;
    await expect(popup.locator("#save")).toHaveCSS("cursor", "progress");
  } finally {
    await ext.close();
    origin.close();
    origin.closeAllConnections();
  }
});
