import { DEFAULT_RESOURCE_CAP, DEFAULT_TOTAL_CAP, MB, overResourceCap, type Recorder } from "./recorder.ts";

export interface Resource {
  url: string;
  mime: string;
  bytes: Uint8Array;
}

export type FallbackFetch = (url: string) => Promise<{ status: number; mime: string; bytes: Uint8Array }>;

export interface Resolver {
  get(url: string): Promise<Resource | null>;
  warnings: string[];
  stats: { recorded: number; fetched: number; failed: number; reused: number };
}

export interface ResolverOptions {
  recorder: Pick<Recorder, "get">;
  fallback?: FallbackFetch;
  resourceCap?: number;
  totalCap?: number;
}

export function createResolver(opts: ResolverOptions): Resolver {
  const cache = new Map<string, Promise<Resource | null>>();
  const warnings: string[] = [];
  const stats = { recorded: 0, fetched: 0, failed: 0, reused: 0 };
  const resourceCap = opts.resourceCap ?? DEFAULT_RESOURCE_CAP;
  const totalCap = opts.totalCap ?? DEFAULT_TOTAL_CAP;
  let total = 0;

  function setAside(url: string, reason: string): null {
    stats.failed++;
    warnings.push(`${url}: ${reason}; set aside`);
    return null;
  }

  function admit(url: string, bytes: Uint8Array): boolean {
    if (total + bytes.byteLength > totalCap) {
      setAside(url, `over the ${totalCap / MB} MB total cap`);
      return false;
    }
    total += bytes.byteLength;
    return true;
  }

  async function load(url: string): Promise<Resource | null> {
    const found = await opts.recorder.get(url);
    if (found.kind === "hit") {
      if (!admit(url, found.bytes)) return null;
      stats.recorded++;
      return { url, mime: found.mime, bytes: found.bytes };
    }
    if (found.kind === "unusable" && !found.refetch) return setAside(url, found.reason);
    if (!opts.fallback) return setAside(url, "not recorded");
    try {
      const res = await opts.fallback(url);
      if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
      if (res.bytes.byteLength > resourceCap) return setAside(url, overResourceCap(resourceCap, res.bytes.byteLength));
      if (!admit(url, res.bytes)) return null;
      stats.fetched++;
      return { url, mime: res.mime, bytes: res.bytes };
    } catch (err) {
      return setAside(url, `fetch failed (${(err as Error).message.split("\n")[0]})`);
    }
  }

  return {
    get(url) {
      const cached = cache.get(url);
      if (cached) {
        stats.reused++;
        return cached;
      }
      const p = load(url);
      cache.set(url, p);
      return p;
    },
    warnings,
    stats,
  };
}
