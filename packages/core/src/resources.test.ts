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
});
