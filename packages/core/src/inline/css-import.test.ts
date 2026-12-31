import { expect, it } from "vitest";
import { inlineCss, type CssContext } from "./css.ts";
import { parseImport } from "./css-import.ts";

function site(files: Record<string, string>) {
  const asked: string[] = [];
  const warnings: string[] = [];
  const ctx: CssContext = {
    async get(url) {
      asked.push(url);
      const text = files[url];
      return text === undefined ? null : { url, mime: "text/css", bytes: Buffer.from(text) };
    },
    warn: (m) => warnings.push(m),
  };
  return { ctx, asked, warnings };
}

const IMPORTED = ".imported{top:0}";
const LATE = "@import 'late.css';";

it.each([
  LATE,
  `@charset "utf-8";${LATE}`,
  `@layer a, b;${LATE}`,
  `@import "gone.css";/* a */@layer a;${LATE}`,
  `@tailwind base;${LATE}`,
  `@-ms-viewport{width:device-width}${LATE}`,
  `@-moz-keyframes a{from{top:0}}${LATE}`,
  `input::-moz-focus-inner{border:0}${LATE}`,
  `@font-face;${LATE}`,
])("inlines the @import that Chromium applies in %s", async (css) => {
  const { ctx } = site({ "http://s.test/late.css": IMPORTED });
  expect(await inlineCss(css, "http://s.test/", ctx)).toContain(IMPORTED);
});

it.each([
  `.a{top:0}${LATE}`,
  `.a{}${LATE}`,
  `@layer a{}${LATE}`,
  `@namespace svg url(http://www.w3.org/2000/svg);${LATE}`,
  `@media print{}${LATE}`,
  `@f\\6fnt-face{}${LATE}`,
  `@-webkit-keyframes a{}${LATE}`,
  `@layer a;;${LATE}`,
  `top:0;${LATE}`,
  `@media all{${LATE}}`,
  `.a{${LATE}}`,
  `@import 'late.css'{}`,
])("drops the @import that Chromium ignores in %s, fetching nothing", async (css) => {
  const { ctx, asked, warnings } = site({ "http://s.test/late.css": IMPORTED });
  const out = await inlineCss(css, "http://s.test/", ctx);
  expect(out).not.toMatch(/@import|imported/);
  expect({ asked, warnings }).toEqual({ asked: [], warnings: [] });
});

it("reads a supports() condition to its own end, past a bracket in a string or an escape", () => {
  expect(parseImport(`"a.css" supports(font-family: ")") print`)).toMatchObject({ supports: `font-family: ")"`, media: "print" });
  expect(parseImport(`"a.css" supports((top: 0)`), "left open at the end").toMatchObject({ supports: "(top: 0)", media: "" });
  expect(parseImport(`"a.css" supports(selector(.a\\))) screen`)).toMatchObject({ supports: String.raw`selector(.a\))`, media: "screen" });
});
