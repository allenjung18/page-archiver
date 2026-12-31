import { expect, it } from "vitest";
import { parseDocument, serializeDocument } from "../dom.ts";
import { inlineDocument, type HtmlContext } from "./html.ts";

const SITE = "http://site.test/";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const URI = `data:image/png;base64,${PNG.toString("base64")}`;
const TEXT = "#f::after{content:var(--n)}";

async function archive(html: string, sheets: Record<string, string> = {}, answers = true): Promise<string> {
  const doc = parseDocument(html);
  const isPhoto = (url: string) => url.replace(/#.*/, "") === `${SITE}photo.png`;
  const ctx: HtmlContext = {
    baseUrl: SITE,
    warn: () => undefined,
    fetched: isPhoto,
    get: async (url) => {
      if (isPhoto(url)) return answers ? { url, mime: "image/png", bytes: PNG } : null;
      const css = sheets[url];
      return css === undefined ? null : { url, mime: "text/css", bytes: Buffer.from(css) };
    },
  };
  await inlineDocument(doc, ctx);
  return serializeDocument(doc);
}

it.each([
  ["in a style attribute", `<style>${TEXT}</style><p id="f" style="--n:'photo.png'">`, `--n:'photo.png'`],
  ["with a fragment the image was not asked for with", `<style>${TEXT}</style><p id="f" style="--n:'photo.png#a'">`, `--n:'photo.png#a'`],
  ["in a sheet", `<style>:root{--n:"photo.png"}${TEXT}</style>`, `--n:"photo.png"`],
  ["in an @property", `<style>@property --n{syntax:"*";inherits:false;initial-value:"photo.png"}${TEXT}</style>`, `initial-value:"photo.png"`],
  ["passed on by another property", `<style>#f{--m:"photo.png";--n:var(--m)}${TEXT}</style>`, `--m:"photo.png"`],
  ["beside an image-set() that uses another property", `<style>#f{--n:"photo.png";--i:none;background:image-set(var(--i) 1x)}${TEXT}</style>`, `--n:"photo.png"`],
])("keeps a custom property the page shows as text, though it names a fetched image: %s", async (_where, html, kept) => {
  const out = await archive(html);
  expect(out).toContain(kept);
  expect(out).not.toContain(URI);
});

it("keeps such a text when the image's bytes cannot be had", async () => {
  expect(await archive(`<style>${TEXT}</style><p id="f" style="--n:'photo.png'">`, {}, false)).toContain(`style="--n:'photo.png'"`);
});

it("keeps such a text in a linked sheet, shown by a rule of a sheet it imports", async () => {
  const out = await archive(`<link rel="stylesheet" href="/a.css">`, { [`${SITE}a.css`]: `@import "b.css";#f{--n:"photo.png"}`, [`${SITE}b.css`]: TEXT });
  expect(out).toContain(`--n:"photo.png"`);
  expect(out).toContain(TEXT);
});

const SET = '<p style="--n:\'photo.png\'">';
it.each([
  ["an image-set() in another sheet", `<style>${TEXT}</style><style>p{background:image-set(var(--n) 1x)}</style>${SET}`],
  ["an image-set() in another custom property", `<style>${TEXT}p{--b:image-set(var(--n) 1x);background:var(--b)}</style>${SET}`],
  ["an image-set() behind another custom property", `<style>${TEXT}p{--b:var(--n);background:image-set(var(--b) 1x)}</style>${SET}`],
  ["an image-set() behind an escaped name", String.raw`<style>${TEXT}p{background:image-set(var(--\6e) 1x)}</style>${SET}`],
  ["a custom function's argument", `<style>${TEXT}p{background:--img(var(--n))}</style>${SET}`],
  ["a custom function's body", `<style>${TEXT}@function --img(){result:var(--n)}p{background:image-set(--img() 1x)}</style>${SET}`],
  ["a custom function's default argument", `<style>${TEXT}@function --img(--a:var(--n)){result:image-set(var(--a) 1x)}p{background:--img()}</style>${SET}`],
  ["a src()", `<style>${TEXT}p{background:src(var(--n))}</style>${SET}`],
  ["a sheet that does not parse", `<style>${TEXT}</style><style>p{background:image-set(var(--n) 1x)}b{</style>${SET}`],
  ["an SVG attribute", `<style>${TEXT}</style>${SET}<svg><rect mask="image-set(var(--n) 1x)"/></svg>`],
  ["no rule at all", SET],
])("inlines a custom property's image that is used by %s", async (_use, html) => {
  expect(await archive(html)).toContain(`style="--n:&quot;${URI}&quot;"`);
});

it("inlines a fallback in a custom property that is itself an image, and leaves the page's own marker-like text", async () => {
  const out = await archive(`<style>p{--b:image-set(var(--no,"photo.png") 1x);background:var(--b)}b{--t:"page-archiver-string-0"}</style>`);
  expect(out).toContain(`--b:image-set(var(--no,"${URI}") 1x)`);
  expect(out).toContain(`--t:"page-archiver-string-0"`);
});
