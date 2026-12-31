import type { Resource } from "../resources.ts";
import { isHtmlPage } from "./datauri.ts";

interface Files {
  get(url: string): Promise<Resource | null>;
  warn(message: string): void;
}

const warned = new WeakSet<Resource>();

export async function getFile(url: string, ctx: Files): Promise<Resource | null> {
  const res = await ctx.get(url);
  if (!res || !isHtmlPage(res.bytes)) return res;
  if (!warned.has(res)) ctx.warn(`${url}: fetch failed (the answer is an HTML page); set aside`);
  warned.add(res);
  return null;
}
