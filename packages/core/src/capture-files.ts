import { lstatSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { ARCHIVE_FILE } from "./archive.ts";
import type { Archive } from "./capture.ts";
import { MHTML_FILE } from "./extras/mhtml.ts";
import { READER_FILE } from "./extras/reader.ts";
import { PDF_FILE, PNG_FILE } from "./extras/shot.ts";
import { firstLine } from "./frames.ts";
import { META_FILE, serializeMeta } from "./meta.ts";

export const CAPTURE_FILES = [ARCHIVE_FILE, READER_FILE, MHTML_FILE, PNG_FILE, PDF_FILE, META_FILE] as const;

const META_FIRST = [META_FILE, ...CAPTURE_FILES.filter((f) => f !== META_FILE)];

type CaptureFiles = NonNullable<Archive["files"]>;

export async function writeCapture(dir: string, archive: Archive): Promise<CaptureFiles> {
  await mkdir(dir, { recursive: true });
  const earlier = META_FIRST.filter((name) => lstatSync(join(dir, name), { throwIfNoEntry: false }));
  return earlier.length ? replaceCapture(dir, archive, earlier) : writeFiles(dir, archive);
}

async function replaceCapture(dir: string, archive: Archive, earlier: string[]): Promise<CaptureFiles> {
  const folder = earlier.find((name) => lstatSync(join(dir, name)).isDirectory());
  if (folder) throw new Error(`${join(dir, folder)} is a folder, not a file of a capture`);
  const work = await mkdtemp(join(dir, ".page-archiver-"));
  const old = join(work, "earlier");
  const moved: Array<[from: string, to: string]> = [];
  const move = async (from: string, to: string) => {
    await rename(from, to);
    moved.push([from, to]);
  };
  try {
    const written = Object.entries(await writeFiles(work, archive));
    const files = Object.fromEntries(written.map(([kind, file]) => [kind, join(dir, basename(file))])) as unknown as CaptureFiles;
    await mkdir(old);
    for (const name of earlier) await move(join(dir, name), join(old, name));
    for (const [, file] of written.filter(([kind]) => kind !== "meta")) await move(file, join(dir, basename(file)));
    await move(join(work, META_FILE), files.meta);
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
    await rm(`${files.meta}.tmp`, { force: true }).catch(() => undefined);
    return files;
  } catch (err) {
    try {
      for (const [from, to] of moved.reverse()) await rename(to, from);
    } catch (left) {
      throw new Error(`${firstLine(err)}; the earlier capture could not be put back (${firstLine(left)}): its files are in ${old} and ${dir}`, { cause: err });
    }
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

async function writeFiles(dir: string, archive: Archive): Promise<CaptureFiles> {
  const files: CaptureFiles = { archive: join(dir, ARCHIVE_FILE), meta: join(dir, META_FILE) };
  const put = (file: string, data: string | Buffer) => writeFile(file, data, { encoding: "utf8", flush: true });
  await put(files.archive, archive.html);
  if (archive.reader) await put((files.reader = join(dir, READER_FILE)), archive.reader.html);
  if (archive.mhtml !== undefined) await put((files.mhtml = join(dir, MHTML_FILE)), archive.mhtml);
  if (archive.png) await put((files.png = join(dir, PNG_FILE)), archive.png);
  if (archive.pdf) await put((files.pdf = join(dir, PDF_FILE)), archive.pdf);
  const unfinished = `${files.meta}.tmp`;
  await put(unfinished, serializeMeta(archive.meta));
  await rename(unfinished, files.meta);
  return files;
}
