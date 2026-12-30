import { SERVER_KEY } from "./protocol.ts";
import type { StorageArea } from "./chrome.ts";

export const DEFAULT_SERVER = "http://127.0.0.1:47320/";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface CaptureUpload {
  url: string;
  html: string;
  tags: string[];
}

export type Delivery =
  | { kind: "saved"; pageId: string; libraryUrl: string; warnings: string[] }
  | { kind: "unreachable"; reason: string }
  | { kind: "page refused"; reason: string }
  | { kind: "refused"; reason: string }
  | { kind: "unsure"; reason: string };

export async function serverUrl(store: StorageArea): Promise<string> {
  const v = (await store.get(SERVER_KEY))[SERVER_KEY];
  return normalizeServer(typeof v === "string" ? v : "") ?? DEFAULT_SERVER;
}

export function normalizeServer(value: string): string | null {
  try {
    const u = new URL(value.trim());
    if (!/^https?:$/.test(u.protocol)) return null;
    return `${u.origin}/`;
  } catch {
    return null;
  }
}

export function tokenFromPage(html: string): string | null {
  return /<meta name="pa-token" content="([0-9a-f]{32,})">/.exec(html)?.[1] ?? null;
}

export const ANSWER_TIMEOUT_MS = 120_000;

export const MAY_HAVE_SAVED = "it may have saved the page as well";

function call(fetchFn: Fetch, url: string, init: RequestInit): Promise<Response> {
  return fetchFn(url, { ...init, credentials: "omit", cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS) });
}

const timedOut = (err: unknown) => (err as Error).name === "TimeoutError";
const NO_ANSWER = `the library server did not answer in ${ANSWER_TIMEOUT_MS / 1000} s`;

async function pair(fetchFn: Fetch, server: string): Promise<{ token: string } | Delivery> {
  try {
    const res = await call(fetchFn, server, { method: "GET" });
    if (res.type === "opaqueredirect") return { kind: "refused", reason: `could not pair with ${server}: it sends the request on to another address; set that address as the server` };
    const token = res.ok ? tokenFromPage(await res.text()) : null;
    return token ? { token } : { kind: "refused", reason: `could not pair with ${server}: its page gave no token (HTTP ${res.status})` };
  } catch (err) {
    return { kind: "unreachable", reason: `${timedOut(err) ? NO_ANSWER : "the library server is not running"} (${server}: ${(err as Error).message})` };
  }
}

async function errorOf(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === "string") return body.error;
  } catch {
    // not JSON
  }
  return null;
}

async function refusalOf(res: Response): Promise<Delivery> {
  const error = await errorOf(res);
  if (res.status === 400 && error) return { kind: "page refused", reason: error };
  const reason = `HTTP ${res.status}${error ? `: ${error}` : ""}`;
  if (res.status < 500) return { kind: "refused", reason };
  return { kind: "unsure", reason: error ? reason : `the library server answered ${reason}, and ${MAY_HAVE_SAVED}` };
}

export async function deliver(fetchFn: Fetch, store: StorageArea, upload: CaptureUpload, beforePost?: () => Promise<void>): Promise<Delivery> {
  const server = await serverUrl(store);
  const paired = await pair(fetchFn, server);
  if (!("token" in paired)) return paired;
  await beforePost?.();
  try {
    const res = await call(fetchFn, new URL("api/save", server).href, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${paired.token}` },
      body: JSON.stringify(upload),
    });
    if (!res.ok) return await refusalOf(res);
    const body = (await res.json()) as { page: { id: string }; warnings?: string[] };
    return { kind: "saved", pageId: body.page.id, libraryUrl: server, warnings: body.warnings ?? [] };
  } catch (err) {
    const what = timedOut(err) ? NO_ANSWER : "the library server's answer was lost";
    return { kind: "unsure", reason: `${what}, so ${MAY_HAVE_SAVED} (${(err as Error).message})` };
  }
}
