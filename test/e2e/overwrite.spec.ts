import { execFile } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { fixtureUrl } from "./env.ts";

const PA = fileURLToPath(new URL("../../packages/cli/dist/index.js", import.meta.url));

const save = (...args: string[]) =>
  new Promise<{ code: number; stderr: string }>((resolve) => {
    execFile(process.execPath, [PA, "save", ...args], (err, _, stderr) => resolve({ code: err ? Number(err.code) : 0, stderr }));
  });

const saved = (...args: string[]) =>
  new Promise<string>((resolve, reject) => {
    execFile(process.execPath, [PA, "save", ...args, "--no-reader", "--no-mhtml", "--no-shot", "--no-pdf"], (err, stdout) => (err ? reject(err) : resolve(stdout.split("\n")[0]!)));
  });

const contents = (dir: string) =>
  Object.fromEntries(
    readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map(({ name }) => [name, readFileSync(join(dir, name), "latin1")]),
  );

test("a page that now answers with an HTTP error does not replace its earlier save, and is saved where there is none", async () => {
  let status = 200;
  const hides = "<script>performance.getEntriesByType = () => []</script>";
  const server = createServer((_, res) => res.writeHead(status, { "content-type": "text/html" }).end(`<!doctype html><title>Kelp</title><p>Answer ${status}.</p>${status === 404 ? hides : ""}`));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/kelp`;
  const dir = test.info().outputPath("capture");
  const out = test.info().outputPath("one", "kelp.html");
  try {
    const targets = [["-d", dir], ["-o", out]] as const;
    for (const target of targets) {
      const { code, stderr } = await save(url, ...target);
      expect(code).toBe(0);
      expect(stderr).not.toContain("answered HTTP");
    }
    const before = [contents(dir), contents(join(out, ".."))];
    status = 404;
    for (const target of targets) {
      const { code, stderr } = await save(url, ...target);
      expect(stderr).toBe(`pa: not saved: the page answered HTTP 404, and ${target[1]} holds an earlier save, which stays as it was; save to another path to keep this answer\n`);
      expect(code).toBe(1);
    }
    expect([contents(dir), contents(join(out, ".."))]).toEqual(before);
    const fresh = test.info().outputPath("fresh.html");
    expect(await save(url, "-o", fresh)).toEqual({ code: 0, stderr: "warning: the page answered HTTP 404\n" });
    expect(readFileSync(fresh, "utf8")).toContain("Answer 404.");
    expect(await save(url, "-d", test.info().outputPath("fresh"))).toMatchObject({ code: 0 });
  } finally {
    server.close();
  }
});

test("a page that moves to an HTTP error once it is open does not replace its earlier save", async () => {
  let moves = false;
  const server = createServer((req, res) => {
    const kelp = req.url === "/kelp";
    const move = '<script>addEventListener("load", () => setTimeout(() => location.replace("/gone"), 50))</script>';
    const gone = req.url === "/gone";
    res.writeHead(gone ? 404 : 200, { "content-type": "text/html" }).end(`<!doctype html><title>Kelp</title><p>Kelp.</p>${kelp && moves ? move : ""}${gone ? '<iframe src="/frame"></iframe>' : ""}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/kelp`;
  const out = test.info().outputPath("one", "kelp.html");
  try {
    expect(await save(url, "-o", out)).toEqual({ code: 0, stderr: "" });
    const before = contents(join(out, ".."));
    moves = true;
    const { code, stderr } = await save(url, "-o", out);
    expect(stderr).toContain("not saved: the page answered HTTP 404");
    expect(code).toBe(1);
    expect(contents(join(out, ".."))).toEqual(before);
    const fresh = await save(new URL("/gone", url).href, "-d", test.info().outputPath("fresh"));
    expect(fresh.stderr.match(/answered HTTP 404/g)).toHaveLength(1);
  } finally {
    server.close();
  }
});

test("a page that first answers with an HTTP error and then loads replaces its earlier save", async () => {
  let checks = false;
  const server = createServer((_, res) => {
    const check = checks;
    checks = false;
    res.writeHead(check ? 503 : 200, { "content-type": "text/html" }).end(`<!doctype html><title>Kelp</title>${check ? '<script>addEventListener("load", () => setTimeout(() => location.reload(), 50))</script>' : "<p>Whole kelp.</p>"}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const out = test.info().outputPath("kelp.html");
  writeFileSync(out, "earlier");
  checks = true;
  try {
    expect(await save(`http://127.0.0.1:${(server.address() as AddressInfo).port}/kelp`, "-o", out)).toMatchObject({ code: 0 });
    expect(readFileSync(out, "utf8")).toContain("Whole kelp.");
  } finally {
    server.close();
  }
});

for (const [first, then, flag] of [[503, 200, "-o"], [200, 404, "-d"]] as const) {
  test(`a page that moves from HTTP ${first} to ${then} while its frames are read does not replace its earlier save with ${flag}`, async () => {
    test.setTimeout(120_000);
    let moves = false;
    let opened = 0;
    const server = createServer((req, res) => {
      const frame = req.url === "/frame";
      if (req.url === "/kelp" && moves) opened++;
      const status = frame || !opened ? 200 : opened === 1 ? first : then;
      const busy = "<script>onmessage = () => { const end = Date.now() + 3000; while (Date.now() < end); }</script><p>Frame.</p>";
      const move = `<iframe src="http://localhost:${(server.address() as AddressInfo).port}/frame"></iframe><script>
        const frame = document.querySelector("iframe");
        new MutationObserver(() => { frame.contentWindow.postMessage("", "*"); setTimeout(() => location.reload(), 1000); }).observe(frame, { attributes: true });
      </script>`;
      res.writeHead(status, { "content-type": "text/html" }).end(`<!doctype html><title>Kelp</title>${frame ? busy : `<p>Kelp.</p>${opened === 1 ? move : ""}`}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/kelp`;
    const dir = test.info().outputPath("one");
    const target = flag === "-d" ? dir : join(dir, "kelp.html");
    try {
      expect(await save(url, flag, target)).toMatchObject({ code: 0 });
      const before = contents(dir);
      moves = true;
      const { code, stderr } = await save(url, flag, target);
      expect(stderr).toContain(`not saved: the page answered HTTP ${Math.max(first, then)}`);
      expect(code).toBe(1);
      expect(opened).toBe(2);
      expect(contents(dir)).toEqual(before);
      if (flag === "-o") return;
      opened = 0;
      const fresh = await save(url, "-d", test.info().outputPath("fresh"));
      expect(fresh.stderr).toContain("warning: the page moved to one that answered HTTP 404");
      const one = test.info().outputPath("kelp.html");
      writeFileSync(one, "earlier");
      opened = 0;
      expect(await save(url, "-o", one)).toMatchObject({ code: 0 });
    } finally {
      server.close();
    }
  });
}

test("pa save is refused, before the page is opened, in a library's own files and over files that are not a capture", async () => {
  const root = test.info().outputPath("lib");
  expect(await save(fixtureUrl("plain-article"), "--library", root)).toMatchObject({ code: 0 });
  const [meta] = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith("meta.json"));
  const page = join(root, meta!, "..");
  const mine = test.info().outputPath("mine");
  mkdirSync(mine);
  writeFileSync(join(mine, "shot.pdf"), "mine");
  const targets = [
    ["-d", page, page, /^pa: not saved: .* is inside the library /],
    ["-d", mine, mine, /^pa: not saved: .* holds shot\.pdf, but no meta\.json/],
    ["-o", join(page, "archive.html"), page, /^pa: not saved: .* belongs to the library /],
    ["-o", join(root, "library.db"), root, /^pa: not saved: .* belongs to the library /],
  ] as const;
  for (const [flag, target, dir, why] of targets) {
    const before = contents(dir);
    const { code, stderr } = await save("http://127.0.0.1:1/never-asked", flag, target);
    expect(stderr).toMatch(why);
    expect(code).toBe(1);
    expect(contents(dir)).toEqual(before);
  }
});

for (const [how, linked] of [["a page's folder", false], ["a link to a page's file", true]] as const) {
  test(`pa save -o is refused when its target becomes ${how} while the page is saved`, async () => {
    const root = test.info().outputPath("lib");
    expect(await save(fixtureUrl("plain-article"), "--library", root)).toMatchObject({ code: 0 });
    const [meta] = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith("meta.json"));
    const page = join(root, meta!, "..");
    const folder = linked ? page : join(page, "..", "wrack");
    const out = linked ? test.info().outputPath("out.html") : join(folder, "archive.html");
    mkdirSync(folder, { recursive: true });
    writeFileSync(out, "earlier");
    let before: Record<string, string> = {};
    const server = createServer((req, res) => {
      if (req.url === "/kelp") {
        if (linked) {
          rmSync(out);
          symlinkSync(join(page, "archive.html"), out);
        } else copyFileSync(join(root, meta!), join(folder, "meta.json"));
        before = contents(folder);
      }
      res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Kelp</title><p>Kelp.</p>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { code, stderr } = await save(`http://127.0.0.1:${(server.address() as AddressInfo).port}/kelp`, "-o", out);
      expect(stderr).toBe(`pa: not saved: ${out} belongs to the library ${root}, which keeps its index and its pages' folders to itself; save without -o to add a version, or save to a file elsewhere\n`);
      expect(code).toBe(1);
      expect(Object.keys(before)).toContain("meta.json");
      expect(contents(folder)).toEqual(before);
    } finally {
      server.close();
    }
  });
}

test("pa save says a lone capture under a year and a month only looks like a library page's folder", async () => {
  const dir = join(test.info().outputPath("mine"), "2026", "01", "kelp");
  expect(await save(fixtureUrl("plain-article"), "-d", dir)).toMatchObject({ code: 0 });
  const before = contents(dir);
  const looks = `looks like a library page's folder (${dir} holds a capture, under a year and a month)`;
  const out = join(dir, "archive.html");
  for (const [flag, target, why] of [
    ["-d", dir, `${dir} ${looks}; pick another folder name`],
    ["-o", out, `${out} is in what ${looks}; save to a file in another folder`],
  ] as const) {
    expect(await save("http://127.0.0.1:1/never-asked", flag, target)).toEqual({ code: 1, stderr: `pa: not saved: ${why}\n` });
  }
  expect(contents(dir)).toEqual(before);
});

test("pa save -d prints the folder the files are in", async () => {
  const base = test.info().outputPath("base");
  mkdirSync(join(base, "far", "deep"), { recursive: true });
  symlinkSync(join(base, "far", "deep"), join(base, "link"));
  const url = fixtureUrl("plain-article");
  for (const [typed, printed] of [
    [`${base}/link/../name`, join(base, "name")],
    [`${base}/plain/`, `${base}/plain/`],
  ] as const) {
    expect(await saved(url, "-d", typed)).toBe(`saved ${printed}`);
    expect(readdirSync(printed)).toContain("meta.json");
  }
});
