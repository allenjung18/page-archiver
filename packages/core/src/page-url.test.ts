import { describe, expect, it } from "vitest";
import { dropCredentials, dropCssCredentials, dropLinkCredentials, dropSrcsetCredentials, pageUrl, refuseEnd, RefusedUrlError } from "./page-url.ts";

const SERVER = "http://127.0.0.1:47320/";

function refused(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(RefusedUrlError);
    return (err as Error).message;
  }
  throw new Error("not refused");
}

describe("pageUrl", () => {
  it.each([
    ["a user name and a password", "https://bob:s3cret@a.test/", /user name or a password/],
    ["a user name alone", "https://s3cret@a.test/", /user name or a password/],
    ["a password alone", "https://:s3cret@a.test/", /user name or a password/],
    ["a password and another scheme", "ftp://bob:s3cret@a.test/", /user name or a password/],
    ["no URL", "https://bob:s3cret@a.test:99999/", /^not a URL/],
    ["another scheme", "bob:s3cret@a.test", /^only http and https pages can be saved$/],
    ["a file", "file:///home/s3cret/a.html", /^only http and https pages can be saved$/],
    ["the library server", `${SERVER}?s3cret`, /page-archiver server/],
    ["the library server by another name", "http://localhost:47320/s3cret", /page-archiver server/],
  ])("refuses %s without repeating it", (_, url, why) => {
    const message = refused(() => pageUrl(url, SERVER));
    expect(message).toMatch(why);
    expect(message).not.toContain("s3cret");
  });

  it("takes an http or https page, and one of another server on this machine", () => {
    expect(pageUrl("HTTPS://a.test", SERVER).href).toBe("https://a.test/");
    expect(pageUrl("http://127.0.0.1:4000/", SERVER).href).toBe("http://127.0.0.1:4000/");
    expect(pageUrl(SERVER).href).toBe(SERVER);
  });
});

describe("refuseEnd", () => {
  it("refuses a page that ended on a URL with a password or on the library server", () => {
    expect(refused(() => refuseEnd("https://bob:s3cret@a.test/", SERVER))).toMatch(/^the page ends on a URL with a user name or a password/);
    expect(refused(() => refuseEnd("http://localhost:47320/", SERVER))).toMatch(/^the page ends on a page of the page-archiver server/);
    expect(() => refuseEnd("https://a.test/", SERVER)).not.toThrow();
    expect(() => refuseEnd("about:blank", SERVER)).not.toThrow();
  });
});

describe("dropCredentials", () => {
  const hosts = new Set(["a.test"]);

  it.each([
    ["a link", "https://bob:s3cret@a.test:8443/k", "https://a.test:8443/k"],
    ["a link with no slashes", "https:bob@a.test/k", "https:a.test/k"],
    ["a user name alone, at the end of a sentence", "see HTTP://s3cret@A.test.", "see HTTP://A.test."],
    ["capitals and no slashes", "HTTPS:bob@a.test/k", "HTTPS:a.test/k"],
    ["CSS", 'url("https://bob:s3cret@a.test")', 'url("https://a.test")'],
    ["brackets", "(https://bob:s3cret@a.test)", "(https://a.test)"],
    ["a sentence", "see https://bob:s3cret@a.test today", "see https://a.test today"],
    ["one of several", "https://b.test/ https://bob:s3cret@a.test, x@a.test", "https://b.test/ https://a.test, x@a.test"],
    ["odd characters", "https://b'o&b:s3%5E%2Fcret@a.test/", "https://a.test/"],
    ["quoted markup", "&quot;https://bob:s3cret@a.test&quot;", "&quot;https://a.test&quot;"],
    ["a share link", "https://s.test/?u=https%3A%2F%2Fbob%3As3%255Ecret%40a.test%2Fk&v=1", "https://s.test/?u=https%3A%2F%2Fa.test%2Fk&v=1"],
    ["a share link in small letters", "https://s.test/?u=https%3a%2f%2fbob%3as3cret%40a.test%2fk", "https://s.test/?u=https%3a%2f%2fa.test%2fk"],
    ["a share link encoded in part", "?u=https%3A%2F%2Fbob:s3cret@a.test%2F&v=https://bob%3As3cret%40a.test/", "?u=https%3A%2F%2Fa.test%2F&v=https://a.test/"],
  ])("takes them out of %s", (_, text, clean) => {
    expect(dropCredentials(text, hosts)).toBe(clean);
  });

  it.each([
    "Write to bob@a.test",
    "ssh://git@a.test/org/repo.git",
    "//TODO(bob@a.test): fix",
    "https://a.test/@bob",
    "https://a.test/?q=x@a.test",
    "https://bob@other.test/",
    "https://other.test?by=bob@a.test",
    "https://other.test#bob@a.test",
    '{"u":"https://other.test","by":"bob@a.test"}',
    "?u=https%3A%2F%2Fbob%40other.test",
    "?u=https%3A%2F%2Fs.test%2Fbob%40a.test",
    "?u=https%3A%2F%2Fs.test%3Fq=bob%40a.test",
    "?u=https%3A%2F%2Fs.test%23bob%40a.test",
    "?u=https%3A%2F%2Fs.test&by=bob%40a.test",
    "https://x@[/",
  ])("leaves %s alone", (text) => {
    expect(dropCredentials(text, hosts)).toBe(text);
  });

  it("takes them out for every host when none is named", () => {
    expect(dropCredentials("https://bob:s3cret@a.test:99999/")).toBe("https://a.test:99999/");
  });
});

describe("dropLinkCredentials", () => {
  const link = (value: string) => dropLinkCredentials(value, "https://a.test/dir/k", new Set(["a.test"]));

  it.each([
    ["//bob:s3cret@a.test/k", "//a.test/k"],
    [" https://bob:s3 c\"r<et@a.test/k", " https://a.test/k"],
    ["https://bob:s3cret@a.te\nst./k", "https://a.te\nst./k"],
    ["https://bob:s3cret@a.test/1.png 1x, https://bob:s3cret@a.test/2.png 2x", "https://a.test/1.png 1x, https://a.test/2.png 2x"],
    ["HTTP:bob:s3cret@a.test/k", "HTTP:a.test/k"],
    ["https://bob@a.test/ is my page", "https://a.test/ is my page"],
    ["https://a.test/1.png 1x, https://bob:s3cret@a.test/2.png 2x", "https://a.test/1.png 1x, https://a.test/2.png 2x"],
    ["ht\ntps://bob:s3cret@a.test/k", "ht\ntps://a.test/k"],
    ["\u0001h\tt\rtp\ns\t:/\n/bob:s3\ncret@a.test/k", "\u0001h\tt\rtp\ns\t:/\n/a.test/k"],
    ["http\n:\t//bob:s3cret@a.test/k", "http\n:\t//a.test/k"],
    ["ht\ntps:bob:s3cret@a.test/k", "ht\ntps:a.test/k"],
    ["https:bob:s3\r\ncret\t@a.test/k", "https:a.test/k"],
    ["https://x.test/r?u=https://bob:s3\ncret@a.test/", "https://x.test/r?u=https://a.test/"],
    ["https:bob:s3 c\"r<et@a.test/k", "https:a.test/k"],
    ["https:bob:s3cret@%61.test/i.png", "https:%61.test/i.png"],
  ])("reads %j as a browser does", (value, clean) => {
    expect(link(value)).toBe(clean);
  });

  it.each(["next@2", "mailto:bob@a.test", "ssh://git@a.test/r.git", "ftp:bob@a.test/r", "https://bob@other.test/", "//bob@[/", "data:text/plain,//bob@a.test", "ht\ntps://bob@other.test/", "s\nsh://git@a.test/r.git", "write to https:\nbob@a.test", "https:\n/dir/k"])("leaves %s alone", (value) => {
    expect(link(value)).toBe(value);
  });
});

describe("dropSrcsetCredentials", () => {
  const srcset = (value: string) => dropSrcsetCredentials(value, new Set(["a.test"]));

  it.each([
    ["//bob:s3cret@a.test/1.png", "//a.test/1.png"],
    ["/1.png 1x, //bob:s3,cret@a.test/2.png 2x", "/1.png 1x, //a.test/2.png 2x"],
    ["/1.png 1.5x,//bob:s3cret@a.test/2.png 2x,\n\\\\s3cret@a.test/3.png 3x", "/1.png 1.5x,//a.test/2.png 2x,\n\\\\a.test/3.png 3x"],
    ["//b.test/1.png 1x, //bob:s3cret@a.test/2.png 2x", "//b.test/1.png 1x, //a.test/2.png 2x"],
  ])("takes them out of each candidate of %j", (value, clean) => {
    expect(srcset(value)).toBe(clean);
  });

  it.each(["//bob@other.test/1.png 1x", "/x//bob@a.test/1.png 1x", "/x,//bob@a.test/1.png 1x", "//b.test/@bob 1x", "1@2x.png 2x", "ssh://git@a.test/1.png"])("leaves %s alone", (value) => {
    expect(srcset(value)).toBe(value);
  });
});

describe("dropCssCredentials", () => {
  const css = (text: string) => dropCssCredentials(text, new Set(["a.test"]));

  it.each([
    ["p{background:url(//bob:s3cret@a.test/i.png)}", "p{background:url(//a.test/i.png)}"],
    [`p{background:URL( "//bob:s3)cret@a.test/i.png")}`, `p{background:URL( "//a.test/i.png")}`],
    ["@import '//bob:s3cret@a.test/i.css';", "@import '//a.test/i.css';"],
    [`p{background:image-set("//bob:s3cret@a.test/i.png" 1x)}`, `p{background:image-set("//a.test/i.png" 1x)}`],
    ["a{b:url(//b.test)}@import'//bob:s3cret@a.test/i.css'", "a{b:url(//b.test)}@import'//a.test/i.css'"],
    [`p{background:url(" //bob:s3cret@a.test/i.png")}`, `p{background:url(" //a.test/i.png")}`],
    [`p:after{content:url("//bob:s3cret@a.test/i.png")}`, `p:after{content:url("//a.test/i.png")}`],
    [`p{content:"x";--icon:"//bob:s3cret@a.test/i.png"}`, `p{content:"x";--icon:"//a.test/i.png"}`],
    [`p{content:x}@import "//bob:s3cret@a.test/i.css";`, `p{content:x}@import "//a.test/i.css";`],
    ["p{b:url(  //bob:s3cret@a.test/i.png)}", "p{b:url(  //a.test/i.png)}"],
    ["@import ' //bob:s3cret@a.test/i.css';", "@import ' //a.test/i.css';"],
    [`/* page content: fonts */ @import "//bob:s3cret@a.test/i.css";`, `/* page content: fonts */ @import "//a.test/i.css";`],
    [`#content:hover,a[href="//bob:s3cret@a.test/"]{b:c}`, `#content:hover,a[href="//a.test/"]{b:c}`],
    [`p{--content:"//bob:s3cret@a.test/i.png"}`, `p{--content:"//a.test/i.png"}`],
    [`.content:hover,.subcontent:hover,a[href="//bob:s3cret@a.test/"]{b:c}`, `.content:hover,.subcontent:hover,a[href="//a.test/"]{b:c}`],
  ])("takes them out of %j", (text, clean) => {
    expect(css(text)).toBe(clean);
  });

  it.each(["p{background:url(//bob@other.test/i.png)}", "p{background:url(ssh://git@a.test/i.png)}", "/* //TODO(bob@a.test) */", "p{background:url(/x//bob@a.test/i.png)}", "p{background:url(data:text/plain,//bob@a.test)}", `p:after{content:"//bob@a.test"}`, "p:after{content: 'by' '//bob@a.test'}", "a{b:url(//b.test)}p{c:me@a.test;d:e}", "@import'//b.test';p:after{content:'me@a.test'}", `@import"//b.test";p:after{content:"me@a.test"}`])("leaves %s alone", (text) => {
    expect(css(text)).toBe(text);
  });
});
