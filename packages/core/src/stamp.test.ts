import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseDocument, serializeDocument } from "./dom.ts";
import { canonicalUrl, finalizeStamp, readStamp, stamp, verifyStamp } from "./stamp.ts";

const AT = new Date("2026-10-20T08:00:00.000Z");

function stamped(html: string, sourceUrl = "http://site.test/a?x=1&y=2") {
  const doc = parseDocument(html);
  stamp(doc, { sourceUrl, canonicalUrl: canonicalUrl(doc), capturedAt: AT, toolVersion: "9.9.9" });
  return finalizeStamp(serializeDocument(doc));
}

describe("serializeDocument", () => {
  it("keeps a doctype's public and system ids, so quirks mode survives", () => {
    for (const dt of [
      `<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">`,
      `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">`,
      `<!DOCTYPE html SYSTEM "about:legacy-compat">`,
    ]) {
      const doc = parseDocument(`${dt}<p>x</p>`);
      const out = serializeDocument(doc);
      expect(out.startsWith(dt), out.slice(0, 120)).toBe(true);
      expect(parseDocument(out).mode).toBe(doc.mode);
    }
    expect(serializeDocument(parseDocument(`<!doctype html><p>x</p>`)).startsWith("<!DOCTYPE html><html>")).toBe(true);
    expect(parseDocument(serializeDocument(parseDocument(`<p>no doctype</p>`))).mode).toBe("quirks");
  });
});

describe("stamp", () => {
  it("keeps no password of the page's canonical link", () => {
    expect(readStamp(stamped(`<link rel="canonical" href="https://bob:s3cret@www.a.test/k">`).html)["canonical-url"]).toBe("https://www.a.test/k");
  });

  it("writes the summarized warnings as JSON, read back by readStamp, covered by the hash", () => {
    const doc = parseDocument(`<!doctype html><title>t</title>`);
    const warnings = [`2 resources could not be loaded, set aside`, `canvas "c" & co`, "no-break\u00a0space, written &nbsp; and &amp;quot;"];
    stamp(doc, { sourceUrl: "http://s.test/", capturedAt: AT, toolVersion: "1", warnings });
    const { html } = finalizeStamp(serializeDocument(doc));
    expect(JSON.parse(readStamp(html)["warnings"]!)).toEqual(warnings);
    expect(verifyStamp(html)).toBe(true);
    expect(readStamp(stamped(`<title>t</title>`).html)["warnings"]).toBeUndefined();
  });

  it("writes charset first, then the page-archiver metas", () => {
    const { html } = stamped(`<!doctype html><html><head><title>t</title><link rel="canonical" href="https://example.com/c"></head><body>b</body></html>`);
    const head = html.slice(html.indexOf("<head>") + 6, html.indexOf("<title>"));
    expect(head.startsWith(`<meta charset="utf-8">`)).toBe(true);
    expect(readStamp(html)).toEqual({
      "source-url": "http://site.test/a?x=1&y=2",
      "canonical-url": "https://example.com/c",
      "captured-at": "2026-10-20T08:00:00.000Z",
      "tool-version": "9.9.9",
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it("replaces the page's own charset declarations and any earlier stamp", () => {
    const { html } = stamped(
      `<html><head><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"><meta charset="windows-1252"><meta name="page-archiver:source-url" content="old"></head></html>`,
    );
    expect(html.match(/charset/g)).toHaveLength(1);
    expect(html).not.toContain("old");
  });

  it("omits canonical-url when the page has none", () => {
    expect(readStamp(stamped(`<p>x</p>`).html)).not.toHaveProperty("canonical-url");
  });

  it("hashes the file so a change is detectable", () => {
    const { html, sha256 } = stamped(`<p>hello</p>`);
    expect(readStamp(html)["sha256"]).toBe(sha256);
    expect(verifyStamp(html)).toBe(true);
    expect(verifyStamp(html.replace("hello", "hullo"))).toBe(false);
    expect(verifyStamp("<p>no stamp</p>")).toBe(false);
  });

  describe("a page that quotes another archive's stamp", () => {
    const quoted = stamped(`<title>other</title>`, "http://other.test/").html;
    const own = "http://own.test/";

    it.each([
      ["in a comment before the doctype", `<!--${quoted}--><!doctype html><title>t</title>`],
      ["in a comment before <html>", `<!doctype html><!--${quoted}--><html lang="en"><title>t</title>`],
      ["in a comment before <head>", `<!doctype html><html lang="en"><!--${quoted}--><head><title>t</title>`],
      ["in an attribute of <html>", `<!doctype html><html data-a='${quoted}'><head><title>t</title>`],
      ["in an attribute of <head>", `<!doctype html><html><head data-a='${quoted}'><title>t</title>`],
      ["in a comment between the head's metas", `<!doctype html><html><head><meta name="a"><!--${quoted}--><meta name="b"><title>t</title>`],
      ["in an attribute of the head's first meta", `<!doctype html><html><head><meta name="a" content='${quoted}'><title>t</title>`],
      ["in a comment without its hash", `<!doctype html><html><head><!--<meta name="page-archiver:source-url" content="http://other.test/">--><meta name="b"><title>t</title>`],
    ])("is stamped, read and checked by its own: %s", (_, page) => {
      const { html, sha256 } = stamped(page, own);
      expect(html).toContain("http://other.test/");
      expect(readStamp(html)).toMatchObject({ "source-url": own, sha256 });
      expect(verifyStamp(html)).toBe(true);
    });

    it.each([
      ["in a comment before <head>", `<!doctype html><!--${quoted}--><html><head><title>t</title></head><body>b</body></html>`],
      ["in a comment between the head's metas", `<!doctype html><html><head><meta name="a"><!--${quoted}--><meta name="b"></head><body>b</body></html>`],
      ["in an attribute of the head's first meta", `<!doctype html><html><head><meta name="a" content='${quoted}'></head><body>b</body></html>`],
      ["in the body", `<!doctype html><html><head><title>t</title></head><body>${quoted}</body></html>`],
      ["in the body that a byte-order mark opens", `<!doctype html><html><head>\ufeff${quoted.slice(quoted.indexOf("<meta"))}`],
      ...["<!--a--!>", "<!-->", "<!--->"].map((comment) => [`in the body after ${comment}`, `<!doctype html><html><head>${comment}<body><!--b-->${quoted.slice(quoted.indexOf("<meta"))}`]),
      ...["<meta content='>", "<meta content = '>", "<meta"].map((tag) => [`after the cut-off tag ${tag}`, `<!doctype html><html><head>${tag}${quoted.slice(quoted.indexOf("<meta"))}"`]),
      ["in the body, without a </head>", `<!doctype html><html><head><title>t</title><body>${quoted}</body></html>`],
      ["in the text of a page without a <head>", `<p>${quoted}</p>`],
    ])("has no stamp when it was not archived: %s", (_, page) => {
      expect(readStamp(page)).toEqual({});
      expect(verifyStamp(page)).toBe(false);
    });
  });

  it("does not check a hash that stands in the body, even the file's own", () => {
    const page = (hash: string) => `<!doctype html><html><head><title>t</title></head><body><meta name="page-archiver:sha256" content="${hash}"></body></html>`;
    expect(verifyStamp(page(createHash("sha256").update(page("0".repeat(64))).digest("hex")))).toBe(false);
  });

  it.each([`<html lang="en"'>`, `<html a"b='x>y'>`, `<html =">`, `<html a= b="x>`, `<html a= >`, `<html a = b/><head c='">'>`, `<html><head \u00a0=">x">`])("stamps a page whose tags are written oddly: %s", (tag) => {
    const { html } = stamped(`<!doctype html>${tag}<title>t</title>`);
    expect(readStamp(html)["source-url"]).toBe("http://site.test/a?x=1&y=2");
    expect(verifyStamp(html)).toBe(true);
  });

  it("reads the stamp of an archive whose tags another program wrote again", () => {
    const html = stamped(`<!doctype html><title>t</title>`).html.replace("<html><head>", "\n<HTML lang='a>b' dir=ltr>\n<HEAD>\n");
    expect(readStamp(html)["source-url"]).toBe("http://site.test/a?x=1&y=2");
  });

  it.each(["\ufeff<html><head>", "<html/><head>", "<html><head/>", `<html a=b="><head>`, "<html a=b'><head>", "<html a= ><head>", "<head>", "<html>", ""])("reads the stamp after %j", (tags) => {
    expect(readStamp(stamped(`<title>t</title>`).html.replace("<html><head>", tags))["source-url"]).toBe("http://site.test/a?x=1&y=2");
  });

  it("reads no meta that follows its hash", () => {
    const html = stamped(`<title>t</title>`).html.replace("<title>", '<meta name="page-archiver:source-url" content="http://other.test/"><title>');
    expect(readStamp(html)["source-url"]).toBe("http://site.test/a?x=1&y=2");
  });

  it("has no stamp when another element comes before its metas", () => {
    expect(readStamp(stamped(`<title>t</title>`).html.replace("<head>", "<head><base>"))).toEqual({});
  });

  it("takes a <header> for no <head>", () => {
    expect(readStamp(stamped(`<title>t</title>`).html.replace("<head>", "<header>"))).toEqual({});
  });

  it("gives up at once on a tag that never ends", () => {
    expect(readStamp(`<html ${"a".repeat(100_000)}`)).toEqual({});
  });

  it("refuses to finalize twice", () => {
    const { html } = stamped(`<p>x</p>`);
    expect(() => finalizeStamp(html)).toThrow(/unfilled/);
  });
});
