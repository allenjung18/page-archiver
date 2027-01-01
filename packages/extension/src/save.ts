import { assemble, base64, createResolver, DEFAULT_RESOURCE_CAP, DEFAULT_TOTAL_CAP, listedUrl, MAX_FRAME_DEPTH, pageUrl, refuseEnd, resourceKey } from "@page-archiver/core/portable";
import type { Chrome, InjectionResult, Tab } from "./chrome.ts";
import { credentialsFor, refusal } from "./hosts.ts";
import { samePage, type ContentApi, type Doubt, type FrameReport, type MarkedFrame, type SaveResult } from "./protocol.ts";
import { deliver, MAY_HAVE_SAVED, serverUrl, type Delivery, type Fetch } from "./server.ts";
import { buildTree } from "./tree.ts";

export const CONTENT_FILES = ["serializer.iife.js", "content.js"];

export type Env = Pick<Chrome, "tabs" | "scripting" | "storage" | "downloads"> & {
  fetch: Fetch;
  now?: () => Date;
  frameWaitMs?: number;
  signal?: AbortSignal;
  doubt?: (doubt: Doubt) => Promise<void>;
};

const LIBRARY = "the library";

type Api = { __pageArchiver?: ContentApi };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface FetchFor {
  pageUrl: string;
  server?: string;
}

export async function fetchResource(fetchFn: Fetch, url: string, page: FetchFor): Promise<{ status: number; mime: string; bytes: Uint8Array }> {
  const why = refusal(url, page.pageUrl, page.server);
  if (why) throw new Error(`refused: ${why}`);
  const init = { cache: "force-cache", signal: AbortSignal.timeout(30_000) } as const;
  const credentials = credentialsFor(url, page.pageUrl);
  let res = await fetchFn(url, { ...init, credentials, redirect: credentials === "include" ? "manual" : "follow" });
  if (res.type === "opaqueredirect") res = await fetchFn(url, { ...init, credentials: "omit", redirect: "follow" });
  const after = res.redirected && res.url ? refusal(res.url, page.pageUrl, page.server) : null;
  if (after) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`refused: redirected to ${res.url}, ${after}`);
  }
  return { status: res.status, mime: res.headers.get("content-type") ?? "", bytes: new Uint8Array(await res.arrayBuffer()) };
}

export function downloadName(url: string, title: string, at: Date): string {
  let host = "page";
  try {
    host = new URL(url).hostname || host;
  } catch {
    // keep "page"
  }
  const words = `${host} ${title}`
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/, "");
  const stamp = at.toISOString().replace(/\.\d+Z$/, "Z").replace(/[:]/g, "-");
  return `page-archiver/${words || "page"}-${stamp}.html`;
}

export async function snapshotTab(env: Env, tabId: number) {
  const target = { tabId, allFrames: true };
  await env.scripting.executeScript({ target, files: CONTENT_FILES });
  const nonce = crypto.randomUUID();
  try {
    const marks: InjectionResult<MarkedFrame[]>[] = await env.scripting.executeScript({
      target,
      func: (n: string) => (globalThis as Api).__pageArchiver?.mark(n) ?? [],
      args: [nonce],
    });
    const marked = marks.flatMap((r) => r.result ?? []);
    const deadline = Date.now() + (env.frameWaitMs ?? 2000);
    for (;;) {
      const ids = await env.scripting.executeScript({ target, func: (n: string) => (globalThis as Api).__pageArchiver?.frameId(n) ?? null, args: [nonce] });
      const waiting = ids.filter((r) => r.frameId !== 0 && !r.result).length;
      if (!waiting || Date.now() >= deadline) break;
      await sleep(50);
    }
    const snaps: InjectionResult<FrameReport | null>[] = await env.scripting.executeScript({
      target,
      func: (n: string) => (globalThis as Api).__pageArchiver?.snapshot(n) ?? null,
      args: [nonce],
    });
    return buildTree({ reports: snaps.map((r) => ({ frameId: r.frameId, report: r.result })), marked, maxDepth: MAX_FRAME_DEPTH });
  } finally {
    await env.scripting.executeScript({ target, func: (n: string) => (globalThis as Api).__pageArchiver?.unmark(n), args: [nonce] }).catch(() => undefined);
  }
}

async function admit(env: Env, doubt: Doubt): Promise<void> {
  env.signal?.throwIfAborted();
  await env.doubt?.(doubt);
  env.signal?.throwIfAborted();
}

async function downloaded(env: Env, id: number): Promise<string> {
  for (;;) {
    const [item] = await env.downloads.search({ id });
    if (!item) throw new Error("Chrome no longer lists it");
    if (item.state === "complete") return item.filename;
    if (item.state === "interrupted") throw new Error(item.error ?? "Chrome gave no reason");
    env.signal?.throwIfAborted();
    await sleep(200);
  }
}

interface Finished {
  url: string;
  title: string;
  html: string;
  filename: string;
  warnings: string[];
}

async function downloadInstead(env: Env, page: Finished, sent: Exclude<Delivery, { kind: "saved" }>): Promise<SaveResult> {
  const { url, title, warnings } = page;
  const mayBeSaved = sent.kind === "unsure";
  const dataUrl = `data:text/html;charset=utf-8;base64,${base64(new TextEncoder().encode(page.html))}`;
  await admit(env, { text: `${sent.reason}; the download had started and may still finish`, look: `${mayBeSaved ? `${LIBRARY} and ` : ""}the download folder` });
  try {
    const downloadId = await env.downloads.download({ url: dataUrl, filename: page.filename, conflictAction: "uniquify", saveAs: false });
    const filename = await downloaded(env, downloadId);
    return { kind: "downloaded", url, title, filename, downloadId, reason: mayBeSaved ? `${sent.reason}. Look in ${LIBRARY} as well` : sent.reason, warnings };
  } catch (err) {
    return { kind: "failed", url, error: `${sent.reason}; the download failed too: ${(err as Error).message}`, ...(mayBeSaved ? { look: LIBRARY } : {}) };
  }
}

export async function saveTab(env: Env, tab: Tab & { id: number }, tags: () => string[]): Promise<SaveResult> {
  const url = tab.url ?? "";
  if (!/^https?:\/\//i.test(url)) return { kind: "failed", url, error: "only http and https pages can be saved" };
  try {
    const server = await serverUrl(env.storage.local);
    pageUrl(url, server);
    const capturedAt = (env.now ?? (() => new Date()))();
    const { tree, loaded, warnings } = await snapshotTab(env, tab.id);
    refuseEnd(tree.url, server);
    if (!samePage(tree.url, url)) return { kind: "failed", url, error: `the tab moved on to ${listedUrl(tree.url)} before the page was read; save it again` };
    const resolver = createResolver({
      recorder: { get: async (u: string) => ({ kind: "miss" as const, url: u }) },
      fallback: (u) => fetchResource(env.fetch, u, { pageUrl: url, server }),
      resourceCap: DEFAULT_RESOURCE_CAP,
      totalCap: DEFAULT_TOTAL_CAP,
    });
    const fetched = new Set([...loaded].map(resourceKey));
    const archive = await assemble({ tree, sourceUrl: url, capturedAt, resolver, fetched: (u) => fetched.has(resourceKey(u)), warnings });
    const title = tree.snap.title.trim() || listedUrl(url);

    const sent = await deliver(env.fetch, env.storage.local, { url, html: archive.html, tags: tags() }, () => admit(env, { text: `the page was already on its way to the library server, so ${MAY_HAVE_SAVED}`, look: LIBRARY }));
    if (sent.kind === "saved") return { kind: "saved", url, title, pageId: sent.pageId, libraryUrl: sent.libraryUrl, warnings: sent.warnings };
    if (sent.kind === "page refused") return { kind: "failed", url, error: sent.reason };
    return await downloadInstead(env, { url, title, html: archive.html, filename: downloadName(url, title, capturedAt), warnings: archive.warnings }, sent);
  } catch (err) {
    return { kind: "failed", url, error: (err as Error).message.split("\n")[0] ?? String(err) };
  }
}
