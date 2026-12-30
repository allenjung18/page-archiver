import { expect, it, vi } from "vitest";
import { buildFrame, type BuildContext } from "./assemble.ts";
import { allElements, getAttr, serializeDocument, setAttr, type Document } from "./dom.ts";
import { FRAME_ATTRIBUTE, type FrameCapture } from "./frames.ts";
import type { Resolver } from "./resources.ts";

const inlined = vi.hoisted((): { change: (doc: unknown) => void } => ({ change: () => {} }));
vi.mock("./inline/html.ts", async (original) => ({ ...(await original<typeof import("./inline/html.ts")>()), inlineDocument: async (doc: unknown) => inlined.change(doc) }));

const SET_ASIDE = "data-page-archiver-unfetched-srcdoc";
const CARD = "4111 1111 1111 1111";
const attribute = (html: string) => html.replaceAll("&", "&amp;").replaceAll('"', "&quot;");

const setAside = (srcdoc: string, child?: null, src = "") => built(`<iframe ${FRAME_ATTRIBUTE}="f1"${src} srcdoc="${attribute(srcdoc)}"></iframe>`, child);

async function built(markup: string, child?: null) {
  const url = "http://a.test/";
  const html = `<!doctype html><body>${markup}</body>`;
  const snap = { html, baseUrl: url, url, title: "", manifest: [], fonts: [], warnings: [] };
  const tree: FrameCapture = { snap, url, depth: 0, children: new Map(child === null ? [["f1", null]] : []) };
  const warnings: string[] = [];
  const ctx: BuildContext = {
    resolver: { get: async () => null, warnings: [] } as unknown as Resolver,
    warn: (m) => warnings.push(m),
    built: { removed: { elements: 0, attributes: 0 }, frames: 0, fontFacesDropped: 0 },
  };
  const doc = await buildFrame(tree, ctx);
  const frame = allElements(doc).find((el) => el.tagName === "iframe")!;
  return { html: serializeDocument(doc), frame, kept: frame && getAttr(frame, SET_ASIDE), warnings };
}

const body = (html: string) => `<html><head></head><body>${html}</body></html>`;

it.each([
  ["a password field", `<input type="password" value="s3cret">`, `<input type="password">`],
  ["a field with a secret name", `<input name="userPin" value="s3cret">`, `<input name="userPin">`],
  ["a field with a one-time code", `<input autocomplete="one-time-code" value="s3cret">`, `<input autocomplete="one-time-code">`],
  ["a card number in an ordinary field", `<input name="note" value="${CARD}">`, `<input name="note">`],
  ["a secret textarea", `<textarea name="passcode" value="s3cret">s3cret</textarea>`, `<textarea name="passcode"></textarea>`],
  ["a card number in a textarea", `<textarea>${CARD}</textarea>`, `<textarea></textarea>`],
  ["a card number in the attribute of a textarea", `<textarea value="${CARD}">note</textarea>`, `<textarea>note</textarea>`],
  ["a secret list", `<select name="cvc" value="1"><option selected>1</option><option>2</option></select>`, `<select name="cvc"><option>1</option><option>2</option></select>`],
  ["a secret list that shows its choice", `<select name="pin"><button><selectedcontent>1379</selectedcontent></button><option>1</option></select>`, `<select name="pin"><option>1</option></select>`],
  ["a secret list that shows its choice in a group", `<select name="pin"><optgroup><button><selectedcontent>1379</selectedcontent></button><option>1</option></optgroup></select>`, `<select name="pin"><optgroup><option>1</option></optgroup></select>`],
  ["a field named by a secret one before it", `<textarea id="t" name="pin">PIN</textarea><input aria-labelledby="t" value="s3cret">`, `<textarea id="t" name="pin"></textarea><input aria-labelledby="t">`],
  ["a custom element", `<x-field type="password" value="s3cret"></x-field>`, `<x-field type="password"></x-field>`],
  ["a template", `<template><label for="a">PIN</label><input id="a" value="s3cret"></template>`, `<template><label for="a">PIN</label><input id="a"></template>`],
  ["a shadow tree", `<div><template shadowrootmode="open"><input name="pin" value="s3cret"></template></div>`, `<div><template shadowrootmode="open"><input name="pin"></template></div>`],
])("takes the value of %s out of a srcdoc set aside, and keeps the rest", async (_what, markup, clean) => {
  const { kept } = await setAside(`<p>Kept.</p>${markup}<input name="city" value="Lisbon">`);
  expect(kept).toBe(body(`<p>Kept.</p>${clean}<input name="city" value="Lisbon">`));
});

it.each([
  ["a label around the field", `<label>Your PIN <input value="s3cret"></label>`, true],
  ["a label for the field", `<label for="a">Your PIN</label><input id="a" value="s3cret">`, true],
  ["a label for a custom element", `<label for="a">Your PIN</label><x-field id="a" value="s3cret"></x-field>`, true],
  ["a label around a custom element", `<label>Your PIN <span><x-field value="s3cret"></x-field></span></label>`, true],
  ["a placeholder", `<input placeholder="PIN" value="s3cret">`, true],
  ["two elements that name it together", `<b id="n">code</b><i id="s">Security</i><input aria-labelledby="s n" value="s3cret">`, true],
  ["a label for another field", `<label for="b">Your PIN <input value="s3cret"></label><input id="b">`, false],
  ["a label whose first field is another one", `<label>Your PIN <input><input value="s3cret"></label>`, false],
  ["a label whose first field is a list", `<label>Your PIN <select></select><input value="s3cret"></label>`, false],
  ["the second of two labels", `<label for="a">Code</label><label for="a">PIN</label><input id="a" value="s3cret">`, true],
  ["a label around a hidden field first", `<label>Your PIN <input type="hidden"><input value="s3cret"></label>`, true],
  ["a label for an id that an earlier element has", `<b id="a"></b><label for="a">Your PIN</label><input id="a" value="s3cret">`, false],
  ["the text of another field in its label", `<label for="a">Town <button>PIN</button></label><input id="a" value="s3cret">`, false],
  ["a label for a hidden field", `<label for="a">PIN</label><input type="hidden" id="a" value="s3cret">`, false],
  ["a label for nothing", `<label for="">PIN <input value="s3cret"></label>`, false],
  ["an element of a drawing", `<svg><input name="pin" value="s3cret"></input></svg>`, false],
  ["a label that is part of a drawing", `<svg><label for="a">PIN</label></svg><input id="a" value="s3cret">`, false],
  ["a label with a drawing before its field", `<label>Your PIN <svg><input></input></svg><input value="s3cret"></label>`, true],
  ["a button", `<input type="submit" name="pin" value="s3cret">`, false],
  ["a checkbox", `<input type="checkbox" name="pin" value="s3cret">`, false],
])("judges a field in a srcdoc set aside as in the live page: %s", async (_what, markup, secret) => {
  expect((await setAside(markup)).kept!.includes("s3cret")).toBe(!secret);
});

it("takes secret values out of a srcdoc inside the one set aside", async () => {
  const inner = `<p>Deep.</p><input type="password" value="s3cret">`;
  const { kept } = await setAside(`<iframe srcdoc="${attribute(`<iframe srcdoc="${attribute(inner)}"></iframe>`)}"></iframe>`);
  expect(kept).toContain("Deep.");
  expect(kept).not.toContain("s3cret");
});

const nested = (times: number): string => (times ? `<math><mtext><table><mglyph><style></math>${nested(times - 1)}</style></mglyph></table></mtext></math>` : `<img src onerror="x()">`);

it.each([
  ["a frame set aside by an earlier save", (inner: string) => `<iframe ${SET_ASIDE}="${inner}"></iframe>`],
  ["an element that shows no srcdoc", (inner: string) => `<div srcdoc="${inner}"></div>`],
  ["a frame of a frame set aside", (inner: string) => `<iframe srcdoc="${attribute(`<iframe ${SET_ASIDE}="${inner}"></iframe>`)}"></iframe>`],
])("takes secret values out of the srcdoc kept on %s", async (_what, markup) => {
  const { html } = await built(markup(attribute(`<p>Kept.</p><input name="pin" value="s3cret">`)));
  expect(html).toContain("Kept.");
  expect(html).not.toContain("s3cret");
});

it("drops the srcdoc of an earlier save that it cannot clean, and says so", async () => {
  const { frame, warnings } = await built(`<iframe ${SET_ASIDE}="${attribute(nested(20))}"></iframe>`);
  expect(frame.attrs).toEqual([]);
  expect(warnings).toEqual([`iframe ${SET_ASIDE}: dropped because secret values could not be taken out of it`]);
});

it("drops a srcdoc whose labels are too long to read, and saves the page", async () => {
  const names = Array.from({ length: 600 }, (_, i) => `n${i}`);
  const { kept, warnings } = await setAside(`${names.map((id) => `<div id="${id}">`).join("")}${"w".repeat(1e6)}${"</div>".repeat(600)}<input aria-labelledby="${names.join(" ")}" value="1">`);
  expect(kept).toBeNull();
  expect(warnings).toHaveLength(1);
});

it.each([
  ["the page never captured", "srcdoc", undefined, ""],
  ["gave no snapshot", "http://a.test/in.html", null, ` src="http://a.test/in.html"`],
] as const)("drops a srcdoc it cannot clean, and says so, for a frame that %s", async (_what, named, child, src) => {
  inlined.change = (doc) => setAttr(allElements(doc as Document).find((el) => el.tagName === "iframe")!, "srcdoc", `<input name="pin" value="s3cret">${nested(20)}`);
  try {
    const { frame, warnings } = await setAside("<p>x</p>", child as null, src);
    expect(frame.attrs).toEqual([]);
    expect(warnings).toEqual([`iframe ${named}: not captured; left empty, its srcdoc dropped because secret values could not be taken out of it`]);
  } finally {
    inlined.change = () => {};
  }
});
