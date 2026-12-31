import { describe, expect, it } from "vitest";
import type { Lookup } from "./recorder.ts";
import { createResolver } from "./resources.ts";
import { summarizeWarnings } from "./warnings.ts";

const URL = "https://a.test/big.png";
const miss: Lookup = { kind: "miss", url: URL };
const lost: Lookup = { kind: "unusable", url: URL, reason: "body unavailable: gone", refetch: true };
const held: Lookup = { ...lost, earlier: async () => ({ kind: "hit", url: URL, status: 200, mime: "image/png", bytes: Buffer.alloc(7) }) };
const heldLost: Lookup = { ...lost, earlier: async () => lost };
const refused: Lookup = { kind: "unusable", url: URL, reason: "HTTP 403", refetch: false };

describe("createResolver: a resource the browser did not keep", () => {
  it.each([
    ["is fetched when it was never recorded", miss, 200, 10, 10, []],
    ["is fetched again when its body was lost", lost, 200, 10, 10, []],
    ["is not fetched again when the browser got an error", refused, 200, 10, null, ["1 resource could not be loaded, set aside"]],
    ["is set aside when the fetch gets an error page", miss, 404, 10, null, ["1 resource could not be loaded, set aside"]],
    ["is set aside as over the cap when the fetch brings too much", miss, 200, 11, null, ["1 resource over the per-resource size cap, set aside"]],
    ["is fetched again before an earlier answer is used", held, 200, 10, 10, []],
    ["is taken from an earlier answer when the fetch gets an error page", held, 404, 10, 7, []],
    ["is taken from an earlier answer when the fetch brings too much", held, 200, 11, 7, []],
    ["is set aside when the earlier answer is lost too", heldLost, 404, 10, null, ["1 resource could not be loaded, set aside"]],
  ])("%s", async (_, found, status, size, kept, summary) => {
    const resolver = createResolver({
      recorder: { get: async () => found },
      fallback: async () => ({ status, mime: "image/png", bytes: new Uint8Array(size) }),
      resourceCap: 10,
    });
    expect((await resolver.get(URL))?.bytes.byteLength ?? null).toBe(kept);
    expect(summarizeWarnings(resolver.warnings)).toEqual(summary);
  });

  it.each([
    ["is taken from an earlier answer when nothing can be fetched", 7, 7],
    ["is set aside when the earlier answer is over the total cap", 6, null],
  ])("%s", async (_, totalCap, kept) => {
    const resolver = createResolver({ recorder: { get: async () => held }, totalCap });
    expect((await resolver.get(URL))?.bytes.byteLength ?? null).toBe(kept);
  });

  it.each([
    ["is taken from an earlier answer when the fetch passes the total cap", held, 7, []],
    ["is set aside when the fetch passes the total cap and there is no earlier answer", lost, null, ["1 resource left out by the total size cap"]],
  ])("%s", async (_, found, kept, summary) => {
    const resolver = createResolver({ recorder: { get: async () => found }, fallback: async () => ({ status: 200, mime: "image/png", bytes: new Uint8Array(9) }), totalCap: 8 });
    expect((await resolver.get(URL))?.bytes.byteLength ?? null).toBe(kept);
    expect(resolver.warnings).toHaveLength(summary.length);
  });

  it("is taken from an earlier answer when the repeat may not be fetched", async () => {
    const found: Lookup = { ...held, reason: "over the cap", refetch: false } as Lookup;
    const resolver = createResolver({ recorder: { get: async () => found }, fallback: () => Promise.reject(new Error("asked again")) });
    expect((await resolver.get(URL))?.bytes.byteLength).toBe(7);
    expect(resolver.warnings).toEqual([]);
  });

  it.each([
    ["is used, and both count, since another caller may keep the page", held, 15, 7, { recorded: 1, fetched: 0 }, []],
    ["is not used when the two are over the total cap", held, 11, null, { recorded: 0, fetched: 1 }, []],
    ["is not there when it was lost", heldLost, 11, null, { recorded: 0, fetched: 1 }, []],
  ])("an earlier answer a caller asks for after the fetch %s", async (_, found, totalCap, kept, stats, warnings) => {
    const resolver = createResolver({ recorder: { get: async (url) => (url === URL ? found : { kind: "miss", url }) }, fallback: async (url) => ({ status: 200, mime: "text/html", bytes: new Uint8Array(url === URL ? 5 : 4) }), totalCap });
    const page = await resolver.get(URL);
    const [once, again] = await Promise.all([page?.earlier?.(), page?.earlier?.()]);
    expect(once?.bytes.byteLength ?? null).toBe(kept);
    expect(again).toBe(once);
    expect(resolver.stats).toMatchObject(stats);
    expect(resolver.warnings).toEqual(warnings);
    if (kept) expect(await resolver.get("https://a.test/other"), "the page's own bytes still count").toBeNull();
  });
});
