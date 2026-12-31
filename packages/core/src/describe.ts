import { TOOL_NAME, TOOL_VERSION } from "./archive.ts";
import type { Archive } from "./capture.ts";
import { elementsOfTree, getAttr, isElement, isHtml, textOf, type Document } from "./dom.ts";
import { extractReader, renderReader, type ReaderPageInfo } from "./extras/reader.ts";
import { normalizeTags, type PageMeta } from "./meta.ts";
import { listedUrl } from "./nested-login.ts";
import { tooDeepForReader } from "./nesting.ts";

export function documentLang(doc: Document): string | null {
  const html = doc.childNodes.find((n) => isElement(n) && n.tagName === "html");
  const lang = html && isElement(html) ? getAttr(html, "lang")?.trim() : undefined;
  return lang || null;
}

export function documentTitle(doc: Document): string {
  const title = elementsOfTree(doc).find((e) => e.tagName === "title" && isHtml(e));
  return title ? textOf(title) : "";
}

export function makeReader({ doc, html }: Pick<PageFacts, "doc" | "html">, readAt: string, info: ReaderPageInfo, warn: (m: string) => void, base = readAt): Archive["reader"] {
  const tooDeep = tooDeepForReader(doc);
  if (tooDeep) {
    warn(tooDeep);
    return undefined;
  }
  const view = extractReader(html, readAt, base);
  if (view) return { view, html: renderReader(view, info) };
  warn("no reader copy: no article found in the page");
  return undefined;
}

function finalHost(finalUrl: string, sourceUrl: string): string | null {
  try {
    return new URL(finalUrl || sourceUrl).hostname || null;
  } catch {
    return new URL(sourceUrl).hostname;
  }
}

export interface PageFacts extends Pick<Archive, "html" | "sourceUrl" | "finalUrl" | "title" | "capturedAt" | "sha256" | "warnings" | "mhtml" | "png" | "pdf"> {
  id: string;
  canonicalUrl: string | null;
  doc: Document;
  reader?: Archive["reader"] | undefined;
  sourceSha256?: string | undefined;
  versionOf?: string | undefined;
  tags?: readonly string[] | undefined;
}

export function describePage(page: PageFacts): PageMeta {
  const { sourceUrl, reader, mhtml, png, pdf } = page;
  const meta: PageMeta = {
    id: page.id,
    url: sourceUrl,
    canonicalUrl: page.canonicalUrl,
    title: reader?.view.title || page.title.trim() || listedUrl(sourceUrl),
    byline: reader?.view.byline ?? null,
    site: reader?.view.siteName ?? finalHost(page.finalUrl, sourceUrl),
    excerpt: reader?.view.excerpt ?? null,
    lang: reader?.view.lang ?? documentLang(page.doc),
    capturedAt: page.capturedAt.toISOString(),
    ...(page.versionOf ? { versionOf: page.versionOf } : {}),
    bytes: { archive: Buffer.byteLength(page.html) },
    sha256: page.sha256,
    ...(page.sourceSha256 ? { sourceSha256: page.sourceSha256 } : {}),
    tags: normalizeTags(page.tags ?? []),
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    warnings: page.warnings,
  };
  if (reader) meta.bytes.reader = Buffer.byteLength(reader.html);
  if (mhtml !== undefined) meta.bytes.mhtml = Buffer.byteLength(mhtml);
  if (png) meta.bytes.png = png.length;
  if (pdf) meta.bytes.pdf = pdf.length;
  return meta;
}
