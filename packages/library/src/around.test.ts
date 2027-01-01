import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { importHtml, serializeMeta } from "@page-archiver/core";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { libraryAround, libraryKeeping } from "./around.ts";
import { APPLICATION_ID } from "./index-file.ts";
import { captureFolder, DB_FILE } from "./layout.ts";
import { openLibrary } from "./library.ts";
import { BEFORE_THE_ID } from "./library.testkit.ts";
import { markName } from "./mark-names.ts";

const { meta } = importHtml("<!doctype html><title>Kelp</title><p>Kelp.</p>", { url: "https://blog.example/kelp", reader: false });
const listed = captureFolder(meta);
const year = listed.slice(0, 4);
let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pa-around-")));
});

afterEach(() => {
  chmodSync(root, 0o700);
  if (existsSync(join(root, "2020"))) chmodSync(join(root, "2020"), 0o700);
  rmSync(root, { recursive: true, force: true });
});

function put(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), serializeMeta(meta));
}

function makeDb(sql: string): void {
  const db = new Database(join(root, DB_FILE));
  db.exec(sql);
  db.close();
}

const hideYear = () => mkdirSync(join(root, "2020"), { mode: 0 });
const damageMeta = () => writeFileSync(join(root, listed, "meta.json"), "{");
const makeIndex = () => openLibrary(root).close();

describe("libraryAround", () => {
  it.each([".", "2026", "2026/01/new-one/deeper"])("finds the library a folder is in: %s", (folder) => {
    makeIndex();
    mkdirSync(join(root, "2026"));
    expect(libraryAround(join(root, folder))).toEqual({ path: root, isLibrary: true });
  });

  it.each([
    ["itself", "2026/01/kelp", "2026/01/kelp"],
    ["a folder in it", "2026/01/kelp/new/deeper", "2026/01/kelp"],
    ["a link to it", "link", "2026/01/kelp"],
    ["one not named by its capture's id", "2026/01/wrack-0a1b2c3d4e5f", "2026/01/wrack-0a1b2c3d4e5f"],
  ])("says a lone capture under a year and a month only looks like a library page's: %s", (_, folder, page) => {
    put(join(root, page));
    symlinkSync(page, join(root, "link"));
    expect(libraryAround(join(root, folder))).toEqual({ path: join(root, page), isLibrary: false });
  });

  it("calls it a library when its folder cannot be listed and the page's folder shows no capture", () => {
    put(join(root, listed));
    damageMeta();
    chmodSync(root, 0o300);
    expect(libraryAround(join(root, listed))).toEqual({ path: root, isLibrary: true });
  });

  it("finds it through a link from outside", () => {
    mkdirSync(join(root, "lib", "2026"), { recursive: true });
    writeFileSync(join(root, "lib", DB_FILE), "");
    symlinkSync(join("lib", "2026"), join(root, "link"));
    expect(libraryAround(join(root, "link"))).toEqual({ path: join(root, "lib"), isLibrary: true });
    expect(libraryAround(root)).toBeNull();
  });

  it("knows a library by its pages' folders when its index is gone", () => {
    put(join(root, listed));
    for (const folder of [listed, ".", "2026", "2026/01/new-one"]) expect(libraryAround(join(root, folder))).toEqual({ path: root, isLibrary: true });
  });

  it.each<[string, string]>([
    ["the page's folder", `lib/${listed}`],
    ["a folder in it that is not there yet", `lib/${listed}/new/deeper`],
    ["a link to it", "link"],
    ["a folder through a link to it", "link/new"],
    ["a link to the library", `library/${listed}`],
  ])("finds it when a page's folder is a link out of it: %s", (_, folder) => {
    const lib = join(root, "lib");
    put(join(root, "away"));
    mkdirSync(dirname(join(lib, listed)), { recursive: true });
    symlinkSync(join(root, "away"), join(lib, listed));
    symlinkSync(join(lib, listed), join(root, "link"));
    symlinkSync("lib", join(root, "library"));
    openLibrary(lib).close();
    const around = libraryAround(join(root, folder));
    expect({ ...around, path: realpathSync(around?.path ?? "/") }).toEqual({ path: lib, isLibrary: true });
    expect(libraryAround(join(root, "away"))).toBeNull();
  });

  it.each<[string, () => void]>([
    ["tables of its own", () => makeDb("CREATE TABLE notes (note TEXT)")],
    ["tables of its own and a write-ahead log", () => makeDb("PRAGMA journal_mode = WAL; CREATE TABLE notes (note TEXT)")],
    ["its own application id", () => makeDb("PRAGMA application_id = 7")],
    ["tables of its own and the empty journal it keeps", () => (makeDb("CREATE TABLE notes (note TEXT)"), writeFileSync(join(root, `${DB_FILE}-journal`), ""))],
    ["tables of its own and the blanked journal it keeps", () => (makeDb("CREATE TABLE notes (note TEXT)"), writeFileSync(join(root, `${DB_FILE}-journal`), Buffer.alloc(512)))],
    ["a folder of that name", () => mkdirSync(join(root, DB_FILE))],
  ])("passes over another program's library.db, and leaves it as it was, unless pages are listed beside it: %s", (_, make) => {
    make();
    const held = () => readdirSync(root, { withFileTypes: true }).map((entry) => [entry.name, entry.isFile() && readFileSync(join(root, entry.name), "latin1")]);
    const before = held();
    expect(libraryAround(join(root, "sub"))).toBeNull();
    expect(held()).toEqual(before);
    put(join(root, listed));
    expect(libraryAround(join(root, "sub"))).toEqual({ path: root, isLibrary: true });
  });

  it.each<[string, () => void]>([
    ["our application id over damage", () => (makeDb(`CREATE TABLE notes (note TEXT); PRAGMA application_id = ${APPLICATION_ID}`), writeFileSync(join(root, DB_FILE), readFileSync(join(root, DB_FILE)).subarray(0, 200)))],
    ["an index made before the application id", () => (makeIndex(), makeDb(BEFORE_THE_ID))],
    ["a header that is not SQLite's", () => writeFileSync(join(root, DB_FILE), "notes")],
    ["no application id over damage", () => writeFileSync(join(root, DB_FILE), Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(8192)]))],
    ["a write under way", () => (makeDb("CREATE TABLE notes (note TEXT)"), writeFileSync(join(root, `${DB_FILE}-journal`), "half"))],
    ["a file that cannot be read", () => (makeDb("CREATE TABLE notes (note TEXT)"), chmodSync(join(root, DB_FILE), 0))],
  ])("takes a library.db that may be an index for one: %s", (_, make) => {
    make();
    expect(libraryAround(join(root, "sub"))).toEqual({ path: root, isLibrary: true });
  });
});

describe("a library whose index is gone", () => {
  it.each<[string, () => void]>([
    ["a page whose meta.json is damaged", damageMeta],
    ["a page whose folder was renamed", () => renameSync(join(root, listed), join(root, dirname(listed), `other-${meta.id}`))],
    ["a year that cannot be listed", () => (rmSync(join(root, year), { recursive: true }), hideYear())],
    ["the mark of a save", () => (rmSync(join(root, year), { recursive: true }), writeFileSync(join(root, markName("saving", "0a1b2c3d4e5f", 1)), ""))],
    ["the index's own journal", () => (rmSync(join(root, year), { recursive: true }), writeFileSync(join(root, `${DB_FILE}-wal`), ""))],
  ])("is still known by %s", (_, make) => {
    put(join(root, listed));
    make();
    expect(libraryAround(join(root, "sub"))).toEqual({ path: root, isLibrary: true });
    expect(libraryKeeping(join(root, `${DB_FILE}-wal`))).toEqual({ path: root, isLibrary: true });
  });

  it("still keeps a page's folder that was renamed without its id, and what is beside that folder is free", () => {
    const page = join(root, dirname(listed), "kelp");
    put(page);
    for (const folder of [page, join(page, "new")]) expect(libraryAround(folder)).toEqual({ path: page, isLibrary: false });
    expect(libraryKeeping(join(page, "new.html"))).toEqual({ path: page, isLibrary: false });
    expect(libraryAround(join(root, "2026/02/wrack"))).toBeNull();
    expect(libraryKeeping(join(root, dirname(listed), "notes.html"))).toBeNull();
  });

  it.each([
    ["damaged", "{"],
    ["another program's", JSON.stringify({ id: "holiday", title: "Trip" })],
    ["a list", "[]"],
  ])("does not keep a folder without a page's name whose meta.json is %s", (_, text) => {
    const trip = join(root, "2026/01/trip");
    mkdirSync(trip, { recursive: true });
    writeFileSync(join(trip, "meta.json"), text);
    expect(libraryAround(trip)).toBeNull();
    expect(libraryKeeping(join(trip, "new.html"))).toBeNull();
  });

  it("is not looked for in a folder above that cannot be listed, except for a file under a page's name", () => {
    put(join(root, "2026/01/kelp"));
    chmodSync(root, 0o300);
    expect(libraryAround(join(root, "sub"))).toBeNull();
    expect(libraryKeeping(join(root, "notes.html"))).toBeNull();
    expect(libraryKeeping(join(root, "2026/01/kelp/archive.html"))).toEqual({ path: root, isLibrary: true });
  });

  it.each([
    ["an archive of the user's own, though its folder ends like a page's", "2026/01/my-photographer/archive.html"],
    ["a hidden name that only begins like a mark", ".deleted-files/notes.html"],
  ])("is not made by %s", (_, file) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "{");
    expect(libraryAround(join(root, "sub"))).toBeNull();
    expect(libraryKeeping(join(root, file))).toBeNull();
  });

  it("is not seen in a folder that is not there yet", () => {
    expect(libraryKeeping(join(root, "new", DB_FILE))).toBeNull();
  });
});

describe("libraryKeeping", () => {
  const page = () => join(root, listed);

  it.each<[string, () => string]>([
    ["a file of a page", () => join(page(), "archive.html")],
    ["a new file deeper in a page's folder", () => join(page(), "notes", "deeper", "new.html")],
    ["a page whose meta.json is damaged", () => (damageMeta(), join(page(), "new.html"))],
    ["a page whose meta.json is gone", () => (rmSync(join(page(), "meta.json")), writeFileSync(join(page(), "archive.html"), ""), join(page(), "archive.html"))],
    ["a page being saved", () => (writeFileSync(join(root, markName("saving", "0a1b2c3d4e5f", 1)), ""), join(root, "2026/01/wrack-0a1b2c3d4e5f/new.html"))],
    ["the index", () => join(root, DB_FILE)],
    ["the index in other letters", () => join(root, "Library.DB")],
    ...["-journal", "-wal", "-shm"].map((suffix): [string, () => string] => [`the index's ${suffix} file`, () => join(root, DB_FILE + suffix)]),
    ["a link to a page's file", () => (symlinkSync(join(page(), "archive.html"), join(root, "out.html")), join(root, "out.html"))],
    ["a link to a file that is not in the page's folder yet", () => (symlinkSync(join(listed, "new.html"), join(root, "out.html")), join(root, "out.html"))],
    ["a link that leaves a linked folder by its parent", () => (mkdirSync(join(page(), "sub")), symlinkSync(join(page(), "sub"), join(root, "into")), symlinkSync("into/../archive.html", join(root, "out.html")), join(root, "out.html"))],
    ["a page being saved, its folder in other letters", () => (writeFileSync(join(root, markName("saving", "0a1b2c3d4e5f", 1)), ""), join(root, "2026/01/Wrack-0A1B2C3D4E5F/new.html"))],
    ["a link to the year of a page", () => (symlinkSync(year, join(root, "year")), join(root, "year", listed.slice(5), "new.html"))],
    ["a page's folder that is a link, through a link to it", () => (mkdirSync(join(root, "away")), rmSync(page(), { recursive: true }), symlinkSync(join(root, "away"), page()), put(page()), symlinkSync(page(), join(root, "link")), join(root, "link", "new.html"))],
    ["a link to a page's folder", () => (symlinkSync(page(), join(root, "link")), join(root, "link", "new.html"))],
    ["an index that is a link", () => (rmSync(join(root, DB_FILE)), symlinkSync(join(root, "elsewhere.db"), join(root, DB_FILE)), join(root, DB_FILE))],
    ["an index that is a link, through a link to it", () => (rmSync(join(root, DB_FILE)), symlinkSync(join(root, "elsewhere.db"), join(root, DB_FILE)), symlinkSync(DB_FILE, join(root, "out.html")), join(root, "out.html"))],
    ["a folder that may be a page's, when the library's folder cannot be listed", () => (chmodSync(root, 0o300), join(root, "2026/01/wrack-0a1b2c3d4e5f/new.html"))],
    ["a page's folder that is a link", () => (mkdirSync(join(root, "away")), rmSync(page(), { recursive: true }), symlinkSync(join(root, "away"), page()), put(page()), join(page(), "new.html"))],
  ])("names the library that keeps %s", (_, make) => {
    makeIndex();
    put(page());
    expect(libraryKeeping(make())).toEqual({ path: root, isLibrary: true });
  });

  it.each<[string, () => string]>([
    ["beside the index", () => join(root, "notes.html")],
    ["beside the pages' folders", () => join(root, dirname(listed), "notes.html")],
    ["in a folder of the user's own", () => join(root, dirname(listed), "my-photographer", "notes.html")],
    ["over a file in a folder of the user's own", () => (writeFileSync(join(root, dirname(listed), "my-photographer", "notes.html"), ""), join(root, dirname(listed), "my-photographer", "notes.html"))],
    ...["trip-undefined", "photographers", "x-my.holiday.x"].map((name): [string, () => string] => [
      `over an archive in a folder without a page's name: ${name}`,
      () => (mkdirSync(join(root, "2026/01", name), { recursive: true }), writeFileSync(join(root, "2026/01", name, "archive.html"), ""), join(root, "2026/01", name, "archive.html")),
    ]),
    ["in a folder without a page's name, when the library's folder cannot be listed", () => (chmodSync(root, 0o300), join(root, "2026/01/wrack/new.html"))],
    ["in a new folder", () => join(root, "new", "deeper", "notes.html")],
    ["under a page's name in a folder that holds no page", () => join(root, "2026/01/library.db/notes.html")],
  ])("lets a file be written %s", (_, make) => {
    makeIndex();
    put(page());
    mkdirSync(join(root, dirname(listed), "my-photographer"));
    expect(libraryKeeping(make())).toBeNull();
  });

  it.each<[string, () => string]>([
    ["a file of it", () => join(root, "2026/01/kelp/archive.html")],
    ["a new file deeper in it", () => join(root, "2026/01/kelp/notes/new.html")],
    ["a link to a file of it", () => (symlinkSync("2026/01/kelp/archive.html", join(root, "out.html")), join(root, "out.html"))],
  ])("names a lone capture under a year and a month by its own folder, and no library: %s", (_, make) => {
    put(join(root, "2026/01/kelp"));
    expect(libraryKeeping(make())).toEqual({ path: join(root, "2026/01/kelp"), isLibrary: false });
  });

  it("refuses a link that leads back to itself", () => {
    symlinkSync("out.html", join(root, "out.html"));
    expect(() => libraryKeeping(join(root, "out.html"))).toThrow(/ELOOP/);
  });

  it("gives up on a link that leads back to itself under a folder that is not there", () => {
    symlinkSync("out.html", join(root, "out.html"));
    expect(libraryKeeping(`${root}/missing/../out.html`)).toBeNull();
  });

  it("lets a file be written into a capture of the user's own in a library's folder", () => {
    makeIndex();
    put(join(root, "my/own/kelp"));
    expect(libraryKeeping(join(root, "my/own/kelp/archive.html"))).toBeNull();
  });
});
