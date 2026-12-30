import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { writeCapture } from "./capture-files.ts";
import { lookIn } from "./capture-folder.ts";
import type { Archive } from "./capture.ts";
import { importHtml } from "./import.ts";

vi.mock("node:fs", async (actual) => {
  const fs = await actual<typeof import("node:fs")>();
  return { ...fs, readdirSync: vi.fn(fs.readdirSync) };
});

const DEAD = spawnSync(process.execPath, ["-e", ""]).pid;
const CLAIM = ".page-archiver-saving";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "pa-folder-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function page(word: string, pdf?: string): Archive {
  const archive = importHtml(`<!doctype html><title>${word}</title><p>${word}.</p>`, { url: `https://blog.example/${word}`, reader: false });
  if (pdf) archive.meta.bytes.pdf = pdf.length;
  return { ...archive, warnings: [], ...(pdf ? { pdf: Buffer.from(pdf) } : {}) };
}

const contents = () =>
  Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).flatMap((e) => (e.isFile() ? [[join(e.parentPath, e.name).slice(dir.length + 1), readFileSync(join(e.parentPath, e.name), "utf8")]] : [])));
const filesOf = (archive: Archive) => ({
  "archive.html": archive.html,
  "meta.json": expect.stringContaining(archive.meta.id),
  ...(archive.pdf ? { "shot.pdf": archive.pdf.toString() } : {}),
});

function claimedBy(pid: number, ...files: string[]): string {
  const name = `.page-archiver-${pid}-AbC123`;
  mkdirSync(join(dir, CLAIM, name), { recursive: true });
  mkdirSync(join(dir, CLAIM, "earlier"));
  for (const file of files) renameSync(join(dir, file), join(dir, CLAIM, "earlier", file));
  return name;
}

describe("a folder whose files are not an earlier capture", () => {
  it.each<[string, Record<string, string>, RegExp]>([
    ["has no meta.json", { "shot.pdf": "mine", "reader.html": "mine" }, /holds reader\.html, shot\.pdf, but no meta\.json/],
    ["has a meta.json of something else", { "archive.html": "mine", "meta.json": '{"id":"abcdefghijkl","bytes":{}}' }, /its meta\.json is not one of page-archiver's/],
    ["has a meta.json that is not JSON", { "meta.json": "mine" }, /its meta\.json is not one of page-archiver's/],
  ])("is refused and left as it was when it %s", async (_, files, why) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    await expect(writeCapture(dir, page("Kelp"))).rejects.toThrow(why);
    expect(contents()).toEqual(files);
  });

  it("is refused when a file beside a real capture is not that capture's", async () => {
    await writeCapture(dir, page("Kelp"));
    writeFileSync(join(dir, "shot.pdf"), "mine");
    const before = contents();
    await expect(writeCapture(dir, page("Urchin", "pdf"))).rejects.toThrow(/its meta\.json names no shot\.pdf/);
    expect(contents()).toEqual(before);
  });

  it.each<[string, () => unknown, string?]>([
    ["a leftover whose meta.json does not name it", () => claimedBy(DEAD, "archive.html", "meta.json")],
    ["a leftover that names one of another size", () => claimedBy(DEAD, "archive.html", "meta.json"), "pdf of another size"],
    ["an unfinished meta.json of something else", () => writeFileSync(join(dir, "meta.json.tmp"), '{"id":"abcdefghijkl","bytes":{"pdf":1}}')],
  ])("is refused beside %s", async (_, leave, pdf) => {
    await writeCapture(dir, page("Kelp", pdf));
    leave();
    for (const name of ["archive.html", "meta.json"]) rmSync(join(dir, name), { force: true });
    writeFileSync(join(dir, "shot.pdf"), "mine");
    const before = contents();
    await expect(writeCapture(dir, page("Urchin"))).rejects.toThrow(/holds shot\.pdf, but no meta\.json/);
    expect(contents()).toEqual(before);
  });

  it("is refused when its meta.json lists no files", () => {
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ ...page("Kelp").meta, bytes: 1 }));
    writeFileSync(join(dir, "shot.pdf"), "mine");
    expect(() => lookIn(dir)).toThrow(/its meta\.json is not one of page-archiver's/);
  });

  it("is refused when a save was cut off there before it moved anything", async () => {
    mkdirSync(join(dir, `.page-archiver-${DEAD}-AbC123`));
    writeFileSync(join(dir, "shot.pdf"), "mine");
    await expect(writeCapture(dir, page("Kelp"))).rejects.toThrow(/but no meta\.json/);
    expect(contents()).toEqual({ "shot.pdf": "mine" });
  });
});

describe("two saves into one folder at once", () => {
  it.each([["a new folder", false], ["an earlier capture", true]])("leave the files of one, and the other fails: %s", async (_, over) => {
    for (let n = 0; n < 3; n++) {
      rmSync(dir, { recursive: true, force: true });
      if (over) await writeCapture(dir, page("Kelp", "old"));
      const saves = [page("Urchin", "pdf"), page("Coral")];
      const ended = await Promise.allSettled(saves.map((archive) => writeCapture(dir, archive)));
      const won = ended.findIndex((e) => e.status === "fulfilled");
      expect(ended[1 - won]).toMatchObject({ status: "rejected", reason: { message: expect.stringMatching(/^not saved: another save (is writing|wrote) to /) } });
      expect(contents()).toEqual(filesOf(saves[won]!));
    }
  }, 30_000);

  it("never move aside the claim of one that took it over from a dead save meanwhile", async () => {
    const dead = claimedBy(DEAD);
    const readdir = vi.mocked(readdirSync) as unknown as Mock<(path: string, options?: object) => unknown>;
    const real = readdir.getMockImplementation()!;
    let looks = 0;
    readdir.mockImplementation((path, options) => {
      const found = real(path, options);
      if (path === join(dir, CLAIM) && ++looks === 2) {
        renameSync(path, join(dir, dead));
        claimedBy(process.pid);
      }
      return found;
    });
    try {
      await expect(writeCapture(dir, page("Kelp"))).rejects.toThrow(/another save is writing to/);
    } finally {
      readdir.mockImplementation(real);
    }
    expect(readdirSync(join(dir, CLAIM))).toContain(`.page-archiver-${process.pid}-AbC123`);
  });

  it("give up on a claim that names no save", async () => {
    mkdirSync(join(dir, CLAIM, "earlier"), { recursive: true });
    await expect(writeCapture(dir, page("Kelp"))).rejects.toThrow(/ENOTEMPTY|EEXIST/);
    expect(readdirSync(dir)).toEqual([CLAIM]);
  });

  it("are refused from the start while one that runs holds the folder", async () => {
    await writeCapture(dir, page("Kelp"));
    claimedBy(process.pid);
    const before = contents();
    expect(() => lookIn(dir)).toThrow(/another save is writing to .*move .*\.page-archiver-saving out of it/);
    expect(contents()).toEqual(before);
  });

  it("blame the other save, not the files, when it begins to move them while the folder is read", async () => {
    await writeCapture(dir, page("Kelp", "pdf"));
    const readdir = vi.mocked(readdirSync) as unknown as Mock<(path: string, options?: object) => unknown>;
    const real = readdir.getMockImplementation()!;
    readdir.mockImplementationOnce(() => {
      claimedBy(process.pid, "meta.json");
      return [];
    });
    expect(() => lookIn(dir)).toThrow(/another save is writing to/);
    readdir.mockImplementation(real);
  });
});

describe("what a save that was cut off left", () => {
  it("in a folder that was new is replaced when its unlisted meta.json names it", async () => {
    await writeCapture(dir, page("Kelp"));
    const name = claimedBy(DEAD);
    renameSync(join(dir, "meta.json"), join(dir, CLAIM, "meta.json.tmp"));
    const next = page("Urchin");
    await writeCapture(dir, next);
    expect(contents()).toMatchObject(filesOf(next));
    expect(next.warnings[0]).toContain(`${join(dir, name)} was left`);
  });

  it("is kept and named by the next save, with what that one takes away", async () => {
    await writeCapture(dir, page("Kelp", "old"));
    const old = contents();
    const name = claimedBy(DEAD, "meta.json");
    const next = page("Urchin");
    await writeCapture(dir, next);
    const own = readdirSync(dir).find((n) => n.startsWith(`.page-archiver-${process.pid}-`))!;
    const rest = { [join(own, "earlier", "archive.html")]: old["archive.html"], [join(own, "earlier", "shot.pdf")]: old["shot.pdf"] };
    expect(contents()).toEqual({ ...filesOf(next), [join(name, "earlier", "meta.json")]: old["meta.json"], ...rest });
    expect(next.warnings).toEqual([name, own].map((left): unknown => expect.stringContaining(`${join(dir, left)} was left after a save that was cut off`)));
  });

  it("is named by every later save, and the folder of a save that runs is not", async () => {
    for (const name of ["photos", ".page-archiver-AbC123", ".page-archiver-0-AbC123", `.page-archiver-${process.pid}-AbC123`]) mkdirSync(join(dir, name));
    writeFileSync(join(dir, ".page-archiver-1-ab.tmp"), "");
    cpSync(join(dir, ".page-archiver-AbC123"), join(dir, `.page-archiver-${DEAD}-AbC123`), { recursive: true });
    for (const next of [page("Kelp"), page("Urchin")]) {
      await writeCapture(dir, next);
      expect(next.warnings.map((w) => w.split(" was left")[0]).sort()).toEqual([`.page-archiver-${DEAD}-AbC123`, ".page-archiver-AbC123", ".page-archiver-0-AbC123"].map((name) => join(dir, name)).sort());
    }
  });
});
