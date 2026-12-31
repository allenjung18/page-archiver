import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importHtml, META_FILE, type Archive, type CaptureOptions, type PageMeta } from "@page-archiver/core";
import { AlreadySavedError, openLibrary, type Library } from "./library.ts";
import { type PageRecord } from "./search.ts";
import { save, ARTICLES, fileIn, seededLibrary, removeLibrary, reopened } from "./library.testkit.ts";
import { DEAD, unlistIn } from "./saving.testkit.ts";

let tmp: string;
let lib: Library;

const file = (name: string, html: string) => fileIn(tmp, name, html);

beforeEach(async () => {
  ({ tmp, lib } = await seededLibrary());
});

afterEach(() => {
  removeLibrary(lib, tmp);
});

describe("versions", () => {
  it("re-saving a URL adds version 2 and keeps version 1", async () => {
    const v1 = lib.search("zanzibarite")[0]!;
    const v1Archive = readFileSync(lib.pathOf(v1), "utf8");
    const again = { ...ARTICLES[1]!, body: "Holdfasts grip the rock; the zanzibarite shelf is quieter this year.", savedAt: "2026-09-02T09:00:00Z" };
    const v2 = await lib.importFile(file("again.html", save(again)));
    expect(v2.dir).toMatch(/^2026\/09\/kelp-in-winter-/);
    expect(v2).toMatchObject({ version: 2, versions: 2, versionOf: v1.id, url: v1.url });
    expect(v2.dir).not.toBe(v1.dir);
    expect(readFileSync(lib.pathOf(v1), "utf8")).toBe(v1Archive);
    expect(lib.get(v1.id)).toMatchObject({ version: 1, versions: 2 });
    expect(lib.versions(v1.url).map((v) => [v.id, v.version])).toEqual([[v1.id, 1], [v2.id, 2]]);
    expect(lib.list().filter((p) => p.url === v1.url).map((p) => p.id)).toEqual([v2.id]);
    expect(lib.list({ allVersions: true }).filter((p) => p.url === v1.url).map((p) => p.version)).toEqual([2, 1]);
    expect(lib.search("zanzibarite").map((h) => h.id)).toEqual([v2.id]);
    expect(lib.search("zanzibarite", { allVersions: true }).map((h) => h.id).sort()).toEqual([v1.id, v2.id].sort());
    lib.reindex();
    expect(lib.get(v2.id)).toMatchObject({ version: 2, versions: 2, versionOf: v1.id });
    await expect(lib.importFile(join(tmp, "again.html"))).rejects.toThrow(`already in the library as ${v2.id}`);
    await expect(lib.importFile(file("renamed.html", save(again)))).rejects.toThrow(`already in the library as ${v2.id}`);
  });

  it("a re-import keeps the tags of the version before it", async () => {
    const v1 = lib.search("zanzibarite")[0]!;
    lib.tag(v1.id, ["kelp"]);
    const v2 = await lib.importFile(file("again.html", save({ ...ARTICLES[1]!, body: "The zanzibarite shelf again.", savedAt: "2026-09-02T09:00:00Z" })), { tags: ["winter"] });
    expect(v2.tags).toEqual([...v1.tags, "kelp", "winter"]);
    expect(lib.list({ tags: ["kelp"] }).map((p) => p.id)).toEqual([v2.id]);
  });

  it.each([
    ["after", "000000000000", { version: 2, versionOf: "000000000000" }],
    ["before", "zzzzzzzzzzzz", { version: 1, versionOf: null }],
  ])("a second, different save of a URL with the same saved time takes its place by id, %s the first, and its tags", async (_, id, place) => {
    lib.remove(lib.search("zanzibarite")[0]!.id);
    const first = await lib.add(importHtml(save(ARTICLES[1]!), { id, tags: ["sea"] }));
    const twin = await lib.importFile(file("twin.html", save({ ...ARTICLES[1]!, body: "A different body about the zanzibarite shelf." })));
    expect(twin).toMatchObject({ ...place, versions: 2, capturedAt: first.capturedAt, tags: ["sea"] });
  });

  const GORSE = "https://moor.example/gorse";
  const gorse = (savedAt = "2026-05-01T08:30:00Z") => {
    const { html } = importHtml(save({ url: GORSE, title: "Gorse", body: "The gorse has a quillwortish smell.", savedAt }), { reader: false });
    return { whole: html, cut: html.slice(0, html.lastIndexOf("</body>")) };
  };

  it.each([
    ["higher", "000000000000", "zzzzzzzzzzzz"],
    ["lower", "zzzzzzzzzzzz", "000000000000"],
  ])("a copy that was cut short and has the %s id comes before the whole one with the same saved time", async (_, whole, cut) => {
    const files = gorse();
    await lib.add(importHtml(files.whole, { id: whole }));
    await lib.add(importHtml(files.cut, { id: cut }));
    const seen = () => ({
      versions: lib.versions(GORSE).map((v) => [v.id, v.version]),
      latest: [lib.list().find((p) => p.url === GORSE)!.id, lib.search("quillwortish")[0]!.id, lib.search("quillwortish", { allVersions: true, limit: 1 })[0]!.id],
      list: lib.list({ allVersions: true }).filter((p) => p.url === GORSE).map((p) => p.id),
      search: lib.search("quillwortish", { allVersions: true }).map((h) => h.id),
    });
    const expected = { versions: [[cut, 1], [whole, 2]], latest: [whole, whole, whole], list: [whole, cut], search: [whole, cut] };
    expect(seen()).toEqual(expected);
    lib.reindex();
    expect(seen()).toEqual(expected);
    expect(await lib.importFile(file("later.html", gorse("2026-09-02T09:00:00Z").whole))).toMatchObject({ version: 3, versionOf: whole });
  });

  it.each([
    ["whole", "cut", "000000000000", { version: 1, versionOf: null }],
    ["cut", "whole", "zzzzzzzzzzzz", { version: 2, versionOf: "zzzzzzzzzzzz" }],
  ] as const)("a %s copy passes its tags to a %s one with the same saved time that is saved after it", async (first, second, id, place) => {
    const files = gorse();
    await lib.add(importHtml(files[first], { id, tags: ["moor"] }));
    expect(await lib.importFile(file("second.html", files[second]))).toMatchObject({ ...place, tags: ["moor"] });
  });

  it("a whole copy and a cut one whose saves were both cut off are listed as if they had not been", async () => {
    const files = gorse();
    const whole = await lib.add(importHtml(files.whole, { id: "000000000000" }));
    const cut = await lib.add(importHtml(files.cut, { id: "zzzzzzzzzzzz" }));
    for (const page of [whole, cut]) {
      unlistIn(lib, lib.root, page);
      writeFileSync(join(lib.root, `.saving-${page.id}-${DEAD}.json`), JSON.stringify({ had: [], own: [], lost: [], from: null, fromLatest: false }));
    }
    lib = reopened(lib);
    expect(lib.get(whole.id)).toMatchObject({ version: 2, versionOf: cut.id });
  });

  it("a page whose warnings are not a list is listed as a whole one", () => {
    const page = lib.search("zanzibarite")[0]!;
    const path = lib.pathOf(page, META_FILE);
    writeFileSync(path, JSON.stringify({ ...(JSON.parse(readFileSync(path, "utf8")) as object), warnings: 5 }));
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    expect(lib.get(page.id)).toMatchObject({ version: 1, versions: 1 });
  });

  it("a cut copy with a later saved time is the latest", async () => {
    await lib.importFile(file("whole.html", gorse().whole));
    expect(await lib.importFile(file("cut.html", gorse("2026-09-02T09:00:00Z").cut))).toMatchObject({ version: 2, versions: 2 });
  });

  it("an older save of a URL slots in before the newer one", async () => {
    const older = { ...ARTICLES[2]!, savedAt: "2026-01-05T12:00:00Z", body: "An older entry about the bell." };
    const page = await lib.importFile(file("older.html", save(older)));
    expect(page).toMatchObject({ version: 1, versions: 2 });
    expect(page.versionOf).toBeNull();
  });
});

describe("a file imported a second time", () => {
  const source = Buffer.concat([Buffer.from(save({ ...ARTICLES[0]!, url: "https://moor.example/gorse" })), Buffer.from([0xe9])]);
  const changeMeta = (page: PageRecord, change: (meta: PageMeta) => object) => {
    const path = lib.pathOf(page, META_FILE);
    writeFileSync(path, JSON.stringify(change(JSON.parse(readFileSync(path, "utf8")) as PageMeta)));
    lib.reindex();
  };

  it.each<[string, (meta: PageMeta) => object]>([
    ["by a build that wrote another archive of it", (meta) => ({ ...meta, sha256: "0".repeat(64) })],
    ["by a build that kept no hash of the file", (meta) => ({ ...meta, sourceSha256: undefined })],
  ])("is refused when the first was made %s", async (_, change) => {
    const path = join(tmp, "gorse.html");
    writeFileSync(path, source);
    const first = await lib.importFile(path);
    expect((JSON.parse(readFileSync(lib.pathOf(first, META_FILE), "utf8")) as PageMeta).sourceSha256).toBe(createHash("sha256").update(source).digest("hex"));
    changeMeta(first, change);
    await expect(lib.importFile(path)).rejects.toThrow(`already in the library as ${first.id}`);
  });

  it("is added when the archive of the first is gone", async () => {
    const path = join(tmp, "gorse.html");
    writeFileSync(path, source);
    const first = await lib.importFile(path);
    changeMeta(first, (meta) => ({ ...meta, sha256: "0".repeat(64) }));
    rmSync(lib.pathOf(first));
    expect((await lib.importFile(path)).id).not.toBe(first.id);
  });

  it("is not what two captures of one page are, which come from no file", async () => {
    const capture = async (body: string) => {
      const archive = importHtml(save({ ...ARTICLES[0]!, url: "https://moor.example/gorse", body }));
      delete archive.meta.sourceSha256;
      return lib.add(archive);
    };
    await capture("The gorse is out.");
    expect(await capture("The gorse is over.")).toMatchObject({ versions: 2 });
  });
});

describe("save", () => {
  it("captures a URL the library holds as its next version", async () => {
    const seen: Array<CaptureOptions | undefined> = [];
    const saver = openLibrary(lib.root, {
      capture: async (url, opts) => {
        seen.push(opts);
        return importHtml(save({ ...ARTICLES[2]!, savedAt: "2026-10-01T00:00:00Z" }), { url, versionOf: opts?.versionOf, reader: opts?.extras?.reader, tags: opts?.tags });
      },
    });
    const v1 = lib.list({ allVersions: true }).find((p) => p.url === ARTICLES[2]!.url && p.version === 1)!;
    lib.tag(v1.id, ["bells"]);
    const { page } = await saver.save(ARTICLES[2]!.url, { extras: { mhtml: false }, tags: ["new"] });
    expect(seen[0]).toMatchObject({ versionOf: v1.id, tags: ["sea", "bells", "new"], extras: { reader: true, mhtml: false, png: true, pdf: true } });
    expect(page).toMatchObject({ version: 2, versions: 2, versionOf: v1.id });
    expect(page.tags).toEqual(["sea", "bells", "new"]);
    expect(lib.list({ tags: ["bells"] }).map((p) => p.id)).toEqual([page.id]);
    const { page: fresh } = await saver.save("https://new.example/page");
    expect(fresh).toMatchObject({ version: 1, versions: 1, versionOf: null });
    expect(seen[1]?.versionOf).toBeUndefined();
    saver.close();
  });

  const BELLS = ARTICLES[2]!;
  const metaOf = (page: PageRecord) => JSON.parse(readFileSync(lib.pathOf(page, META_FILE), "utf8")) as PageMeta;

  async function recapture(during: (v1: PageRecord, archive: Archive) => void | Promise<void>, tags: string[] = ["new"], html = save({ ...BELLS, savedAt: "2026-10-01T00:00:00Z" })) {
    const v1 = lib.list().find((p) => p.url === BELLS.url)!;
    const saver = openLibrary(lib.root, {
      capture: async (url, opts) => {
        const archive = importHtml(html, { url, versionOf: opts?.versionOf, tags: opts?.tags });
        await during(v1, archive);
        return archive;
      },
    });
    try {
      const { page, archive } = await saver.save(v1.url, { tags });
      return { v1, page, archive };
    } finally {
      saver.close();
    }
  }

  it("gives the new version the tags the page has when the capture ends, not when it began", async () => {
    const { page, archive } = await recapture((v1) => void lib.tag(v1.id, ["added-during"], ["sea"]));
    expect(page.tags).toEqual(["added-during", "new"]);
    expect(metaOf(page).tags).toEqual(["added-during", "new"]);
    expect(archive.meta.tags).toEqual(["added-during", "new"]);
    expect(lib.list({ tags: ["added-during"] }).map((p) => p.id)).toEqual([page.id]);
    expect(lib.list({ tags: ["sea"] }).map((p) => p.id)).not.toContain(page.id);
    lib.reindex();
    expect(lib.get(page.id).tags).toEqual(["added-during", "new"]);
  });

  it("keeps a tag given with the save, though the page lost that tag meanwhile", async () => {
    const { page } = await recapture((v1) => void lib.tag(v1.id, [], ["sea"]), ["sea"]);
    expect(page.tags).toEqual(["sea"]);
  });

  it("is a version of the one that was saved meanwhile, with its tags", async () => {
    let between: PageRecord | undefined;
    const { v1, page, archive } = await recapture(async () => {
      between = await lib.importFile(file("between.html", save({ ...BELLS, body: "The bell, again.", savedAt: "2026-09-01T00:00:00Z" })), { tags: ["mid"] });
    });
    expect(between).toMatchObject({ versionOf: v1.id });
    expect(page).toMatchObject({ version: 3, versionOf: between!.id, tags: ["sea", "mid", "new"] });
    expect(metaOf(page).versionOf).toBe(between!.id);
    expect(archive.meta.versionOf).toBe(between!.id);
  });

  it("is a first version when the one before it was deleted meanwhile", async () => {
    const { page } = await recapture((v1) => void lib.remove(v1.id));
    expect(page).toMatchObject({ version: 1, versions: 1, versionOf: null, tags: ["new"] });
    expect(metaOf(page)).not.toHaveProperty("versionOf");
  });

  it("is not a version of itself when a reindex lists it before the save does", async () => {
    const { v1, page } = await recapture((_, archive) => {
      Object.defineProperty(archive, "files", { get: () => ({ archive: "" }), set: () => lib.reindex() });
    });
    expect(page).toMatchObject({ version: 2, versionOf: v1.id, tags: ["sea", "new"] });
  });

  it("gives the new version a tag the page holds in meta.json, though the index lacks it", async () => {
    const { page } = await recapture((v1) => {
      lib.db.exec("CREATE TRIGGER no_tags BEFORE UPDATE OF tags ON pages BEGIN SELECT RAISE(ABORT, 'no room'); END");
      expect(() => lib.tag(v1.id, ["kelp"])).toThrow("tags saved, but not indexed");
      lib.db.exec("DROP TRIGGER no_tags");
    });
    expect(page.tags).toEqual(["sea", "kelp", "new"]);
  });

  it("takes the indexed tags of a page whose meta.json cannot be read", async () => {
    const { page } = await recapture((v1) => writeFileSync(lib.pathOf(v1, META_FILE), "{"));
    expect(page.tags).toEqual(["sea", "new"]);
  });

  it("leaves off the tags taken from the new version before the save lists it", async () => {
    const { page } = await recapture((_, archive) => {
      Object.defineProperty(archive, "files", {
        get: () => ({ archive: "" }),
        set: () => {
          lib.reindex();
          lib.tag(archive.meta.id, ["kept"], ["new", "sea"]);
        },
      });
    }, [" new "]);
    expect(page.tags).toEqual(["kept"]);
    expect(metaOf(page).tags).toEqual(["kept"]);
  });

  it("leaves off a tag taken from it before the save lists it, though the version before it has that tag", async () => {
    const { v1, page } = await recapture((v1, archive) => {
      lib.tag(v1.id, ["gained"]);
      Object.defineProperty(archive, "files", {
        get: () => ({ archive: "" }),
        set: () => {
          lib.reindex();
          lib.tag(archive.meta.id, [], ["gained"]);
        },
      });
    });
    expect(lib.get(v1.id).tags).toEqual(["sea", "gained"]);
    expect(page.tags).toEqual(["sea", "new"]);
  });

  it("takes the indexed tags of a page whose folder holds another page", async () => {
    const { page } = await recapture((v1) => {
      const other = lib.search("zanzibarite")[0]!;
      lib.tag(other.id, ["not-mine"]);
      writeFileSync(lib.pathOf(v1, META_FILE), readFileSync(lib.pathOf(other, META_FILE), "utf8"));
    });
    expect(page.tags).toEqual(["sea", "new"]);
  });

  it("takes the tags of the latest version, though that one is dated after the capture, and stays a version of the one before it", async () => {
    const first = lib.list().find((p) => p.url === BELLS.url)!;
    await lib.importFile(file("later.html", save({ ...BELLS, body: "The bell, later.", savedAt: "2099-01-01T00:00:00Z" })), { tags: ["keepme"] });
    const { v1, page } = await recapture(() => {});
    expect(v1.capturedAt).toBe("2099-01-01T00:00:00.000Z");
    expect(page).toMatchObject({ version: 2, versionOf: first.id, tags: ["sea", "keepme", "new"] });
  });

  it("gives an older copy that is imported none of the tags of the newer version", async () => {
    const old = await lib.importFile(file("old.html", save({ ...BELLS, body: "The bell, before.", savedAt: "2020-01-01T00:00:00Z" })), { tags: ["old"] });
    expect(old).toMatchObject({ version: 1, versionOf: null, tags: ["old"] });
  });

  it("adds only the tags given with it to a page that is saved already", async () => {
    const stored = lib.list().find((p) => p.url === BELLS.url)!;
    const refused = recapture((v1) => void lib.tag(v1.id, [], ["sea"]), ["again"], save(BELLS));
    await expect(refused).rejects.toThrow(`already in the library as ${stored.id}`);
    expect(lib.get(stored.id).tags).toEqual(["again"]);
  });
});

describe("importHtml", () => {
  it("adds an archive page-archiver made elsewhere under its own URL and capture time, once", async () => {
    const page0 = save({ url: "https://moor.example/heather", title: "Heather on the Moor", body: "The heather turns purple in August.", savedAt: "2026-08-14T06:00:00Z" });
    const made = importHtml(page0.replace(/<!--[\s\S]*?-->/, ""), { url: "https://moor.example/heather", savedAt: new Date("2026-08-14T06:00:00Z"), reader: false });
    const { archive, page } = await lib.importHtml(made.html, { tags: ["moor"], source: "the Chrome extension" });
    expect(page).toMatchObject({ url: "https://moor.example/heather", capturedAt: "2026-08-14T06:00:00.000Z", version: 1, versions: 1, tags: ["moor"] });
    expect(archive.warnings).toEqual(made.meta.warnings);
    expect(readFileSync(lib.pathOf(page), "utf8")).toContain("The heather turns purple in August.");
    await expect(lib.importHtml(made.html)).rejects.toBeInstanceOf(AlreadySavedError);
    await expect(lib.importHtml(made.html)).rejects.toThrow(`already in the library as ${page.id}`);
  });

  it("a page the library holds becomes its next version, keeping the tags", async () => {
    const v1 = lib.search("zanzibarite")[0]!;
    const made = importHtml(save({ ...ARTICLES[1]!, body: "The zanzibarite shelf, behind a login.", savedAt: "2026-10-20T07:00:00Z" }), { reader: false });
    const { page } = await lib.importHtml(made.html, { url: v1.url, tags: ["login"] });
    expect(page).toMatchObject({ version: 2, versionOf: v1.id, tags: ["sea", "login"] });
  });

  it("gives the new version the tags the page has when it is listed, not when the import began", async () => {
    const v1 = lib.search("zanzibarite")[0]!;
    const made = importHtml(save({ ...ARTICLES[1]!, body: "The zanzibarite shelf, behind a login.", savedAt: "2026-10-20T07:00:00Z" }), { reader: false });
    const importing = lib.importHtml(made.html, { url: v1.url, tags: ["login"] });
    lib.tag(v1.id, ["added-during"], ["sea"]);
    expect((await importing).page).toMatchObject({ version: 2, versionOf: v1.id, tags: ["added-during", "login"] });
  });
});
