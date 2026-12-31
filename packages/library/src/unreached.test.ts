import fs, { chmodSync, existsSync, mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DB_FILE } from "./layout.ts";
import { openLibrary, type Library } from "./library.ts";
import { removeLibrary, reopened, seededLibrary } from "./library.testkit.ts";

let tmp: string;
let lib: Library;

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  ({ tmp, lib } = await seededLibrary());
});

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  removeLibrary(lib, tmp);
});

const warned = () => vi.mocked(console.warn).mock.calls.map(([text]) => String(text));
const kelpFolder = () => lib.search("zanzibarite")[0]!.dir;
const reopen = () => (lib = reopened(lib));

function onADisk(part: string) {
  const link = join(lib.root, part);
  const disk = join(tmp, `disk-${part.replaceAll("/", "-")}`);
  renameSync(link, disk);
  symlinkSync(disk, link);
  return { link, unmount: () => renameSync(disk, `${disk}-away`), mount: () => renameSync(`${disk}-away`, disk) };
}

function whenTheFoldersAreRead(run: () => void): void {
  const exec = Database.prototype.exec;
  vi.spyOn(Database.prototype, "exec").mockImplementation(function (this: Database.Database, sql: string) {
    if (sql === "ATTACH '' AS beside") run();
    return exec.call(this, sql);
  });
}

const REASON =
  "it cannot be reached, as when its disk is not connected: the pages in it are not in the list or the search, and their files were not touched; connect the disk and run pa reindex again. If no disk is missing, check where the link leads, or whether the folder above it may be opened";

describe("an index built while a linked folder leads to a disk that is away", () => {
  it.each<[string, () => string, number]>([
    ["year", () => "2026", 0],
    ["month", () => "2026/05", 2],
    ["page", kelpFolder, 2],
  ])("is reported by a reindex, which names the %s folder until its disk is back or the link is gone", (_, part, others) => {
    const dir = part();
    const disk = onADisk(dir);
    disk.unmount();
    const told = { indexed: others, skipped: [{ dir, reason: REASON }] };
    expect(lib.reindex()).toEqual(told);
    expect(lib.reindex()).toEqual(told);
    disk.mount();
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    disk.unmount();
    unlinkSync(disk.link);
    expect(lib.reindex()).toEqual({ indexed: others, skipped: [] });
  });

  it("is told of by the open that built it, each day until a reindex with the disk back", () => {
    const at = vi.spyOn(Date, "now");
    const start = Date.parse("2026-09-01T00:00:00Z");
    const days = (n: number) => at.mockReturnValue(start + n * 24 * 3_600_000);
    days(0);
    const disks = ["2026/05", "2026/07"].map(onADisk);
    for (const { unmount } of disks) unmount();
    rmSync(join(lib.root, DB_FILE));
    reopen();
    expect(lib.list()).toHaveLength(1);
    const away = `2026/05, 2026/07 in ${lib.root} cannot be reached, as when a disk is not connected: the pages there are not in the list or the search, and their files were not touched; connect the disk, then run pa reindex`;
    expect(warned()).toEqual([away]);
    reopen();
    expect(warned()).toHaveLength(1);
    days(1);
    reopen();
    expect(warned()).toEqual([away, away]);
    for (const { mount } of disks) mount();
    days(2);
    reopen();
    expect(warned().slice(2)).toEqual([expect.stringMatching(/^2 folders were left out .* run pa reindex/)]);
    expect(lib.reindex()).toEqual({ indexed: 3, skipped: [] });
    days(3);
    reopen();
    expect(warned()).toHaveLength(3);
  });

  it("is told of only for links with no listed page, in words a terminal cannot act on", () => {
    const kelp = kelpFolder();
    const nearlyKelp = kelp.slice(0, -1);
    const listed = [kelp, "2026/07"].map(onADisk);
    symlinkSync("nowhere", join(lib.root, nearlyKelp));
    symlinkSync("nowhere", join(lib.root, "2026/03/odd\u001b[2Jname"));
    rmSync(join(lib.root, DB_FILE));
    reopen();
    for (const { unmount } of listed) unmount();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * 3_600_000);
    vi.mocked(console.warn).mockClear();
    reopen();
    expect(warned()).toEqual([expect.stringMatching(new RegExp(`^2026/03/odd[^,]*name, ${nearlyKelp} in .* cannot be reached`))]);
    expect(warned()[0]).not.toContain("\u001b");
  });

  it("is told of with no control character of the library's own path", () => {
    onADisk("2026/05").unmount();
    lib.close();
    const root = join(tmp, "odd\u001b[2Jroot");
    renameSync(lib.root, root);
    mkdirSync(join(root, "2026/03/left-out-aaaaaaaaaaaa"));
    rmSync(join(root, DB_FILE));
    lib = openLibrary(root);
    const named = expect.stringContaining("odd [2Jroot");
    expect(warned()).toEqual([named, named]);
  });

  it.each([
    ["goes away", false],
    ["comes back", true],
  ])("is reported when the disk %s while the index is built", (_, isAway) => {
    const { link, unmount, mount } = onADisk("2026/05");
    if (isAway) unmount();
    lib.db.exec("DELETE FROM pages");
    whenTheFoldersAreRead(isAway ? mount : unmount);
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [{ dir: "2026/05", reason: REASON }] });
    expect(existsSync(link)).toBe(isAway);
  });

  it.each<[string, (disk: ReturnType<typeof onADisk>) => void, number]>([
    ["is back with its pages still in the old index", ({ mount }) => mount(), 3],
    ["is removed", ({ link }) => unlinkSync(link), 2],
  ])("is not reported when the link %s before the new index is put in", (_, change, indexed) => {
    const disk = onADisk("2026/05");
    disk.unmount();
    whenTheFoldersAreRead(() => change(disk));
    expect(lib.reindex()).toEqual({ indexed, skipped: [] });
  });

  it("is reported for a month folder whose year folder may not be entered", () => {
    const year = join(lib.root, "2026");
    chmodSync(year, 0o600);
    try {
      expect(lib.reindex()).toEqual({ indexed: 0, skipped: ["2026/03", "2026/05", "2026/07"].map((dir) => ({ dir, reason: REASON })) });
    } finally {
      chmodSync(year, 0o700);
    }
  });

  it("is not reported for a folder that is deleted while the links are looked for", () => {
    const month = join(lib.root, "2026/05");
    const stat = fs.statSync;
    vi.spyOn(fs, "statSync").mockImplementation(((path: string, options?: never) => {
      if (path === month) rmSync(month, { recursive: true, force: true });
      return stat(path, options);
    }) as typeof fs.statSync);
    syncBuiltinESMExports();
    expect(lib.reindex()).toEqual({ indexed: 2, skipped: [] });
  });
});
