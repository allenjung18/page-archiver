import { expect, it, vi } from "vitest";
import { assemble } from "./assemble.ts";
import type { Resolver } from "./resources.ts";

vi.mock("./inline/html.ts", async (original) => ({ ...(await original<typeof import("./inline/html.ts")>()), inlineDocument: async () => {} }));

it("sets aside a remote picture that the inlining left in a captured page", async () => {
  const url = "https://made.test/p";
  const snap = { html: `<img src="http://evil.test/x.png">`, baseUrl: url, url, title: "", manifest: [], fonts: [], warnings: [] };
  const { html } = await assemble({
    tree: { snap, url, depth: 0, children: new Map() },
    sourceUrl: url,
    capturedAt: new Date(0),
    resolver: { get: async () => null, warnings: [] } as unknown as Resolver,
  });
  expect(html).toContain(`<img data-page-archiver-unfetched-src="http://evil.test/x.png">`);
});
