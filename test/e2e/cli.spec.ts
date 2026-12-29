import { execFile, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { readStamp, verifyStamp } from "@page-archiver/core";
import { fixtureUrl } from "./env.ts";

const run = promisify(execFile);
const PA = fileURLToPath(new URL("../../packages/cli/dist/index.js", import.meta.url));

test("pa save <url> -o <file> writes a stamped, script-free archive", async () => {
  const out = test.info().outputPath("nested", "article.html");
  const url = fixtureUrl("plain-article");
  const { stdout, stderr } = await run(process.execPath, [PA, "save", url, "-o", out]);
  expect(stdout).toMatch(/^saved .*article\.html \(\d+(\.\d+)? (KB|MB)\)$/m);
  expect(stderr).toBe("");
  const html = readFileSync(out, "utf8");
  expect(readStamp(html)["source-url"]).toBe(url);
  expect(verifyStamp(html)).toBe(true);
  expect(html).not.toMatch(/<script|<link rel="stylesheet"/i);
  expect(html).toContain(`href="${new URL("/other.html", url).href}"`);
  expect(html).toContain(`href="https://example.com/archive/ledger"`);
});

test("pa save with two places to write is a usage error", async () => {
  const err = await run(process.execPath, [PA, "save", fixtureUrl("plain-article"), "-o", "a.html", "-d", "dir"]).catch((e: { code: number; stderr: string }) => e);
  expect(err).toMatchObject({ code: 2 });
  expect((err as { stderr: string }).stderr).toMatch(/not --out and --dir/);
});

function noOpener(): NodeJS.ProcessEnv {
  const empty = test.info().outputPath("empty-path");
  mkdirSync(empty, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: empty };
  delete env["PA_NO_OPEN"];
  return env;
}

test("pa serve with no browser opener installed says so and keeps serving", async () => {
  const library = test.info().outputPath("lib");
  const child = spawn(process.execPath, [PA, "serve", "--port", "0", "--library", library], { env: noOpener(), stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  try {
    await expect.poll(() => stdout, { timeout: 15_000 }).toMatch(/write token: [0-9a-f]{48}/);
    await new Promise((r) => setTimeout(r, 2_000));
    expect(child.exitCode, `pa serve exited; stderr: ${stderr}`).toBeNull();
    expect(stderr).toMatch(/^pa: could not open a browser \(.*\); open http:\/\/127\.0\.0\.1:\d+\/$/m);
  } finally {
    child.kill("SIGTERM");
  }
  expect(await exited).toBe(0);
});

let cleanUp: Array<() => void> = [];
test.afterEach(() => {
  for (const clean of cleanUp) clean();
  cleanUp = [];
});

async function serveWhileSaving() {
  let loading: () => void;
  const started = new Promise<void>((resolve) => (loading = resolve));
  let release: () => void = () => {};
  const site = createHttpServer((req, res) => {
    if (req.url !== "/slow.png") return void res.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><title>Slow</title><article><p>A page that takes its time.</p></article><img src=/slow.png>");
    release = () => res.writeHead(404).end();
    loading();
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const library = test.info().outputPath("lib");
  const child = spawn(process.execPath, [PA, "serve", "--port", "0", "--no-open", "--library", library], { stdio: ["ignore", "pipe", "inherit"] });
  cleanUp.push(() => {
    child.kill("SIGKILL");
    site.closeAllConnections();
    site.close();
  });
  let stdout = "";
  child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  await expect.poll(() => stdout, { timeout: 15_000 }).toMatch(/write token: [0-9a-f]{48}/);
  const base = / at (http:\/\/\S+\/)/.exec(stdout)![1]!;
  const answer = fetch(`${base}api/save`, {
    method: "POST",
    headers: { Authorization: `Bearer ${/write token: (\w+)/.exec(stdout)![1]}`, "Content-Type": "application/json" },
    body: JSON.stringify({ url: `http://127.0.0.1:${(site.address() as AddressInfo).port}/` }),
  }).then((res) => res.status, () => null);
  await started;
  const { stdout: browser } = await run("pgrep", ["-P", String(child.pid)]);
  return {
    answer,
    exited,
    signal: (name: NodeJS.Signals) => child.kill(name),
    release: () => release(),
    library,
    browsersLeft: () => browser.trim().split("\n").filter((pid) => isAlive(Number(pid))),
  };
}

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  test(`pa serve finishes the save of a URL before it stops on ${signal}`, async () => {
    const serving = await serveWhileSaving();
    serving.signal(signal);
    await new Promise((r) => setTimeout(r, 500));
    serving.release();
    expect(await serving.answer).toBe(201);
    expect(await serving.exited).toBe(0);
    expect((await run(process.execPath, [PA, "list", "--library", serving.library])).stdout).toContain("Slow");
    expect(serving.browsersLeft()).toEqual([]);
  });
}

test("pa serve takes a signal that a launcher sends on at once as the same stop", async () => {
  const serving = await serveWhileSaving();
  serving.signal("SIGINT");
  await new Promise((r) => setTimeout(r, 50));
  serving.signal("SIGINT");
  await new Promise((r) => setTimeout(r, 500));
  serving.release();
  expect(await serving.answer).toBe(201);
  expect(await serving.exited).toBe(0);
});

test("pa serve stops at once on a second signal, and takes the browser with it", async () => {
  const serving = await serveWhileSaving();
  serving.signal("SIGINT");
  await new Promise((r) => setTimeout(r, 500));
  const asked = Date.now();
  serving.signal("SIGINT");
  expect(await serving.exited).toBe(130);
  expect(Date.now() - asked).toBeLessThan(5_000);
  await expect.poll(serving.browsersLeft).toEqual([]);
});

test("pa serve stops 10 seconds after the signal when a save does not end, and takes the browser with it", async () => {
  test.setTimeout(60_000);
  const serving = await serveWhileSaving();
  const asked = Date.now();
  serving.signal("SIGTERM");
  expect(await serving.exited).toBe(0);
  expect(Date.now() - asked).toBeLessThan(15_000);
  await expect.poll(serving.browsersLeft).toEqual([]);
});

test("pa reindex lists a page once when a second copy of it was not listed yet and the first was put back by hand", async () => {
  const library = test.info().outputPath("lib");
  const file = fileURLToPath(new URL("../../fixtures/import/moss-garden.html", import.meta.url));
  const { stdout } = await run(process.execPath, [PA, "import", file, "--library", library]);
  const [, id, dir] = /as ([0-9a-z]{12}) .* (\S+)$/m.exec(stdout)!;
  const copy = dir!.replace(id!, "0twin0twin00");
  cpSync(`${library}/${dir}`, `${library}/${copy}`, { recursive: true });
  writeFileSync(`${library}/${copy}/meta.json`, readFileSync(`${library}/${dir}/meta.json`, "utf8").replace(`"id": "${id}"`, '"id": "0twin0twin00"'));
  renameSync(`${library}/${dir}`, `${library}/away`);
  renameSync(`${library}/${copy}`, `${library}/copy-away`);
  await run(process.execPath, [PA, "reindex", "--library", library]);
  renameSync(`${library}/away`, `${library}/${dir}`);
  renameSync(`${library}/copy-away`, `${library}/${copy}`);
  writeFileSync(`${library}/.saving-0twin0twin00-999999999`, copy);
  const reindexed = await run(process.execPath, [PA, "reindex", "--library", library]);
  expect(reindexed.stdout).toMatch(/^indexed 1 page /);
});

test("pa open with no browser opener installed fails without saying it opened the page", async () => {
  const library = test.info().outputPath("lib");
  const file = fileURLToPath(new URL("../../fixtures/import/moss-garden.html", import.meta.url));
  const imported = await run(process.execPath, [PA, "import", file, "--library", library]);
  const id = /as ([0-9a-z]{12}) /.exec(imported.stdout)?.[1];
  expect(id, imported.stdout).toBeDefined();
  const err = await run(process.execPath, [PA, "open", id!, "--library", library], { env: noOpener() }).catch((e: { code: number; stdout: string; stderr: string }) => e);
  expect(err, "pa open exit code").toMatchObject({ code: 1 });
  expect((err as { stdout: string }).stdout).not.toMatch(/^opened /m);
  expect((err as { stderr: string }).stderr).toMatch(/^pa: could not open a browser \(.*\); open .*archive\.html$/m);
  expect((err as { stderr: string }).stderr, "no stack trace").not.toMatch(/\n\s+at /);
});

async function pa(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = { ...process.env, PA_LIBRARY: test.info().outputPath("exit-lib"), PA_NO_OPEN: "1" };
  try {
    const { stdout, stderr } = await run(process.execPath, [PA, ...args], { env });
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code: number; stdout: string; stderr: string };
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
}

test("exit codes: 2 for a usage error, 1 for a failure at run time, 0 for help", async () => {
  expect(await pa(["frobnicate"])).toMatchObject({ code: 2, stderr: expect.stringContaining("pa: unknown command 'frobnicate'") });
  expect((await pa(["help"])).code).toBe(0);
  const library = test.info().outputPath("exit-lib");
  for (const args of [["list"], ["search", "tides"], ["tag", "zzzzzzzz"], ["open", "zzzzzzzz"], ["reindex"]]) {
    expect(await pa(args), args[0]).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining(`pa: no library in ${library}: `) });
  }
  expect(existsSync(library), "a library no command was asked to make").toBe(false);
  expect((await pa(["import", fileURLToPath(new URL("../../fixtures/import/moss-garden.html", import.meta.url))])).code).toBe(0);
  expect(await pa(["tag", "zzzzzzzz"])).toMatchObject({ code: 2, stderr: expect.stringMatching(/^pa: no page with id zzzzzzzz/) });
  expect(await pa(["search", "nothingwillmatchthis"])).toMatchObject({ code: 1, stderr: expect.stringContaining("no matches for nothingwillmatchthis") });
  const missing = test.info().outputPath("missing.html");
  const good = test.info().outputPath("good.html");
  writeFileSync(good, `<!DOCTYPE html><html><!--\n Page saved with SingleFile\n url: https://import.example/good\n saved date: 2026-03-12T10:00:00Z\n--><head><meta charset="utf-8"><title>Good import</title></head><body><article><h1>Good import</h1><p>Some ordinary prose, long enough to be worth keeping as the main text of a page.</p></article></body></html>`);
  const bad = await pa(["import", missing, good]);
  expect(bad.code).toBe(1);
  expect(bad.stderr).toMatch(/^pa: .*missing\.html: /m);
  expect(bad.stdout).toContain(`imported ${good} as `);
  const closed = await new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
  const save = await pa(["save", `http://127.0.0.1:${closed}/`]);
  expect(save.code).toBe(1);
  expect(save.stderr).toMatch(/^pa: /m);
});

test("pa serve on a port in use exits 1 and names --port", async () => {
  const holder = createServer();
  await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
  const port = (holder.address() as { port: number }).port;
  try {
    const res = await pa(["serve", "--no-open", "--port", String(port), "--library", test.info().outputPath("busy-lib")]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`pa: port ${port} is in use: pass another with --port`);
  } finally {
    await new Promise<void>((resolve) => holder.close(() => resolve()));
  }
});
