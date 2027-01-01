import { describe, expect, it, vi } from "vitest";
import type { Snapshot } from "@page-archiver/serializer";
import { verifyStamp } from "@page-archiver/core/portable";
import { readStamp } from "@page-archiver/core";
import type { DownloadItem } from "./chrome.ts";
import type { ContentApi, FrameReport } from "./protocol.ts";
import { downloadName, saveTab, type Env } from "./save.ts";
import type { Fetch } from "./server.ts";
import { memoryStore } from "./testing.ts";

const PAGE = "https://site.test/article";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const TOKEN = "c".repeat(48);

const snap: Snapshot = {
  html: `<!doctype html><html><head><title>Article</title><link rel="stylesheet" href="/s.css"></head><body><img src="https://cdn.test/i.png"><p>Hello</p><script>steal()</script></body></html>`,
  baseUrl: PAGE,
  url: PAGE,
  title: "Article",
  manifest: [],
  fonts: [],
  warnings: [],
};

function env(opts: { serverUp: boolean; markFails?: boolean; items?: Array<Partial<DownloadItem>>; loseAnswer?: boolean; url?: string; movedTo?: string; html?: string; title?: string; tabTitle?: string; loaded?: string[]; refuse?: { status: number; error: string }; responses?: Record<string, (init?: RequestInit) => Response> }) {
  const api: ContentApi = {
    mark: (nonce) => {
      marked.push(nonce);
      if (opts.markFails) throw new Error("a frame went away");
      return [];
    },
    frameId: () => null,
    snapshot: async (): Promise<FrameReport> => ({ snap: { ...snap, html: opts.html ?? snap.html, title: opts.title ?? snap.title, url: opts.movedTo ?? snap.url }, id: null, loaded: opts.loaded ?? [] }),
    unmark: (nonce) => void unmarked.push(nonce),
  };
  const marked: string[] = [];
  const unmarked: string[] = [];
  const items = opts.items ?? [{ state: "in_progress" }, { state: "complete", filename: "/down/as chrome named it.html" }];
  const g = globalThis as { __pageArchiver?: ContentApi };
  const fetched: string[] = [];
  const credentials: Record<string, RequestCredentials | undefined> = {};
  const calls: Array<{ url: string; credentials?: RequestCredentials | undefined; redirect?: RequestRedirect | undefined }> = [];
  const posted: Array<{ url: string; html: string; tags: string[] }> = [];
  const downloads: Array<{ url: string; filename: string }> = [];
  const fetchFn: Fetch = async (url, init) => {
    if (url.startsWith("http://127.0.0.1:47320/") && init?.method) {
      if (!opts.serverUp) throw new TypeError("Failed to fetch");
      if (init?.method === "GET") return new Response(`<meta name="pa-token" content="${TOKEN}">`);
      posted.push(JSON.parse(String(init?.body)));
      if (opts.loseAnswer) throw new TypeError("Failed to fetch");
      if (opts.refuse) return Response.json({ error: opts.refuse.error }, { status: opts.refuse.status });
      return Response.json({ page: { id: "pid000000001" }, warnings: [] }, { status: 201 });
    }
    fetched.push(url);
    credentials[url] = init?.credentials;
    calls.push({ url, credentials: init?.credentials, redirect: init?.redirect });
    const made = opts.responses?.[url];
    if (made) return made(init);
    if (url === "https://site.test/s.css") return new Response("body { background: url(bg.png) }", { headers: { "content-type": "text/css" } });
    if (url === "https://site.test/bg.png" || url === "https://cdn.test/i.png") return new Response(PNG, { headers: { "content-type": "image/png" } });
    if (url.startsWith("http://127.0.0.1:47320/")) return new Response(`<meta name="pa-token" content="${TOKEN}">`, { headers: { "content-type": "image/png" } });
    if (/^http:\/\/(192\.168\.|10\.|169\.254\.|\[::1\])/.test(url)) return new Response(PNG, { headers: { "content-type": "image/png" } });
    return new Response("", { status: 404 });
  };
  const e: Env = {
    tabs: { get: async () => ({}), query: async () => [], create: async () => ({}) },
    scripting: {
      executeScript: (async (d: { func?: (...a: unknown[]) => unknown; args?: unknown[] }) => {
        if (!d.func) return [];
        g.__pageArchiver = api;
        try {
          return [{ frameId: 0, result: await d.func(...(d.args ?? [])) }];
        } finally {
          delete g.__pageArchiver;
        }
      }) as Env["scripting"]["executeScript"],
    },
    storage: { local: memoryStore(), session: memoryStore() },
    downloads: { download: async (o) => (downloads.push(o), 17), search: async () => items.splice(0, 1) as DownloadItem[] },
    fetch: fetchFn,
    now: () => new Date("2026-10-20T08:00:00.123Z"),
    frameWaitMs: 0,
  };
  const tab = { id: 4, url: opts.url ?? PAGE, title: opts.tabTitle ?? "Tab title" };
  return { env: e, tab, marked, unmarked, fetched, credentials, calls, posted, downloads };
}

function checkArchive(html: string) {
  expect(html).not.toMatch(/<script|https:\/\/cdn\.test|url\(bg\.png\)/);
  expect(html).toContain("data:image/png;base64,");
  expect(verifyStamp(html)).toBe(true);
  expect(readStamp(html)).toMatchObject({ "source-url": PAGE, "captured-at": "2026-10-20T08:00:00.123Z" });
}

describe("saveTab", () => {
  it("fetches every resource in the service worker, nested CSS ones too, and posts the finished archive", async () => {
    const t = env({ serverUp: true });
    const result = await saveTab(t.env, t.tab, () => ["a", "b"]);
    expect(result).toEqual({ kind: "saved", url: PAGE, title: "Article", pageId: "pid000000001", libraryUrl: "http://127.0.0.1:47320/", warnings: [] });
    expect(t.fetched.sort()).toEqual(["https://cdn.test/i.png", "https://site.test/bg.png", "https://site.test/s.css"]);
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]).toMatchObject({ url: PAGE, tags: ["a", "b"] });
    checkArchive(t.posted[0]!.html);
    expect(t.downloads).toEqual([]);
    expect(t.credentials, "the reader's cookies go to the page's own site only").toEqual({
      "https://site.test/s.css": "include",
      "https://site.test/bg.png": "include",
      "https://cdn.test/i.png": "omit",
    });
  });

  it("sets aside, unfetched, resources on loopback, private-network and link-local hosts that are not the page's own", async () => {
    const refused = ["http://127.0.0.1:47320/t.png", "http://192.168.0.1/x.png", "http://10.0.0.8/y.png", "http://169.254.169.254/latest/meta-data/", "http://[::1]/a.png"];
    const html = `<!doctype html><html><head><title>Article</title></head><body>${refused.map((u) => `<img src="${u}">`).join("")}<img src="https://cdn.test/i.png"></body></html>`;
    const t = env({ serverUp: false, html });
    const result = await saveTab(t.env, t.tab, () => []);
    expect(result.kind).toBe("downloaded");
    expect(t.fetched, "only the public image is fetched").toEqual(["https://cdn.test/i.png"]);
    const warnings = result.kind === "downloaded" ? result.warnings : [];
    for (const u of refused) expect(warnings, u).toContainEqual(expect.stringMatching(new RegExp(`^${u.replace(/[.[\]/]/g, "\\$&")}: .*refused: an? (loopback|private network|link-local) address.*; set aside$`)));
    const archive = Buffer.from(t.downloads[0]!.url.split(",")[1]!, "base64").toString("utf8");
    expect(archive, "the server's token is not in the archive").not.toContain(TOKEN);
    for (const u of refused) expect(archive).toContain(`data-page-archiver-unfetched-src="${u}"`);
  });

  it.each([
    ["/f.woff2", "/f.woff2#iefix"],
    ["/f.woff2#iefix", "/f.woff2"],
    ["/f.woff2#a", "/f.woff2#b"],
  ])("knows the page fetched a file as %s when a stylesheet names it %s", async (loaded, named) => {
    const html = `<!doctype html><style>@font-face { font-family: F; src: url(/f.eot), url(${named}) }</style>`;
    const font = () => new Response("wOF2", { headers: { "content-type": "font/woff2" } });
    const t = env({ serverUp: true, html, loaded: [`https://site.test${loaded}`], responses: { [`https://site.test${named}`]: font } });
    await saveTab(t.env, t.tab, () => []);
    expect(t.fetched).toEqual([`https://site.test${named}`]);
    expect(t.posted[0]!.html).toContain('src: url("data:font/woff2;base64,d09GMg==") }');
  });

  it("follows a redirect only without the reader's cookies", async () => {
    const moved = (init?: RequestInit) => {
      if (init?.redirect === "manual") {
        const res = new Response(null, { status: 200 });
        Object.defineProperty(res, "type", { value: "opaqueredirect" });
        Object.defineProperty(res, "status", { value: 0 });
        return res;
      }
      const res = new Response(PNG, { headers: { "content-type": "image/png" } });
      Object.defineProperty(res, "redirected", { value: true });
      Object.defineProperty(res, "url", { value: "https://other.test/signed.png" });
      return res;
    };
    const html = `<!doctype html><html><head><title>Article</title></head><body><img src="https://site.test/moved.png"><img src="https://site.test/bg.png"></body></html>`;
    const t = env({ serverUp: false, html, responses: { "https://site.test/moved.png": moved } });
    const result = await saveTab(t.env, t.tab, () => []);
    expect(result.kind === "downloaded" ? result.warnings : null).toEqual([]);
    expect(t.calls.filter((c) => c.url === "https://site.test/moved.png")).toEqual([
      { url: "https://site.test/moved.png", credentials: "include", redirect: "manual" },
      { url: "https://site.test/moved.png", credentials: "omit", redirect: "follow" },
    ]);
    expect(t.calls.filter((c) => c.url === "https://site.test/bg.png"), "a same-site resource that does not redirect keeps its cookies").toEqual([
      { url: "https://site.test/bg.png", credentials: "include", redirect: "manual" },
    ]);
    const archive = Buffer.from(t.downloads[0]!.url.split(",")[1]!, "base64").toString("utf8");
    expect(archive).not.toContain("site.test/moved.png");
  });

  it("sets aside a public resource that redirects to a loopback address", async () => {
    const redirected = () => {
      const res = new Response(`<meta name="pa-token" content="${TOKEN}">`, { headers: { "content-type": "image/png" } });
      Object.defineProperty(res, "redirected", { value: true });
      Object.defineProperty(res, "url", { value: "http://bob:s3cret@127.0.0.1:47320/" });
      return res;
    };
    const html = `<!doctype html><html><head><title>Article</title></head><body><img src="https://evil.test/r.png"></body></html>`;
    const t = env({ serverUp: false, html, responses: { "https://evil.test/r.png": redirected } });
    const result = await saveTab(t.env, t.tab, () => []);
    const warnings = result.kind === "downloaded" ? result.warnings : [];
    expect(warnings).toContainEqual(expect.stringMatching(/^https:\/\/evil\.test\/r\.png: .*redirected to http:\/\/127\.0\.0\.1:47320\/.*a loopback address.*; set aside$/));
    const archive = Buffer.from(t.downloads[0]!.url.split(",")[1]!, "base64").toString("utf8");
    expect(archive).not.toContain(TOKEN);
    expect(archive).not.toContain(Buffer.from(`<meta name="pa-token"`).toString("base64").slice(0, 16));
  });

  it("downloads archive.html when the server is not running", async () => {
    const t = env({ serverUp: false });
    const result = await saveTab(t.env, t.tab, () => []);
    expect(result).toMatchObject({ kind: "downloaded", downloadId: 17, filename: "/down/as chrome named it.html", reason: expect.stringMatching(/not running(?!.*Look in)/) });
    expect(t.downloads.map((d) => d.filename)).toEqual(["page-archiver/site-test-article-2026-10-20T08-00-00Z.html"]);
    const prefix = "data:text/html;charset=utf-8;base64,";
    expect(t.downloads[0]!.url.startsWith(prefix)).toBe(true);
    checkArchive(Buffer.from(t.downloads[0]!.url.slice(prefix.length), "base64").toString("utf8"));
  });

  it.each([
    ["was interrupted", { state: "interrupted", error: "FILE_ACCESS_DENIED" } as const, "FILE_ACCESS_DENIED"],
    ["left Chrome's list", undefined, "Chrome no longer lists it"],
  ])("reports a download that %s as failed", async (_, item, why) => {
    const items = [{ state: "in_progress" } as const, ...(item ? [item] : [])];
    const down = env({ serverUp: false, items: [...items] });
    const result = await saveTab(down.env, down.tab, () => []);
    expect(result).toEqual({ kind: "failed", url: PAGE, error: expect.stringMatching(new RegExp(`^the library server is not running .*; the download failed too: ${why}$`)) });
    const lost = env({ serverUp: true, loseAnswer: true, items: [...items] });
    expect(await saveTab(lost.env, lost.tab, () => []), "the server may have the page").toMatchObject({ kind: "failed", look: "the library" });
  });

  it("reports a download Chrome refuses to start as failed, with why the page was not saved", async () => {
    const t = env({ serverUp: false });
    t.env.downloads.download = async () => Promise.reject(new Error("Invalid filename"));
    expect(await saveTab(t.env, t.tab, () => [])).toMatchObject({ kind: "failed", error: expect.stringMatching(/^the library server is not running .*; the download failed too: Invalid filename$/) });
  });

  it("stops watching a download once the save is given up", async () => {
    const t = env({ serverUp: false });
    const abort = new AbortController();
    t.env.downloads.search = async () => (abort.abort(), [{ id: 17, state: "in_progress", filename: "" }]);
    expect(await saveTab({ ...t.env, signal: abort.signal }, t.tab, () => [])).toMatchObject({ kind: "failed" });
  });

  it("says what may have happened before each step that can outlive the save", async () => {
    const t = env({ serverUp: true, loseAnswer: true });
    const doubts: Array<[string, string, number, number]> = [];
    await saveTab({ ...t.env, doubt: async ({ text, look }) => void doubts.push([text, look, t.posted.length, t.downloads.length]) }, t.tab, () => []);
    expect(doubts).toEqual([
      [expect.stringMatching(/on its way to the library server, so it may have saved the page/), "the library", 0, 0],
      [expect.stringMatching(/may have saved the page.*the download had started and may still finish$/), "the library and the download folder", 1, 0],
    ]);
    const down = env({ serverUp: false });
    let look = "";
    await saveTab({ ...down.env, doubt: async (d) => void (look = d.look) }, down.tab, () => []);
    expect(look, "no server could have the page").toBe("the download folder");
  });

  it("posts nothing when it is given up while it pairs with the server", async () => {
    const t = env({ serverUp: true });
    const abort = new AbortController();
    const fetchFn: Fetch = (url, init) => {
      if (url === "http://127.0.0.1:47320/") abort.abort();
      return t.env.fetch(url, init);
    };
    expect(await saveTab({ ...t.env, fetch: fetchFn, signal: abort.signal }, t.tab, () => [])).toMatchObject({ kind: "failed" });
    expect([t.posted, t.downloads]).toEqual([[], []]);
  });

  it("takes its marks off the page when marking failed partway", async () => {
    const t = env({ serverUp: true, markFails: true });
    expect(await saveTab(t.env, t.tab, () => [])).toMatchObject({ kind: "failed", error: "a frame went away" });
    expect(t.unmarked).toEqual(t.marked);
    expect(t.marked[0]).toBeTruthy();
  });

  it.each([
    ["https://site.test/other", false],
    [`${PAGE}#/other`, false],
    [`${PAGE}#!/other`, false],
    [`${PAGE}#section`, true],
  ])("a tab found at %s when the page is read is saved: %s", async (movedTo, same) => {
    const t = env({ serverUp: true, movedTo });
    const result = await saveTab(t.env, t.tab, () => []);
    if (same) expect(result).toMatchObject({ kind: "saved", url: PAGE });
    else expect(result).toEqual({ kind: "failed", url: PAGE, error: `the tab moved on to ${movedTo} before the page was read; save it again` });
    expect(t.posted).toHaveLength(same ? 1 : 0);
  });

  it("names the page a tab moved on to without a login in an address inside its URL", async () => {
    const t = env({ serverUp: true, movedTo: "https://site.test/https://reader:s3cret@blog.example/" });
    expect(await saveTab(t.env, t.tab, () => [])).toMatchObject({ kind: "failed", error: "the tab moved on to https://site.test/https://blog.example/ before the page was read; save it again" });
  });

  it("neither posts nor downloads a save that was given up", async () => {
    for (const serverUp of [true, false]) {
      const t = env({ serverUp });
      const abort = new AbortController();
      abort.abort();
      const doubt = vi.fn(async () => undefined);
      const result = await saveTab({ ...t.env, signal: abort.signal, doubt }, t.tab, () => []);
      expect(result, `server up: ${serverUp}`).toMatchObject({ kind: "failed", url: PAGE });
      expect([t.posted, t.downloads, doubt.mock.calls], "its record is not written over").toEqual([[], [], []]);
      const late = new AbortController();
      await saveTab({ ...t.env, signal: late.signal, doubt: async () => late.abort() }, t.tab, () => []);
      expect([t.posted, t.downloads], "given up while its doubt was written").toEqual([[], []]);
    }
  });

  it("shows the server's refusal of the page's own address, and downloads nothing", async () => {
    const t = env({ serverUp: true, refuse: { status: 400, error: "this is a page it does not save" } });
    expect(await saveTab(t.env, t.tab, () => [])).toEqual({ kind: "failed", url: PAGE, error: "this is a page it does not save" });
    expect(t.posted).toHaveLength(1);
    expect(t.downloads).toEqual([]);
  });

  it("downloads the page when the server fails to save it", async () => {
    const t = env({ serverUp: true, refuse: { status: 500, error: "disk full" } });
    expect(await saveTab(t.env, t.tab, () => [])).toMatchObject({ kind: "downloaded", reason: "HTTP 500: disk full. Look in the library as well" });
  });

  it.each([
    ["a URL with a password", "https://bob:s3cret@site.test/article", /^this is a URL with a user name or a password/],
    ["a page of the library server", "http://localhost:47320/", /^this is a page of the page-archiver server/],
  ])("refuses %s itself, whether the server runs or not", async (_, url, why) => {
    for (const serverUp of [true, false]) {
      const t = env({ serverUp, url });
      expect(await saveTab(t.env, t.tab, () => [])).toEqual({ kind: "failed", url, error: expect.stringMatching(why) });
      expect([t.fetched, t.posted, t.downloads], `server up: ${serverUp}`).toEqual([[], [], []]);
    }
  });

  it.each([
    ["a page of the library server", "http://localhost:47320/", /^the page ends on a page of the page-archiver server/],
    ["a URL with a password", "https://ada:HUNTER2@site.test/", /^the page ends on a URL with a user name or a password/],
  ])("saves nothing when the tab moved to %s before the snapshot", async (_what, movedTo, error) => {
    for (const serverUp of [true, false]) {
      const t = env({ serverUp, movedTo });
      expect(await saveTab(t.env, t.tab, () => [])).toEqual({ kind: "failed", url: PAGE, error: expect.stringMatching(error) });
      expect([t.fetched, t.posted, t.downloads], `server up: ${serverUp}`).toEqual([[], [], []]);
    }
  });

  it("refuses a page that is not http(s) without touching it", async () => {
    const t = env({ serverUp: true, url: "chrome://settings/" });
    expect(await saveTab(t.env, t.tab, () => [])).toEqual({ kind: "failed", url: "chrome://settings/", error: "only http and https pages can be saved" });
    expect(t.fetched).toEqual([]);
  });
});

describe("the title of a download", () => {
  const OLD = "https://archive.example/2026/";
  const NESTED = `${OLD}https://reader:s3cret@blog.example/kelp`;
  const LISTED = `${OLD}https://blog.example/kelp`;
  const FILE = "page-archiver/archive-example-https-archive-example-2026-https-blog-example-kelp-2026-10-20T08-00-00Z.html";

  it.each([
    ["the URL", NESTED],
    ["the URL without its scheme", NESTED.replace("https://", "")],
    ["the URL cut short inside the login", `archive.example/2026/https://reader:s3cr…`],
  ])("holds no login when the page has no title and the browser shows %s", async (_, tabTitle) => {
    const t = env({ serverUp: false, url: NESTED, movedTo: NESTED, title: " ", tabTitle });
    expect(await saveTab(t.env, t.tab, () => [])).toMatchObject({ kind: "downloaded", title: LISTED });
    expect(t.downloads[0]!.filename).toBe(FILE);
  });

  it("is the page's own when it wrote one, even such an address", async () => {
    const t = env({ serverUp: false, url: NESTED, movedTo: NESTED, title: NESTED, tabTitle: NESTED });
    expect(await saveTab(t.env, t.tab, () => [])).toMatchObject({ kind: "downloaded", title: NESTED });
    expect(t.downloads[0]!.filename).toContain("s3cret");
  });
});

describe("downloadName", () => {
  it("names the file by host, title and time, in a folder of its own", () => {
    expect(downloadName("https://news.example.com/x", "Ünïcode: a/b \\ c?", new Date("2026-01-02T03:04:05.678Z"))).toBe("page-archiver/news-example-com-unicode-a-b-c-2026-01-02T03-04-05Z.html");
    expect(downloadName("not a url", "", new Date("2026-01-02T03:04:05Z"))).toBe("page-archiver/page-2026-01-02T03-04-05Z.html");
  });
});
