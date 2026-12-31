import { allElements, getAttr, parseDocument, textOf, type Document } from "./dom.ts";
import { FRAME_ATTRIBUTES } from "./file-base.ts";
import { unescapeCss } from "./inline/css-scan.ts";
import { RefusedUrlError, SERVER_PAGE } from "./page-url.ts";

const WRITE_TOKEN = /^[0-9a-f]{32,}$/;
const NAME = "pa-token";

function hasTokenMeta(doc: Document): boolean {
  return allElements(doc).some((el) => el.tagName === "meta" && getAttr(el, "name") === NAME && WRITE_TOKEN.test(getAttr(el, "content") ?? ""));
}

function percentDecoded(text: string): string {
  return text.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function base64Run(text: string, start: number): string {
  const other = /[^A-Za-z0-9+/ \t\n\r\f]/g;
  other.lastIndex = start;
  const run = text.slice(start, other.exec(text)?.index).replace(/\s/g, "");
  return run.length % 4 === 1 ? run.slice(0, -1) : run;
}

function dataUriHolds(written: string): boolean {
  const text = written.replace(/[\t\n\r]/g, "");
  if (!/data:/i.test(text)) return false;
  const decoded = percentDecoded(text);
  for (const m of decoded.matchAll(/data:[^,]*,/gi)) {
    const start = m.index + m[0].length;
    const body = /;\s*base64\s*,$/i.test(m[0]) ? atob(base64Run(decoded, start)) : decoded.includes(NAME) ? decoded.slice(start) : "";
    if (body.includes(NAME) && holdsServerPage(parseDocument(body))) return true;
    if (body !== "" && body.length < decoded.length && dataUriHolds(body)) return true;
  }
  return false;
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

export function refuseServerPage(doc: Document, topFrame: boolean): void {
  if (hasTokenMeta(doc)) refuse(topFrame ? "the page ends on" : "the page holds");
  if (frameHolds(doc, false)) refuse("the page holds");
}

export function refuseServerFile(doc: Document): void {
  if (holdsServerPage(doc)) refuse("the file holds");
}
