import { listedFor, removeAttr, setAttr, type Element } from "../dom.ts";
import type { CssContext } from "./css.ts";

export interface HtmlContext extends CssContext {
  baseUrl: string;
  pageUrl?: string | undefined;
}

export function fetchable(value: string | null, base: string): string | null {
  if (!value || !value.trim()) return null;
  try {
    const url = new URL(value.trim(), base);
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

export function absoluteLink(value: string, base: string): string {
  const v = value.trim();
  if (!v || v.startsWith("#") || /^javascript:/i.test(v)) return value;
  try {
    return new URL(v, base).href;
  } catch {
    return value;
  }
}

const LINK_ATTRIBUTES: Record<string, string[]> = {
  a: ["href"],
  area: ["href"],
  form: ["action"],
  button: ["formaction"],
  input: ["formaction"],
  blockquote: ["cite"],
  q: ["cite"],
  del: ["cite"],
  ins: ["cite"],
};

export function makeLinksAbsolute(el: Element, base: string, clean = (link: string) => link): void {
  const names = listedFor(LINK_ATTRIBUTES, el.tagName);
  for (const a of el.attrs) if (names.includes(a.name)) a.value = absoluteLink(clean(a.value), base);
}

export const UNFETCHED_ATTRIBUTE_PREFIX = "data-page-archiver-unfetched-";

export function setUnfetchedAside(el: Element, name: string, url: string): void {
  removeAttr(el, name);
  setAttr(el, UNFETCHED_ATTRIBUTE_PREFIX + name, url);
}
