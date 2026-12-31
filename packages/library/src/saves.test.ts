import fs, { chmodSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assemble, importHtml, META_FILE, newPageId } from "@page-archiver/core";
import Database from "better-sqlite3";
import { indexEntry } from "./db.ts";
import { DB_FILE, listCaptureFolders, readCaptureFolder } from "./layout.ts";
import { AlreadySavedError, openLibrary, type Library } from "./library.ts";
import type { PageRecord } from "./search.ts";
import { URL_, DEAD, page, newLibrary, removeLibrary, reopened, hiddenIn, unlistIn, twinIn, saveCutOffIn, whenLookingForACopyIn } from "./saving.testkit.ts";

let root: string;
let lib: Library;

beforeEach(() => {
  ({ root, lib } = newLibrary());
});

afterEach(() => {
  removeLibrary(lib, root);
});

const reopen = () => {
  lib = reopened(lib, root);
};

const hidden = () => hiddenIn(root);
const unlist = (saved: PageRecord, pid = DEAD) => unlistIn(lib, root, saved, pid);
const twinOf = (saved: PageRecord) => twinIn(root, saved);
const saveCutOffBeforeTheIndex = (tags?: string[]) => saveCutOffIn(lib, root, tags);
const whenLookingForACopy = (use: () => void) => whenLookingForACopyIn(lib, use);

describe("a save whose files cannot all be written", () => {
  it("fails, and leaves no part of the page behind", async () => {
    const archive = await importHtml(page());
    const full = {
      get html(): string {
        throw new Error("no space left on device");
      },
    };
    await expect(lib.add({ ...archive, reader: full as never })).rejects.toThrow("no space left on device");
    expect(hidden()).toEqual([]);
    expect(readdirSync(join(root, "2026", "05"))).toEqual([]);
    const added = await lib.add(archive);
    expect(added.id).toBe(archive.meta.id);
    await expect(lib.add({ ...archive, reader: full as never })).rejects.toThrow(`${added.dir} already exists in the library`);
    expect(lib.reindex()).toEqual({ indexed: 1, skipped: [] });
  });

  it("leaves the folder to another save that is writing it", async () => {
    const archive = await importHtml(page());
    const full = {
      get html(): string {
        throw new Error("no space left on device");
      },
    };
    const [first, second] = await Promise.allSettled([lib.add(archive), lib.add({ ...archive, reader: full as never })]);
    expect(first.status).toBe("fulfilled");
    expect(second.status).toBe("rejected");
    expect(lib.list().map((p) => p.id)).toEqual([archive.meta.id]);
  });

  it("says so when the part that was written cannot be erased", async () => {
    const archive = await importHtml(page());
    const month = join(root, "2026", "05");
    const full = {
      get html(): string {
        chmodSync(month, 0o500);
        throw new Error("no space left on device");
      },
    };
    try {
      await expect(lib.add({ ...archive, reader: full as never })).rejects.toMatchObject({ kind: "save-unerased", message: expect.stringMatching(/^no space left on device; 2026\/05\/kelp-in-winter-\w+ still holds part of the page: EACCES/) });
    } finally {
      chmodSync(month, 0o700);
    }
    expect(hidden()).toEqual([]);
  });
});

describe("a listed page that has lost its folder", () => {
  it("can be imported again", async () => {
    const { page: lost } = await lib.importHtml(page());
    rmSync(join(root, lost.dir), { recursive: true });
    const { page: again } = await lib.importHtml(page());
    expect(existsSync(lib.pathOf(again))).toBe(true);
  });
});

describe("the same page imported again while another process writes the index", () => {
  it("is refused at once, and is not stored a second time", async () => {
    const { page: saved } = await lib.importHtml(page());
    const other = new Database(join(root, DB_FILE));
    other.exec("BEGIN IMMEDIATE");
    try {
      await expect(lib.importHtml(page())).rejects.toThrow(new RegExp(`^already in the library as ${saved.id}$`));
    } finally {
      other.close();
    }
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
    expect(hidden()).toEqual([]);
  });
});

describe("a page saved again whose second look in the index fails", () => {
  it.each([[[]], [["kelp"]]])("says why, and not that it is saved, with the tags %j", async (tags) => {
    await lib.importHtml(page());
    const prepare = lib.db.prepare.bind(lib.db);
    let looks = 0;
    vi.spyOn(lib.db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("sha256 = ?") && ++looks === 2) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_READ" });
      return prepare(sql);
    });
    await expect(lib.importHtml(page(), { tags })).rejects.toThrow(/^disk I\/O error$/);
  });
});

describe("tags given with a page that is saved already", () => {
  const tagsIn = (saved: PageRecord) => (JSON.parse(readFileSync(join(root, saved.dir, META_FILE), "utf8")) as { tags: string[] }).tags;

  it("are added to the listed page by an import", async () => {
    const { page: saved } = await lib.importHtml(page(), { tags: ["sea"] });
    await expect(lib.importHtml(page(), { tags: ["kelp", " "] })).rejects.toThrow(new RegExp(`^already in the library as ${saved.id}$`));
    expect(lib.get(saved.id).tags).toEqual(["sea", "kelp"]);
    expect(tagsIn(saved)).toEqual(["sea", "kelp"]);
  });

  it("are added to the listed page when both were written at once", async () => {
    const results = await Promise.allSettled([lib.importHtml(page(), { tags: ["one"] }), lib.importHtml(page(), { tags: ["two"] })]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const [listed] = lib.list({ allVersions: true });
    expect([...listed!.tags].sort()).toEqual(["one", "two"]);
    expect([...tagsIn(listed!)].sort()).toEqual(["one", "two"]);
  });

  it("are added to the listed page by a capture handed to add", async () => {
    const { page: saved } = await lib.importHtml(page(), { tags: ["sea"] });
    await expect(lib.add(importHtml(page(), { tags: ["kelp"] }))).rejects.toThrow(AlreadySavedError);
    expect(lib.get(saved.id).tags).toEqual(["sea", "kelp"]);
  });

  it("are named as not added when the listed page cannot be tagged", async () => {
    const { page: saved } = await lib.importHtml(page());
    const other = new Database(join(root, DB_FILE));
    other.exec("BEGIN IMMEDIATE");
    try {
      const refused = await lib.importHtml(page(), { tags: ["kelp"] }).catch((err: unknown) => err);
      expect(refused).toBeInstanceOf(AlreadySavedError);
      expect(refused).toMatchObject({ id: saved.id, message: `already in the library as ${saved.id}; tagging it failed: database is locked` });
    } finally {
      other.close();
    }
    expect(tagsIn(saved)).toEqual([]);
  });
});

describe("two captures of one URL in the same millisecond", () => {
  const captured = async (url: string) => {
    const snap = { html: page(), baseUrl: url, url, title: "", manifest: [], fonts: [], warnings: [] };
    const { html } = await assemble({
      tree: { snap, url, depth: 0, children: new Map() },
      sourceUrl: url,
      captureId: newPageId(),
      capturedAt: new Date("2026-06-01T10:00:00.000Z"),
      resolver: { get: async () => null, warnings: [] } as unknown as Parameters<typeof assemble>[0]["resolver"],
    });
    return importHtml(html);
  };

  beforeEach(() => {
    lib.close();
    lib = openLibrary(root, { busyTimeoutMs: 50, capture: captured });
  });

  it("are both saved, and either file is refused when it is imported again", async () => {
    const saved = await Promise.all([lib.save(URL_), lib.save(URL_)]);
    expect(lib.list({ allVersions: true }).map((p) => p.id).sort()).toEqual(saved.map(({ page: p }) => p.id).sort());
    for (const { page: p } of saved) await expect(lib.importFile(lib.pathOf(p))).rejects.toThrow(`already in the library as ${p.id}`);
    expect(lib.list({ allVersions: true })).toHaveLength(2);
  });

  it("are both listed by the next open when both saves were cut off", async () => {
    const saved = await Promise.all([lib.save(URL_), lib.save(URL_)]);
    for (const { page: p } of saved) unlist(p);
    reopen();
    expect(lib.list({ allVersions: true }).map((p) => p.id).sort()).toEqual(saved.map(({ page: p }) => p.id).sort());
    expect(hidden()).toEqual([]);
  });
});

describe("the same page imported twice at once", () => {
  it("is stored once, and the other import is refused with the listed page's id", async () => {
    const results = await Promise.allSettled([lib.importHtml(page()), lib.importHtml(page())]);
    const [listed, ...more] = lib.list({ allVersions: true });
    expect(more).toEqual([]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected")!;
    expect(refused.reason).toBeInstanceOf(AlreadySavedError);
    expect((refused.reason as AlreadySavedError).id).toBe(listed!.id);
    expect(listCaptureFolders(root)).toEqual([listed!.dir]);
    expect(hidden()).toEqual([]);
  });

  it("is stored once when the index is replaced while both are written", async () => {
    const both = Promise.allSettled([lib.importHtml(page()), lib.importHtml(page())]);
    rmSync(join(root, DB_FILE));
    expect((await both).map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(lib.list({ allVersions: true })).toHaveLength(1);
    expect(listCaptureFolders(root)).toHaveLength(1);
    expect(hidden()).toEqual([]);
  });

  it("is refused with the listed page's id when another process has dropped the second copy already", async () => {
    const { page: saved } = await lib.importHtml(page());
    const second = importHtml(page());
    Object.defineProperty(second, "files", {
      get: () => ({ archive: "" }),
      set: () => openLibrary(root).close(),
    });
    await expect(lib.add(second)).rejects.toThrow(`already in the library as ${saved.id}`);
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
  });

  it("does not promise that a reindex adds a page that was deleted before it was listed", async () => {
    const archive = importHtml(page());
    Object.defineProperty(archive, "files", {
      get: () => ({ archive: "" }),
      set: () => rmSync(join(root, "2026"), { recursive: true }),
    });
    lib.close();
    lib = openLibrary(root, { capture: async () => archive });
    await expect(lib.save(URL_)).rejects.toThrow(expect.objectContaining({ kind: "save-gone", message: expect.stringMatching(/^not saved: .* is gone/) as string }));
    expect(hidden()).toEqual([]);
  });

  it("returns the metadata as it was written when the version before it was deleted meanwhile", async () => {
    const { page: first } = await lib.importHtml(page());
    lib.close();
    lib = openLibrary(root, {
      capture: async (url, opts) => {
        openLibrary(root).remove(first.id);
        return importHtml(page("Kelp, later."), { url, tags: opts?.tags, versionOf: opts?.versionOf });
      },
    });
    const { archive, page: saved } = await lib.save(URL_);
    expect(archive.meta).toEqual(JSON.parse(readFileSync(join(root, saved.dir, META_FILE), "utf8")));
  });

  it.each([
    ["000000000000", { version: 2, versionOf: "000000000000" }],
    ["zzzzzzzzzzzz", { version: 1, versionOf: null }],
  ])("takes its place by id beside one saved during the capture and captured in the same millisecond: %s", async (id, place) => {
    lib.close();
    lib = openLibrary(root, {
      capture: async (url, opts) => {
        const other = openLibrary(root);
        await other.add(importHtml(page(), { id, tags: ["sea"] }));
        other.close();
        return importHtml(page("Kelp, later."), { url, tags: opts?.tags });
      },
    });
    const { page: saved, archive } = await lib.save(URL_);
    expect(saved).toMatchObject({ ...place, tags: ["sea"] });
    expect(archive.meta.versionOf ?? null).toBe(place.versionOf);
  });

  it("takes the tags of one captured in the same millisecond that was listed during the import, though numbered after it", async () => {
    const twin = await lib.add(importHtml(page(), { id: "zzzzzzzzzzzz", tags: ["sea"] }));
    const away = join(root, ".away");
    renameSync(join(root, twin.dir), away);
    lib.reindex();
    const importing = lib.importHtml(page("Kelp, later."), { tags: ["own"] });
    renameSync(away, join(root, twin.dir));
    lib.reindex();
    const { page: saved } = await importing;
    expect(saved).toMatchObject({ version: 1, versionOf: null, tags: ["sea", "own"] });
  });

  it("keeps only its own tags when another process lists it, beside one of the same millisecond that is numbered after it", async () => {
    await saveCutOffBeforeTheIndex(["own"]);
    await lib.add(importHtml(page("Kelp, later."), { id: "zzzzzzzzzzzz", tags: ["sea"] }));
    reopen();
    expect(lib.get(lib.versions(URL_)[0]!.id)).toMatchObject({ version: 1, versions: 2, versionOf: null, tags: ["own"] });
  });

  it.each([
    ["", () => {}],
    [", though another process listed it first", () => openLibrary(root).close()],
    [
      ", though another process could not commit its listing",
      () => {
        const reader = new Database(join(root, DB_FILE));
        const rows = reader.prepare("SELECT id FROM pages").iterate();
        rows.next();
        openLibrary(root).close();
        rows.return!();
        reader.close();
      },
    ],
  ])("takes the tags of a newer version that was saved during the capture%s", async (_, meanwhile) => {
    await lib.importHtml(page(), { tags: ["sea"] });
    lib.close();
    lib = openLibrary(root, {
      capture: async (url, opts) => {
        const other = openLibrary(root);
        await other.importHtml(page("Kelp, much later.").replace("2026-05-01", "2099-01-01"), { tags: ["late"] });
        other.close();
        const archive = importHtml(page("Kelp, later."), { url, tags: opts?.tags, versionOf: opts?.versionOf });
        return Object.defineProperty(archive, "files", { get: () => ({ archive: "" }), set: meanwhile });
      },
    });
    expect((await lib.save(URL_, { tags: ["own"] })).page.tags).toEqual(["sea", "late", "own"]);
  });

  it("is refused as a copy of a page that cannot be tagged, and says so", async () => {
    const { page: saved } = await lib.importHtml(page());
    lib.close();
    lib = openLibrary(root, { capture: async (url, opts) => importHtml(page(), { url, tags: opts?.tags, versionOf: opts?.versionOf }) });
    chmodSync(join(root, saved.dir), 0o555);
    try {
      await expect(lib.save(URL_, { tags: ["own"] })).rejects.toThrow(`already in the library as ${saved.id}; tagging it failed`);
    } finally {
      chmodSync(join(root, saved.dir), 0o755);
    }
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
  });

  it.each(["ABORT", "ROLLBACK"])("is refused as a copy of a page whose tags cannot be indexed, and says so: %s", async (how) => {
    const { page: saved } = await lib.importHtml(page());
    lib.db.exec(`CREATE TRIGGER no_tags BEFORE UPDATE OF tags ON pages BEGIN SELECT RAISE(${how}, 'no room'); END`);
    lib.close();
    lib = openLibrary(root, { capture: async (url, opts) => importHtml(page(), { url, tags: opts?.tags, versionOf: opts?.versionOf }) });
    await expect(lib.save(URL_, { tags: ["own"] })).rejects.toThrow(
      `already in the library as ${saved.id}; tagging it failed: tags saved, but not indexed (no room): pa reindex lists them`,
    );
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
    expect(hidden()).toEqual([expect.stringMatching(`^\\.tagging-${saved.id}-\\d+$`)]);
  });

  const fails = (name: "writeFileSync" | "renameSync", when: (path: string, text: string) => boolean) => {
    const real = fs[name] as (...args: unknown[]) => void;
    vi.spyOn(fs, name).mockImplementation((...args: unknown[]) => {
      const [first, second] = args.map(String) as [string, string];
      if (name === "writeFileSync" ? when(first, second) : when(second, "")) throw new Error("ENOSPC: no space left on device");
      real(...args);
    });
    syncBuiltinESMExports();
  };
  const isMeta = (path: string) => path.includes(META_FILE);
  const saysOf = (mark: string, given: unknown) => writeFileSync(mark, JSON.stringify({ ...JSON.parse(readFileSync(mark, "utf8")), given }));
  const saysGiven = (text: string) => text.includes('"given"');

  it.each([
    ["it has the tag, and nothing more can be written", ["own"], "", () => fails("writeFileSync", (path, text) => isMeta(path) || saysGiven(text)), ["own"]],
    ["it was given the tag, and the mark cannot be written after that", [], "", () => fails("writeFileSync", (_, text) => saysGiven(text) && !text.includes('"due"')), ["own"]],
    ["nothing more can be written", [], "; tagging it failed: ENOSPC: no space left on device", () => fails("writeFileSync", (path, text) => isMeta(path) || saysGiven(text)), []],
    ["its new meta.json cannot be put in place", [], "; tagging it failed: ENOSPC: no space left on device", () => fails("renameSync", (path) => path.startsWith(join(root, "2026")) && isMeta(path)), []],
  ])("is refused as a copy of a page, which says whether that page has its tag and leaves no file, when %s", async (_, tags, said, breakDisk, left) => {
    const { page: saved } = await lib.importHtml(page(), { tags });
    const files = readdirSync(join(root, saved.dir));
    lib.close();
    lib = openLibrary(root, {
      capture: async (url, opts) => {
        breakDisk();
        return importHtml(page(), { url, tags: opts?.tags, versionOf: opts?.versionOf });
      },
    });
    const refused = await lib.save(URL_, { tags: ["own"] }).catch((err: unknown) => err);
    expect(refused).toMatchObject({ id: saved.id, message: `already in the library as ${saved.id}${said}` });
    expect(lib.list({ allVersions: true }).map(({ id, tags: now }) => ({ id, tags: now }))).toEqual([{ id: saved.id, tags: left }]);
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
    expect(readdirSync(join(root, saved.dir))).toEqual(files);
    expect(hidden()).toEqual([]);
  });

  const saveWhile = async (meanwhile: (mark: string) => void) => {
    lib.close();
    lib = openLibrary(root, {
      capture: async (url, opts) =>
        Object.defineProperty(importHtml(page(), { url, tags: opts?.tags, versionOf: opts?.versionOf }), "files", {
          get: () => ({ archive: "" }),
          set: () => meanwhile(join(root, hidden().find((name) => name.endsWith(".json"))!)),
        }),
    });
    return lib.save(URL_, { tags: ["own"] }).catch((err: unknown) => err);
  };

  it.each([
    ["", () => {}, []],
    [", given to a page that is gone since", (mark: string) => saysOf(mark, { to: "gone-page", tags: ["own"] }), ["own"]],
    [", and was stopped before the tag was in place", (mark: string, to: string) => saysOf(mark, { to, tags: [], due: { tags: ["own"], staged: `${META_FILE}.tmp-1` } }), ["own"]],
  ])("gives its tag again only when it was not given to the page it is a copy of: another save settled it%s", async (_, change, left) => {
    const { page: saved } = await lib.importHtml(page());
    const other = openLibrary(root);
    const refused = await saveWhile((mark) => {
      other.reindex();
      expect(other.get(saved.id).tags).toEqual(["own"]);
      other.tag(saved.id, [], ["own"]);
      change(mark, saved.id);
    });
    other.close();
    expect(refused).toMatchObject({ message: `already in the library as ${saved.id}` });
    expect(lib.get(saved.id).tags).toEqual(left);
    expect(hidden()).toEqual([]);
  });

  it("does not give its tag back when another save gave it and could not write that down", async () => {
    const { page: saved } = await lib.importHtml(page());
    const other = openLibrary(root);
    const refused = await saveWhile(() => {
      fails("writeFileSync", (_, text) => saysGiven(text) && !text.includes('"due"'));
      try {
        other.reindex();
      } finally {
        vi.restoreAllMocks();
        syncBuiltinESMExports();
      }
      expect(other.get(saved.id).tags).toEqual(["own"]);
      other.tag(saved.id, [], ["own"]);
    });
    other.close();
    expect(refused).toMatchObject({ message: `already in the library as ${saved.id}` });
    expect(lib.get(saved.id).tags).toEqual([]);
    expect(hidden()).toEqual([]);
  });

  it("says that its tag was not added when only other tags were given before", async () => {
    const { page: saved } = await lib.importHtml(page());
    const refused = await saveWhile((mark) => {
      saysOf(mark, { to: saved.id, tags: ["other"] });
      fails("writeFileSync", (path) => path.startsWith(join(root, saved.dir)));
    });
    expect(refused).toMatchObject({ message: `already in the library as ${saved.id}; tagging it failed: ENOSPC: no space left on device` });
    expect(hidden()).toEqual([]);
  });

  it("tags the page it is a copy of once", async () => {
    const { page: saved } = await lib.importHtml(page());
    lib.db.exec("CREATE TRIGGER once BEFORE UPDATE OF tags ON pages WHEN old.tags LIKE '%own%' BEGIN SELECT RAISE(ABORT, 'tagged twice'); END");
    lib.close();
    lib = openLibrary(root, { capture: async (url, opts) => importHtml(page(), { url, tags: opts?.tags, versionOf: opts?.versionOf }) });
    const refused = await lib.save(URL_, { tags: ["own"] }).catch((err: unknown) => err);
    expect(refused).toMatchObject({ id: saved.id, message: `already in the library as ${saved.id}` });
    expect(lib.get(saved.id).tags).toEqual(["own"]);
  });

  it.each([
    ["", 0o755],
    [" and the page it is a copy of cannot be tagged", 0o555],
  ])("keeps its folder and its tags for the next open when the index stays busy%s", async (_, mode) => {
    const { page: saved } = await lib.importHtml(page());
    chmodSync(join(root, saved.dir), mode);
    const reader = new Database(join(root, DB_FILE));
    const rows = reader.prepare("SELECT id FROM pages").iterate();
    lib.close();
    lib = openLibrary(root, {
      busyTimeoutMs: 50,
      capture: async (url, opts) => {
        rows.next();
        return importHtml(page(), { url, tags: opts?.tags, versionOf: opts?.versionOf });
      },
    });
    try {
      await expect(lib.save(URL_, { tags: ["own"] })).rejects.toThrow("but not indexed (database is locked): pa reindex adds it");
    } finally {
      rows.return!();
      reader.close();
      chmodSync(join(root, saved.dir), 0o755);
    }
    reopen();
    expect(lib.list({ tags: ["own"], allVersions: true }).map(({ id }) => id)).toEqual([saved.id]);
    expect(listCaptureFolders(root)).toEqual([saved.dir]);
    expect(hidden()).toEqual([]);
  });

  it("says its tags were not added when the page it tagged is gone and the other copy cannot be tagged", async () => {
    const { page: saved } = await lib.importHtml(page());
    const twin = twinOf(saved);
    indexEntry(lib.db, readCaptureFolder(root, twin.dir));
    const tagsOf = ({ dir }: PageRecord) => (JSON.parse(readFileSync(join(root, dir, META_FILE), "utf8")) as { tags: string[] }).tags;
    lib.close();
    lib = openLibrary(root, { capture: async (url, opts) => importHtml(page(), { url, tags: opts?.tags, versionOf: opts?.versionOf }) });
    whenLookingForACopy(() => {
      if (existsSync(join(root, saved.dir)) && tagsOf(saved).includes("own")) rmSync(join(root, saved.dir), { recursive: true });
    });
    chmodSync(join(root, twin.dir), 0o555);
    try {
      await expect(lib.save(URL_, { tags: ["own"] })).rejects.toThrow(`already in the library as ${twin.id}; tagging it failed`);
    } finally {
      chmodSync(join(root, twin.dir), 0o755);
    }
    expect(tagsOf(twin)).toEqual([]);
  });

  it.each([
    ["save", (tags: string[]) => lib.save(URL_, { tags })],
    ["import", (tags: string[]) => lib.importHtml(page("Kelp, imported.").replace("2026-05-01", "2026-06-01"), { tags })],
  ])("begins from the version before it, or from none, when another process deletes that one: %s", async (_, begin) => {
    const { page: first } = await lib.importHtml(page(), { tags: ["sea"] });
    lib.close();
    lib = openLibrary(root, { capture: async (url, opts) => importHtml(page("Kelp, again.").replace("2026-05-01", "2026-06-01"), { url, tags: opts?.tags, versionOf: opts?.versionOf }) });
    const other = openLibrary(root, { busyTimeoutMs: 0 });
    const prepare = lib.db.prepare.bind(lib.db);
    const looked = vi.spyOn(lib.db, "prepare").mockImplementation((sql: string) => {
      const statement = prepare(sql);
      if (!sql.includes("(captured_at, id) < (?, ?)")) return statement as never;
      looked.mockRestore();
      const get = (...args: unknown[]) => {
        const row = statement.get(...args);
        expect(row).toMatchObject({ id: first.id });
        try {
          other.remove(first.id);
        } catch (err) {
          expect((err as Error).message).toBe("database is locked");
        }
        return row;
      };
      return { get } as never;
    });
    const { page: saved } = await begin(["own"]);
    other.close();
    expect(saved.tags).toContain("own");
    expect(lib.list().map(({ id }) => id)).toEqual([saved.id]);
  });

  it("is reported as saved when another process deletes the page once it is listed", async () => {
    const other = openLibrary(root);
    const rm = fs.rmSync;
    const erased = vi.spyOn(fs, "rmSync").mockImplementation((path, opts) => {
      if (!/\.saving-[^/]*\.json$/.test(String(path))) return rm(path, opts);
      erased.mockRestore();
      syncBuiltinESMExports();
      other.remove(other.list()[0]!.id);
      rm(path, opts);
    });
    syncBuiltinESMExports();
    const { page: saved } = await lib.importHtml(page(), { tags: ["own"] });
    other.close();
    expect(saved).toMatchObject({ tags: ["own"], version: 1 });
    expect(lib.list()).toEqual([]);
  });

  it("lists the tags the page has by then", async () => {
    whenLookingForACopy(() => {
      const meta = join(root, listCaptureFolders(root)[0]!, META_FILE);
      writeFileSync(meta, JSON.stringify({ ...(JSON.parse(readFileSync(meta, "utf8")) as object), tags: ["sea"] }));
    });
    expect((await lib.importHtml(page())).page.tags).toEqual(["sea"]);
  });

  it("is no version of itself when another process listed it first", async () => {
    whenLookingForACopy(() => indexEntry(lib.db, readCaptureFolder(root, listCaptureFolders(root)[0]!)));
    expect((await lib.importHtml(page())).page.versionOf).toBeNull();
  });

  it("keeps other processes from writing between the look for a listed copy and the listing", async () => {
    const other = new Database(join(root, DB_FILE), { timeout: 0 });
    const tried: string[] = [];
    whenLookingForACopy(() => {
      try {
        other.exec("BEGIN IMMEDIATE; ROLLBACK");
        tried.push("written");
      } catch (err) {
        tried.push((err as { code: string }).code);
      }
    });
    await lib.importHtml(page());
    other.close();
    expect(tried).toEqual(["SQLITE_BUSY"]);
  });

  it("leaves no mark when the files cannot be written", async () => {
    writeFileSync(join(root, "2026"), "in the way");
    await expect(lib.importHtml(page())).rejects.toThrow(/^(EEXIST|ENOTDIR): [^;]*$/);
    expect(hidden()).toEqual([]);
  });
});
