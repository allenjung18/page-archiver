import { expect, it, vi } from "vitest";
import { assemble } from "./assemble.ts";
import type { Resolver } from "./resources.ts";

vi.mock("./inline/html.ts", async (original) => ({ ...(await original<typeof import("./inline/html.ts")>()), inlineDocument: async () => {} }));

const url = "https://made.test/p";

function assembled(html: string) {
  const snap = { html, baseUrl: url, url, title: "", manifest: [], fonts: [], warnings: [] };
  return assemble({
    tree: { snap, url, depth: 0, children: new Map() },
    sourceUrl: url,
    capturedAt: new Date(0),
    resolver: { get: async () => null, warnings: [] } as unknown as Resolver,
  });
}

it("sets aside a remote picture that the inlining left in a captured page", async () => {
  const { html } = await assembled(`<img src="http://evil.test/x.png">`);
  expect(html).toContain(`<img data-page-archiver-unfetched-src="http://evil.test/x.png">`);
});

it("refuses a page that carries a write token, wherever it was served", async () => {
  await expect(assembled(`<meta name="pa-token" content="c0ffee">`)).rejects.toThrow(/^(?!.*c0ffee)the page ends on a page of the page-archiver server/);
  await expect(assembled(`<meta name="pa-token" content=""><meta name="author" content="c0ffee"><p name="pa-token" content="c0ffee">`)).resolves.toBeDefined();
});
