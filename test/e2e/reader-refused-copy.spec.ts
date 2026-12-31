import { cpSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type Route } from "@playwright/test";
import { button, NIGHT_TRAIN, open, openApp, serveLibrary, SOURDOUGH, viewer, type Served } from "./reader.ts";

let server: Served;
test.beforeEach(async () => {
  server = await serveLibrary();
});
test.afterEach(async () => {
  await server.stop();
});

const REFUSED = "This copy cannot be shown";
const MISPLACED = `${REFUSED}: the page cannot be opened: the list has the wrong folder for it; run pa reindex, which names a folder it cannot read, for you to repair, then open the page again`;

const folderOf = (title: string) => join(server.lib, server.pages.find((p) => p.title === title)!.dir);

function plant(title: string, html: string): void {
  const path = join(folderOf(title), "archive.html");
  writeFileSync(path, readFileSync(path, "utf8").replace("</body>", `${html}</body>`));
}

async function expectRefused(page: Page, message: string | RegExp): Promise<void> {
  await expect(page.locator(".viewer").getByRole("alert")).toHaveText(message);
  await expect(viewer(page)).toHaveCount(0);
}

async function expectShown(page: Page): Promise<void> {
  await expect(viewer(page)).toHaveAttribute("sandbox", "");
  await expect(page.frameLocator("main iframe").getByText("wobbleloaf", { exact: false })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
}

test("a page whose folder holds another page gets a message in place of its copy, until the folder is right again", async ({ page }) => {
  await openApp(page, server);
  const aside = test.info().outputPath("aside");
  renameSync(folderOf(SOURDOUGH), aside);
  cpSync(folderOf(NIGHT_TRAIN), folderOf(SOURDOUGH), { recursive: true });
  await open(page, SOURDOUGH);
  await expectRefused(page, MISPLACED);
  rmSync(folderOf(SOURDOUGH), { recursive: true });
  renameSync(aside, folderOf(SOURDOUGH));
  await button(page, "Try again").click();
  await expectShown(page);
});

const REFUSALS: Array<[string, (route: Route) => Promise<void>, string]> = [
  ["a copy that is not there", (route) => route.fulfill({ status: 404, json: { error: "p has no original copy" } }), "p has no original copy"],
  ["an error without words", (route) => route.fulfill({ status: 500, body: "<h1>oops</h1>" }), "the server answered with an error (500)"],
  ["a server that is gone", (route) => route.abort(), "the server did not answer"],
];
for (const [what, answer, said] of REFUSALS) {
  test(`the message in place of a copy gives the reason: ${what}`, async ({ page }) => {
    await openApp(page, server);
    await page.route(/\/archive\//, answer);
    await open(page, SOURDOUGH);
    await expectRefused(page, `${REFUSED}: ${said}`);
  });
}

test("a copy that is refused when a clicked link has taken it away gets the message too", async ({ page }) => {
  plant(SOURDOUGH, `<a id="planted-link" href="https://elsewhere.example/">elsewhere</a>`);
  await openApp(page, server);
  await open(page, SOURDOUGH);
  await expectShown(page);
  rmSync(join(folderOf(SOURDOUGH), "archive.html"));
  await page.frameLocator("main iframe").locator("#planted-link").click();
  await expectRefused(page, new RegExp(`^${REFUSED}: \\w+ has no original copy$`));
});

test("a saved page that words itself as the message, or tries to leave, is shown as a copy", async ({ page }) => {
  plant(SOURDOUGH, `<meta http-equiv="refresh" content="0;url=/archive/none/original"><p id="fake" role="alert">${MISPLACED}</p><pre>{"error":"${MISPLACED}"}</pre>`);
  await openApp(page, server);
  await open(page, SOURDOUGH);
  await expect(page.frameLocator("main iframe").locator("#fake")).toBeVisible();
  await page.waitForTimeout(500);
  await expectShown(page);
  await expect(button(page, "Try again")).toHaveCount(0);
});
