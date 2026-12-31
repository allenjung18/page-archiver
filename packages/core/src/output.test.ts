import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeCapture } from "./capture-files.ts";
import { importHtml } from "./import.ts";
import { isDevice, openOutput } from "./output.ts";

const page = (word: string) => importHtml(`<!doctype html><title>${word}</title><p>${word}.</p>`, { url: "https://blog.example/kelp", reader: false });
const next = page("Urchin");

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pa-output-"));
  file = join(dir, "page.html");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const save = (outFile: string) => openOutput({ outFile }).write(next);

describe("an archive written to one file", () => {
  it("leaves the earlier file, and nothing beside it, when the write fails", async () => {
    writeFileSync(file, "earlier");
    const probe = await open(file);
    const spy = vi.spyOn(Object.getPrototypeOf(probe) as typeof probe, "sync").mockRejectedValue(new Error("no space left"));
    await probe.close();
    try {
      await expect(save(file)).rejects.toThrow("no space left");
    } finally {
      spy.mockRestore();
    }
    expect(readdirSync(dir)).toEqual(["page.html"]);
    expect(readFileSync(file, "utf8")).toBe("earlier");
  });

  it.each([["a file", true], ["nothing yet", false]])("goes where a symlink points, to %s, and the link stays", async (_, there) => {
    mkdirSync(join(dir, "real"));
    if (there) writeFileSync(join(dir, "real", "a.html"), "earlier");
    symlinkSync(join("real", "a.html"), file);
    await save(file);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(dir, "real", "a.html"), "utf8")).toBe(next.html);
    expect(readdirSync(join(dir, "real"))).toEqual(["a.html"]);
  });

  it("keeps the permissions of the file it replaces, and refuses one that is read-only", async () => {
    writeFileSync(file, "earlier");
    chmodSync(file, 0o606);
    await save(file);
    expect(statSync(file).mode & 0o777).toBe(0o606);
    writeFileSync(file, "earlier");
    chmodSync(file, 0o400);
    await expect(save(file)).rejects.toThrow(/EACCES/);
    expect(readFileSync(file, "utf8")).toBe("earlier");
  });

  it("goes where a link to a missing file points, by its full path or through a linked folder and back up", async () => {
    symlinkSync(join(dir, "full.html"), join(dir, "link.html"));
    await save(join(dir, "link.html"));
    expect(readFileSync(join(dir, "full.html"), "utf8")).toBe(next.html);
    mkdirSync(join(dir, "far", "deep"), { recursive: true });
    symlinkSync(join("far", "deep"), join(dir, "sub"));
    symlinkSync("sub/../new.html", file);
    await save(file);
    expect(readdirSync(join(dir, "far")).sort()).toEqual(["deep", "new.html"]);
  });

  it("says so when nothing can be written beside the target", async () => {
    writeFileSync(file, "earlier");
    chmodSync(dir, 0o555);
    try {
      await expect(save(file)).rejects.toThrow(`not saved: ${file} is written through a new file beside it, and nothing can be written in`);
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  it("goes into standard output that is sent to a file, even an HTTP error after what that file holds", () => {
    const script = `import { openOutput } from ${JSON.stringify(new URL("./output.ts", import.meta.url).href)};
      const output = openOutput({ outFile: "/dev/stdout" });
      output.answered(404);
      await output.write({ html: "whole" });`;
    writeFileSync(file, "earlier ");
    const out = openSync(file, "a");
    const { status, stderr } = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], { stdio: ["ignore", out, "pipe"], encoding: "utf8" });
    closeSync(out);
    expect({ status, stderr, text: readFileSync(file, "utf8") }).toEqual({ status: 0, stderr: "", text: expect.stringContaining("whole") as string });
  });

  it("goes into a device as it is", async () => {
    await save("/dev/null");
    expect(lstatSync("/dev/null").isCharacterDevice()).toBe(true);
  });
});

describe("a file the caller refuses", () => {
  it("is asked about again, by the path given, once the new file is whole, and nothing is left there", async () => {
    mkdirSync(join(dir, "real"));
    symlinkSync("real", join(dir, "link"));
    const linked = join(dir, "link", "page.html");
    const checkOutFile = (path: string) => {
      const [temp] = readdirSync(join(dir, "real"));
      if (path === linked && temp && readFileSync(join(dir, "real", temp), "utf8") === next.html) throw new Error("kept");
    };
    await expect(openOutput({ outFile: linked, checkOutFile }).write(next)).rejects.toThrow("kept");
    expect(readdirSync(join(dir, "real"))).toEqual([]);
  });

  it("is asked about before a folder is made for it", async () => {
    const checkOutFile = () => {
      throw new Error("kept");
    };
    await expect(openOutput({ outFile: join(dir, "new", "page.html"), checkOutFile }).write(next)).rejects.toThrow("kept");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("is not written through a link that pointed to it for a moment", async () => {
    const kept = join(dir, "kept");
    mkdirSync(kept);
    writeFileSync(join(kept, "a.html"), "earlier");
    writeFileSync(join(dir, "free.html"), "free");
    const point = (to: string) => (rmSync(file, { force: true }), symlinkSync(to, file));
    point("free.html");
    let asked = 0;
    const checkOutFile = (path: string) => {
      asked++;
      if (asked === 2) point("free.html");
      if (realpathSync(path).startsWith(realpathSync(kept))) throw new Error("kept");
      if (asked === 1) point(join("kept", "a.html"));
    };
    await expect(openOutput({ outFile: file, checkOutFile }).write(next)).rejects.toThrow("kept");
    expect(readdirSync(kept)).toEqual(["a.html"]);
    expect(readFileSync(join(kept, "a.html"), "utf8")).toBe("earlier");
  });
});

describe("an answer with an HTTP error", () => {
  it.each([400, 404, 500])("%i never replaces an earlier save, in a file or a folder", async (status) => {
    writeFileSync(file, "earlier");
    const outDir = join(dir, "capture");
    await writeCapture(outDir, page("Kelp"));
    for (const [target, path] of [[{ outFile: file }, file], [{ outDir }, outDir]] as const) {
      expect(() => openOutput(target).answered(status)).toThrow(`not saved: the page answered HTTP ${status}, and ${path} holds an earlier save`);
    }
    expect(() => openOutput({ outFile: file }).answered(399)).not.toThrow();
  });

  it("is saved where there is nothing, or an empty file", async () => {
    writeFileSync(file, "");
    for (const target of [{ outFile: file }, { outFile: join(dir, "new.html") }, { outDir: join(dir, "capture") }]) {
      const output = openOutput(target);
      output.answered(404);
      await output.write(next);
      expect(readFileSync(next.file!, "utf8")).toBe(next.html);
    }
  });

  it("does not replace a file saved while it was written", async () => {
    const output = openOutput({ outFile: file });
    output.answered(404);
    const written = output.write(next);
    writeFileSync(file, "earlier");
    await expect(written).rejects.toThrow(/holds an earlier save/);
    expect(readFileSync(file, "utf8")).toBe("earlier");
    expect(readdirSync(dir)).toEqual(["page.html"]);
  });

  it("does not replace a file saved where a link led when the writing began", async () => {
    const led = join(dir, "led.html");
    for (const empty of [led, join(dir, "other.html")]) writeFileSync(empty, "");
    symlinkSync("led.html", file);
    let asked = 0;
    const checkOutFile = () => {
      if (++asked !== 2) return;
      rmSync(file);
      symlinkSync("other.html", file);
      writeFileSync(led, "earlier");
    };
    const output = openOutput({ outFile: file, checkOutFile });
    output.answered(404);
    await expect(output.write(next)).rejects.toThrow(/holds an earlier save/);
    expect(readFileSync(led, "utf8")).toBe("earlier");
  });

  it("does not take the place of a capture that a cut-off save set aside", async () => {
    const earlier = join(dir, ".page-archiver-AbC123", "earlier");
    mkdirSync(earlier, { recursive: true });
    expect(() => openOutput({ outDir: dir }).answered(404)).not.toThrow();
    await writeCapture(earlier, page("Kelp"));
    expect(() => openOutput({ outDir: dir }).answered(404)).toThrow(`${earlier} holds an earlier save`);
  });
});

describe("a capture into a folder", () => {
  it("makes nothing where a link on the way leads when the path goes back up from it", async () => {
    mkdirSync(join(dir, "far", "deep"), { recursive: true });
    symlinkSync(join("far", "deep"), join(dir, "link"));
    await openOutput({ outDir: `${dir}/link/../new` }).write(next);
    expect(readdirSync(join(dir, "far"))).toEqual(["deep"]);
    expect(readdirSync(join(dir, "new"))).toContain("archive.html");
  });

  it("fails when another save finished there after it began, and leaves that one's files", async () => {
    const output = openOutput({ outDir: dir });
    const other = page("Kelp");
    await writeCapture(dir, other);
    await expect(output.write(next)).rejects.toThrow(/another save wrote to/);
    expect(readdirSync(dir).sort()).toEqual(["archive.html", "meta.json"]);
    expect(readFileSync(join(dir, "archive.html"), "utf8")).toBe(other.html);
  });
});

it.each([
  ["/dev/stdout", true],
  ["/dev/fd/3", true],
  ["/dev/shm/page.html", false],
  ["/home/dev/page.html", false],
])("takes %s for a device: %s", (file, device) => {
  expect(isDevice(file)).toBe(device);
});
