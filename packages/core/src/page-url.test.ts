import { describe, expect, it } from "vitest";
import { dropCredentials, pageUrl, refuseEnd, RefusedUrlError, withoutCredentials } from "./page-url.ts";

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
    ["a user name alone", "see http://s3cret@A.test/k.", "see http://A.test/k."],
    ["a link without its scheme", "//bob:s3cret@a.test/k", "//a.test/k"],
    ["one of several", "https://b.test/ https://bob:s3cret@a.test, x@a.test", "https://b.test/ https://a.test, x@a.test"],
    ["odd characters", "https://b'o&b:s3%5Ecret@a.test/", "https://a.test/"],
    ["a share link", "https://s.test/?u=https%3A%2F%2Fbob%3As3%255Ecret%40a.test%2Fk&v=1", "https://s.test/?u=https%3A%2F%2Fa.test%2Fk&v=1"],
  ])("takes them out of %s", (_, text, clean) => {
    expect(dropCredentials(text, hosts)).toBe(clean);
  });

  it.each(["Write to bob@a.test", "https://a.test/@bob", "https://a.test/?q=x@a.test", "//bob@other.test/", "https://s.test/?u=https%3A%2F%2Fbob%40other.test", "https://s.test/?u=https%3A%2F%2Fs.test%2Fbob%40a.test", "https://x@[/"])("leaves %s alone", (text) => {
    expect(dropCredentials(text, hosts)).toBe(text);
  });

  it("takes them out for every host when none is named", () => {
    expect(dropCredentials("https://bob:s3cret@a.test:99999/")).toBe("https://a.test:99999/");
  });

  it("reads a long run of slashes in one go", () => {
    const start = performance.now();
    dropCredentials("/".repeat(300_000), hosts);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

it("withoutCredentials shows a URL without its password", () => {
  expect(withoutCredentials("http://bob:s3cret@localhost:1/i.png")).toBe("http://localhost:1/i.png");
  expect(withoutCredentials("http://s3cret@localhost:1/i.png")).toBe("http://localhost:1/i.png");
});
