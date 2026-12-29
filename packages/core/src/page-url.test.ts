import { describe, expect, it } from "vitest";
import { pageUrl, refuseEnd, RefusedUrlError } from "./page-url.ts";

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
