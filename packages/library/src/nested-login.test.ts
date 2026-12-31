import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { META_FILE } from "@page-archiver/core";
import { type Library } from "./library.ts";
import { fileIn, removeLibrary, reopened, save, seededLibrary } from "./library.testkit.ts";
import { listedUrl } from "./nested-login.ts";
import { type PageRecord } from "./search.ts";

const OLD = "https://archive.example/2026/";
const NESTED = `${OLD}https://reader:s3cret@blog.example/kelp`;
const LISTED = `${OLD}https://blog.example/kelp`;

describe("a login inside another address", () => {
  it.each([
    ["in the path", `${OLD}https://reader:s3cret@blog.example/`, `${OLD}https://blog.example/`],
    ["after one slash", `${OLD}https:/reader:s3cret@blog.example/`, `${OLD}https:/blog.example/`],
    ["with a user name alone", `${OLD}https://s3cret@blog.example/`, `${OLD}https://blog.example/`],
    ["with an encoded slash in a user name alone", `${OLD}https://s3cret%2Fs3cret@blog.example/`, `${OLD}https://blog.example/`],
    ["with another scheme", `${OLD}ftp://reader:s3cret@blog.example/`, `${OLD}ftp://blog.example/`],
    ["split by a tab", `${OLD}ht\ttps://reader:s3cret@blog.example/`, `${OLD}https://blog.example/`],
    ["in the fragment", `${OLD}#https://reader:s3cret@blog.example/`, `${OLD}#https://blog.example/`],
    ["encoded in the query", `${OLD}?u=https%3A%2F%2Freader%3As3cret%40blog.example%2F`, `${OLD}?u=https%3A%2F%2Fblog.example%2F`],
    ["encoded twice", `${OLD}?u=https%253A%252F%252Freader%253As3cret%2540blog.example`, `${OLD}?u=https%253A%252F%252Fblog.example`],
    ["with only the slashes encoded", `${OLD}https:%2F%2Freader:s3cret@blog.example/`, `${OLD}https:%2F%2Fblog.example/`],
    ["with an encoded ? in the password", `${OLD}https://reader:%3Fs3cret@blog.example/`, `${OLD}https://blog.example/`],
    ["with a twice encoded ? in an encoded password", `${OLD}?u=https%3A%2F%2Freader%3A%253Fs3cret%40blog.example`, `${OLD}?u=https%3A%2F%2Fblog.example`],
    ["with an & in the password", `${OLD}?u=https://reader:a&s3cret@blog.example/`, `${OLD}?u=https://blog.example/`],
    ["with a dotted user name and a blank", `${OLD}https://first.last+s3cret:pw@blog.example/`, `${OLD}https://blog.example/`],
    ["with a password in a path that reads as a field", `${OLD}https://user:a&b=s3cret@blog.example/`, `${OLD}https://blog.example/`],
    ["with an encoded password that reads as a field", `${OLD}?u=https%3A%2F%2Fuser%3Aa%26b%3Ds3cret%40blog.example`, `${OLD}?u=https%3A%2F%2Fblog.example`],
    ["with only the colons and the @ encoded", `${OLD}?u=https%3A//reader%3As3cret%40blog.example/`, `${OLD}?u=https%3A//blog.example/`],
    ["with an encoded address in the password", `${OLD}https://reader:a%3A%2Fs3cret@blog.example/`, `${OLD}https://blog.example/`],
    ["with an encoded quote in an encoded password", `${OLD}?u=https%3A%2F%2Freader%3Aa%22s3cret%40blog.example`, `${OLD}?u=https%3A%2F%2Fblog.example`],
    ["longer than any limit", `${OLD}https://reader:${"s3cret".repeat(20_000)}@blog.example/`, `${OLD}https://blog.example/`],
    ["after a site in a text", `${OLD}?t=https://b.example%20https%3A%2F%2Freader%3As3cret%40c.example`, `${OLD}?t=https://b.example%20https%3A%2F%2Fc.example`],
    ["that shows once another is out", `${OLD}https:x@//reader:s3cret@blog.example/`, `${OLD}https://blog.example/`],
    ["with an apostrophe in a dotted user name", `${OLD}https://sean.o'brien:s3cret@blog.example/`, `${OLD}https://blog.example/`],
    ["with an e-mail address with a + as user name", `${OLD}https://first.last+tag%40mail.example:s3cret@blog.example/`, `${OLD}https://blog.example/`],
    ["with an encoded e-mail address with a + as user name", `${OLD}?u=https%3A%2F%2Ffirst.last+tag%40mail.example%3As3cret%40blog.example`, `${OLD}?u=https%3A%2F%2Fblog.example`],
    ["with a dotted user name and a password in a path that reads as a field", `${OLD}https://first.last:12&b=s3cret@blog.example/`, `${OLD}https://blog.example/`],
    ["behind more logins than are taken out one by one", `https://site.example/https:${"x@//".repeat(20)}s3cret@blog.example/`, "https://site.example/"],
    ["with a blank in a dotted user name", `${OLD}https://first.last%20jr:s3+cret@blog.example/`, `${OLD}https://blog.example/`],
    ["with an encoded blank in a dotted user name", `${OLD}?u=https%3A%2F%2FJ.R.%20Smith%3As3cret%40blog.example`, `${OLD}?u=https%3A%2F%2Fblog.example`],
    ["with an encoded quote in a user name", `${OLD}https://first%22x:s3cret@blog.example/`, `${OLD}https://blog.example/`],
    ["twice", `${OLD}https://a:s3cret@b.example/https://c:s3cret@d.example/`, `${OLD}https://b.example/https://d.example/`],
  ])("is taken out: %s", (_, url, listed) => {
    expect(listedUrl(url)).toBe(listed);
  });

  it.each(["%23s3cret", "%3Fs3cret", "!%2Fs3cret", "+s3cret", "12%23s3cret", "12%2Fs3cret", "12+s3cret"])("is taken out when the user name is dotted and the password is %s", (password) => {
    expect(listedUrl(`${OLD}https://first.last:${password}@blog.example/`)).toBe(`${OLD}https://blog.example/`);
  });

  it.each([
    "https://site.example/@name/post",
    "https://site.example/@name/\tpost",
    "https://reader:s3cret@site.example/",
    "https://archive.example/2026/https://site.example/@name/post",
    "https://site.example/a:b@c",
    "https://site.example/?to=mailto:me@b.example",
    "https://site.example/?resource=acct:bob@b.example",
    "https://site.example/?u=https://b.example&to=me@c.example",
    "https://site.example/?u=https%3A%2F%2Fb.example%26to%3Dme%40c.example",
    "https://site.example/?u=https%3A%2F%2Fb.example%2F%40name",
    "https://site.example/?u=https://b.example%2F%40name",
    "https://site.example/?u=https%3A%2F%2Fb.example%2Fa%3Ab%40c",
    "https://site.example/?u=http://localhost%2F%40name",
    "https://site.example/?u=http://localhost:3000&to=me@c.example",
    "https://site.example/?u=https%3A%2F%2Fb.example%3A8080%26to%3Dme%40c.example",
    "https://site.example/?u=http://wiki&to=me@c.example",
    "https://site.example/?text=https://b.example%20by%20@name%20at%2010:30",
    "https://site.example/?u=https://b.example&to[]=me@c.example",
    "https://site.example/?u=https://b.example&to%5B%5D=me@c.example",
    "https://site.example/?u=https%3A%2F%2Fb.example%26to%5B%5D%3Dme%40c.example",
    "https://site.example/?text=Read+https://b.example+via+@name",
    "https://site.example/?text=Read%20https%3A%2F%2Fb.example%2C%20via%20%40name",
    "https://site.example/?text=https://b%C3%BCcher.example%20by%20@name",
    "https://site.example/?text=https://b.example%20by:%20@name",
    "https://site.example/?text=https://b.example:%20@name",
    "https://site.example/?text=https://b.example:8080%20by%20@name",
    "https://site.example/?text=https://b.example|@name",
    "https://site.example/?text=https://b.example%20at%2010:30%20by%20@name",
    "https://site.example/?state=%7B%22next%22%3A%22https%3A%2F%2Fb.example%22%2C%22to%22%3A%22me%40c.example%22%2C%22cc%22%3A%22you%40c.example%22%7D",
    "https://site.example/?text=https://b.example%20by%20@name%20at%2010:30%20with%20@other",
    "https://site.example/?text=https://b.example%20by%20@name:%20with%20@other",
    "https://site.example/?text=https://b.example%20by%20@name:next",
    "https://site.example/?text=https://b.example+@name:b.example+@other:b.example",
    "https://site.example/?text=https://b.example%20by:@name",
    "https://site.example/?u=https%3A%2F%2Fb.example%26to%3Dmailto%3Ame%40c.example",
    "https://site.example/?q='https://b.example'+@name",
    "https://site.example/?body=%3Chttps%3A%2F%2Fwiki%3E%20cc%3A%20me%40c.example",
    "https://site.example/?state=%7B%22next%22%3A%22https%3A%2F%2Fb.example%22%2C%22email%22%3A%22me%40c.example%22%7D",
    "https://site.example/?state={%22next%22:%22http://localhost:3000%22,%22email%22:%22me@c.example%22}",
    "https://site.example/?state=%7B%22next%22%3A%22https%3A%2F%2Fwiki%22%2C%22email%22%3A%22me%40c.example%22%7D",
    "https://site.example/?html=%3Ca%20href%3D%22https%3A%2F%2Fb.example%22%3E%40name",
    "https://site.example/?q=why+https:+by+@name",
  ])("leaves any other address with an @ as it is: %s", (url) => {
    expect(listedUrl(url)).toBe(url);
  });
});

describe("a page whose url has a login inside it", () => {
  let tmp: string;
  let lib: Library;
  let page: PageRecord;
  let written: string;

  const setUrl = (url: string): string => {
    const path = lib.pathOf(page, META_FILE);
    const text = JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), url });
    writeFileSync(path, text);
    return text;
  };
  const isInIndexFiles = (text: string) =>
    readdirSync(lib.root).some((name) => name.startsWith("library.db") && readFileSync(join(lib.root, name), "latin1").includes(text));
  const importKelp = (url: string, body: string) =>
    lib.importFile(fileIn(tmp, "again.html", save({ url, title: "Kelp in Winter", body, savedAt: "2026-08-01T08:30:00Z" })));

  beforeEach(async () => {
    ({ tmp, lib } = await seededLibrary());
    page = lib.get(lib.search("zanzibarite")[0]!.id);
    written = setUrl(NESTED);
    lib.reindex();
  });

  afterEach(() => {
    removeLibrary(lib, tmp);
  });

  it("stays in the list and the search without the login, and its meta.json stays as it is", () => {
    expect(lib.get(page.id)).toEqual({ ...page, url: LISTED });
    expect(JSON.stringify([lib.list(), lib.search("zanzibarite")])).not.toContain("s3cret");
    expect(readFileSync(lib.pathOf(page, META_FILE), "utf8")).toBe(written);
  });

  it("keeps the login in its meta.json when a tag is added", () => {
    lib.tag(page.id, ["shore"], []);
    expect(JSON.parse(readFileSync(lib.pathOf(page, META_FILE), "utf8"))).toMatchObject({ url: NESTED, tags: ["sea", "shore"] });
  });

  it.each([NESTED, LISTED])("is the earlier version of a page saved from %s", async (url) => {
    const next = await importKelp(url, "The urchins have moved on.");
    expect(next).toMatchObject({ url: LISTED, version: 2, versionOf: page.id });
    expect(lib.withVersions(page.id).versions.map((v) => v.id)).toEqual([page.id, next.id]);
    expect(lib.list().filter((p) => p.title === page.title)).toHaveLength(1);
  });

  it("is found as already saved when the same file is imported again", async () => {
    const first = await importKelp(NESTED, "The urchins have moved on.");
    await expect(importKelp(NESTED, "The urchins have moved on.")).rejects.toMatchObject({ id: first.id });
  });

  it("is found by the site that holds it", () => {
    expect(lib.list({ site: "archive.example" }).map((p) => p.id)).toEqual([page.id]);
  });

  it("loses the login that an earlier index kept, in the index files too, at a reindex", () => {
    lib.db.prepare("UPDATE pages SET url = ?, url_key = ? WHERE id = ?").run(NESTED, NESTED, page.id);
    lib = reopened(lib);
    expect(isInIndexFiles("s3cret")).toBe(true);
    lib.reindex();
    lib = reopened(lib);
    expect(lib.get(page.id).url).toBe(LISTED);
    expect(isInIndexFiles("s3cret")).toBe(false);
  });
});
