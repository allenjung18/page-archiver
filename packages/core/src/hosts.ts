import { getDomain } from "tldts";

export type HostClass = "loopback" | "private network" | "link-local" | "unspecified";

const CARRIES_IPV4 = new Set(["0:0:0:0:0:0", "0:0:0:0:0:ffff", "0:0:0:0:ffff:0", "64:ff9b:0:0:0:0"]);
const LOCAL_NAME = /^[^.[]+$|\.(local|internal|lan)$|(^|\.)home\.arpa$/;

export function hostClass(hostname: string): HostClass | null {
  const name = hostname.replace(/\.$/, "").toLowerCase();
  if (name === "localhost" || name.endsWith(".localhost")) return "loopback";
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(name);
  if (v4) return ipv4Class(Number(v4[1]), Number(v4[2]));
  if (LOCAL_NAME.test(name)) return "private network";
  const g = ipv6Groups(name);
  if (!g) return null;
  if (g.every((x) => x === 0)) return "unspecified";
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return "loopback";
  const carrier = g.slice(0, 6).map((x) => x.toString(16)).join(":");
  if (CARRIES_IPV4.has(carrier)) return ipv4Class(g[6]! >> 8, g[6]! & 0xff);
  if (g[0] === 0x2002) return ipv4Class(g[1]! >> 8, g[1]! & 0xff);
  if (carrier.startsWith("64:ff9b:1:")) return "private network";
  if ((g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfec0) return "private network";
  if ((g[0]! & 0xffc0) === 0xfe80) return "link-local";
  return null;
}

function ipv4Class(a: number, b: number): HostClass | null {
  if (a === 127) return "loopback";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return "private network";
  if (a === 169 && b === 254) return "link-local";
  if (a === 0) return "unspecified";
  return null;
}

function ipv6Groups(name: string): number[] | null {
  if (!name.startsWith("[") || !name.endsWith("]")) return null;
  const halves = name.slice(1, -1).split("::");
  if (halves.length > 2) return null;
  const groups = (part: string) => (part ? part.split(":").map((x) => parseInt(x, 16)) : []);
  const head = groups(halves[0]!);
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = groups(halves[1]!);
  const fill = 8 - head.length - tail.length;
  if (fill < 0) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...tail];
}

const ARTICLE: Record<HostClass, string> = { loopback: "a", "private network": "a", "link-local": "a", unspecified: "an" };

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

const port = (u: URL) => u.port || (u.protocol === "https:" ? "443" : "80");

export function isServer(u: URL, server: URL): boolean {
  if (u.protocol !== server.protocol || port(u) !== port(server)) return false;
  return u.hostname === server.hostname || (hostClass(u.hostname) === "loopback" && hostClass(server.hostname) === "loopback");
}

export function refusal(target: string, page: string, server?: string): string | null {
  const t = parse(target);
  const p = parse(page);
  if (!t || !p) return null;
  const kind = hostClass(t.hostname);
  if (kind && t.hostname !== p.hostname) return `${ARTICLE[kind]} ${kind} address other than the page's own host`;
  const s = server ? parse(server) : null;
  if (s && isServer(t, s) && !isServer(p, s)) return `the page-archiver server (${s.origin}), not the page itself`;
  return null;
}

function site(u: URL): string {
  return getDomain(u.hostname, { allowPrivateDomains: true }) ?? u.hostname;
}

export function credentialsFor(target: string, page: string): "include" | "omit" {
  const t = parse(target);
  const p = parse(page);
  if (!t || !p) return "omit";
  return t.origin === p.origin || site(t) === site(p) ? "include" : "omit";
}
