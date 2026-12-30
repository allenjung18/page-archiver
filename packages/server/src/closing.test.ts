import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { importHtml } from "@page-archiver/core";
import { openLibrary, type Library } from "@page-archiver/library";
import { startServer, type RunningServer } from "./index.ts";

const PAGE = "https://blog.example/kelp";
const HTML = "<!doctype html><title>Kelp</title><article><p>The zanzibarite shelf is where the urchins gather.</p></article>";

let tmp: string;
let lib: Library;
let server: RunningServer;
let captureStarted: Promise<void>;
let finishCapture: () => void;
let warnings: string[];
let onCapture: () => void;

async function start(closeWaitMs?: number): Promise<void> {
  warnings = [];
  let started: () => void;
  captureStarted = new Promise((resolve) => (started = resolve));
  onCapture = () => started();
  const finished = new Promise<void>((resolve) => (finishCapture = resolve));
  lib = openLibrary(join(tmp, "lib"), {
    capture: async (url) => {
      onCapture();
      await finished;
      return { ...importHtml(HTML, { url }), warnings };
    },
  });
  server = await startServer({ library: lib, port: 0, closeWaitMs });
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "pa-closing-"));
});

afterEach(() => {
  lib.close();
  rmSync(tmp, { recursive: true, force: true });
});

const post = (body: object, signal?: AbortSignal) =>
  fetch(`${server.url}api/save`, {
    method: "POST",
    headers: { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
const recapture = (id: string) => fetch(`${server.url}api/pages/${id}/recapture`, { method: "POST", headers: { Authorization: `Bearer ${server.token}` } });
const settled = (promise: Promise<unknown>, ms: number) => Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(resolve, ms, false))]);

it("a save that is running when the server stops is listed and answered first", async () => {
  await start();
  const answer = post({ url: PAGE });
  await captureStarted;
  const closed = server.close();
  expect(await settled(closed, 100)).toBe(false);
  finishCapture();
  const res = await answer;
  expect(res.status).toBe(201);
  expect(((await res.json()) as { page: { url: string } }).page.url).toBe(PAGE);
  expect(await closed).toEqual({ cutOff: 0 });
  expect(lib.list()).toHaveLength(1);
});

it("a save whose client has gone is still waited for", async () => {
  await start();
  const gone = new AbortController();
  const answer = post({ url: PAGE }, gone.signal);
  await captureStarted;
  gone.abort();
  await expect(answer).rejects.toThrow();
  const closed = server.close();
  expect(await settled(closed, 100)).toBe(false);
  finishCapture();
  await closed;
  expect(lib.list()).toHaveLength(1);
});

it("a stopping server refuses a new request on an open connection", async () => {
  await start();
  const answer = post({ url: PAGE });
  await captureStarted;
  const late = request(`${server.url}api/save`, { method: "POST", headers: { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" } });
  await new Promise<void>((resolve) => late.on("socket", (socket) => socket.once("connect", resolve)));
  const status = new Promise<number | undefined>((resolve, reject) => {
    late.on("response", (res) => resolve(res.resume().statusCode));
    late.on("error", reject);
  });
  const closed = server.close();
  late.end(JSON.stringify({ url: PAGE, html: HTML }));
  expect(await status).toBe(503);
  finishCapture();
  expect((await answer).status).toBe(201);
  await closed;
  expect(lib.list({ allVersions: true })).toHaveLength(1);
});

it("a save that outlasts the wait does not keep the server from stopping", async () => {
  await start(50);
  const answer = expect(post({ url: PAGE })).rejects.toThrow();
  await captureStarted;
  expect(await server.close()).toEqual({ cutOff: 1 });
  await answer;
  expect(lib.list()).toEqual([]);
});

it("every save and re-capture that outlasts the wait is counted, and one that ended before is not", async () => {
  await start(50);
  const old = (await lib.importHtml(HTML, { url: PAGE })).page;
  expect((await post({ url: PAGE, html: HTML.replace("Kelp", "Kelp again") })).status).toBe(201);
  const answers = [expect(post({ url: PAGE })).rejects.toThrow()];
  await captureStarted;
  const second = new Promise<void>((resolve) => (onCapture = resolve));
  answers.push(expect(recapture(old.id)).rejects.toThrow());
  await second;
  expect(await server.close()).toEqual({ cutOff: 2 });
  await Promise.all(answers);
});

it("a listed save whose client has not read the answer when the wait ends is not counted", async () => {
  await start(50);
  warnings = ["slow ".repeat(2_000_000)];
  const sending = request(`${server.url}api/save`, { method: "POST", headers: { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" } });
  const answered = new Promise<IncomingMessage>((resolve) => sending.on("response", resolve));
  sending.end(JSON.stringify({ url: PAGE }));
  await captureStarted;
  finishCapture();
  const res = await answered;
  const broken = new Promise((resolve) => res.once("error", resolve));
  expect(await server.close()).toEqual({ cutOff: 0 });
  res.resume();
  expect(await broken).toBeInstanceOf(Error);
  expect(lib.list()).toHaveLength(1);
}, 20_000);

it("a slow client gets the whole answer to a save that was running", async () => {
  await start();
  warnings = ["slow ".repeat(4_000_000)];
  const sending = request(`${server.url}api/save`, { method: "POST", headers: { Authorization: `Bearer ${server.token}`, "Content-Type": "application/json" } });
  const answered = new Promise<IncomingMessage>((resolve) => sending.on("response", resolve));
  sending.end(JSON.stringify({ url: PAGE }));
  await captureStarted;
  const closed = server.close();
  finishCapture();
  const res = await answered;
  expect(await settled(closed, 100)).toBe(false);
  let text = "";
  for await (const chunk of res) text += String(chunk);
  expect((JSON.parse(text) as { warnings: string[] }).warnings).toEqual(warnings);
  await closed;
});

it("an idle connection does not hold up the stop", async () => {
  await start();
  await (await fetch(`${server.url}api/pages`)).json();
  const closed = server.close();
  expect(await settled(closed, 1000)).toBe(true);
  await expect(server.close()).rejects.toThrow("not running");
});

it("a library the server opened is closed only after the running save is listed", async () => {
  await start();
  await server.close();
  const path = join(tmp, "own");
  server = await startServer({ library: path, port: 0 });
  const big = `<!doctype html><title>Kelp</title><article>${"<p>The zanzibarite shelf is where the urchins gather.</p>".repeat(2_000)}</article>`;
  const answer = post({ url: PAGE, html: big });
  while (!readdirSync(path).some((name) => name.startsWith(".saving-")) && !server.library.list().length) await new Promise((resolve) => setImmediate(resolve));
  await server.close();
  expect((await answer).status).toBe(201);
  expect(server.library.db.open).toBe(false);
  const again = openLibrary(path);
  expect(again.list()).toHaveLength(1);
  again.close();
});
