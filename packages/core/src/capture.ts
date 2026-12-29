import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Snapshot } from "@page-archiver/serializer";
import type { APIRequestContext, Frame } from "playwright";
import { ARCHIVE_FILE, TOOL_NAME, TOOL_VERSION } from "./archive.ts";
import { assemble } from "./assemble.ts";
import { openBrowser, type BrowserOptions } from "./browser.ts";
import { getAttr, isElement, type Document } from "./dom.ts";
import { captureMhtml, MHTML_FILE } from "./extras/mhtml.ts";
import { extractReader, READER_FILE, renderReader, type ReaderView } from "./extras/reader.ts";
import { PDF_FILE, PNG_FILE, printPdf, screenshotPng, withSecretsHidden } from "./extras/shot.ts";
import { MAX_FRAME_DEPTH, snapshotFrames } from "./frames.ts";
import { refusal } from "./hosts.ts";
import { META_FILE, newPageId, normalizeTags, serializeMeta, type PageMeta } from "./meta.ts";
import { pageUrl, refuseEnd, withoutCredentials } from "./page-url.ts";
import { capturePosterFrames } from "./posters.ts";
import { createRecorder, DEFAULT_RESOURCE_CAP, DEFAULT_TOTAL_CAP } from "./recorder.ts";
import { createResolver } from "./resources.ts";
import { settle, trackNetwork, type SettleOptions } from "./settle.ts";

export interface Extras {
  reader?: boolean | undefined;
  mhtml?: boolean | undefined;
  png?: boolean | undefined;
  pdf?: boolean | undefined;
}

export interface CaptureOptions extends BrowserOptions, SettleOptions {
  outDir?: string | undefined;
  outFile?: string | undefined;
  extras?: Extras | undefined;
  tags?: readonly string[] | undefined;
  id?: string | undefined;
  versionOf?: string | undefined;
  timeoutMs?: number | undefined;
  resourceCap?: number | undefined;
  totalCap?: number | undefined;
  maxFrameDepth?: number | undefined;
  now?: (() => Date) | undefined;
  server?: string | undefined;
}

export interface Archive {
  html: string;
  sourceUrl: string;
  finalUrl: string;
  title: string;
  capturedAt: Date;
  sha256: string;
  warnings: string[];
  meta: PageMeta;
  reader?: { view: ReaderView; html: string };
  mhtml?: string;
  png?: Buffer;
  pdf?: Buffer;
  stats: {
    recorded: number;
    fetched: number;
    failed: number;
    reused: number;
    removed: { elements: number; attributes: number };
    frames: number;
    fontFacesDropped: number;
  };
  file?: string;
  files?: { archive: string; reader?: string; mhtml?: string; png?: string; pdf?: string; meta: string };
}

export function resolveExtras(opts: Pick<CaptureOptions, "outDir" | "extras">): Required<{ [K in keyof Extras]: boolean }> {
  const all = Boolean(opts.outDir);
  const e = opts.extras ?? {};
  return { reader: e.reader ?? all, mhtml: e.mhtml ?? all, png: e.png ?? all, pdf: e.pdf ?? all };
}

export function documentLang(doc: Document): string | null {
  const html = doc.childNodes.find((n) => isElement(n) && n.tagName === "html");
  const lang = html && isElement(html) ? getAttr(html, "lang")?.trim() : undefined;
  return lang || null;
}

async function attempt<T>(what: string, warn: (m: string) => void, make: () => Promise<T>): Promise<T | undefined> {
  try {
    return await make();
  } catch (err) {
    warn(`no ${what}: ${(err as Error).message.split("\n")[0]}`);
    return undefined;
  }
}

export const MAX_REDIRECTS = 20;

export async function fetchForPage(
  request: Pick<APIRequestContext, "get">,
  url: string,
  page: { pageUrl: string; server?: string | undefined },
): Promise<{ status: number; mime: string; bytes: Uint8Array }> {
  let target = url;
  for (let hop = 0; ; hop++) {
    const why = refusal(target, page.pageUrl, page.server);
    if (why) throw new Error(`refused: ${hop ? `redirected to ${withoutCredentials(target)}, ` : ""}${why}`);
    const res = await request.get(target, { timeout: 30_000, failOnStatusCode: false, maxRedirects: 0 });
    const location = res.headers()["location"];
    if (res.status() >= 300 && res.status() < 400 && location) {
      await res.dispose().catch(() => undefined);
      if (hop >= MAX_REDIRECTS) throw new Error(`more than ${MAX_REDIRECTS} redirects`);
      target = new URL(location, target).href;
      continue;
    }
    return { status: res.status(), mime: res.headers()["content-type"] ?? "", bytes: await res.body() };
  }
}

let serializerSource: string | undefined;

export function serializerBundle(): string {
  serializerSource ??= readFileSync(fileURLToPath(import.meta.resolve("@page-archiver/serializer/iife")), "utf8");
  return serializerSource;
}

export async function capture(url: string, opts: CaptureOptions = {}): Promise<Archive> {
  const parsed = pageUrl(url, opts.server);
  if (opts.outDir && opts.outFile) throw new Error("capture takes outDir or outFile, not both");
  const bundle = serializerBundle();
  const now = opts.now ?? (() => new Date());
  const extras = resolveExtras(opts);

  const session = await openBrowser(opts);
  try {
    const page = await session.context.newPage();
    const recorder = createRecorder(page, { resourceCap: opts.resourceCap, totalCap: opts.totalCap });
    const network = trackNetwork(page);
    const warnings: string[] = [];

    const response = await page.goto(parsed.href, { waitUntil: "load", timeout: opts.timeoutMs ?? 60_000 });
    if (!response) warnings.push("navigation returned no response");
    else if (response.status() >= 400) warnings.push(`the page answered HTTP ${response.status()}`);
    warnings.push(...(await settle(page, network, opts)));
    network.dispose();
    await capturePosterFrames(page, (m) => warnings.push(m));

    const capturedAt = now();
    const id = opts.id ?? newPageId();
    const script = `(() => { ${bundle}\n; return PageArchiverSerializer.snapshot({}); })()`;
    const tree = await snapshotFrames(page.mainFrame(), (f: Frame) => f.evaluate(script) as Promise<Snapshot>, {
      maxDepth: opts.maxFrameDepth ?? MAX_FRAME_DEPTH,
      warn: (m) => warnings.push(m),
    });
    const snap = tree.snap;
    refuseEnd(tree.url, opts.server);

    const resolver = createResolver({
      recorder,
      resourceCap: opts.resourceCap ?? DEFAULT_RESOURCE_CAP,
      totalCap: opts.totalCap ?? DEFAULT_TOTAL_CAP,
      fallback: (u) => fetchForPage(page.context().request, u, { pageUrl: snap.url || parsed.href, server: opts.server }),
    });

    const assembled = await assemble({ tree, sourceUrl: parsed.href, capturedAt, captureId: id, resolver, fetched: (u) => recorder.has(u), requested: (u) => recorder.saw(u), warnings });
    recorder.stop();
    const { doc, html, sha256, summary, built, canonicalUrl: canonical } = assembled;
    const all = assembled.warnings;

    const extraWarnings: string[] = [];
    const warnExtra = (m: string) => extraWarnings.push(m);
    const mhtml = extras.mhtml ? await attempt("MHTML copy", warnExtra, () => captureMhtml(page)) : undefined;
    const printable = extras.pdf && !opts.headed;
    const png = extras.png ? await attempt("screenshot", warnExtra, () => withSecretsHidden(page, bundle, () => screenshotPng(page))) : undefined;
    const pdf = printable ? await attempt("PDF", warnExtra, () => withSecretsHidden(page, bundle, () => printPdf(page), "print")) : undefined;
    refuseEnd(page.url(), opts.server);
    if (extras.pdf && opts.headed) warnExtra("no PDF: Chromium prints PDFs only when headless");
    let reader: Archive["reader"];
    if (extras.reader) {
      const view = await attempt("reader copy", warnExtra, async () => extractReader(html, snap.url || parsed.href));
      if (view) reader = { view, html: renderReader(view, { url: parsed.href, capturedAt }) };
      else if (view === null) warnExtra("no reader copy: no article found in the page");
    }
    all.push(...extraWarnings);

    let finalHost: string | null = null;
    try {
      finalHost = new URL(snap.url || parsed.href).hostname || null;
    } catch {
      finalHost = parsed.hostname;
    }
    const meta: PageMeta = {
      id,
      url: parsed.href,
      canonicalUrl: canonical,
      title: reader?.view.title || snap.title.trim() || parsed.href,
      byline: reader?.view.byline ?? null,
      site: reader?.view.siteName ?? finalHost,
      excerpt: reader?.view.excerpt ?? null,
      lang: reader?.view.lang ?? documentLang(doc),
      capturedAt: capturedAt.toISOString(),
      ...(opts.versionOf ? { versionOf: opts.versionOf } : {}),
      bytes: { archive: Buffer.byteLength(html) },
      sha256,
      tags: normalizeTags(opts.tags ?? []),
      tool: { name: TOOL_NAME, version: TOOL_VERSION },
      warnings: [...summary, ...extraWarnings],
    };
    if (reader) meta.bytes.reader = Buffer.byteLength(reader.html);
    if (mhtml !== undefined) meta.bytes.mhtml = Buffer.byteLength(mhtml);
    if (png) meta.bytes.png = png.length;
    if (pdf) meta.bytes.pdf = pdf.length;

    const archive: Archive = {
      html,
      sourceUrl: parsed.href,
      finalUrl: snap.url,
      title: snap.title,
      capturedAt,
      sha256,
      warnings: all,
      meta,
      stats: { ...resolver.stats, ...built },
    };
    if (reader) archive.reader = reader;
    if (mhtml !== undefined) archive.mhtml = mhtml;
    if (png) archive.png = png;
    if (pdf) archive.pdf = pdf;

    if (opts.outFile) {
      await mkdir(dirname(opts.outFile), { recursive: true });
      await writeFile(opts.outFile, html, "utf8");
      archive.file = opts.outFile;
    } else if (opts.outDir) {
      archive.files = await writeCapture(opts.outDir, archive);
      archive.file = archive.files.archive;
    }
    return archive;
  } finally {
    await session.close();
  }
}

export const CAPTURE_FILES = [ARCHIVE_FILE, READER_FILE, MHTML_FILE, PNG_FILE, PDF_FILE, META_FILE] as const;

export async function writeCapture(dir: string, archive: Archive): Promise<NonNullable<Archive["files"]>> {
  await mkdir(dir, { recursive: true });
  for (const name of [META_FILE, ...CAPTURE_FILES.filter((f) => f !== META_FILE)]) await rm(join(dir, name), { force: true });
  const files: NonNullable<Archive["files"]> = { archive: join(dir, ARCHIVE_FILE), meta: join(dir, META_FILE) };
  const put = (file: string, data: string | Buffer) => writeFile(file, data, { encoding: "utf8", flush: true });
  await put(files.archive, archive.html);
  if (archive.reader) await put((files.reader = join(dir, READER_FILE)), archive.reader.html);
  if (archive.mhtml !== undefined) await put((files.mhtml = join(dir, MHTML_FILE)), archive.mhtml);
  if (archive.png) await put((files.png = join(dir, PNG_FILE)), archive.png);
  if (archive.pdf) await put((files.pdf = join(dir, PDF_FILE)), archive.pdf);
  const unfinished = `${files.meta}.tmp`;
  await put(unfinished, serializeMeta(archive.meta));
  await rename(unfinished, files.meta);
  return files;
}

export { buildFrame, type BuildContext } from "./assemble.ts";
