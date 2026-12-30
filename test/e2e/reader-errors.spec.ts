import { expect, test, type Page, type Route } from "@playwright/test";
import { SOURDOUGH, type Served, results, viewer, openApp, NIGHT_TRAIN, MOSS, row, heading, button, filter, open, hold, serveLibrary } from "./reader.ts";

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

function countRequests(page: Page, url: RegExp): () => number {
  let count = 0;
  page.on("request", (request) => {
    if (url.test(request.url())) count++;
  });
  return () => count;
}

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
