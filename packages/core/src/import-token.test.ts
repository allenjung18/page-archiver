import { expect, it } from "vitest";
import { FRAME_ATTRIBUTES } from "./file-base.ts";
import { importHtml } from "./import.ts";

const TOKEN = "0123456789abcdef".repeat(3);
const page = (body: string) => `<!doctype html><title>T</title>${body}`;
const meta = (content: string) => `<meta name="pa-token" content="${content}">`;
const frame = (html: string, name = "srcdoc") => `<iframe ${name}="${html.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`;
const load = (html: string) => importHtml(html, { url: "https://made.test/p", reader: false });

it.each([
  ["in the page", page(meta(TOKEN))],
  ["in a frame's srcdoc", page(frame(page(meta(TOKEN))))],
  ["in a frame's srcdoc set aside", page(frame(page(meta(TOKEN)), FRAME_ATTRIBUTES[1]))],
  ["in a frame of a frame", page(frame(page(frame(page(meta(TOKEN))))))],
  ["in a template", page(`<template>${meta(TOKEN)}</template>`)],
])("refuses a file that carries the server's write token %s, without repeating it", (_, html) => {
  expect(() => load(html)).toThrow(/^(?!.*0123456789)the file holds a page of the page-archiver server, which carries the write token: it is not saved$/);
});

it("imports a page with a pa-token meta that is not the server's", () => {
  expect(load(page(meta("public-assistance") + frame(page(meta("abc123"))))).html).toContain(`<meta name="pa-token" content="public-assistance">`);
});
