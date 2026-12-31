import { allElements, getAttr, type Document } from "./dom.ts";
import { isServer } from "./hosts.ts";

export class RefusedUrlError extends Error {}

const CREDENTIALS = "a URL with a user name or a password, which the archive would keep";
const SERVER_PAGE = "a page of the page-archiver server, which carries the write token";

export function hasCredentials(u: URL): boolean {
  return Boolean(u.username || u.password);
}

const HOST = String.raw`([^\s\\/?#"'<>(),;@&%]+)`;
const WRITTEN = new RegExp(String.raw`(https?:[\\/]*)[^\s\\/?#"<>]{0,1024}@${HOST}`, "gi");
const GAP = String.raw`[\t\n\r]*`;
const LINK = new RegExp(String.raw`^([^\w\\/]*(?:${[..."http"].join(GAP)}${GAP}(?:s${GAP})?:)?[\\/\t\n\r]*)[^\\/?#]*@`, "i");
const WEB_LINK = /^[^\w\\/]*https?:/i;
const OPENED_FROM_DISK = "file:///";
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

export function dropCssCredentials(text: string, hosts: ReadonlySet<string>): string {
  return CSS.reduce((css, form) => css.replace(form, dropFor(hosts)), text);
}

export function dropTextCredentials(value: string, base: string, hosts: ReadonlySet<string>): string {
  if (value.includes("@") && URL.canParse(value, base)) {
    const u = new URL(value, base);
    if (/^https?:$/.test(u.protocol) && hasCredentials(u) && hostIn(hosts, u.href)) value = value.replace(LINK, "$1");
  }
  return dropCredentials(value, hosts);
}

export function dropLinkCredentials(value: string, base: string, hosts: ReadonlySet<string>): string {
  const written = dropTextCredentials(dropTextCredentials(value, base, hosts), OPENED_FROM_DISK, hosts);
  const read = written.replace(/[\t\n\r]/g, "");
  const safe = WEB_LINK.test(read) ? dropCredentials(read, hosts) : read;
  return safe === read ? written : safe;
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

const WRITE_TOKEN = /^[0-9a-f]{32,}$/;

export function refuseWriteToken(doc: Document, where = "the page ends on"): void {
  const carries = allElements(doc).some((el) => el.tagName === "meta" && getAttr(el, "name") === "pa-token" && WRITE_TOKEN.test(getAttr(el, "content") ?? ""));
  if (carries) throw new RefusedUrlError(`${where} ${SERVER_PAGE}: it is not saved`);
}
