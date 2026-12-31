import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Snapshot } from "@page-archiver/serializer";
import type { Frame, Page } from "playwright";
import { answers, FRAME_DEADLINE_MS, inTime, PAGE_DEADLINE_MS, STOPPED, whileAnswering } from "./answers.ts";
import { assemble, type Assembled } from "./assemble.ts";
import { openBrowser, type BrowserOptions } from "./browser.ts";
import { describePage, makeReader } from "./describe.ts";
import { captureMhtml } from "./extras/mhtml.ts";
import type { ReaderView } from "./extras/reader.ts";
import { printPdf, screenshotPng, withSecretsCleared, withSecretsHidden } from "./extras/shot.ts";
import { capturesBelow, frameName, MAX_FRAME_DEPTH, snapshotFrames, type FrameCapture } from "./frames.ts";
import { credentialsFor, refusal } from "./hosts.ts";
import { newPageId, type PageMeta } from "./meta.ts";
import { openOutput, type Output } from "./output.ts";
import { pageRequests, type PageRequests } from "./page-requests.ts";
import { dropCredentials, pageUrl, refuseEnd } from "./page-url.ts";
import { capturePosterFrames } from "./posters.ts";
import { createRecorder, DEFAULT_RESOURCE_CAP, DEFAULT_TOTAL_CAP, type Recorder } from "./recorder.ts";
import { createResolver, type Resolver } from "./resources.ts";
import { holdFrames, holdPage, type HeldFrames, type SamePage } from "./same-page.ts";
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
  checkOutFile?: ((path: string) => void) | undefined;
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

async function attempt<T>(what: string, warn: (m: string) => void, make: () => Promise<T>): Promise<T | undefined> {
  try {
    return await make();
  } catch (err) {
    warn(`no ${what}: ${(err as Error).message.split("\n")[0]}`);
    return undefined;
  }
}

export const MAX_REDIRECTS = 20;
const FETCH_TIMEOUT_MS = 30_000;

function lostBeforeAnswer(err: unknown): boolean {
  const [what = "", ...log] = (err as Error).message.split("\n");
  return /(ECONNRESET|EPIPE|socket hang up|disconnected before secure TLS connection was established)$/.test(what) && !log.some((line) => line.includes("← "));
}

export async function fetchForPage(
  requests: PageRequests,
  url: string,
  page: { pageUrl: string; server?: string | undefined },
): Promise<{ status: number; mime: string; bytes: Uint8Array }> {
  let target = url;
  let hop = 0;
  let timeout = FETCH_TIMEOUT_MS;
  let triedAgain = false;
  for (;;) {
    const why = refusal(target, page.pageUrl, page.server);
    if (why) throw new Error(`refused: ${hop ? `redirected to ${target}, ` : ""}${why}`);
    const request = credentialsFor(target, page.pageUrl) === "include" ? requests.withCookies : requests.withoutCookies;
    const asked = performance.now();
    const res = await request.get(target, { timeout, failOnStatusCode: false, maxRedirects: 0 }).catch((err: unknown) => {
      if (triedAgain || !lostBeforeAnswer(err)) throw err;
    });
    if (!res) {
      triedAgain = true;
      timeout = Math.max(1, timeout - (performance.now() - asked));
      continue;
    }
    const location = res.headers()["location"];
    if (res.status() >= 300 && res.status() < 400 && location) {
      await res.dispose().catch(() => undefined);
      if (hop++ >= MAX_REDIRECTS) throw new Error(`more than ${MAX_REDIRECTS} redirects`);
      target = new URL(location, target).href;
      timeout = FETCH_TIMEOUT_MS;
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

interface Snapped {
  tree: FrameCapture;
  samePage: SamePage;
  frames: HeldFrames;
  brokenFrames: () => string[];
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

async function takeSnapshot({ page, recorder, status, warnings }: Loaded, bundle: string, opts: CaptureOptions, output: Output): Promise<Snapped> {
  const script = `(() => { ${bundle}\n;
    const answered = () => { try { return performance.getEntriesByType("navigation")[0].responseStatus; } catch { return 0; } };
    const address = () => { try { return performance.getEntriesByType("navigation")[0].name; } catch { return ""; } };
    return [PageArchiverSerializer.snapshot({}), answered(), address()];
  })()`;
  let shown = 0;
  let samePage: SamePage | undefined;
  const frames = holdFrames(page);
  const read = new Map<Snapshot, { hold: (url: string) => void; breaks: () => boolean }>();
  const snap = async (f: Frame) => {
    const main = f === page.mainFrame();
    if (main) samePage = holdPage(page);
    const hold = frames.mark(f);
    const [taken, answered, address] = await f.evaluate<[Snapshot, number, string]>(script);
    if (main) shown = answered;
    else read.set(taken, { hold, breaks: recorder.documentBreaks(f, address) });
    return taken;
  };
  const tree = await snapshotFrames(page.mainFrame(), snap, {
    maxDepth: opts.maxFrameDepth ?? MAX_FRAME_DEPTH,
    warn: (m) => warnings.push(m),
  });
  refuseEnd(tree.url, opts.server);
  output.answered(shown || status);
  if (shown >= 400 && shown !== status) warnings.push(`the page moved to one that answered HTTP ${shown}`);
  const archived = capturesBelow(tree).map((c) => ({ url: c.snap.url, ...read.get(c.snap)! }));
  for (const { url, hold } of archived) hold(url);
  const brokenFrames = () => archived.filter((f) => f.breaks()).map((f) => `frame ${frameName(f.url)}: its HTML broke off; archived as far as it came`);
  return { tree, samePage: samePage!, frames, brokenFrames };
}

async function buildArchive({ recorder, warnings }: Loaded, requests: PageRequests, { tree, brokenFrames }: Snapped, { id, sourceUrl, capturedAt }: Taken, opts: CaptureOptions): Promise<Built> {
  const resolver = createResolver({
    recorder,
    resourceCap: opts.resourceCap ?? DEFAULT_RESOURCE_CAP,
    totalCap: opts.totalCap ?? DEFAULT_TOTAL_CAP,
    fallback: (u) => fetchForPage(requests, u, { pageUrl: tree.url, server: opts.server }),
  });

  const fetched = (u: string) => recorder.has(u);
  const requested = (u: string) => recorder.saw(u);
  const assembled = await assemble({ tree, sourceUrl, capturedAt, captureId: id, resolver, fetched, requested, warnings, lateWarnings: brokenFrames }).finally(() => recorder.stop());
  return { ...assembled, resolved: resolver.stats };
}

async function makeExtras(page: Page, samePage: SamePage, bundle: string, built: Built, snap: Snapshot, { sourceUrl, capturedAt }: Taken, opts: CaptureOptions): Promise<Copies> {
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
    const reader = await attempt("reader copy", warn, async () => makeReader(built, snap.url || sourceUrl, { url: sourceUrl, capturedAt }, warn));
    if (reader) copies.reader = reader;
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
      const snapped = await takeSnapshot(loaded, bundle, opts, output);
      return { taken, ...snapped, built: await buildArchive(loaded, requests, snapped, taken, opts) };
    };
    const { taken, tree, samePage, frames, built } = await whileAnswering(page.mainFrame(), readPage, pageDeadlineMs);
    const copies = await makeExtras(page, samePage, bundle, built, tree.snap, taken, opts);
    await refuseMoved(page, copies, built.warnings, output, opts);
    const pictures = [copies.mhtml && "MHTML copy", copies.png && "screenshot", copies.pdf && "PDF"].filter(Boolean);
    if (pictures.length) {
      for (const at of await frames.replacedInView()) copies.warnings.push(`frame ${frameName(at)}: opened another page after it was archived; that one may show in the ${pictures.join(", ")}`);
    }

    const { warnings: made, ...extras } = copies;
    const warnings = made.map((w) => dropCredentials(w));
    const { url: finalUrl, title } = tree.snap;
    const { html, sha256, canonicalUrl, doc } = built;
    const { versionOf, tags } = opts;
    const meta = describePage({ ...taken, ...extras, html, sha256, canonicalUrl, doc, finalUrl, title, versionOf, tags, warnings: [...built.summary, ...warnings] });
    const archive: Archive = {
      html,
      sourceUrl,
      finalUrl,
      title,
      capturedAt: taken.capturedAt,
      sha256,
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
