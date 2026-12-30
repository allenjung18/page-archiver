import { createHash } from "node:crypto";
import { allElements, createElement, detach, getAttr, tokens, type Document, type Element } from "./dom.ts";
import { dropCredentials } from "./page-url.ts";

export const STAMP_PREFIX = "page-archiver:";
const ZERO_HASH = "0".repeat(64);
const ESCAPED: Readonly<Record<string, string>> = { "&quot;": "\"", "&amp;": "&", "&nbsp;": "\u00a0" };
const STAMP_META = /^<meta name="page-archiver:([a-z0-9-]+)" content="([^"]*)">/;
const BETWEEN_TAGS = /[\t\n\f\r ]+|<!--(?:-?>|[\s\S]*?--!?>)|<!doctype[^>]*>/iy;
const IN_TAG = /[\t\n\f\r /]+|[^\t\n\f\r />][^\t\n\f\r />=]*(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'|(?![\t\n\f\r "'])[^\t\n\f\r >]*)|(?![\t\n\f\r ]*=))/y;

export interface StampInfo {
  sourceUrl: string;
  canonicalUrl?: string | null;
  capturedAt: Date;
  captureId?: string | undefined;
  toolVersion: string;
  warnings?: readonly string[] | undefined;
}

export function canonicalUrl(doc: Document): string | null {
  const link = allElements(doc).find((e) => e.tagName === "link" && tokens(e, "rel").includes("canonical"));
  return dropCredentials((link && getAttr(link, "href")) || "") || null;
}

function head(doc: Document): Element {
  const html = doc.childNodes.find((n): n is Element => "tagName" in n && n.tagName === "html");
  const h = html?.childNodes.find((n): n is Element => "tagName" in n && n.tagName === "head");
  if (!h) throw new Error("document has no <head>");
  return h;
}

export function stamp(doc: Document, info: StampInfo): void {
  const h = head(doc);
  for (const el of allElements(h)) {
    if (el.tagName !== "meta") continue;
    const name = getAttr(el, "name") ?? "";
    const equiv = (getAttr(el, "http-equiv") ?? "").toLowerCase();
    if (getAttr(el, "charset") !== null || equiv === "content-type" || name.startsWith(STAMP_PREFIX)) detach(el);
  }
  const metas: Element[] = [createElement("meta", { charset: "utf-8" })];
  const add = (name: string, content: string) => metas.push(createElement("meta", { name: STAMP_PREFIX + name, content }));
  add("source-url", info.sourceUrl);
  if (info.canonicalUrl) add("canonical-url", info.canonicalUrl);
  add("captured-at", info.capturedAt.toISOString());
  if (info.captureId) add("capture-id", info.captureId);
  add("tool-version", info.toolVersion);
  if (info.warnings?.length) add("warnings", JSON.stringify(info.warnings));
  add("sha256", ZERO_HASH);
  for (const m of metas) m.parentNode = h;
  h.childNodes.unshift(...metas);
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function skip(html: string, from: number, token: RegExp): number {
  token.lastIndex = from;
  let at = from;
  while (token.test(html)) at = token.lastIndex;
  return at;
}

interface Span {
  at: number;
  end: number;
}

interface StampMeta extends Span {
  name: string;
  content: string;
}

function nextTag(html: string, from: number, name: string): Span | null {
  const at = skip(html, from, BETWEEN_TAGS);
  const inside = at + name.length + 1;
  if (html.slice(at, inside).toLowerCase() !== `<${name}` || !/[\t\n\f\r />]/.test(html.charAt(inside))) return null;
  return { at, end: skip(html, inside, IN_TAG) + 1 };
}

function ownMetas(html: string): StampMeta[] {
  let from = html.startsWith("\ufeff") ? 1 : 0;
  for (const name of ["html", "head"]) from = nextTag(html, from, name)?.end ?? from;
  const out: StampMeta[] = [];
  for (let tag = nextTag(html, from, "meta"); tag; tag = nextTag(html, tag.end, "meta")) {
    const m = STAMP_META.exec(html.slice(tag.at, tag.end));
    if (!m) continue;
    out.push({ ...tag, name: m[1]!, content: m[2]! });
    if (m[1] === "sha256") break;
  }
  return out;
}

function findHash(html: string): StampMeta | null {
  return ownMetas(html).find((m) => m.name === "sha256") ?? null;
}

const withHash = (html: string, { at, end }: Span, hash: string): string =>
  `${html.slice(0, at)}<meta name="page-archiver:sha256" content="${hash}">${html.slice(end)}`;

export function finalizeStamp(html: string): { html: string; sha256: string } {
  const found = findHash(html);
  if (found?.content !== ZERO_HASH) throw new Error("archive has no unfilled page-archiver:sha256 meta");
  const hash = sha256(html);
  return { html: withHash(html, found, hash), sha256: hash };
}

export function verifyStamp(html: string): boolean {
  const found = findHash(html);
  return found !== null && sha256(withHash(html, found, ZERO_HASH)) === found.content;
}

export function readStamp(html: string): Record<string, string> {
  return Object.fromEntries(ownMetas(html).map((m) => [m.name, m.content.replace(/&(?:quot|amp|nbsp);/g, (escape) => ESCAPED[escape]!)]));
}
