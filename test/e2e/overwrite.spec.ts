import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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

const contents = (dir: string) => Object.fromEntries(readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), "latin1")]));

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
    for (const target of targets) expect(await save(url, ...target)).toMatchObject({ code: 0 });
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

test("an error page that reloads into a good one while its frames are read does not replace its earlier save", async () => {
  let answers = 0;
  const server = createServer((req, res) => {
    const frame = req.url === "/frame";
    const status = frame || answers++ ? 200 : 503;
    const busy = "<script>onmessage = () => { const end = Date.now() + 2000; while (Date.now() < end); }</script><p>Frame.</p>";
    const reload = `<iframe src="http://localhost:${(server.address() as AddressInfo).port}/frame"></iframe><script>
      const frame = document.querySelector("iframe");
      new MutationObserver(() => { frame.contentWindow.postMessage("", "*"); setTimeout(() => location.reload(), 300); }).observe(frame, { attributes: true });
    </script>`;
    res.writeHead(status, { "content-type": "text/html" }).end(`<!doctype html><title>Kelp</title>${frame ? busy : status === 503 ? reload : "<p>Whole kelp.</p>"}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const out = test.info().outputPath("kelp.html");
  writeFileSync(out, "earlier");
  try {
    const { code, stderr } = await save(`http://127.0.0.1:${(server.address() as AddressInfo).port}/kelp`, "-o", out);
    expect(stderr).toContain("not saved: the page answered HTTP 503");
    expect(code).toBe(1);
    expect(answers).toBe(2);
    expect(readFileSync(out, "utf8")).toBe("earlier");
  } finally {
    server.close();
  }
});

test("pa save -d is refused, before the page is opened, in a library and over files that are not a capture", async () => {
  const root = test.info().outputPath("lib");
  expect(await save(fixtureUrl("plain-article"), "--library", root)).toMatchObject({ code: 0 });
  const [meta] = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith("meta.json"));
  const page = join(root, meta!, "..");
  const mine = test.info().outputPath("mine");
  mkdirSync(mine);
  writeFileSync(join(mine, "shot.pdf"), "mine");
  for (const [dir, why] of [[page, /^pa: not saved: .* is inside the library /], [mine, /^pa: not saved: .* holds shot\.pdf, but no meta\.json/]] as const) {
    const before = contents(dir);
    const { code, stderr } = await save("http://127.0.0.1:1/never-asked", "-d", dir);
    expect(stderr).toMatch(why);
    expect(code).toBe(1);
    expect(contents(dir)).toEqual(before);
  }
});
