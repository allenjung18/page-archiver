import { allElements, elementsOfTree, getAttr, isHtml, parseDocument, serializeDocument, setAttr, tokens, type Document } from "./dom.ts";
import { absoluteLink, makeLinksAbsolute, UNFETCHED_ATTRIBUTE_PREFIX } from "./inline/links.ts";

export const FRAME_ATTRIBUTES = ["srcdoc", `${UNFETCHED_ATTRIBUTE_PREFIX}srcdoc`];

function ownBase(doc: Document, documentUrl: string): string | null {
  const bases = elementsOfTree(doc).filter((e) => e.tagName === "base" && isHtml(e));
  const href = bases.map((e) => getAttr(e, "href")).find((h) => h !== null);
  if (href === undefined || !URL.canParse(href, documentUrl)) return null;
  const base = new URL(href, documentUrl);
  if (!/^https?:$/.test(base.protocol)) return null;
  base.username = "";
  base.password = "";
  return base.href;
}

function resolveLinks(doc: Document, pageUrl: string, outerBase: string | null): boolean {
  const base = ownBase(doc, outerBase ?? pageUrl) ?? outerBase;
  let resolved = base !== null;
  for (const el of allElements(doc)) {
    if (base) {
      makeLinksAbsolute(el, base);
      if (el.tagName === "link" && tokens(el, "rel").includes("canonical")) setAttr(el, "href", absoluteLink(getAttr(el, "href") ?? "", base));
    }
    for (const name of FRAME_ATTRIBUTES) {
      const source = getAttr(el, name);
      if (source === null) continue;
      const frame = parseDocument(source);
      if (!resolveLinks(frame, pageUrl, base)) continue;
      setAttr(el, name, serializeDocument(frame));
      resolved = true;
    }
  }
  return resolved;
}

export function resolveByOwnBase(html: string, pageUrl: string): string {
  const doc = parseDocument(html);
  return resolveLinks(doc, pageUrl, null) ? serializeDocument(doc) : html;
}
