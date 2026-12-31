import type { Facets, PageRecord, VersionRef } from "@page-archiver/library";
import type { Hit } from "@page-archiver/server";

export type { Facet, Facets, PageRecord, VersionRef } from "@page-archiver/library";
export type { Hit } from "@page-archiver/server";

export interface Query {
  q: string;
  site: string;
  tag: string;
  since: string;
  until: string;
  all: boolean;
}

const token = document.querySelector<HTMLMetaElement>('meta[name="pa-token"]')?.content ?? "";

const RESTARTED = "pa serve was restarted, so this tab can no longer change anything: reload the page, then try again";

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function send(method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (method !== "GET") headers["Authorization"] = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }).catch(() => {
    throw new Error("the server did not answer");
  });
  if (res.status === 401) throw new ApiError(RESTARTED, 401);
  if (!res.ok) {
    const said = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new ApiError(said?.error ?? `the server answered with an error (${res.status})`, res.status);
  }
  return res;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await send(method, path, body);
  const data = (await res.json().catch(() => null)) as T | null;
  if (data === null) throw new Error("the server's answer could not be read");
  return data;
}

function localDay(day: string, last: boolean): string {
  const at = new Date(`${day}T00:00:00`);
  if (Number.isNaN(at.getTime())) return day;
  if (last) {
    at.setDate(at.getDate() + 1);
    at.setHours(0, 0, 0, 0);
    at.setTime(at.getTime() - 1);
  }
  const iso = at.toISOString();
  return /^\d{4}-/.test(iso) ? iso : day;
}

function params(query: Query): URLSearchParams {
  const p = new URLSearchParams();
  if (query.q.trim()) p.set("q", query.q.trim());
  if (query.site) p.set("site", query.site);
  if (query.tag) p.set("tag", query.tag);
  if (query.since) p.set("since", localDay(query.since, false));
  if (query.until) p.set("until", localDay(query.until, true));
  if (query.all) p.set("all", "1");
  return p;
}

export function find(query: Query): Promise<Array<PageRecord | Hit>> {
  const p = params(query);
  return p.has("q") ? call<Hit[]>("GET", `/api/search?${p}`) : call<PageRecord[]>("GET", `/api/pages?${p}`);
}

export const facets = () => call<Facets>("GET", "/api/facets");
export const page = (id: string) => call<{ page: PageRecord; versions: VersionRef[] }>("GET", `/api/pages/${encodeURIComponent(id)}`);
export async function mayShow(copy: string): Promise<void> {
  const res = await send("GET", copy);
  await res.body?.cancel();
}
export const remove = (id: string) => call<{ deleted: string }>("DELETE", `/api/pages/${encodeURIComponent(id)}`);
export const recapture = (id: string) => call<{ page: PageRecord; warnings: string[] }>("POST", `/api/pages/${encodeURIComponent(id)}/recapture`);
export const tag = (id: string, add: string[], removeTags: string[] = []) =>
  call<PageRecord>("POST", `/api/pages/${encodeURIComponent(id)}/tags`, { add, remove: removeTags });

export const isHit = (p: PageRecord | Hit): p is Hit => "snippet" in p;
