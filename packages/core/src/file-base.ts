import { allElements, elementsOfTree, getAttr, isHtml, renameElement, serializeDocument, setAttr, tokens, type Document, type Element } from "./dom.ts";
import { absoluteLink, makeLinksAbsolute } from "./inline/links.ts";
import { FRAME_ATTRIBUTES, type Nesting } from "./nesting.ts";

const LOADED_REL = /^stylesheet$|icon/;

function namesThePage(link: Element): boolean {
  const rels = tokens(link, "rel");
  return rels.includes("canonical") && !rels.some((rel) => LOADED_REL.test(rel));
}

interface Page {
  url: string;
  clean: (link: string) => string;
  nesting: Nesting;
}

function ownBase(doc: Document, documentUrl: string, page: Page): string | null {
  const bases = elementsOfTree(doc).filter((e) => e.tagName === "base" && isHtml(e));
  const written = bases.map((e) => getAttr(e, "href")).find((h) => h !== null);
  if (written === undefined) return null;
  const href = page.clean(written);
  if (!URL.canParse(href, documentUrl)) return null;
  const base = new URL(href, documentUrl);
  if (!/^https?:$/.test(base.protocol)) return null;
  base.username = "";
  base.password = "";
  return base.href;
}

function resolveLinks(doc: Document, page: Page, outerBase: string | null, frames = 0): { base: string | null; resolved: boolean } {
  const base = ownBase(doc, outerBase ?? page.url, page) ?? outerBase;
  let resolved = base !== null;
  for (const el of allElements(doc)) {
    if (base) {
      makeLinksAbsolute(el, base, page.clean);
      const canonical = el.tagName === "link" && namesThePage(el) && getAttr(el, "href");
      if (canonical) setAttr(el, "href", absoluteLink(page.clean(canonical), base));
    }
    for (const name of FRAME_ATTRIBUTES) {
      const source = getAttr(el, name);
      if (source === null) continue;
      const frame = page.nesting.parse(source, frames + 1);
      if (!resolveLinks(frame, page, base, frames + 1).resolved) continue;
      setAttr(el, name, serializeDocument(frame));
      resolved = true;
    }
    if (el.tagName === "plaintext" && isHtml(el)) renameElement(el, "pre");
  }
  return { base, resolved };
}

export function resolveByOwnBase(html: string, page: Page): { html: string; base: string | null } {
  const doc = page.nesting.parse(html);
  const { base, resolved } = resolveLinks(doc, page, null);
  return { html: resolved ? serializeDocument(doc) : html, base };
}
