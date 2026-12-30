import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Snapshot } from "@page-archiver/serializer";
import type { Frame, Page } from "playwright";
import { answers, FRAME_DEADLINE_MS, inTime, PAGE_DEADLINE_MS, STOPPED, whileAnswering } from "./answers.ts";
import { TOOL_NAME, TOOL_VERSION } from "./archive.ts";
import { assemble, type Assembled } from "./assemble.ts";
import { openBrowser, type BrowserOptions } from "./browser.ts";
import { getAttr, isElement, type Document } from "./dom.ts";
import { captureMhtml } from "./extras/mhtml.ts";
import { extractReader, renderReader, type ReaderView } from "./extras/reader.ts";
import { printPdf, screenshotPng, withSecretsCleared, withSecretsHidden } from "./extras/shot.ts";
import { MAX_FRAME_DEPTH, snapshotFrames, type FrameCapture } from "./frames.ts";
import { credentialsFor, refusal } from "./hosts.ts";
import { newPageId, normalizeTags, type PageMeta } from "./meta.ts";
import { openOutput, type Output } from "./output.ts";
import { pageRequests, type PageRequests } from "./page-requests.ts";
import { pageUrl, refuseEnd } from "./page-url.ts";
import { capturePosterFrames } from "./posters.ts";
import { createRecorder, DEFAULT_RESOURCE_CAP, DEFAULT_TOTAL_CAP, type Recorder } from "./recorder.ts";
import { createResolver, type Resolver } from "./resources.ts";
import { holdPage, type SamePage } from "./same-page.ts";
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
  requests: PageRequests,
  url: string,
  page: { pageUrl: string; server?: string | undefined },
): Promise<{ status: number; mime: string; bytes: Uint8Array }> {
  let target = url;
  for (let hop = 0; ; hop++) {
    const why = refusal(target, page.pageUrl, page.server);
    if (why) throw new Error(`refused: ${hop ? `redirected to ${target}, ` : ""}${why}`);
    const request = credentialsFor(target, page.pageUrl) === "include" ? requests.withCookies : requests.withoutCookies;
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

interface Loaded {
  page: Page;
  recorder: Recorder;
  status: number;
  warnings: string[];
}

interface Taken {
  id: string;
  sourceUrl: string;
  capturedAt: Date;
}

interface Built extends Assembled {
  resolved: Resolver["stats"];
}

interface Copies extends Pick<Archive, "reader" | "mhtml" | "png" | "pdf"> {
  warnings: string[];
}

async function openAndSettle(page: Page, url: string, bundle: string, opts: CaptureOptions): Promise<Loaded> {
  const recorder = createRecorder(page, { resourceCap: opts.resourceCap, totalCap: opts.totalCap });
  const network = trackNetwork(page);
  const warnings: string[] = [];

  const response = await page.goto(url, { waitUntil: "load", timeout: opts.timeoutMs ?? 60_000 }).catch(async (err: unknown) => {
    throw (await answers(page.mainFrame())) ? err : new Error(STOPPED);
  });
  if (!response) warnings.push("navigation returned no response");
  else if (response.status() >= 400) warnings.push(`the page answered HTTP ${response.status()}`);
  warnings.push(...(await settle(page, network, opts)));
  network.dispose();
  await capturePosterFrames(page, bundle, (m) => warnings.push(m));
  return { page, recorder, status: response?.status() ?? 0, warnings };
}

async function takeSnapshot({ page, status, warnings }: Loaded, bundle: string, opts: CaptureOptions, output: Output): Promise<{ tree: FrameCapture; samePage: SamePage }> {
  const script = `(() => { ${bundle}\n;
    const answered = () => { try { return performance.getEntriesByType("navigation")[0].responseStatus; } catch { return 0; } };
    return [PageArchiverSerializer.snapshot({}), answered()];
  })()`;
  let shown = 0;
  let samePage: SamePage | undefined;
  const read = async (f: Frame) => {
    if (f === page.mainFrame()) samePage = holdPage(page);
    const [snap, answered] = await f.evaluate<[Snapshot, number]>(script);
    if (f === page.mainFrame()) shown = answered;
    return snap;
  };
  const tree = await snapshotFrames(page.mainFrame(), read, {
    maxDepth: opts.maxFrameDepth ?? MAX_FRAME_DEPTH,
    warn: (m) => warnings.push(m),
  });
  refuseEnd(tree.url, opts.server);
  output.answered(shown || status);
  if (shown >= 400 && shown !== status) warnings.push(`the page moved to one that answered HTTP ${shown}`);
  return { tree, samePage: samePage! };
}

async function buildArchive({ recorder, warnings }: Loaded, requests: PageRequests, tree: FrameCapture, { id, sourceUrl, capturedAt }: Taken, opts: CaptureOptions): Promise<Built> {
  const resolver = createResolver({
    recorder,
    resourceCap: opts.resourceCap ?? DEFAULT_RESOURCE_CAP,
    totalCap: opts.totalCap ?? DEFAULT_TOTAL_CAP,
    fallback: (u) => fetchForPage(requests, u, { pageUrl: tree.url, server: opts.server }),
  });

  const fetched = (u: string) => recorder.has(u);
  const requested = (u: string) => recorder.saw(u);
  const assembled = await assemble({ tree, sourceUrl, capturedAt, captureId: id, resolver, fetched, requested, warnings });
  recorder.stop();
  return { ...assembled, resolved: resolver.stats };
}

async function makeExtras(page: Page, samePage: SamePage, bundle: string, html: string, snap: Snapshot, { sourceUrl, capturedAt }: Taken, opts: CaptureOptions): Promise<Copies> {
  const extras = resolveExtras(opts);
  const copies: Copies = { warnings: [] };
  const warn = (m: string) => copies.warnings.push(m);
  const mhtml = extras.mhtml ? await attempt("MHTML copy", warn, () => samePage(() => withSecretsCleared(page, bundle, () => captureMhtml(page)))) : undefined;
  const printable = extras.pdf && !opts.headed;
  const png = extras.png ? await attempt("screenshot", warn, () => samePage(() => withSecretsHidden(page, bundle, () => screenshotPng(page)))) : undefined;
  const pdf = printable ? await attempt("PDF", warn, () => samePage(() => withSecretsHidden(page, bundle, () => printPdf(page), "print"))) : undefined;
  refuseEnd(page.url(), opts.server);
  if (extras.pdf && opts.headed) warn("no PDF: Chromium prints PDFs only when headless");
  if (extras.reader) {
    const reader = await attempt("reader copy", warn, async () => {
      const article = extractReader(html, snap.url || sourceUrl);
      return article && { view: article, html: renderReader(article, { url: sourceUrl, capturedAt }) };
    });
    if (reader) copies.reader = reader;
    else if (reader === null) warn("no reader copy: no article found in the page");
  }
  if (mhtml !== undefined) copies.mhtml = mhtml;
  if (png) copies.png = png;
  if (pdf) copies.pdf = pdf;
  return copies;
}

async function refuseMoved(page: Page, copies: Copies, warnings: string[], output: Output, opts: CaptureOptions): Promise<void> {
  const { mhtml, png, pdf } = resolveExtras(opts);
  if (!mhtml && !png && !pdf) return;
  const read = page.evaluate(() => (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming).responseStatus);
  const status = await inTime(read, FRAME_DEADLINE_MS).catch(() => 0);
  if (status < 400) return;
  output.answered(status);
  if (!warnings.some((w) => w.endsWith(`answered HTTP ${status}`))) copies.warnings.push(`the page moved to one that answered HTTP ${status}`);
}

function finalHost(finalUrl: string, sourceUrl: string): string | null {
  try {
    return new URL(finalUrl || sourceUrl).hostname || null;
  } catch {
    return new URL(sourceUrl).hostname;
  }
}

function describeCapture(built: Built, snap: Snapshot, { reader, mhtml, png, pdf, warnings }: Copies, { id, sourceUrl, capturedAt }: Taken, opts: CaptureOptions): PageMeta {
  const meta: PageMeta = {
    id,
    url: sourceUrl,
    canonicalUrl: built.canonicalUrl,
    title: reader?.view.title || snap.title.trim() || sourceUrl,
    byline: reader?.view.byline ?? null,
    site: reader?.view.siteName ?? finalHost(snap.url, sourceUrl),
    excerpt: reader?.view.excerpt ?? null,
    lang: reader?.view.lang ?? documentLang(built.doc),
    capturedAt: capturedAt.toISOString(),
    ...(opts.versionOf ? { versionOf: opts.versionOf } : {}),
    bytes: { archive: Buffer.byteLength(built.html) },
    sha256: built.sha256,
    tags: normalizeTags(opts.tags ?? []),
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    warnings: [...built.summary, ...warnings],
  };
  if (reader) meta.bytes.reader = Buffer.byteLength(reader.html);
  if (mhtml !== undefined) meta.bytes.mhtml = Buffer.byteLength(mhtml);
  if (png) meta.bytes.png = png.length;
  if (pdf) meta.bytes.pdf = pdf.length;
  return meta;
}

export async function capture(url: string, opts: CaptureOptions = {}, pageDeadlineMs = PAGE_DEADLINE_MS): Promise<Archive> {
  const sourceUrl = pageUrl(url, opts.server).href;
  const output = openOutput(opts);
  const bundle = serializerBundle();
  const now = opts.now ?? (() => new Date());

  const session = await openBrowser(opts);
  let closeRequests: (() => Promise<void>) | undefined;
  try {
    const page = await session.context.newPage();
    const requests = await pageRequests(page);
    closeRequests = requests.close;
    const readPage = async () => {
      const loaded = await openAndSettle(page, sourceUrl, bundle, opts);
      const taken: Taken = { sourceUrl, capturedAt: now(), id: opts.id ?? newPageId() };
      const { tree, samePage } = await takeSnapshot(loaded, bundle, opts, output);
      return { taken, tree, samePage, built: await buildArchive(loaded, requests, tree, taken, opts) };
    };
    const { taken, tree, samePage, built } = await whileAnswering(page.mainFrame(), readPage, pageDeadlineMs);
    const copies = await makeExtras(page, samePage, bundle, built.html, tree.snap, taken, opts);
    await refuseMoved(page, copies, built.warnings, output, opts);
    const meta = describeCapture(built, tree.snap, copies, taken, opts);

    const { warnings, ...extras } = copies;
    const archive: Archive = {
      html: built.html,
      sourceUrl,
      finalUrl: tree.snap.url,
      title: tree.snap.title,
      capturedAt: taken.capturedAt,
      sha256: built.sha256,
      warnings: [...built.warnings, ...warnings],
      meta,
      stats: { ...built.resolved, ...built.built },
      ...extras,
    };

    await output.write(archive);
    return archive;
  } finally {
    await closeRequests?.().catch(() => undefined);
    await session.close();
  }
}

export { writeCapture } from "./capture-files.ts";
export { buildFrame, type BuildContext } from "./assemble.ts";
