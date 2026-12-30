import { describe, expect, it } from "vitest";
import type { Lookup } from "./recorder.ts";
import { createResolver } from "./resources.ts";
import { summarizeWarnings } from "./warnings.ts";

const URL = "https://a.test/big.png";
const miss: Lookup = { kind: "miss", url: URL };
const lost: Lookup = { kind: "unusable", url: URL, reason: "body unavailable: gone", refetch: true };
const refused: Lookup = { kind: "unusable", url: URL, reason: "HTTP 403", refetch: false };

describe("createResolver: a resource the browser did not keep", () => {
  it.each([
    ["is fetched when it was never recorded", miss, 200, 10, 10, []],
    ["is fetched again when its body was lost", lost, 200, 10, 10, []],
    ["is not fetched again when the browser got an error", refused, 200, 10, null, ["1 resource could not be loaded, set aside"]],
    ["is set aside when the fetch gets an error page", miss, 404, 10, null, ["1 resource could not be loaded, set aside"]],
    ["is set aside as over the cap when the fetch brings too much", miss, 200, 11, null, ["1 resource over the per-resource size cap, set aside"]],
  ])("%s", async (_, found, status, size, kept, summary) => {
    const resolver = createResolver({
      recorder: { get: async () => found },
      fallback: async () => ({ status, mime: "image/png", bytes: new Uint8Array(size) }),
      resourceCap: 10,
    });
    expect((await resolver.get(URL))?.bytes.byteLength ?? null).toBe(kept);
    expect(summarizeWarnings(resolver.warnings)).toEqual(summary);
  });
});
