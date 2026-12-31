import { base64, utf8 } from "../bytes.ts";

const GENERIC = new Set(["", "application/octet-stream", "binary/octet-stream", "text/plain"]);

export function normalizeMime(mime: string | undefined | null): string {
  const base = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return base;
}

export function sniffMime(bytes: Uint8Array): string | null {
  const b = bytes;
  const starts = (sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  if (starts([0x00, 0x00, 0x01, 0x00])) return "image/x-icon";
  if (starts([0x77, 0x4f, 0x46, 0x32])) return "font/woff2";
  if (starts([0x77, 0x4f, 0x46, 0x46])) return "font/woff";
  if (starts([0x00, 0x01, 0x00, 0x00]) || starts([0x4f, 0x54, 0x54, 0x4f])) return "font/ttf";
  if (starts([0x66, 0x74, 0x79, 0x70], 4) && starts([0x61, 0x76, 0x69, 0x66], 8)) return "image/avif";
  const head = utf8(b.subarray(0, 256)).trimStart().toLowerCase();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "image/svg+xml";
  return null;
}

const PAGE_START = /^<(?:!doctype\s+html|(?:html|head|body|title|meta)(?=[\s/>]))/i;
const FRAGMENT_START =
  /^<(?:link|base|script|noscript|iframe|div|main|section|article|header|footer|nav|aside|form|table|h[1-6]|p|a|b|i|span|center|font|br|hr|ul|ol|dl|pre|img|button|strong)(?=[\s/>])/i;

export function isWholeHtmlPage(bytes: Uint8Array): boolean {
  return PAGE_START.test(firstMarkup(bytes));
}

export function isHtmlPage(bytes: Uint8Array): boolean {
  const start = firstMarkup(bytes);
  return PAGE_START.test(start) || FRAGMENT_START.test(start);
}

function firstMarkup(bytes: Uint8Array): string {
  let at = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (bytes[at] === 0x20 || (bytes[at]! >= 0x09 && bytes[at]! <= 0x0d)) at++;
  if (bytes[at] !== 0x3c) return "";
  const text = utf8(bytes.subarray(at));
  let start = 0;
  for (;;) {
    while (/\s/.test(text.charAt(start))) start++;
    const close = text.startsWith("<!--", start) ? "-->" : text.startsWith("<?", start) ? "?>" : null;
    if (!close) return text.slice(start, start + 64);
    const end = text.indexOf(close, start + 2);
    if (end === -1) return "";
    start = end + close.length;
  }
}

const MIME_TYPE = /^[\w.+-]+\/[\w.+-]+$/;

export function effectiveMime(mime: string | undefined | null, bytes: Uint8Array): string {
  const written = normalizeMime(mime);
  const declared = MIME_TYPE.test(written) ? written : "";
  if (!GENERIC.has(declared)) return declared;
  return sniffMime(bytes) ?? (declared || "application/octet-stream");
}

const DECODED_BY_SIGNATURE = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/x-icon", "image/avif"];

export function imageMime(mime: string | undefined | null, bytes: Uint8Array): string | null {
  if (isHtmlPage(bytes)) return null;
  const type = effectiveMime(mime, bytes);
  if (type.startsWith("image/")) return type;
  const sniffed = sniffMime(bytes);
  return sniffed && DECODED_BY_SIGNATURE.includes(sniffed) ? sniffed : null;
}

export function toDataUri(bytes: Uint8Array, mime: string | undefined | null): string {
  const type = effectiveMime(mime, bytes);
  const charset = type.startsWith("text/") || type === "image/svg+xml" ? ";charset=utf-8" : "";
  return `data:${type}${charset};base64,${base64(bytes)}`;
}

const UNRESERVED = new Set([..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"].map((c) => c.charCodeAt(0)));

export function toListDataUri(bytes: Uint8Array, mime: string | undefined | null): string {
  const parts: string[] = [];
  for (const b of bytes) parts.push(UNRESERVED.has(b) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`);
  return `data:${effectiveMime(mime, bytes)},${parts.join("")}`;
}

export function dataUriLength(n: number, mime: string): number {
  return `data:${mime};base64,`.length + 4 * Math.ceil(n / 3);
}
