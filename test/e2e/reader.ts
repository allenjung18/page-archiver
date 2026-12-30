import { spawn, execFile, type ChildProcess } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test, type Page, type Route } from "@playwright/test";
import type { PageRecord } from "@page-archiver/library";
import { fixtureUrl } from "./env.ts";

const execFileP = promisify(execFile);
const PA = fileURLToPath(new URL("../../packages/cli/dist/index.js", import.meta.url));
const IMPORT_DIR = fileURLToPath(new URL("../../fixtures/import/", import.meta.url));
export const SOURDOUGH = "Keeping a Sourdough Starter Alive";

export interface Served {
  lib: string;
  url: string;
  token: string;
  pages: PageRecord[];
  stop(): Promise<void>;
}

export const env = (lib: string) => ({ ...process.env, PA_LIBRARY: lib, PA_NO_OPEN: "1" });

export async function pa(lib: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileP(process.execPath, [PA, ...args, "--library", lib], { env: env(lib), maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

export async function library(lib: string, extra: string[] = []): Promise<PageRecord[]> {
  const files = readdirSync(IMPORT_DIR).filter((f) => f.endsWith(".html")).sort();
  await pa(lib, "import", ...files.filter((f) => f !== "sourdough-starter.html").map((f) => join(IMPORT_DIR, f)));
  await pa(lib, "import", join(IMPORT_DIR, "sourdough-starter.html"), "--tag", "baking");
  for (const name of extra) await pa(lib, "save", fixtureUrl(name), "--no-mhtml", "--no-shot");
  return JSON.parse(await pa(lib, "list", "--json")) as PageRecord[];
}

export async function serve(lib: string, pages: PageRecord[]): Promise<Served> {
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

export const results = (page: Page) => page.getByTestId("result");
export const viewer = (page: Page) => page.locator("main iframe");

export async function openApp(page: Page, s: Served): Promise<void> {
  await page.goto(s.url);
  await expect(results(page)).toHaveCount(s.pages.length);
}

export const NIGHT_TRAIN = "Notes from a Night Train";
export const MOSS = "Starting a Moss Garden in a Shady Corner";
export const row = (page: Page, title: string) => results(page).filter({ hasText: title });
export const heading = (page: Page) => page.getByRole("heading", { level: 2 });
export const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
export const filter = (page: Page, name: string) => page.getByRole("combobox", { name, exact: true });

export async function open(page: Page, title: string): Promise<void> {
  await row(page, title).click();
  await expect(heading(page)).toHaveText(title);
}

export async function hold(page: Page, url: RegExp): Promise<{ count: () => number; release: (reply?: (route: Route) => Promise<void>) => Promise<void> }> {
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

export async function importPage(lib: string, name: string, p: { url: string; title: string; savedAt: string; site?: string }): Promise<void> {
  const path = test.info().outputPath(name);
  const site = p.site ? `<meta property="og:site_name" content="${p.site}">` : "";
  writeFileSync(
    path,
    `<!DOCTYPE html><html lang="en"><!--\n Page saved with SingleFile\n url: ${p.url}\n saved date: ${p.savedAt}\n--><head><meta charset="utf-8"><title>${p.title}</title>${site}</head><body><article><h1>${p.title}</h1><p>${"The ferry leaves when the tide allows it. ".repeat(20)}</p></article></body></html>`,
  );
  await pa(lib, "import", path);
}

export const listed = async (lib: string, ...args: string[]) => JSON.parse(await pa(lib, "list", "--json", ...args)) as PageRecord[];

export async function serveLibrary(extra: string[] = []): Promise<Served> {
  const lib = test.info().outputPath("library");
  return serve(lib, await library(lib, extra));
}
