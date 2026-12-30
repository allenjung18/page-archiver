import { describe, expect, it } from "vitest";
import { parseDocument } from "./dom.ts";
import { finishArchive } from "./finish.ts";
import { importHtml } from "./import.ts";

const SET_ASIDE = "data-page-archiver-unfetched-srcdoc";
const CARD = "4111 1111 1111 1111";
const attribute = (html: string) => html.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
const prose = "<p>Kelp grows in cold water, and it grows fast there.</p>".repeat(20);
const imported = (body: string, file = `<!doctype html><title>Kelp</title><article>${prose}${body}</article>`) => importHtml(file, { url: "https://a.test/k" });
const stored = (body: string) => {
  const { html, reader, meta } = imported(body);
  expect(reader?.html).toContain("Kelp grows");
  return [html, reader!.html, JSON.stringify(meta)].join("\n");
};
const taken = (fields: number) => `removed the values of ${fields} secret ${fields === 1 ? "field" : "fields"}`;
const notes = (body: string) => imported(body).meta.warnings.slice(1);

const field = `<input name="userPin" value="s3cret">`;

describe("importHtml and secret fields", () => {
  it.each([
    ["a password field", `<input type="password" value="s3cret">`],
    ["a field its label names", `<label for="a">Your PIN</label><input id="a" value="s3cret">`],
    ["a field its label names after it", `<input id="a" value="s3cret"><label for="a">Your PIN</label>`],
    ["a textarea", `<textarea name="passcode">s3cret</textarea>`],
    ["a custom element", `<x-field type="password" value="s3cret">Field</x-field>`],
    ["a template", `<template>${field}</template>`],
    ["a declared shadow tree", `<div><template shadowrootmode="open">${field}</template></div>`],
    ["a srcdoc", `<iframe srcdoc="${attribute(field)}"></iframe>`],
    ["a srcdoc in a srcdoc", `<iframe srcdoc="${attribute(`<iframe srcdoc="${attribute(field)}"></iframe>`)}"></iframe>`],
    ["a template in a srcdoc", `<iframe srcdoc="${attribute(`<template>${field}</template>`)}"></iframe>`],
    ["a srcdoc set aside", `<iframe ${SET_ASIDE}="${attribute(field)}"></iframe>`],
    ["a template in a srcdoc set aside", `<iframe ${SET_ASIDE}="${attribute(`<template>${field}</template>`)}"></iframe>`],
    ["a srcdoc set aside in a srcdoc", `<iframe srcdoc="${attribute(`<iframe ${SET_ASIDE}="${attribute(field)}"></iframe>`)}"></iframe>`],
  ])("stores no value of %s, and says so", (_what, body) => {
    expect(stored(body)).not.toContain("s3cret");
    expect(notes(body)).toEqual([taken(1)]);
    expect(imported(body).html).toContain(taken(1));
  });

  it("stores no card number, whatever the field is called, and counts each field once", () => {
    const body = `<input name="note" value="${CARD}">${field}<iframe srcdoc="${attribute(field)}"></iframe><input name="city" value="Lisbon">`;
    expect(stored(body)).not.toContain(CARD);
    expect(stored(body)).toContain('value="Lisbon"');
    expect(notes(body)).toEqual([taken(3)]);
  });

  it.each([
    ["the choice in a secret list", `<select name="cvc"><option>1</option><option selected>2</option></select>`, `<select name="cvc"><option>1</option><option>2</option></select>`, [taken(1)]],
    ["the choice in a group of a secret list", `<select name="cvc"><optgroup label="g"><option selected>2</option></optgroup></select>`, `<select name="cvc"><optgroup label="g"><option>2</option></optgroup></select>`, [taken(1)]],
    ["the choice in a template in a secret list", `<select name="cvc"><template><option selected>2</option></template></select>`, `<template><option>2</option></template>`, [taken(1)]],
    ["nothing from an ordinary list in a template in a secret list", `<select name="cvc"><template><select name="city"><option selected>Rome</option></select></template></select>`, `<option selected="">Rome</option>`, []],
    ["the text a secret list shows", `<select name="cvc">s3cret<option>1</option></select>`, `<select name="cvc"><option>1</option></select>`, [taken(1)]],
    ["nothing from a secret list with no choice", `<select name="cvc">\n<option>1</option>\n</select>`, `<select name="cvc">\n<option>1</option>\n</select>`, []],
    ["no word of a comment in a secret list", `<select name="cvc"><!-- x --><option>1</option></select>`, `<select name="cvc"><option>1</option></select>`, []],
    ["nothing from an empty secret field", `<input type="password"><textarea name="pin"></textarea>`, `<input type="password"><textarea name="pin"></textarea>`, []],
    ["no word of a blank secret textarea", `<textarea name="pin"> \n </textarea>`, `<textarea name="pin"></textarea>`, []],
    ["no word of an empty value", `<input type="password" value="">`, `<input type="password">`, []],
    ["nothing from ordinary fields", `<input name="city" value="Lisbon"><textarea>note</textarea><x-field value="a"></x-field>`, `<input name="city" value="Lisbon"><textarea>note</textarea><x-field value="a"></x-field>`, []],
  ])("takes %s", (_what, body, kept, warned) => {
    expect(imported(body).html).toContain(kept);
    expect(notes(body)).toEqual(warned);
  });

  it("imports a file it cleaned before again, byte for byte", () => {
    const own = imported(field).html;
    const again = imported("", own);
    expect(again.html).toBe(own);
    expect(again.meta.warnings).toEqual(["imported from a saved file", taken(1)]);
  });

  it("takes the secret out of a whole file of its own without calling it edited", () => {
    const page = parseDocument(`<!doctype html><title>Kelp</title><article>${prose}<template>${field}</template></article>`);
    const own = finishArchive(page, { sourceUrl: "https://a.test/k", capturedAt: new Date(0), toolVersion: "0.0.0" }).html;
    expect(own).toContain("s3cret");
    const again = imported("", own);
    expect(again.html).not.toContain("s3cret");
    expect(again.meta.warnings).toEqual([taken(1)]);
  });
});
