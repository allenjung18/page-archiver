import { expect, it, vi } from "vitest";
import { assemble } from "./assemble.ts";
import { FRAME_ATTRIBUTE, type FrameCapture } from "./frames.ts";
import { RefusedUrlError } from "./page-url.ts";
import type { Resolver } from "./resources.ts";

vi.mock("./inline/html.ts", async (original) => ({ ...(await original<typeof import("./inline/html.ts")>()), inlineDocument: async () => {} }));

const url = "https://made.test/p";

const frameOf = (html: string, depth: number, children: FrameCapture["children"] = new Map()): FrameCapture => ({ snap: { html, baseUrl: url, url, title: "", manifest: [], fonts: [], warnings: [] }, url, depth, children });

function assembled(html: string, child?: string | FrameCapture) {
  return assemble({
    tree: frameOf(html, 0, new Map(child === undefined ? [] : [["f1", typeof child === "string" ? frameOf(child, 1) : child]])),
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

it.each(["iframe", "p"])("refuses a page that carries a write token in the srcdoc of an <%s>, wherever it was served", async (tag) => {
  const inner = `<meta name='pa-token' content='${TOKEN}'>`;
  await expect(assembled(`<${tag} srcdoc="${inner}"></${tag}>`)).rejects.toThrow(/^(?!.*c0ffee)the page holds a page of the page-archiver server/);
});

it("refuses a page that shows a server page in a frame", async () => {
  await expect(assembled(`<iframe ${FRAME_ATTRIBUTE}="f1"></iframe>`, `<meta name="pa-token" content="${TOKEN}">`)).rejects.toThrow(/^(?!.*c0ffee)the page holds a page of the page-archiver server/);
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

const divs = (levels: number) => `<!doctype html><title>T</title>${"<div>".repeat(levels)}x`;
const inFrame = (html: string) => `<iframe srcdoc="${html.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`;
const inFrames = (html: string, frames: number): string => (frames ? inFrame(inFrames(html, frames - 1)) : html);

it.each([
  ["with more than 2,000 levels", divs(1999), undefined, "more than 2000 elements one inside the other"],
  ["with 100,000 levels", divs(100_000), undefined, "more than 2000 elements one inside the other"],
  ["with a frame of more than 2,000 levels", `<iframe ${FRAME_ATTRIBUTE}="f1"></iframe>`, divs(1999), "more than 2000 elements one inside the other"],
  ["with a frame of more than 2,000 levels that it did not load", inFrame(divs(1999)), undefined, "more than 2000 elements one inside the other"],
  ["with 21 frames, one of them loaded", `<iframe ${FRAME_ATTRIBUTE}="f1"></iframe>`, inFrames("x", 20), "more than 20 frames one inside the other"],
  ["with 60 deep frames", inFrame(divs(1900)).repeat(60), undefined, "too many elements more than 100 levels deep"],
  ["that shares 14 deep frames with a frame in it", `${inFrame(divs(1900)).repeat(7)}<iframe ${FRAME_ATTRIBUTE}="f1"></iframe>`, inFrame(divs(1900)).repeat(7), "too many elements more than 100 levels deep"],
])("refuses a page %s", async (_, html, child, what) => {
  await expect(assembled(html, child)).rejects.toThrow(new RefusedUrlError(`the page holds ${what}: it is not saved`));
});

it("saves a page of 2,000 levels", async () => {
  expect((await assembled(divs(1998))).html).toContain("<div>".repeat(1998));
});

it("leaves what a data: frame holds out of the frame's own warnings", async () => {
  const at = "data:text/html,<input value=s3cret>";
  const frame = frameOf("<p>x</p>", 1);
  const { warnings, summary } = await assembled(
    `<iframe ${FRAME_ATTRIBUTE}="f1" src="${at}"></iframe>`,
    { ...frame, url: at, snap: { ...frame.snap, baseUrl: at, url: at, warnings: ["canvas #c reads back blank"] } },
  );
  expect(warnings).toEqual(["frame data:text/html: canvas #c reads back blank"]);
  expect(summary.join()).not.toContain("s3cret");
});
