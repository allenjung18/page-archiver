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

const TOKEN = "c0ffee00".repeat(6);

it.each([32, 48, 64])("refuses a page that carries a write token of %i digits, wherever it was served", async (digits) => {
  await expect(assembled(`<meta name="pa-token" content="${"c0ffee00".repeat(digits / 8)}">`)).rejects.toThrow(/^(?!.*c0ffee)the page ends on a page of the page-archiver server/);
});

it.each([
  ["an empty content", `<meta name="pa-token" content="">`],
  ["a word", `<meta name="pa-token" content="public-assistance">`],
  ["hex shorter than a token", `<meta name="pa-token" content="${TOKEN.slice(0, 31)}">`],
  ["a token's characters inside a longer text", `<meta name="pa-token" content="id ${TOKEN}">`],
  ["a token with text after it", `<meta name="pa-token" content="${TOKEN} x">`],
  ["upper-case hex", `<meta name="pa-token" content="${TOKEN.toUpperCase()}">`],
  ["another name", `<meta name="author" content="${TOKEN}">`],
  ["another element", `<p name="pa-token" content="${TOKEN}">`],
])("saves a page whose pa-token meta is not the server's: %s", async (_, html) => {
  await expect(assembled(html)).resolves.toBeDefined();
});
