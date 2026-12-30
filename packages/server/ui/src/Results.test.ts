// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { Query } from "./api.ts";
import { Results } from "./Results.tsx";

const everything: Query = { q: "", site: "", tag: "", since: "", until: "", all: false };
const found = (query: Partial<Query>) => ({ query: { ...everything, ...query }, pages: [] });

test.each([
  ["the first load", null, false, "Loading…"],
  ["a first load that failed", null, true, ""],
  ["an empty library", found({}), false, "No pages yet. Save one with pa save &lt;url&gt;."],
  ["an empty library with every version shown", found({ all: true }), false, "No pages yet. Save one with pa save &lt;url&gt;."],
  ["a word", found({ q: "moss" }), false, "Nothing matches."],
  ["a site", found({ site: "Green Margins" }), false, "Nothing matches."],
  ["a tag", found({ tag: "design" }), false, "Nothing matches."],
  ["a first day", found({ since: "2026-01-02" }), false, "Nothing matches."],
  ["a last day", found({ until: "2026-01-02" }), false, "Nothing matches."],
])("the line above the list for %s", (_, results, failed, line) => {
  const html = renderToStaticMarkup(createElement(Results, { results, failed, selected: null, onOpen: () => {} }));
  expect(html.replace(/<[^>]*>/g, "")).toBe(line);
  expect(html).not.toContain("<ul");
});
