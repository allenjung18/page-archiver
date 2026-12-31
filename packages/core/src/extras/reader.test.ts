import { Readability } from "@mozilla/readability";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { allElements, getAttr, parseDocument } from "../dom.ts";
import { importHtml } from "../import.ts";
import { extractReader, renderReader, type ReaderView } from "./reader.ts";

const ASSETS = "http://assets.test";

function fixture(name: string): { html: string; url: string } {
  const html = readFileSync(new URL(`../../../../fixtures/pages/${name}.html`, import.meta.url), "utf8").replaceAll("{{ASSETS}}", ASSETS);
  return { html, url: `http://pages.test/${name}.html` };
}

describe("extractReader", () => {
  it("finds the plain article's title and byline", () => {
    const { html, url } = fixture("plain-article");
    const view = extractReader(html, url)!;
    expect(view.title).toBe("The Lighthouse Keeper's Ledger");
    expect(view.byline).toBe("By A. Fixture · 12 March 2026");
    expect(view.lang).toBe("en");
    expect(view.siteName).toBeNull();
    expect(view.excerpt).toMatch(/^For forty years the keeper wrote one line a night/);
    expect(view.textContent).toContain("I rang the bell all night.");
    expect(view.content).toContain(`src="${ASSETS}/img/figure.png"`);
    expect(view.content).toContain(`href="http://pages.test/other.html"`);
  });

  it("finds the news article's title (site name cut off), byline, site and lang from its metadata", () => {
    const { html, url } = fixture("news-article");
    const view = extractReader(html, url)!;
    expect(view.title).toBe("Tides of the Inner Basin");
    expect(view.byline).toBe("Mara Quill");
    expect(view.siteName).toBe("The Harbour Gazette");
    expect(view.lang).toBe("en-GB");
    expect(view.excerpt).toBe("Why the inner basin floods twice a year, and what the harbour board plans to do about it.");
    expect(view.textContent).toContain("the public gallery is open");
    for (const junk of ["Subscribe now", "Related stories", "A record crab season", "Privacy"]) expect(view.textContent).not.toContain(junk);
  });

  it("keeps inlined images as they are", () => {
    const img = "data:image/png;base64," + Buffer.alloc(300, 7).toString("base64");
    const { html, url } = fixture("plain-article");
    const view = extractReader(html.replace(`${ASSETS}/img/figure.png`, img), url)!;
    expect(view.content).toContain(`src="${img}"`);
  });

  it("never lets a lazy-image attribute replace an inlined image, and keeps a small one", () => {
    const big = "data:image/jpeg;base64," + Buffer.alloc(300, 7).toString("base64");
    const tiny = "data:image/png;base64," + Buffer.alloc(20, 1).toString("base64");
    const { html, url } = fixture("plain-article");
    const page = html
      .replace(`<img src="${ASSETS}/img/hero.png"`, `<img class="hero lazyloaded" data-src="https://cdn.test/hero.jpg" data-srcset="https://cdn.test/hero.jpg 1x" src="${big}"`)
      .replace(`<img src="${ASSETS}/img/figure.png"`, `<img alt="ledger.png" src="${tiny}"`)
      .replace("<blockquote>", `<p><img class="lazy" data-src="https://cdn.test/never-loaded.png" alt="">A lazy image that never loaded.</p><blockquote>`);
    const view = extractReader(page, url)!;
    expect(view.content).toContain(`src="${big}"`);
    expect(view.content).toContain(`src="${tiny}"`);
    expect(view.content).not.toContain("cdn.test");
    expect(view.content).not.toContain("page-archiver-image:");
  });

  describe("puts an image back only where it was taken out", () => {
    const REMOTE = "https://t.invalid/x.png";
    const SMALL = "data:image/png;base64,BBBB";
    const NAMED = `<p>Seen <img page-archiver-image:1 src="${SMALL}" alt="a"> here.</p>`;
    const uri = `data:image/png;base64,AAAA srcset=${REMOTE} x=`;
    const craft = (crafted: string) => {
      const { html, url } = fixture("plain-article");
      return { html: html.replace(`${ASSETS}/img/figure.png`, uri).replace(`${ASSETS}/img/hero.png`, SMALL).replace("<blockquote>", `${crafted}<blockquote>`), url };
    };
    const opened = (page: string) => {
      const elements = allElements(parseDocument(page));
      return {
        remote: elements.flatMap((el) => [getAttr(el, "src"), getAttr(el, "srcset")]).filter((v) => v !== null && v !== uri && /https?:/.test(v)),
        restored: elements.filter((el) => getAttr(el, "src") === uri).map((el) => el.tagName),
      };
    };

    it.each([
      ["an attribute name", NAMED, `page-archiver-image:1=""`],
      ["another attribute", `<p>Seen <img src="${SMALL}" alt="page-archiver-image:1"> here.</p>`, `alt="page-archiver-image:1"`],
      ["part of a src", `<p>Seen <img src="page-archiver-image:1/a" alt="a"> here.</p>`, `src="page-archiver-image:1/a"`],
      ["the src of another element", `<p>Seen <video src="page-archiver-image:1" controls></video> here.</p>`, `src="page-archiver-image:1"`],
      ["text", `<p>Seen page-archiver-image:1 here.</p>`, "Seen page-archiver-image:1 here."],
    ])("leaves the token alone as %s", (_, crafted, kept) => {
      const { html, url } = craft(crafted);
      const page = renderReader(extractReader(html, url)!, { url, capturedAt: new Date(0) });
      expect(page).toContain(kept);
      expect(opened(page)).toEqual({ remote: [], restored: ["img"] });
    });

    it.each(["page-archiver-image:0", "page-archiver-image:1"])("never gives a page's own img written %s one of the page's images", (own) => {
      const { html, url } = craft(`<p>Seen <img src="${own}" alt="own"> here.</p>`);
      const { content } = extractReader(html, url)!;
      expect(content).toContain(`<img src="${own}" alt="own">`);
      expect(opened(content).restored).toEqual(["img"]);
    });

    it("chooses the tokens anew for each reader copy", () => {
      const tokens: string[] = [];
      const parse = vi.spyOn(Readability.prototype, "parse").mockImplementation(function (this: { _doc: Document }) {
        tokens.push(this._doc.querySelector("img")!.getAttribute("src")!);
        return null;
      });
      for (let copy = 0; copy < 2; copy++) extractReader(`<img src="${SMALL}">`, "https://a.test/");
      parse.mockRestore();
      expect(new Set(tokens).size).toBe(2);
    });

    it("leaves no token where the article copied one into another attribute", () => {
      const { html, url } = craft(`<p><img src="data:image/png;base64,CCCC" alt="a"><noscript><img src="https://t.invalid/y.jpg" alt="b"></noscript></p>`);
      const { content } = extractReader(html, url)!;
      expect(content).toContain(`data-old-src="data:image/png;base64,CCCC"`);
      expect(content).not.toContain("page-archiver-image:");
    });

    it("keeps an imported page's reader copy off the network", () => {
      const { html, url } = craft(NAMED);
      const { reader } = importHtml(html, { url });
      expect(opened(reader!.html)).toEqual({ remote: [], restored: ["img"] });
    });

    it("puts back the image of a source as well as of an img, and leaves no token behind", () => {
      const { html, url } = craft(`<p>Seen <picture src="data:,p"><source src="data:image/svg+xml,é x"><img src="data:image/png;base64,CCCC" alt="a"></picture> here.</p>`);
      const { content } = extractReader(html, url)!;
      expect(content).toContain(`<source src="data:image/svg+xml,é x">`);
      expect(content).toContain(`src="data:image/png;base64,CCCC"`);
      expect(content).not.toContain("page-archiver-image:");
    });
  });

  it("reads an article that lives in a shadow root", () => {
    const body = Array.from({ length: 6 }, (_, i) => `<p>Paragraph ${i} of a story told inside a web component, long enough that a reader view should keep it as the article body.</p>`).join("");
    const html = `<!doctype html><html lang="en"><head><title>Shadow story</title></head><body><nav><a href="/">Home</a></nav><story-card><template shadowrootmode="open"><style>p{color:red}</style><article><h1>Shadow story</h1>${body}</article></template></story-card></body></html>`;
    const view = extractReader(html, "http://pages.test/shadow.html")!;
    expect(view.title).toBe("Shadow story");
    expect(view.textContent).toContain("Paragraph 5 of a story told inside a web component");
    expect(view.content).not.toContain("color:red");
  });

  it("returns null when there is no article", () => {
    expect(extractReader("<!doctype html><title>t</title><body></body>", "http://pages.test/")).toBeNull();
  });
});

describe("renderReader", () => {
  const view: ReaderView = {
    title: `Fish & <Chips>`,
    byline: "By \"Someone\"",
    siteName: "Site",
    excerpt: null,
    lang: "en-GB",
    dir: "ltr",
    publishedTime: null,
    content: `<div><p onclick="alert(1)">Body <a href="javascript:alert(1)">x</a></p><script>alert(2)</script><img src="data:image/png;base64,AAAA"></div>`,
    textContent: "Body x",
  };
  const page = renderReader(view, { url: "https://example.com/a?b=1&c=2", capturedAt: new Date("2026-03-12T10:00:00Z") });

  it("writes a complete page with the header, escaped", () => {
    expect(page).toMatch(/^<!DOCTYPE html><html lang="en-GB" dir="ltr"><head>\s*<meta charset="utf-8">/);
    expect(page).toContain("<title>Fish &amp; &lt;Chips&gt;</title>");
    expect(page).toContain("<h1>Fish &amp; &lt;Chips&gt;</h1>");
    expect(page).toContain(`<p class="pa-byline">By "Someone"</p>`);
    expect(page).toContain(`<p class="pa-site">Site</p>`);
    expect(page).toContain(`<meta name="page-archiver:source-url" content="https://example.com/a?b=1&amp;c=2">`);
    expect(page).toContain(`<time datetime="2026-03-12T10:00:00.000Z">2026-03-12</time>`);
    expect(page).toContain(`<img src="data:image/png;base64,AAAA">`);
  });

  it("turns neither a hostile title nor a quoted image URI into remote markup", () => {
    const uri = `data:image/png;base64,AAAA"&quot;><img src="http://t.invalid/y.png">`;
    const { html, url } = fixture("plain-article");
    const page = html.replace(`${ASSETS}/img/figure.png`, uri.replace(/&/g, "&amp;").replace(/"/g, "&quot;")).replace("<blockquote>", "<p>see page-archiver-image:0 here</p><blockquote>");
    const content = extractReader(page, url)!.content;
    const title = `a</title></h1><img src="http://t.invalid/x.png">`;
    const elements = allElements(parseDocument(renderReader({ ...view, title, content }, { url: "https://example.com/", capturedAt: new Date(0) })));
    const sources = elements.map((el) => getAttr(el, "src")).filter((src) => src !== null);
    expect(sources.filter((src) => !src.startsWith("data:") && !src.startsWith(ASSETS))).toEqual([]);
    expect(sources).toContain(uri);
  });

  it("carries no script, handler or javascript: URL", () => {
    expect(page).not.toMatch(/<script|onclick|javascript:/i);
  });

  it("leaves out the site and byline lines when there are none", () => {
    const bare = renderReader({ ...view, siteName: null, byline: null, lang: null, dir: null }, { url: "https://example.com/", capturedAt: new Date(0) });
    expect(bare).not.toMatch(/class="pa-site"|class="pa-byline"|<html [^>]*(lang|dir)=/);
  });
});
