import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { isServer, summarizeWarnings } from "@page-archiver/core";
import { AlreadySavedError, QueryError, type Filters, type Library, type PageRecord, type SearchHit } from "@page-archiver/library";
import { archiveResponse, isView, VIEWS } from "./serve-archive.ts";

export const DEFAULT_UI_DIR = fileURLToPath(new URL("../dist/ui/", import.meta.url));

export const UI_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const OPEN = "";
const CLOSE = "";
const SEE_OUTPUT = "the error is in the output of pa serve";

export interface Segment {
  text: string;
  hit: boolean;
}

export type Hit = Omit<SearchHit, "snippet"> & { snippet: Segment[] };

export interface AppOptions {
  library: Library;
  token: string;
  hosts: ReadonlySet<string>;
  uiDir?: string | undefined;
}

export function segments(snippet: string): Segment[] {
  const out: Segment[] = [];
  for (const [i, part] of snippet.split(new RegExp(`[${OPEN}${CLOSE}]`)).entries()) {
    if (part) out.push({ text: part, hit: i % 2 === 1 });
  }
  return out;
}

class HttpError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 503;
  constructor(status: HttpError["status"], message: string) {
    super(message);
    this.status = status;
  }
}

function filtersOf(c: Context): Filters {
  const q = (k: string) => c.req.query(k) || undefined;
  const limit = q("limit");
  if (limit !== undefined && !/^[1-9]\d*$/.test(limit)) throw new HttpError(400, `limit takes a whole number above 0: ${limit}`);
  return {
    site: q("site"),
    tags: c.req.queries("tag")?.filter(Boolean) ?? [],
    since: q("since"),
    until: q("until"),
    allVersions: q("all") === "1" || q("all") === "true",
    limit: limit === undefined ? undefined : Number(limit),
  };
}

function pageOf(lib: Library, id: string): PageRecord {
  try {
    return lib.get(id);
  } catch (err) {
    if (err instanceof QueryError) throw new HttpError(404, err.message);
    throw err;
  }
}

async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new HttpError(400, "the body must be JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "the body must be a JSON object");
  return body as Record<string, unknown>;
}

function stringList(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new HttpError(400, `${name} must be a list of strings`);
  return value as string[];
}

function httpUrl(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, "url must be a string");
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new HttpError(400, "not a URL");
  }
  if (u.username || u.password) throw new HttpError(400, "the archive would keep the user name and password in this URL: leave them out");
  if (!/^https?:$/.test(u.protocol)) throw new HttpError(400, `only http and https URLs: ${value}`);
  return value;
}

function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createApp(opts: AppOptions): Hono {
  const { library: lib, token } = opts;
  const uiDir = opts.uiDir ?? DEFAULT_UI_DIR;
  const app = new Hono();
  const ownUrl = () => {
    const own = [...opts.hosts][0];
    return own ? `http://${own}/` : undefined;
  };
  const notOurs = (url: string): string => {
    const own = ownUrl();
    if (own && isServer(new URL(url), new URL(own))) throw new HttpError(400, `a page of this server is not saved, as it carries the write token: ${url}`);
    return url;
  };

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    if (err instanceof QueryError) return c.json({ error: err.message }, 400);
    if (err instanceof AlreadySavedError && err.cause === undefined) return c.json({ error: err.message }, 409);
    console.error(err);
    if (err instanceof AlreadySavedError) return c.json({ error: `already in the library as ${err.id}; tagging it failed: ${SEE_OUTPUT}` }, 409);
    const notLoaded = /^page\.goto: (?:net::)?(ERR_[A-Z0-9_]+|Timeout \d+ms exceeded|Download is starting)/.exec(err.message)?.[1];
    return c.json({ error: notLoaded ? `the page could not be loaded: ${notLoaded}` : `something went wrong in the server: ${SEE_OUTPUT}` }, 500);
  });

  app.use("*", async (c, next) => {
    const host = c.req.header("host");
    const urlHost = new URL(c.req.url).host;
    if (!opts.hosts.has(urlHost) || (host !== undefined && !opts.hosts.has(host))) {
      const own = [...opts.hosts][0];
      return c.json({ error: `not this server's host: ${host ?? urlHost}${own ? `; open http://${own}/` : ""}` }, 403);
    }
    await next();
  });

  const write: MiddlewareHandler = async (c, next) => {
    const auth = c.req.header("authorization") ?? "";
    const given = /^Bearer (\S+)$/.exec(auth)?.[1];
    if (!given || !sameToken(given, token)) throw new HttpError(401, "a write needs the server's token (Authorization: Bearer <token>)");
    await next();
  };

  app.get("/api/pages", (c) => c.json(lib.list(filtersOf(c))));

  app.get("/api/search", (c) => {
    const q = (c.req.query("q") ?? "").trim();
    if (!q) throw new HttpError(400, "q: words to search for");
    const hits = lib.search(q, { ...filtersOf(c), mark: { open: OPEN, close: CLOSE }, snippetWords: 24 });
    return c.json(hits.map((h): Hit => ({ ...h, snippet: segments(h.snippet) })));
  });

  app.get("/api/facets", (c) => c.json(lib.facets()));

  app.get("/api/pages/:id", (c) => {
    const page = pageOf(lib, c.req.param("id"));
    return c.json({ page, versions: lib.versions(page.url) });
  });

  app.post("/api/save", write, async (c) => {
    const body = await jsonBody(c);
    const url = notOurs(httpUrl(body["url"]));
    const tags = stringList(body["tags"], "tags");
    const html = body["html"];
    if (html === undefined) {
      const { page, archive } = await lib.save(url, { tags, server: ownUrl(), keepOnSignal: true });
      return c.json({ page, warnings: archive.warnings }, 201);
    }
    if (typeof html !== "string" || !html.trim()) throw new HttpError(400, "html must be the archive's text");
    const { page, archive } = await lib.importHtml(html, { url, tags, source: "the Chrome extension" });
    return c.json({ page, warnings: archive.warnings }, 201);
  });

  app.post("/api/pages/:id/recapture", write, async (c) => {
    const old = pageOf(lib, c.req.param("id"));
    const { page, archive } = await lib.save(notOurs(httpUrl(old.url)), { server: ownUrl(), keepOnSignal: true });
    return c.json({ page, warnings: summarizeWarnings(archive.warnings) }, 201);
  });

  app.post("/api/pages/:id/tags", write, async (c) => {
    const page = pageOf(lib, c.req.param("id"));
    const body = await jsonBody(c);
    return c.json(lib.tag(page.id, stringList(body["add"], "add"), stringList(body["remove"], "remove")));
  });

  app.delete("/api/pages/:id", write, (c) => {
    const id = c.req.param("id");
    const page = pageOf(lib, id);
    if (id !== page.id) throw new HttpError(400, `a delete needs the page's whole id: ${id}`);
    lib.remove(page.id);
    return c.json({ deleted: page.id });
  });

  app.on(["GET", "HEAD"], "/archive/:id/:view", async (c) => {
    const view = c.req.param("view");
    if (!isView(view)) throw new HttpError(404, `no such view: ${view} (original or reader)`);
    const page = pageOf(lib, c.req.param("id"));
    const res = await archiveResponse(lib.pathOf(page, VIEWS[view]), c.req.method);
    if (!res) throw new HttpError(404, `${page.id} has no ${view} copy`);
    return res;
  });

  const uiHeaders = { "Content-Security-Policy": UI_CSP, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };

  app.get("/", async (c) => {
    let html: string;
    try {
      html = await readFile(join(uiDir, "index.html"), "utf8");
    } catch {
      throw new HttpError(503, "the reader UI is not built: npm run build");
    }
    html = html.replace('<meta name="pa-token" content="">', `<meta name="pa-token" content="${token}">`);
    return c.body(html, 200, { ...uiHeaders, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  });

  const TYPES: Record<string, string> = {
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".woff2": "font/woff2",
  };
  app.get("/assets/:file", async (c) => {
    const file = c.req.param("file");
    const ext = /^[\w.-]+(\.[a-z0-9]+)$/.exec(file)?.[1];
    const type = ext ? TYPES[ext] : undefined;
    if (!type || file.startsWith(".")) throw new HttpError(404, `no such file: ${file}`);
    let body: Buffer;
    try {
      body = await readFile(join(uiDir, "assets", file));
    } catch {
      throw new HttpError(404, `no such file: ${file}`);
    }
    return c.body(new Uint8Array(body), 200, { ...uiHeaders, "Content-Type": type, "Cache-Control": "public, max-age=31536000, immutable" });
  });

  app.notFound((c) => c.json({ error: `not found: ${c.req.path}` }, 404));
  return app;
}
