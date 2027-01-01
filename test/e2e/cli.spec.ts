import { execFile, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type RequestListener } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { capture, readStamp, verifyStamp } from "@page-archiver/core";
import { startServer } from "@page-archiver/server";
import { fixtureUrl } from "./env.ts";

const run = promisify(execFile);
const PA = fileURLToPath(new URL("../../packages/cli/dist/index.js", import.meta.url));
const CONTROL = /[^\P{Cc}\n]/u;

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
  const library = test.info().outputPath("\u001b[31mlib");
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
    expect(stdout).toMatch(/^page-archiver: serving .*31mlib \(0 pages\) at /);
    expect(stdout + stderr).not.toMatch(CONTROL);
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
  const child = spawn(process.execPath, [PA, "serve", "--port", "0", "--no-open", "--library", library], { stdio: ["ignore", "pipe", "pipe"] });
  cleanUp.push(() => {
    child.kill("SIGKILL");
    site.closeAllConnections();
    site.close();
  });
  let stdout = "";
  child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  const exited = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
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
    stderr: () => stderr,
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
    expect(serving.stderr()).toBe("");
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
  expect(serving.stderr()).toBe("pa: saves cut off because they were still running after 10 seconds: 1\n");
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
  const library = test.info().outputPath("\u001b[31mlib");
  const file = fileURLToPath(new URL("../../fixtures/import/moss-garden.html", import.meta.url));
  const imported = await run(process.execPath, [PA, "import", file, "--library", library]);
  const id = /as ([0-9a-z]{12}) /.exec(imported.stdout)?.[1];
  expect(id, imported.stdout).toBeDefined();
  const err = await run(process.execPath, [PA, "open", id!, "--library", library], { env: noOpener() }).catch((e: { code: number; stdout: string; stderr: string }) => e);
  expect(err, "pa open exit code").toMatchObject({ code: 1 });
  expect((err as { stdout: string }).stdout).not.toMatch(/^opened /m);
  expect((err as { stderr: string }).stderr).toMatch(/^pa: could not open a browser \(.*\); open .*archive\.html$/m);
  expect((err as { stderr: string }).stderr, "no stack trace").not.toMatch(/\n\s+at /);
  expect((err as { stderr: string }).stderr).not.toMatch(CONTROL);
  const env = noOpener();
  for (const name of ["open", "xdg-open"]) writeFileSync(`${env["PATH"]}/${name}`, "#!/bin/sh\n", { mode: 0o755 });
  const opened = await run(process.execPath, [PA, "open", id!, "--library", library], { env });
  expect(opened.stdout).toMatch(/^opened .*archive\.html$/m);
  expect(opened.stdout).not.toMatch(CONTROL);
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
  for (const args of [["list"], ["reindex"]]) {
    expect(await pa(args), args[0]).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining(`pa: no library in ${library}: `) });
  }
  expect(existsSync(library), "a library no command was asked to make").toBe(false);
  expect((await pa(["import", fileURLToPath(new URL("../../fixtures/import/moss-garden.html", import.meta.url))])).code).toBe(0);
  expect(await pa(["tag", "zzzzzzzz"])).toMatchObject({ code: 2, stderr: expect.stringMatching(/^pa: no page with id zzzzzzzz/) });
  for (const [command, why] of [["list", "list takes no arguments"], ["open", "open takes a page id, not a URL"]] as const) {
    const res = await pa([command, "https://bob:s3cret@import.example/"]);
    expect(res).toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining(`pa: ${why}`) });
    expect(res.stderr).not.toContain("s3cret");
  }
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

test("a command that has to build the index says on stderr what it left out, and its --json stays JSON", async () => {
  const library = test.info().outputPath("exit-lib");
  expect((await pa(["import", fileURLToPath(new URL("../../fixtures/import/moss-garden.html", import.meta.url))])).code).toBe(0);
  const [page] = JSON.parse((await pa(["list", "--json"])).stdout) as Array<{ dir: string }>;
  const metaFile = `${library}/${page!.dir}/meta.json`;
  writeFileSync(metaFile, JSON.stringify({ ...JSON.parse(readFileSync(metaFile, "utf8")), byline: 7 }));
  rmSync(`${library}/library.db`);
  const listed = await pa(["list", "--json"]);
  expect(JSON.parse(listed.stdout)).toEqual([]);
  expect(listed.stderr).toContain("1 folder was left out when the index of");
  const reindexed = await pa(["reindex"]);
  expect(reindexed.code).toBe(1);
  expect(reindexed.stderr).toContain(`${page!.dir}: meta.json has a byline that is not text`);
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

async function site(answer: RequestListener): Promise<string> {
  const server = createHttpServer(answer);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanUp.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const HTML = { "Content-Type": "text/html" };

test("a save is refused, with the reason and no password, when the page ends on this server or on a URL with a password", async () => {
  const library = test.info().outputPath("lib");
  const server = await startServer({ library, port: 0 });
  try {
    const host = await site((req, res) => {
      const signedIn = `http://bob:s3cret@${req.headers.host}/end`;
      if (req.url === "/to-server") return void res.writeHead(302, { Location: server.url }).end();
      if (req.url === "/script-to-server") return void res.writeHead(200, HTML).end(`<!doctype html><p>Moving on.</p><script>setTimeout(() => (location.href = "${server.url}"), 100)</script>`);
      if (req.url === "/to-password") return void res.writeHead(302, { Location: signedIn }).end();
      if (req.url === "/script-to-password") return void res.writeHead(200, HTML).end(`<!doctype html><p>Moving on.</p><script>location.href = "${signedIn}"</script>`);
      res.writeHead(200, HTML).end("<!doctype html><title>End</title><p>The end.</p>");
    });
    for (const [path, why] of [
      ["to-server", "the page ends on a page of the page-archiver server"],
      ["script-to-server", "the page ends on a page of the page-archiver server"],
      ["to-password", "the page ends on a URL with a user name or a password"],
      ["script-to-password", "the page ends on a URL with a user name or a password"],
    ] as const) {
      const res = await fetch(`${server.url}api/save`, {
        method: "POST",
        headers: { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ url: `http://${host}/${path}` }),
      });
      const text = await res.text();
      expect(res.status, `${path}: ${text}`).toBe(400);
      expect(text).toContain(why);
      expect(text).not.toContain("s3cret");
    }
    expect(server.library.list()).toEqual([]);

    const out = test.info().outputPath("end.html");
    const saved = await pa(["save", `http://${host}/to-password`, "-o", out]);
    expect(saved).toMatchObject({ code: 1, stdout: "", stderr: expect.stringMatching(/^pa: the page ends on a URL with a user name or a password/) });
    expect(saved.stderr).not.toContain("s3cret");
    expect(existsSync(out)).toBe(false);
  } finally {
    await server.close();
  }
});

test("a page is refused by where it was when its text was read and by where it is when the copies are made", async () => {
  const server = await startServer({ library: test.info().outputPath("lib"), port: 0 });
  const outDir = test.info().outputPath("out");
  try {
    let go = () => {};
    const host = await site((req, res) => {
      const url = new URL(req.url!, `http://${req.headers.host}`);
      if (url.pathname === "/end") return void res.writeHead(200, HTML).end("<!doctype html><title>End</title><p>The end.</p>");
      if (url.pathname === "/signed-in") return void res.writeHead(302, { Location: `http://bob:s3cret@${req.headers.host}/?to=http://${req.headers.host}/end` }).end();
      if (url.pathname === "/go") return void (go = () => res.end("go"));
      if (url.pathname === "/late.png") {
        go();
        return void setTimeout(() => res.writeHead(404).end(), 1_500);
      }
      res.writeHead(200, HTML).end(`<!doctype html><p>Waiting.</p><img hidden loading="lazy" src="/late.png"><script>fetch(location.origin + "/go").then((r) => r.text()).then(() => (location.href = "${url.searchParams.get("to")}"))</script>`);
    });
    for (const [path, why] of [
      [`?to=${server.url}`, /^the page ends on a page of the page-archiver server/],
      ["signed-in", /^the page ends on a URL with a user name or a password/],
    ] as const) {
      await expect(capture(`http://${host}/${path}`, { server: server.url, outDir, idleCapMs: 300 })).rejects.toThrow(why);
      expect(existsSync(outDir)).toBe(false);
    }
  } finally {
    await server.close();
  }
});

test("a page that leaves a URL with a password while its frames are read is refused", async ({ browser }) => {
  const host = await site((req, res) => {
    if (req.url === "/") return void res.writeHead(302, { Location: `http://bob:s3cret@${req.headers.host}/signed-in` }).end();
    res.writeHead(200, HTML).end(`<!doctype html><title>${req.url}</title><a href="next">Next</a>${req.url === "/signed-in" ? '<iframe srcdoc="<p>Frame.</p>"></iframe>' : ""}`);
  });
  let left = false;
  const leaving = {
    newContext: async (options: object) => {
      const context = await browser.newContext(options);
      context.on("page", (page) =>
        page.on("frameattached", (frame) => {
          const evaluate = frame.evaluate.bind(frame) as (...args: unknown[]) => Promise<unknown>;
          frame.evaluate = (async (...args: unknown[]) => {
            if (String(args[0]).includes("PageArchiverSerializer.snapshot")) {
              await page.goto(`http://${host}/clean`);
              left = true;
            }
            return evaluate(...args);
          }) as typeof frame.evaluate;
        }),
      );
      return context;
    },
  } as unknown as typeof browser;
  await expect(capture(`http://${host}/`, { browser: leaving })).rejects.toThrow(/^the page ends on a URL with a user name or a password/);
  expect(left).toBe(true);
});

test("pa import refuses a file saved from a URL with a password, and a URL in place of a file, and takes the others", async () => {
  const file = (name: string, url: string) => {
    const path = test.info().outputPath(name);
    writeFileSync(path, `<!DOCTYPE html><html><!--\n Page saved with SingleFile\n url: ${url}\n saved date: 2026-03-12T10:00:00Z\n--><head><meta charset="utf-8"><title>${name}</title></head><body><p>Some ordinary prose.</p></body></html>`);
    return path;
  };
  const bad = file("signed-in.html", "https://bob:s3cret@import.example/a");
  const good = file("good.html", "https://import.example/b");
  const res = await pa(["import", "https://bob:s3cret@import.example/", "ftp://bob:s3cret@import.example/", " https:bob:s3cret@import.example/", bad, good]);
  expect(res.code).toBe(1);
  expect(res.stdout).toMatch(/^imported \S*good\.html as .*\n$/);
  expect(res.stderr).toContain("pa: import takes the path of a saved file, not a URL");
  expect(res.stderr).toContain(`pa: ${bad}: the file was saved from a URL with a user name or a password`);
  expect(res.stderr).not.toContain("s3cret");
  expect((await pa(["import", bad, "--url", "https://import.example/a"])).code).toBe(0);
  expect(await pa(["https://bob:s3cret@import.example/"])).toEqual({ code: 2, stdout: "", stderr: "pa: a URL is not a command: pa save <url> captures a page\n" });
});
