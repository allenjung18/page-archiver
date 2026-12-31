import { DEFAULT_RESOURCE_CAP, DEFAULT_TOTAL_CAP, MB, overResourceCap, type Lookup, type Recorder } from "./recorder.ts";

export interface Resource {
  url: string;
  mime: string;
  bytes: Uint8Array;
  earlier?: () => Promise<Resource | null>;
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

  const overTotal = `over the ${totalCap / MB} MB total cap`;
  const fits = (bytes: Uint8Array) => total + bytes.byteLength <= totalCap;

  function useRecorded(url: string, { mime, bytes }: Lookup & { kind: "hit" }): Resource | null {
    if (!fits(bytes)) return setAside(url, overTotal);
    total += bytes.byteLength;
    stats.recorded++;
    return { url, mime, bytes };
  }

  async function insteadOf(fetched: Resource, earlier: Promise<Lookup | undefined>): Promise<Resource | null> {
    const kept = await earlier;
    if (kept?.kind !== "hit" || total - fetched.bytes.byteLength + kept.bytes.byteLength > totalCap) return null;
    total -= fetched.bytes.byteLength;
    stats.fetched--;
    return useRecorded(fetched.url, kept);
  }

  async function load(url: string): Promise<Resource | null> {
    const found = await opts.recorder.get(url);
    if (found.kind === "hit") return useRecorded(url, found);
    const earlier = found.kind === "unusable" ? found.earlier : undefined;
    const orEarlier = async (reason: string): Promise<Resource | null> => {
      const kept = await earlier?.();
      return kept?.kind === "hit" ? useRecorded(url, kept) : setAside(url, reason);
    };
    if (found.kind === "unusable" && !found.refetch) return orEarlier(found.reason);
    if (!opts.fallback) return orEarlier("not recorded");
    try {
      const { status, mime, bytes } = await opts.fallback(url);
      if (status < 200 || status >= 300) throw new Error(`HTTP ${status}`);
      if (bytes.byteLength > resourceCap) return await orEarlier(overResourceCap(resourceCap, bytes.byteLength));
      if (!fits(bytes)) return await orEarlier(overTotal);
      total += bytes.byteLength;
      stats.fetched++;
      const fetched: Resource = { url, mime, bytes };
      let instead: Promise<Resource | null> | undefined;
      if (earlier) fetched.earlier = () => (instead ??= insteadOf(fetched, earlier()));
      return fetched;
    } catch (err) {
      return await orEarlier(`fetch failed (${(err as Error).message.split("\n")[0]})`);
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
