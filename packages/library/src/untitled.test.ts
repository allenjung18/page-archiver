import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { META_FILE } from "@page-archiver/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openLibrary, type Library } from "./library.ts";
import { fileIn, removeLibrary, whenTheFoldersAreRead } from "./library.testkit.ts";
import { unlistIn, whenLookingForACopyIn } from "./saving.testkit.ts";

const OLD = "https://archive.example/2026/";
const NESTED = `${OLD}https://reader:s3cret@blog.example/kelp`;
const LISTED = `${OLD}https://blog.example/kelp`;
const MOVED = NESTED.replace("/2026/", "/20260801/");
const ARTICLE = `<article>${"<p>Holdfasts grip the rock, and the urchins gather on the shelf below it, for as long as the winter lasts.</p>".repeat(8)}</article>`;

let tmp: string;
let lib: Library;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "pa-untitled-"));
  lib = openLibrary(join(tmp, "lib"));
});

afterEach(() => {
  vi.restoreAllMocks();
  removeLibrary(lib, tmp);
});

const importPage = (head: string, body: string) => lib.importFile(fileIn(tmp, "page.html", `<!doctype html><html><head>${head}</head><body>${body}</body></html>`), { url: NESTED });
const filesOf = (root: string) => readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => !name.startsWith("library.db")).sort();
const shown = () => JSON.stringify([lib.list(), lib.search("reader"), lib.search("s3cret"), lib.search("example")]);

describe("a page without a title, saved from a URL with a login inside it", () => {
  it.each([
    ["with a reader copy", ARTICLE, true],
    ["without one", "", false],
  ])("has the login in no list, search, or folder name, %s", async (_, body, hasReader) => {
    const page = await importPage("", body);
    expect(page.hasReader).toBe(hasReader);
    expect(page.title).toBe(LISTED);
    expect(shown()).not.toContain("s3cret");
    expect(filesOf(lib.root).join()).not.toContain("s3cret");
    lib.reindex();
    expect(shown()).not.toContain("s3cret");
  });

  const setMeta = (dir: string, fields: { title?: string; url?: string }): string => {
    const path = join(lib.root, dir, META_FILE);
    const text = JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...fields });
    writeFileSync(path, text);
    return text;
  };
  const setTitle = (dir: string, title: string): string => setMeta(dir, { title });

  it.each([
    ["its URL", NESTED, LISTED, ARTICLE, false],
    ["its URL, without a reader copy", NESTED, LISTED, "", false],
    ["the URL it was sent on to", MOVED, LISTED.replace("/2026/", "/20260801/"), ARTICLE, false],
    ["its URL, with a picture that has it as its title", NESTED, LISTED, `${ARTICLE}<svg><title>${NESTED}</title></svg>`, false],
    ["its URL, with a part that has it as its title property", NESTED, LISTED, `${ARTICLE}<div property="dc:title" content="${NESTED}"></div>`, false],
    ["its URL, with its archive gone", NESTED, LISTED, ARTICLE, true],
  ])("loses the login at a reindex when an earlier version stored %s, and its files stay", async (_, stored, listed, body, gone) => {
    const page = await importPage(`<meta property="og:url" content="${stored}"><meta name="subtitle" content="${stored}"><meta property="og:title:alt" content="${stored}">`, body);
    const written = setTitle(page.dir, stored);
    if (gone) rmSync(join(lib.root, page.dir, "archive.html"));
    const before = filesOf(lib.root);
    lib.reindex();
    expect(lib.get(page.id)).toMatchObject({ title: listed, dir: page.dir });
    expect(lib.search("s3cret")).toEqual([]);
    expect(filesOf(lib.root)).toEqual(before);
    expect(readFileSync(join(lib.root, page.dir, META_FILE), "utf8")).toBe(written);
  });

  it.each([
    ["title", `<title>\n ${NESTED}</title>`],
    ["title for sharing", `<meta property="og:title" content=" ${NESTED}">`],
    ["title for sharing, by name", `<meta name="twitter:title" content="${NESTED}">`],
    ["title field", `<meta name="title" content="${NESTED}">`],
    ["title for a reader count", `<meta name="parsely-title" content="${NESTED}">`],
    ["title in a catalogue's words", `<meta name="DC.Title" content="${NESTED}">`],
  ])("keeps an address that the page itself wrote as its %s", async (_, head) => {
    const page = await importPage(head, ARTICLE);
    expect(page.title).toBe(NESTED);
    lib.reindex();
    expect(lib.get(page.id).title).toBe(NESTED);
  });

  it.each([`Copy of ${NESTED}`, `${NESTED} in winter`])("keeps a title that is more than an address: %s", async (title) => {
    const page = await importPage("", ARTICLE);
    setTitle(page.dir, title);
    lib.reindex();
    expect(lib.get(page.id).title).toBe(title);
  });

  it.each([
    ["to its URL", "Kelp in Winter", NESTED, LISTED],
    ["from its URL to one that is more than an address", NESTED, `Copy of ${NESTED}`, `Copy of ${NESTED}`],
  ])("is listed by the title it was given while the index was built, %s", async (_, before, after, listed) => {
    const page = await importPage("", ARTICLE);
    setTitle(page.dir, before);
    whenTheFoldersAreRead(() => setTitle(page.dir, after));
    lib.reindex();
    expect(lib.get(page.id).title).toBe(listed);
  });

  it("is listed by the title it was given while its save waited to be listed", async () => {
    const page = await importPage("<title>Kelp in Winter</title>", ARTICLE);
    unlistIn(lib, lib.root, page);
    whenLookingForACopyIn(lib, () => setTitle(page.dir, NESTED));
    expect(lib.reindex()).toEqual({ indexed: 1, skipped: [] });
    expect(lib.get(page.id).title).toBe(LISTED);
  });

  it("is not listed by a URL with a login that it was given while its save waited to be listed", async () => {
    const page = await importPage("<title>Kelp in Winter</title>", ARTICLE);
    unlistIn(lib, lib.root, page);
    whenLookingForACopyIn(lib, () => setMeta(page.dir, { url: "https://reader:s3cret@blog.example/kelp" }));
    expect(lib.reindex()).toMatchObject({ skipped: [{ reason: expect.stringContaining("has a url that no save takes") }] });
    expect(shown()).not.toContain("s3cret");
  });
});
