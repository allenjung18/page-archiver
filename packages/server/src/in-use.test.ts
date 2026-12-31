import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importHtml } from "@page-archiver/core";
import { isBusy, openLibrary, type Library, type PageRecord, type VersionRef } from "@page-archiver/library";
import { createApp } from "./api.ts";

const TOKEN = "0123456789abcdef0123456789abcdef";
const HOST = "127.0.0.1:47999";
const PAGE_URL = "https://blog.example/kelp";
const BUSY = "the library is busy, as another process is using it: try again in a moment";
const html = (text: string) => `<!doctype html><title>Kelp</title><article><p>${text}</p></article>`;
const SAVED = `<!--
 Page saved with SingleFile
 url: ${PAGE_URL}
 saved date: 2026-05-01T08:30:00Z
-->${html("The urchins gather on the shelf.")}`;

let tmp: string;
let lib: Library;
let other: Library;
let app: ReturnType<typeof createApp>;
let page: PageRecord;

async function open(busyTimeoutMs: number): Promise<void> {
  lib = openLibrary(join(tmp, "lib"), { busyTimeoutMs, capture: async (url, opts) => ({ ...importHtml(html("The shelf, again."), { url, ...opts }), warnings: [] }) });
  other = openLibrary(lib.root);
  app = createApp({ library: lib, token: TOKEN, hosts: new Set([HOST]), uiDir: tmp });
  ({ page } = await lib.importHtml(SAVED, { url: PAGE_URL }));
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "pa-in-use-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  lib.close();
  other.close();
  rmSync(tmp, { recursive: true, force: true });
});

const get = async (path: string) => app.request(`http://${HOST}${path}`, { headers: { Host: HOST } });
const send = async (method: string, path: string, body?: object) =>
  app.request(`http://${HOST}${path}`, { method, headers: { Host: HOST, Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
const addTag = () => send("POST", `/api/pages/${page.id}/tags`, { add: ["harbour"] });
const remove = () => send("DELETE", `/api/pages/${page.id}`);

describe("while another process holds the index", () => {
  const WRITES = [
    { name: "a tag", write: addTag, status: 200, tags: [["harbour"]] },
    { name: "a delete", write: remove, status: 200, tags: [] },
  ];
  const SAVES = [
    { name: "a re-capture", write: () => send("POST", `/api/pages/${page.id}/recapture`), status: 201, tags: [[], []] },
    { name: "the tag of a page that is saved again", write: () => send("POST", "/api/save", { url: PAGE_URL, html: SAVED, tags: ["harbour"] }), status: 409, tags: [["harbour"]] },
  ];

  it.each([...WRITES, ...SAVES])("$name waits for its turn, and a read is answered meanwhile", async ({ write, status, tags }) => {
    await open(10_000);
    other.db.exec("BEGIN IMMEDIATE");
    const events: string[] = [];
    const answer = write().finally(() => events.push("write"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await get("/api/pages")).status).toBe(200);
    events.push("read");
    other.db.exec("ROLLBACK");
    expect((await answer).status).toBe(status);
    expect(events).toEqual(["read", "write"]);
    expect(lib.list({ allVersions: true }).map((p) => p.tags)).toEqual(tags);
  });

  it.each(WRITES)("$name that never gets its turn is a 503 that says so, and changes and prints nothing", async ({ write }) => {
    await open(150);
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    other.db.exec("BEGIN IMMEDIATE");
    const res = await write();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: BUSY });
    expect(printed).not.toHaveBeenCalled();
    other.db.exec("ROLLBACK");
    expect(lib.list()).toEqual([page]);
  });

  it.each([[[]], [["harbour"]]])("a save sent after the delete of its page is kept, with the tags %j", async (tags) => {
    await open(10_000);
    lib.tag(page.id, ["sea"]);
    other.db.exec("BEGIN IMMEDIATE");
    const deleted = remove();
    const saved = send("POST", "/api/save", { url: PAGE_URL, html: SAVED, tags });
    await new Promise((resolve) => setTimeout(resolve, 200));
    other.db.exec("ROLLBACK");
    expect([(await deleted).status, (await saved).status]).toEqual([200, 201]);
    expect(lib.list().map((p) => p.tags)).toEqual([tags]);
  });

  it.each([[[]], [["harbour"]]])("a save whose wait runs out after the delete of its page is kept, with the tags %j", async (tags) => {
    await open(400);
    const erase = lib.remove;
    vi.spyOn(lib, "remove").mockImplementation((id) => {
      const erased = erase(id);
      other.db.exec("BEGIN IMMEDIATE");
      return erased;
    });
    other.db.exec("BEGIN IMMEDIATE");
    const deleted = remove();
    const saved = send("POST", "/api/save", { url: PAGE_URL, html: SAVED, tags });
    await new Promise((resolve) => setTimeout(resolve, 100));
    other.db.exec("ROLLBACK");
    expect((await deleted).status).toBe(200);
    const isStoring = () => readdirSync(lib.root).some((name) => name.startsWith(".saving-"));
    for (let answered = false; !answered && !isStoring(); ) {
      answered = await Promise.race([saved.then(() => true), new Promise<boolean>((resolve) => setTimeout(resolve, 10, false))]);
    }
    other.db.exec("ROLLBACK");
    expect((await saved).status).toBe(201);
    expect(lib.list().map((p) => p.tags)).toEqual([tags]);
  });

  it("a save whose wait runs out while the index cannot be read either is a 503, and stops nothing meanwhile", async () => {
    await open(1500);
    other.db.exec("BEGIN IMMEDIATE");
    let last = performance.now();
    let longest = 0;
    const ticks = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 10);
    const saved = send("POST", "/api/save", { url: PAGE_URL, html: SAVED, tags: ["harbour"] });
    await new Promise((resolve) => setTimeout(resolve, 700));
    other.db.exec("ROLLBACK; BEGIN EXCLUSIVE");
    const res = await saved;
    await new Promise((resolve) => setTimeout(resolve, 20));
    clearInterval(ticks);
    expect([res.status, await res.json()]).toEqual([503, { error: BUSY }]);
    expect(longest).toBeLessThan(1000);
    other.db.exec("ROLLBACK");
    expect(lib.list()).toEqual([page]);
  });

  it("a tag by a shortened id never moves to another page that the id fits after the wait", async () => {
    await open(10_000);
    const short = page.id.slice(0, -1);
    other.db.exec("BEGIN IMMEDIATE");
    const answer = send("POST", `/api/pages/${short}/tags`, { add: ["harbour"] });
    await new Promise((resolve) => setTimeout(resolve, 200));
    other.db.prepare("UPDATE pages SET id = ? WHERE id = ?").run(short + (page.id.endsWith("z") ? "y" : "z"), page.id);
    other.db.exec("COMMIT");
    expect((await answer).status).toBe(404);
  });

  it.each([
    { id: "an unknown id", path: () => "zzzz", method: "DELETE", status: 404 },
    { id: "a shortened id", path: () => page.id.slice(0, -1), method: "DELETE", status: 400 },
    { id: "a tag for an unknown id", path: () => "zzzz/tags", method: "POST", status: 404 },
  ])("$id is refused at once", async ({ path, method, status }) => {
    await open(1_000);
    other.db.exec("BEGIN IMMEDIATE");
    expect((await send(method, `/api/pages/${path()}`, method === "POST" ? { add: ["harbour"] } : undefined)).status).toBe(status);
    other.db.exec("ROLLBACK");
  });

  it("a write waits without stopping the server also when the index file was replaced", async () => {
    await open(1_500);
    other.close();
    rmSync(join(lib.root, "library.db"));
    other = openLibrary(lib.root);
    other.reindex();
    other.db.exec("BEGIN IMMEDIATE");
    const answer = addTag();
    await new Promise((resolve) => setTimeout(resolve, 200));
    other.db.exec("ROLLBACK");
    expect((await answer).status).toBe(200);
    expect(lib.list().map((p) => p.tags)).toEqual([["harbour"]]);
  });

  it.each([
    { second: "a delete", send: () => remove() },
    { second: "a tag", send: () => addTag() },
  ])("$second sent after the delete of the same page finds no page", async ({ send: sendSecond }) => {
    await open(10_000);
    other.db.exec("BEGIN IMMEDIATE");
    const answers = [remove(), sendSecond()];
    await new Promise((resolve) => setTimeout(resolve, 200));
    other.db.exec("ROLLBACK");
    expect((await Promise.all(answers)).map((a) => a.status)).toEqual([200, 404]);
  });

  it.each([
    { tags: ["harbour"], says: `; tagging it failed: ${BUSY}` },
    { tags: [], says: "" },
  ])("a save of a page that is in the library already says so while the index is busy, with the tags $tags", async ({ tags, says }) => {
    await open(150);
    vi.spyOn(console, "error").mockImplementation(() => {});
    other.db.exec("BEGIN IMMEDIATE");
    const res = await send("POST", "/api/save", { url: PAGE_URL, html: SAVED, tags });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: `already in the library as ${page.id}${says}` });
    other.db.exec("ROLLBACK");
  });

  it("a capture that is written but cannot be listed is not called busy", async () => {
    await open(150);
    vi.spyOn(console, "error").mockImplementation(() => {});
    other.db.exec("BEGIN IMMEDIATE");
    const res = await send("POST", `/api/pages/${page.id}/recapture`);
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain("reindex");
    other.db.exec("ROLLBACK");
  });
});

it("a page and its versions come from one read, though another process deletes a version between them", async () => {
  await open(150);
  const { page: newer } = await other.importHtml(html("The shelf in June."), { url: PAGE_URL, savedAt: new Date("2026-06-01T00:00:00Z") });
  const prepare = lib.db.prepare.bind(lib.db);
  let deleted = false;
  vi.spyOn(lib.db, "prepare").mockImplementation((sql: string) => {
    if (!deleted && sql.includes("WHERE url_key = ?")) {
      deleted = true;
      const rival = openLibrary(lib.root, { busyTimeoutMs: 0, settleOnOpen: false });
      try {
        rival.remove(newer.id);
      } catch (err) {
        expect(isBusy(err)).toBe(true);
      } finally {
        rival.close();
      }
    }
    return prepare(sql);
  });
  const res = (await (await get(`/api/pages/${page.id}`)).json()) as { page: PageRecord; versions: VersionRef[] };
  expect(deleted).toBe(true);
  expect(res.versions).toHaveLength(res.page.versions);
});
