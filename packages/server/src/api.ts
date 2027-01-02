import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { pageUrl, printableLines, RefusedUrlError, STOPPED, summarizeWarnings, UnsettledHtmlError } from "@page-archiver/core";
import { AlreadySavedError, IndexVersionError, isBusy, LibraryError, QueryError, readCaptureFolder, urlKey, type Filters, type Library, type LibraryErrorKind, type PageRecord, type SearchHit } from "@page-archiver/library";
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
const BUSY = "the library is busy, as another process is using it: try again in a moment";

const NAMES_FOLDER = "the output of pa serve names the folder";
const NOT_DELETED = "the page was not deleted";
const TO_DO: Record<LibraryErrorKind, { status: 409 | 500; answer: string; remedy?: string; after?: string }> = {
  "saved-unlisted": { status: 500, answer: "the page is saved, but not in the list yet", remedy: "run pa reindex to add it" },
  "save-gone": { status: 409, answer: "the page was not saved: its folder was removed during the save, as another process deleted it or the page is in the library already; if it is not in the list, save it again" },
  "save-unerased": { status: 500, answer: `the page was not saved, and part of it is left in the library: move that folder out of the library, then save the page again (${NAMES_FOLDER})` },
  "save-unreached": { status: 409, answer: "the page was not saved: the folder for it cannot be reached; connect its disk, or put right what the output of pa serve says, then save the page again" },
  "save-untagged": { status: 409, answer: "the page was not saved, as it is in the library already, and its tags were not added to the page there: do what the output of pa serve says, then add them to that page" },
  "save-tags-unlisted": { status: 409, answer: "the page was not saved, as it is in the library already; its tags are saved there, but not in the list yet", remedy: "run pa reindex to show them" },
  "tags-unlisted": { status: 500, answer: "the tag change is saved, but not in the list yet", remedy: "run pa reindex to show it" },
  "tag-refused": { status: 409, answer: "the page was not tagged: the list has the wrong folder for it; run pa reindex, then tag the page again" },
  "tag-unreadable": { status: 409, answer: "the page was not tagged: its folder is gone or cannot be read; run pa reindex, which names a folder it cannot read, for you to repair, and drops the page from the list if its folder is gone" },
  "page-misplaced": { status: 409, answer: "the page cannot be opened: the list has the wrong folder for it; run pa reindex, which names a folder it cannot read, for you to repair, then open the page again" },
  "delete-unreadable": { status: 409, answer: `${NOT_DELETED}: a folder that may hold it cannot be read; repair that folder or move it out of the library, then delete the page again (${NAMES_FOLDER})` },
  "delete-saving": { status: 409, answer: `${NOT_DELETED}: a folder that may hold it is still being saved; delete the page again when that save ends; if no save is running, repair that folder or move it out of the library first (${NAMES_FOLDER})` },
  "delete-many": { status: 409, answer: `${NOT_DELETED}: more than one folder holds it; move all but one out of the library, then delete the page again (${NAMES_FOLDER}s)` },
  "delete-elsewhere": { status: 409, answer: `${NOT_DELETED}: its folder is on another disk or in another library; do what the output of pa serve says, then delete the page again` },
  "delete-mislabelled": { status: 409, answer: `${NOT_DELETED}: a folder left by an earlier delete holds a different page than its name says; move it as the output of pa serve says, delete the page again, then run pa reindex` },
  "delete-unmoved": { status: 409, answer: `${NOT_DELETED}: its folder cannot be moved; put right what the output of pa serve says, then delete the page again` },
  "delete-undone": { status: 500, answer: `${NOT_DELETED}, but the delete stopped partway`, remedy: "run pa reindex to put the page back, then delete it again" },
  "delete-unfinished": { status: 500, answer: "the page left the list, but its files are not erased", remedy: "run pa reindex, and if the page is in the list again, delete it again", after: "; if the page is in the list again after that, delete it again" },
  "delete-unerased": { status: 500, answer: "the page is deleted, but some of its files are not erased: run pa reindex to erase them" },
};

const TO_DO_AWAY: Partial<Record<LibraryErrorKind, { answer: string; remedy?: string }>> = {
  "saved-unlisted": { answer: "the page is saved, but not in the list yet, as its folder cannot be reached; connect its disk, or put right what the output of pa serve says", remedy: "run pa reindex after that to add it" },
  "save-gone": { answer: "another process settled the save, so the page is in the list, or was deleted, or was in the library already, and its folder cannot be reached now; connect its disk, or put right what the output of pa serve says, then look in the list" },
  "save-unerased": { answer: `the page was not saved, as its folder cannot be reached, and part of it may be left there: connect its disk, or put right what the output of pa serve says, move that folder out of the library, then save the page again (${NAMES_FOLDER})` },
};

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
  saving?: Set<Context> | undefined;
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

function orNotFound<T>(read: () => T): T {
  try {
    return read();
  } catch (err) {
    if (err instanceof QueryError) throw new HttpError(404, err.message);
    throw err;
  }
}

const LISTED_ADDRESS = "fetched from the address in the list, which has no login inside it: the meta.json of the version before this one cannot be read, names another page or has another address";

function savedFrom(lib: Library, page: PageRecord): { url: string; warnings: string[] } {
  const listed = { url: page.url, warnings: [LISTED_ADDRESS] };
  try {
    const { meta } = readCaptureFolder(lib.root, page.dir);
    return meta.id === page.id && urlKey(meta.url) === urlKey(page.url) ? { url: meta.url, warnings: [] } : listed;
  } catch {
    return listed;
  }
}

const pageOf = (lib: Library, id: string): PageRecord => orNotFound(() => lib.get(id));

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

function httpUrl(value: unknown, server: string | undefined): string {
  if (typeof value !== "string") throw new HttpError(400, "url must be a string");
  pageUrl(value, server);
  return value;
}

function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function failureAnswer(message: string): string {
  if (message === STOPPED) return STOPPED;
  const notLoaded = /^page\.goto: (?:net::)?(ERR_[A-Z0-9_]+|Timeout \d+ms exceeded|Download is starting)/.exec(message)?.[1];
  return notLoaded ? `the page could not be loaded: ${notLoaded}` : `something went wrong in the server: ${SEE_OUTPUT}`;
}

function answerTo({ kind, cause, isAway }: LibraryError): string {
  const { answer, remedy, after = "" } = { ...TO_DO[kind], ...(isAway && TO_DO_AWAY[kind]) };
  return remedy ? `${answer}: ${cause instanceof IndexVersionError ? cause.message + after : remedy}` : answer;
}

function taggingFailed(cause: unknown): string {
  if (cause instanceof LibraryError) return answerTo(cause);
  if (cause instanceof IndexVersionError) return `tagging it failed: ${cause.message}`;
  return `tagging it failed: ${isBusy(cause) ? BUSY : SEE_OUTPUT}`;
}

function answerError(err: Error, c: Context): Response {
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
  if (err instanceof QueryError || err instanceof RefusedUrlError || err instanceof UnsettledHtmlError) return c.json({ error: err.message }, 400);
  if (err instanceof AlreadySavedError && err.cause === undefined) return c.json({ error: err.message }, 409);
  if (isBusy(err)) return c.json({ error: BUSY }, 503);
  if (err instanceof IndexVersionError) return c.json({ error: err.message }, 409);
  console.error(printableLines(inspect(err)));
  if (err instanceof LibraryError) return c.json({ error: answerTo(err) }, TO_DO[err.kind].status);
  if (err instanceof AlreadySavedError) return c.json({ error: `already in the library as ${err.id}; ${taggingFailed(err.cause)}` }, 409);
  return c.json({ error: failureAnswer(err.message) }, 500);
}

const withoutPort80 = (host: string): string => host.replace(/:80$/, "");

export function createApp(opts: AppOptions): Hono {
  const { library: lib, token } = opts;
  const uiDir = opts.uiDir ?? DEFAULT_UI_DIR;
  const app = new Hono();
  const ownUrl = () => {
    const own = [...opts.hosts][0];
    return own ? `http://${own}/` : undefined;
  };

  app.onError(answerError);

  app.use("*", async (c, next) => {
    const host = c.req.header("host");
    const urlHost = new URL(c.req.url).host;
    const own = new Set([...opts.hosts].map(withoutPort80));
    if (!own.has(withoutPort80(urlHost)) || (host !== undefined && !own.has(withoutPort80(host)))) {
      const [first] = own;
      return c.json({ error: `not this server's host: ${host ?? urlHost}${first ? `; open http://${first}/` : ""}` }, 403);
    }
    await next();
  });

  const write: MiddlewareHandler = async (c, next) => {
    const auth = c.req.header("authorization") ?? "";
    const given = /^Bearer (\S+)$/.exec(auth)?.[1];
    if (!given || !sameToken(given, token)) throw new HttpError(401, "a write needs the server's token (Authorization: Bearer <token>)");
    await next();
  };

  const countSave: MiddlewareHandler = async (c, next) => {
    opts.saving?.add(c);
    await next();
    opts.saving?.delete(c);
  };

  app.get("/api/pages", (c) => c.json(lib.list(filtersOf(c))));

  app.get("/api/search", (c) => {
    const q = (c.req.query("q") ?? "").trim();
    if (!q) throw new HttpError(400, "q: words to search for");
    const hits = lib.search(q, { ...filtersOf(c), mark: { open: OPEN, close: CLOSE }, snippetWords: 24 });
    return c.json(hits.map((h): Hit => ({ ...h, snippet: segments(h.snippet) })));
  });

  app.get("/api/facets", (c) => c.json(lib.facets()));

  app.get("/api/pages/:id", (c) => c.json(orNotFound(() => lib.withVersions(c.req.param("id")))));

  app.post("/api/save", write, countSave, async (c) => {
    const body = await jsonBody(c);
    const url = httpUrl(body["url"], ownUrl());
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

  app.post("/api/pages/:id/recapture", write, countSave, async (c) => {
    const { url, warnings } = savedFrom(lib, pageOf(lib, c.req.param("id")));
    const { page, archive } = await lib.save(httpUrl(url, ownUrl()), { server: ownUrl(), keepOnSignal: true });
    return c.json({ page, warnings: [...warnings, ...summarizeWarnings(archive.warnings)] }, 201);
  });

  app.post("/api/pages/:id/tags", write, async (c) => {
    const body = await jsonBody(c);
    const add = stringList(body["add"], "add");
    const remove = stringList(body["remove"], "remove");
    const { id } = pageOf(lib, c.req.param("id"));
    return c.json(await lib.inTurn(() => lib.tag(pageOf(lib, id).id, add, remove)));
  });

  app.delete("/api/pages/:id", write, async (c) => {
    const id = c.req.param("id");
    const found = () => pageOf(lib, id).id;
    if (found() !== id) throw new HttpError(400, `a delete needs the page's whole id: ${id}`);
    await lib.inTurn(() => lib.remove(found()));
    return c.json({ deleted: id });
  });

  app.on(["GET", "HEAD"], "/archive/:id/:view", async (c) => {
    const view = c.req.param("view");
    if (!isView(view)) throw new HttpError(404, `no such view: ${view} (original or reader)`);
    const page = pageOf(lib, c.req.param("id"));
    const res = await archiveResponse(lib.openPath(page, VIEWS[view]), c.req.method);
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
