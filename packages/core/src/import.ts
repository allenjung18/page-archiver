import { TOOL_NAME, TOOL_VERSION } from "./archive.ts";
import type { Archive } from "./capture.ts";
import { documentLang } from "./capture.ts";
import { allElements, parseDocument, rewriteText, serializeDocument, textOf } from "./dom.ts";
import { extractReader, renderReader, type ReaderPageInfo, type ReaderView } from "./extras/reader.ts";
import { finishArchive } from "./finish.ts";
import { UNFETCHED_ATTRIBUTE_PREFIX } from "./inline/links.ts";
import { newPageId, normalizeTags, type PageMeta } from "./meta.ts";
import { dropCredentials, dropCssCredentials, dropLinkCredentials, dropSrcsetCredentials, hasCredentials, hostOf, pageUrl, RefusedUrlError } from "./page-url.ts";
import { sanitizeUntilStable, UnsettledHtmlError, type SanitizeReport } from "./sanitize.ts";
import { canonicalUrl, readStamp, verifyStamp } from "./stamp.ts";

export interface SingleFileHeader {
  url: string | null;
  savedAt: Date | null;
}

export interface SavedHeader extends SingleFileHeader {
  tool: "singlefile" | "page-archiver";
  captureId?: string | undefined;
  warnings: string[];
}

const HEADER_MARK = /saved with SingleFile/i;

export function captureDate(d: Date | null): Date | null {
  if (!d || Number.isNaN(d.getTime())) return null;
  const year = d.getUTCFullYear();
  return year >= 1000 && year <= 9999 ? d : null;
}

export function readSingleFileHeader(html: string): SingleFileHeader | null {
  for (const m of html.slice(0, 64 * 1024).matchAll(/<!--([\s\S]*?)-->/g)) {
    const body = m[1]!;
    if (!HEADER_MARK.test(body)) continue;
    const url = /^\s*url:\s*(\S+)\s*$/m.exec(body)?.[1] ?? null;
    const date = /^\s*saved date:\s*(.+?)\s*$/m.exec(body)?.[1]?.replace(/\s*\([^)]*\)\s*$/, "");
    return { url, savedAt: date ? captureDate(new Date(date)) : null };
  }
  return null;
}

export function readOwnStamp(html: string): SavedHeader | null {
  const s = readStamp(html.slice(0, 256 * 1024));
  if (!s["source-url"] || !s["captured-at"]) return null;
  const at = new Date(s["captured-at"]);
  let warnings: string[] = [];
  try {
    const parsed: unknown = JSON.parse(s["warnings"] ?? "[]");
    if (Array.isArray(parsed)) warnings = parsed.filter((w): w is string => typeof w === "string");
  } catch {
    // an unreadable warnings meta is dropped, never fatal
  }
  return { tool: "page-archiver", url: s["source-url"], savedAt: captureDate(at), captureId: s["capture-id"], warnings };
}

export function readSavedHeader(html: string): SavedHeader | null {
  const own = readOwnStamp(html);
  if (own && verifyStamp(html)) return own;
  const sf = readSingleFileHeader(html);
  if (sf) return { ...sf, tool: "singlefile", warnings: [] };
  return own;
}

export interface ImportOptions {
  url?: string | undefined;
  savedAt?: Date | undefined;
  reader?: boolean | undefined;
  tags?: readonly string[] | undefined;
  id?: string | undefined;
  versionOf?: string | undefined;
  source?: string | undefined;
}

const FRAME_ATTRIBUTES = ["srcdoc", `${UNFETCHED_ATTRIBUTE_PREFIX}srcdoc`];
const CSS_VALUE = /(url|image-set)\(/i;
const NOT_CSS = /^(title|alt|label|summary|placeholder|value|content|href|aria-.*)$/;

function importNotes(header: SavedHeader | null, kept: readonly string[], removed: SanitizeReport, source = "a saved file"): { stamped: string[]; warnings: string[] } {
  const removedNote = removed.elements || removed.attributes ? [`removed ${removed.elements} script elements and ${removed.attributes} script attributes`] : [];
  if (header?.tool === "page-archiver") {
    const stamped = [...kept, ...removedNote];
    return { stamped, warnings: [...stamped] };
  }
  const origin = header ? " (SingleFile)" : "";
  return { stamped: [`imported from a saved file${origin}`, ...removedNote], warnings: [`imported from ${source}${origin}`, ...removedNote] };
}

function readerCopy(view: ReaderView, info: ReaderPageInfo, warnings: string[]): Archive["reader"] {
  try {
    return { view, html: renderReader(view, info) };
  } catch (err) {
    if (!(err instanceof UnsettledHtmlError)) throw err;
    warnings.push(`no reader copy: ${err.message}`);
    return undefined;
  }
}

export function importHtml(html: string, opts: ImportOptions = {}): Archive {
  const header = readSavedHeader(html);
  const url = opts.url ?? header?.url ?? null;
  if (!url) throw new Error("the file does not say which URL it was saved from; pass the URL");
  const savedFrom = header?.url && URL.canParse(header.url) ? new URL(header.url) : null;
  if (savedFrom && hasCredentials(savedFrom) && !opts.url) throw new RefusedUrlError("the file was saved from a URL with a user name or a password, which the archive would keep; pass the URL without them");
  const parsed = pageUrl(url);
  const hosts = new Set([parsed, savedFrom ?? parsed].map(hostOf));
  const unsafe = header?.url?.includes("@") && (!savedFrom || hasCredentials(savedFrom)) ? header.url : null;
  const clean = (text: string) => dropCredentials(unsafe ? text.replaceAll(unsafe, () => parsed.href) : text, hosts);
  const capturedAt = header?.savedAt ?? opts.savedAt ?? new Date();

  const cleanDocument = (markup: string) => {
    const page = parseDocument(markup);
    rewriteText(
      page,
      (text, parent) => (parent === "style" ? dropCssCredentials(clean(text), hosts) : clean(text)),
      (value, name) => {
        if (FRAME_ATTRIBUTES.includes(name)) return serializeDocument(cleanDocument(value));
        const link = dropLinkCredentials(value, parsed.href, hosts);
        if (name.endsWith("srcset")) return dropSrcsetCredentials(link, hosts);
        return name === "style" || (CSS_VALUE.test(link) && !NOT_CSS.test(name)) ? dropCssCredentials(link, hosts) : link;
      },
    );
    return page;
  };
  const { html: settled, removed } = sanitizeUntilStable(html);
  const cleaned = cleanDocument(settled);
  const canonical = canonicalUrl(cleaned);
  const { stamped, warnings } = importNotes(header, header?.warnings.map(clean) ?? [], removed, opts.source);
  const { doc, html: archiveHtml, sha256 } = finishArchive(cleaned, { sourceUrl: parsed.href, canonicalUrl: canonical, capturedAt, captureId: header?.captureId, toolVersion: TOOL_VERSION, warnings: stamped });

  let reader: Archive["reader"];
  if (opts.reader !== false) {
    const view = extractReader(archiveHtml, parsed.href);
    if (view) reader = readerCopy(view, { url: parsed.href, capturedAt }, warnings);
    else warnings.push("no reader copy: no article found in the page");
  }
  const titleEl = allElements(doc).find((e) => e.tagName === "title");
  const docTitle = titleEl ? textOf(titleEl).trim() : "";
  const meta: PageMeta = {
    id: opts.id ?? newPageId(),
    url: parsed.href,
    canonicalUrl: canonical,
    title: reader?.view.title || docTitle || parsed.href,
    byline: reader?.view.byline ?? null,
    site: reader?.view.siteName ?? (parsed.hostname || null),
    excerpt: reader?.view.excerpt ?? null,
    lang: reader?.view.lang ?? documentLang(doc),
    capturedAt: capturedAt.toISOString(),
    ...(opts.versionOf ? { versionOf: opts.versionOf } : {}),
    bytes: { archive: Buffer.byteLength(archiveHtml) },
    sha256,
    tags: normalizeTags(opts.tags ?? []),
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    warnings,
  };
  if (reader) meta.bytes.reader = Buffer.byteLength(reader.html);
  const archive: Archive = {
    html: archiveHtml,
    sourceUrl: parsed.href,
    finalUrl: parsed.href,
    title: meta.title,
    capturedAt,
    sha256,
    warnings,
    meta,
    stats: { recorded: 0, fetched: 0, failed: 0, reused: 0, removed, frames: 0, fontFacesDropped: 0 },
  };
  if (reader) archive.reader = reader;
  return archive;
}
