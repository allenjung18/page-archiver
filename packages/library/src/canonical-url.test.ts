import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { META_FILE, type Archive } from "@page-archiver/core";
import { type Library } from "./library.ts";
import { removeLibrary, reopened, seededLibrary } from "./library.testkit.ts";
import { type PageRecord } from "./search.ts";

let tmp: string;
let lib: Library;
let page: PageRecord;

beforeEach(async () => {
  ({ tmp, lib } = await seededLibrary());
  page = lib.get(lib.search("zanzibarite")[0]!.id);
});

afterEach(() => {
  removeLibrary(lib, tmp);
});

const LOGIN = "https://reader:s3cret@blog.example/kelp";

const isInIndexFiles = (text: string) =>
  readdirSync(lib.root).some((name) => name.startsWith("library.db") && readFileSync(join(lib.root, name), "latin1").includes(text));

function claim(canonicalUrl: string): string {
  const path = lib.pathOf(page, META_FILE);
  const text = JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), canonicalUrl });
  writeFileSync(path, text);
  return text;
}

describe("the canonicalUrl of meta.json", () => {
  it.each([
    ["a user name and a password", LOGIN],
    ["a user name alone", "https://s3cret@blog.example/kelp"],
    ["a login and no scheme", "//reader:s3cret@blog.example/kelp"],
    ["a login and another scheme", "ftp://reader:s3cret@blog.example/kelp"],
    ["a login behind blanks and a tab", " ht\ttps://reader:s3cret@blog.example/kelp"],
    ["a login after a scheme with no slash", "https:reader:s3cret@blog.example/kelp"],
    ["a login after a scheme with one slash", "https:/reader:s3cret@blog.example/kelp"],
    ["a login in no valid URL", "https://reader:s3cret@blog example/kelp"],
    ["a login in an address inside it", "https://archive.example/2026/https://reader:s3cret@blog.example/kelp"],
    ["a login and no scheme or slashes", "reader:s3cret@blog.example/kelp"],
    ["a login and no scheme, with a user name that is no scheme", "first_reader:s3cret@blog.example/kelp"],
    ["an encoded login and no scheme", "first_reader%3As3cret%40blog.example/kelp"],
  ])("is left out of the list and the search when it has %s, and the page and its meta.json stay", (_, url) => {
    const written = claim(url);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect(lib.get(page.id)).toEqual({ ...page, canonicalUrl: null });
    expect(JSON.stringify([lib.list(), lib.search("zanzibarite")])).not.toContain("s3cret");
    expect(readFileSync(lib.pathOf(page, META_FILE), "utf8")).toBe(written);
  });

  it.each(["https://blog.example/kelp?by=a@b", "/kelp", "kelp?by=a@b", "kelp?by=a:b@c", "/a:b@c", "reader@/kelp", "lodash@4.17/index.html", "https://blog.example/@reader/kelp"])("is listed as it is written when it has no login: %s", (url) => {
    claim(url);
    lib.reindex();
    expect(lib.get(page.id).canonicalUrl).toBe(url);
  });

  it("is left out when the page has just been stored", async () => {
    const { archive } = await lib.importHtml("<title>Eelgrass</title><p>Meadows under the pier.</p>", { url: "https://blog.example/eelgrass" });
    const meta = { ...archive.meta, id: "eeeeeeeeeeee", url: "https://blog.example/again", canonicalUrl: "//reader:s3cret@blog.example/eelgrass" };
    const stored = await lib.add({ ...archive, meta } as Archive);
    expect(stored).toMatchObject({ id: "eeeeeeeeeeee", canonicalUrl: null });
  });

  it("is taken out of the files of an index made before it was checked, on the next open", () => {
    claim(LOGIN);
    lib.reindex();
    lib.db.prepare("UPDATE pages SET canonical_url = ? WHERE id = ?").run(LOGIN, page.id);
    lib.db.pragma("user_version = 4");
    expect(isInIndexFiles("s3cret")).toBe(true);
    lib = reopened(lib);
    expect(lib.get(page.id).canonicalUrl).toBeNull();
    expect(isInIndexFiles("s3cret")).toBe(false);
  });
});
