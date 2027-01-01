import { execFile } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";
import { startServer } from "@page-archiver/server";
import type { PageRecord } from "@page-archiver/library";
import { fixtureUrl } from "./env.ts";

const run = promisify(execFile);
const PA = fileURLToPath(new URL("../../packages/cli/dist/index.js", import.meta.url));
const MOSS = fileURLToPath(new URL("../../fixtures/import/moss-garden.html", import.meta.url));
const CONTROL = /[^\P{Cc}\n]/u;

async function pa(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = { ...process.env, PA_LIBRARY: test.info().outputPath("lib"), PA_NO_OPEN: "1" };
  try {
    const { stdout, stderr } = await run(process.execPath, [PA, ...args], { env, timeout: 20_000 });
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code: number; stdout: string; stderr: string };
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

async function onlyPage(): Promise<PageRecord & { folder: string }> {
  const [page] = JSON.parse((await pa("list", "--json")).stdout) as PageRecord[];
  return { ...page!, folder: join(test.info().outputPath("lib"), page!.dir) };
}

test("text from a page sends no control sequence to the terminal, and --json keeps it as it is", async () => {
  const site = createServer((_, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>\u001b[2JKelp \u001b]0;LIVE\u0007title</title><meta property="og:site_name" content="\u001b[31mSite"><article><h1>Kelp</h1><p>A needle \u001b]52;c;ZXZpbA==\u0007 in the kelp, ${"with prose around it, ".repeat(20)}</p></article><template><iframe src="http://frame.test/\u001b[31mred"></iframe></template>`);
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  try {
    const saved = await pa("save", `http://127.0.0.1:${(site.address() as AddressInfo).port}/`, "--no-mhtml", "--no-shot");
    expect(saved).toMatchObject({ code: 0, stderr: expect.stringContaining("warning: iframe http://frame.test/") });
    expect(saved.stderr).not.toMatch(CONTROL);
  } finally {
    site.close();
  }
  const page = await onlyPage();
  expect(page.title).toContain("\u001b");
  const named = test.info().outputPath("\u001b[31mMoss.html");
  copyFileSync(MOSS, named);
  for (const args of [["list"], ["search", "needle"], ["tag", page.id, "\u001b[31mred"], ["import", named]]) {
    const shown = await pa(...args);
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stdout, args[0]).not.toMatch(CONTROL);
  }
  writeFileSync(join(page.folder, "meta.json"), "\u001b[31m{");
  for (const [args, reason] of [[["tag", page.id, "kelp"], "not valid JSON"], [["reindex"], "not valid JSON"], [["import", "\u001b[31mKelp.html"], "no such file"]] as const) {
    const failed = await pa(...args);
    expect(failed, args[0]).toMatchObject({ code: 1, stderr: expect.stringContaining(reason) });
    expect(failed.stderr, args[0]).not.toMatch(CONTROL);
  }
  expect((await pa("import", "Kelp\nimported Moss.html")).stderr.trimEnd().split("\n")).toHaveLength(1);
});

test("a path and the words of a search send no control sequence to the terminal", async () => {
  const library = test.info().outputPath("\u001b[31mlib");
  const url = fixtureUrl("plain-article");
  for (const [code, said, args] of [
    [0, "saved ", ["save", url, "--no-mhtml", "--no-shot", "--library", library]],
    [0, "saved ", ["save", url, "-o", `${library}.html`]],
    [0, "saved ", ["save", url, "--no-mhtml", "--no-shot", "-d", `${library}-page`]],
    [0, "no pages match in ", ["list", "--tag", "nothere", "--library", library]],
    [1, "no matches for ", ["search", "\u001b[31mnothere", "--library", library]],
    [0, "indexed 1 page in ", ["reindex", "--library", library]],
    [2, "unknown command ", ["\u001b[31m./page.html"]],
  ] as const) {
    const shown = await pa(...args);
    const printed = shown.stdout + shown.stderr;
    expect({ code: shown.code, printed }, said).toEqual({ code, printed: expect.stringContaining(said) });
    expect(printed, said).not.toMatch(CONTROL);
  }
});

test("a list with no match says so, and only an empty library is said to have no pages", async () => {
  expect((await pa("import", MOSS)).code).toBe(0);
  for (const filter of [["--site", "nowhere.test"], ["--tag", "nothere"], ["--since", "2099-01-01"], ["--until", "1999-01-01"]]) {
    expect(await pa("list", ...filter), filter[0]).toMatchObject({ code: 0, stdout: "", stderr: expect.stringMatching(/^no pages match in /) });
  }
  rmSync((await onlyPage()).folder, { recursive: true });
  expect((await pa("reindex")).code).toBe(0);
  expect(await pa("list")).toMatchObject({ code: 0, stdout: "", stderr: expect.stringMatching(/^no pages in /) });
});

test("a page with no reader copy and a reindex that skips a folder are failures at run time", async () => {
  expect((await pa("import", MOSS)).code).toBe(0);
  const { id, folder } = await onlyPage();
  rmSync(join(folder, "reader.html"));
  expect(await pa("open", id, "--reader", "--print")).toMatchObject({ code: 1, stderr: `pa: ${id} has no reader.html\n` });
  rmSync(join(folder, "meta.json"));
  expect(await pa("reindex")).toMatchObject({ code: 1, stdout: expect.stringMatching(/^indexed 0 pages /), stderr: expect.stringMatching(/^skipped /) });
});

test("pa open refuses a page that the list files under another page's folder", async () => {
  expect((await pa("import", MOSS)).code).toBe(0);
  const { id, dir } = await onlyPage();
  const db = new Database(join(test.info().outputPath("lib"), "library.db"));
  db.exec("UPDATE pages SET id = 'another00000'");
  db.close();
  for (const view of [[], ["--reader"]]) {
    expect(await pa("open", "another00000", ...view, "--print")).toMatchObject({ code: 1, stdout: "", stderr: `pa: ${dir} holds page ${id}, not another00000; pa reindex lists each page under the folder that holds it\n` });
  }
});

test("pa serve ends when it cannot list the library it has opened", async () => {
  expect((await pa("import", MOSS)).code).toBe(0);
  const db = new Database(join(test.info().outputPath("lib"), "library.db"));
  db.exec("UPDATE pages SET tags = '{'");
  db.close();
  expect(await pa("serve", "--port", "0", "--no-open")).toMatchObject({ code: 1, stdout: "", stderr: expect.stringMatching(/^pa: .*JSON/) });
});

test("pa save refuses a page of a server on any port, so that its write token is not stored", async () => {
  const server = await startServer({ library: test.info().outputPath("served"), port: 0 });
  try {
    const out = test.info().outputPath("tok.html");
    for (const target of [["-o", out], []]) {
      expect(await pa("save", server.url, ...target)).toMatchObject({ code: 1, stdout: "", stderr: expect.stringMatching(/^pa: the page ends on a page of the page-archiver server/) });
    }
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(test.info().outputPath("lib")).filter((name) => !name.startsWith("library.db"))).toEqual([]);
  } finally {
    await server.close();
  }
});
