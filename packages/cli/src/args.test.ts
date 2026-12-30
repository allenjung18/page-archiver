import { describe, expect, it } from "vitest";
import { isLibraryCommand, parseLibraryArgs, parseSaveArgs, parseServeArgs, UsageError } from "./args.ts";

const NOTHING_SKIPPED = { skip: { reader: false, mhtml: false, png: false, pdf: false } };

describe("parseSaveArgs", () => {
  it("reads the URL, the output file and the options", () => {
    expect(
      parseSaveArgs(["https://example.com/a", "-o", "a.html", "--profile", "p", "--wait-for", "#app", "--dismiss", ".ok", "--dismiss", "#accept", "--headed"]),
    ).toEqual({ url: "https://example.com/a", out: "a.html", profile: "p", waitFor: "#app", dismiss: [".ok", "#accept"], defaultDismiss: true, headed: true, ...NOTHING_SKIPPED, tags: [] });
    expect(parseSaveArgs(["--out", "b.html", "http://x.test/"])).toEqual({ url: "http://x.test/", out: "b.html", dismiss: [], defaultDismiss: true, headed: false, ...NOTHING_SKIPPED, tags: [] });
    expect(parseSaveArgs(["http://x.test/", "-o", "c.html", "--no-default-dismiss"]).defaultDismiss).toBe(false);
  });

  it("reads a folder capture: -d, tags and the extras turned off", () => {
    expect(parseSaveArgs(["https://example.com/a", "-d", "out", "--tag", "sea", "--tag", "tides"])).toEqual({
      url: "https://example.com/a",
      dir: "out",
      tags: ["sea", "tides"],
      dismiss: [],
      defaultDismiss: true,
      headed: false,
      ...NOTHING_SKIPPED,
    });
    expect(parseSaveArgs(["https://a.test/", "--dir", "o", "--no-pdf"]).skip).toEqual({ reader: false, mhtml: false, png: false, pdf: true });
    expect(parseSaveArgs(["https://a.test/", "-d", "o", "--no-shot"]).skip).toEqual({ reader: false, mhtml: false, png: true, pdf: true });
    expect(parseSaveArgs(["https://a.test/", "-d", "o", "--no-reader", "--no-mhtml"]).skip).toEqual({ reader: true, mhtml: true, png: false, pdf: false });
  });

  it("refuses what it cannot run", () => {
    for (const argv of [
      [],
      ["https://a.test/", "https://b.test/", "-o", "x"],
      ["nope", "-o", "x"],
      ["file:///etc/passwd", "-o", "x"],
      ["https://a.test/", "-o", "x", "--bogus"],
      ["https://a.test/", "-o", "x", "-d", "y"],
      ["https://a.test/", "-o", "x", "--tag", "t"],
      ["https://a.test/", "-o", "x", "--no-mhtml"],
      ["https://a.test/", "-o", "x", "--library", "l"],
      ["https://a.test/", "-d", "x", "--library", "l"],
    ]) {
      expect(() => parseSaveArgs(argv), argv.join(" ")).toThrow(UsageError);
    }
  });

  it("refuses an empty place to write rather than fall through to the default library", () => {
    for (const flag of ["-o", "-d", "--library", "--profile", "--wait-for", "--tag", "--dismiss"]) {
      expect(() => parseSaveArgs(["https://a.test/", flag, ""]), flag).toThrow(/needs a value, not an empty string/);
    }
  });

  it("saves into the library when neither -o nor -d is given", () => {
    expect(parseSaveArgs(["https://a.test/"])).toEqual({ url: "https://a.test/", tags: [], dismiss: [], defaultDismiss: true, headed: false, ...NOTHING_SKIPPED });
    expect(parseSaveArgs(["https://a.test/", "--library", "lib", "--tag", "t", "--no-pdf"])).toMatchObject({ library: "lib", tags: ["t"], skip: { pdf: true } });
  });
});

describe("parseLibraryArgs", () => {
  it("knows a library command from any other word", () => {
    expect(["list", "search", "tag", "open", "reindex", "import", "save", "constructor"].filter(isLibraryCommand)).toEqual(["list", "search", "tag", "open", "reindex", "import"]);
  });

  it("reads list and search with their filters", () => {
    expect(parseLibraryArgs("list", ["--all", "--site", "s", "--tag", "a", "--tag", "b", "--since", "2026-01-01", "--until", "2026-02-01", "--limit", "5", "--json", "--library", "l"])).toEqual({
      command: "list",
      library: "l",
      site: "s",
      tags: ["a", "b"],
      since: "2026-01-01",
      until: "2026-02-01",
      allVersions: true,
      limit: 5,
      json: true,
    });
    expect(parseLibraryArgs("search", ["fog", "bell", "--raw"])).toEqual({ command: "search", query: "fog bell", raw: true, tags: [], allVersions: false, json: false });
  });

  it("trims the tags to look for or take off, as stored tags are", () => {
    expect(parseLibraryArgs("list", ["--tag", " kelp "])).toMatchObject({ tags: ["kelp"] });
    expect(parseLibraryArgs("search", ["fog", "--tag", " kelp "])).toMatchObject({ tags: ["kelp"] });
    expect(parseLibraryArgs("tag", ["abcd", "--remove", " kelp "])).toMatchObject({ remove: ["kelp"] });
  });

  it("reads tag, open, reindex and import", () => {
    expect(parseLibraryArgs("tag", ["abcd", "x", "y", "--remove", "z"])).toEqual({ command: "tag", id: "abcd", add: ["x", "y"], remove: ["z"] });
    expect(parseLibraryArgs("open", ["abcd", "--reader", "--print"])).toEqual({ command: "open", id: "abcd", reader: true, print: true });
    expect(parseLibraryArgs("reindex", ["--library", "l"])).toEqual({ command: "reindex", library: "l" });
    expect(parseLibraryArgs("import", ["a.html", "b.html", "--tag", "t"])).toEqual({ command: "import", files: ["a.html", "b.html"], tags: ["t"] });
    expect(parseLibraryArgs("import", ["a.html", "--url", "https://a.test/"])).toMatchObject({ url: "https://a.test/" });
  });

  it("refuses what it cannot run", () => {
    for (const [command, argv] of [
      ["list", ["extra"]],
      ["list", ["--limit", "0"]],
      ["list", ["--limit", "x"]],
      ["list", ["--bogus"]],
      ["search", []],
      ["search", ["--json"]],
      ["tag", []],
      ["open", []],
      ["open", ["a", "b"]],
      ["reindex", ["x"]],
      ["import", []],
      ["import", ["a.html", "b.html", "--url", "https://a.test/"]],
      ["import", ["a.html", "--url", "ftp://a.test/"]],
    ] as const) {
      expect(() => parseLibraryArgs(command, [...argv]), `${command} ${argv.join(" ")}`).toThrow(UsageError);
    }
    for (const [command, argv] of [
      ["list", ["--library", ""]],
      ["search", ["kelp", "--library", ""]],
      ["tag", ["abcd", "--library", ""]],
      ["open", ["abcd", "--library", ""]],
      ["reindex", ["--library", ""]],
      ["import", ["a.html", "--library", ""]],
      ["import", ["a.html", "--url", ""]],
      ["list", ["--tag", ""]],
      ["list", ["--tag", "kelp", "--tag", "  "]],
      ["tag", ["abcd", "--remove", ""]],
      ["import", ["a.html", "--tag", ""]],
    ] as const) {
      expect(() => parseLibraryArgs(command, [...argv]), `${command} ${argv.join(" ")}`).toThrow(/needs a value, not an empty string/);
    }
  });
});

describe("parseServeArgs", () => {
  it("reads the port, the library and --no-open", () => {
    expect(parseServeArgs([])).toEqual({ open: true });
    expect(parseServeArgs(["--port", "0", "--no-open", "--library", "lib"])).toEqual({ port: 0, open: false, library: "lib" });
    expect(parseServeArgs(["--port", "47320"]).port).toBe(47320);
  });

  it("refuses what it cannot run", () => {
    for (const argv of [["--port", "70000"], ["--port", "-1"], ["--port", "x"], ["--port", ""], ["--library", ""], ["extra"], ["--open-it"]]) {
      expect(() => parseServeArgs(argv), argv.join(" ")).toThrow(UsageError);
    }
  });
});

describe("the URL of save and import", () => {
  it.each(["https://bob:s3cret@a.test/", "https://bob:s3cret@a.test:99999/", "ftp://a.test/s3cret"])("is refused as a usage error that does not repeat it: %s", (url) => {
    for (const parse of [() => parseSaveArgs([url]), () => parseLibraryArgs("import", ["a.html", "--url", url])]) {
      expect(parse).toThrow(UsageError);
      expect(parse).not.toThrow(/s3cret/);
    }
  });
});

describe("a URL where none belongs", () => {
  it.each([
    ["list", () => parseLibraryArgs("list", ["https://bob:s3cret@a.test/"]), /^list takes no arguments\n/],
    ["list, among others", () => parseLibraryArgs("list", ["kelp", "bob:s3cret@a.test"]), /^list takes no arguments\n/],
    ["reindex", () => parseLibraryArgs("reindex", ["https://bob:s3cret@a.test/"]), /^reindex takes no arguments\n/],
    ["serve", () => parseServeArgs(["https://bob:s3cret@a.test/"]), /^serve takes no arguments\n/],
    ["open", () => parseLibraryArgs("open", ["https://bob:s3cret@a.test/"]), /^open takes a page id, not a URL/],
    ["open, with a path", () => parseLibraryArgs("open", ["a.test/k?token=s3cret"]), /^open takes a page id, not a URL/],
    ["open, with a user name", () => parseLibraryArgs("open", ["s3cret@a.test"]), /^open takes a page id, not a URL/],
    ["open, with a port", () => parseLibraryArgs("open", ["s3cret.test:80"]), /^open takes a page id, not a URL/],
    ["tag", () => parseLibraryArgs("tag", ["https://bob:s3cret@a.test/", "kelp"]), /^tag takes a page id, not a URL/],
    ["list --limit", () => parseLibraryArgs("list", ["--limit", "https://bob:s3cret@a.test/"]), /^--limit takes a whole number above 0\n/],
    ["serve --port", () => parseServeArgs(["--port", "https://bob:s3cret@a.test/"]), /^--port takes a port number/],
  ])("is refused by %s and not repeated", (_, run, why) => {
    let message = "";
    try {
      run();
    } catch (err) {
      expect(err).toBeInstanceOf(UsageError);
      message = (err as Error).message;
    }
    expect(message).toMatch(why);
    expect(message).not.toContain("s3cret");
  });
});
