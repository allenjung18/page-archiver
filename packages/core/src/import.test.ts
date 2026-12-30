import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { importHtml, readOwnStamp, readSavedHeader, readSingleFileHeader } from "./import.ts";
import { parseDocument, serializeDocument } from "./dom.ts";
import { finalizeStamp, readStamp, stamp, verifyStamp } from "./stamp.ts";

const SAVE = `<!DOCTYPE html> <html lang="en"><!--
 Page saved with SingleFile 
 url: https://example.org/notes/kelp#top 
 saved date: Mon Oct 19 2026 10:00:00 GMT-0700 (Pacific Daylight Time)
--><head><meta charset="utf-8"><title>Kelp forests</title><script>alert(1)</script>
<link rel="canonical" href="https://example.org/kelp"></head>
<body><article><h1>Kelp forests</h1><p>The kelp grows quickly in cold water near the shelf. Otters keep urchins in check, which keeps
the forest standing through the long winter storms of the northern coast.</p><p onclick="steal()">Holdfasts grip the rock and the
stipes hold the canopy up toward the light, a metre a week in a good spring.</p><a href="javascript:alert(2)">x</a></article></body></html>`;

describe("readSingleFileHeader", () => {
  it("reads the url and the saved date", () => {
    expect(readSingleFileHeader(SAVE)).toEqual({ url: "https://example.org/notes/kelp#top", savedAt: new Date("2026-10-19T17:00:00Z") });
  });

  it("is null for a file SingleFile did not write, and a bad date is null", () => {
    expect(readSingleFileHeader("<!doctype html><!-- hello --><p>x")).toBeNull();
    expect(readSingleFileHeader("<!--\n Page saved with SingleFile\n url: https://a.test/\n saved date: not a date\n-->")).toEqual({ url: "https://a.test/", savedAt: null });
  });

  it("takes a date outside the years 1000 to 9999 as no date (a library folder is named by a four-digit year)", () => {
    for (const date of ["Sat Jan 01 10000 00:00:00 GMT+0000", "Mon Jan 01 0999 00:00:00 GMT+0000"]) {
      const html = `<!--\n Page saved with SingleFile\n url: https://a.test/\n saved date: ${date}\n-->`;
      expect(readSingleFileHeader(html), date).toEqual({ url: "https://a.test/", savedAt: null });
    }
    expect(readSingleFileHeader("<!--\n Page saved with SingleFile\n url: https://a.test/\n saved date: Fri Dec 31 9999 23:59:59 GMT+0000\n-->")?.savedAt).toEqual(new Date("9999-12-31T23:59:59Z"));
  });
});

describe("importHtml", () => {
  it("sanitizes, stamps and describes a SingleFile save", () => {
    const a = importHtml(SAVE, { id: "abcdefabcdef", tags: ["sea", " sea "], source: "kelp.html" });
    expect(a.html).not.toMatch(/<script|onclick|javascript:/i);
    expect(verifyStamp(a.html)).toBe(true);
    expect(readStamp(a.html)).toMatchObject({ "source-url": "https://example.org/notes/kelp#top", "captured-at": "2026-10-19T17:00:00.000Z", "canonical-url": "https://example.org/kelp" });
    expect(a.meta).toMatchObject({
      id: "abcdefabcdef",
      url: "https://example.org/notes/kelp#top",
      canonicalUrl: "https://example.org/kelp",
      title: "Kelp forests",
      site: "example.org",
      capturedAt: "2026-10-19T17:00:00.000Z",
      tags: ["sea"],
      sha256: a.sha256,
      sourceSha256: createHash("sha256").update(SAVE).digest("hex"),
    });
    expect(a.meta.warnings[0]).toBe("imported from kelp.html (SingleFile)");
    expect(a.html).not.toContain("kelp.html");
    expect(importHtml(SAVE, { id: "abcdefabcdef", source: "renamed.html" }).sha256).toBe(a.sha256);
    expect(a.meta.warnings[1]).toMatch(/^removed 1 script elements and 2 script attributes$/);
    expect(a.reader?.html).toContain("Holdfasts grip the rock");
    expect(a.meta.bytes.reader).toBe(Buffer.byteLength(a.reader!.html));
  });

  it("takes the URL and date it is given when the file has none, and refuses without a URL", () => {
    const plain = "<!doctype html><title>T</title><p>Body text.";
    const a = importHtml(plain, { url: "https://a.test/p", savedAt: new Date("2026-01-02T03:04:05Z"), reader: false });
    expect(a.meta).toMatchObject({ url: "https://a.test/p", capturedAt: "2026-01-02T03:04:05.000Z", title: "T" });
    expect(a.reader).toBeUndefined();
    expect(() => importHtml(plain)).toThrow(/which URL/);
    expect(() => importHtml(plain, { url: "file:///etc/passwd" })).toThrow(/only http/);
  });

  it("refuses a URL with a password, given or in the file, without repeating it", () => {
    const signedIn = SAVE.replace(/url: https?:\/\//, "$&bob:s3cret@");
    expect(signedIn).not.toBe(SAVE);
    expect(() => importHtml(SAVE, { url: "https://bob:s3cret@a.test/" })).toThrow(/^(?!.*s3cret).*user name or a password/);
    expect(() => importHtml(signedIn)).toThrow(/^(?!.*s3cret)the file was saved from a URL with a user name or a password.*pass the URL without them$/);
  });

  it("keeps no copy of the password of the URL a file was saved from, when another URL is given", () => {
    const own = "https://bob:s3&cret@a.test/k";
    const html = `<!doctype html><html><!--\n Page saved with SingleFile\n url: ${own}\n saved date: 2026-03-12T10:00:00Z\n--><head><title>T</title></head><body><a href="https://bob:s3&amp;cret@a.test/next">bob next</a></body></html>`;
    const a = importHtml(html, { url: "https://a.test/k" });
    expect(JSON.stringify(a)).not.toMatch(/s3&|cret/);
    expect(a.html).toContain('<a href="https://a.test/next">bob next</a>');
    expect(a.meta.url).toBe("https://a.test/k");
  });

  it("keeps no password in the warnings of one of its own archives either", () => {
    const own = "https://bob:s3cret@a.test/k";
    const html = `<!doctype html><html><head><meta name="page-archiver:source-url" content="${own}"><meta name="page-archiver:captured-at" content="2026-03-12T10:00:00.000Z"><meta name="page-archiver:warnings" content="[&quot;not fetched: ${own}.png&quot;]"><title>T</title></head><body><p>x</p></body></html>`;
    const a = importHtml(html, { url: "https://a.test/k" });
    expect(a.meta.warnings).toContain("not fetched: https://a.test/k.png");
    expect(JSON.stringify(a)).not.toContain("s3cret");
  });

  it("takes the password out of the page's own links, however the file writes them, and leaves the rest alone", () => {
    const html = (url: string) =>
      `<!doctype html><html><!--\n Page saved with SingleFile\n url: ${url}\n--><head><title>T</title><style>p{background:url(https://bob:s3cret@a.test/i.png)}</style></head><body><!-- https://bob:s3cret@a.test/c --><a href="https://bob:s&#51;cr&#101;t@a.test/n">n</a><template><a href="//bob:s3cret@a.test/t">t</a></template><p>Write to bob@a.test or https://bob@other.test/</p></body></html>`;
    const moved = importHtml(html("https://old.test/@k"), { url: "https://a.test/k" }).html;
    expect(moved).not.toContain("s3cret");
    expect(moved).toContain("url: https://old.test/@k\n");
    for (const [from, given] of [["https://a.test/k", undefined], ["https://bob:s3cret@a.test/k", "https://b.example/k"], ["https:bob@a.test/", "https://a.test/k"], ['https://bob:s3cret"q@a.test/k', "https://a.test/k"], ["https://bob:s3cret@a.test:99999/", "https://a.test/k"], ["https://a.test./k", undefined], ["https://b.test/k", "https://a.test./k"]] as const) {
      const a = importHtml(html(from), { url: given });
      expect(JSON.stringify(a), from).not.toContain("s3cret");
      expect(a.html).toContain('<a href="https://a.test/n">n</a><template><a href="//a.test/t">t</a></template><p>Write to bob@a.test or https://bob@other.test/</p>');
      expect(a.html, from).toContain(`url: ${given && from.includes("@") ? given : from}\n`);
    }
  });

  it("takes the password out of a URL without a scheme where the page reads one, and leaves text alone", () => {
    const own = "//bob:s3cret@a.test";
    const html = (more: string, url: string) =>
      `<!doctype html><title>T</title>${markup(url)}${["srcdoc", "data-page-archiver-unfetched-srcdoc"].map((name) => `<iframe ${name}="${serializeDocument(parseDocument(markup(url))).replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`).join("")}${more}`;
    const markup = (url: string) =>
      `<style>p{background:url(${url}/1.png)}</style><img srcset="/0.png 1x, ${url}/2.png 2x"><img data-srcset="/0.png 1x, ${url}/7.png 2x"><p style="background:image-set('${url}/3.png' 1x)">Kelp</p><svg><style>@import "${url}/4.css";</style><rect fill="url(${url}/5.svg#g)"/></svg><a href="ht&#10;tps:${url}/6">n</a>`;
    const text = `<p title="url('//bob@a.test')">Write '//bob@a.test' or ssh://git@a.test, url(//bob@a.test)</p>`;
    const a = importHtml(html(text, own), { url: "https://a.test/k" });
    expect(JSON.stringify(a)).not.toContain("s3cret");
    expect(a.html).toContain(text);
    expect(a.html).toBe(importHtml(html(text, "//a.test"), { url: "https://a.test/k", savedAt: a.capturedAt }).html);
    expect(importHtml(html("", "//bob:s3cret@b.test"), { url: "https://a.test/k" }).html.match(/s3cret/g)).toHaveLength(21);
  });

  it.each([
    ["style", (url: string) => `b:url(${url}/1.png)`],
    ["fill", (url: string) => `URL(${url}/1.svg#g)`],
    ["cursor", (url: string) => `image-set('${url}/1.png' 1x)`],
    ["values", (url: string) => `url(${url}/1.svg#g)`],
    ["data-bg", (url: string) => `url(${url}/1.png)`],
    ["data-value", (url: string) => `url(${url}/1.png)`],
    ["data-srcdoc", (url: string) => `${url}/1`],
    ["href", (url: string) => `ht&#10;tps:${url.slice(2)}/1`],
  ])("takes the password out of %s", (name, value) => {
    const html = (url: string) => `<!doctype html><title>T</title><p ${name}="${value(url)}">x</p>`;
    const { html: clean, capturedAt } = importHtml(html("//bob:s3cret@a.test"), { url: "https://a.test/k" });
    expect(clean).toBe(importHtml(html("//a.test"), { url: "https://a.test/k", savedAt: capturedAt }).html);
  });

  it.each(["title", "alt", "label", "summary", "placeholder", "value", "content", "aria-label", "href"])("leaves CSS written in %s alone", (name) => {
    const text = `<p ${name}="b:url(//bob@a.test/1.png)">x</p><p title="https: write to bob@a.test">y</p>`;
    expect(importHtml(`<!doctype html><title>T</title>${text}`, { url: "https://a.test/k" }).html).toContain(text);
  });

  it("leaves a quoted address in an attribute without CSS alone", () => {
    const text = `<p data-note="Write '//bob@a.test'">x</p>`;
    expect(importHtml(`<!doctype html><title>T</title>${text}`, { url: "https://a.test/k" }).html).toContain(text);
  });

  it.each(["srcdoc", "data-page-archiver-unfetched-srcdoc"])("keeps no password that only the source of a frame's %s shows", (name) => {
    const { html } = importHtml(`<!doctype html><title>T</title><iframe ${name}="<p id=x id='//bob:s3cret@a.test/1'>x</p>"></iframe>`, { url: "https://a.test/k" });
    expect(html).not.toContain("s3cret");
  });

  it("takes the URL given when the one in the file cannot be read", () => {
    const html = "<!doctype html><!--\n Page saved with SingleFile\n url: nowhere\n--><title>T</title><p>nowhere else</p>";
    expect(() => importHtml(html)).toThrow(/^not a URL/);
    const a = importHtml(html, { url: "https://a.test/k" });
    expect(a.meta.url).toBe("https://a.test/k");
    expect(a.html).toContain("<p>nowhere else</p>");
  });

  it.each([
    ["markup that holds no script", `<base href="https://a.test/"><meta http-equiv="content-security-policy" content="x"><noscript>n</noscript><a ping="https://b.test/">x</a>`, []],
    ["a script alone", "<script>x()</script>", ["removed 1 script elements and 0 script attributes"]],
    ["scripts of a frame set aside", `<iframe data-page-archiver-unfetched-srcdoc="<script>x()</script><p onclick='x()'>t</p><object data='data:text/html,x'></object>"></iframe>`, ["removed 1 script elements and 1 script attributes", "removed 1 data: documents"]],
    ["each kind of script", `<script>x()</script><p onclick="x()">x</p><a href="javascript:x()">x</a><svg><set to="javascript:x()"/></svg><iframe srcdoc="<script>x()</script>"></iframe>`, ["removed 2 script elements and 3 script attributes"]],
    ["a frame's data: document", `<iframe src="data:text/html,x"></iframe>`, ["removed 1 data: documents"]],
  ])("says what it removed of %s", (_what, body, notes) => {
    expect(importHtml(`<!doctype html><title>T</title>${body}`, { url: "https://a.test/k", reader: false }).meta.warnings.slice(1)).toEqual(notes);
  });

  it("makes links absolute by the file's own <base>, a frame's by its own or its page's", () => {
    const frame = (base: string) => `<iframe srcdoc='${base}<a href="in">in</a>'></iframe>`;
    const { html, meta } = importHtml(
      `<!doctype html><head><title>T</title><svg><base href="https://svg.test/"/></svg><base target="_blank"><base href="//bob:s3cret@example.com/a/"><base href="https://second.test/"><link rel="canonical" href="post"></head><a href="next.html">n</a><a href="#top">t</a><form action="../go"></form><img src="i.png">${frame("")}${frame('<base href="b/">')}`,
      { url: "https://a.test/k", reader: false },
    );
    for (const kept of ['<a href="https://example.com/a/next.html">', '<a href="#top">', '<form action="https://example.com/go">', '<img src="i.png">', "<a href=&quot;https://example.com/a/in&quot;>", "<a href=&quot;https://example.com/a/b/in&quot;>"]) expect(html).toContain(kept);
    expect(meta.canonicalUrl).toBe("https://example.com/a/post");
    expect(html).not.toContain("s3cret");
    expect(importHtml('<!doctype html><base href="https://b.test/d/"><title>T</title><link rel="Canonical shortlink" href="post">', { url: "https://a.test/k", reader: false }).meta.canonicalUrl).toBe("https://b.test/d/post");
    expect(importHtml('<!doctype html><base href="https://b.test/d/"><title>T</title><link rel="canonical nofollow" href="post">', { url: "https://a.test/k", reader: false }).meta.canonicalUrl).toBe("https://b.test/d/post");
    expect(importHtml(`<!doctype html><base href="https://b.test/"><title>T</title>${frame("").replace("srcdoc", "data-page-archiver-unfetched-srcdoc")}`, { url: "https://a.test/k", reader: false }).html).toContain("<a href=&quot;https://b.test/in&quot;>");
    expect(importHtml(`<!doctype html><title>T</title>${frame('<base href="b/">')}`, { url: "https://a.test/k", reader: false }).html).toContain("<a href=&quot;https://a.test/b/in&quot;>");
  });

  it("makes the images of the reader copy absolute by the file's own <base>, and names the page by its own URL", () => {
    const { reader, meta } = importHtml(`<!doctype html><base href="https://b.test/d/"><article><img src="i.png">${"<p>Kelp grows in cold water, and it grows fast there.</p>".repeat(20)}</article>`, { url: "https://a.test/k" });
    expect(reader?.html).toContain('<img src="https://b.test/d/i.png">');
    expect(meta.title).toBe("https://a.test/k");
  });

  it("changes nothing else in a file with a <base>", () => {
    const at = (markup: string) => importHtml(`<!doctype html><base href="https://example.com/a/"><title>T</title>${markup}`, { url: "https://a.test/k", reader: false }).html;
    expect(at('<link rel="canonical stylesheet" href="s.css">')).toContain('href="s.css"');
    expect(at('<link rel="canonical icon" href="s.png">')).toContain('href="s.png"');
    expect(at('<link rel="alternate" href="feed.xml">')).toContain('href="feed.xml"');
    expect(at('<link rel="canonical">')).toContain('<link rel="canonical">');
    expect(at("<plaintext>hi")).toContain("<pre>hi</pre></body></html>");
    expect(at('<svg><a xlink:href="x" href="y">t</a></svg>')).toContain('<a xlink:href="https://example.com/a/x" href="https://example.com/a/y">');
  });

  it.each([
    ["a link", '<base href="https://a.test/d/"><a href="https:bob:s3cret@a.test/x">x</a>'],
    ["the canonical link", '<base href="https://a.test/d/"><link rel="canonical" href="https:bob:s3cret@a.test/x">'],
    ["the <base>", '<base href="https:bob:s3cret@a.test/"><a href="x">x</a>'],
    ["a link with a tab in its scheme, resolved by a <base>", '<base href="https://a.test/d/"><a href="https&#9;:bob:s3cret@a.test/x">x</a>'],
  ])("keeps no password written without slashes in %s", (_where, markup) => {
    const a = importHtml(`<!doctype html><title>T</title>${markup}`, { url: "https://a.test/k", reader: false });
    expect(a.html + JSON.stringify(a.meta)).not.toContain("s3cret");
  });

  it.each([
    ["none", ""],
    ["one that is no web address", '<base href="file:///home/me/">'],
    ["one that cannot be read", '<base href="https://[/">'],
  ])("leaves relative links as they are when the file's <base> is %s", (_what, base) => {
    expect(importHtml(`<!doctype html><title>T</title>${base}<a href="next.html">n</a>`, { url: "https://a.test/k", reader: false }).html).toContain('<a href="next.html">');
  });

  it("names a page without a title by its URL, not by the title of an icon", () => {
    const icon = "<svg><title>Close menu</title></svg>";
    const title = (html: string) => importHtml(`<!doctype html>${html}`, { url: "https://a.test/k", reader: false }).meta.title;
    expect(title(icon)).toBe("https://a.test/k");
    expect(title(`<body>${icon}<title>Kelp</title>`)).toBe("Kelp");
  });

  it("lets an explicit URL win over the file's own", () => {
    expect(importHtml(SAVE, { url: "https://other.test/k" }).meta.url).toBe("https://other.test/k");
  });
});

describe("importHtml of an archive page-archiver made (the Chrome extension's)", () => {
  function ours(body = "<p>Captured text, long enough to read.</p>", head = ""): string {
    const doc = parseDocument(`<!doctype html>${head}<title>Ours</title>${body}`);
    stamp(doc, { sourceUrl: "https://made.test/p", capturedAt: new Date("2026-10-20T08:00:00Z"), toolVersion: "0.1.0", warnings: ["x.png: fetch failed (HTTP 404); set aside"] });
    return finalizeStamp(serializeDocument(doc)).html;
  }

  it("keeps the stamp's URL, capture time and warnings, and says nothing about an import", () => {
    expect(readOwnStamp(ours())).toEqual({
      tool: "page-archiver",
      url: "https://made.test/p",
      savedAt: new Date("2026-10-20T08:00:00Z"),
      warnings: ["x.png: fetch failed (HTTP 404); set aside"],
    });
    const a = importHtml(ours(), { savedAt: new Date("2030-01-01T00:00:00Z"), source: "the Chrome extension", reader: false });
    expect(a.meta).toMatchObject({ url: "https://made.test/p", capturedAt: "2026-10-20T08:00:00.000Z", title: "Ours" });
    expect(a.meta.warnings).toEqual(["x.png: fetch failed (HTTP 404); set aside"]);
    expect(JSON.parse(readStamp(a.html)["warnings"]!)).toEqual(a.meta.warnings);
    expect(verifyStamp(a.html)).toBe(true);
    expect(a.html).toBe(ours());
  });

  it.each([
    ["edited", true, (html: string) => html.replace("long enough", "short enough")],
    ["cut short", true, (html: string) => html.slice(0, -40)],
    ["cut short before its tool version", false, (html: string) => html.slice(0, html.indexOf('<meta name="page-archiver:tool-version"'))],
    ["cut short before its date", false, (html: string) => html.slice(0, html.indexOf('<meta name="page-archiver:captured-at"'))],
    ["edited, imported and edited again", true, (html: string) => importHtml(html.replace("long enough", "short enough"), { reader: false }).html.replace("short enough", "long")],
  ])("warns once that a file %s since it was made does not match its hash", (_what, whole, change) => {
    const a = importHtml(change(ours()), { url: "https://made.test/p", reader: false });
    const note = "the file does not match its own hash: it was edited or cut short after it was saved";
    expect(a.meta.warnings.filter((w) => w !== "imported from a saved file")).toEqual([...(whole ? ["x.png: fetch failed (HTTP 404); set aside"] : []), note]);
    expect(readOwnStamp(a.html)?.warnings).toEqual(a.meta.warnings);
  });

  it("does not call a SingleFile save without a </head> cut short", () => {
    const html = "<!doctype html><!--\n Page saved with SingleFile\n url: https://a.test/\n saved date: 2026-03-12T10:00:00Z\n--><title>T</title><p>x";
    expect(importHtml(html, { reader: false }).meta.warnings).toEqual(["imported from a saved file (SingleFile)"]);
  });

  it("warns of an edit to an archive that SingleFile saved first", () => {
    const first = importHtml(SAVE, { reader: false }).html;
    expect(importHtml(first, { reader: false }).meta.warnings).toEqual(readOwnStamp(first)?.warnings);
    expect(importHtml(first.replace("</body>", "<p>Added.</p></body>"), { reader: false }).meta.warnings).toContain("the file does not match its own hash: it was edited or cut short after it was saved");
  });

  it("says when it found no article for a reader copy", () => {
    expect(importHtml("<!doctype html><title>T</title>", { url: "https://a.test/k" }).meta.warnings).toContain("no reader copy: no article found in the page");
  });

  it("does not call its own reader copy edited, which has no hash", () => {
    const reader = importHtml(ours(`<article>${"<p>Kelp grows in cold water, and it grows fast there.</p>".repeat(20)}</article>`)).reader!.html;
    expect(importHtml(reader, { reader: false }).meta.warnings).toEqual([]);
  });

  it("reads the stamp only, not a page-archiver meta in the page's body", () => {
    const quoting = ours('<p>Text.</p><meta name="page-archiver:capture-id" content="elsewhere"><meta name="page-archiver:source-url" content="https://elsewhere.test/">');
    expect(readOwnStamp(quoting)).toMatchObject({ url: "https://made.test/p", captureId: undefined });
    expect(importHtml(quoting, { reader: false }).html).toBe(quoting);
  });

  it("reads the stamp only, not a page-archiver meta in a comment of the page's head", () => {
    const quoting = ours(undefined, '<html><head><!--<meta name="page-archiver:source-url" content="https://elsewhere.test/"><meta name="page-archiver:captured-at" content="2030-01-01T00:00:00.000Z">--><meta name="viewport" content="w">');
    expect(importHtml(quoting, { reader: false }).meta).toMatchObject({ url: "https://made.test/p", capturedAt: "2026-10-20T08:00:00.000Z" });
  });

  it("takes a stamped capture time outside the years 1000 to 9999 as no time", () => {
    const doc = parseDocument(`<!doctype html><title>Far</title><p>Captured text.</p>`);
    stamp(doc, { sourceUrl: "https://made.test/far", capturedAt: new Date("+010000-01-01T00:00:00Z"), toolVersion: "0.1.0", warnings: [] });
    expect(readOwnStamp(finalizeStamp(serializeDocument(doc)).html)?.savedAt).toBeNull();
  });

  it("still sanitizes it, whatever it claims to be", () => {
    const a = importHtml(ours('<script>steal()</script><p onclick="x()">Text.</p>'), { reader: false });
    expect(a.html).not.toMatch(/<script|onclick/);
    expect(a.meta.warnings).toEqual(["x.png: fetch failed (HTTP 404); set aside", "removed 1 script elements and 1 script attributes"]);
  });

  it.each([
    ["an attribute", `<img src onerror="x()">`, { elements: 0, attributes: 2 }],
    ["an element", `<script>x()</script>`, { elements: 1, attributes: 1 }],
  ])("counts in its note and its stamp %s that only a second reading shows", (_what, late, removed) => {
    const nested = `<math><mtext><table><mglyph><style></math>${late}</style></mglyph></table></mtext></math>`;
    const a = importHtml(`<!doctype html><title>T</title><p onclick="x()">Text.</p>${nested}`, { url: "https://made.test/p", reader: false });
    const note = `removed ${removed.elements} script elements and ${removed.attributes} script attributes`;
    expect(a.meta.warnings).toEqual(["imported from a saved file", note]);
    expect(readOwnStamp(a.html)?.warnings).toEqual(["imported from a saved file", note]);
    expect(a.stats.removed).toEqual(removed);
    expect(verifyStamp(a.html)).toBe(true);
  });

  it.each([
    ["the page", (html: string) => html],
    ["a frame set aside", (html: string) => `<iframe data-page-archiver-unfetched-srcdoc="${html}"></iframe>`],
  ])("drops the password of a link that only a second reading of %s shows", (_where, put) => {
    const nested = "<math><mtext><table><mglyph><style></math><a href=//user:pw@made.test/x>x</a></style></mglyph></table></mtext></math>";
    expect(importHtml(`<!doctype html><title>T</title>${put(nested)}`, { url: "https://made.test/p", reader: false }).html).not.toContain("user:pw");
  });

  it("keeps a <plaintext> frame free of the tags written after it", () => {
    const { html } = importHtml(`<!doctype html><title>T</title><iframe srcdoc="<plaintext>hi"></iframe>`, { url: "https://made.test/p", reader: false });
    expect(html).toContain(`<pre>hi</pre></body></html>"`);
  });

  it("prefers its own intact stamp to a SingleFile comment the page carried, and SingleFile's to a stamp edited since", () => {
    expect(readSavedHeader(SAVE)).toMatchObject({ tool: "singlefile", url: "https://example.org/notes/kelp#top" });
    expect(readSavedHeader("<!doctype html><p>x")).toBeNull();
    const quoting = ours(`<!--\n Page saved with SingleFile\n url: https://elsewhere.test/\n saved date: 2001-01-01T00:00:00Z\n--><p>Quoted.</p>`);
    expect(quoting).toContain("Page saved with SingleFile");
    expect(readSavedHeader(quoting)).toMatchObject({ tool: "page-archiver", url: "https://made.test/p", savedAt: new Date("2026-10-20T08:00:00Z") });
    const a = importHtml(quoting, { reader: false });
    expect(a.meta).toMatchObject({ url: "https://made.test/p", capturedAt: "2026-10-20T08:00:00.000Z" });
    expect(a.meta.warnings).toEqual(["x.png: fetch failed (HTTP 404); set aside"]);
    expect(readSavedHeader(quoting.replace("Quoted.", "Edited."))).toMatchObject({ tool: "singlefile", url: "https://elsewhere.test/" });
  });
});
