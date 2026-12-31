import { LAZY_SRC_ATTRIBUTES } from "@page-archiver/serializer";
import { TOOL_VERSION } from "./archive.ts";
import type { Archive } from "./capture.ts";
import { describePage, documentTitle, makeReader } from "./describe.ts";
import { isDeeperThan, parseDocument, rewriteText, serializeDocument, type Document } from "./dom.ts";
import { resolveByOwnBase } from "./file-base.ts";
import type { ReaderPageInfo } from "./extras/reader.ts";
import { UNFETCHED_ATTRIBUTE_PREFIX } from "./inline/links.ts";
import { finishArchive } from "./finish.ts";
import { newPageId } from "./meta.ts";
import { BROWSER_LEVELS, FRAME_ATTRIBUTES } from "./nesting.ts";
import { dropCredentials, dropCssCredentials, dropLinkCredentials, dropSrcsetCredentials, dropTextCredentials, hasCredentials, hostOf, pageUrl, RefusedUrlError } from "./page-url.ts";
import { sanitizeUntilStable, UnsettledHtmlError, URL_ATTRIBUTES, type ScriptReport } from "./sanitize.ts";
import { refuseServerFile } from "./server-page.ts";
import { secretCleaner } from "./set-aside.ts";
import { canonicalUrl, readStamp, sha256 as hashOf, verifyStamp } from "./stamp.ts";

export interface SingleFileHeader {
  url: string | null;
  savedAt: Date | null;
}

export interface SavedHeader extends SingleFileHeader {
  tool: "singlefile" | "page-archiver";
  captureId?: string | undefined;
  edited?: boolean | undefined;
  warnings: string[];
}

const HEADER_MARK = /saved with SingleFile/i;
const STAMP_REACH = 256 * 1024;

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
  const s = readStamp(html.slice(0, STAMP_REACH));
  if (!s["source-url"]) return null;
  const at = new Date(s["captured-at"] ?? "");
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
  const edited = "tool-version" in readStamp(html.slice(0, STAMP_REACH)) || (own !== null && !html.includes("</head>"));
  const sf = readSingleFileHeader(html);
  if (sf) return { ...sf, tool: "singlefile", edited, warnings: [] };
  return own && { ...own, edited };
}

export interface ImportOptions {
  url?: string | undefined;
  savedAt?: Date | undefined;
  reader?: boolean | undefined;
  tags?: readonly string[] | undefined;
  id?: string | undefined;
  versionOf?: string | undefined;
  source?: string | undefined;
  sourceSha256?: string | undefined;
}

const CSS_VALUE = /(url|image-set)\(/i;
const LINKS = new Set([...URL_ATTRIBUTES, "longdesc", "lowsrc", ...LAZY_SRC_ATTRIBUTES, "data-href", "data-url"].flatMap((name) => [name, UNFETCHED_ATTRIBUTE_PREFIX + name]));
const NOT_CSS = /^(title|alt|label|summary|placeholder|value|content|href|aria-.*)$/;

function importNotes(header: SavedHeader | null, kept: readonly string[], removed: ScriptReport & { secrets: number }, source = "a saved file"): { stamped: string[]; warnings: string[] } {
  const notes: string[] = [];
  if (header?.edited) notes.push("the file does not match its own hash: it was edited or cut short after it was saved");
  if (removed.elements || removed.attributes) notes.push(`removed ${removed.elements} script elements and ${removed.attributes} script attributes`);
  if (removed.documents) notes.push(`removed ${removed.documents} data: documents`);
  if (removed.secrets) notes.push(`removed the values of ${removed.secrets} secret ${removed.secrets === 1 ? "field" : "fields"}`);
  if (header?.tool === "page-archiver") {
    const stamped = [...new Set([...kept, ...notes])];
    return { stamped, warnings: [...stamped] };
  }
  const origin = header ? " (SingleFile)" : "";
  return { stamped: [`imported from a saved file${origin}`, ...notes], warnings: [`imported from ${source}${origin}`, ...notes] };
}

function readerCopy(doc: Document, html: string, info: ReaderPageInfo, base: string | null, warnings: string[]): Archive["reader"] {
  if (isDeeperThan(doc, BROWSER_LEVELS)) {
    warnings.push(`no reader copy: the page has more than ${BROWSER_LEVELS} elements one inside the other`);
    return undefined;
  }
  try {
    return makeReader(html, info.url, info, (m) => warnings.push(m), base ?? info.url);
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

  const cleanDocument = (page: Document): Document => {
    rewriteText(
      page,
      (text, parent) => (parent === "style" ? dropCssCredentials(clean(text), hosts) : clean(text)),
      (value, name) => {
        if (FRAME_ATTRIBUTES.includes(name)) return serializeDocument(cleanDocument(parseDocument(value)));
        const link = (LINKS.has(name) ? dropLinkCredentials : dropTextCredentials)(value, parsed.href, hosts);
        if (name.endsWith("srcset")) return dropSrcsetCredentials(link, hosts);
        return name === "style" || (CSS_VALUE.test(link) && !NOT_CSS.test(name)) ? dropCssCredentials(link, hosts) : link;
      },
    );
    return page;
  };
  const { html: resolved, base } = resolveByOwnBase(html, { url: parsed.href, clean: (link) => dropLinkCredentials(clean(link), parsed.href, hosts) });
  let secrets = 0;
  const { doc: settled, removed, scripts } = sanitizeUntilStable(resolved, secretCleaner(() => secrets++));
  refuseServerFile(settled);
  const cleaned = cleanDocument(settled);
  const canonical = canonicalUrl(cleaned);
  const { stamped, warnings } = importNotes(header, header?.warnings.map(clean) ?? [], { ...scripts, secrets }, opts.source);
  const { doc, html: archiveHtml, sha256 } = finishArchive(cleaned, { sourceUrl: parsed.href, canonicalUrl: canonical, capturedAt, captureId: header?.captureId, toolVersion: TOOL_VERSION, warnings: stamped });

  const reader = opts.reader === false ? undefined : readerCopy(doc, archiveHtml, { url: parsed.href, capturedAt }, base, warnings);
  const page = { html: archiveHtml, sourceUrl: parsed.href, finalUrl: parsed.href, capturedAt, sha256, warnings };
  const { id = newPageId(), sourceSha256 = hashOf(html), versionOf, tags } = opts;
  const meta = describePage({ ...page, id, canonicalUrl: canonical, title: documentTitle(doc), doc, reader, sourceSha256, versionOf, tags });
  const archive: Archive = {
    ...page,
    title: meta.title,
    meta,
    stats: { recorded: 0, fetched: 0, failed: 0, reused: 0, removed, frames: 0, fontFacesDropped: 0 },
  };
  if (reader) archive.reader = reader;
  return archive;
}
