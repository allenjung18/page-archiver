import { readingsOf } from "./bytes.ts";
import { allElements, getAttr, parseDocument, textOf, type Document } from "./dom.ts";
import { imageSetStrings, unescapeCss, urlTokens } from "./inline/css-scan.ts";
import { FRAME_ATTRIBUTES, type Nesting } from "./nesting.ts";
import { RefusedUrlError, SERVER_PAGE } from "./page-url.ts";

const WRITE_TOKEN = /^[0-9a-f]{32,}$/;
const NAME = "pa-token";
const HOLDS_NAMES = /<meta[\s/]|srcdoc/i;
const AMPERSAND = /amp;|#0*38(?!\d);?|#x0*26(?![0-9a-f]);?/gi;
const DATA = /d[\t\n\r]*a[\t\n\r]*t[\t\n\r]*a[\t\n\r]*:/i;
const MAY_DECODE_TO_DATA = /d[\t\n\r]*a[\t\n\r]*t[\t\n\r]*a[\t\n\r]*:|srcdoc|&(?:#0*(?:9|10|13|58|65|68|84|97|100|116)(?!\d)|#x0*(?:[9ad]|3a|[46][14]|[57]4)(?![0-9a-f])|colon;|tab;|newline;)/i;

const BASE64_TYPE = /;\s*base64\s*,/i;
const mayBeJapanese = (text: string) => text.includes("\x1b") || /%1b/i.test(text);
const ADDRESS_LEVELS = 5;

interface Search {
  nesting: Nesting;
  read: Map<string, number>;
}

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

const mayHoldMeta = (markup: string) => HOLDS_NAMES.test(markup) && namesToken(markup.replace(/[\t\n\r]/g, "").replace(AMPERSAND, ""));

function markupHolds(markup: string, search: Search, levels: number): boolean {
  if (!mayHoldMeta(markup) && !(levels && markup.includes("%") && mayHoldMeta(percentDecoded(markup)))) return false;
  if ((search.read.get(markup) ?? -1) >= levels) return false;
  search.read.set(markup, levels);
  return holdsServerPage(search.nesting.parseWithFrames(markup), search, levels);
}

function bodyHolds(type: string, body: string, search: Search, levels: number, read: Set<string>, rounds: number): boolean {
  const inBase64 = /;\s*base64\s*,$/i.test(type);
  const bytes = inBase64 ? atob(base64Run(body)) : body;
  const left = inBase64 ? 5 : rounds - 1;
  const seen = `${left} ${bytes}`;
  if (read.has(seen)) return false;
  read.add(seen);
  const pages = readingsOf(bytes).filter((page) => inBase64 || page !== bytes);
  return pages.some((page) => markupHolds(page, search, levels) || dataUriHolds(page, search, levels, read, MAY_DECODE_TO_DATA, left));
}

function dataUrisIn(text: string): { type: string; body: string }[] {
  const starts = [...text.matchAll(/data:/gi)].map((scheme) => scheme.index);
  const uris: { type: string; body: string }[] = [];
  let end: number | undefined;
  for (let i = starts.length - 1; i >= 0; i--) {
    const start = starts[i]!;
    const piece = text.slice(start, starts[i + 1]);
    const plain = piece.indexOf(",") + 1;
    if (!plain) continue;
    const isAddress = !/[<>]/.test(piece.slice(0, plain));
    uris.push({ type: piece.slice(0, plain), body: isAddress ? text.slice(start + plain, end) : piece.slice(plain) });
    if (isAddress) end = start;
    const inBase64 = BASE64_TYPE.exec(piece);
    const encoded = inBase64 ? inBase64.index + inBase64[0].length : plain;
    if (encoded > plain) uris.push({ type: piece.slice(0, encoded), body: piece.slice(encoded) });
  }
  return uris;
}

function dataUriHolds(written: string, search: Search, levels: number, read = new Set<string>(), start = DATA, rounds = 5): boolean {
  if (rounds === 0 || !start.test(written)) return false;
  const text = percentDecoded(written.replace(/[\t\n\r]/g, ""));
  const holds = dataUrisIn(text).some(({ type, body }) => markupHolds(body, search, 0) || bodyHolds(type, body, search, levels, read, rounds));
  if (holds || rounds === 1) return holds;
  const isPage = start === MAY_DECODE_TO_DATA && rounds === 5 && written.includes("&");
  const decoded = referencesDecoded(isPage ? written : text);
  return (decoded !== text || /[\t\n\r]/.test(text)) && dataUriHolds(decoded, search, levels, read, start, rounds - 1);
}

function addressHolds(written: string, search: Search, levels: number): boolean {
  const address = written.replace(/^[\0- ]+|[\t\n\r]/g, "");
  const type = /^data:[^,]*,/i.exec(address)?.[0];
  if (!type) return false;
  const body = percentDecoded(address.slice(type.length), 1);
  return markupHolds(body, search, levels) || bodyHolds(type, body, search, levels, new Set(), ADDRESS_LEVELS);
}

function wholeAddressHolds(text: string, search: Search, levels: number): boolean {
  const read = percentDecoded(unescapeCss(text).replace(/[\t\n\r]/g, "")).replaceAll("\0", "").replace(/[\t\n\r]/g, "");
  if (!mayBeJapanese(read) && !namesToken(read.replace(AMPERSAND, ""))) return false;
  const inCss = [...urlTokens(text), ...imageSetStrings(text)].map((ref) => unescapeCss(ref.raw));
  return [text, ...text.split(/\s+/), ...inCss].some((address) => addressHolds(address, search, levels));
}

function textHolds(text: string, search: Search, levels: number): boolean {
  const unescaped = unescapeCss(text);
  if (DATA.test(unescaped) && wholeAddressHolds(text, search, levels - 1)) return true;
  if (dataUriHolds(text, search, levels - 1)) return true;
  return unescaped !== text && dataUriHolds(unescaped, search, levels - 1);
}

function frameHolds(doc: Document, search?: Search, levels = 0): boolean {
  return allElements(doc).some((el) =>
    FRAME_ATTRIBUTES.some((name) => {
      const markup = getAttr(el, name);
      return markup !== null && holdsServerPage(parseDocument(markup), search, levels);
    }),
  );
}

function holdsServerPage(doc: Document, search?: Search, levels = 0): boolean {
  if (hasTokenMeta(doc) || frameHolds(doc, search, levels)) return true;
  if (!search || !levels) return false;
  const holds = (text: string) => textHolds(text, search, levels);
  return allElements(doc).some((el) => el.attrs.some((a) => !FRAME_ATTRIBUTES.includes(a.name) && holds(a.value)) || (el.tagName === "style" && holds(textOf(el))));
}

function refuse(where: string): never {
  throw new RefusedUrlError(`${where} ${SERVER_PAGE}: it is not saved`);
}

export function showsServerPage(doc: Document): boolean {
  return holdsServerPage(doc);
}

export function refuseServerPage(doc: Document, topFrame: boolean): void {
  if (showsServerPage(doc)) refuse(topFrame && hasTokenMeta(doc) ? "the page ends on" : "the page holds");
}

export function refuseServerFile(doc: Document, nesting: Nesting): void {
  if (holdsServerPage(doc, { nesting, read: new Map() }, ADDRESS_LEVELS)) refuse("the file holds");
}
