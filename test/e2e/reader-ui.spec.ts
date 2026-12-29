import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test, type ConsoleMessage, type Page, type Route } from "@playwright/test";
import type { PageRecord } from "@page-archiver/library";
import { fixtureUrl } from "./env.ts";

const execFileP = promisify(execFile);
const PA = fileURLToPath(new URL("../../packages/cli/dist/index.js", import.meta.url));
const IMPORT_DIR = fileURLToPath(new URL("../../fixtures/import/", import.meta.url));

const EXACT_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src data:; media-src data:; frame-src about:; form-action 'none'; base-uri 'none'; sandbox allow-scripts";

const SOURDOUGH = "Keeping a Sourdough Starter Alive";

interface Served {
  lib: string;
  url: string;
  token: string;
  pages: PageRecord[];
  stop(): Promise<void>;
}

const env = (lib: string) => ({ ...process.env, PA_LIBRARY: lib, PA_NO_OPEN: "1" });

async function pa(lib: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileP(process.execPath, [PA, ...args, "--library", lib], { env: env(lib), maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

async function library(lib: string, extra: string[] = []): Promise<PageRecord[]> {
  const files = readdirSync(IMPORT_DIR).filter((f) => f.endsWith(".html")).sort();
  await pa(lib, "import", ...files.filter((f) => f !== "sourdough-starter.html").map((f) => join(IMPORT_DIR, f)));
  await pa(lib, "import", join(IMPORT_DIR, "sourdough-starter.html"), "--tag", "baking");
  for (const name of extra) await pa(lib, "save", fixtureUrl(name), "--no-mhtml", "--no-shot");
  return JSON.parse(await pa(lib, "list", "--json")) as PageRecord[];
}

async function serve(lib: string, pages: PageRecord[]): Promise<Served> {
  const child: ChildProcess = spawn(process.execPath, [PA, "serve", "--library", lib, "--port", "0", "--no-open"], { env: env(lib), stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stderr!.on("data", (d: Buffer) => (err += d.toString()));
  const started = await new Promise<{ url: string; token: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`pa serve did not start:\n${out}\n${err}`)), 15_000);
    child.stdout!.on("data", (d: Buffer) => {
      out += d.toString();
      const url = / at (http:\/\/127\.0\.0\.1:\d+\/)\n/.exec(out)?.[1];
      const token = /^write token: ([0-9a-f]{48})$/m.exec(out)?.[1];
      if (url && token) {
        clearTimeout(timer);
        resolve({ url, token });
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`pa serve exited (${code}):\n${out}\n${err}`));
    });
  });
  expect(out).toContain(`serving ${lib} (${pages.length} ${pages.length === 1 ? "page" : "pages"})`);
  return {
    lib,
    ...started,
    pages,
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill("SIGTERM");
      }),
  };
}

test.use({ timezoneId: "UTC" });

let server: Served | undefined;
test.afterEach(async () => {
  await server?.stop();
  server = undefined;
});

async function start(extra: string[] = []): Promise<Served> {
  const lib = test.info().outputPath("library");
  server = await serve(lib, await library(lib, extra));
  return server;
}

const results = (page: Page) => page.getByTestId("result");
const viewer = (page: Page) => page.locator("main iframe");

async function openApp(page: Page, s: Served): Promise<void> {
  await page.goto(s.url);
  await expect(results(page)).toHaveCount(s.pages.length);
}

test("the archive route serves both copies under exactly the archive CSP", async ({ request }) => {
  const s = await start();
  const p = s.pages.find((x) => x.title === SOURDOUGH)!;
  for (const view of ["original", "reader"]) {
    const res = await request.get(`${s.url}archive/${p.id}/${view}`);
    expect(res.status()).toBe(200);
    expect(res.headers()["content-security-policy"]).toBe(EXACT_CSP);
    expect(res.headers()["content-type"]).toBe("text/html; charset=utf-8");
    expect(await res.text()).toBe(readFileSync(join(s.lib, p.dir, view === "original" ? "archive.html" : "reader.html"), "utf8"));
  }
  expect((await request.delete(`${s.url}api/pages/${p.id}`)).status()).toBe(401);
  expect((await request.delete(`${s.url}api/pages/${p.id}`, { headers: { Authorization: "Bearer 00" } })).status()).toBe(401);
  expect(existsSync(join(s.lib, p.dir))).toBe(true);
});

test("search shows highlighted snippets, and site, tag and date filters narrow the list", async ({ page }) => {
  const s = await start();
  await openApp(page, s);

  await page.getByRole("searchbox", { name: "Search" }).fill("wobbleloaf");
  await expect(results(page)).toHaveCount(1);
  await expect(results(page).first().locator(".title")).toHaveText(SOURDOUGH);
  await expect(results(page).first().getByTestId("snippet").locator("mark")).toHaveText(["wobbleloaf"]);

  await page.getByRole("searchbox", { name: "Search" }).fill("nowhereword");
  await expect(page.getByTestId("no-results")).toHaveText("Nothing matches.");
  await page.getByRole("searchbox", { name: "Search" }).fill("wobbleloaf");
  await expect(results(page)).toHaveCount(1);
  await page.getByRole("searchbox", { name: "Search" }).fill("--");
  await expect(page.getByRole("alert")).toContainText("nothing to search for");
  await expect(results(page)).toHaveCount(0);
  await expect(page.getByTestId("no-results")).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Search" }).fill("");
  await expect(results(page)).toHaveCount(6);

  await page.getByRole("combobox", { name: "Site", exact: true }).selectOption("Green Margins");
  await expect(results(page)).toHaveCount(1);
  await expect(results(page).first().locator(".title")).toHaveText("Starting a Moss Garden in a Shady Corner");
  await page.getByRole("combobox", { name: "Site", exact: true }).selectOption("");

  await page.getByRole("combobox", { name: "Tag", exact: true }).selectOption("baking");
  await expect(results(page)).toHaveCount(1);
  await expect(results(page).first().locator(".title")).toHaveText(SOURDOUGH);
  await page.getByRole("combobox", { name: "Tag", exact: true }).selectOption("");

  await page.getByLabel("From", { exact: true }).fill("2026-06-01");
  await expect(results(page)).toHaveCount(3);
  await page.getByLabel("To", { exact: true }).fill("2026-06-30");
  await expect(results(page)).toHaveCount(1);
  await expect(results(page).first().locator(".title")).toHaveText(/^Review: The Lantern Coast/);
});

test("opening a page shows it in a script-less sandbox, and the toggle switches to the reader copy", async ({ page }) => {
  const s = await start();
  const p = s.pages.find((x) => x.title === SOURDOUGH)!;
  await openApp(page, s);
  await results(page).filter({ hasText: SOURDOUGH }).click();

  await expect(page.getByRole("heading", { level: 2 })).toHaveText(SOURDOUGH);
  const frame = viewer(page);
  await expect(frame).toHaveAttribute("src", `/archive/${p.id}/original`);
  await expect(frame).toHaveAttribute("sandbox", "");
  const original = page.frameLocator("main iframe");
  await expect(original.getByText("wobbleloaf", { exact: false })).toBeVisible();
  await expect(original.locator("article.pa-reader")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Original" })).toHaveAttribute("aria-pressed", "true");

  await page.getByRole("button", { name: "Reader" }).click();
  await expect(page.getByRole("button", { name: "Reader" })).toHaveAttribute("aria-pressed", "true");
  await expect(viewer(page)).toHaveAttribute("src", `/archive/${p.id}/reader`);
  await expect(viewer(page)).toHaveAttribute("sandbox", "");
  const reader = page.frameLocator("main iframe");
  await expect(reader.locator("article.pa-reader")).toHaveCount(1);
  await expect(reader.getByText("wobbleloaf", { exact: false })).toBeVisible();

  await page.getByRole("button", { name: "Original" }).click();
  await expect(viewer(page)).toHaveAttribute("src", `/archive/${p.id}/original`);
});

test("tags are added and removed from the page and filter the list", async ({ page }) => {
  const s = await start();
  await openApp(page, s);
  await results(page).filter({ hasText: "Notes from a Night Train" }).click();
  await page.getByLabel("New tag").fill("trains");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.locator(".tag-editor .tag")).toHaveText(["trains×"]);
  await page.getByRole("combobox", { name: "Tag", exact: true }).selectOption("trains");
  await expect(results(page)).toHaveCount(1);
  await expect(results(page).first().locator(".title")).toHaveText("Notes from a Night Train");
  const meta = JSON.parse(readFileSync(join(s.lib, s.pages.find((x) => x.title === "Notes from a Night Train")!.dir, "meta.json"), "utf8")) as { tags: string[] };
  expect(meta.tags).toEqual(["trains"]);
  await page.getByRole("button", { name: "Remove tag trains" }).click();
  await expect(page.locator(".tag-editor .tag")).toHaveCount(0);
});

test("delete removes the page from the list, the index and the disk", async ({ page, request }) => {
  const s = await start();
  const p = s.pages.find((x) => x.title === SOURDOUGH)!;
  await openApp(page, s);
  await results(page).filter({ hasText: SOURDOUGH }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByText("Delete this capture?")).toBeVisible();
  expect(existsSync(join(s.lib, p.dir))).toBe(true);
  await page.getByRole("button", { name: "Yes, delete" }).click();

  await expect(results(page)).toHaveCount(5);
  await expect(results(page).filter({ hasText: SOURDOUGH })).toHaveCount(0);
  await expect(page.locator("main")).toHaveText("Choose a page to read it.");
  expect(existsSync(join(s.lib, p.dir))).toBe(false);
  expect((await request.get(`${s.url}api/pages/${p.id}`)).status()).toBe(404);
  expect((await request.get(`${s.url}archive/${p.id}/original`)).status()).toBe(404);
  await page.getByRole("searchbox", { name: "Search" }).fill("wobbleloaf");
  await expect(page.getByTestId("no-results")).toBeVisible();
  expect(await pa(s.lib, "reindex")).toBe(`indexed 5 pages in ${s.lib}\n`);
});

test("a script planted in an archive does not run, in the viewer or opened directly", async ({ page }) => {
  const s = await start();
  const p = s.pages.find((x) => x.title === SOURDOUGH)!;
  const plant = `<script>console.log("PLANTED-SCRIPT-RAN");document.body.insertAdjacentHTML("beforeend","<p id=planted-marker>ran</p>")</script>` + `<img id="planted-img" src="data:," onerror="console.log('PLANTED-HANDLER-RAN')">`;
  for (const file of ["archive.html", "reader.html"]) {
    const path = join(s.lib, p.dir, file);
    writeFileSync(path, readFileSync(path, "utf8").replace("</body>", `${plant}</body>`));
  }
  const messages: string[] = [];
  const onConsole = (m: ConsoleMessage) => messages.push(m.text());
  page.on("console", onConsole);
  page.on("pageerror", (e) => messages.push(e.message));
  const planted = () => messages.filter((m) => m.includes("PLANTED"));

  await openApp(page, s);
  await results(page).filter({ hasText: SOURDOUGH }).click();
  for (const view of ["Original", "Reader"]) {
    await page.getByRole("button", { name: view }).click();
    await expect(viewer(page)).toHaveAttribute("src", `/archive/${p.id}/${view.toLowerCase()}`);
    const frame = page.frameLocator("main iframe");
    await expect(frame.locator("script")).toHaveCount(1);
    await expect(frame.locator("#planted-img")).toHaveCount(1);
    await page.waitForTimeout(300);
    expect(planted(), `${view}: console`).toEqual([]);
    await expect(frame.locator("#planted-marker")).toHaveCount(0);
  }
  await page.goto(`${s.url}archive/${p.id}/original`);
  await expect(page.locator("script")).toHaveCount(1);
  await expect(page.locator("#planted-img")).toHaveCount(1);
  await page.waitForLoadState("load");
  await page.waitForTimeout(300);
  expect(planted(), "top level: console").toEqual([]);
  await expect(page.locator("#planted-marker")).toHaveCount(0);
});

test("an archive opened directly has no origin, cannot submit a form and cannot move its base", async ({ page }) => {
  const s = await start();
  const p = s.pages.find((x) => x.title === SOURDOUGH)!;
  const plant =
    `<base href="${s.url}planted-base/">` +
    `<a id="planted-link" href="next.html">next</a>` +
    `<form id="planted-form" action="${s.url}planted-form-target" method="get"><input name="q" value="leak"><button id="planted-submit">go</button></form>`;
  const path = join(s.lib, p.dir, "archive.html");
  writeFileSync(path, readFileSync(path, "utf8").replace("</body>", `${plant}</body>`));
  const requests: string[] = [];
  page.on("request", (r) => requests.push(r.url()));

  const archiveUrl = `${s.url}archive/${p.id}/original`;
  const res = await page.goto(archiveUrl);
  expect(res!.headers()["content-security-policy"]).toBe(EXACT_CSP);
  await expect(page.locator("#planted-form")).toHaveCount(1);
  expect(await page.evaluate(() => self.origin)).toBe("null");
  expect(await page.evaluate(() => document.baseURI)).toBe(archiveUrl);
  expect(await page.locator("#planted-link").evaluate((a) => (a as HTMLAnchorElement).href)).toBe(`${s.url}archive/${p.id}/next.html`);
  await page.locator("#planted-submit").click();
  await page.waitForTimeout(500);
  expect(page.url()).toBe(archiveUrl);
  expect(requests.filter((u) => u.includes("planted-"))).toEqual([]);
});

test("re-capture saves the page again as its next version", async ({ page }) => {
  test.setTimeout(120_000);
  const s = await start(["plain-article"]);
  const p = s.pages.find((x) => x.url === fixtureUrl("plain-article"))!;
  await openApp(page, s);
  await results(page).filter({ hasText: p.title }).click();
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(p.title);
  await page.getByRole("button", { name: "Re-capture" }).click();
  await expect(page.getByText("version 2 of 2")).toBeVisible({ timeout: 90_000 });
  await expect(page.getByRole("alert")).toHaveCount(0);
  const all = JSON.parse(await pa(s.lib, "list", "--json", "--all")) as PageRecord[];
  const versions = all.filter((x) => x.url === p.url);
  expect(versions.map((v) => v.version)).toEqual([2, 1]);
  expect(versions[0]!.versionOf).toBe(p.id);
  await expect(viewer(page)).toHaveAttribute("src", `/archive/${versions[0]!.id}/original`);
  await expect(results(page)).toHaveCount(7);
  await expect(results(page).filter({ hasText: p.title })).toHaveAttribute("data-id", versions[0]!.id);
});

test("re-capture of a page that now answers 500 saves it with the warning; one that cannot be reached answers an error and adds no version", async ({ page, request }) => {
  test.setTimeout(120_000);
  let status = 200;
  const origin: Server = createServer((_req, res) => {
    res.writeHead(status, { "content-type": "text/html" });
    res.end(`<!doctype html><title>Flaky Harbour Notes</title><article><h1>Flaky Harbour Notes</h1><p>${"The harbour answers when it likes. ".repeat(30)}</p></article>`);
  });
  await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const pageUrl = `http://127.0.0.1:${(origin.address() as { port: number }).port}/notes`;
  try {
    const lib = test.info().outputPath("library");
    await pa(lib, "save", pageUrl, "--no-mhtml", "--no-shot");
    const [v1] = JSON.parse(await pa(lib, "list", "--json")) as PageRecord[];
    server = await serve(lib, [v1!]);
    const s = server;
    const recapture = () => request.post(`${s.url}api/pages/${v1!.id}/recapture`, { headers: { Authorization: `Bearer ${s.token}` }, timeout: 90_000 });
    const versions = async () => (JSON.parse(await pa(lib, "list", "--json", "--all")) as PageRecord[]).filter((x) => x.url === pageUrl).map((x) => x.version);

    status = 500;
    const failing = await recapture();
    expect(failing.status()).toBe(201);
    const body = (await failing.json()) as { page: PageRecord; warnings: string[] };
    expect(body.page).toMatchObject({ url: pageUrl, version: 2 });
    expect(body.warnings).toContain("the page answered HTTP 500");
    expect(await versions()).toEqual([2, 1]);

    await new Promise<void>((resolve) => origin.close(() => resolve()));
    const gone = await recapture();
    expect(gone.status()).toBe(500);
    const reason = ((await gone.json()) as { error: string }).error;
    expect(reason).toMatch(/ERR_CONNECTION_REFUSED/);
    expect(await versions()).toEqual([2, 1]);
    await openApp(page, { ...s, pages: [v1!] });
    await results(page).first().click();
    await page.getByRole("button", { name: "Re-capture" }).click();
    await expect(page.getByRole("alert")).toContainText("ERR_CONNECTION_REFUSED", { timeout: 90_000 });
    expect(await versions()).toEqual([2, 1]);
  } finally {
    origin.close();
    origin.closeAllConnections();
  }
});

const NIGHT_TRAIN = "Notes from a Night Train";
const MOSS = "Starting a Moss Garden in a Shady Corner";

const row = (page: Page, title: string) => results(page).filter({ hasText: title });
const heading = (page: Page) => page.getByRole("heading", { level: 2 });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const filter = (page: Page, name: string) => page.getByRole("combobox", { name, exact: true });

async function open(page: Page, title: string): Promise<void> {
  await row(page, title).click();
  await expect(heading(page)).toHaveText(title);
}

async function hold(page: Page, url: RegExp): Promise<{ count: () => number; release: (reply?: (route: Route) => Promise<void>) => Promise<void> }> {
  const held: Route[] = [];
  await page.route(url, (route) => {
    held.push(route);
  });
  return {
    count: () => held.length,
    release: async (reply = (route) => route.continue()) => {
      await expect.poll(() => held.length).toBeGreaterThan(0);
      const answered = page.waitForResponse(url);
      await reply(held[0]!);
      await (await answered).finished();
    },
  };
}

function countRequests(page: Page, url: RegExp): () => number {
  let count = 0;
  page.on("request", (request) => {
    if (url.test(request.url())) count++;
  });
  return () => count;
}

async function importPage(lib: string, name: string, p: { url: string; title: string; savedAt: string; site?: string }): Promise<void> {
  const path = test.info().outputPath(name);
  const site = p.site ? `<meta property="og:site_name" content="${p.site}">` : "";
  writeFileSync(
    path,
    `<!DOCTYPE html><html lang="en"><!--\n Page saved with SingleFile\n url: ${p.url}\n saved date: ${p.savedAt}\n--><head><meta charset="utf-8"><title>${p.title}</title>${site}</head><body><article><h1>${p.title}</h1><p>${"The ferry leaves when the tide allows it. ".repeat(20)}</p></article></body></html>`,
  );
  await pa(lib, "import", path);
}

const listed = async (lib: string, ...args: string[]) => JSON.parse(await pa(lib, "list", "--json", ...args)) as PageRecord[];

for (const job of ["tag", "re-capture", "delete"] as const) {
  test(`a late ${job} reply leaves the page opened since alone`, async ({ page }) => {
    const s = await start();
    const p = s.pages.find((x) => x.title === SOURDOUGH)!;
    await openApp(page, s);
    await open(page, SOURDOUGH);
    const reply = await hold(page, new RegExp(`/api/pages/${p.id}(/tags|/recapture)?$`));
    await page.getByLabel("New tag").fill("meant-for-sourdough");
    if (job === "tag") await button(page, "Add").click();
    if (job === "re-capture") await button(page, "Re-capture").click();
    if (job === "delete") {
      await button(page, "Delete").click();
      await button(page, "Yes, delete").click();
    }
    await expect(page.locator(".busy")).toBeVisible();

    await open(page, NIGHT_TRAIN);
    await expect(page.locator(".busy")).toBeEmpty();
    await expect(button(page, "Re-capture")).toBeEnabled();
    await expect(page.getByLabel("New tag")).toHaveValue("");

    const refreshed = page.waitForResponse(/\/api\/pages\?/);
    await reply.release(job === "re-capture" ? (route) => route.fulfill({ status: 201, json: { page: p, warnings: [] } }) : undefined);
    await (await refreshed).finished();
    if (job === "tag") await expect(row(page, SOURDOUGH)).toContainText("meant-for-sourdough");
    if (job === "delete") await expect(row(page, SOURDOUGH)).toHaveCount(0);
    await expect(heading(page)).toHaveText(NIGHT_TRAIN);
    await expect(row(page, NIGHT_TRAIN)).toHaveAttribute("aria-current", "true");
  });
}

test("while a page is re-captured nothing else can start on it, also after leaving it and coming back", async ({ page }) => {
  const s = await start();
  const p = s.pages.find((x) => x.title === SOURDOUGH)!;
  await openApp(page, s);
  await open(page, SOURDOUGH);
  const captures = await hold(page, /\/recapture$/);
  await page.getByLabel("New tag").fill("later");
  await button(page, "Re-capture").click();
  const locked = async () => {
    await expect(page.locator(".busy")).toHaveText("Capturing…");
    await button(page, "Delete").click();
    for (const name of ["Re-capture", "Add", "Remove tag baking", "Yes, delete"]) await expect(button(page, name), name).toBeDisabled();
  };
  await locked();
  await button(page, "Cancel").click();
  await open(page, NIGHT_TRAIN);
  await open(page, SOURDOUGH);
  await locked();
  await captures.release((route) => route.fulfill({ status: 201, json: { page: { ...p, id: s.pages.find((x) => x.title === MOSS)!.id }, warnings: [] } }));
  await expect(heading(page), "the page still open moves to its new version").toHaveText(MOSS);
  expect(captures.count()).toBe(1);
  await open(page, SOURDOUGH);
  await expect(button(page, "Re-capture")).toBeEnabled();
});

test("a job that fails late names its page, and the error goes when another page is opened", async ({ page }) => {
  const s = await start();
  await openApp(page, s);
  await open(page, SOURDOUGH);
  const captures = await hold(page, /\/recapture$/);
  await button(page, "Re-capture").click();
  await open(page, NIGHT_TRAIN);
  await captures.release((route) => route.fulfill({ status: 500, json: { error: "the site hung up" } }));
  await expect(page.getByRole("alert")).toHaveText(`${SOURDOUGH}: the site hung up`);
  await expect(heading(page)).toHaveText(NIGHT_TRAIN);
  await open(page, MOSS);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a re-capture locks every version of the page, and its notice stays while they are looked at", async ({ page }) => {
  const lib = test.info().outputPath("library");
  await importPage(lib, "v1.html", { url: "https://ferry.example/times#top", title: "Ferry Times", savedAt: "2026-03-01T12:00:00Z" });
  await importPage(lib, "v2.html", { url: "https://ferry.example/times", title: "Ferry Times, Revised", savedAt: "2026-04-01T12:00:00Z" });
  server = await serve(lib, await listed(lib));
  await openApp(page, server);
  await open(page, "Ferry Times, Revised");
  const captures = await hold(page, /\/recapture$/);
  await button(page, "Re-capture").click();
  await button(page, "v1 (2026-03-01)").click();
  await expect(heading(page)).toHaveText("Ferry Times");
  await expect(page.locator(".busy")).toHaveText("Capturing…");
  for (const name of ["Re-capture", "Add"]) await expect(button(page, name), name).toBeDisabled();
  await captures.release((route) => route.fulfill({ status: 500, json: { error: "hung up" } }));
  await expect(page.getByRole("alert")).toContainText("hung up");
  await button(page, "v2 (2026-04-01)").click();
  await expect(heading(page)).toHaveText("Ferry Times, Revised");
  await expect(page.getByRole("alert"), "the notice stays while the page's versions are looked at").toContainText("hung up");
  await page.setViewportSize({ width: 700, height: 300 });
  const covered = await page.locator(".viewer button:disabled").first().evaluate((el) => {
    window.scrollBy(0, el.getBoundingClientRect().top - window.innerHeight + 20);
    const { left, top } = el.getBoundingClientRect();
    return document.elementFromPoint(left + 4, top + 4)?.closest(".notices") !== null;
  });
  expect(covered, "a disabled button is not drawn over the notice").toBe(true);
});

test("jobs that fail on two pages are both reported, until the page is tried again", async ({ page }) => {
  const s = await start();
  await openApp(page, s);
  const id = (title: string) => s.pages.find((x) => x.title === title)!.id;
  const fail = (error: string) => (route: Route) => route.fulfill({ status: 500, json: { error } });
  await open(page, SOURDOUGH);
  const first = await hold(page, new RegExp(`${id(SOURDOUGH)}/recapture$`));
  await button(page, "Re-capture").click();
  await open(page, NIGHT_TRAIN);
  const second = await hold(page, new RegExp(`${id(NIGHT_TRAIN)}/recapture$`));
  await button(page, "Re-capture").click();
  await first.release(fail("hung up"));
  await second.release(fail("timed out"));
  await expect(page.getByRole("alert")).toHaveText([`${NIGHT_TRAIN}: timed out`, `${SOURDOUGH}: hung up`]);
  await button(page, "Re-capture").click();
  await expect(page.getByRole("alert")).toHaveText([`${SOURDOUGH}: hung up`]);
});

test("a job whose reply is lost still refreshes the list and the page", async ({ page }) => {
  const s = await start();
  await openApp(page, s);
  await open(page, SOURDOUGH);
  await page.route(/\/tags$/, async (route) => {
    await route.fetch();
    await route.abort();
  });
  await page.getByLabel("New tag").fill("stored");
  await button(page, "Add").click();
  await expect(page.getByRole("alert")).toContainText(`${SOURDOUGH}: `);
  await expect(row(page, SOURDOUGH)).toContainText("stored");
  await expect(button(page, "Remove tag stored")).toBeVisible();
});

test("a tag typed while another is saved stays in the box", async ({ page }) => {
  const s = await start();
  await openApp(page, s);
  await open(page, SOURDOUGH);
  const input = page.getByLabel("New tag");
  const reply = await hold(page, /\/tags$/);
  await input.fill("one");
  await input.press("Enter");
  await expect(button(page, "Add")).toBeDisabled();
  await input.fill("two");
  await reply.release();
  await expect(button(page, "Remove tag one")).toBeVisible();
  await expect(input).toHaveValue("two");
});

test("the delete confirmation does not carry to another page, and Cancel keeps the page", async ({ page }) => {
  const s = await start();
  await openApp(page, s);
  await open(page, SOURDOUGH);
  await button(page, "Delete").click();
  await expect(page.getByText("Delete this capture?")).toBeVisible();
  await open(page, NIGHT_TRAIN);
  await expect(page.getByText("Delete this capture?")).toHaveCount(0);
  await button(page, "Delete").click();
  await button(page, "Cancel").click();
  await expect(page.getByText("Delete this capture?")).toHaveCount(0);
  await expect(button(page, "Delete")).toBeVisible();
  for (const p of s.pages) expect(existsSync(join(s.lib, p.dir)), p.title).toBe(true);
});

test("asking to delete moves the focus to Cancel, and Cancel moves it back", async ({ page }) => {
  const s = await start();
  await openApp(page, s);
  await open(page, SOURDOUGH);
  await expect(button(page, "Delete")).not.toBeFocused();
  await button(page, "Delete").press("Enter");
  await expect(button(page, "Cancel")).toBeFocused();
  await button(page, "Cancel").press("Enter");
  await expect(button(page, "Delete")).toBeFocused();
});

test("the button that removes a tag is at least 24 by 24 pixels", async ({ page }) => {
  const s = await start();
  await openApp(page, s);
  await open(page, SOURDOUGH);
  const box = (await button(page, "Remove tag baking").boundingBox())!;
  expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(24);
});

test("the count, an empty result and a running job are written into regions that were there before", async ({ page }) => {
  const s = await start();
  const first = await hold(page, /\/api\/pages\?/);
  await page.goto(s.url);
  const list = await page.locator(".sidebar").getByRole("status").elementHandle();
  const shown = () => list!.evaluate((el) => (el.isConnected ? el.textContent : "gone"));
  await first.release();
  await expect.poll(shown).toBe("6 pages");
  await page.unroute(/\/api\/pages\?/);
  await page.getByRole("searchbox", { name: "Search" }).fill("nosuchwordanywhere");
  await expect.poll(shown).toBe("Nothing matches.");
  await page.getByRole("searchbox", { name: "Search" }).fill("");
  await expect.poll(shown).toBe("6 pages");

  await open(page, SOURDOUGH);
  const job = await page.locator(".toolbar").getByRole("status").elementHandle();
  const tagging = await hold(page, /\/tags$/);
  await page.getByLabel("New tag").fill("bread");
  await button(page, "Add").click();
  await expect.poll(() => job!.evaluate((el) => (el.isConnected ? el.textContent : "gone"))).toBe("Tagging…");
  await tagging.release();
  await expect.poll(() => job!.evaluate((el) => (el.isConnected ? el.textContent : "gone"))).toBe("");
});

test("a page opened in a narrow window is scrolled into view", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 500 });
  await page.addInitScript(() => {
    const scrollTo = Element.prototype.scrollTo as (...args: unknown[]) => void;
    Element.prototype.scrollTo = function (this: Element, ...args: unknown[]) {
      scrollTo.apply(this, args);
      return Promise.resolve() as unknown as undefined;
    };
  });
  const s = await start();
  await openApp(page, s);
  const captureOf = (title: string) => hold(page, new RegExp(`${s.pages.find((x) => x.title === title)!.id}/recapture$`));
  const other = await captureOf(NIGHT_TRAIN);
  const captures = await captureOf(SOURDOUGH);
  await open(page, NIGHT_TRAIN);
  await button(page, "Re-capture").click();
  await open(page, SOURDOUGH);
  await expect(heading(page)).toBeInViewport();
  await expect(viewer(page)).toBeInViewport();
  expect(Math.round((await page.getByRole("main").boundingBox())!.y), "the page starts at the top of the window").toBe(0);
  await button(page, "Re-capture").click();
  await page.evaluate(() => window.scrollTo(0, 0));
  await captures.release((route) => route.fulfill({ status: 500, json: { error: "the site hung up\n".repeat(60) } }));
  await expect(page.getByRole("alert"), "a notice is seen from the page list").toBeInViewport();
  await open(page, SOURDOUGH);
  expect(Math.round((await page.getByRole("main").boundingBox())!.y), "a page opened again under its notice starts at the top of the window").toBe(0);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(page.getByRole("alert"), "a notice is seen from the end of the page").toBeInViewport();
  const notices = page.locator(".notices");
  const top = async () => (await notices.boundingBox())!.y;
  const bottom = (el: Element) => Math.floor(el.getBoundingClientRect().bottom);
  expect(await page.locator("iframe").evaluate(bottom), "the end of the copy can be scrolled clear of the notice").toBeLessThanOrEqual(await top());
  const tag = page.getByLabel("New tag");
  await tag.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().bottom - window.innerHeight + 10));
  await tag.focus();
  await expect.poll(async () => (await tag.evaluate(bottom)) <= (await top()), "the field in use is not behind the notice").toBe(true);
  expect((await notices.boundingBox())!.height, "a long notice leaves room for the page").toBeLessThan(250);
  expect(await notices.evaluate((el) => ((el.scrollTop = 80), el.scrollTop)), "a long notice can be scrolled").toBe(80);
  await other.release((route) => route.fulfill({ status: 500, json: { error: "disk full" } }));
  await expect(page.getByText(`${NIGHT_TRAIN}: disk full`), "a new error is seen however far the notices are scrolled").toBeInViewport();
  await page.setViewportSize({ width: 1280, height: 300 });
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(page.getByText(`${NIGHT_TRAIN}: disk full`), "a notice stays in view in a wide, short window").toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 700, height: 500 });
  await open(page, MOSS);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(heading(page)).toBeInViewport();
});

test("a control that takes focus is not behind the notice in a wide, short window", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 300 });
  await openApp(page, await start());
  const captures = await hold(page, /\/recapture$/);
  await open(page, SOURDOUGH);
  await button(page, "Re-capture").click();
  await captures.release((route) => route.fulfill({ status: 500, json: { error: "the site hung up\n".repeat(60) } }));
  await expect(page.getByRole("alert")).toBeVisible();
  const control = button(page, "Reader");
  const clear = () => control.evaluate((el) => el.getBoundingClientRect().top >= document.querySelector(".notices")!.getBoundingClientRect().bottom);
  await control.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().top - 20));
  expect(await clear(), "the page can be scrolled until the notice covers the control").toBe(false);
  await control.focus();
  await expect.poll(clear, "the control in use is not behind the notice").toBe(true);
  await results(page).last().focus();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const scrolled = await page.evaluate(() => window.scrollY);
  expect(scrolled).toBeGreaterThan(0);
  await page.keyboard.press("Tab");
  await expect(page.locator(".notices")).toBeFocused();
  expect(await page.evaluate(() => window.scrollY), "the notice taking focus leaves the page where it was").toBe(scrolled);
});

test("a long title with no spaces stays inside the window", async ({ page }) => {
  const lib = test.info().outputPath("library");
  await importPage(lib, "long.html", { url: "https://ferry.example/long", title: "ferry".repeat(60), savedAt: "2026-03-01T12:00:00Z" });
  server = await serve(lib, await listed(lib));
  await openApp(page, server);
  const overflow = (selector: string) => page.locator(selector).evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(await overflow(".sidebar")).toBe(0);
  await results(page).click();
  await expect(heading(page)).toBeVisible();
  expect(await overflow("html")).toBe(0);
  expect(await overflow(".viewer-head")).toBe(0);
});

test("a late search reply does not replace a newer one", async ({ page }) => {
  const s = await start();
  await openApp(page, s);
  const old = await hold(page, /q=nosuchword/);
  await page.getByRole("searchbox", { name: "Search" }).fill("nosuchword");
  await expect.poll(old.count).toBe(1);
  await page.getByRole("searchbox", { name: "Search" }).fill("wobbleloaf");
  await expect(results(page)).toHaveCount(1);
  await old.release();
  await page.waitForTimeout(200);
  await expect(page.getByTestId("count")).toHaveText("1 page");
  await expect(row(page, SOURDOUGH)).toBeVisible();
});

test("a re-capture that came with warnings lists them one to a line until a complete one", async ({ page }) => {
  const s = await start();
  const p = s.pages.find((x) => x.title === SOURDOUGH)!;
  await openApp(page, s);
  await open(page, SOURDOUGH);
  await page.route(/\/recapture$/, (route) => route.fulfill({ status: 201, json: { page: p, warnings: ["the page answered HTTP 500", `--wait-for ${"x".repeat(400)} never appeared`] } }));
  const captures = await hold(page, new RegExp(`${p.id}/recapture$`));
  const failing = await hold(page, new RegExp(`${s.pages.find((x) => x.title === NIGHT_TRAIN)!.id}/recapture$`));
  await button(page, "Re-capture").click();
  await open(page, NIGHT_TRAIN);
  await button(page, "Re-capture").click();
  await captures.release((route) => route.fallback());
  const notice = page.getByRole("alert");
  const lines = new RegExp(`^${SOURDOUGH}: the new version may be incomplete\nthe page answered HTTP 500\n--wait-for x+ never appeared$`);
  await expect(notice).toHaveText(lines, { useInnerText: true });
  expect(await notice.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await open(page, SOURDOUGH);
  await page.getByLabel("New tag").fill("bread");
  await button(page, "Add").click();
  await expect(button(page, "Remove tag bread")).toBeVisible();
  await expect(notice, "opening the page it names, or tagging it, keeps the list").toHaveText(lines, { useInnerText: true });
  await failing.release((route) => route.fulfill({ status: 500, json: { error: "disk full" } }));
  await expect(notice, "an error is not left under a list of warnings").toHaveText([`${NIGHT_TRAIN}: disk full`, lines], { useInnerText: true });
  const complete = await hold(page, new RegExp(`${p.id}/recapture$`));
  await button(page, "Re-capture").click();
  await complete.release((route) => route.fulfill({ status: 201, json: { page: p, warnings: [] } }));
  await expect(notice, "a complete re-capture takes the list away").toHaveText([`${NIGHT_TRAIN}: disk full`]);
});

test("a list that cannot be loaded says so and can be tried again, and a failed refresh keeps the list", async ({ page }) => {
  const s = await start();
  const locked = (route: Route) => route.fulfill({ status: 500, json: { error: "database is locked" } });
  await page.route(/\/api\/pages\?/, locked);
  await page.goto(s.url);
  await expect(page.getByRole("alert")).toContainText("database is locked");
  await expect(page.getByTestId("no-results")).toHaveCount(0);
  await expect(page.locator(".sidebar")).not.toContainText("Loading…");
  await page.unroute(/\/api\/pages\?/, locked);
  const again = await hold(page, /\/api\/pages\?/);
  await button(page, "Try again").click();
  await expect(button(page, "Trying again…"), "the button pressed keeps the focus").toBeFocused();
  await again.release((route) => route.fulfill({ status: 500, json: { error: "database is locked" } }));
  await expect(button(page, "Try again")).toBeFocused();
  await page.unroute(/\/api\/pages\?/);
  await button(page, "Try again").click();
  await expect(results(page)).toHaveCount(6);
  await expect(page.getByRole("alert")).toHaveCount(0);

  await open(page, NIGHT_TRAIN);
  await page.route(/\/api\/pages\?/, locked);
  await page.getByLabel("New tag").fill("trains");
  await button(page, "Add").click();
  await expect(page.getByRole("alert")).toContainText("database is locked");
  await expect(results(page)).toHaveCount(6);
});

test("filters that cannot be loaded say so and can be tried again", async ({ page }) => {
  const s = await start();
  await page.route(/\/api\/facets$/, (route) => route.fulfill({ status: 500, json: { error: "no filters today" } }));
  await openApp(page, s);
  await expect(page.getByRole("alert")).toContainText("no filters today");
  const again = await hold(page, /\/api\/facets$/);
  await button(page, "Try again").click();
  await expect(button(page, "Trying again…")).toBeFocused();
  await again.release();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(filter(page, "Tag").locator("option")).toHaveText(["All tags", "baking (1)"]);
});

test("the list's error and the filters' error are shown and cleared apart", async ({ page }) => {
  const s = await start();
  const fail = (error: string) => (route: Route) => route.fulfill({ status: 500, json: { error } });
  const list = /\/api\/pages\?/;
  const facets = /\/api\/facets$/;
  await page.route(list, fail("database is locked"));
  await page.route(facets, fail("no filters today"));
  await page.goto(s.url);
  const alerts = page.getByRole("alert");
  await expect(alerts).toHaveText(["List: database is locked", "Filters: no filters today"]);

  const lateFilters = await hold(page, facets);
  await page.route(list, fail("disk is full"));
  await button(page, "Try again").first().click();
  await expect(alerts).toHaveText(["List: disk is full", "Filters: no filters today"]);
  await lateFilters.release();
  await expect(alerts).toHaveText(["List: disk is full"]);

  await page.route(facets, fail("no filters today"));
  await button(page, "Try again").click();
  await expect(alerts).toHaveText(["List: disk is full", "Filters: no filters today"]);
  const lateList = await hold(page, list);
  await alerts.last().evaluate((e) => e.setAttribute("data-heard", ""));
  await button(page, "Try again").last().click();
  await expect(alerts.last(), "the filters have failed again").not.toHaveAttribute("data-heard");
  await lateList.release();
  await expect(results(page)).toHaveCount(6);
  await expect(alerts).toHaveText(["Filters: no filters today"]);
});

for (const { what, path, text } of [
  { what: "list", path: /\/api\/pages\?/, text: "List: database is locked" },
  { what: "filters", path: /\/api\/facets$/, text: "Filters: database is locked" },
  { what: "page", path: /\/api\/pages\/[^/?]+$/, text: "database is locked" },
]) {
  test(`the ${what} failing again with the same message puts a new alert on the page and keeps the focus`, async ({ page }) => {
    const s = await start();
    await page.route(path, (route) => route.fulfill({ status: 500, json: { error: "database is locked" } }));
    await page.goto(s.url);
    if (what === "page") await row(page, SOURDOUGH).click();
    const alert = page.getByRole("alert");
    for (let failure = 1; failure <= 3; failure++) {
      await expect(alert).toHaveText(text);
      await expect(alert, `failure ${failure} has its own alert`).not.toHaveAttribute("data-heard");
      await alert.evaluate((e) => e.setAttribute("data-heard", ""));
      await button(page, "Try again").click();
      await expect(button(page, "Try again")).toBeFocused();
    }
  });
}

test("typing while the list keeps failing leaves its alert alone", async ({ page }) => {
  const s = await start();
  let asked = 0;
  await page.route(/\/api\/(pages|search)\?/, (route) => {
    asked++;
    return route.fulfill({ status: 500, json: { error: "database is locked" } });
  });
  await page.goto(s.url);
  const alert = page.getByRole("alert");
  await expect(alert).toHaveText("List: database is locked");
  await alert.evaluate((e) => e.setAttribute("data-heard", ""));
  for (const typed of ["b", "br"]) {
    const before = asked;
    await page.getByRole("searchbox").fill(typed);
    await expect.poll(() => asked).toBe(before + 1);
    await expect(button(page, "Try again")).toBeVisible();
  }
  await expect(alert).toHaveAttribute("data-heard");
});

test("a failure the server does not explain is told in plain words", async ({ page }) => {
  const s = await start();
  await page.route(/\/api\/pages\?/, (route) => route.abort());
  await page.route(/\/api\/facets$/, (route) => route.fulfill({ status: 502, body: "<html>Bad gateway</html>" }));
  await page.goto(s.url);
  await expect(page.getByRole("alert")).toHaveText(["List: the server did not answer", "Filters: the server answered with an error (502)"]);
  await page.route(/\/api\/pages\?/, (route) => route.fulfill({ status: 200, body: "[{" }));
  await page.route(/\/api\/facets$/, (route) => route.fulfill({ status: 200, json: null }));
  await button(page, "Try again").first().click();
  await expect(page.getByRole("alert")).toHaveText(["List: the server's answer could not be read", "Filters: the server's answer could not be read"]);
});

test("a late filters reply does not replace a newer one", async ({ page }) => {
  const s = await start();
  const asked: Route[] = [];
  await page.route(/\/api\/facets$/, (route) => (asked.push(route) === 1 ? undefined : route.continue()));
  await openApp(page, s);
  await expect.poll(() => asked.length).toBe(1);
  await open(page, NIGHT_TRAIN);
  await page.getByLabel("New tag").fill(" trains ");
  await button(page, "Add").click();
  await expect(filter(page, "Tag").locator("option")).toHaveText(["All tags", "baking (1)", "trains (1)"]);
  await asked[0]!.fulfill({ json: { sites: [], tags: [] } });
  await page.waitForTimeout(200);
  await expect(filter(page, "Tag").locator("option")).toHaveText(["All tags", "baking (1)", "trains (1)"]);
  await expect(page.getByLabel("New tag")).toHaveValue("");
});

test("a filter whose last page is gone still shows its value, and can be cleared", async ({ page }) => {
  const s = await start();
  await openApp(page, s);
  await filter(page, "Tag").selectOption("baking");
  await expect(results(page)).toHaveCount(1);
  await expect(filter(page, "Tag").locator("option")).toHaveText(["All tags", "baking (1)"]);
  await open(page, SOURDOUGH);
  await button(page, "Remove tag baking").click();
  await expect(page.getByTestId("no-results")).toHaveText("Nothing matches.");
  await expect(filter(page, "Tag").locator("option:checked")).toHaveText("baking");
  await filter(page, "Tag").selectOption("");
  await expect(results(page)).toHaveCount(6);

  await filter(page, "Site").selectOption("Green Margins");
  await open(page, MOSS);
  await button(page, "Delete").click();
  await button(page, "Yes, delete").click();
  await expect(page.getByTestId("no-results")).toHaveText("Nothing matches.");
  await expect(filter(page, "Site").locator("option:checked")).toHaveText("Green Margins");
  await filter(page, "Site").selectOption("");
  await expect(results(page)).toHaveCount(5);
});

test("a link clicked in an archived page brings the copy back and says that links do not open there", async ({ page }) => {
  const s = await start();
  const p = s.pages.find((x) => x.title === SOURDOUGH)!;
  for (const file of ["archive.html", "reader.html"]) {
    const path = join(s.lib, p.dir, file);
    writeFileSync(path, readFileSync(path, "utf8").replace("</body>", `<p id="part">part</p><a id="inside" href="#part">inside</a> <a id="outside" href="https://example.invalid/next">outside</a></body>`));
  }
  await openApp(page, s);
  await open(page, SOURDOUGH);
  const frame = page.frameLocator("main iframe");
  const note = page.getByText("Links do not open inside a saved copy");
  await expect(page.locator("main p").and(page.getByRole("status")).filter({ hasText: /^$/ }), "the note's region is there before its text").toHaveCount(1);
  await frame.locator("#inside").click();
  await page.waitForTimeout(300);
  await expect(note).toHaveCount(0);
  for (const view of ["Original", "Reader"]) {
    await button(page, view).click();
    await expect(note).toHaveCount(0);
    for (let i = 0; i < 2; i++) {
      await frame.locator("#outside").click();
      await expect(note).toBeVisible();
      await expect(frame.locator("#outside")).toBeVisible();
    }
  }
});

test("a link clicked before the copy has loaded does not take the copy away", async ({ page }) => {
  const s = await start();
  await page.route(/\/archive\//, (route) => route.fulfill({ contentType: "text/html", body: '<a id="outside" href="https://example.invalid/next">outside</a><img src="https://example.invalid/slow.png">' }));
  const image = await hold(page, /slow\.png$/);
  await openApp(page, s);
  await open(page, SOURDOUGH);
  await expect.poll(image.count).toBe(1);
  const outside = page.frameLocator("main iframe").locator("#outside");
  const box = (await outside.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await image.release((route) => route.fulfill({ status: 404 }));
  await expect(page.locator("main iframe:not([inert])")).toBeVisible();
  await expect(outside).toBeVisible();
});

test("pressing the view button again reloads the copy", async ({ page }) => {
  const s = await start();
  await openApp(page, s);
  await open(page, SOURDOUGH);
  await expect(page.frameLocator("main iframe").getByText("wobbleloaf", { exact: false })).toBeVisible();
  const again = page.waitForRequest(/\/archive\/[^/]+\/original$/);
  await button(page, "Original").click();
  await again;
});

test("a page that cannot be loaded says so, can be tried again, and leaves no error behind", async ({ page }) => {
  const s = await start();
  const p = s.pages.find((x) => x.title === SOURDOUGH)!;
  await openApp(page, s);
  const path = new RegExp(`/api/pages/${p.id}$`);
  await page.route(path, (route) => route.fulfill({ status: 500, json: { error: "database is locked" } }));
  await row(page, SOURDOUGH).click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText("database is locked");
  await expect(page.getByRole("main")).not.toContainText("Loading…");
  const again = await hold(page, path);
  await page.getByRole("main").getByRole("button", { name: "Try again" }).click();
  await expect(button(page, "Trying again…")).toBeFocused();
  await again.release();
  await expect(heading(page)).toHaveText(SOURDOUGH);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.unroute(path);

  await page.route(path, (route) => route.fulfill({ status: 404, json: { error: "no page with that id" } }));
  await open(page, NIGHT_TRAIN);
  await row(page, SOURDOUGH).click();
  await expect(page.getByRole("alert")).toHaveCount(1);
  await open(page, NIGHT_TRAIN);
  await expect(page.getByRole("alert")).toHaveCount(0);

  await page.route(new RegExp(`/api/pages/${s.pages.find((x) => x.title === NIGHT_TRAIN)!.id}$`), (route) => route.fulfill({ status: 500, json: { error: "database is locked" } }));
  await page.getByLabel("New tag").fill("trains");
  await button(page, "Add").click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("database is locked");
  await expect(viewer(page), "the copy being read stays").toBeVisible();
});

const GONE = "This page is no longer in the archive.";

test("a page the archive no longer has says so and cannot be tried again", async ({ page }) => {
  const s = await start();
  await openApp(page, s);
  const path = new RegExp(`/api/pages/${s.pages.find((x) => x.title === SOURDOUGH)!.id}$`);
  await page.route(path, (route) => route.fulfill({ status: 500, json: { error: "database is locked" } }));
  await row(page, SOURDOUGH).click();
  await expect(button(page, "Try again")).toBeVisible();
  await page.route(path, (route) => route.fulfill({ status: 404, json: { error: "any other words" } }));
  await button(page, "Try again").click();
  await expect(page.getByRole("alert")).toHaveText(GONE);
  await expect(page.getByRole("main").getByRole("button")).toHaveCount(0);
  await expect(page.locator(".viewer .error"), "the focus of the button that went is on the message").toBeFocused();

  await page.unroute(path);
  await row(page, SOURDOUGH).click();
  await expect(heading(page), "a page that is back opens from its row").toHaveText(SOURDOUGH);
});

test("opening a page deleted elsewhere takes it off the list and leaves the focus alone", async ({ page, request }) => {
  const s = await start();
  await openApp(page, s);
  await expect(filter(page, "Tag").locator("option")).toHaveText(["All tags", "baking (1)"]);
  const p = s.pages.find((x) => x.title === SOURDOUGH)!;
  expect((await request.delete(`${s.url}api/pages/${p.id}`, { headers: { Authorization: `Bearer ${s.token}` } })).ok()).toBe(true);
  const reads = countRequests(page, new RegExp(`/api/pages/${p.id}$`));
  const other = results(page).filter({ hasNotText: SOURDOUGH }).first();
  await other.focus();
  await row(page, SOURDOUGH).evaluate((e: HTMLElement) => e.click());
  await expect(page.getByRole("alert")).toHaveText(GONE);
  await expect(results(page)).toHaveCount(5);
  await expect(filter(page, "Tag").locator("option")).toHaveText(["All tags"]);
  await expect(other).toBeFocused();
  const asked = reads();
  await page.waitForTimeout(500);
  expect(reads(), "reading the list again does not ask for the page again").toBe(asked);
});

test("opening another page, or one that fails to load, does not read the list again", async ({ page }) => {
  const s = await start();
  await openApp(page, s);
  const lists = countRequests(page, /\/api\/pages\?/);
  await row(page, SOURDOUGH).click();
  await expect(heading(page)).toHaveText(SOURDOUGH);
  await page.route(/\/api\/pages\/[^/?]+$/, (route) => route.fulfill({ status: 500, json: { error: "database is locked" } }));
  await results(page).filter({ hasNotText: SOURDOUGH }).first().click();
  await expect(page.getByRole("alert")).toHaveText("database is locked");
  await page.waitForTimeout(500);
  expect(lists()).toBe(0);
});

test("a deleted page opened with the keyboard hands the focus of its row to the message", async ({ page, request }) => {
  const s = await start();
  await openApp(page, s);
  const p = s.pages.find((x) => x.title === SOURDOUGH)!;
  expect((await request.delete(`${s.url}api/pages/${p.id}`, { headers: { Authorization: `Bearer ${s.token}` } })).ok()).toBe(true);
  await row(page, SOURDOUGH).focus();
  await page.keyboard.press("Enter");
  await expect(results(page)).toHaveCount(5);
  await expect(page.locator(".viewer .error")).toBeFocused();
});

test("a page found gone after the reader has moved on still leaves the list", async ({ page, request }) => {
  const s = await start();
  await openApp(page, s);
  const p = s.pages.find((x) => x.title === SOURDOUGH)!;
  expect((await request.delete(`${s.url}api/pages/${p.id}`, { headers: { Authorization: `Bearer ${s.token}` } })).ok()).toBe(true);
  const late = await hold(page, new RegExp(`/api/pages/${p.id}$`));
  await row(page, SOURDOUGH).click();
  await expect.poll(late.count).toBeGreaterThan(0);
  const next = results(page).filter({ hasNotText: SOURDOUGH }).first();
  await next.click();
  await expect(next).toHaveAttribute("aria-current", "true");
  await late.release();
  await expect(results(page)).toHaveCount(5);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(next).toBeFocused();
});

test("a late failed read of the open page does not replace a newer one", async ({ page }) => {
  const s = await start();
  await openApp(page, s);
  await open(page, NIGHT_TRAIN);
  const reads: Route[] = [];
  await page.route(new RegExp(`/api/pages/${s.pages.find((x) => x.title === NIGHT_TRAIN)!.id}$`), (route) => (reads.push(route) === 1 ? undefined : route.continue()));
  for (const tag of ["one", "two"]) {
    await page.getByLabel("New tag").fill(tag);
    await button(page, "Add").click();
    await expect(button(page, `Remove tag ${tag}`)).toBeVisible();
  }
  await expect.poll(() => reads.length).toBe(2);
  await reads[0]!.fulfill({ status: 404, json: { error: "no page with that id" } });
  await page.waitForTimeout(200);
  await expect(viewer(page)).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a page deleted by a job whose reply is lost does not stay open", async ({ page }) => {
  const s = await start();
  await openApp(page, s);
  await open(page, SOURDOUGH);
  await page.route(new RegExp(`/api/pages/${s.pages.find((x) => x.title === SOURDOUGH)!.id}$`), async (route) => {
    if (route.request().method() !== "DELETE") return route.continue();
    await route.fetch();
    await route.abort();
  });
  await button(page, "Delete").click();
  await button(page, "Yes, delete").click();
  await expect(results(page)).toHaveCount(5);
  await expect(page.locator(".viewer").getByRole("alert")).toHaveText(GONE);
  await expect(heading(page)).toHaveCount(0);
  await expect(button(page, "Re-capture")).toHaveCount(0);
});

test("every version is listed as captures, an older one opens from its button, and a page with no reader copy cannot switch to it", async ({ page }) => {
  const lib = test.info().outputPath("library");
  const url = "https://ferry.example/times";
  await importPage(lib, "v1.html", { url, title: "Ferry Times", savedAt: "2026-03-01T12:00:00Z" });
  await importPage(lib, "v2.html", { url, title: "Ferry Times, Revised", savedAt: "2026-04-01T12:00:00Z" });
  await importPage(lib, "other.html", { url: "https://pier.example/", title: "Pier Notes", savedAt: "2026-02-01T12:00:00Z" });
  const v1 = (await listed(lib, "--all")).find((x) => x.title === "Ferry Times")!;
  rmSync(join(lib, v1.dir, "reader.html"));
  await pa(lib, "reindex");
  server = await serve(lib, await listed(lib));
  await openApp(page, server);
  await expect(page.getByTestId("count")).toHaveText("2 pages");
  const all = await hold(page, /all=1/);
  await page.getByLabel("Every version").check();
  await expect.poll(all.count).toBe(1);
  await expect(button(page, "Trying again…"), "a first load is not a retry").toHaveCount(0);
  await expect(page.getByTestId("count"), "the count names the list on screen").toHaveText("2 pages");
  await all.release();
  await expect(page.getByTestId("count")).toHaveText("3 captures");
  await page.getByLabel("Every version").uncheck();
  await expect(page.getByTestId("count")).toHaveText("2 pages");

  await open(page, "Pier Notes");
  await button(page, "Reader").click();
  await open(page, "Ferry Times, Revised");
  await expect(button(page, "Reader"), "the chosen view stays from page to page").toHaveAttribute("aria-pressed", "true");
  await expect(button(page, "v2 (2026-04-01)")).toBeDisabled();
  await button(page, "v1 (2026-03-01)").click();
  await expect(heading(page)).toHaveText("Ferry Times");
  await expect(viewer(page)).toHaveAttribute("src", `/archive/${v1.id}/original`);
  await expect(button(page, "Reader")).toBeDisabled();
});

test("a site's count is the number of pages it lists", async ({ page }) => {
  const lib = test.info().outputPath("library");
  await importPage(lib, "named.html", { url: "https://h.example/a", title: "Named", savedAt: "2026-03-01T12:00:00Z", site: "The H" });
  await importPage(lib, "unnamed.html", { url: "https://h.example/b", title: "Unnamed", savedAt: "2026-03-02T12:00:00Z" });
  server = await serve(lib, await listed(lib));
  await openApp(page, server);
  await expect(filter(page, "Site").locator("option")).toHaveText(["All sites", "h.example (2)", "The H (1)"]);
  await filter(page, "Site").selectOption("The H");
  await expect(page.getByTestId("count")).toHaveText("1 page");
  await filter(page, "Site").selectOption("h.example");
  await expect(page.getByTestId("count")).toHaveText("2 pages");
});

for (const [timezoneId, savedAt, other] of [
  ["America/Los_Angeles", "2026-12-29T01:00:00Z", "2026-12-29"],
  ["Asia/Tokyo", "2026-12-27T20:00:00Z", "2026-12-27"],
] as const) {
  test.describe(timezoneId, () => {
    test.use({ timezoneId });
    test("days in the list and in From and To are the reader's own", async ({ page }) => {
      const lib = test.info().outputPath("library");
      await importPage(lib, "evening.html", { url: "https://ferry.example/late", title: "Late Ferry", savedAt });
      server = await serve(lib, await listed(lib));
      await openApp(page, server);
      await expect(results(page).locator(".meta")).toHaveText("ferry.example · 2026-12-28");
      const from = page.getByLabel("From", { exact: true });
      const to = page.getByLabel("To", { exact: true });
      await from.fill("2026-12-28");
      await to.fill("2026-12-28");
      await expect(page.getByTestId("count")).toHaveText("1 page");
      await from.fill(other);
      await to.fill(other);
      await expect(page.getByTestId("no-results")).toHaveText("Nothing matches.");
      await from.fill("");
      await to.fill("9999-12-31");
      await expect(page.getByTestId("count")).toHaveText("1 page");
      await from.fill("12345-01-01");
      await expect(page.getByRole("alert")).toContainText("takes a day as YYYY-MM-DD: 12345-01-01");
    });
  });
}

test.describe("where clocks skip midnight", () => {
  test.use({ timezoneId: "America/Santiago" });
  test("To ends with the day, the day before and on the day itself", async ({ page }) => {
    const lib = test.info().outputPath("library");
    await importPage(lib, "after.html", { url: "https://ferry.example/after", title: "After Midnight", savedAt: "2026-09-06T04:30:00Z" });
    await importPage(lib, "next.html", { url: "https://ferry.example/next", title: "Next Midnight", savedAt: "2026-09-07T03:00:00Z" });
    server = await serve(lib, await listed(lib));
    await openApp(page, server);
    await expect(results(page).locator(".meta")).toHaveText(["ferry.example · 2026-09-07", "ferry.example · 2026-09-06"]);
    const to = page.getByLabel("To", { exact: true });
    await to.fill("2026-09-05");
    await expect(page.getByTestId("no-results")).toHaveText("Nothing matches.");
    await to.fill("2026-09-06");
    await expect(page.getByTestId("count")).toHaveText("1 page");
  });
});
