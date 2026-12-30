import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type ConsoleMessage } from "@playwright/test";
import { SOURDOUGH, type Served, pa, serve, results, viewer, openApp, heading, button, filter, open, hold, importPage, listed, serveLibrary } from "./reader.ts";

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

const EXACT_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src data:; media-src data:; frame-src about:; form-action 'none'; base-uri 'none'; sandbox allow-scripts";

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
