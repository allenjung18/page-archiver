import { isServer } from "./hosts.ts";
import { afterToken, customPropertyStrings, imageSetStrings, isImportAt, skipSpaceAndComments, stringAt, unescapeCss, urlTokens, type CssRef } from "./inline/css-scan.ts";

export class RefusedUrlError extends Error {}

const CREDENTIALS = "a URL with a user name or a password, which the archive would keep";
export const SERVER_PAGE = "a page of the page-archiver server, which carries the write token";

export function hasCredentials(u: URL): boolean {
  return Boolean(u.username || u.password);
}

const HOST = String.raw`([^\s\\/?#"'<>(),;@&%]+)`;
const WRITTEN = new RegExp(String.raw`(https?:[\\/]*)[^\s\\/?#"<>]{0,1024}@${HOST}`, "gi");
const GAP = String.raw`[\t\n\r]*`;
const LINK = new RegExp(String.raw`^([^\w\\/]*(?:${[..."http"].join(GAP)}${GAP}(?:s${GAP})?:)?[\\/\t\n\r]*)[^\\/?#]*@`, "i");
const OPENED_FROM_DISK = "file:///";
const ANY_WEB_PAGE = "https://page.invalid/";
const noScheme = (end: string) => String.raw`[\\/]{2,})[^\s\\/?#"<>${end}]{0,1024}@${HOST}`;
const SRCSET = new RegExp(String.raw`((?:^|\s)(?:[\d.e+-]+[wxh])?,*${noScheme("")}`, "gi");
const CSS_STRING = String.raw`(?<!(?<![\w.#-])content\s*:[^;{}(*]{0,200})`;
const CSS = [String.raw`(url\(\s*${noScheme("'()")}`, String.raw`(${CSS_STRING}"\s*${noScheme("")}`, String.raw`(${CSS_STRING}'\s*${noScheme("'")}`].map((form) => new RegExp(form, "gi"));
const ENCODED = new RegExp(String.raw`(https?(?::|%3A)(?:/|%2F){2})(?:[^\s\\/?#"<>&%]|%(?!2F|3F|23)[0-9A-F]{2}){0,1024}(?:@|%40)${HOST}`, "gi");

export function hostOf(u: URL): string {
  return u.hostname.replace(/\.$/, "");
}

function hostIn(hosts: ReadonlySet<string>, url: string): boolean {
  return URL.canParse(url) && hosts.has(hostOf(new URL(url)));
}

const dropFor = (hosts?: ReadonlySet<string>) => (whole: string, start: string, host: string) => (!hosts || hostIn(hosts, `http://${host}`) ? start + host : whole);

export function dropCredentials(text: string, hosts?: ReadonlySet<string>): string {
  return text.replace(WRITTEN, dropFor(hosts)).replace(ENCODED, dropFor(hosts));
}

export function dropSrcsetCredentials(value: string, hosts: ReadonlySet<string>): string {
  return value.replace(SRCSET, dropFor(hosts));
}

function importStrings(text: string): CssRef[] {
  const found: CssRef[] = [];
  for (let i = 0; i < text.length; i = afterToken(text, i)) {
    if (text[i] !== "@" || !isImportAt(text, i + 1)) continue;
    const index = skipSpaceAndComments(text, i + 1 + "import".length);
    if (text[index] !== '"' && text[index] !== "'") continue;
    const s = stringAt(text, index);
    if (!s.bad) found.push({ index, length: s.end - index, raw: s.raw });
  }
  return found;
}

const cssString = (value: string) => `"${value.replace(/["\\]/g, "\\$&").replace(/[\n\r\f<]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)}"`;

function dropCssUrls(css: string, refs: readonly CssRef[], drop: typeof dropLinkCredentials, hosts: ReadonlySet<string>): string {
  let out = "";
  let end = 0;
  for (const ref of refs) {
    const url = unescapeCss(ref.raw);
    const safe = drop(url, ANY_WEB_PAGE, hosts);
    if (safe === url) continue;
    const quoted = cssString(safe);
    out += css.slice(end, ref.index) + (/["']/.test(css[ref.index]!) ? quoted : `url(${quoted})`);
    end = ref.index + ref.length;
  }
  return out + css.slice(end);
}

export function dropCssCredentials(text: string, hosts: ReadonlySet<string>): string {
  let css = CSS.reduce((written, form) => written.replace(form, dropFor(hosts)), text);
  if (!/@|%40|\\0*40/.test(css)) return css;
  for (const refsOf of [urlTokens, imageSetStrings, importStrings]) css = dropCssUrls(css, refsOf(css), dropLinkCredentials, hosts);
  return dropCssUrls(css, customPropertyStrings(css, "list"), dropTextCredentials, hosts);
}

type IsLogin = (written: string, start: string, rest: string) => boolean;

const isAnyLogin: IsLogin = () => true;

const HOST_NAME_THEN_TEXT = /^[\t\n\r]*[^\s:.]+(?:\.[^\s:.]+)+(?::\d+[\p{P}`>]*|(?<![.,;:!?)\]])[.,;:!?)\]]+)?\s+(?!(?:@|%40)$)\S/u;

const isLoginInText: IsLogin = (written, start, rest) => {
  if (/[\\/][\t\n\r]*$/.test(start) && /^[^\s\\/?#]*(?:[\\/]|[?#]\S)/.test(rest)) return true;
  return !HOST_NAME_THEN_TEXT.test(written) && (/^[^:]*:\S/.test(written) || /^\S[^ ]*$/.test(written));
};

function dropSplit(text: string, form: RegExp, hosts: ReadonlySet<string>, isLogin: IsLogin): string {
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) if (!/[\t\n\r]/.test(text[i]!)) at.push(i);
  let out = "";
  let end = 0;
  const joined = at.map((i) => text[i]).join("");
  for (const m of joined.matchAll(form)) {
    const [whole, start, host] = m as unknown as [string, string, string];
    const from = at[m.index + start.length - 1]! + 1;
    const to = at[m.index + whole.length - host.length - 1]! + 1;
    const next = m.index + whole.length;
    if (!hostIn(hosts, `http://${host}`) || !isLogin(text.slice(from, to), start, joined.slice(next, next + 2))) continue;
    out += text.slice(end, from);
    end = to;
  }
  return out + text.slice(end);
}

function dropWritten(value: string, base: string, hosts: ReadonlySet<string>, isLogin: IsLogin): string {
  if (!/@|%40/.test(value)) return value;
  for (const from of [base, OPENED_FROM_DISK]) {
    if (!URL.canParse(value, from)) continue;
    const u = new URL(value, from);
    if (!/^https?:$/.test(u.protocol) || !hasCredentials(u) || !hostIn(hosts, u.href)) continue;
    value = value.replace(LINK, (whole, start: string) => (isLogin(whole.slice(start.length), start, value.slice(whole.length)) ? start : whole));
  }
  const safe = dropCredentials(value, hosts);
  return /[\t\n\r]/.test(safe) ? [WRITTEN, ENCODED].reduce((text, form) => dropSplit(text, form, hosts, isLogin), safe) : safe;
}

export function dropTextCredentials(value: string, base: string, hosts: ReadonlySet<string>): string {
  return dropWritten(value, base, hosts, isLoginInText);
}

export function dropLinkCredentials(value: string, base: string, hosts: ReadonlySet<string>): string {
  return dropWritten(value, base, hosts, isAnyLogin);
}

export function pageUrl(url: string, server?: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new RefusedUrlError("not a URL: a page's URL starts with http:// or https://");
  }
  if (hasCredentials(u)) throw new RefusedUrlError(`this is ${CREDENTIALS}: leave them out`);
  if (!/^https?:$/.test(u.protocol)) throw new RefusedUrlError("only http and https pages can be saved");
  if (server && isServer(u, new URL(server))) throw new RefusedUrlError(`this is ${SERVER_PAGE}: it is not saved`);
  return u;
}

export function refuseEnd(url: string, server?: string): void {
  const u = new URL(url);
  if (hasCredentials(u)) throw new RefusedUrlError(`the page ends on ${CREDENTIALS}: it is not saved`);
  if (server && isServer(u, new URL(server))) throw new RefusedUrlError(`the page ends on ${SERVER_PAGE}: it is not saved`);
}
