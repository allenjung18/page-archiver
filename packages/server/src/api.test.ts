import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importHtml, RefusedUrlError, STOPPED } from "@page-archiver/core";
import { AlreadySavedError, IndexVersionError, LibraryError, openLibrary, SCHEMA_VERSION, type Library, type LibraryErrorKind, type PageRecord } from "@page-archiver/library";
import { createApp, segments, UI_CSP, type Hit } from "./api.ts";
import { startServer, type RunningServer } from "./index.ts";

const EXACT_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src data:; media-src data:; frame-src about:; form-action 'none'; base-uri 'none'; sandbox allow-scripts";
const EXACT_UI_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const TOKEN = "0123456789abcdef0123456789abcdef";
const HOST = "127.0.0.1:47999";
const ORIGIN = `http://${HOST}`;

function save(opts: { url: string; title: string; body: string; savedAt: string }): string {
  return `<!DOCTYPE html><html lang="en"><!--
 Page saved with SingleFile
 url: ${opts.url}
 saved date: ${opts.savedAt}
--><head><meta charset="utf-8"><title>${opts.title}</title></head>
<body><article><h1>${opts.title}</h1><p>${opts.body}</p><p>The rest of the article is ordinary prose about the weather, the tides and the harbour, long enough that a reader view finds it worth keeping as the main text.</p></article></body></html>`;
}

const ARTICLES = [
  { url: "https://gazette.example/tides", title: "Tides of the Inner Basin", body: "The basin floods twice a day and the quayside cafés move their chairs.", savedAt: "2026-03-12T10:00:00Z" },
  { url: "https://blog.example/kelp", title: "Kelp in Winter", body: "Holdfasts grip the rock; the zanzibarite shelf is where the urchins gather.", savedAt: "2026-05-01T08:30:00Z" },
];

let tmp: string;
let lib: Library;
let app: ReturnType<typeof createApp>;
let uiDir: string;
const captured: string[] = [];
const refusedServers: unknown[] = [];
const keptOnSignal: unknown[] = [];

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "pa-server-"));
  lib = openLibrary(join(tmp, "lib"), {
    capture: async (url, opts) => {
      captured.push(url);
      refusedServers.push((opts as { server?: unknown } | undefined)?.server);
      keptOnSignal.push(opts?.keepOnSignal);
      const archive = await importHtml(save({ ...ARTICLES[1]!, body: "The zanzibarite shelf, captured again.", savedAt: "2026-10-01T00:00:00Z" }), { url, versionOf: opts?.versionOf, tags: opts?.tags });
      return { ...archive, warnings: ["https://img.example/a.png: HTTP 404", "https://img.example/b.png: HTTP 404"] };
    },
  });
  for (const [i, a] of ARTICLES.entries()) {
    const f = join(tmp, `a${i}.html`);
    writeFileSync(f, save(a));
    await lib.importFile(f, { tags: i === 0 ? ["sea", "news"] : ["sea"] });
  }
  uiDir = join(tmp, "ui");
  mkdirSync(join(uiDir, "assets"), { recursive: true });
  writeFileSync(join(uiDir, "index.html"), '<!doctype html><head><meta name="pa-token" content=""><script type="module" src="/assets/app.js"></script></head>');
  writeFileSync(join(uiDir, "assets", "app.js"), "console.log('ui');");
  writeFileSync(join(tmp, "secret.js"), "secret");
  captured.length = 0;
  refusedServers.length = 0;
  keptOnSignal.length = 0;
  app = createApp({ library: lib, token: TOKEN, hosts: new Set([HOST]), uiDir });
});

afterEach(() => {
  vi.restoreAllMocks();
  lib.close();
  rmSync(tmp, { recursive: true, force: true });
});

const get = (path: string, init?: RequestInit) => app.request(`${ORIGIN}${path}`, init);
const write = (method: string, path: string, body?: unknown, token: string | null = TOKEN) =>
  app.request(`${ORIGIN}${path}`, {
    method,
    headers: { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const tides = () => lib.list().find((p) => p.title.startsWith("Tides"))!;

describe("reading the library", () => {
  it("lists pages with the library's filters", async () => {
    expect(((await (await get("/api/pages")).json()) as PageRecord[]).map((p) => p.title)).toEqual(["Kelp in Winter", "Tides of the Inner Basin"]);
    expect(((await (await get("/api/pages?tag=news")).json()) as PageRecord[]).map((p) => p.title)).toEqual(["Tides of the Inner Basin"]);
    expect(((await (await get("/api/pages?since=2026-04-01")).json()) as PageRecord[]).map((p) => p.title)).toEqual(["Kelp in Winter"]);
    expect(((await (await get("/api/pages?site=gazette.example")).json()) as PageRecord[]).map((p) => p.title)).toEqual(["Tides of the Inner Basin"]);
    expect((await get("/api/pages?since=yesterday")).status).toBe(400);
    for (const limit of ["0", "100000000000000000000"]) expect((await get(`/api/pages?limit=${limit}`)).status, limit).toBe(400);
  });

  it("shows every version when asked, stops at the limit, and takes several tags", async () => {
    await write("POST", `/api/pages/${lib.search("zanzibarite")[0]!.id}/recapture`);
    const listed = async (query: string) => ((await (await get(`/api/pages?${query}`)).json()) as PageRecord[]).map((p) => `${p.title} v${p.version}`);
    expect(await listed("")).toEqual(["Kelp in Winter v2", "Tides of the Inner Basin v1"]);
    expect(await listed("all=1")).toEqual(["Kelp in Winter v2", "Kelp in Winter v1", "Tides of the Inner Basin v1"]);
    expect(await listed("limit=1")).toEqual(["Kelp in Winter v2"]);
    expect(await listed("tag=sea&tag=news")).toEqual(["Tides of the Inner Basin v1"]);
  });

  it("searches, with the snippet's hits as marked segments", async () => {
    const hits = (await (await get("/api/search?q=zanzibarite")).json()) as Hit[];
    expect(hits.map((h) => h.title)).toEqual(["Kelp in Winter"]);
    expect(hits[0]!.snippet.filter((s) => s.hit).map((s) => s.text)).toEqual(["zanzibarite"]);
    expect(hits[0]!.snippet.map((s) => s.text).join("")).toContain("the zanzibarite shelf");
    expect((await (await get("/api/search?q=zanzibarite&tag=news")).json()) as Hit[]).toEqual([]);
    expect((await get("/api/search?q=")).status).toBe(400);
    const nul = await get("/api/search?q=kelp%00bed");
    expect(nul.status).toBe(400);
    expect(await nul.json()).toEqual({ error: "a search cannot contain a NUL character" });
  });

  it("marks the match, not the words around it, in a page whose text holds an icon font's glyph", async () => {
    const html = save({ url: "https://icons.example/p", title: "Icon Page", body: '<i class="material-icons">\uE000</i> warning before the plumbago and after it \uE001 too', savedAt: "2026-09-01T00:00:00Z" });
    await lib.importHtml(html);
    const hits = (await (await get("/api/search?q=plumbago")).json()) as Hit[];
    expect(hits.map((h) => h.title)).toEqual(["Icon Page"]);
    expect(hits[0]!.snippet.filter((s) => s.hit).map((s) => s.text), "the marked runs").toEqual(["plumbago"]);
  });

  it("names the sites and tags to filter by", async () => {
    expect(await (await get("/api/facets")).json()).toEqual({
      sites: [
        { name: "blog.example", count: 1 },
        { name: "gazette.example", count: 1 },
      ],
      tags: [
        { name: "sea", count: 2 },
        { name: "news", count: 1 },
      ],
    });
  });

  it("returns one page and its versions; an unknown id is a 404", async () => {
    const p = tides();
    const res = (await (await get(`/api/pages/${p.id}`)).json()) as { page: PageRecord; versions: unknown[] };
    expect(res.page.id).toBe(p.id);
    expect(res.versions).toHaveLength(1);
    expect((await get("/api/pages/zzzzzzzzzzzz")).status).toBe(404);
    expect((await get("/api/pages/..")).status).toBe(404);
  });
});

describe("the archive route", () => {
  it("serves the archive and the reader copy under exactly the archive CSP", async () => {
    const p = tides();
    for (const [view, file] of [["original", "archive.html"], ["reader", "reader.html"]] as const) {
      const res = await get(`/archive/${p.id}/${view}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toBe(EXACT_CSP);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe(readFileSync(lib.pathOf(p, file), "utf8"));
    }
    const head = await get(`/archive/${p.id}/original`, { method: "HEAD" });
    expect(head.headers.get("content-security-policy")).toBe(EXACT_CSP);
    expect(await head.text()).toBe("");
  });

  it("serves nothing else from the folder, and 404s what is not there", async () => {
    const p = tides();
    expect((await get(`/archive/${p.id}/meta.json`)).status).toBe(404);
    expect((await get(`/archive/${p.id}/..%2fmeta.json`)).status).toBe(404);
    expect((await get("/archive/zzzzzzzzzzzz/original")).status).toBe(404);
    rmSync(lib.pathOf(p, "reader.html"));
    expect((await get(`/archive/${p.id}/reader`)).status).toBe(404);
  });

  it("does not call a copy missing when it is there but cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p = tides();
    rmSync(lib.pathOf(p, "reader.html"));
    mkdirSync(lib.pathOf(p, "reader.html"));
    expect((await get(`/archive/${p.id}/reader`)).status).toBe(500);
  });
});

describe("writes", () => {
  it("need the token", async () => {
    const p = tides();
    for (const token of [null, "", "wrong", TOKEN.slice(0, -1), `${TOKEN}0`]) {
      expect((await write("DELETE", `/api/pages/${p.id}`, undefined, token)).status, String(token)).toBe(401);
      expect((await write("POST", `/api/pages/${p.id}/tags`, { add: ["x"] }, token)).status).toBe(401);
      expect((await write("POST", `/api/pages/${p.id}/recapture`, undefined, token)).status).toBe(401);
      expect((await write("POST", "/api/save", { url: "https://a.example/" }, token)).status).toBe(401);
    }
    expect(lib.get(p.id).tags).toEqual(["sea", "news"]);
    expect(captured).toEqual([]);
  });

  it("delete removes the capture's folder and its index entry", async () => {
    const p = tides();
    const folder = lib.pathOf(p, "");
    const res = await write("DELETE", `/api/pages/${p.id}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: p.id });
    expect(existsSync(folder)).toBe(false);
    expect(readdirSync(lib.root).filter((n) => n.startsWith(".delet"))).toEqual([]);
    expect(lib.list().map((x) => x.title)).toEqual(["Kelp in Winter"]);
    expect((await write("DELETE", `/api/pages/${p.id}`)).status).toBe(404);
  });

  it("delete needs the whole id, not the start of one", async () => {
    const p = tides();
    const res = await write("DELETE", `/api/pages/${p.id.slice(0, 11)}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `a delete needs the page's whole id: ${p.id.slice(0, 11)}` });
    expect(lib.list()).toHaveLength(2);
    expect(existsSync(lib.pathOf(p))).toBe(true);
  });

  it("tags adds and removes, and checks its body", async () => {
    const p = tides();
    const res = await write("POST", `/api/pages/${p.id}/tags`, { add: ["harbour"], remove: ["news"] });
    expect(((await res.json()) as PageRecord).tags).toEqual(["sea", "harbour"]);
    expect((await write("POST", `/api/pages/${p.id}/tags`, { add: "x" })).status).toBe(400);
    expect((await write("POST", `/api/pages/${p.id}/tags`, [])).status).toBe(400);
  });

  it("re-capture saves the page's URL again as its next version", async () => {
    const kelp = lib.search("zanzibarite")[0]!;
    const res = await write("POST", `/api/pages/${kelp.id}/recapture`);
    expect(res.status).toBe(201);
    const { page, warnings } = (await res.json()) as { page: PageRecord; warnings: string[] };
    expect(captured).toEqual([kelp.url]);
    expect(warnings).toEqual(["2 resources could not be loaded, set aside"]);
    expect(page).toMatchObject({ url: kelp.url, version: 2, versions: 2, versionOf: kelp.id, tags: ["sea"] });
  });

  describe("re-captures a page whose url has a login inside it", () => {
    const NESTED = "https://archive.example/2026/https://reader:s3cret@blog.example/kelp";
    const LISTED = "https://archive.example/2026/https://blog.example/kelp";
    let kelp: PageRecord;

    beforeEach(() => {
      kelp = lib.search("zanzibarite")[0]!;
      const path = lib.pathOf(kelp, "meta.json");
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), url: NESTED }));
      lib.reindex();
    });

    it("from the address it was saved from, as its next version, and answers without the login", async () => {
      const res = await write("POST", `/api/pages/${kelp.id}/recapture`);
      expect(captured).toEqual([NESTED]);
      const { page, warnings } = (await res.json()) as { page: PageRecord; warnings: string[] };
      expect(page).toMatchObject({ url: LISTED, version: 2, versionOf: kelp.id });
      expect(warnings).toEqual(["2 resources could not be loaded, set aside"]);
    });

    it.each([
      ["cannot be read", "{ not json"],
      ["has another address", JSON.stringify({ id: "PAGE", url: "https://else.example/", title: "Kelp in Winter", capturedAt: "2026-05-01T08:30:00Z" })],
      ["names another page", JSON.stringify({ id: "zzzzzzzzzzzz", url: NESTED, title: "Else", capturedAt: "2026-05-01T08:30:00Z" })],
    ])("from the listed address, with a warning, when its meta.json %s", async (_, text) => {
      writeFileSync(lib.pathOf(kelp, "meta.json"), text.replace("PAGE", kelp.id));
      const res = await write("POST", `/api/pages/${kelp.id}/recapture`);
      expect(res.status).toBe(201);
      expect(captured).toEqual([LISTED]);
      expect(((await res.json()) as { warnings: string[] }).warnings).toContain("fetched from the address in the list, which has no login inside it: the meta.json of the version before this one cannot be read, names another page or has another address");
    });
  });

  it("answers 409 with the listed page's id when a capture is the same as one in the library", async () => {
    const url = "https://new.example/page";
    const { page } = (await (await write("POST", "/api/save", { url })).json()) as { page: PageRecord };
    for (const again of [await write("POST", "/api/save", { url }), await write("POST", `/api/pages/${page.id}/recapture`)]) {
      expect(again.status).toBe(409);
      expect(await again.json()).toEqual({ error: `already in the library as ${page.id}` });
    }
  });

  it("save captures an http(s) URL and refuses anything else", async () => {
    const res = await write("POST", "/api/save", { url: "https://new.example/page", tags: ["new"] });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { page: PageRecord }).page).toMatchObject({ url: "https://new.example/page", version: 1, tags: ["new"] });
    for (const body of [{ url: "file:///etc/passwd" }, { url: "javascript:alert(1)" }, { url: 3 }, {}, { url: "https://a.example/", tags: "x" }]) {
      expect((await write("POST", "/api/save", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(captured).toEqual(["https://new.example/page"]);
  });

  it("save refuses a URL that carries a user name or a password, without repeating it", async () => {
    for (const url of ["https://bob:s3cret@new.example/page", "https://s3cret@new.example/page", "https://:s3cret@new.example/page", "ftp://bob:s3cret@new.example/page", "https://bob:s3cret@new.example:99999/", `http://bob:s3cret@${HOST}/`]) {
      for (const html of [undefined, save({ ...ARTICLES[1]!, url: "https://new.example/page" })]) {
        const res = await write("POST", "/api/save", { url, html });
        expect(res.status, url).toBe(400);
        expect(await res.text()).not.toContain("s3cret");
      }
    }
    const page = await lib.add(importHtml(save({ ...ARTICLES[1]!, url: "https://old.example/" })));
    lib.db.prepare("UPDATE pages SET url = ? WHERE id = ?").run("https://bob:s3cret@old.example/", page.id);
    const again = await write("POST", `/api/pages/${page.id}/recapture`);
    expect(again.status).toBe(400);
    expect(await again.text()).not.toContain("s3cret");
    expect(captured).toEqual([]);
    expect(lib.list()).toHaveLength(3);
  });

  it("save and re-capture refuse this server's own pages, which carry its token", async () => {
    for (const url of [`${ORIGIN}/`, `${ORIGIN}/api/pages`, "http://localhost:47999/"]) {
      for (const html of [undefined, save({ ...ARTICLES[1]!, url })]) expect((await write("POST", "/api/save", { url, html })).status, url).toBe(400);
    }
    const { page } = await lib.importHtml(save({ ...ARTICLES[1]!, url: `${ORIGIN}/` }));
    expect((await write("POST", `/api/pages/${page.id}/recapture`)).status).toBe(400);
    expect(captured).toEqual([]);
    expect((await write("POST", "/api/save", { url: "http://127.0.0.1:4000/" })).status, "another server on this machine").toBe(201);
  });

  it("save and re-capture answer 400 with the reason when the capture refuses where the page ended", async () => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(lib, "save").mockRejectedValue(new RefusedUrlError("the page ends elsewhere"));
    for (const res of [await write("POST", "/api/save", { url: "https://new.example/" }), await write("POST", `/api/pages/${tides().id}/recapture`)]) {
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "the page ends elsewhere" });
    }
    expect(printed).not.toHaveBeenCalled();
  });

  it("save and re-capture tell the capture this server's own address, which a page may not have fetched", async () => {
    const kelp = lib.search("zanzibarite")[0]!;
    expect((await write("POST", "/api/save", { url: "https://new.example/page" })).status).toBe(201);
    expect((await write("POST", `/api/pages/${kelp.id}/recapture`)).status).toBe(201);
    expect(refusedServers, "the capture's server option, for each capture").toEqual([`${ORIGIN}/`, `${ORIGIN}/`]);
    expect(keptOnSignal, "a stop signal leaves the browser to the server, for each capture").toEqual([true, true]);
  });
});

describe("an error the server did not expect", () => {
  const SECRET_PATH = "/home/someone/archive/index.db";
  const FIXED = "something went wrong in the server: the error is in the output of pa serve";
  const CASES = [
    { name: "a file error", message: `EACCES: permission denied, open '${SECRET_PATH}'`, answer: FIXED },
    { name: "a page that cannot be reached", message: `page.goto: net::ERR_CONNECTION_REFUSED at https://new.example/\n  - log in ${SECRET_PATH}`, answer: "the page could not be loaded: ERR_CONNECTION_REFUSED" },
    { name: "a page whose error code has a digit", message: "page.goto: net::ERR_HTTP2_PROTOCOL_ERROR at https://new.example/", answer: "the page could not be loaded: ERR_HTTP2_PROTOCOL_ERROR" },
    { name: "a page that is too slow, at a URL that names a code", message: 'page.goto: Timeout 60000ms exceeded.\nCall log:\n  - navigating to "https://new.example/?q=page.goto: net::ERR_FAKE"', answer: "the page could not be loaded: Timeout 60000ms exceeded" },
    { name: "a page that stopped answering", message: STOPPED, answer: STOPPED },
    { name: "a URL that starts a download", message: "page.goto: Download is starting\nCall log:", answer: "the page could not be loaded: Download is starting" },
    { name: "a step after the page load that is too slow", message: "page.screenshot: Timeout 30000ms exceeded.", answer: FIXED },
    { name: "a file whose name holds a code", message: `ENOENT: no such file, open '${SECRET_PATH}/page.goto: net::ERR_FAKE'`, answer: FIXED },
  ];

  it.each(CASES)("answers 500 with a fixed message and prints the real one: $name", async ({ message, answer }) => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const err = new Error(message);
    vi.spyOn(lib, "save").mockRejectedValue(err);
    const res = await write("POST", "/api/save", { url: "https://new.example/" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: answer });
    expect(printed.mock.calls).toEqual([[inspect(err)]]);
  });

  it("answers 409 without the reason a tag could not be added, and prints it", async () => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const err = new AlreadySavedError("abc123def456", new Error(`EACCES: permission denied, open '${SECRET_PATH}'`));
    vi.spyOn(lib, "save").mockRejectedValue(err);
    const res = await write("POST", "/api/save", { url: "https://new.example/", tags: ["x"] });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "already in the library as abc123def456; tagging it failed: the error is in the output of pa serve" });
    expect(printed.mock.calls).toEqual([[inspect(err)]]);
  });
});

it("prints a request error with its stack and cause, and no control character", async () => {
  const printed = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(lib, "save").mockRejectedValue(new Error("Call log:\n\u001b[2m  - \u0007waiting\u001b[22m", { cause: new Error("gone\u009b2J") }));
  expect((await write("POST", "/api/save", { url: "https://new.example/" })).status).toBe(500);
  const output = printed.mock.calls.flat().join("");
  expect(output).toMatch(/^Error: Call log:\n {2}- {2}waiting\n +at /);
  expect(output).toMatch(/\[cause\]: Error: gone/);
  expect(output.replaceAll("\n", "")).not.toMatch(/\p{Cc}/u);
});

describe("an error that leaves something to do", () => {
  const SECRET = "2026/05/secret-title-abc123def456";
  const NAMED = "the output of pa serve names the folder";
  const CASES: Record<LibraryErrorKind, { status: number; answer: string }> = {
    "saved-unlisted": { status: 500, answer: "the page is saved, but not in the list yet: run pa reindex to add it" },
    "save-gone": { status: 409, answer: "the page was not saved: its folder was removed during the save, as another process deleted it or the page is in the library already; if it is not in the list, save it again" },
    "save-unerased": { status: 500, answer: `the page was not saved, and part of it is left in the library: move that folder out of the library, then save the page again (${NAMED})` },
    "save-unreached": { status: 409, answer: "the page was not saved: the folder for it cannot be reached; connect its disk, or put right what the output of pa serve says, then save the page again" },
    "save-tags-unlisted": { status: 409, answer: "the page was not saved, as it is in the library already; its tags are saved there, but not in the list yet: run pa reindex to show them" },
    "save-untagged": { status: 409, answer: "the page was not saved, as it is in the library already, and its tags were not added to the page there: do what the output of pa serve says, then add them to that page" },
    "tags-unlisted": { status: 500, answer: "the tag change is saved, but not in the list yet: run pa reindex to show it" },
    "tag-refused": { status: 409, answer: "the page was not tagged: the list has the wrong folder for it; run pa reindex, then tag the page again" },
    "tag-unreadable": { status: 409, answer: "the page was not tagged: its folder is gone or cannot be read; run pa reindex, which names a folder it cannot read, for you to repair, and drops the page from the list if its folder is gone" },
    "page-misplaced": { status: 409, answer: "the page cannot be opened: the list has the wrong folder for it; run pa reindex, which names a folder it cannot read, for you to repair, then open the page again" },
    "delete-unreadable": { status: 409, answer: `the page was not deleted: a folder that may hold it cannot be read; repair that folder or move it out of the library, then delete the page again (${NAMED})` },
    "delete-saving": { status: 409, answer: `the page was not deleted: a folder that may hold it is still being saved; delete the page again when that save ends; if no save is running, repair that folder or move it out of the library first (${NAMED})` },
    "delete-many": { status: 409, answer: "the page was not deleted: more than one folder holds it; move all but one out of the library, then delete the page again (the output of pa serve names the folders)" },
    "delete-elsewhere": { status: 409, answer: "the page was not deleted: its folder is on another disk or in another library; do what the output of pa serve says, then delete the page again" },
    "delete-mislabelled": { status: 409, answer: "the page was not deleted: a folder left by an earlier delete holds a different page than its name says; move it as the output of pa serve says, delete the page again, then run pa reindex" },
    "delete-unmoved": { status: 409, answer: "the page was not deleted: its folder cannot be moved; put right what the output of pa serve says, then delete the page again" },
    "delete-undone": { status: 500, answer: "the page was not deleted, but the delete stopped partway: run pa reindex to put the page back, then delete it again" },
    "delete-unfinished": { status: 500, answer: "the page left the list, but its files are not erased: run pa reindex, and if the page is in the list again, delete it again" },
    "delete-unerased": { status: 500, answer: "the page is deleted, but some of its files are not erased: run pa reindex to erase them" },
  };
  const kinds = Object.entries(CASES).map(([kind, expected]) => ({ kind: kind as LibraryErrorKind, ...expected }));

  it.each(kinds)("says what to do, and prints the folder: $kind", async ({ kind, status, answer }) => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const err = new LibraryError(kind, `${SECRET} (EACCES: permission denied)`);
    vi.spyOn(lib, "save").mockRejectedValue(err);
    const res = await write("POST", "/api/save", { url: "https://new.example/" });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: answer });
    expect(printed.mock.calls).toEqual([[inspect(err)]]);
  });

  const UNLISTED = "the page is saved, but not in the list yet, as its folder cannot be reached; connect its disk, or put right what the output of pa serve says";

  it.each<[LibraryErrorKind, number, string, Error?]>([
    ["saved-unlisted", 500, `${UNLISTED}: run pa reindex after that to add it`],
    ["saved-unlisted", 500, `${UNLISTED}: the index is newer: update pa`, new IndexVersionError("the index is newer: update pa")],
    ["save-gone", 409, "another process settled the save, so the page is in the list, or was deleted, or was in the library already, and its folder cannot be reached now; connect its disk, or put right what the output of pa serve says, then look in the list"],
    ["save-unerased", 500, `the page was not saved, as its folder cannot be reached, and part of it may be left there: connect its disk, or put right what the output of pa serve says, move that folder out of the library, then save the page again (${NAMED})`],
  ])("asks for the disk when a save failed over one that is away: %s", async (kind, status, answer, cause) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(lib, "save").mockRejectedValue(new LibraryError(kind, SECRET, { cause, isAway: true }));
    const res = await write("POST", "/api/save", { url: "https://new.example/" });
    expect([res.status, await res.json()]).toEqual([status, { error: answer }]);
  });

  it("says that the tags given with a page saved already are saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(lib, "save").mockRejectedValue(new AlreadySavedError("abc123def456", new LibraryError("tags-unlisted", SECRET)));
    const res = await write("POST", "/api/save", { url: "https://new.example/", tags: ["x"] });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: `already in the library as abc123def456; ${CASES["tags-unlisted"].answer}` });
  });

  it.each<[LibraryErrorKind, string, string?]>([
    ["saved-unlisted", "the page is saved, but not in the list yet"],
    ["tags-unlisted", "the tag change is saved, but not in the list yet"],
    ["delete-undone", "the page was not deleted, but the delete stopped partway"],
    ["delete-unfinished", "the page left the list, but its files are not erased", "; if the page is in the list again after that, delete it again"],
  ])("gives the reason, not a reindex that is refused too, when the index is of another version: %s", async (kind, happened, after = "") => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const err = new LibraryError(kind, SECRET, { cause: new IndexVersionError("the index is newer: update pa") });
    const save = vi.spyOn(lib, "save").mockRejectedValue(err);
    const answer = `${happened}: the index is newer: update pa${after}`;
    const res = await write("POST", "/api/save", { url: "https://new.example/" });
    expect([res.status, await res.json()]).toEqual([500, { error: answer }]);
    expect(printed.mock.calls).toEqual([[inspect(err)]]);
    save.mockRejectedValue(new AlreadySavedError("abc123def456", err));
    const again = await write("POST", "/api/save", { url: "https://new.example/", tags: ["x"] });
    expect([again.status, await again.json()]).toEqual([409, { error: `already in the library as abc123def456; ${answer}` }]);
  });

  it.each(["original", "reader"])("answers a page whose folder in the list lies outside the library, and prints the folder: %s", async (view) => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const { id } = tides();
    lib.db.prepare("UPDATE pages SET dir = '../outside' WHERE id = ?").run(id);
    const res = await get(`/archive/${id}/${view}`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: CASES["page-misplaced"].answer });
    expect(String(printed.mock.calls[0]![0])).toContain("../outside is not a page's folder in this library");
  });

  it.each(["original", "reader"])("never serves another page whose folder the list names, and prints both ids: %s", async (view) => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const { id } = tides();
    const other = lib.list().find((p) => p.id !== id)!;
    lib.db.prepare("UPDATE pages SET dir = ? WHERE id = ?").run(other.dir, id);
    const res = await get(`/archive/${id}/${view}`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: CASES["page-misplaced"].answer });
    expect(String(printed.mock.calls[0]![0])).toContain(`${other.dir} holds page ${other.id}, not ${id}`);
  });

  it("answers a delete the library refuses, and keeps the page", async () => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const page = tides();
    writeFileSync(lib.pathOf(page, "meta.json"), "{ not json");
    const res = await write("DELETE", `/api/pages/${page.id}`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: CASES["delete-unreadable"].answer });
    expect(String(printed.mock.calls[0]![0])).toContain(page.dir);
    expect(existsSync(lib.pathOf(page))).toBe(true);
  });

  it("answers a delete of a page in a folder linked to a disk that is away, and prints the link", async () => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const page = tides();
    fs.renameSync(join(lib.root, "2026"), join(tmp, "away"));
    fs.symlinkSync(join(tmp, "disk"), join(lib.root, "2026"));
    const res = await write("DELETE", `/api/pages/${page.id}`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: CASES["delete-unreadable"].answer });
    expect(String(printed.mock.calls[0]![0])).toContain("2026 is a link to a folder that is not there");
    expect(tides().id).toBe(page.id);
  });

  it("answers a delete of a page that a link takes from another library, which keeps it", async () => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const page = tides();
    const other = openLibrary(join(tmp, "other"));
    fs.renameSync(join(lib.root, "2026"), join(other.root, "2026"));
    fs.symlinkSync(join(other.root, "2026"), join(lib.root, "2026"));
    other.close();
    const res = await write("DELETE", `/api/pages/${page.id}`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: CASES["delete-elsewhere"].answer });
    expect(String(printed.mock.calls[0]![0])).toContain(`${page.dir} is in another library, through a link`);
    expect(existsSync(join(other.root, page.dir, "meta.json"))).toBe(true);
  });

  it("answers a tag for a page whose folder cannot be read, and prints the folder", async () => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const page = tides();
    writeFileSync(lib.pathOf(page, "meta.json"), "{ not json");
    const res = await write("POST", `/api/pages/${page.id}/tags`, { add: ["x"] });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: CASES["tag-unreadable"].answer });
    const output = String(printed.mock.calls[0]![0]);
    expect(output).toContain(page.dir);
    expect(output).toContain("meta.json is not valid JSON");
  });
});

const members = () => importHtml(save({ url: "https://members.example/notes", title: "Members' Notes", body: "Only for those signed in.", savedAt: "2026-10-20T07:00:00Z" }), { reader: false });

describe("an index made by a newer version of pa", () => {
  const REFUSED = "library.db was made by a newer version of pa: update this one, and start pa serve again if it runs; to stay with this version, move library.db out of the library and run pa reindex";
  const ROUTES: Record<string, (id: string) => Response | Promise<Response>> = {
    "the list": () => get("/api/pages"),
    "a search": () => get("/api/search?q=kelp"),
    "the filters": () => get("/api/facets"),
    "a page": (id) => get(`/api/pages/${id}`),
    "an archive": (id) => get(`/archive/${id}/original`),
    "a tag": (id) => write("POST", `/api/pages/${id}/tags`, { add: ["x"] }),
    "a delete": (id) => write("DELETE", `/api/pages/${id}`),
    "a save": () => write("POST", "/api/save", { url: "https://new.example/" }),
    "a re-capture": (id) => write("POST", `/api/pages/${id}/recapture`),
  };

  it.each(Object.entries(ROUTES))("is refused with the reason and what to do: %s", async (_, ask) => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const { id } = tides();
    lib.db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    const res = await ask(id);
    expect([res.status, await res.json()]).toEqual([409, { error: REFUSED }]);
    expect(printed).not.toHaveBeenCalled();
  });

  it("gives the reason when the tags of a page saved already cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(lib, "save").mockRejectedValue(new AlreadySavedError("abc123def456", new IndexVersionError(REFUSED)));
    const res = await write("POST", "/api/save", { url: "https://new.example/", tags: ["x"] });
    expect([res.status, await res.json()]).toEqual([409, { error: `already in the library as abc123def456; tagging it failed: ${REFUSED}` }]);
  });
});

describe("a save whose marks cannot be erased", () => {
  it.each([
    ["a page to capture", () => write("POST", "/api/save", { url: "https://new.example/" })],
    ["a page the browser sends", () => write("POST", "/api/save", { url: "https://members.example/notes", html: members().html })],
    ["a re-capture", () => write("POST", `/api/pages/${tides().id}/recapture`)],
  ])("answers 201 with the page and a warning that it is in the list: %s", async (_, send) => {
    const real = fs.rmSync;
    vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
      if (/\.saving-\w+-\d+$/.test(String(path))) throw new Error(`EACCES: permission denied, unlink '${String(path)}'`);
      real(path, options);
    });
    syncBuiltinESMExports();
    const res = await send();
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    expect(res.status).toBe(201);
    const { page, warnings } = (await res.json()) as { page: PageRecord; warnings: string[] };
    expect(lib.list().map((p) => p.id)).toContain(page.id);
    expect(warnings.at(-1)).toMatch(/^the page is saved and in the list, but \.saving-\S+ .*could not be erased \(EACCES: permission denied\): once that is put right, pa reindex erases what is left \(stop pa serve first, if it runs\)$/);
  });
});

describe("save with the archive's html (the Chrome extension)", () => {
  const made = members;

  it("adds it without capturing, sanitized again, and refuses the same bytes twice", async () => {
    const html = made().html.replace("</body>", '<script>steal()</script><img src="x" onerror="steal()"></body>');
    const res = await write("POST", "/api/save", { url: "https://members.example/notes", html, tags: ["ext"] });
    expect(res.status).toBe(201);
    const { page, warnings } = (await res.json()) as { page: PageRecord; warnings: string[] };
    expect(page).toMatchObject({ url: "https://members.example/notes", capturedAt: "2026-10-20T07:00:00.000Z", tags: ["ext"], version: 1 });
    expect(warnings.at(-1)).toMatch(/removed 1 script elements and 1 script attributes/);
    expect(captured).toEqual([]);
    const stored = readFileSync(lib.pathOf(lib.get(page.id)), "utf8");
    expect(stored).toContain("Only for those signed in.");
    expect(stored).not.toMatch(/<script|onerror|steal/);
    const again = await write("POST", "/api/save", { url: "https://members.example/notes", html });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: `already in the library as ${page.id}` });
  });

  it("says why it refuses markup that never reads the same twice, and lists nothing", async () => {
    const nested = `${"<math><mtext><table><mglyph><style></math>".repeat(20)}<img src onerror="x()">${"</style></mglyph></table></mtext></math>".repeat(20)}`;
    const res = await write("POST", "/api/save", { url: "https://members.example/unsettled", html: nested });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/^refused: the HTML reads differently each time it is parsed/);
    expect(lib.list().map((p) => p.url)).not.toContain("https://members.example/unsettled");
  });

  it("refuses a hand-saved page of the server, by the reason, and writes nothing", async () => {
    const before = readdirSync(tmp, { recursive: true }).sort();
    const html = `<!doctype html><title>Library</title><meta name="pa-token" content="${TOKEN}"><p>x`;
    const res = await write("POST", "/api/save", { url: "https://members.example/ui", html });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "the file holds a page of the page-archiver server, which carries the write token: it is not saved" });
    expect(readdirSync(tmp, { recursive: true }).sort()).toEqual(before);
  });

  it("needs the token, a URL and html that is text", async () => {
    const html = made().html;
    expect((await write("POST", "/api/save", { url: "https://members.example/notes", html }, "wrong")).status).toBe(401);
    for (const body of [{ html }, { url: "file:///x", html }, { url: "https://a.example/", html: "" }, { url: "https://a.example/", html: "  " }, { url: "https://a.example/", html: 3 }, { url: "https://a.example/", html: null }]) {
      expect((await write("POST", "/api/save", body)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
    expect(lib.list().map((p) => p.url)).not.toContain("https://members.example/notes");
    expect(captured).toEqual([]);
  });
});

describe("the host check", () => {
  it("refuses a request naming another host (a DNS name rebound to 127.0.0.1)", async () => {
    expect((await app.request("http://evil.example:47999/api/pages")).status).toBe(403);
    expect((await app.request("http://127.0.0.1:1/api/pages")).status).toBe(403);
    expect((await app.request(`${ORIGIN}/api/pages`, { headers: { host: "evil.example:47999" } })).status).toBe(403);
    const rebound = await app.request(`${ORIGIN}/api/pages`, { headers: { host: "127.0.0.1.nip.io:47999" } });
    expect(rebound.status).toBe(403);
    expect(await rebound.json()).toEqual({ error: `not this server's host: 127.0.0.1.nip.io:47999; open ${ORIGIN}/` });
    const ui = await app.request(`${ORIGIN}/`, { headers: { host: "127.0.0.1.nip.io:47999" } });
    expect(ui.status).toBe(403);
    expect(await ui.text()).not.toContain(TOKEN);
  });

  it("answers a request naming its own address", async () => {
    expect((await app.request(`${ORIGIN}/api/pages`, { headers: { host: HOST } })).status).toBe(200);
  });

  it.each([
    ["127.0.0.1", 200],
    ["127.0.0.1:80", 200],
    ["127.0.0.1:8080", 403],
    ["evil.example", 403],
    ["evil.example:80", 403],
  ])("on port 80, answers a request to %s with %i", async (host, status) => {
    const onPort80 = createApp({ library: lib, token: TOKEN, hosts: new Set(["127.0.0.1:80"]), uiDir });
    expect((await onPort80.request("http://127.0.0.1/api/pages", { headers: { host } })).status).toBe(status);
    expect((await onPort80.request(`http://${host}/api/pages`)).status).toBe(status);
  });
});

describe("the UI", () => {
  it("writes the token into the page and serves it under its own CSP", async () => {
    const res = await get("/");
    expect(res.headers.get("content-security-policy")).toBe(UI_CSP);
    expect(res.headers.get("content-security-policy"), "the UI's policy, byte for byte").toBe(EXACT_UI_CSP);
    expect(UI_CSP).not.toMatch(/unsafe/);
    expect(await res.text()).toContain(`<meta name="pa-token" content="${TOKEN}">`);
    expect(res.headers.get("cache-control"), "the page holds the token").toBe("no-store");
    for (const path of ["/", "/assets/app.js"]) {
      const { headers } = await get(path);
      expect(headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(headers.get("referrer-policy"), path).toBe("no-referrer");
    }
    const js = await get("/assets/app.js");
    expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(await js.text()).toBe("console.log('ui');");
    expect((await get("/assets/..%2f..%2fsecret.js")).status).toBe(404);
    expect((await get("/assets/missing.js")).status).toBe(404);
  });

  it("says when the UI is not built", async () => {
    const bare = createApp({ library: lib, token: TOKEN, hosts: new Set([HOST]), uiDir: join(tmp, "nowhere") });
    expect((await bare.request(`${ORIGIN}/`)).status).toBe(503);
  });
});

describe("segments", () => {
  it("splits a marked snippet into plain and hit runs", () => {
    expect(segments("a b c d")).toEqual([
      { text: "a ", hit: false },
      { text: "b", hit: true },
      { text: " c ", hit: false },
      { text: "d", hit: true },
    ]);
    expect(segments("xy")).toEqual([
      { text: "x", hit: true },
      { text: "y", hit: true },
    ]);
  });
});

const REFUSED = [400, 403];
const PORT_CASES = [
  { name: "below 60000", from: 50000, to: 59999, shortForm: [403] },
  { name: "60000 and above", from: 60000, to: 65535, shortForm: REFUSED },
  { name: "any free port (0)", from: 0, to: 0, shortForm: REFUSED },
];

async function startInRange(from: number, to: number): Promise<RunningServer> {
  if (to === 0) return startServer({ library: lib, port: 0, uiDir });
  for (let tries = 0; tries < 20; tries++) {
    const port = from + Math.floor(Math.random() * (to - from + 1));
    try {
      return await startServer({ library: lib, port, uiDir });
    } catch (err) {
      if (!(err instanceof Error) || !err.message.includes("is in use")) throw err;
    }
  }
  throw new Error(`no free port in ${from}-${to}`);
}

describe("startServer", () => {
  it("makes a new token for each start, and refuses a weak one", async () => {
    const tokens: string[] = [];
    for (let i = 0; i < 2; i++) {
      const server = await startServer({ library: lib, port: 0, uiDir });
      tokens.push(server.token);
      await server.close();
    }
    expect(tokens[0]).not.toBe(tokens[1]);
    for (const token of ["abc", "", "g".repeat(48), "0".repeat(31)]) {
      await expect(startServer({ library: lib, port: 0, uiDir, token }), token).rejects.toThrow("the token must be at least 32 hex characters");
    }
  });

  it("refuses a port in use with a message naming --port", async () => {
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const port = (holder.address() as { port: number }).port;
    const path = join(tmp, "inuse-lib");
    try {
      await expect(startServer({ library: path, port, uiDir })).rejects.toThrow(new RegExp(`port ${port} is in use: pass another with --port`));
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  });

  it.each(PORT_CASES)("listens on 127.0.0.1 only, answers its own host, refuses another, and closes: port $name", async ({ from, to, shortForm }) => {
    const server = await startInRange(from, to);
    try {
      if (to !== 0) {
        expect(server.port).toBeGreaterThanOrEqual(from);
        expect(server.port).toBeLessThanOrEqual(to);
      }
      expect(server.url).toBe(`http://127.0.0.1:${server.port}/`);
      expect(server.token).toMatch(/^[0-9a-f]{48}$/);
      const res = await fetch(`${server.url}api/pages`);
      expect(res.status).toBe(200);
      const status = (host: string) =>
        new Promise<number>((resolve, reject) => {
          const req = httpRequest({ host: "127.0.0.1", port: server.port, path: "/api/pages", headers: { host } }, (r) => {
            r.resume();
            resolve(r.statusCode ?? 0);
          });
          req.on("error", reject);
          req.end();
        });
      expect(await status(`127.0.0.1:${server.port}`)).toBe(200);
      expect(await status(`127.0.0.1.nip.io:${server.port}`)).toBe(403);
      expect(await status(`rebound.example:${server.port}`)).toBe(403);
      expect(await status(`localhost:${server.port}`)).toBe(403);
      expect(shortForm).toContain(await status(`127.1:${server.port}`));
      expect(await status(`127.0.0.1`)).toBe(403);
    } finally {
      await server.close();
    }
    await expect(fetch(`${server.url}api/pages`)).rejects.toThrow();
    expect(lib.list()).toHaveLength(2);
  });
});
