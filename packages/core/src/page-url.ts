import { isServer } from "./hosts.ts";

export class RefusedUrlError extends Error {}

const CREDENTIALS = "a URL with a user name or a password, which the archive would keep";
const SERVER_PAGE = "a page of the page-archiver server, which carries the write token";

export function hasCredentials(u: URL): boolean {
  return Boolean(u.username || u.password);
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
