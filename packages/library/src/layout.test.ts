import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { importHtml, serializeMeta } from "@page-archiver/core";
import { describe, expect, it } from "vitest";
import { captureFolder, DB_FILE, libraryAround, resolveLibraryDir, slugify } from "./layout.ts";
import { archiveText, MAX_TEXT, readerText } from "./text.ts";
import { toFtsQuery } from "./search.ts";
import { urlKey } from "./versions.ts";

describe("resolveLibraryDir", () => {
  it("takes the flag, else $PA_LIBRARY, else ~/Archive/pages", () => {
    expect(resolveLibraryDir("/x/lib", { PA_LIBRARY: "/y" }, "/home/u")).toBe("/x/lib");
    expect(resolveLibraryDir(undefined, { PA_LIBRARY: "~/pages" }, "/home/u")).toBe("/home/u/pages");
    expect(resolveLibraryDir(undefined, {}, "/home/u")).toBe("/home/u/Archive/pages");
    expect(resolveLibraryDir("", {}, "/home/u")).toBe("/home/u/Archive/pages");
  });
});

describe("slugify and captureFolder", () => {
  it("makes short ASCII slugs", () => {
    expect(slugify("Tides of the Inner Basin")).toBe("tides-of-the-inner-basin");
    expect(slugify("Café — naïve résumé!")).toBe("cafe-naive-resume");
    expect(slugify("日本語")).toBe("page");
    expect(slugify("   ")).toBe("page");
    const long = slugify("a very long title that goes on and on well past the sixty character limit of a slug");
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long).toBe("a-very-long-title-that-goes-on-and-on-well-past-the-sixty");
  });

  it("files a capture under the UTC year and month it was taken", () => {
    expect(captureFolder({ id: "0a1b2c3d4e5f", title: "Kelp", capturedAt: "2026-12-31T23:30:00-05:00" })).toBe("2027/01/kelp-0a1b2c3d4e5f");
    expect(() => captureFolder({ id: "0a1b2c3d4e5f", title: "Kelp", capturedAt: "soon" })).toThrow(/capturedAt/);
  });
});

describe("indexed text", () => {
  it("is the reader copy's article without its header, else the archive's visible body", () => {
    const reader = `<html><head><title>T</title></head><body><article><header><h1>T</h1><p class="pa-byline">B</p></header>
      <div class="pa-content"><p>One <b>two</b></p><p>three</p></div></article></body></html>`;
    expect(readerText(reader)).toBe("One two three");
    const archive = `<html><head><title>No</title><style>.x{}</style></head><body><p>Seen</p><script>no()</script>
      <div><template shadowrootmode="open"><span>shadow text</span></template></div><noscript>no</noscript></body></html>`;
    expect(archiveText(archive)).toBe("Seen shadow text");
  });

  it.each(["<svg><text>drawn</text></svg>", "<math><mi>x</mi></math>", "<iframe>framed</iframe>", "<object>fallback</object>", "<canvas>fallback</canvas>"])("leaves out %s", (hidden) => {
    expect(archiveText(`<body><p>Seen</p>${hidden}<p>too</p></body>`)).toBe("Seen too");
  });

  it("leaves out the title of a page that has frames and no body", () => {
    expect(archiveText("<html><head><title>No</title></head><frameset></frameset></html>")).toBe("");
  });

  it("stops at the longest text the index takes", () => {
    expect(archiveText(`<body>${"a".repeat(MAX_TEXT + 1)}</body>`)).toHaveLength(MAX_TEXT);
    expect(MAX_TEXT).toBe(2 * 1024 * 1024);
  });
});

describe("toFtsQuery", () => {
  it("quotes words, keeps prefixes, phrases and operators between words", () => {
    expect(toFtsQuery("fog bell")).toBe('"fog" "bell"');
    expect(toFtsQuery("zanz*")).toBe('"zanz"*');
    expect(toFtsQuery('"rang the bell" keeper\'s')).toBe('"rang the bell" "keeper\'s"');
    expect(toFtsQuery("a OR b")).toBe('"a" OR "b"');
    expect(toFtsQuery("OR a OR OR b AND")).toBe('"a" OR "b"');
    expect(toFtsQuery('say "hi')).toBe('"say" "hi"');
    expect(() => toFtsQuery("- * ()")).toThrow(/nothing to search/);
  });
});

describe("urlKey", () => {
  it("ignores the fragment", () => {
    expect(urlKey("https://a.test/p?q=1#section")).toBe("https://a.test/p?q=1");
    expect(urlKey("not a url")).toBe("not a url");
  });
});

describe("libraryAround", () => {
  const { meta } = importHtml("<!doctype html><title>Kelp</title><p>Kelp.</p>", { url: "https://blog.example/kelp", reader: false });
  const listed = captureFolder(meta);

  function inTemp(run: (root: string) => void): void {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pa-around-")));
    try {
      run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  function put(dir: string): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "meta.json"), serializeMeta(meta));
  }

  it.each([".", "2026", "2026/01/new-one/deeper"])("finds the library a folder is in: %s", (folder) =>
    inTemp((root) => {
      writeFileSync(join(root, DB_FILE), "");
      mkdirSync(join(root, "2026"));
      expect(libraryAround(join(root, folder))).toBe(root);
    }));

  it("finds it through a link from outside", () =>
    inTemp((root) => {
      mkdirSync(join(root, "lib", "2026"), { recursive: true });
      writeFileSync(join(root, "lib", DB_FILE), "");
      symlinkSync(join("lib", "2026"), join(root, "link"));
      expect(libraryAround(join(root, "link"))).toBe(join(root, "lib"));
      expect(libraryAround(root)).toBeNull();
    }));

  it("knows a library by its pages' folders when its index is gone, and a capture saved elsewhere is none", () =>
    inTemp((root) => {
      put(join(root, "lib", listed));
      for (const folder of [listed, ".", "2026", "2026/01/new-one"]) expect(libraryAround(join(root, "lib", folder))).toBe(join(root, "lib"));
      put(join(root, dirname(listed), "kelp"));
      expect(libraryAround(join(root, dirname(listed), "kelp"))).toBeNull();
    }));
});
