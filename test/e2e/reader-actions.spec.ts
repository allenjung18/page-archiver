import { createServer, type Server } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Route } from "@playwright/test";
import type { PageRecord } from "@page-archiver/library";
import { fixtureUrl } from "./env.ts";
import { SOURDOUGH, type Served, pa, serve, results, viewer, openApp, NIGHT_TRAIN, MOSS, row, heading, button, open, hold, importPage, listed, serveLibrary } from "./reader.ts";

test.use({ timezoneId: "UTC" });

let server: Served | undefined;
test.afterEach(async () => {
  await server?.stop();
  server = undefined;
});

async function start(extra: string[] = []): Promise<Served> {
  server = await serveLibrary(extra);
  return server;
}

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
  const lines = new RegExp(`^${SOURDOUGH}: the new version is saved, with warnings\nthe page answered HTTP 500\n--wait-for x+ never appeared$`);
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
