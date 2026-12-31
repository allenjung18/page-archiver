import type { Resource } from "../resources.ts";
import { isHtmlPage, isWholeHtmlPage } from "./datauri.ts";

interface Files {
  get(url: string): Promise<Resource | null>;
  warn(message: string): void;
}

const warned = new WeakSet<Resource>();

export function getSheet(url: string, ctx: Files): Promise<Resource | null> {
  return getFile(url, ctx, isWholeHtmlPage);
}

export async function getAnswer(url: string, ctx: Files, isPage = isHtmlPage): Promise<Resource | null> {
  const res = await ctx.get(url);
  return (res && isPage(res.bytes) && (await res.earlier?.())) || res;
}

export async function getFile(url: string, ctx: Files, isPage = isHtmlPage): Promise<Resource | null> {
  const res = await getAnswer(url, ctx, isPage);
  if (!res || !isPage(res.bytes)) return res;
  if (!warned.has(res)) ctx.warn(`${url}: fetch failed (the answer is an HTML page); set aside`);
  warned.add(res);
  return null;
}
