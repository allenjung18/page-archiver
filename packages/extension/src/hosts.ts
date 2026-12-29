import { getDomain } from "tldts";

export { hostClass, refusal, type HostClass } from "@page-archiver/core/portable";

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function site(u: URL): string {
  return getDomain(u.hostname, { allowPrivateDomains: true }) ?? u.hostname;
}

export function credentialsFor(target: string, page: string): RequestCredentials {
  const t = parse(target);
  const p = parse(page);
  if (!t || !p) return "omit";
  return t.origin === p.origin || site(t) === site(p) ? "include" : "omit";
}
