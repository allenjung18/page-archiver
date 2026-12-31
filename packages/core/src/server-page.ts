import { readingsOf } from "./bytes.ts";
import { allElements, getAttr, parseDocument, textOf, type Document } from "./dom.ts";
import { unescapeCss } from "./inline/css-scan.ts";
import { FRAME_ATTRIBUTES, parseBoundedWithFrames } from "./nesting.ts";
import { RefusedUrlError, SERVER_PAGE } from "./page-url.ts";

const WRITE_TOKEN = /^[0-9a-f]{32,}$/;
const NAME = "pa-token";
const HOLDS_NAMES = /<meta[\s/]|srcdoc/i;
const AMPERSAND = /amp;|#0*38(?!\d);?|#x0*26(?![0-9a-f]);?/gi;
const DATA = /d[\t\n\r]*a[\t\n\r]*t[\t\n\r]*a[\t\n\r]*:/i;
const MAY_DECODE_TO_DATA = /d[\t\n\r]*a[\t\n\r]*t[\t\n\r]*a[\t\n\r]*:|srcdoc|&(?:#0*(?:9|10|13|58|65|68|84|97|100|116)(?!\d)|#x0*(?:[9ad]|3a|[46][14]|[57]4)(?![0-9a-f])|colon;|tab;|newline;)/i;

function hasTokenMeta(doc: Document): boolean {
  return allElements(doc).some((el) => el.tagName === "meta" && getAttr(el, "name") === NAME && WRITE_TOKEN.test(getAttr(el, "content") ?? ""));
}

function percentDecoded(text: string, rounds = 5): string {
  const decoded = text.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return decoded === text || rounds === 1 ? decoded : percentDecoded(decoded, rounds - 1);
}

function base64Run(text: string): string {
  const run = /^[A-Za-z0-9+/\s]*/.exec(text)![0].replace(/\s/g, "");
  return run.length % 4 === 1 ? run.slice(0, -1) : run;
}

function referencesDecoded(text: string): string {
  return text.includes("&") ? textOf(allElements(parseDocument(`<textarea>${text.replaceAll("<", "&lt;")}`)).find((el) => el.tagName === "textarea")!) : text;
}

function namesToken(markup: string, rounds = 5): boolean {
  if (markup.includes(NAME)) return true;
  const decoded = rounds > 1 ? referencesDecoded(markup) : markup;
  return decoded !== markup && namesToken(decoded, rounds - 1);
}

function markupHolds(markup: string): boolean {
  return HOLDS_NAMES.test(markup) && namesToken(markup.replace(AMPERSAND, "")) && holdsServerPage(parseBoundedWithFrames(markup), false);
}

function bodyHolds(type: string, body: string, read: Set<string>, rounds: number): boolean {
  const inBase64 = /;\s*base64\s*,$/i.test(type);
  const bytes = inBase64 ? atob(base64Run(body)) : body;
  const left = inBase64 ? 5 : rounds - 1;
  const seen = `${left} ${bytes}`;
  if (read.has(seen)) return false;
  read.add(seen);
  const pages = readingsOf(bytes).filter((page) => inBase64 || page !== bytes);
  return pages.some((page) => markupHolds(page) || dataUriHolds(page, read, MAY_DECODE_TO_DATA, left));
}

function dataUrisIn(text: string): { type: string; start: number }[] {
  const starts = [...text.matchAll(/data:/gi)].map((scheme) => scheme.index);
  return starts.flatMap((start, i) => {
    const type = /^[^,<>]*,/.exec(text.slice(start, starts[i + 1]))?.[0];
    return type ? [{ type, start }] : [];
  });
}

function dataUriHolds(written: string, read = new Set<string>(), start = DATA, rounds = 5): boolean {
  if (rounds === 0 || !start.test(written)) return false;
  const text = percentDecoded(written.replace(/[\t\n\r]/g, ""));
  const uris = dataUrisIn(text);
  const holds = uris.some((uri, i) => {
    const body = text.slice(uri.start + uri.type.length, uris[i + 1]?.start);
    return markupHolds(body) || bodyHolds(uri.type, body, read, rounds);
  });
  if (holds || rounds === 1) return holds;
  const isPage = start === MAY_DECODE_TO_DATA && rounds === 5 && written.includes("&");
  const decoded = referencesDecoded(isPage ? written : text);
  return (decoded !== text || /[\t\n\r]/.test(text)) && dataUriHolds(decoded, read, start, rounds - 1);
}

const cssHolds = (text: string) => dataUriHolds(text) || (text.includes("\\") && dataUriHolds(unescapeCss(text)));

function frameHolds(doc: Document, dataUris: boolean): boolean {
  return allElements(doc).some((el) =>
    FRAME_ATTRIBUTES.some((name) => {
      const markup = getAttr(el, name);
      return markup !== null && holdsServerPage(parseDocument(markup), dataUris);
    }),
  );
}

function holdsServerPage(doc: Document, dataUris = true): boolean {
  if (hasTokenMeta(doc) || frameHolds(doc, dataUris)) return true;
  return dataUris && allElements(doc).some((el) => el.attrs.some((a) => !FRAME_ATTRIBUTES.includes(a.name) && cssHolds(a.value)) || (el.tagName === "style" && cssHolds(textOf(el))));
}

function refuse(where: string): never {
  throw new RefusedUrlError(`${where} ${SERVER_PAGE}: it is not saved`);
}

export function showsServerPage(doc: Document): boolean {
  return hasTokenMeta(doc) || frameHolds(doc, false);
}

export function refuseServerPage(doc: Document, topFrame: boolean): void {
  if (showsServerPage(doc)) refuse(topFrame && hasTokenMeta(doc) ? "the page ends on" : "the page holds");
}

export function refuseServerFile(doc: Document): void {
  if (holdsServerPage(doc)) refuse("the file holds");
}
