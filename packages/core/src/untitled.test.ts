import { describe, expect, it } from "vitest";
import { extractReader } from "./extras/reader.ts";
import { importHtml } from "./import.ts";

const NESTED = "https://archive.example/2026/https://reader:s3cret@blog.example/kelp";
const LISTED = "https://archive.example/2026/https://blog.example/kelp";
const ARTICLE = `<article>${"<p>Holdfasts grip the rock, and the urchins gather on the shelf below it, for as long as the winter lasts.</p>".repeat(8)}</article>`;

const imported = (body: string, title = "") => importHtml(`<!doctype html><title>${title}</title><body>${body}</body>`, { url: NESTED });
const headingsOf = (html: string) => [...html.matchAll(/<(title|h1)>(.*?)<\/\1>/g)].map((m) => m[2]);

describe("the title of a page saved from a URL with a login inside it", () => {
  it.each([
    ["with an article", ARTICLE],
    ["without an article", ""],
  ])("is the URL without the login when it has none of its own, %s", (_, body) => {
    const { meta } = imported(body);
    expect(meta).toMatchObject({ title: LISTED, url: NESTED });
  });

  it("is the URL without the login in the heading of the reader copy", () => {
    expect(headingsOf(imported(ARTICLE).reader!.html)).toEqual([LISTED, LISTED]);
    expect(extractReader(ARTICLE, NESTED)!.title).toBe(LISTED);
  });

  it.each([
    ["with an article", ARTICLE],
    ["without an article", ""],
  ])("stays as the page wrote it, %s", (_, body) => {
    expect(imported(body, NESTED).meta.title).toBe(NESTED);
  });
});
